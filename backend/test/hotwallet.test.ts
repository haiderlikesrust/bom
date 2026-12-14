import { Keypair, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { attemptOutcome, AttemptInFlight } from "../src/chain/attempt";
import { HotWalletPayoutExecutor } from "../src/chain/hotPayout";
import { addressOf, loadKeypair } from "../src/chain/keys";
import type { Db } from "../src/db/db";
import { buildRefundRun, evaluateLaunch, markProposed, recordWithdrawal } from "../src/flows/flows";
import { reconcile } from "../src/ledger/reconcile";
import { runPayout } from "../src/payout/engine";
import { getRun } from "../src/payout/manifest";
import { freshDb, ingest, newLaunch, SOL } from "./helpers";

/**
 * A chain small enough to reason about: transactions that were sent sit in
 * `sent`; `land()` confirms them and pays out; `height` is the block height.
 * It records every broadcast, so a test can count exactly how often money moved.
 */
class FakeNet {
  height = 1_000;
  readonly sent: string[] = [];
  readonly status = new Map<string, { err: unknown; confirmationStatus: string }>();
  autoLand = true;
  failNext = false;
  simulateError: unknown = null;

  private sig(raw: Uint8Array): string {
    return bs58.encode(VersionedTransaction.deserialize(raw).signatures[0]!);
  }
  async getLatestBlockhash() {
    return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: this.height + 150 };
  }
  async simulateTransaction() {
    return { value: { err: this.simulateError, logs: [], unitsConsumed: 1 } };
  }
  async sendRawTransaction(raw: Uint8Array) {
    const s = this.sig(raw);
    this.sent.push(s);
    if (this.autoLand) this.land(s);
    return s;
  }
  land(signature: string) {
    this.status.set(signature, { err: this.failNext ? { InstructionError: [0, "Custom"] } : null, confirmationStatus: "confirmed" });
    this.failNext = false;
  }
  async confirmTransaction(a: { signature: string }) {
    const st = this.status.get(a.signature);
    if (!st) throw new Error("block height exceeded: the transaction expired");
    return { value: { err: st.err } };
  }
  async getSignatureStatuses(sigs: string[]) {
    return { value: sigs.map((s) => this.status.get(s) ?? null) };
  }
  async getBlockHeight() {
    return this.height;
  }
}

/** A failed throw with a built and released refund run: `buyers` wallets in chunks of two. */
async function refundRun(buyers: number) {
  const db = await freshDb();
  const pool = await newLaunch(db, "test", { reserve: SOL });
  const wallets = Array.from({ length: buyers }, () => Keypair.generate().publicKey.toBase58());
  for (const w of wallets) await ingest(db, "test", pool.buy(w, SOL));
  await db.query(`UPDATE launches SET deadline = now() - interval '1 minute' WHERE id='test'`);
  await evaluateLaunch(db, "test");
  const withdrawn = pool.withdrawAll(0n);
  await recordWithdrawal(db, "test", withdrawn, "withdraw-sig");
  await reconcile(db, "test", "withdrawal", withdrawn, { checkRefundFunding: true });
  const run = await buildRefundRun(db, "test", 2);
  await markProposed(db, run.id, {});
  const net = new FakeNet();
  const treasury = Keypair.generate();
  const exec = () => new HotWalletPayoutExecutor({ db, conn: net as never, treasury, waitMs: 0, pollMs: 1 });
  return { db, net, run, exec, treasury };
}

const chunkRows = async (db: Db, runId: number) =>
  (await db.query<{ status: string; signature: string | null }>(`SELECT status, signature FROM payout_chunks WHERE run_id=$1 ORDER BY chunk_index`, [runId])).rows;

