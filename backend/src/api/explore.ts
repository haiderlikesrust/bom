import type { Db } from "../db/db";

/** The tabs on the explore page, and the statuses each one covers. */
export const GROUPS = {
  open: ["live"],
  target: ["target_reached", "withdrawn", "launched", "airdropping", "complete"],
  refunded: ["expired", "refunding", "refunded"],
  halted: ["halted"],
} as const;

export type Group = keyof typeof GROUPS;
export type Sort = "newest" | "ending" | "raised" | "buyers";

export interface ExploreQuery { q: string; group: Group | null; sort: Sort; offset: number; limit: number }

const SORTS: Record<Sort, string> = {
  newest: `l.created_at DESC, l.id`,
  // Open throws first, the one closest to its deadline at the top; finished ones after, newest first.
  ending: `(l.status = 'live') DESC, CASE WHEN l.status = 'live' THEN l.deadline END ASC, l.created_at DESC, l.id`,
  raised: `COALESCE(t.raised, 0) DESC, l.created_at DESC, l.id`,
  buyers: `COALESCE(t.buyers, 0) DESC, l.created_at DESC, l.id`,
};

const int = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

/** Reads the query string. Anything unknown falls back to the default rather than failing. */
export function parseExploreQuery(raw: Record<string, unknown>): ExploreQuery {
  const group = String(raw.status ?? "");
  const sort = String(raw.sort ?? "");
  return {
    q: String(raw.q ?? "").trim().replace(/^\$/, "").slice(0, 64),
    // Own keys only: "toString" or "constructor" are not groups.
    group: Object.hasOwn(GROUPS, group) ? (group as Group) : null,
    sort: Object.hasOwn(SORTS, sort) ? (sort as Sort) : "newest",
    offset: int(raw.offset, 0, 0, 100_000),
    limit: int(raw.limit, 24, 1, 240),
  };
}

/**
 * What each throw has raised and how many wallets bought, for every throw at
 * once. "Raised" is the same figure the throw's own page shows: SOL paid in,
 * less SOL sold back, less pool fees.
 */
const TOTALS = `
  SELECT launch_id,
    COUNT(DISTINCT wallet) FILTER (WHERE direction = 'buy') AS buyers,
    COALESCE(SUM(sol_lamports) FILTER (WHERE direction = 'buy'), 0)
      - COALESCE(SUM(sol_lamports) FILTER (WHERE direction = 'sell'), 0)
      - COALESCE(SUM(lp_fee_lamports + protocol_fee_lamports + referral_fee_lamports), 0) AS raised
  FROM swaps GROUP BY launch_id`;

/** A page of throws for the explore page, with how many match under each tab. */
export async function exploreThrows(db: Db, query: ExploreQuery) {
  const where = [`l.status <> 'draft'`];
  const args: unknown[] = [];
  if (query.q) {
    // A name, a ticker or a throw id matches in part; an address has to match in full.
    args.push(`%${query.q.replace(/[\\%_]/g, "\\$&")}%`, query.q);
    where.push(`(l.name ILIKE $1 ESCAPE '\\' OR l.symbol ILIKE $1 ESCAPE '\\' OR l.id ILIKE $1 ESCAPE '\\'
      OR l.placeholder_mint = $2 OR l.real_mint = $2 OR l.creator = $2 OR l.pool = $2)`);
  }
  const search = where.join(" AND ");

  const byStatus = await db.query<{ status: string; n: string }>(
    `SELECT l.status, COUNT(*)::text AS n FROM launches l WHERE ${search} GROUP BY l.status`, args);
  const counts = { all: 0, open: 0, target: 0, refunded: 0, halted: 0 };
  for (const r of byStatus.rows) {
    const n = Number(r.n);
    counts.all += n;
    for (const g of Object.keys(GROUPS) as Group[]) if ((GROUPS[g] as readonly string[]).includes(r.status)) counts[g] += n;
  }

  const pageArgs = [...args];
  let filter = search;
  if (query.group) {
    pageArgs.push([...GROUPS[query.group]]);
    filter += ` AND l.status = ANY($${pageArgs.length}::text[])`;
  }
  pageArgs.push(query.limit, query.offset);
  const rows = await db.query<Record<string, any>>(
    `SELECT l.id, l.name, l.symbol, l.cluster, l.status, l.deadline, l.created_at, l.target_lamports::text AS target,
       l.description, l.image_id, l.real_mint, COALESCE(t.buyers, 0)::int AS buyers, COALESCE(t.raised, 0)::text AS raised
     FROM launches l LEFT JOIN (${TOTALS}) t ON t.launch_id = l.id
     WHERE ${filter}
     ORDER BY ${SORTS[query.sort]}
     LIMIT $${pageArgs.length - 1} OFFSET $${pageArgs.length}`, pageArgs);

  return {
    total: query.group ? counts[query.group] : counts.all,
    counts, offset: query.offset, limit: query.limit,
    items: rows.rows.map((l) => ({
      id: l.id as string, name: l.name as string, symbol: l.symbol as string, cluster: l.cluster as string, status: l.status as string,
      deadline: new Date(l.deadline).toISOString(), createdAt: new Date(l.created_at).toISOString(),
      targetLamports: l.target as string, raisedLamports: l.raised as string, buyers: Number(l.buyers),
      description: (l.description as string | null) ?? "", image: l.image_id ? `/api/images/${l.image_id}` : null,
      realMint: (l.real_mint as string | null) ?? null,
    })),
  };
}

/** The four totals on the home page. */
export async function siteStats(db: Db) {
  const r = await db.query<Record<string, string>>(
    `SELECT COUNT(*)::text AS throws,
       COUNT(*) FILTER (WHERE l.status IN ('launched','airdropping','complete'))::text AS bonded,
       COALESCE(SUM(t.raised), 0)::text AS raised, COALESCE(SUM(t.buyers), 0)::text AS buyers,
       (SELECT COALESCE(SUM(r.total_amount), 0)::text FROM payout_runs r
          WHERE r.kind = 'refund' AND r.status <> 'halted') AS refunded,
       COUNT(*) FILTER (WHERE l.cluster = 'simulated')::text AS simulated
     FROM launches l LEFT JOIN (${TOTALS}) t ON t.launch_id = l.id
     WHERE l.status <> 'draft'`);
  const x = r.rows[0]!;
  return {
    throws: Number(x.throws), bonded: Number(x.bonded), buyers: Number(x.buyers),
    raisedLamports: x.raised!, refundedLamports: x.refunded!, simulated: Number(x.simulated) > 0,
  };
}
