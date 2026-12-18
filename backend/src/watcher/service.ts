import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import type { Db } from "../db/db";
import { fetchPool, liquidityOwnership } from "../chain/meteora";
import { decodeTokenAccount, freezeIx, listTokenAccounts } from "../chain/token";
import { submit } from "../chain/send";
import { closeForOutsideLiquidity, evaluateLaunch, EXPIRY_MARGIN_MS } from "../flows/flows";
import { getLaunch, logTx, raiseFlag, recordSwap, refsOf, walletLedger } from "../ledger/ledger";
import { flattenTransaction, parseOutsideLiquidity, parseSwaps } from "./parse";

export interface WatcherOpts {
  pollIntervalMs: number;
  sweepIntervalMs: number;
  priorityMicroLamports: number;
  log?: (msg: string) => void;
  /** The pool's liquidity and the treasury's share of it. Read from the chain unless a test supplies it. */
  readLiquidity?: () => Promise<{ pool: bigint; ours: bigint }>;
}

/** The pool is not checked for outside liquidity more often than this. */
const LIQUIDITY_CHECK_MS = 2_000;

const FREEZE_BATCH = 10;
/** Freeze transactions sent side by side: a burst of buyers is not queued behind one slow confirmation. */
const FREEZE_PARALLEL = 6;
/** Pool transactions fetched side by side while reading the ledger. They are still recorded strictly in order. */
const FETCH_PARALLEL = 8;
/** States in which the pool may still hold liquidity, so an unfrozen account could still sell. */
const FREEZING_STATES = ["live", "target_reached", "expired", "halted"];

/**
 * One watcher per launch. Three jobs:
 *  - ledger: every pool transaction, in order, exactly once (cursor in Postgres)
 *  - freeze: every placeholder token account outside the pool, as fast as it appears
 *  - sweep:  periodic full scan of the mint to catch anything the fast paths missed
 */
export class Watcher {
  private pool!: PublicKey;
  private mint!: PublicKey;
  /** The treasury's liquidity position, when the throw records one. */
  private position: PublicKey | null = null;
  private liquidityCheckedAt = 0;
  private timers: NodeJS.Timeout[] = [];
  private subs: (() => Promise<void>)[] = [];
  private busy = false;
  private freezing = false;
  private freezeAgain = false;
  /** True when the last ledger read reached the newest pool transaction the node listed. */
  atHead = false;
  private readonly log: (msg: string) => void;

  constructor(
    private readonly db: Db, private readonly conn: Connection, private readonly launchId: string,
    private readonly freezer: Keypair | null, private readonly opts: WatcherOpts,
  ) {
    this.log = opts.log ?? ((m) => console.log(`[watcher ${launchId}] ${m}`));
  }

  async init(): Promise<void> {
    const l = await getLaunch(this.db, this.launchId);
    if (!l.pool || !l.placeholder_mint) throw new Error(`launch ${this.launchId} has no pool yet`);
    this.pool = new PublicKey(l.pool);
    this.mint = new PublicKey(l.placeholder_mint);
    this.position = l.position ? new PublicKey(l.position) : null;
    if (this.freezer && l.freezer && l.freezer !== this.freezer.publicKey.toBase58()) {
      throw new Error("FREEZER_KEYPAIR does not match the launch's freeze authority");
    }
  }

