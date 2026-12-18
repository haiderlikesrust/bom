import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { Connection, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { buildBuyInstructions, liquidityOwnership } from "../chain/meteora";
import { OUTSIDE_LIQUIDITY_REASON } from "../flows/flows";
import type { Config } from "../core/config";
import { big, type Db } from "../db/db";
import { getLaunch, launchTotals, walletLedger, refsOf } from "../ledger/ledger";
import { exploreThrows, parseExploreQuery, siteStats } from "./explore";
import { parseThrowInput } from "../throws/input";
import { launchSetup, nextThrowStep, prepareThrow, submitThrow, throwTerms } from "../throws/service";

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
    closedEarlyReason: refsOf(l).outside ? OUTSIDE_LIQUIDITY_REASON : null,
    deadline: new Date(l.deadline).toISOString(), createdAt: new Date(l.created_at).toISOString(),
    targetLamports: l.target_lamports, selloutLamports: l.sellout_lamports, poolFeeBps: l.pool_fee_bps,
    reserveLamports: l.reserve_lamports,
    description: l.description ?? "", website: l.website ?? null, xUrl: l.x_url ?? null,
    image: l.image_id ? `/api/images/${l.image_id}` : null, creator: l.creator ?? null,
    raisedLamports: s(t.principalLamports), paidLamports: s(t.buysLamports - t.sellsLamports),
    buyers: t.buyers, swaps: t.swapCount, frozenAccounts: Number(frozen.rows[0]?.n ?? 0),
    addresses: {
      placeholderMint: l.placeholder_mint, pool: l.pool, treasury: l.treasury ?? l.vault ?? null, freezer: l.freezer,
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

/** Lets `max` calls through per key in any `windowMs`; the rest are told to wait. In memory: it resets on restart, which is fine. */
export function rateLimiter(max: number, windowMs: number): (key: string, now?: number) => boolean {
  const hits = new Map<string, number[]>();
  return (key, now = Date.now()) => {
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) { hits.set(key, recent); return false; }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5_000) for (const [k, v] of hits) if (v.every((t) => now - t >= windowMs)) hits.delete(k);
    return true;
  };
}

/**
 * The public API behind the site. It reads the ledger, builds unsigned
 * transactions for a visitor's own wallet to sign, and relays the ones a
 * creator signed to open a throw. It signs nothing itself: the treasury key
 * that moves funds is only ever loaded by the operator commands.
 */
