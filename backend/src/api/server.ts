import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { buildBuyInstructions } from "../chain/meteora";
import type { Config } from "../core/config";
import { big, type Db } from "../db/db";
import { getLaunch, launchTotals, walletLedger } from "../ledger/ledger";

const s = (v: bigint) => v.toString();

async function summary(db: Db, id: string) {
  const l = await getLaunch(db, id);
  const t = await launchTotals(db, id);
  const flags = await db.query<{ kind: string; n: string }>(
    `SELECT kind, COUNT(*)::text AS n FROM flags WHERE launch_id=$1 AND NOT resolved GROUP BY kind ORDER BY kind`, [id]);
  const frozen = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM token_accounts WHERE launch_id=$1 AND state='frozen'`, [id]);
  const runs = await db.query<Record<string, any>>(
    `SELECT r.id, r.kind, r.asset, r.status, r.manifest_hash, r.total_amount::text AS total_amount, r.item_count, r.chunk_count,
       (SELECT COUNT(*) FROM payout_items i WHERE i.run_id=r.id AND i.status='confirmed')::int AS confirmed_items
     FROM payout_runs r WHERE r.launch_id=$1 AND r.status <> 'halted' ORDER BY r.id`, [id]);
  const rec = await db.query<Record<string, any>>(
    `SELECT kind, ok, expected_lamports::text AS expected, actual_lamports::text AS actual, diff_lamports::text AS diff, created_at
     FROM reconciliations WHERE launch_id=$1 ORDER BY id DESC LIMIT 1`, [id]);
  return {
    id: l.id, name: l.name, symbol: l.symbol, cluster: l.cluster, status: l.status, haltedReason: l.halted_reason,
    abortedReason: ((typeof l.refs === "string" ? JSON.parse(l.refs) : l.refs) ?? {}).aborted ?? null,
    deadline: new Date(l.deadline).toISOString(), createdAt: new Date(l.created_at).toISOString(),
    targetLamports: l.target_lamports, selloutLamports: l.sellout_lamports, poolFeeBps: l.pool_fee_bps,
    reserveLamports: l.reserve_lamports,
    raisedLamports: s(t.principalLamports), paidLamports: s(t.buysLamports - t.sellsLamports),
    buyers: t.buyers, swaps: t.swapCount, frozenAccounts: Number(frozen.rows[0]?.n ?? 0),
    addresses: {
      placeholderMint: l.placeholder_mint, pool: l.pool, multisig: l.multisig, vault: l.vault, freezer: l.freezer,
      realMint: l.real_mint,
    },
    realCoin: l.real_mint ? { mint: l.real_mint, name: l.real_name, symbol: l.real_symbol, tokensBought: l.real_tokens_bought } : null,
    withdrawnLamports: l.withdrawn_lamports, withdrawSignature: l.withdraw_signature, launchSignature: l.launch_signature,
    launchCostLamports: l.launch_cost_lamports,
    openFlags: flags.rows.map((f) => ({ kind: f.kind, count: Number(f.n) })),
    reconciliation: rec.rows[0]
      ? { kind: rec.rows[0].kind, ok: rec.rows[0].ok, expected: rec.rows[0].expected, actual: rec.rows[0].actual, diff: rec.rows[0].diff, at: new Date(rec.rows[0].created_at).toISOString() }
      : null,
    payouts: runs.rows.map((r) => ({
      id: Number(r.id), kind: r.kind, asset: r.asset, status: r.status, manifestHash: r.manifest_hash, total: r.total_amount,
      items: Number(r.item_count), confirmedItems: Number(r.confirmed_items), chunks: Number(r.chunk_count),
    })),
  };
}

/** Read-only public API behind the status page. The single write-free POST builds an unsigned buy transaction. */
export async function buildServer(db: Db, cfg: Config, conn?: Connection): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  app.setErrorHandler((err, _req, reply) => {
    const e = err as Error;
    const notFound = /not found/i.test(e.message);
    void reply.status(notFound ? 404 : 400).send({ error: e.message });
  });

  /** Docker's health check: the server is up and the database answers. Public, no secrets. */
  app.get("/api/health", async (_req, reply) => {
    const ok = await Promise.race([
      db.query("SELECT 1").then(() => true, () => false),
      new Promise<boolean>((done) => setTimeout(done, 2_000, false)),
    ]);
    return reply.status(ok ? 200 : 503).header("cache-control", "no-store").send({ ok, cluster: cfg.CLUSTER });
  });

  /** Public site settings read from the environment. */
  app.get("/api/config", async () => {
    const mint = cfg.PLATFORM_TOKEN_MINT?.trim();
    const ticker = cfg.PLATFORM_TOKEN_TICKER?.trim().replace(/^\$/, "").toUpperCase();
    return { cluster: cfg.CLUSTER, platformToken: mint ? { mint, ticker: ticker || null } : null };
  });

  app.get("/api/launches", async () => {
    const r = await db.query<{ id: string }>(`SELECT id FROM launches WHERE status <> 'draft' ORDER BY created_at DESC`);
    return Promise.all(r.rows.map((x) => summary(db, x.id)));
  });

  app.get<{ Params: { id: string } }>("/api/launches/:id", async (req) => summary(db, req.params.id));

  app.get<{ Params: { id: string } }>("/api/launches/:id/ledger", async (req) => {
    const id = req.params.id;
    await getLaunch(db, id);
    const rows = await walletLedger(db, id);
    const pay = await db.query<Record<string, any>>(
      `SELECT i.wallet, r.kind, i.amount::text AS amount, i.status, i.signature
       FROM payout_items i JOIN payout_runs r ON r.id=i.run_id WHERE r.launch_id=$1 AND r.status <> 'halted'`, [id]);
    const frozen = await db.query<{ owner: string; state: string }>(
      `SELECT owner, state FROM token_accounts WHERE launch_id=$1 AND state <> 'exempt'`, [id]);
    const flagged = await db.query<{ wallet: string; kind: string }>(
      `SELECT wallet, kind FROM flags WHERE launch_id=$1 AND NOT resolved AND wallet <> ''`, [id]);
    const first = await db.query<{ wallet: string; first: Date }>(
      `SELECT wallet, MIN(block_time) AS first FROM swaps WHERE launch_id=$1 GROUP BY wallet`, [id]);
    const payBy = new Map<string, Record<string, { amount: string; status: string; signature: string | null }>>();
    for (const p of pay.rows) {
      const m = payBy.get(p.wallet) ?? {};
      m[p.kind] = { amount: p.amount, status: p.status, signature: p.signature };
      payBy.set(p.wallet, m);
    }
    const stateBy = new Map(frozen.rows.map((f) => [f.owner, f.state]));
    const flagBy = new Map<string, string[]>();
    for (const f of flagged.rows) flagBy.set(f.wallet, [...(flagBy.get(f.wallet) ?? []), f.kind]);
    const firstBy = new Map(first.rows.map((f) => [f.wallet, f.first]));
    return rows
      .map((r) => ({
        wallet: r.wallet, paidLamports: s(r.paidLamports), soldLamports: s(r.soldLamports), netLamports: s(r.netLamports),
        netTokens: s(r.netTokens), buys: r.buys, sells: r.sells, accountState: stateBy.get(r.wallet) ?? "seen",
        flags: flagBy.get(r.wallet) ?? [], firstBuyAt: firstBy.get(r.wallet) ? new Date(firstBy.get(r.wallet)!).toISOString() : null,
        payouts: payBy.get(r.wallet) ?? {},
      }))
      .sort((a, b) => (big(b.netLamports) > big(a.netLamports) ? 1 : big(b.netLamports) < big(a.netLamports) ? -1 : 0));
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/api/launches/:id/swaps", async (req) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 200), 1), 1000);
    const r = await db.query<Record<string, any>>(
      `SELECT signature, event_index, slot, block_time, wallet, direction, sol_lamports::text AS sol, token_amount::text AS tokens
       FROM swaps WHERE launch_id=$1 ORDER BY slot DESC, id DESC LIMIT $2`, [req.params.id, limit]);
    return r.rows.map((x) => ({
      signature: x.signature, eventIndex: x.event_index, slot: Number(x.slot),
      at: x.block_time ? new Date(x.block_time).toISOString() : null, wallet: x.wallet, direction: x.direction,
      solLamports: x.sol, tokenAmount: x.tokens,
    }));
  });

  app.get<{ Params: { id: string } }>("/api/launches/:id/txlog", async (req) => {
    const r = await db.query<Record<string, any>>(
      `SELECT kind, status, signature, detail, created_at FROM tx_log
       WHERE launch_id=$1 AND signature IS NOT NULL AND kind <> 'freeze' ORDER BY id DESC LIMIT 500`, [req.params.id]);
    return r.rows.map((x) => ({ kind: x.kind, status: x.status, signature: x.signature, at: new Date(x.created_at).toISOString() }));
  });

  /** Token metadata for the placeholder: says plainly what it is, with deadline and addresses. */
  app.get<{ Params: { id: string } }>("/api/launches/:id/metadata.json", async (req) => {
    const l = await getLaunch(db, req.params.id);
    const deadline = new Date(l.deadline).toISOString();
    return {
      name: `LOCKED THROW - ${l.symbol}`.slice(0, 32),
      symbol: `${l.symbol}-LOCK`.slice(0, 10),
      description:
        `Locked placeholder for the ${l.name} throw (a refund-if-not-bonded launch round). NOT the real coin and NOT tradable: accounts are frozen after purchase. ` +
        `Refund if not bonded: if the throw does not reach its target by ${deadline}, every buyer is refunded exactly the SOL they paid. ` +
        `If it does, the real coin launches on pump.fun and is airdropped pro rata to holders of this placeholder. ` +
        `Pool: ${l.pool}. Multisig vault (holds all funds): ${l.vault}. Multisig: ${l.multisig}. Status: ${cfg.PUBLIC_BASE_URL}/launch/${l.id}`,
      external_url: `${cfg.PUBLIC_BASE_URL}/launch/${l.id}`,
      attributes: [
        { trait_type: "Type", value: "Locked throw, refund if not bonded" },
        { trait_type: "Deadline", value: deadline },
        { trait_type: "Pool", value: l.pool },
        { trait_type: "Multisig", value: l.multisig },
        { trait_type: "Vault", value: l.vault },
      ],
    };
  });

  /**
   * Builds an unsigned buy for the buyer's wallet to sign. Partial-fill with a
   * tight minimum-out; the server never sees a key and never sends anything.
   */
  app.post<{ Params: { id: string }; Body: { wallet?: string; lamports?: string } }>("/api/launches/:id/buy-tx", async (req) => {
    const l = await getLaunch(db, req.params.id);
    if (!conn || l.cluster === "simulated") throw new Error("buying is not available for simulated launches");
    if (l.status !== "live") throw new Error(`this throw is not open (status: ${l.status})`);
    if (new Date(l.deadline).getTime() <= Date.now()) throw new Error("the deadline has passed");
    const buyer = new PublicKey(String(req.body?.wallet));
    const lamports = BigInt(String(req.body?.lamports));
    if (lamports < 1_000_000n) throw new Error("minimum buy is 0.001 SOL");
    const b = await buildBuyInstructions(conn, { pool: new PublicKey(l.pool), buyer, lamports, slippageBps: cfg.BUY_SLIPPAGE_BPS });
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({ payerKey: buyer, recentBlockhash: blockhash, instructions: b.instructions }).compileToV0Message();
    return {
      transaction: Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64"),
      lastValidBlockHeight, expectedTokens: s(b.expectedTokens), minTokens: s(b.minTokens), spendLamports: s(b.consumedLamports),
      slippageBps: cfg.BUY_SLIPPAGE_BPS,
    };
  });

  await serveWebApp(app);
  return app;
}

/**
 * Serves the built web app from the same origin as the API when WEB_DIST is
 * set (the Docker image does this). Hashed files under /assets come from
 * STATIC_DIR, which a deploy can keep on a volume so pages opened before an
 * update still find their scripts afterwards.
 */
async function serveWebApp(app: FastifyInstance): Promise<void> {
  const dist = process.env.WEB_DIST ? resolve(process.env.WEB_DIST) : null;
  if (!dist || !existsSync(resolve(dist, "index.html"))) return;
  const assets = resolve(process.env.STATIC_DIR ?? resolve(dist, "assets"));
  await app.register(fastifyStatic, { root: assets, prefix: "/assets/", immutable: true, maxAge: "365d" });
  await app.register(fastifyStatic, {
    root: dist, prefix: "/", decorateReply: false, index: false,
    setHeaders: (res, path) => {
      if (!path.endsWith(".html")) return;
      const r = res as unknown as { header?: (k: string, v: string) => void; setHeader?: (k: string, v: string) => void };
      if (r.header) r.header("cache-control", "no-cache");
      else r.setHeader?.("cache-control", "no-cache");
    },
  });
  const shell = (reply: FastifyReply) => reply.header("cache-control", "no-cache").type("text/html").sendFile("index.html", dist, { cacheControl: false });
  app.get("/", (_req, reply) => shell(reply));
  // Client-side routes (/launch/x, /docs) get the app shell; unknown API paths stay a JSON 404.
  app.setNotFoundHandler((req, reply) => {
    if (req.method !== "GET" || req.url.startsWith("/api/") || req.url.startsWith("/assets/")) {
      return reply.status(404).send({ error: "not found" });
    }
    return shell(reply);
  });
}

/**
 * Listens, and on SIGTERM finishes the requests in flight before exiting, so
 * an update that starts the new container first never drops a request.
 */
export async function serve(app: FastifyInstance, db: Db, port: number): Promise<void> {
  await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 8_000).unref();
    await app.close().catch(() => {});
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
