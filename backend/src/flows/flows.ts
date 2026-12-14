import { big, type Db } from "../db/db";
import { getLaunch, launchTotals, logTx, raiseFlag, setStatus, walletLedger, type LaunchStatus } from "../ledger/ledger";
import { latestPassing, reconcile } from "../ledger/reconcile";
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

/** After a successful launch, SOL left over in the treasury goes back pro rata to net SOL paid. */
export async function buildSurplusRun(db: Db, launchId: string, surplusLamports: bigint, chunkSize: number): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["launched", "airdropping", "complete"].includes(l.status)) throw new Error("surplus is only paid after a successful launch");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation");
  const rows = await walletLedger(db, launchId);
  return buildRun(db, { launchId, kind: "surplus", asset: "SOL", items: surplusItems(rows, surplusLamports), chunkSize, reconciliationId: recId });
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
