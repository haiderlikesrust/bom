import { big, type Db } from "../db/db";
import { getLaunch, launchTotals, logTx, raiseFlag, setStatus, walletLedger, type LaunchStatus } from "../ledger/ledger";
import { latestPassing, reconcile, type ReconcileResult } from "../ledger/reconcile";
import { airdropItems, buildRun, refundItems, surplusItems, type PayoutRun } from "../payout/manifest";

/**
 * Decides the fate of a live launch. Success is checked first, so a launch
 * that reached its target is never expired by a late-running watcher.
 */
export async function evaluateLaunch(db: Db, launchId: string, now: Date = new Date()): Promise<LaunchStatus> {
  const l = await getLaunch(db, launchId);
  if (l.status !== "live") return l.status;
  const totals = await launchTotals(db, launchId);
  if (totals.principalLamports >= big(l.target_lamports)) {
    await setStatus(db, launchId, ["live"], "target_reached");
    return "target_reached";
  }
  if (now.getTime() >= new Date(l.deadline).getTime()) {
    await setStatus(db, launchId, ["live"], "expired");
    return "expired";
  }
  return "live";
}

/**
 * Abandons a launch that reached its target but cannot be completed on
 * pump.fun (for example because pump.fun's price for the curve rose above what
 * was raised). The launch moves to the refund path, so every buyer gets their
 * SOL back. Refused once the pump.fun purchase has happened. If the liquidity
 * was already withdrawn, the withdrawal is reconciled again, this time also
 * proving that the refunds are fully funded.
 */
export async function abortLaunch(db: Db, launchId: string, reason: string): Promise<{ refundsFunded: boolean | null }> {
  const l = await getLaunch(db, launchId);
  if (l.launch_signature) throw new Error("the pump.fun launch already happened; it cannot be aborted");
  if (!["target_reached", "withdrawn"].includes(l.status)) {
    throw new Error(`only a launch that reached its target and has not launched can be aborted; '${launchId}' is '${l.status}'`);
  }
  await setStatus(db, launchId, ["target_reached", "withdrawn"], "expired");
  await db.query(`UPDATE launches SET refs = refs || $2::jsonb, updated_at=now() WHERE id=$1`, [launchId, JSON.stringify({ aborted: reason })]);
  await logTx(db, launchId, "launch_abort", "confirmed", null, { reason });
  if (l.withdrawn_lamports === null) return { refundsFunded: null };
  const rec = await reconcile(db, launchId, "withdrawal", big(l.withdrawn_lamports), { checkRefundFunding: true });
  return { refundsFunded: rec.ok };
}

/** Records the treasury's liquidity withdrawal. Reconciliation runs separately, before any payout. */
export async function recordWithdrawal(db: Db, launchId: string, lamports: bigint, signature: string): Promise<void> {
  await db.query(
    `UPDATE launches SET withdrawn_lamports=$2, withdraw_signature=$3, updated_at=now() WHERE id=$1`,
    [launchId, lamports.toString(), signature],
  );
}

/**
 * Books a confirmed withdrawal: records it, reconciles it against the ledger
 * (for a failed throw, also proving the refunds are fully funded) and, for a
 * throw that reached its target, moves it on to the launch. A mismatch halts
 * the throw; the caller must not pay anything out when `ok` is false.
 */
export async function settleWithdrawal(
  db: Db, launchId: string, withdrawn: bigint, signature: string, detail: Record<string, unknown> = {},
): Promise<ReconcileResult> {
  const l = await getLaunch(db, launchId);
  if (l.withdrawn_lamports === null) {
    await recordWithdrawal(db, launchId, withdrawn, signature);
    await logTx(db, launchId, "withdraw", "confirmed", signature, { lamports: withdrawn.toString(), ...detail });
  }
  const rec = await reconcile(db, launchId, "withdrawal", withdrawn, { checkRefundFunding: l.status === "expired" });
  if (rec.ok && l.status === "target_reached") await setStatus(db, launchId, ["target_reached"], "withdrawn");
  return rec;
}

/** Books the pump.fun purchase: the coin, how many units the treasury now holds and what they cost. */
export async function recordLaunch(
  db: Db, launchId: string, a: { signature: string; mint: string; tokens: bigint; costLamports: bigint },
): Promise<void> {
  const l = await getLaunch(db, launchId);
  if (l.launch_signature) return;
  await db.query(
    `UPDATE launches SET launch_signature=$2, real_mint=$3, real_tokens_bought=$4, launch_cost_lamports=$5, updated_at=now() WHERE id=$1`,
    [launchId, a.signature, a.mint, a.tokens.toString(), a.costLamports.toString()]);
  await logTx(db, launchId, "pump_launch", "confirmed", a.signature, { mint: a.mint, tokens: a.tokens.toString(), costLamports: a.costLamports.toString() });
  await setStatus(db, launchId, ["withdrawn"], "launched");
}

