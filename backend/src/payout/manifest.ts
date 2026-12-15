import { createHash } from "node:crypto";
import { big, type Db } from "../db/db";
import type { WalletLedger } from "../ledger/ledger";

export type PayoutKind = "refund" | "airdrop" | "surplus";

export interface PayoutItem {
  seq: number;
  wallet: string;
  amount: bigint;
}

/**
 * The smallest amount of SOL that can always be delivered: an account holding
 * less than this is not allowed to exist, so a smaller transfer to a wallet
 * that has been emptied fails, and it would take its whole transaction (every
 * other wallet in it) down with it.
 */
export const MIN_TRANSFER_LAMPORTS = 890_880n;

/** Refund = exactly the SOL each wallet paid, minus anything it already took out by selling. */
export function refundItems(rows: WalletLedger[], minLamports = 0n): PayoutItem[] {
  return rows
    .filter((r) => r.netLamports > 0n && r.netLamports >= minLamports)
    .sort((a, b) => (a.wallet < b.wallet ? -1 : 1))
    .map((r, i) => ({ seq: i, wallet: r.wallet, amount: r.netLamports }));
}

/**
 * Splits `total` across weights with the largest-remainder method: every share
 * is floor(total*w/W) and the leftover units go to the largest fractional
 * parts (ties broken by wallet), so the shares always sum to exactly `total`.
 */
export function proRata(total: bigint, weights: { wallet: string; weight: bigint }[]): PayoutItem[] {
  const live = weights.filter((w) => w.weight > 0n).sort((a, b) => (a.wallet < b.wallet ? -1 : 1));
  const sum = live.reduce((a, w) => a + w.weight, 0n);
  if (sum === 0n || total === 0n) return [];
  const shares = live.map((w) => ({
    wallet: w.wallet,
    amount: (total * w.weight) / sum,
    rem: (total * w.weight) % sum,
  }));
  let left = total - shares.reduce((a, s) => a + s.amount, 0n);
  const order = [...shares].sort((a, b) => (a.rem === b.rem ? (a.wallet < b.wallet ? -1 : 1) : a.rem > b.rem ? -1 : 1));
  for (const s of order) {
    if (left === 0n) break;
    s.amount += 1n;
    left -= 1n;
  }
  return shares.filter((s) => s.amount > 0n).map((s, i) => ({ seq: i, wallet: s.wallet, amount: s.amount }));
}

/** Real coin split pro rata to each wallet's net placeholder tokens. */
export function airdropItems(rows: WalletLedger[], totalTokens: bigint): PayoutItem[] {
  return proRata(totalTokens, rows.map((r) => ({ wallet: r.wallet, weight: r.netTokens })));
}

/** Leftover SOL after a successful launch, returned pro rata to net SOL paid. */
export function surplusItems(rows: WalletLedger[], surplusLamports: bigint, minShareLamports = 0n, exclude: Set<string> = new Set()): PayoutItem[] {
  return proRata(surplusLamports, rows.map((r) => ({ wallet: r.wallet, weight: r.netLamports })))
    .filter((it) => it.amount >= minShareLamports && !exclude.has(it.wallet))
    .map((it, i) => ({ ...it, seq: i }));
}

export function manifestHash(launchId: string, kind: PayoutKind, asset: string, items: PayoutItem[]): string {
  const h = createHash("sha256");
  h.update(`${launchId}|${kind}|${asset}|${items.length}\n`);
  for (const it of [...items].sort((a, b) => a.seq - b.seq)) h.update(`${it.seq},${it.wallet},${it.amount}\n`);
  return h.digest("hex");
}

export interface PayoutRun {
  id: number;
  launchId: string;
  kind: PayoutKind;
  asset: string;
  manifestHash: string;
  totalAmount: bigint;
  itemCount: number;
  chunkCount: number;
  status: "built" | "proposed" | "executing" | "done" | "halted";
  reconciliationId: number | null;
  onchainRef: Record<string, any>;
}

