import { big, type Db, type Queryable } from "../db/db";
import { getLaunch, launchTotals, logTx, payableLedger, raiseFlag, refsOf, setStatus, type LaunchStatus, type PayableLedger } from "../ledger/ledger";
import { latestPassing, reconcile, type ReconcileResult } from "../ledger/reconcile";
import { airdropItems, buildRun, MIN_TRANSFER_LAMPORTS, refundItems, surplusItems, type PayoutRun } from "../payout/manifest";

export const OUTSIDE_LIQUIDITY_REASON =
  "Someone other than the treasury added liquidity to this throw's pool. They would take a share of every later buy, so the throw was closed early and switched to refunds.";

/**
 * Records that a throw's pool holds, or held, liquidity that is not the
 * treasury's, and closes the throw if it is still open: no more buys through
 * the site, and the settler withdraws at once instead of at the deadline.
 * Whoever added it takes part of every buy made while they are in the pool,
 * so every second the throw stays open costs its buyers. Returns true the
 * first time it is recorded.
 */
export async function closeForOutsideLiquidity(
  q: Queryable, launchId: string, seen: { owner?: string; signature?: string; poolLiquidity?: bigint; ourLiquidity?: bigint },
): Promise<boolean> {
  const outside = {
    at: new Date().toISOString(), owner: seen.owner ?? null, signature: seen.signature ?? null,
    poolLiquidity: seen.poolLiquidity?.toString() ?? null, ourLiquidity: seen.ourLiquidity?.toString() ?? null,
  };
  const first = await q.query(
    `UPDATE launches SET refs = refs || $2::jsonb, updated_at=now() WHERE id=$1 AND refs->'outside' IS NULL RETURNING id`,
    [launchId, JSON.stringify({ outside })]);
  await raiseFlag(q, launchId, "outside_liquidity", seen.owner ?? null, seen.signature ?? null, {
    note: "liquidity in this pool that does not belong to the treasury", ...outside,
  });
  if (!first.rows.length) return false;
  const closed = await q.query(`UPDATE launches SET status='expired', updated_at=now() WHERE id=$1 AND status='live' RETURNING id`, [launchId]);
  await logTx(q, launchId, "outside_liquidity", closed.rows.length ? "closed_early" : "recorded", seen.signature ?? null, outside);
  return true;
}

/**
 * How long after the deadline a throw is left open before it may be expired.
 * A buy that confirmed in the deadline's last second can take a few seconds to
 * show up in the pool's transaction list, and expiring cannot be undone.
 */
export const EXPIRY_MARGIN_MS = 20_000;

/**
 * Decides the fate of a live launch. Success is checked first, so a launch
 * that reached its target is never expired by a late-running watcher.
 * `poolPrincipal` reads the SOL in the pool from the chain itself: while that
 * is at or above the target the throw is not expired, however little the
 * ledger has read so far.
 */
