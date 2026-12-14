import { describe, expect, it } from "vitest";
import { launchTotals, recordSwap, refundLiabilities, walletLedger } from "../src/ledger/ledger";
import { reconcile } from "../src/ledger/reconcile";
import { freshDb, ingest, newLaunch, SOL } from "./helpers";

describe("ledger", () => {
  it("records each swap exactly once", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    const s = await ingest(db, "test", pool.buy("alice", 2n * SOL));
    expect(await recordSwap(db, "test", s)).toBe(false);
    expect(await recordSwap(db, "test", s)).toBe(false);
    const t = await launchTotals(db, "test");
    expect(t.swapCount).toBe(1);
    expect(t.buysLamports).toBe(2n * SOL);
    await db.close();
  });

  it("ledger principal and expected withdrawal match the pool to the lamport", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    for (let i = 0; i < 40; i++) await ingest(db, "test", pool.buy(`w${i % 9}`, BigInt(1 + (i * 37) % 11) * SOL / 4n));
    const t = await launchTotals(db, "test");
    expect(t.principalLamports).toBe(pool.principal);
    expect(t.lpFeesLamports).toBe(pool.lpFees);
    expect(t.protocolFeesLamports).toBe(pool.protocolFees);
    expect(t.expectedWithdrawLamports).toBe(pool.principal + pool.lpFees);
    expect(t.buysLamports).toBe(pool.principal + pool.lpFees + pool.protocolFees);
    await db.close();
  });

  it("nets a sell against the seller and flags it", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    const b = await ingest(db, "test", pool.buy("mallory", 5n * SOL));
    await ingest(db, "test", pool.buy("victim", 20n * SOL));
    const sell = await ingest(db, "test", pool.sell("mallory", b.tokenAmount));
    expect(sell.solLamports).toBeGreaterThan(5n * SOL); // sold into the victim's buy at a profit
    const rows = await walletLedger(db, "test");
    const m = rows.find((r) => r.wallet === "mallory")!;
    expect(m.netLamports).toBeLessThan(0n);
    expect(m.netTokens).toBe(0n);
    expect(refundLiabilities(rows)).toBe(20n * SOL);
    const flags = await db.query(`SELECT kind, wallet FROM flags WHERE launch_id='test'`);
    expect(flags.rows).toEqual([{ kind: "sell", wallet: "mallory" }]);
    await db.close();
  });
});

describe("reconciliation gate", () => {
  it("passes when withdrawn equals the ledger, allowing rounding dust", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db, "test", { reserve: SOL });
    for (let i = 0; i < 12; i++) await ingest(db, "test", pool.buy(`w${i}`, SOL));
    const r = await reconcile(db, "test", "withdrawal", pool.withdrawAll(7n), { checkRefundFunding: true });
    expect(r.ok).toBe(true);
    expect(r.diffLamports).toBe(-7n);
    await db.close();
  });

  it("halts when the ledger is missing a swap", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    await ingest(db, "test", pool.buy("a", 3n * SOL));
    pool.buy("ghost", 2n * SOL); // on chain, never ingested
    const r = await reconcile(db, "test", "withdrawal", pool.withdrawAll());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/missing swaps/);
    const l = await db.query<{ status: string }>(`SELECT status FROM launches WHERE id='test'`);
    expect(l.rows[0]!.status).toBe("halted");
    await db.close();
  });

  it("halts when the withdrawal is short", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    await ingest(db, "test", pool.buy("a", 3n * SOL));
    const r = await reconcile(db, "test", "withdrawal", pool.withdrawAll() - SOL / 100n);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/short/);
    await db.close();
  });

  it("halts a refund when withdrawn plus reserve cannot cover what is owed", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db, "test", { reserve: 0n });
    await ingest(db, "test", pool.buy("a", 3n * SOL));
    // Meteora kept its protocol share, so withdrawn < paid; with no reserve the refund is unfunded.
    const r = await reconcile(db, "test", "withdrawal", pool.withdrawAll(), { checkRefundFunding: true });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/exceed/);
    await db.close();
  });
});
