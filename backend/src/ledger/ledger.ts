import { big, type Db, type Queryable } from "../db/db";

export type LaunchStatus =
  | "draft" | "live" | "target_reached" | "expired" | "withdrawn"
  | "launched" | "airdropping" | "complete" | "refunding" | "refunded" | "halted";

export interface SwapRecord {
  signature: string;
  /** position of the swap event inside the transaction */
  eventIndex: number;
  slot: number;
  blockTime: number | null;
  /** owner of the placeholder token account that bought or sold */
  wallet: string;
  tokenAccount: string;
  direction: "buy" | "sell";
  /** buy: SOL paid including pool fees. sell: SOL received. */
  solLamports: bigint;
  tokenAmount: bigint;
  lpFeeLamports: bigint;
  protocolFeeLamports: bigint;
  referralFeeLamports: bigint;
}

export interface WalletLedger {
  wallet: string;
  paidLamports: bigint;
  soldLamports: bigint;
  /** paid - sold: what the wallet is owed on a refund when positive */
  netLamports: bigint;
  tokensBought: bigint;
  tokensSold: bigint;
  netTokens: bigint;
  buys: number;
  sells: number;
}

export interface LaunchTotals {
  swapCount: number;
  buyers: number;
  buysLamports: bigint;
  sellsLamports: bigint;
  lpFeesLamports: bigint;
  protocolFeesLamports: bigint;
  referralFeesLamports: bigint;
  /** SOL sitting in the pool as liquidity, pool fees excluded: progress toward target */
  principalLamports: bigint;
  /** what the treasury's position should return on withdraw + fee claim */
  expectedWithdrawLamports: bigint;
  tokensOutstanding: bigint;
}

/** Inserts a swap exactly once; returns false when it was already in the ledger. */
export async function recordSwap(q: Queryable, launchId: string, s: SwapRecord): Promise<boolean> {
  const r = await q.query<{ id: string }>(
    `INSERT INTO swaps (launch_id, signature, event_index, slot, block_time, wallet, token_account,
       direction, sol_lamports, token_amount, lp_fee_lamports, protocol_fee_lamports, referral_fee_lamports)
     VALUES ($1,$2,$3,$4, to_timestamp($5::double precision), $6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (launch_id, signature, event_index) DO NOTHING
     RETURNING id`,
    [
      launchId, s.signature, s.eventIndex, s.slot, s.blockTime, s.wallet, s.tokenAccount, s.direction,
      s.solLamports.toString(), s.tokenAmount.toString(), s.lpFeeLamports.toString(),
      s.protocolFeeLamports.toString(), s.referralFeeLamports.toString(),
    ],
  );
  if (r.rows.length === 0) return false;
  await q.query(
    `INSERT INTO token_accounts (launch_id, address, owner, first_seen_slot)
     VALUES ($1,$2,$3,$4) ON CONFLICT (launch_id, address) DO NOTHING`,
    [launchId, s.tokenAccount, s.wallet, s.slot],
  );
  if (s.direction === "sell") {
    await raiseFlag(q, launchId, "sell", s.wallet, s.signature, {
      solLamports: s.solLamports.toString(),
      tokenAmount: s.tokenAmount.toString(),
      note: "sell landed before the account was frozen; netted against this wallet's buys",
    });
  }
  return true;
}

export async function raiseFlag(
  q: Queryable, launchId: string, kind: string, wallet: string | null, signature: string | null,
  detail: Record<string, unknown>,
): Promise<void> {
  await q.query(
    `INSERT INTO flags (launch_id, kind, wallet, signature, detail) VALUES ($1,$2,$3,$4,$5::jsonb)
     ON CONFLICT (launch_id, kind, wallet, signature) DO NOTHING`,
    [launchId, kind, wallet ?? "", signature ?? "", JSON.stringify(detail)],
  );
}