function rowToRun(x: Record<string, any>): PayoutRun {
  return {
    id: Number(x.id), launchId: x.launch_id, kind: x.kind, asset: x.asset, manifestHash: x.manifest_hash,
    totalAmount: big(x.total_amount), itemCount: Number(x.item_count), chunkCount: Number(x.chunk_count),
    status: x.status, reconciliationId: x.reconciliation_id === null ? null : Number(x.reconciliation_id),
    onchainRef: typeof x.onchain_ref === "string" ? JSON.parse(x.onchain_ref) : (x.onchain_ref ?? {}),
  };
}

const RUN_COLS = `id, launch_id, kind, asset, manifest_hash, total_amount::text AS total_amount, item_count,
  chunk_count, status, reconciliation_id, onchain_ref`;

export async function getRun(db: Db, runId: number): Promise<PayoutRun> {
  const r = await db.query(`SELECT ${RUN_COLS} FROM payout_runs WHERE id=$1`, [runId]);
  if (!r.rows[0]) throw new Error(`payout run not found: ${runId}`);
  return rowToRun(r.rows[0]);
}

export async function liveRun(db: Db, launchId: string, kind: PayoutKind): Promise<PayoutRun | null> {
  const r = await db.query(
    `SELECT ${RUN_COLS} FROM payout_runs WHERE launch_id=$1 AND kind=$2 AND status <> 'halted'`,
    [launchId, kind],
  );
  return r.rows[0] ? rowToRun(r.rows[0]) : null;
}

export async function runItems(db: Db, runId: number, chunkIndex?: number): Promise<PayoutItem[]> {
  const r = await db.query<{ seq: number; wallet: string; amount: string }>(
    `SELECT seq, wallet, amount::text AS amount FROM payout_items
     WHERE run_id=$1 AND ($2::int IS NULL OR chunk_index=$2) ORDER BY seq`,
    [runId, chunkIndex ?? null],
  );
  return r.rows.map((x) => ({ seq: Number(x.seq), wallet: x.wallet, amount: big(x.amount) }));
}

/**
 * Persists a manifest as a payout run. Idempotent: building the same manifest
 * again returns the existing run; building a different one while a run is live
 * is refused, so a launch can never have two competing payouts of one kind.
 */
export async function buildRun(
  db: Db,
  a: { launchId: string; kind: PayoutKind; asset: string; items: PayoutItem[]; chunkSize: number; reconciliationId: number | null },
): Promise<PayoutRun> {
  if (a.items.length === 0) throw new Error("nothing to pay out");
  if (a.chunkSize < 1) throw new Error("chunkSize must be >= 1");
  const hash = manifestHash(a.launchId, a.kind, a.asset, a.items);
  const existing = await liveRun(db, a.launchId, a.kind);
  if (existing) {
    if (existing.manifestHash === hash) return existing;
    throw new Error(
      `a ${a.kind} run (#${existing.id}, ${existing.status}) already exists with a different manifest; halt it explicitly before rebuilding`,
    );
  }
  const total = a.items.reduce((s, i) => s + i.amount, 0n);
  const chunkCount = Math.ceil(a.items.length / a.chunkSize);
  const runId = await db.tx(async (q) => {
    const r = await q.query<{ id: string }>(
      `INSERT INTO payout_runs (launch_id, kind, asset, manifest_hash, total_amount, item_count, chunk_count, reconciliation_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [a.launchId, a.kind, a.asset, hash, total.toString(), a.items.length, chunkCount, a.reconciliationId],
    );
    const id = Number(r.rows[0]!.id);
    for (let c = 0; c < chunkCount; c++) {
      await q.query(`INSERT INTO payout_chunks (run_id, chunk_index) VALUES ($1,$2)`, [id, c]);
    }
    for (const it of a.items) {
      await q.query(
        `INSERT INTO payout_items (run_id, seq, chunk_index, wallet, amount) VALUES ($1,$2,$3,$4,$5)`,
        [id, it.seq, Math.floor(it.seq / a.chunkSize), it.wallet, it.amount.toString()],
      );
    }
    return id;
  });
  return getRun(db, runId);
}
