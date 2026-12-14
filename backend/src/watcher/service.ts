import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import type { Db } from "../db/db";
import { decodeTokenAccount, freezeIx, listTokenAccounts } from "../chain/token";
import { submit } from "../chain/send";
import { evaluateLaunch } from "../flows/flows";
import { getLaunch, logTx, raiseFlag, recordSwap, walletLedger } from "../ledger/ledger";
import { flattenTransaction, parseSwaps } from "./parse";

export interface WatcherOpts {
  pollIntervalMs: number;
  sweepIntervalMs: number;
  priorityMicroLamports: number;
  log?: (msg: string) => void;
}

const FREEZE_BATCH = 10;
/** States in which the pool still holds liquidity, so an unfrozen account could still sell. */
const FREEZING_STATES = ["live", "target_reached", "expired"];

/**
 * One watcher per launch. Three jobs:
 *  - ledger: every pool transaction, in order, exactly once (cursor in Postgres)
 *  - freeze: every placeholder token account outside the pool, as fast as it appears
 *  - sweep:  periodic full scan of the mint to catch anything the fast paths missed
 */
export class Watcher {
  private pool!: PublicKey;
  private mint!: PublicKey;
  private timers: NodeJS.Timeout[] = [];
  private subs: (() => Promise<void>)[] = [];
  private busy = false;
  private freezing = false;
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
    if (this.freezer && l.freezer && l.freezer !== this.freezer.publicKey.toBase58()) {
      throw new Error("FREEZER_KEYPAIR does not match the launch's freeze authority");
    }
  }

  /** Ingests every pool transaction after the stored cursor. Returns the number of new swaps. */
  async pollLedger(): Promise<number> {
    const cur = await this.db.query<{ last_signature: string | null }>(
      `SELECT last_signature FROM watcher_cursor WHERE launch_id=$1`, [this.launchId]);
    const until = cur.rows[0]?.last_signature ?? undefined;
    const sigs: { signature: string; err: unknown }[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.conn.getSignaturesForAddress(this.pool, { before, until, limit: 1000 }, "confirmed");
      sigs.push(...page);
      if (page.length < 1000) break;
      before = page[page.length - 1]!.signature;
    }
    sigs.reverse(); // oldest first
    let added = 0;
    for (const s of sigs) {
      let swaps: ReturnType<typeof parseSwaps> = [];
      let slot = 0;
      if (!s.err) {
        const tx = await this.conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
        // Not available yet: stop here without moving the cursor, and retry on the next poll.
        if (!tx) break;
        slot = tx.slot;
        swaps = parseSwaps(flattenTransaction(s.signature, tx), this.pool.toBase58(), this.mint.toBase58());
      }
      await this.db.tx(async (q) => {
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
      });
    }
    if (added) this.log(`ledger +${added} swap(s)`);
    return added;
  }

  private async noteAccount(address: string, owner: string, slot: number | null): Promise<void> {
    await this.db.query(
      `INSERT INTO token_accounts (launch_id, address, owner, first_seen_slot) VALUES ($1,$2,$3,$4)
       ON CONFLICT (launch_id, address) DO NOTHING`, [this.launchId, address, owner, slot]);
  }

  /** Freezes every known, unfrozen, non-exempt token account. Returns how many freezes were sent. */
  async freezePending(): Promise<number> {
    if (!this.freezer || this.freezing) return 0;
    this.freezing = true;
    try {
      const l = await getLaunch(this.db, this.launchId);
      if (!FREEZING_STATES.includes(l.status) || l.withdrawn_lamports !== null) return 0;
      const rows = await this.db.query<{ address: string }>(
        `SELECT address FROM token_accounts WHERE launch_id=$1 AND state IN ('seen','freeze_submitted') ORDER BY first_seen_slot NULLS LAST`,
        [this.launchId]);
      let sent = 0;
      for (let i = 0; i < rows.rows.length; i += FREEZE_BATCH) {
        const batch = rows.rows.slice(i, i + FREEZE_BATCH).map((r) => new PublicKey(r.address));
        const infos = await this.conn.getMultipleAccountsInfo(batch, "processed");
        const todo: PublicKey[] = [];
        for (let j = 0; j < batch.length; j++) {
          const info = infos[j];
          const addr = batch[j]!;
          if (!info) continue; // not visible yet (or closed): leave it for the next pass
          if (decodeTokenAccount(addr, info.data).frozen) {
            await this.db.query(`UPDATE token_accounts SET state='frozen', updated_at=now() WHERE launch_id=$1 AND address=$2`, [this.launchId, addr.toBase58()]);
          } else todo.push(addr);
        }
        if (!todo.length) continue;
        await this.db.query(
          `UPDATE token_accounts SET state='freeze_submitted', updated_at=now() WHERE launch_id=$1 AND address = ANY($2::text[])`,
          [this.launchId, todo.map((a) => a.toBase58())]);
        try {
          const r = await submit(this.conn, this.freezer, todo.map((a) => freezeIx(a, this.mint, this.freezer!.publicKey)), [], {
            skipSimulation: true, cuLimit: 20_000 * todo.length, priorityMicroLamports: this.opts.priorityMicroLamports,
          });
          await this.db.query(
            `UPDATE token_accounts SET state='frozen', freeze_signature=$3, updated_at=now() WHERE launch_id=$1 AND address = ANY($2::text[])`,
            [this.launchId, todo.map((a) => a.toBase58()), r.signature]);
          await logTx(this.db, this.launchId, "freeze", "confirmed", r.signature, { accounts: todo.map((a) => a.toBase58()) });
          sent += todo.length;
          this.log(`froze ${todo.length} account(s) ${r.signature}`);
        } catch (e) {
          // Stays 'freeze_submitted'; the next pass re-reads chain state and retries.
          this.log(`freeze failed, will retry: ${(e as Error).message.split("\n")[0]}`);
        }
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
      await this.pollLedger();
      await this.freezePending();
      const before = (await getLaunch(this.db, this.launchId)).status;
      const after = await evaluateLaunch(this.db, this.launchId);
      if (after !== before) this.log(`status ${before} -> ${after}`);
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
    await this.tick();
    await this.sweep().catch((e) => this.log(`sweep error: ${(e as Error).message}`));
    this.log(`watching pool ${this.pool.toBase58()}${this.freezer ? "" : " (ledger only: no freezer key)"}`);
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.timers = [];
    await Promise.all(this.subs.splice(0).map((off) => off().catch(() => undefined)));
  }
}