export async function walletLedger(q: Queryable, launchId: string): Promise<WalletLedger[]> {
  const r = await q.query<Record<string, string>>(
    `SELECT wallet,
       COALESCE(SUM(sol_lamports) FILTER (WHERE direction='buy'),0)::text  AS paid,
       COALESCE(SUM(sol_lamports) FILTER (WHERE direction='sell'),0)::text AS sold,
       COALESCE(SUM(token_amount) FILTER (WHERE direction='buy'),0)::text  AS bought,
       COALESCE(SUM(token_amount) FILTER (WHERE direction='sell'),0)::text AS tsold,
       COUNT(*) FILTER (WHERE direction='buy')::text  AS buys,
       COUNT(*) FILTER (WHERE direction='sell')::text AS sells
     FROM swaps WHERE launch_id=$1 GROUP BY wallet ORDER BY wallet`,
    [launchId],
  );
  return r.rows.map((x) => {
    const paid = big(x.paid), sold = big(x.sold), bought = big(x.bought), tsold = big(x.tsold);
    return {
      wallet: x.wallet!, paidLamports: paid, soldLamports: sold, netLamports: paid - sold,
      tokensBought: bought, tokensSold: tsold, netTokens: bought - tsold,
      buys: Number(x.buys), sells: Number(x.sells),
    };
  });
}

export async function launchTotals(q: Queryable, launchId: string): Promise<LaunchTotals> {
  const r = await q.query<Record<string, string>>(
    `SELECT COUNT(*)::text AS n, COUNT(DISTINCT wallet) FILTER (WHERE direction='buy')::text AS buyers,
       COALESCE(SUM(sol_lamports) FILTER (WHERE direction='buy'),0)::text  AS buys,
       COALESCE(SUM(sol_lamports) FILTER (WHERE direction='sell'),0)::text AS sells,
       COALESCE(SUM(lp_fee_lamports),0)::text AS lp,
       COALESCE(SUM(protocol_fee_lamports),0)::text AS protocol,
       COALESCE(SUM(referral_fee_lamports),0)::text AS referral,
       COALESCE(SUM(token_amount) FILTER (WHERE direction='buy'),0)::text  AS tbought,
       COALESCE(SUM(token_amount) FILTER (WHERE direction='sell'),0)::text AS tsold
     FROM swaps WHERE launch_id=$1`,
    [launchId],
  );
  const x = r.rows[0]!;
  const buys = big(x.buys), sells = big(x.sells), lp = big(x.lp), protocol = big(x.protocol), referral = big(x.referral);
  // Pool fees are charged in SOL on both directions (collect-fee mode "only quote").
  // Meteora's protocol share and any referral share leave the pool for good; the LP
  // share is claimable by the treasury's position.
  const expectedWithdraw = buys - sells - protocol - referral;
  return {
    swapCount: Number(x.n), buyers: Number(x.buyers),
    buysLamports: buys, sellsLamports: sells,
    lpFeesLamports: lp, protocolFeesLamports: protocol, referralFeesLamports: referral,
    principalLamports: expectedWithdraw - lp,
    expectedWithdrawLamports: expectedWithdraw,
    tokensOutstanding: big(x.tbought) - big(x.tsold),
  };
}

/**
 * Records the placeholder tokens each wallet held once the pool was withdrawn.
 * The first snapshot stands, so running this again after a crash changes
 * nothing. Returns false when one was already there.
 */
export async function saveHoldings(db: Db, launchId: string, held: Map<string, bigint>): Promise<boolean> {
  return db.tx(async (q) => {
    const marked = await q.query(
      `UPDATE launches SET refs = refs || $2::jsonb, updated_at=now() WHERE id=$1 AND refs->'heldAt' IS NULL RETURNING id`,
      [launchId, JSON.stringify({ heldAt: new Date().toISOString() })]);
    if (!marked.rows.length) return false;
    const wallets = [...held.keys()].filter((w) => held.get(w)! > 0n);
    for (let i = 0; i < wallets.length; i += 500) {
      const part = wallets.slice(i, i + 500);
      await q.query(
        `INSERT INTO holdings (launch_id, wallet, tokens) SELECT $1, x.w, x.t::numeric FROM unnest($2::text[], $3::text[]) AS x(w, t)
         ON CONFLICT (launch_id, wallet) DO UPDATE SET tokens = EXCLUDED.tokens`,
        [launchId, part, part.map((w) => held.get(w)!.toString())]);
    }
    return true;
  });
}