/** pump.fun's price for the curve is more than this throw raised plus its reserve. */
export class LaunchUnaffordable extends Error {}

/** Rent and fees the launch transaction needs on top of the price of the curve. */
export const LAUNCH_RENT_LAMPORTS = 30_000_000n;

/**
 * The most the treasury may spend buying a throw's curve, or null when the
 * throw cannot afford it. The treasury holds other throws' SOL too, so a throw
 * may only spend what it raised plus its own reserve: the quoted price with 1%
 * slack, capped at that budget.
 */
export function launchSpendLimit(quotedCost: bigint, withdrawn: bigint, reserve: bigint): bigint | null {
  const budget = withdrawn + reserve;
  if (quotedCost + LAUNCH_RENT_LAMPORTS > budget) return null;
  const withSlack = quotedCost + quotedCost / 100n;
  return withSlack < budget - LAUNCH_RENT_LAMPORTS ? withSlack : budget - LAUNCH_RENT_LAMPORTS;
}

/**
 * Refund manifest: each wallet gets exactly its net SOL paid. Requires the
 * launch to have failed and a passing post-withdrawal reconciliation that
 * also proved the refunds are fully funded.
 */
export async function buildRefundRun(db: Db, launchId: string, chunkSize: number): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["expired", "refunding"].includes(l.status)) {
    throw new Error(`refunds need an expired launch; '${launchId}' is '${l.status}'`);
  }
  if (l.withdrawn_lamports === null) throw new Error("liquidity has not been withdrawn yet");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation; run reconcile first");
  const rows = await walletLedger(db, launchId);
  for (const r of rows) {
    if (r.netLamports < 0n) {
      await raiseFlag(db, launchId, "negative_net", r.wallet, null, {
        netLamports: r.netLamports.toString(), note: "took out more SOL than it paid in; receives no refund",
      });
    }
  }
  const run = await buildRun(db, { launchId, kind: "refund", asset: "SOL", items: refundItems(rows), chunkSize, reconciliationId: recId });
  await setStatus(db, launchId, ["expired", "refunding"], "refunding");
  return run;
}

/** Airdrop manifest: the real coin split pro rata to net placeholder tokens in the ledger. */
export async function buildAirdropRun(db: Db, launchId: string, chunkSize: number): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["launched", "airdropping"].includes(l.status)) {
    throw new Error(`airdrop needs a launched coin; '${launchId}' is '${l.status}'`);
  }
  const total = big(l.real_tokens_bought);
  if (total <= 0n || !l.real_mint) throw new Error("real coin purchase has not been recorded");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation; run reconcile first");
  const rows = await walletLedger(db, launchId);
  const run = await buildRun(db, { launchId, kind: "airdrop", asset: l.real_mint, items: airdropItems(rows, total), chunkSize, reconciliationId: recId });
  await setStatus(db, launchId, ["launched", "airdropping"], "airdropping");
  return run;
}

/**
 * After a successful launch, SOL left over in the treasury goes back pro rata
 * to net SOL paid. Shares below `minShareLamports` are not sent: a transfer
 * smaller than an account's rent minimum fails if the wallet has been emptied,
 * and one failing transfer would hold up everyone else's.
 */
export async function buildSurplusRun(db: Db, launchId: string, surplusLamports: bigint, chunkSize: number, minShareLamports = 0n): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["launched", "airdropping", "complete"].includes(l.status)) throw new Error("surplus is only paid after a successful launch");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation");
  const rows = await walletLedger(db, launchId);
  return buildRun(db, { launchId, kind: "surplus", asset: "SOL", items: surplusItems(rows, surplusLamports, minShareLamports), chunkSize, reconciliationId: recId });
}

export async function markProposed(db: Db, runId: number, onchainRef: Record<string, unknown>): Promise<void> {
  await db.query(
    `UPDATE payout_runs SET status='proposed', onchain_ref=$2::jsonb, updated_at=now() WHERE id=$1 AND status IN ('built','proposed')`,
    [runId, JSON.stringify(onchainRef)],
  );
}

/** Closes out the launch once its payout run is done. */
export async function finishIfDone(db: Db, run: PayoutRun): Promise<void> {
  const r = await db.query<{ status: string }>(`SELECT status FROM payout_runs WHERE id=$1`, [run.id]);
  if (r.rows[0]?.status !== "done") return;
  if (run.kind === "refund") await setStatus(db, run.launchId, ["refunding"], "refunded");
  if (run.kind === "airdrop") await setStatus(db, run.launchId, ["airdropping"], "complete");
}