export async function evaluateLaunch(
  db: Db, launchId: string, now: Date = new Date(), opts: { poolPrincipal?: () => Promise<bigint> } = {},
): Promise<LaunchStatus> {
  const l = await getLaunch(db, launchId);
  if (l.status !== "live") return l.status;
  const totals = await launchTotals(db, launchId);
  if (totals.principalLamports >= big(l.target_lamports)) {
    await setStatus(db, launchId, ["live"], "target_reached");
    return "target_reached";
  }
  if (now.getTime() >= new Date(l.deadline).getTime()) {
    if (opts.poolPrincipal && (await opts.poolPrincipal()) >= big(l.target_lamports)) return "live";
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
export async function abortLaunch(
  db: Db, launchId: string, reason: string, opts: { launchCannotLand?: boolean } = {},
): Promise<{ refundsFunded: boolean | null }> {
  const l = await getLaunch(db, launchId);
  if (l.launch_signature) throw new Error("the pump.fun launch already happened; it cannot be aborted");
  // A launch transaction that was sent may still land. Refunding next to it would pay for the curve and the refunds both.
  if (refsOf(l).launchTx && !opts.launchCannotLand) {
    throw new Error("a pump.fun launch transaction was sent for this throw; it can only be aborted once that transaction is known to have failed or expired");
  }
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
  const rec = await reconcile(db, launchId, "withdrawal", withdrawn, { checkRefundFunding: l.status === "expired", knownShortfall: !!refsOf(l).outside });
  if (rec.ok && l.status === "target_reached") await setStatus(db, launchId, ["target_reached"], "withdrawn");
  return rec;
}

/** Books the pump.fun purchase: the coin, how many units the treasury now holds and what they cost. */
export async function recordLaunch(
  db: Db, launchId: string, a: { signature: string; mint: string; tokens: bigint; costLamports: bigint },
): Promise<void> {
  // One transaction: a throw whose purchase is written down is always also moved on to the airdrop.
  await db.tx(async (q) => {
    const r = await q.query(
      `UPDATE launches SET launch_signature=$2, real_mint=$3, real_tokens_bought=$4, launch_cost_lamports=$5, status='launched', updated_at=now()
       WHERE id=$1 AND status='withdrawn' RETURNING id`,
      [launchId, a.signature, a.mint, a.tokens.toString(), a.costLamports.toString()]);
    if (r.rows.length) {
      await logTx(q, launchId, "pump_launch", "confirmed", a.signature, { mint: a.mint, tokens: a.tokens.toString(), costLamports: a.costLamports.toString() });
    }
  });
  const l = await getLaunch(db, launchId);
  if (!l.launch_signature) throw new Error(`launch ${launchId} is '${l.status}', so its pump.fun purchase cannot be recorded`);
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
export async function buildRefundRun(db: Db, launchId: string, chunkSize: number, exclude: Set<string> = new Set()): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["expired", "refunding"].includes(l.status)) {
    throw new Error(`refunds need an expired launch; '${launchId}' is '${l.status}'`);
  }
  if (l.withdrawn_lamports === null) throw new Error("liquidity has not been withdrawn yet");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation; run reconcile first");
  const rows = await payableLedger(db, launchId);
  await flagUnpaid(db, launchId, rows);
  for (const r of rows) {
    if (r.netLamports < 0n) {
      await raiseFlag(db, launchId, "negative_net", r.wallet, null, {
        netLamports: r.netLamports.toString(), note: "took out more SOL than it paid in; receives no refund",
      });
    } else if (r.netLamports > 0n && r.netLamports < MIN_TRANSFER_LAMPORTS) {
      await raiseFlag(db, launchId, "refund_too_small", r.wallet, null, {
        netLamports: r.netLamports.toString(), note: "below the smallest amount the network can always deliver; not sent, so it cannot block everyone else's refund",
      });
    }
  }
  const items = refundItems(rows, MIN_TRANSFER_LAMPORTS).filter((i) => !exclude.has(i.wallet)).map((it, seq) => ({ ...it, seq }));
  const run = await buildRun(db, { launchId, kind: "refund", asset: "SOL", items, chunkSize, reconciliationId: recId });
  await setStatus(db, launchId, ["expired", "refunding"], "refunding");
  return run;
}

/** Notes on the throw which wallets are paid for less than they bought, and why. */
async function flagUnpaid(db: Db, launchId: string, rows: PayableLedger[]): Promise<void> {
  for (const r of rows) {
    if (r.movedTokens <= 0n) continue;
    await raiseFlag(db, launchId, "moved_out", r.wallet, null, {
      movedTokens: r.movedTokens.toString(), paidForTokens: r.netTokens.toString(),
      note: "these placeholder tokens had left the wallet when the pool was withdrawn; nothing is paid for them",
    });
  }
}

/**
 * What it costs the treasury to deliver the coin to one wallet: the rent of
 * the token account it opens there (which the wallet's owner can later close
 * and keep), plus that wallet's share of the transaction fee.
 */
export const AIRDROP_ACCOUNT_LAMPORTS = 2_100_000n;
/** Kept back from a throw's own money for the airdrop's remaining costs. */
const AIRDROP_FEE_ALLOWANCE = 10_000_000n;

/**
 * How many wallets a throw can afford to deliver the coin to out of its own
 * money: what it raised and its reserve, less what the curve cost. The
 * treasury holds other throws' SOL as well, and opening token accounts for an
 * unlimited number of wallets would be paid with that.
 */
export function airdropRecipientLimit(withdrawn: bigint, reserve: bigint, launchCost: bigint): number {
  const budget = withdrawn + reserve - launchCost - AIRDROP_FEE_ALLOWANCE;
  return budget <= 0n ? 0 : Number(budget / AIRDROP_ACCOUNT_LAMPORTS);
}

/**
 * Airdrop manifest: the real coin split pro rata to the placeholder tokens
 * each wallet bought and still holds. Every wallet's share is worked out over
 * all of them. If the throw cannot afford a token account for every wallet,
 * the largest shares are delivered and the smallest stay in the treasury,
 * each recorded against its wallet: they are held, never given to someone else.
 */
export async function buildAirdropRun(db: Db, launchId: string, chunkSize: number): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["launched", "airdropping"].includes(l.status)) {
    throw new Error(`airdrop needs a launched coin; '${launchId}' is '${l.status}'`);
  }
  const total = big(l.real_tokens_bought);
  if (total <= 0n || !l.real_mint) throw new Error("real coin purchase has not been recorded");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation; run reconcile first");
  const rows = await payableLedger(db, launchId);
  await flagUnpaid(db, launchId, rows);
  const shares = airdropItems(rows, total);
  const limit = airdropRecipientLimit(big(l.withdrawn_lamports), big(l.reserve_lamports), big(l.launch_cost_lamports));
  const bySize = [...shares].sort((a, b) => (a.amount === b.amount ? (a.wallet < b.wallet ? -1 : 1) : a.amount > b.amount ? -1 : 1));
  for (const held of bySize.slice(limit)) {
    await raiseFlag(db, launchId, "airdrop_held", held.wallet, null, {
      amount: held.amount.toString(), note: "this throw cannot afford a token account for every wallet; this share is held in the treasury",
    });
  }
  const sent = new Set(bySize.slice(0, limit).map((s) => s.wallet));
  const items = shares.filter((s) => sent.has(s.wallet)).map((s, i) => ({ ...s, seq: i }));
  const run = await buildRun(db, { launchId, kind: "airdrop", asset: l.real_mint, items, chunkSize, reconciliationId: recId });
  await setStatus(db, launchId, ["launched", "airdropping"], "airdropping");
  return run;
}

/**
 * After a successful launch, SOL left over in the treasury goes back pro rata
 * to net SOL paid. Shares below `minShareLamports` are not sent: a transfer
 * smaller than an account's rent minimum fails if the wallet has been emptied,
 * and one failing transfer would hold up everyone else's.
 */
export async function buildSurplusRun(
  db: Db, launchId: string, surplusLamports: bigint, chunkSize: number, minShareLamports = 0n, exclude: Set<string> = new Set(),
): Promise<PayoutRun> {
  const l = await getLaunch(db, launchId);
  if (!["launched", "airdropping", "complete"].includes(l.status)) throw new Error("surplus is only paid after a successful launch");
  const recId = await latestPassing(db, launchId, "withdrawal");
  if (recId === null) throw new Error("no passing withdrawal reconciliation");
  const rows = await payableLedger(db, launchId);
  return buildRun(db, { launchId, kind: "surplus", asset: "SOL", items: surplusItems(rows, surplusLamports, minShareLamports, exclude), chunkSize, reconciliationId: recId });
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
