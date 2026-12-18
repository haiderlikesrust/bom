import { AccountLayout } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/core/config";
import { getLaunch } from "../src/ledger/ledger";
import { liveChain } from "../src/settler/chain";
import { Watcher } from "../src/watcher/service";
import { thawFinished } from "../src/watcher/thaw";
import { freshDb, newLaunch } from "./helpers";

const key = () => Keypair.generate().publicKey;

/** A pool's transaction history, oldest first, served the way an RPC node serves it. */
class PoolHistory {
  readonly sigs: string[] = [];
  /** Listed, but the node cannot serve the transaction itself yet. */
  readonly unavailable = new Set<string>();
  add(name: string): string {
    this.sigs.push(name);
    return name;
  }
  async getSignaturesForAddress(_a: PublicKey, o: { before?: string; until?: string; limit?: number }) {
    let list = [...this.sigs].reverse();
    if (o.before) list = list.slice(list.indexOf(o.before) + 1);
    if (o.until && list.includes(o.until)) list = list.slice(0, list.indexOf(o.until));
    return list.slice(0, o.limit ?? 1000).map((signature) => ({ signature, err: null }));
  }
  async getTransaction(signature: string) {
    if (this.unavailable.has(signature)) return null;
    const payer = key();
    return {
      slot: 100 + this.sigs.indexOf(signature), blockTime: 1, meta: { err: null, innerInstructions: [] },
      transaction: { message: { getAccountKeys: () => ({ length: 1, get: () => payer }), compiledInstructions: [] } },
    };
  }
}

async function liveWorld() {
  const db = await freshDb();
  await newLaunch(db, "test");
  await db.query(`UPDATE launches SET pool=$1, placeholder_mint=$2 WHERE id='test'`, [key().toBase58(), key().toBase58()]);
  const net = new PoolHistory();
  const cfg = parseConfig({ TREASURY_KEYPAIR: bs58.encode(Keypair.generate().secretKey) });
  const chain = liveChain({ cfg, db, conn: net as never });
  const cursor = async () => (await db.query<{ last_signature: string }>(`SELECT last_signature FROM watcher_cursor WHERE launch_id='test'`)).rows[0]?.last_signature;
  return { db, net, chain, cursor, launch: () => getLaunch(db, "test") };
}

describe("settler on chain: is the ledger caught up with the withdrawal?", () => {
  it("yes once every pool transaction up to the withdrawal has been read", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    w.net.add("buy2");
    const withdrawal = w.net.add("withdrawal");
    expect(await w.chain.catchUp(await w.launch(), withdrawal)).toBe(true);
    expect(await w.cursor()).toBe(withdrawal);
    await w.db.close();
  });

  it("yes when later transactions have been read too", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    const withdrawal = w.net.add("withdrawal");
    w.net.add("late-failed-buy");
    expect(await w.chain.catchUp(await w.launch(), withdrawal)).toBe(true);
    expect(await w.cursor()).toBe("late-failed-buy");
    await w.db.close();
  });

  it("no while a buy before the withdrawal cannot be read yet, and yes once it can", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    w.net.add("buy2");
    const withdrawal = w.net.add("withdrawal");
    w.net.unavailable.add("buy2");
    expect(await w.chain.catchUp(await w.launch(), withdrawal)).toBe(false);
    expect(await w.cursor()).toBe("buy1");
    w.net.unavailable.clear();
    expect(await w.chain.catchUp(await w.launch(), withdrawal)).toBe(true);
    await w.db.close();
  });

  it("closes the ledger at the withdrawal: nothing after it is read as a buy", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    const withdrawal = w.net.add("withdrawal");
    w.net.add("swap-against-someone-elses-liquidity");
    await w.db.query(`UPDATE launches SET refs = refs || '{"withdrawTx": {"signature": "withdrawal", "lastValidBlockHeight": 1}}'::jsonb WHERE id='test'`);
    expect(await w.chain.catchUp(await w.launch(), withdrawal)).toBe(true);
    expect(await w.cursor()).toBe(withdrawal);
    expect((await w.launch()).refs.ledgerClosed).toBe(true);
    // Later passes read nothing more.
    w.net.add("another-late-swap");
    expect(await w.chain.catchUp(await w.launch(), withdrawal)).toBe(true);
    expect(await w.cursor()).toBe(withdrawal);
    await w.db.close();
  });

  it("says the ledger is not read to the end while a transaction cannot be served", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    w.net.add("buy2");
    w.net.unavailable.add("buy1");
    expect(await w.chain.catchUp(await w.launch())).toBe(false);
    w.net.unavailable.clear();
    expect(await w.chain.catchUp(await w.launch())).toBe(true);
    expect(await w.cursor()).toBe("buy2");
    await w.db.close();
  });

  it("reads the pool's whole history again when asked to, without recording anything twice", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    w.net.add("buy2");
    expect(await w.chain.catchUp(await w.launch())).toBe(true);
    expect(await w.chain.catchUp(await w.launch(), undefined, true)).toBe(true);
    expect(await w.cursor()).toBe("buy2");
    await w.db.close();
  });

  it("no while the node does not list the withdrawal yet", async () => {
    const w = await liveWorld();
    w.net.add("buy1");
    expect(await w.chain.catchUp(await w.launch(), "withdrawal")).toBe(false);
    w.net.add("withdrawal");
    expect(await w.chain.catchUp(await w.launch(), "withdrawal")).toBe(true);
    await w.db.close();
  });
});