export interface PayableLedger extends WalletLedger {
  /** Tokens the ledger says this wallet bought but that it no longer held when the pool was withdrawn. */
  movedTokens: bigint;
}

/**
 * The ledger as payouts read it. Buying is not enough to be paid: a wallet is
 * paid for the placeholder tokens it bought AND still held when the pool was
 * withdrawn. Tokens that left the wallet before its account was locked (sold
 * from another wallet, sent to someone, deposited as liquidity) count for
 * nothing, so nobody can be paid for tokens that went back into the pool.
 * A wallet that kept part of what it bought is paid that part of what it paid.
 * Before a snapshot exists this is the swap ledger unchanged.
 */
export async function payableLedger(q: Queryable, launchId: string): Promise<PayableLedger[]> {
  const rows = await walletLedger(q, launchId);
  const l = await q.query<{ held: string | null }>(`SELECT refs->>'heldAt' AS held FROM launches WHERE id=$1`, [launchId]);
  if (!l.rows[0]?.held) return rows.map((r) => ({ ...r, movedTokens: 0n }));
  const h = await q.query<{ wallet: string; tokens: string }>(`SELECT wallet, tokens::text AS tokens FROM holdings WHERE launch_id=$1`, [launchId]);
  const held = new Map(h.rows.map((x) => [x.wallet, big(x.tokens)]));
  return rows.map((r) => {
    const have = held.get(r.wallet) ?? 0n;
    if (r.netTokens <= 0n || have >= r.netTokens) return { ...r, movedTokens: 0n };
    return {
      ...r, netTokens: have, movedTokens: r.netTokens - have,
      netLamports: r.netLamports > 0n ? (r.netLamports * have) / r.netTokens : r.netLamports,
    };
  });
}

/** Sum of what every wallet is owed on a refund: positive net positions only. */
export function refundLiabilities(rows: WalletLedger[]): bigint {
  return rows.reduce((a, r) => a + (r.netLamports > 0n ? r.netLamports : 0n), 0n);
}

export async function getLaunch(q: Queryable, launchId: string): Promise<Record<string, any>> {
  const r = await q.query<Record<string, any>>(
    `SELECT l.*, target_lamports::text AS target_lamports, sellout_lamports::text AS sellout_lamports,
       reserve_lamports::text AS reserve_lamports, withdrawn_lamports::text AS withdrawn_lamports,
       launch_cost_lamports::text AS launch_cost_lamports, real_tokens_bought::text AS real_tokens_bought
     FROM launches l WHERE id=$1`,
    [launchId],
  );
  if (!r.rows[0]) throw new Error(`launch not found: ${launchId}`);
  return r.rows[0];
}

/** The free-form notes kept on a throw: transaction attempts, the settler's progress, why it was aborted. */
export function refsOf(l: Record<string, any>): Record<string, any> {
  return typeof l.refs === "string" ? JSON.parse(l.refs) : (l.refs ?? {});
}

/** Moves a launch between states; refuses a transition that is not allowed from the current state. */
export async function setStatus(
  q: Queryable, launchId: string, from: LaunchStatus[], to: LaunchStatus, haltedReason?: string,
): Promise<void> {
  const r = await q.query(
    `UPDATE launches SET status=$3, halted_reason=$4, updated_at=now()
     WHERE id=$1 AND status = ANY($2::text[]) RETURNING id`,
    [launchId, from, to, haltedReason ?? null],
  );
  if (r.rows.length === 0) {
    const cur = await getLaunch(q, launchId);
    if (cur.status === to) return;
    throw new Error(`launch ${launchId} is '${cur.status}', cannot move to '${to}' (allowed from: ${from.join(", ")})`);
  }
}

export async function halt(q: Queryable, launchId: string, reason: string): Promise<void> {
  await q.query(`UPDATE launches SET status='halted', halted_reason=$2, updated_at=now() WHERE id=$1`, [launchId, reason]);
}

export async function logTx(
  q: Queryable, launchId: string, kind: string, status: string, signature: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await q.query(
    `INSERT INTO tx_log (launch_id, kind, signature, status, detail) VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [launchId, kind, signature, status, JSON.stringify(detail)],
  );
}
