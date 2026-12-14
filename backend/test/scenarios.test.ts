import { afterEach, describe, expect, it } from "vitest";
import { armFailpoint, disarmFailpoints, FailpointError } from "../src/core/failpoint";
import { curveCostLamports, feeLamports, PUMP_REFERENCE } from "../src/core/curve";
import type { Db } from "../src/db/db";
import { abortLaunch, buildAirdropRun, buildRefundRun, evaluateLaunch, finishIfDone, markProposed, recordWithdrawal } from "../src/flows/flows";
import { getLaunch, launchTotals, setStatus, walletLedger } from "../src/ledger/ledger";
import { reconcile } from "../src/ledger/reconcile";
import { PayoutHalted, runPayout } from "../src/payout/engine";
import { getRun } from "../src/payout/manifest";
import type { SimPool } from "../src/sim/simPool";
import { BUDGET, FakeChain, freshDb, ingest, newLaunch, SHAPE, SOL } from "./helpers";

afterEach(() => disarmFailpoints());

const PAST = new Date(Date.now() + 2 * 86_400_000);

/** Fails a launch with `n` buyers and takes it to a proposed refund run. */
async function failedLaunch(n: number, chunkSize = 4): Promise<{ db: Db; pool: SimPool; chain: FakeChain; runId: number; paid: Map<string, bigint> }> {
  const db = await freshDb();
  const pool = await newLaunch(db, "test", { reserve: SOL });
  const paid = new Map<string, bigint>();
  for (let i = 0; i < n * 2; i++) {
    const w = `wallet${String(i % n).padStart(3, "0")}`;
    const s = await ingest(db, "test", pool.buy(w, BigInt(1 + (i * 13) % 7) * SOL / 10n));
    paid.set(w, (paid.get(w) ?? 0n) + s.solLamports);
  }
  expect(await evaluateLaunch(db, "test", PAST)).toBe("expired");
  const withdrawn = pool.withdrawAll(3n);
  await recordWithdrawal(db, "test", withdrawn, "withdrawsig");
  const rec = await reconcile(db, "test", "withdrawal", withdrawn, { checkRefundFunding: true });
  expect(rec.ok).toBe(true);
  const run = await buildRefundRun(db, "test", chunkSize);
  await markProposed(db, run.id, { batchIndex: 1 });
  return { db, pool, chain: new FakeChain(withdrawn + SOL), runId: run.id, paid };
}

describe("failure path: deadline passes below target", () => {
  it("refunds every wallet exactly what it paid, pool fees included", async () => {
    const { db, chain, runId, paid } = await failedLaunch(11);
    const p = await runPayout(db, runId, chain);
    expect(p.status).toBe("done");
    expect(chain.paid).toEqual(paid);
    await finishIfDone(db, await getRun(db, runId));
    expect((await getLaunch(db, "test")).status).toBe("refunded");
    const items = await db.query<{ status: string; signature: string | null }>(`SELECT status, signature FROM payout_items WHERE run_id=$1`, [runId]);
    expect(items.rows.every((r) => r.status === "confirmed" && !!r.signature)).toBe(true);
    await db.close();
  });

  it("the reserve only has to cover Meteora's protocol fee share", async () => {
    const { db, pool, chain, paid } = await failedLaunch(11);
    const owed = [...paid.values()].reduce((a, b) => a + b, 0n);
    const run = await db.query<{ id: string }>(`SELECT id FROM payout_runs`);
    await runPayout(db, Number(run.rows[0]!.id), chain);
    const usedFromReserve = SOL - chain.vault;
    expect(usedFromReserve).toBe(pool.protocolFees + 3n); // protocol share + rounding dust
    expect(owed).toBe(pool.principal + pool.lpFees + pool.protocolFees);
    await db.close();
  });

  it("running the payout again is a no-op", async () => {
    const { db, chain, runId, paid } = await failedLaunch(6);
    await runPayout(db, runId, chain);
    const calls = chain.executeCalls;
    await runPayout(db, runId, chain);
    await runPayout(db, runId, chain);
    expect(chain.executeCalls).toBe(calls);
    expect(chain.paid).toEqual(paid);
    await db.close();
  });

  it("building the manifest twice returns the same run; a different one is refused", async () => {
    const { db, runId } = await failedLaunch(6);
    const again = await buildRefundRun(db, "test", 4);
    expect(again.id).toBe(runId);
    await db.query(`UPDATE swaps SET sol_lamports = sol_lamports + 1 WHERE id = (SELECT MIN(id) FROM swaps)`);
    await expect(buildRefundRun(db, "test", 4)).rejects.toThrow(/different manifest/);
    await db.close();
  });
});