/** Token accounts and a chain that accepts whatever it is sent. */
class TokenNet {
  readonly accounts = new Map<string, { frozen: boolean }>();
  sent = 0;
  constructor(private readonly mint: PublicKey) {}
  async getMultipleAccountsInfo(keys: PublicKey[]) {
    return keys.map((k) => {
      const a = this.accounts.get(k.toBase58());
      if (!a) return null;
      const data = Buffer.alloc(AccountLayout.span);
      AccountLayout.encode({
        mint: this.mint, owner: key(), amount: 5n, delegateOption: 0, delegate: PublicKey.default, state: a.frozen ? 2 : 1,
        isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default,
      }, data);
      return { data };
    });
  }
  async getLatestBlockhash() {
    return { blockhash: key().toBase58(), lastValidBlockHeight: 100 };
  }
  async simulateTransaction() {
    return { value: { err: null, logs: [] } };
  }
  async sendRawTransaction() {
    this.sent += 1;
    return `thaw-sig-${this.sent}`;
  }
  async confirmTransaction() {
    return { value: { err: null } };
  }
}

describe("watcher: unlocking buyers' accounts", () => {
  async function thawWorld(status: string) {
    const db = await freshDb();
    await newLaunch(db, "test");
    const freezer = Keypair.generate();
    const mint = key();
    await db.query(`UPDATE launches SET status=$1, freezer=$2, placeholder_mint=$3, withdrawn_lamports=1 WHERE id='test'`, [status, freezer.publicKey.toBase58(), mint.toBase58()]);
    const net = new TokenNet(mint);
    const add = async (onChain: { frozen: boolean } | null) => {
      const a = key().toBase58();
      if (onChain) net.accounts.set(a, onChain);
      await db.query(`INSERT INTO token_accounts (launch_id, address, owner, state) VALUES ('test',$1,'owner','frozen')`, [a]);
      return a;
    };
    const states = async () => (await db.query<{ state: string }>(`SELECT state FROM token_accounts WHERE launch_id='test'`)).rows.map((r) => r.state);
    const run = () => thawFinished(db, net as never, freezer, "mainnet-beta", 0, () => undefined);
    return { db, net, add, states, run };
  }

  it("unlocks them once the throw is fully paid out, skipping accounts that are gone or already unlocked", async () => {
    const w = await thawWorld("refunded");
    for (let i = 0; i < 12; i++) await w.add({ frozen: true });
    await w.add({ frozen: false });
    await w.add(null);
    expect(await w.run()).toBe(12);
    expect(w.net.sent).toBe(2);
    expect(await w.states()).toEqual(Array(14).fill("thawed"));
    expect(await w.run()).toBe(0);
    expect(w.net.sent).toBe(2);
    await w.db.close();
  });

  for (const status of ["live", "expired", "refunding", "airdropping", "halted"]) {
    it(`leaves them locked while the throw is '${status}'`, async () => {
      const w = await thawWorld(status);
      await w.add({ frozen: true });
      expect(await w.run()).toBe(0);
      expect(w.net.sent).toBe(0);
      expect(await w.states()).toEqual(["frozen"]);
      await w.db.close();
    });
  }
});

describe("watcher: liquidity that is not the treasury's", () => {
  async function watched(liquidity: { pool: bigint; ours: bigint }[]) {
    const w = await liveWorld();
    let reads = 0;
    const watcher = new Watcher(w.db, w.net as never, "test", null, {
      pollIntervalMs: 0, sweepIntervalMs: 0, priorityMicroLamports: 0, log: () => undefined,
      readLiquidity: async () => liquidity[Math.min(reads++, liquidity.length - 1)]!,
    });
    await watcher.init();
    return { ...w, watcher, reads: () => reads };
  }

  it("leaves a throw alone while the treasury owns all of the pool's liquidity", async () => {
    const w = await watched([{ pool: 500n, ours: 500n }]);
    expect(await w.watcher.checkOutsideLiquidity()).toBe(false);
    expect((await w.launch()).status).toBe("live");
    await w.db.close();
  });

  it("closes an open throw as soon as the pool holds more than the treasury's position", async () => {
    const w = await watched([{ pool: 620n, ours: 500n }]);
    expect(await w.watcher.checkOutsideLiquidity()).toBe(true);
    const l = await w.launch();
    expect(l.status).toBe("expired");
    expect(l.refs.outside).toMatchObject({ poolLiquidity: "620", ourLiquidity: "500" });
    const flags = await w.db.query<{ kind: string }>(`SELECT kind FROM flags WHERE launch_id='test'`);
    expect(flags.rows).toEqual([{ kind: "outside_liquidity" }]);
    await w.db.close();
  });

  it("does not close a throw on one inconsistent answer from the node", async () => {
    const w = await watched([{ pool: 620n, ours: 500n }, { pool: 500n, ours: 500n }]);
    expect(await w.watcher.checkOutsideLiquidity()).toBe(false);
    expect(w.reads()).toBe(2);
    expect((await w.launch()).status).toBe("live");
    await w.db.close();
  });

  it("does not look once the treasury has started withdrawing", async () => {
    const w = await watched([{ pool: 620n, ours: 0n }]);
    await w.db.query(`UPDATE launches SET status='expired', refs = refs || '{"withdrawTx": {"signature": "x", "lastValidBlockHeight": 1}}'::jsonb WHERE id='test'`);
    expect(await w.watcher.checkOutsideLiquidity()).toBe(false);
    expect(w.reads()).toBe(0);
    await w.db.close();
  });
});