export async function buildServer(db: Db, cfg: Config, conn?: Connection): Promise<FastifyInstance> {
  // Behind the host's reverse proxy the client address is in X-Forwarded-For.
  const app = Fastify({ logger: false, trustProxy: true });
  await app.register(cors, { origin: true });

  app.setErrorHandler((err, _req, reply) => {
    const e = err as Error & { code?: unknown };
    const notFound = /not found/i.test(e.message);
    // `code` is only ever one of this server's own (draft_gone); anything else stays out of the response.
    const code = e.code === "draft_gone" ? e.code : undefined;
    void reply.status(notFound ? 404 : 400).send({ error: e.message, code });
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
    return {
      cluster: cfg.CLUSTER, platformToken: mint ? { mint, ticker: ticker || null } : null,
      launch: {
        enabled: launchOff() === null, reason: launchOff(), durationMinutes: cfg.THROW_DURATION_MINUTES, poolFeeBps: cfg.POOL_FEE_BPS,
      },
    };
  });

  // ---------------------------------------------------------------- opening a throw

  const setup = launchSetup(cfg);
  /** Why a visitor cannot open a throw right now, or null when they can. */
  const launchOff = (): "demo" | "setup" | null => (!conn ? "demo" : !setup ? "setup" : null);
  const chain = (): Connection => {
    const off = launchOff();
    if (off === "demo") throw new Error("Launching is off in the demo.");
    if (off === "setup") throw new Error("Launching is not switched on yet.");
    return conn!;
  };
  const perVisitor = rateLimiter(6, 10 * 60_000);
  const overall = rateLimiter(120, 10 * 60_000);

  /** The target and costs a throw opened right now would get. */
  app.get("/api/throws/terms", async (_req, reply) => {
    const t = await throwTerms(chain(), cfg);
    return reply.header("cache-control", "no-store").send({
      targetLamports: s(t.targetLamports), selloutLamports: s(t.shape.selloutLamports), bondLamports: s(t.bondLamports),
      durationMinutes: cfg.THROW_DURATION_MINUTES, poolFeeBps: cfg.POOL_FEE_BPS,
    });
  });

  /** Stores the coin's details and image, and returns the transactions the creator's wallet signs. */
  app.post<{ Body: Record<string, unknown> }>("/api/throws", { bodyLimit: 3_200_000 }, async (req) => {
    const c = chain();
    const input = parseThrowInput(req.body);
    if (!perVisitor(req.ip) || !overall("all")) throw new Error("Too many throws started from here. Wait a few minutes and try again.");
    return prepareThrow(db, c, cfg, input);
  });

  /** Takes the signed transactions back, sends them, checks the result on chain and lists the throw. */
  app.post<{ Params: { id: string }; Body: { transactions?: unknown } }>("/api/throws/:id/submit", async (req) => {
    const txs = Array.isArray(req.body?.transactions) ? req.body.transactions.map(String) : [];
    if (!txs.length) throw new Error("No signed transaction was sent.");
    return submitThrow(db, chain(), cfg, req.params.id, txs);
  });

  /** Picks a half-finished throw up again: what is left to sign, if anything. */
  app.post<{ Params: { id: string }; Body: { token?: unknown } }>("/api/throws/:id/next", async (req) =>
    nextThrowStep(db, chain(), cfg, req.params.id, typeof req.body?.token === "string" ? req.body.token : undefined));

  /** A coin image, straight from our database. Its id is a hash of its bytes, so it never changes. */
  app.get<{ Params: { id: string } }>("/api/images/:id", async (req, reply) => {
    const r = /^[0-9a-f]{40}$/.test(req.params.id)
      ? await db.query<{ mime: string; bytes: Uint8Array }>(`SELECT mime, bytes FROM images WHERE id=$1`, [req.params.id])
      : { rows: [] };
    const img = r.rows[0];
    if (!img) return reply.status(404).send({ error: "not found" });
    return reply
      .header("content-type", img.mime)
      .header("cache-control", "public, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("cross-origin-resource-policy", "cross-origin")
      .send(Buffer.from(img.bytes));
  });

  /** pump.fun-style metadata for the real coin, built from what the creator entered. */
  app.get<{ Params: { id: string } }>("/api/launches/:id/coin.json", async (req) => {
    const l = await getLaunch(db, req.params.id);
    return {
      name: l.name, symbol: l.symbol, description: l.description ?? "",
      image: l.image_id ? `${cfg.PUBLIC_BASE_URL}/api/images/${l.image_id}` : undefined,
      showName: true, createdOn: cfg.PUBLIC_BASE_URL,
      twitter: l.x_url ?? undefined, website: l.website ?? undefined,
    };
  });

  app.get("/api/launches", async () => {
    const r = await db.query<{ id: string }>(`SELECT id FROM launches WHERE status <> 'draft' ORDER BY created_at DESC LIMIT 200`);
    return Promise.all(r.rows.map((x) => summary(db, x.id)));
  });

  /** The explore page: a page of throws, searched, filtered and sorted in the database. */
  app.get<{ Querystring: Record<string, unknown> }>("/api/explore", async (req) => exploreThrows(db, parseExploreQuery(req.query)));

  /** Totals across every throw, for the home page. */
  app.get("/api/stats", async () => siteStats(db));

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
    const asked = Math.floor(Number(req.query.limit ?? 200));
    const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 1000) : 200;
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
    // Wallets may read this before the throw is listed: its pool address is already decided by then.
    const pool = l.pool ?? refsOf(l).create?.pool ?? "not created yet";
    return {
      name: `LOCKED THROW - ${l.symbol}`.slice(0, 32),
      symbol: `${l.symbol}-LOCK`.slice(0, 10),
      description:
        `Locked placeholder for the ${l.name} throw (a refund-if-not-bonded launch round). NOT the real coin and NOT tradable: accounts are frozen after purchase. ` +
        `Refund if not bonded: if the throw does not reach its target by ${deadline}, every buyer is refunded exactly the SOL they paid. ` +
        `If it does, the real coin launches on pump.fun and is airdropped pro rata to holders of this placeholder. ` +
        `Pool: ${pool}. Treasury wallet (holds the funds after the throw ends): ${l.treasury ?? l.vault}. Status: ${cfg.PUBLIC_BASE_URL}/launch/${l.id}`,
      external_url: `${cfg.PUBLIC_BASE_URL}/launch/${l.id}`,
      attributes: [
        { trait_type: "Type", value: "Locked throw, refund if not bonded" },
        { trait_type: "Deadline", value: deadline },
        { trait_type: "Pool", value: pool },
        { trait_type: "Treasury", value: l.treasury ?? l.vault },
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
    if (refsOf(l).outside) throw new Error("this throw has been closed and is being refunded");
    if (l.position) {
      // A buy into a pool someone else has liquidity in would hand them part of the buyer's SOL.
      const own = await liquidityOwnership(conn, new PublicKey(l.pool), new PublicKey(l.position));
      if (own.pool !== own.ours) throw new Error("buying is paused: this pool holds liquidity that is not the throw's, and the throw is being closed");
    }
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