describe("script crash mid-payout", () => {
  for (const point of ["payout.before_execute", "payout.after_execute", "payout.after_record"]) {
    it(`crash at ${point}: restart pays everyone exactly once`, async () => {
      const { db, chain, runId, paid } = await failedLaunch(13, 3);
      // Let two chunks through, then die on the third.
      await runPayoutUntilCrash(db, runId, chain, point, 2);
      const partial = [...chain.paid.values()].reduce((a, b) => a + b, 0n);
      const owed = [...paid.values()].reduce((a, b) => a + b, 0n);
      expect(partial).toBeGreaterThan(0n);
      expect(partial).toBeLessThan(owed);

      const p = await runPayout(db, runId, chain);
      expect(p.status).toBe("done");
      expect(chain.paid).toEqual(paid);
      if (point === "payout.after_execute") expect(p.recoveredChunks).toBe(1);
      const log = await db.query<{ status: string }>(`SELECT status FROM tx_log WHERE kind='payout_refund'`);
      const confirmedOrRecovered = log.rows.filter((r) => r.status === "confirmed" || r.status === "recovered").length;
      expect(confirmedOrRecovered).toBe(p.totalChunks);
      await db.close();
    });
  }

  it("is safe even if the chain would allow a duplicate send", async () => {
    const { db, chain: guarded, runId, paid } = await failedLaunch(9, 2);
    const naive = new FakeChain(guarded.vault, false); // no at-most-once protection
    await runPayoutUntilCrash(db, runId, naive, "payout.after_execute", 1);
    await runPayoutUntilCrash(db, runId, naive, "payout.after_execute", 1);
    await runPayout(db, runId, naive);
    expect(naive.paid).toEqual(paid);
    await db.close();
  });

  it("crashes repeatedly at every chunk and still converges", async () => {
    const { db, chain, runId, paid } = await failedLaunch(10, 2);
    const points = ["payout.before_execute", "payout.after_execute", "payout.after_record"];
    for (let i = 0; i < 40; i++) {
      armFailpoint(points[i % 3]!);
      try {
        const p = await runPayout(db, runId, chain);
        if (p.status === "done") break;
      } catch (e) {
        if (!(e instanceof FailpointError)) throw e;
      }
    }
    disarmFailpoints();
    expect((await runPayout(db, runId, chain)).status).toBe("done");
    expect(chain.paid).toEqual(paid);
    await db.close();
  });
});

async function runPayoutUntilCrash(db: Db, runId: number, chain: FakeChain, point: string, chunksFirst: number): Promise<void> {
  // The failpoint fires on its first hit, so let `chunksFirst` chunks run by re-arming after them.
  let seen = 0;
  const orig = chain.executeChunk.bind(chain);
  chain.executeChunk = async (run, idx, items) => {
    if (seen === chunksFirst) armFailpoint(point);
    seen += 1;
    return orig(run, idx, items);
  };
  if (point === "payout.before_execute" && chunksFirst === 0) armFailpoint(point);
  await expect(runPayout(db, runId, chain)).rejects.toBeInstanceOf(FailpointError);
  chain.executeChunk = orig;
  disarmFailpoints();
}

describe("payout gates", () => {
  it("refuses to pay a run that has not been approved", async () => {
    const { db, chain, runId } = await failedLaunch(4);
    chain.approved = false;
    await expect(runPayout(db, runId, chain)).rejects.toThrow(/not approved/);
    expect(chain.executeCalls).toBe(0);
    await db.close();
  });

  it("halts if the manifest was altered after it was hashed", async () => {
    const { db, chain, runId } = await failedLaunch(4);
    await db.query(`UPDATE payout_items SET amount = amount + 1000 WHERE run_id=$1 AND seq=0`, [runId]);
    await expect(runPayout(db, runId, chain)).rejects.toBeInstanceOf(PayoutHalted);
    expect(chain.executeCalls).toBe(0);
    expect((await getLaunch(db, "test")).status).toBe("halted");
    await db.close();
  });

  it("halts if a later reconciliation fails", async () => {
    const { db, chain, runId } = await failedLaunch(4);
    await reconcile(db, "test", "withdrawal", 1n);
    await expect(runPayout(db, runId, chain)).rejects.toBeInstanceOf(PayoutHalted);
    expect(chain.executeCalls).toBe(0);
    await db.close();
  });

  it("will not build refunds for a launch that has not expired", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    await ingest(db, "test", pool.buy("a", SOL));
    expect(await evaluateLaunch(db, "test")).toBe("live");
    await expect(buildRefundRun(db, "test", 4)).rejects.toThrow(/expired/);
    await db.close();
  });
});

