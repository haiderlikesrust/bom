import type { Db } from "../db/db";
import { failpoint } from "../core/failpoint";
import { getLaunch, logTx } from "../ledger/ledger";
import { getRun, manifestHash, runItems, type PayoutItem, type PayoutRun } from "./manifest";

/**
 * How a payout touches the chain. The production implementation pays from the
 * treasury hot wallet and records every transaction before sending it, so a
 * chunk is sent again only when its previous transaction provably did not
 * land. The engine never assumes that guarantee; it asks the chain before
 * every send.
 */
export interface PayoutExecutor {
  /** Has whoever must sign off on this run done so? (A hot wallet has no such step and answers yes.) */
  isApproved(run: PayoutRun): Promise<boolean>;
  /** Chain truth for one chunk. `signature` is returned when it can be recovered. */
  chunkState(run: PayoutRun, chunkIndex: number): Promise<{ executed: boolean; signature?: string }>;
  /** Sends the chunk and resolves with its signature once confirmed. */
  executeChunk(run: PayoutRun, chunkIndex: number, items: PayoutItem[]): Promise<string>;
}

export interface PayoutProgress {
  runId: number;
  status: PayoutRun["status"];
  confirmedChunks: number;
  recoveredChunks: number;
  totalChunks: number;
}

export class PayoutHalted extends Error {}

async function haltRun(db: Db, run: PayoutRun, reason: string): Promise<never> {
  await db.query(`UPDATE payout_runs SET status='halted', updated_at=now() WHERE id=$1`, [run.id]);
  await db.query(`UPDATE launches SET status='halted', halted_reason=$2, updated_at=now() WHERE id=$1`, [run.launchId, reason]);
  await logTx(db, run.launchId, `payout_${run.kind}`, "halted", null, { runId: run.id, reason });
  throw new PayoutHalted(reason);
}

/**
 * Executes a payout run to completion. Safe to call any number of times and
 * safe to kill at any instruction: on restart it re-derives what has happened
 * from the chain, records it, and carries on from the first unexecuted chunk.
 *
 * Order of operations per chunk (the crash analysis lives in the README):
 *   1. ask the chain whether the chunk already executed; if so, record and skip
 *   2. write 'submitted' (intent) to the database
 *   3. send and confirm
 *   4. write 'confirmed' + signature for the chunk and each of its items
 */
export async function runPayout(db: Db, runId: number, executor: PayoutExecutor): Promise<PayoutProgress> {
  let run = await getRun(db, runId);
  const chunkCountQ = async () => {
    const r = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM payout_chunks WHERE run_id=$1 AND status='confirmed'`, [runId]);
    return Number(r.rows[0]!.n);
  };
  if (run.status === "done") {
    return { runId, status: "done", confirmedChunks: run.chunkCount, recoveredChunks: 0, totalChunks: run.chunkCount };
  }
  if (run.status === "halted") throw new PayoutHalted(`run ${runId} is halted`);
  if (run.status === "built") throw new Error(`run ${runId} has not been released for payment yet`);

  const launch = await getLaunch(db, run.launchId);
  if (launch.status === "halted") throw new PayoutHalted(`launch ${run.launchId} is halted: ${launch.halted_reason}`);

  // Gate 1: the manifest in the database is byte-for-byte the one that was hashed and approved.
  const items = await runItems(db, runId);
  if (manifestHash(run.launchId, run.kind, run.asset, items) !== run.manifestHash) {
    await haltRun(db, run, `payout run ${runId}: manifest no longer matches its hash`);
  }
  if (items.reduce((s, i) => s + i.amount, 0n) !== run.totalAmount) {
    await haltRun(db, run, `payout run ${runId}: item sum differs from run total`);
  }

  // Gate 2: a passing reconciliation, and no later failing one.
  if (run.reconciliationId === null) await haltRun(db, run, `payout run ${runId} has no reconciliation`);
  const rec = await db.query<{ id: string; ok: boolean }>(
    `SELECT id, ok FROM reconciliations WHERE launch_id=$1 ORDER BY id DESC LIMIT 1`, [run.launchId]);
  const latest = rec.rows[0];
  const own = await db.query<{ ok: boolean }>(`SELECT ok FROM reconciliations WHERE id=$1`, [run.reconciliationId]);
  if (!own.rows[0]?.ok || !latest?.ok) {
    await haltRun(db, run, `payout run ${runId}: reconciliation is not passing`);
  }

  // Gate 3: sign-off, where the executor has one.
  if (!(await executor.isApproved(run))) throw new Error(`run ${runId}: payout is not approved yet`);

  if (run.status === "proposed") {
    await db.query(`UPDATE payout_runs SET status='executing', updated_at=now() WHERE id=$1`, [runId]);
    run = { ...run, status: "executing" };
  }

  let recovered = 0;
  const chunks = await db.query<{ chunk_index: number; status: string; signature: string | null }>(
    `SELECT chunk_index, status, signature FROM payout_chunks WHERE run_id=$1 ORDER BY chunk_index`, [runId]);

  for (const c of chunks.rows) {
    const idx = Number(c.chunk_index);
    if (c.status === "confirmed") continue;
    const chunkItems = await runItems(db, runId, idx);
    // A throw halted while its payout is running stops at the next chunk, not at the end of the run.
    if (idx > 0) {
      const now = await getLaunch(db, run.launchId);
      if (now.status === "halted") throw new PayoutHalted(`launch ${run.launchId} is halted: ${now.halted_reason}`);
    }

    const state = await executor.chunkState(run, idx);
    if (state.executed) {
      // Crashed after the chain executed it but before we wrote it down.
      const sig = state.signature ?? c.signature ?? null;
      await markConfirmed(db, run, idx, sig, true);
      recovered++;
      continue;
    }

    await db.query(
      `UPDATE payout_chunks SET status='submitted', attempts=attempts+1, updated_at=now() WHERE run_id=$1 AND chunk_index=$2`,
      [runId, idx]);
    await logTx(db, run.launchId, `payout_${run.kind}`, "submitting", null, { runId, chunk: idx, items: chunkItems.length });
    failpoint("payout.before_execute");

    const signature = await executor.executeChunk(run, idx, chunkItems);
    failpoint("payout.after_execute");

    await markConfirmed(db, run, idx, signature, false);
    failpoint("payout.after_record");
  }

  const confirmed = await chunkCountQ();
  if (confirmed === run.chunkCount) {
    await db.query(`UPDATE payout_runs SET status='done', updated_at=now() WHERE id=$1`, [runId]);
    return { runId, status: "done", confirmedChunks: confirmed, recoveredChunks: recovered, totalChunks: run.chunkCount };
  }
  return { runId, status: "executing", confirmedChunks: confirmed, recoveredChunks: recovered, totalChunks: run.chunkCount };
}

async function markConfirmed(db: Db, run: PayoutRun, idx: number, signature: string | null, recovered: boolean): Promise<void> {
  await db.tx(async (q) => {
    await q.query(
      `UPDATE payout_chunks SET status='confirmed', signature=COALESCE($3, signature), updated_at=now()
       WHERE run_id=$1 AND chunk_index=$2`, [run.id, idx, signature]);
    await q.query(
      `UPDATE payout_items SET status='confirmed', signature=COALESCE($3, signature)
       WHERE run_id=$1 AND chunk_index=$2`, [run.id, idx, signature]);
    await logTx(q, run.launchId, `payout_${run.kind}`, recovered ? "recovered" : "confirmed", signature, { runId: run.id, chunk: idx });
  });
}