describe("what became of an earlier transaction", () => {
  const a = { signature: "sig", lastValidBlockHeight: 1_150 };
  const net = (height: number, st: { err: unknown; confirmationStatus: string } | null) =>
    ({ getBlockHeight: async () => height, getSignatureStatuses: async () => ({ value: [st] }) }) as never;

  it("landed when it confirmed without error", async () => {
    expect(await attemptOutcome(net(1_000, { err: null, confirmationStatus: "confirmed" }), a, { waitMs: 0 })).toBe("landed");
    expect(await attemptOutcome(net(9_999, { err: null, confirmationStatus: "finalized" }), a, { waitMs: 0 })).toBe("landed");
  });

  it("failed when it confirmed with an error", async () => {
    expect(await attemptOutcome(net(1_000, { err: { x: 1 }, confirmationStatus: "confirmed" }), a, { waitMs: 0 })).toBe("failed");
  });

  it("expired only when it was never seen and its last valid block is well behind", async () => {
    expect(await attemptOutcome(net(1_183, null), a, { waitMs: 0 })).toBe("expired");
  });

  it("refuses to guess while it could still land", async () => {
    // Not seen, not yet expired.
    await expect(attemptOutcome(net(1_100, null), a, { waitMs: 0 })).rejects.toBeInstanceOf(AttemptInFlight);
    // Just past its last valid block, inside the safety margin.
    await expect(attemptOutcome(net(1_160, null), a, { waitMs: 0 })).rejects.toBeInstanceOf(AttemptInFlight);
    // Seen by one node but not confirmed: a fork could still drop or keep it.
    await expect(attemptOutcome(net(9_999, { err: null, confirmationStatus: "processed" }), a, { waitMs: 0 })).rejects.toBeInstanceOf(AttemptInFlight);
    await expect(attemptOutcome(net(9_999, { err: { x: 1 }, confirmationStatus: "processed" }), a, { waitMs: 0 })).rejects.toBeInstanceOf(AttemptInFlight);
  });
});

describe("paying from the hot wallet", () => {
  it("pays every chunk once and records each signature", async () => {
    const { db, net, run, exec } = await refundRun(5);
    const p = await runPayout(db, run.id, exec());
    expect(p).toMatchObject({ status: "done", confirmedChunks: 3, totalChunks: 3, recoveredChunks: 0 });
    expect(net.sent).toHaveLength(3);
    expect((await chunkRows(db, run.id)).map((c) => c.signature)).toEqual(net.sent);
    // Running it again sends nothing.
    await runPayout(db, run.id, exec());
    expect(net.sent).toHaveLength(3);
    await db.close();
  });

  it("writes the signature down before it sends", async () => {
    const { db, net, run, exec } = await refundRun(2);
    let stored: string | null = null;
    const send = net.sendRawTransaction.bind(net);
    net.sendRawTransaction = async (raw: Uint8Array) => {
      stored = (await chunkRows(db, run.id))[0]!.signature;
      return send(raw);
    };
    await runPayout(db, run.id, exec());
    expect(stored).toBe(net.sent[0]);
    await db.close();
  });

  it("does not pay again when the process died after sending and the transaction landed", async () => {
    const { db, net, run, exec } = await refundRun(4);
    net.autoLand = false; // sent, but we never hear back: confirmation throws
    await expect(runPayout(db, run.id, exec())).rejects.toThrow(/expired/);
    expect(net.sent).toHaveLength(1);
    net.land(net.sent[0]!); // it did land after all
    net.autoLand = true;
    const p = await runPayout(db, run.id, exec());
    expect(p).toMatchObject({ status: "done", recoveredChunks: 1 });
    // Chunk 0 was recovered from the chain, not sent a second time.
    expect(net.sent).toHaveLength(2);
    expect((await chunkRows(db, run.id))[0]).toMatchObject({ status: "confirmed", signature: net.sent[0] });
    await db.close();
  });

  it("waits rather than paying again while the earlier transaction could still land", async () => {
    const { db, net, run, exec } = await refundRun(2);
    net.autoLand = false;
    await expect(runPayout(db, run.id, exec())).rejects.toThrow(/expired/);
    await expect(runPayout(db, run.id, exec())).rejects.toBeInstanceOf(AttemptInFlight);
    net.height += 150; // at its last valid block, still inside the margin
    await expect(runPayout(db, run.id, exec())).rejects.toBeInstanceOf(AttemptInFlight);
    expect(net.sent).toHaveLength(1);
    await db.close();
  });

  it("sends a fresh transaction once the earlier one has provably expired", async () => {
    const { db, net, run, exec } = await refundRun(2);
    net.autoLand = false;
    await expect(runPayout(db, run.id, exec())).rejects.toThrow(/expired/);
    net.height += 400;
    net.autoLand = true;
    const p = await runPayout(db, run.id, exec());
    expect(p.status).toBe("done");
    expect(net.sent).toHaveLength(2);
    expect(net.sent[1]).not.toBe(net.sent[0]);
    expect((await chunkRows(db, run.id))[0]!.signature).toBe(net.sent[1]);
    await db.close();
  });

  it("pays again after a transaction that failed on chain, since that one moved nothing", async () => {
    const { db, net, run, exec } = await refundRun(2);
    net.failNext = true;
    await expect(runPayout(db, run.id, exec())).rejects.toThrow(/failed on chain/);
    const p = await runPayout(db, run.id, exec());
    expect(p.status).toBe("done");
    expect(net.sent).toHaveLength(2);
    await db.close();
  });

  it("sends nothing when the simulation fails", async () => {
    const { db, net, run, exec } = await refundRun(2);
    net.simulateError = { InsufficientFundsForRent: {} };
    await expect(runPayout(db, run.id, exec())).rejects.toThrow(/simulation failed/);
    expect(net.sent).toHaveLength(0);
    expect((await chunkRows(db, run.id))[0]!.signature).toBeNull();
    await db.close();
  });

  it("lets only one of two processes pay the same chunk", async () => {
    const { db, net, run, exec } = await refundRun(2);
    const fresh = await getRun(db, run.id);
    const items = [{ seq: 0, chunkIndex: 0, wallet: Keypair.generate().publicKey.toBase58(), amount: 1n }];
    const a = exec(), b = exec();
    // Both look at the chain and both see an unpaid chunk.
    expect(await a.chunkState(fresh, 0)).toEqual({ executed: false });
    expect(await b.chunkState(fresh, 0)).toEqual({ executed: false });
    await a.executeChunk(fresh, 0, items as never);
    await expect(b.executeChunk(fresh, 0, items as never)).rejects.toThrow(/another process/);
    expect(net.sent).toHaveLength(1);
    // And it will not pay a chunk whose state it has not just read.
    await expect(exec().executeChunk(fresh, 0, items as never)).rejects.toThrow(/must be read from the chain/);
    await db.close();
  });
});

