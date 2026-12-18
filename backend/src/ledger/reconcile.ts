import { big, type Db } from "../db/db";
import { halt, launchTotals, payableLedger, refundLiabilities, type LaunchTotals } from "./ledger";

export interface ReconcileResult {
  id: number;
  ok: boolean;
  expectedLamports: bigint;
  actualLamports: bigint;
  diffLamports: bigint;
  toleranceLamports: bigint;
  reason?: string;
}

/**
 * Rounding inside the pool never favours the withdrawer, so a few lamports per
 * swap can stay behind. Anything beyond that, in either direction, means the
 * ledger and the chain disagree and nothing may be paid out.
 */
export function defaultTolerance(swapCount: number): bigint {
  return BigInt(swapCount) * 2n + 10n;
}

/**
 * The gate in front of every payout. `actualLamports` is the SOL the treasury
 * received when it removed liquidity and claimed fees (kind 'withdrawal'), or
 * what the position would return right now (kind 'pre_withdrawal').
 *
 * Passing requires both:
 *   1. |actual - expected| <= tolerance, where expected is derived purely from
 *      the swap ledger (buys - sells - Meteora protocol/referral fees);
 *   2. for refunds, withdrawn + operator reserve covers every wallet's refund.
 * A failure halts the launch.
 *
 * `knownShortfall` is for a throw whose pool is proven to have held someone
 * else's liquidity. That person took a share of later buys, so the treasury
 * withdraws less than the ledger says was paid. The ledger is still right
 * about what each buyer paid, so the throw may go on to refund, but only when
 * what was withdrawn plus the reserve covers every refund in full. Receiving
 * MORE than the ledger expects is never excused: that means missing swaps.
 */
export async function reconcile(
  db: Db, launchId: string, kind: "pre_withdrawal" | "withdrawal", actualLamports: bigint,
  opts: { toleranceLamports?: bigint; checkRefundFunding?: boolean; totals?: LaunchTotals; knownShortfall?: boolean } = {},
): Promise<ReconcileResult> {
  // `totals` lets a caller reconcile against the same reading of the ledger it just compared with the pool.
  const totals = opts.totals ?? (await launchTotals(db, launchId));
  const tolerance = opts.toleranceLamports ?? defaultTolerance(totals.swapCount);
  const expected = totals.expectedWithdrawLamports;
  const diff = actualLamports - expected;
  let ok = (diff < 0n ? -diff : diff) <= tolerance;
  let reason: string | undefined;
  if (!ok) {
    reason = diff > 0n
      ? `withdrawn exceeds ledger by ${diff} lamports: the ledger is missing swaps`
      : `withdrawn is short of ledger by ${-diff} lamports`;
  }
  const detail: Record<string, unknown> = {
    buys: totals.buysLamports.toString(), sells: totals.sellsLamports.toString(),
    protocolFees: totals.protocolFeesLamports.toString(), referralFees: totals.referralFeesLamports.toString(),
    lpFees: totals.lpFeesLamports.toString(), swapCount: totals.swapCount,
  };
  const excused = !ok && diff < 0n && !!opts.knownShortfall && !!opts.checkRefundFunding;
  if (excused) detail.outsideLiquidityShortfall = (-diff).toString();
  if ((ok || excused) && opts.checkRefundFunding) {
    const rows = await payableLedger(db, launchId);
    const owed = refundLiabilities(rows);
    const l = await db.query<{ reserve: string }>(`SELECT reserve_lamports::text AS reserve FROM launches WHERE id=$1`, [launchId]);
    const reserve = big(l.rows[0]?.reserve);
    detail.liabilities = owed.toString();
    detail.reserve = reserve.toString();
    if (actualLamports + reserve < owed) {
      ok = false;
      reason = `refund liabilities ${owed} exceed withdrawn ${actualLamports} + reserve ${reserve}`;
    } else if (excused) {
      ok = true;
      detail.note = reason;
      reason = undefined;
    }
  }
  if (reason) detail.reason = reason;
  const ins = await db.query<{ id: string }>(
    `INSERT INTO reconciliations (launch_id, kind, expected_lamports, actual_lamports, diff_lamports, tolerance_lamports, ok, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING id`,
    [launchId, kind, expected.toString(), actualLamports.toString(), diff.toString(), tolerance.toString(), ok, JSON.stringify(detail)],
  );
  if (!ok) await halt(db, launchId, `reconciliation failed: ${reason}`);
  return { id: Number(ins.rows[0]!.id), ok, expectedLamports: expected, actualLamports, diffLamports: diff, toleranceLamports: tolerance, reason };
}

/** The most recent reconciliation of the given kind, if it passed. */
export async function latestPassing(db: Db, launchId: string, kind: string): Promise<number | null> {
  const r = await db.query<{ id: string; ok: boolean }>(
    `SELECT id, ok FROM reconciliations WHERE launch_id=$1 AND kind=$2 ORDER BY id DESC LIMIT 1`,
    [launchId, kind],
  );
  const row = r.rows[0];
  return row && row.ok ? Number(row.id) : null;
}