describe("partial fills", () => {
  it("the buy that crosses the top of the range is filled partially and charged only for the fill", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db);
    await ingest(db, "test", pool.buy("early", 60n * SOL));
    const last = await ingest(db, "test", pool.buy("late", 500n * SOL)); // far more than is left
    expect(pool.soldOut).toBe(true);
    expect(last.solLamports).toBeLessThan(40n * SOL);
    expect(pool.buy("toolate", SOL)).toBeNull();
    const t = await launchTotals(db, "test");
    expect(t.principalLamports).toBe(pool.principal);
    const off = SHAPE.selloutLamports - pool.principal;
    expect(off > -1000n && off < 1000n).toBe(true);
    expect(await evaluateLaunch(db, "test")).toBe("target_reached");
    await db.close();
  });

  it("a partly filled pool at the deadline refunds; nobody is charged for unfilled SOL", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db, "test", { reserve: SOL });
    const a = await ingest(db, "test", pool.buy("a", 30n * SOL));
    const b = await ingest(db, "test", pool.buy("b", 25n * SOL));
    expect(await evaluateLaunch(db, "test")).toBe("live");
    expect(await evaluateLaunch(db, "test", PAST)).toBe("expired");
    const withdrawn = pool.withdrawAll();
    await recordWithdrawal(db, "test", withdrawn, "w");
    expect((await reconcile(db, "test", "withdrawal", withdrawn, { checkRefundFunding: true })).ok).toBe(true);
    const run = await buildRefundRun(db, "test", 10);
    await markProposed(db, run.id, {});
    const chain = new FakeChain(withdrawn + SOL);
    await runPayout(db, run.id, chain);
    expect(chain.paid.get("a")).toBe(a.solLamports);
    expect(chain.paid.get("b")).toBe(b.solLamports);
    await db.close();
  });
});

describe("success path: target reached", () => {
  async function soldOut(): Promise<{ db: Db; pool: SimPool; withdrawn: bigint }> {
    const db = await freshDb();
    const pool = await newLaunch(db);
    let i = 0;
    while (!pool.soldOut) {
      await ingest(db, "test", pool.buy(`buyer${String(i % 17).padStart(2, "0")}`, BigInt(2 + (i * 5) % 9) * SOL));
      i++;
    }
    expect(await evaluateLaunch(db, "test")).toBe("target_reached");
    const withdrawn = pool.withdrawAll(5n);
    await recordWithdrawal(db, "test", withdrawn, "w");
    expect((await reconcile(db, "test", "withdrawal", withdrawn)).ok).toBe(true);
    return { db, pool, withdrawn };
  }

  it("the withdrawal covers the whole pump.fun curve plus fees", async () => {
    const { db, withdrawn } = await soldOut();
    const cost = curveCostLamports(PUMP_REFERENCE);
    const need = cost + feeLamports(cost, 125n) + SOL / 10n;
    expect(withdrawn).toBeGreaterThanOrEqual(need);
    expect(withdrawn).toBeGreaterThanOrEqual(BUDGET.targetLamports);
    await db.close();
  });

  it("an aborted launch refunds every buyer exactly, and cannot be aborted after the pump.fun buy", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db, "test", { reserve: 2n * SOL });
    for (let i = 0; !pool.soldOut; i++) await ingest(db, "test", pool.buy(`buyer${i % 11}`, BigInt(3 + (i % 5)) * SOL));
    expect(await evaluateLaunch(db, "test")).toBe("target_reached");
    const withdrawn = pool.withdrawAll(5n);
    await recordWithdrawal(db, "test", withdrawn, "w");
    expect((await reconcile(db, "test", "withdrawal", withdrawn)).ok).toBe(true);
    await setStatus(db, "test", ["target_reached"], "withdrawn");

    expect(await abortLaunch(db, "test", "pump.fun raised its price")).toEqual({ refundsFunded: true });
    expect((await getLaunch(db, "test")).status).toBe("expired");
    const run = await buildRefundRun(db, "test", 10);
    await markProposed(db, run.id, {});
    const chain = new FakeChain(withdrawn + 2n * SOL);
    await runPayout(db, run.id, chain);
    for (const w of await walletLedger(db, "test")) expect(chain.paid.get(w.wallet)).toBe(w.paidLamports);

    const db2 = await freshDb();
    await newLaunch(db2);
    await db2.query(`UPDATE launches SET status='withdrawn', launch_signature='done' WHERE id='test'`);
    await expect(abortLaunch(db2, "test", "x")).rejects.toThrow(/already happened/);
    await db.close();
    await db2.close();
  });

  it("airdrops the real coin pro rata to placeholder holdings, to the last unit", async () => {
    const { db } = await soldOut();
    const realTokens = PUMP_REFERENCE.realTokenReserves;
    await db.query(`UPDATE launches SET real_mint='RealMint111', real_tokens_bought=$1, launch_signature='launchsig' WHERE id='test'`, [realTokens.toString()]);
    await setStatus(db, "test", ["target_reached"], "withdrawn");
    await setStatus(db, "test", ["withdrawn"], "launched");
    const run = await buildAirdropRun(db, "test", 5);
    expect(run.totalAmount).toBe(realTokens);
    await markProposed(db, run.id, {});
    const chain = new FakeChain(realTokens);
    const p = await runPayout(db, run.id, chain);
    expect(p.status).toBe("done");
    expect(chain.vault).toBe(0n);
    // The placeholder was sold 1:1 against the curve's supply, so each wallet's
    // airdrop equals its placeholder balance (give or take one base unit).
    for (const r of await walletLedger(db, "test")) {
      const got = chain.paid.get(r.wallet)!;
      const d = got - r.netTokens;
      expect(d >= -1n && d <= 1n).toBe(true);
    }
    await finishIfDone(db, await getRun(db, run.id));
    expect((await getLaunch(db, "test")).status).toBe("complete");
    await db.close();
  });

  it("a launch that hit its target is not expired by a late deadline check", async () => {
    const { db } = await soldOut();
    expect(await evaluateLaunch(db, "test", PAST)).toBe("target_reached");
    await db.close();
  });
});