describe("wallet keys from settings", () => {
  const kp = Keypair.generate();
  const address = kp.publicKey.toBase58();

  it("reads a base58 private key as a wallet app exports it", () => {
    expect(loadKeypair(bs58.encode(kp.secretKey), "X").publicKey.toBase58()).toBe(address);
    expect(loadKeypair(`  ${bs58.encode(kp.secretKey)}\n`, "X").publicKey.toBase58()).toBe(address);
  });

  it("reads a JSON array and a 32 byte seed", () => {
    expect(loadKeypair(JSON.stringify([...kp.secretKey]), "X").publicKey.toBase58()).toBe(address);
    expect(loadKeypair(bs58.encode(kp.secretKey.slice(0, 32)), "X").publicKey.toBase58()).toBe(address);
  });

  it("says what is wrong without repeating the secret", () => {
    expect(() => loadKeypair(undefined, "FREEZER_KEYPAIR")).toThrow(/FREEZER_KEYPAIR is not configured/);
    expect(() => loadKeypair("   ", "FREEZER_KEYPAIR")).toThrow(/not configured/);
    const bad = "[1,2,3";
    expect(() => loadKeypair(bad, "FREEZER_KEYPAIR")).toThrow(/not a valid private key/);
    const short = bs58.encode(kp.secretKey.slice(0, 40));
    let message = "";
    try { loadKeypair(short, "FREEZER_KEYPAIR"); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/40 bytes/);
    expect(message).not.toContain(short);
  });

  it("takes a wallet's address from its setting or its key, and rejects a pair that disagrees", () => {
    const secret = bs58.encode(kp.secretKey);
    expect(addressOf(undefined, undefined, "TREASURY")).toBeNull();
    expect(addressOf(address, undefined, "TREASURY")?.toBase58()).toBe(address);
    expect(addressOf(undefined, secret, "TREASURY")?.toBase58()).toBe(address);
    expect(addressOf(address, secret, "TREASURY")?.toBase58()).toBe(address);
    expect(() => addressOf(Keypair.generate().publicKey.toBase58(), secret, "TREASURY")).toThrow(/TREASURY_PUBKEY is not the address of TREASURY_KEYPAIR/);
  });
});

describe("settings", () => {
  it("treats a variable left blank as not set", async () => {
    const { parseConfig } = await import("../src/core/config");
    const cfg = parseConfig({ RPC_URL: "", DATABASE_URL: "  ", FREEZER_KEYPAIR: "", PLATFORM_TOKEN_MINT: "", POOL_FEE_BPS: "" });
    expect(cfg.RPC_URL).toBe("https://api.mainnet-beta.solana.com");
    expect(cfg.DATABASE_URL).toBe("pglite://.pglite");
    expect(cfg.FREEZER_KEYPAIR).toBeUndefined();
    expect(cfg.PLATFORM_TOKEN_MINT).toBeUndefined();
    expect(cfg.POOL_FEE_BPS).toBe(50);
  });
});