  /**
   * Ingests every pool transaction after the stored cursor, oldest first. Returns the number of new swaps and sets
   * `atHead`: false when it had to stop at a transaction the node could not serve yet.
   *
   * The ledger ends at the treasury's withdrawal. A swap after it is not a buy from this throw: the pool is empty by
   * then unless someone else put liquidity in, and trading against one's own liquidity must never earn a payout.
   *
   * `rescan` reads the pool's whole history again. Recording is idempotent, so this only ever adds what an earlier
   * read was not shown.
   */
  async pollLedger(opts: { rescan?: boolean } = {}): Promise<number> {
    this.atHead = false;
    if (refsOf(await getLaunch(this.db, this.launchId)).ledgerClosed) {
      this.atHead = true;
      return 0;
    }
    const cur = await this.db.query<{ last_signature: string | null }>(
      `SELECT last_signature FROM watcher_cursor WHERE launch_id=$1`, [this.launchId]);
    const until = opts.rescan ? undefined : (cur.rows[0]?.last_signature ?? undefined);
    const sigs: { signature: string; err: unknown }[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.conn.getSignaturesForAddress(this.pool, { before, until, limit: 1000 }, "confirmed");
      sigs.push(...page);
      if (page.length < 1000) break;
      before = page[page.length - 1]!.signature;
    }
    sigs.reverse(); // oldest first
    // Read after the list: a withdrawal that is in the list was written to the throw before it was sent.
    const withdrawal = (refsOf(await getLaunch(this.db, this.launchId)).withdrawTx as { signature?: string } | undefined)?.signature;
    let added = 0;
    let complete = true;
    for (let i = 0; i < sigs.length && complete; i += FETCH_PARALLEL) {
      const window = sigs.slice(i, i + FETCH_PARALLEL);
      const txs = await Promise.all(window.map((s) => (s.err ? null : this.conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }))));
      for (let j = 0; j < window.length; j++) {
        const s = window[j]!;
        let swaps: ReturnType<typeof parseSwaps> = [];
        let outside: ReturnType<typeof parseOutsideLiquidity> = [];
        let slot = 0;
        if (!s.err) {
          const tx = txs[j];
          // Not available yet, or served without its details: stop here without moving the cursor, and retry on the next poll.
          if (!tx || !tx.meta) { complete = false; break; }
          slot = tx.slot;
          const flat = flattenTransaction(s.signature, tx);
          swaps = parseSwaps(flat, this.pool.toBase58(), this.mint.toBase58());
          if (this.position) outside = parseOutsideLiquidity(flat, this.pool.toBase58(), this.position.toBase58());
        }
        const closes = !s.err && s.signature === withdrawal;
        await this.db.tx(async (q) => {
          // Seen in the pool's history even if it was added and taken out again between two checks of the pool itself.
          for (const o of outside) {
            if (await closeForOutsideLiquidity(q, this.launchId, { owner: o.owner, signature: s.signature })) {
              this.log(`OUTSIDE LIQUIDITY from ${o.owner} in ${s.signature}: closing the throw`);
            }
          }
          for (const sw of swaps) {
            if (await recordSwap(q, this.launchId, sw)) added++;
            if (!sw.attributed) {
              await raiseFlag(q, this.launchId, "unattributed", sw.wallet, sw.signature, {
                note: "could not read the token account owner from the transaction; attributed to the payer, review before payout",
              });
            }
          }
          await q.query(
            `INSERT INTO watcher_cursor (launch_id, last_signature, last_slot) VALUES ($1,$2,$3)
             ON CONFLICT (launch_id) DO UPDATE SET last_signature=$2, last_slot=GREATEST(watcher_cursor.last_slot, $3), updated_at=now()`,
            [this.launchId, s.signature, slot]);
          if (closes) await q.query(`UPDATE launches SET refs = refs || '{"ledgerClosed": true}'::jsonb, updated_at=now() WHERE id=$1`, [this.launchId]);
        });
        if (closes) {
          this.log("ledger closed at the withdrawal");
          this.atHead = true;
          return added;
        }
      }
    }
    if (added) this.log(`ledger +${added} swap(s)`);
    this.atHead = complete;
    return added;
  }

  /**
   * Compares the pool's liquidity with the treasury's position. Any difference means someone else is in the pool,
   * and the throw is closed (see closeForOutsideLiquidity). Read twice, so one inconsistent answer from a node
   * cannot close a healthy throw. Returns true when it closed or flagged the throw.
   */
  async checkOutsideLiquidity(): Promise<boolean> {
    if (!this.position && !this.opts.readLiquidity) return false;
    if (Date.now() - this.liquidityCheckedAt < LIQUIDITY_CHECK_MS) return false;
    const l = await getLaunch(this.db, this.launchId);
    const refs = refsOf(l);
    // Only while buys can still land. Once the treasury is withdrawing, the two differ for a moment by design.
    if (!["live", "target_reached"].includes(l.status) || l.withdrawn_lamports !== null || refs.withdrawTx || refs.outside) return false;
    this.liquidityCheckedAt = Date.now();
    const read = this.opts.readLiquidity ?? (() => liquidityOwnership(this.conn, this.pool, this.position!));
    const a = await read();
    if (a.pool === a.ours) return false;
    const b = await read();
    if (b.pool === b.ours) return false;
    const first = await closeForOutsideLiquidity(this.db, this.launchId, { poolLiquidity: b.pool, ourLiquidity: b.ours });
    if (first) this.log(`OUTSIDE LIQUIDITY: the pool holds ${b.pool}, the treasury's position ${b.ours}. Closing the throw`);
    return first;
  }

  private async noteAccount(address: string, owner: string, slot: number | null): Promise<void> {
    await this.db.query(
      `INSERT INTO token_accounts (launch_id, address, owner, first_seen_slot) VALUES ($1,$2,$3,$4)
       ON CONFLICT (launch_id, address) DO NOTHING`, [this.launchId, address, owner, slot]);
  }

  /** One freeze transaction for up to FREEZE_BATCH accounts. Returns how many it froze. */
  private async freezeBatch(addresses: string[]): Promise<number> {
    const batch = addresses.map((a) => new PublicKey(a));
    const infos = await this.conn.getMultipleAccountsInfo(batch, "processed");
    const todo: PublicKey[] = [];
    for (let j = 0; j < batch.length; j++) {
      const info = infos[j];
      const addr = batch[j]!;
      if (!info) {
        // Not visible yet, or closed. One that stays missing is dropped, so closed accounts cannot pile up in front of
        // new buyers; if it exists after all, the next sweep lists it again.
        await this.db.query(
          `DELETE FROM token_accounts WHERE launch_id=$1 AND address=$2 AND state IN ('seen','freeze_submitted')
             AND updated_at < now() - interval '60 seconds'`, [this.launchId, addr.toBase58()]);
        continue;
      }
      if (decodeTokenAccount(addr, info.data).frozen) {
        await this.db.query(`UPDATE token_accounts SET state='frozen', updated_at=now() WHERE launch_id=$1 AND address=$2`, [this.launchId, addr.toBase58()]);
      } else todo.push(addr);
    }
    if (!todo.length) return 0;
    await this.db.query(
      `UPDATE token_accounts SET state='freeze_submitted', updated_at=now() WHERE launch_id=$1 AND address = ANY($2::text[])`,
      [this.launchId, todo.map((a) => a.toBase58())]);
    try {
      const r = await submit(this.conn, this.freezer!, todo.map((a) => freezeIx(a, this.mint, this.freezer!.publicKey)), [], {
        skipSimulation: true, cuLimit: 20_000 * todo.length, priorityMicroLamports: this.opts.priorityMicroLamports,
      });
      await this.db.query(
        `UPDATE token_accounts SET state='frozen', freeze_signature=$3, updated_at=now() WHERE launch_id=$1 AND address = ANY($2::text[])`,
        [this.launchId, todo.map((a) => a.toBase58()), r.signature]);
      await logTx(this.db, this.launchId, "freeze", "confirmed", r.signature, { accounts: todo.map((a) => a.toBase58()) });
      this.log(`froze ${todo.length} account(s) ${r.signature}`);
      return todo.length;
    } catch (e) {
      // Stays 'freeze_submitted'; the next pass re-reads chain state and retries.
      this.log(`freeze failed, will retry: ${(e as Error).message.split("\n")[0]}`);
      return 0;
    }
  }

  /**
   * Freezes every known, unfrozen, non-exempt token account. Returns how many freezes were sent. An account that
   * shows up while a pass is running is not lost: the pass runs again as soon as it ends.
   */
  async freezePending(): Promise<number> {
    if (!this.freezer) return 0;
    if (this.freezing) {
      this.freezeAgain = true;
      return 0;
    }
    this.freezing = true;
    let sent = 0;
    try {
      for (let round = 0; round < 20; round++) {
        this.freezeAgain = false;
        const l = await getLaunch(this.db, this.launchId);
        if (!FREEZING_STATES.includes(l.status) || l.withdrawn_lamports !== null) break;
        // New buyers first; accounts whose freeze has failed before come after them.
        const rows = await this.db.query<{ address: string }>(
          `SELECT address FROM token_accounts WHERE launch_id=$1 AND state IN ('seen','freeze_submitted')
           ORDER BY (state='seen') DESC, first_seen_slot DESC NULLS LAST`, [this.launchId]);
        const batches: string[][] = [];
        for (let i = 0; i < rows.rows.length; i += FREEZE_BATCH) batches.push(rows.rows.slice(i, i + FREEZE_BATCH).map((r) => r.address));
        for (let i = 0; i < batches.length; i += FREEZE_PARALLEL) {
          const done = await Promise.all(batches.slice(i, i + FREEZE_PARALLEL).map((b) => this.freezeBatch(b)));
          sent += done.reduce((x, y) => x + y, 0);
        }
        if (!this.freezeAgain) break;
      }
      return sent;
    } finally {
      this.freezing = false;
    }
  }

  /** Full scan of the mint: registers unknown holders and flags balances the ledger cannot explain. */
  async sweep(): Promise<void> {
    const exempt = await this.db.query<{ address: string }>(
      `SELECT address FROM token_accounts WHERE launch_id=$1 AND state='exempt'`, [this.launchId]);
    const skip = new Set(exempt.rows.map((r) => r.address));
    const accounts = (await listTokenAccounts(this.conn, this.mint)).filter((a) => !skip.has(a.address));
    const onChain = new Map<string, bigint>();
    for (const a of accounts) {
      await this.noteAccount(a.address, a.owner, null);
      onChain.set(a.owner, (onChain.get(a.owner) ?? 0n) + a.amount);
    }
    const ledger = new Map((await walletLedger(this.db, this.launchId)).map((r) => [r.wallet, r.netTokens]));
    for (const owner of new Set([...onChain.keys(), ...ledger.keys()])) {
      const held = onChain.get(owner) ?? 0n;
      const expected = ledger.get(owner) ?? 0n;
      if (held !== expected) {
        await raiseFlag(this.db, this.launchId, "balance_mismatch", owner, null, {
          onChain: held.toString(), ledger: expected.toString(),
          note: "placeholder tokens moved outside the pool before the freeze; payouts follow the ledger, review this wallet",
        });
      }
    }
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const startedAt = Date.now();
      await this.pollLedger();
      const read = this.atHead;
      await this.checkOutsideLiquidity().catch((e) => this.log(`liquidity check failed: ${(e as Error).message.split("\n")[0]}`));
      await this.freezePending();
      // The throw's fate is only decided on a ledger that was read to the end, and it is only expired once every
      // buy from before the deadline has had time to appear in the pool's history.
      if (read) {
        const before = (await getLaunch(this.db, this.launchId)).status;
        const after = await evaluateLaunch(this.db, this.launchId, new Date(startedAt - EXPIRY_MARGIN_MS), {
          poolPrincipal: async () => (await fetchPool(this.conn, this.pool)).principalLamports,
        });
        if (after !== before) this.log(`status ${before} -> ${after}`);
      }
    } catch (e) {
      this.log(`tick error: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  async start(): Promise<void> {
    await this.init();
    // Fastest freeze trigger: every placeholder token account change, at 'processed'.
    const accounts = this.conn.onProgramAccountChange(TOKEN_PROGRAM_ID, (info, ctx) => {
      void (async () => {
        try {
          const acc = decodeTokenAccount(info.accountId, info.accountInfo.data);
          if (acc.frozen) return;
          await this.noteAccount(acc.address, acc.owner, ctx.slot);
          await this.freezePending();
        } catch (e) {
          this.log(`account event error: ${(e as Error).message}`);
        }
      })();
    }, { commitment: "processed", filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: this.mint.toBase58() } }] });
    this.subs.push(() => this.conn.removeProgramAccountChangeListener(accounts));
    // Pool logs only wake the ledger poll early; the cursor poll is what guarantees completeness.
    const logs = this.conn.onLogs(this.pool, () => void this.tick(), "confirmed");
    this.subs.push(() => this.conn.removeOnLogsListener(logs));
    this.timers.push(setInterval(() => void this.tick(), this.opts.pollIntervalMs));
    this.timers.push(setInterval(() => void this.sweep().catch((e) => this.log(`sweep error: ${(e as Error).message}`)), this.opts.sweepIntervalMs));
    // Catching up on a long history must not delay the next throw's subscriptions: it runs on its own.
    void this.tick().then(() => this.sweep()).catch((e) => this.log(`sweep error: ${(e as Error).message}`));
    this.log(`watching pool ${this.pool.toBase58()}${this.freezer ? "" : " (ledger only: no freezer key)"}`);
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.timers = [];
    await Promise.all(this.subs.splice(0).map((off) => off().catch(() => undefined)));
  }
}