describe("the buy/freeze race", () => {
  it("a sandwich that lands before the freeze is netted, flagged, and covered by the reserve", async () => {
    const db = await freshDb();
    const RESERVE = 20n * SOL; // must exceed what an attacker can extract; bounded in practice by the victim's slippage limit
    const pool = await newLaunch(db, "test", { reserve: RESERVE });
    const front = await ingest(db, "test", pool.buy("attacker", 10n * SOL));
    const victim = await ingest(db, "test", pool.buy("victim", 30n * SOL));
    const back = await ingest(db, "test", pool.sell("attacker", front.tokenAmount));
    pool.freeze("attacker");
    pool.freeze("victim");
    expect(() => pool.sell("victim", 1n)).toThrow(/frozen/);
    const profit = back.solLamports - front.solLamports;
    expect(profit).toBeGreaterThan(0n);

    await evaluateLaunch(db, "test", PAST);
    const withdrawn = pool.withdrawAll();
    await recordWithdrawal(db, "test", withdrawn, "w");
    // The ledger still matches the chain exactly: sells are part of it.
    const rec = await reconcile(db, "test", "withdrawal", withdrawn, { checkRefundFunding: true });
    expect(rec.ok).toBe(true);
    expect(rec.diffLamports).toBe(0n);

    const run = await buildRefundRun(db, "test", 10);
    await markProposed(db, run.id, {});
    const chain = new FakeChain(withdrawn + RESERVE);
    await runPayout(db, run.id, chain);
    expect(chain.paid.get("victim")).toBe(victim.solLamports); // made whole
    // The reserve absorbed exactly the attacker's profit plus Meteora's protocol fees.
    expect(RESERVE - chain.vault).toBe(profit + pool.protocolFees);
    expect(chain.paid.has("attacker")).toBe(false);
    const flags = await db.query<{ kind: string }>(`SELECT kind FROM flags WHERE wallet='attacker' ORDER BY kind`);
    expect(flags.rows.map((f) => f.kind)).toEqual(["negative_net", "sell"]);
    await db.close();
  });

  it("without a reserve the same attack halts the refund instead of underpaying", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db, "test", { reserve: 0n });
    const front = await ingest(db, "test", pool.buy("attacker", 10n * SOL));
    await ingest(db, "test", pool.buy("victim", 30n * SOL));
    await ingest(db, "test", pool.sell("attacker", front.tokenAmount));
    await evaluateLaunch(db, "test", PAST);
    const withdrawn = pool.withdrawAll();
    await recordWithdrawal(db, "test", withdrawn, "w");
    const rec = await reconcile(db, "test", "withdrawal", withdrawn, { checkRefundFunding: true });
    expect(rec.ok).toBe(false);
    await expect(buildRefundRun(db, "test", 10)).rejects.toThrow();
    expect((await getLaunch(db, "test")).status).toBe("halted");
    await db.close();
  });
});
