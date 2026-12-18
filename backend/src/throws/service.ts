import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CpAmm } from "@meteora-ag/cp-amm-sdk";
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { AttemptInFlight, attemptOutcome } from "../chain/attempt";
import { addressOf } from "../chain/keys";
import {
  createPresalePool, derivePositionAddress, derivePositionNftAccount, PLACEHOLDER_DECIMALS, toBig, TOKEN_2022_PROGRAM_ID,
} from "../chain/meteora";
import { fetchPumpQuote, presaleTargetLamports } from "../chain/pump";
import { buildTx, confirm } from "../chain/send";
import { METADATA_PROGRAM_ID, metadataPda, placeholderMintInstructions } from "../chain/token";
import type { Config } from "../core/config";
import { feeLamports, poolShape, solToLamports, type PoolShape } from "../core/curve";
import { big, type Db } from "../db/db";
import { getLaunch, logTx, raiseFlag } from "../ledger/ledger";
import { creatorBondLamports, throwId, throwProblems, type ExpectedThrow, type ObservedThrow, type ThrowInput } from "./input";

export interface LaunchSetup {
  treasury: PublicKey;
  freezer: PublicKey;
}

/**
 * What the site needs before it can let anyone open a throw: where the
 * liquidity position goes (the treasury wallet) and who may freeze. Addresses
 * are enough: the API builds transactions for the creator to sign and never
 * signs with either key itself.
 */
export function launchSetup(cfg: Config): LaunchSetup | null {
  const treasury = addressOf(cfg.TREASURY_PUBKEY, cfg.TREASURY_KEYPAIR, "TREASURY");
  const freezer = addressOf(cfg.FREEZER_PUBKEY, cfg.FREEZER_KEYPAIR, "FREEZER");
  if (!treasury || !freezer) return null;
  if (treasury.equals(freezer)) throw new Error("the treasury and the freezer must be two different wallets");
  return { treasury, freezer };
}

function requireSetup(cfg: Config): LaunchSetup {
  const s = launchSetup(cfg);
  if (!s) throw new Error("Launching is not switched on yet: the treasury wallet and freeze authority are not configured.");
  return s;
}

export interface ThrowTerms {
  targetLamports: bigint;
  shape: PoolShape;
  bondLamports: bigint;
}

let termsCache: { at: number; key: string; value: ThrowTerms } | undefined;

/** The target and pool shape a throw opened right now would get, from pump.fun's live price for the whole curve. */
export async function throwTerms(conn: Connection, cfg: Config): Promise<ThrowTerms> {
  const key = `${cfg.RPC_URL}|${cfg.LAUNCH_FIXED_COSTS_SOL}|${cfg.LAUNCH_MARGIN_BPS}|${cfg.POOL_FEE_BPS}|${cfg.CREATOR_BOND}`;
  if (termsCache && termsCache.key === key && Date.now() - termsCache.at < 30_000) return termsCache.value;
  const quote = await fetchPumpQuote(conn);
  const targetLamports = presaleTargetLamports(quote, solToLamports(cfg.LAUNCH_FIXED_COSTS_SOL), BigInt(cfg.LAUNCH_MARGIN_BPS));
  // 0.2% headroom above the target, so success never depends on someone buying the last dust of the range.
  const shape = poolShape(quote.curve, targetLamports + feeLamports(targetLamports, 20n));
  const value: ThrowTerms = {
    targetLamports, shape, bondLamports: cfg.CREATOR_BOND ? creatorBondLamports(shape.selloutLamports, cfg.POOL_FEE_BPS) : 0n,
  };
  termsCache = { at: Date.now(), key, value };
  return value;
}

export type ThrowStep = "mint" | "pool";
export type ThrowProgress =
  | { id: string; done: true }
  | { id: string; done: false; transactions: { step: ThrowStep; transaction: string }[]; token?: string };

/** A draft that can no longer be finished: nothing of it reached the chain. The site forgets it on this error alone. */
export class DraftGone extends Error {
  readonly code = "draft_gone";
}

/** Stored on the draft: what was built for the creator to sign, and what the chain must look like afterwards. */
interface CreateRefs {
  creator: string;
  pool: string;
  mintMsg: string;
  mintLvbh: number;
  mintSig?: string;
  poolMsg: string;
  poolLvbh: number;
  poolSig?: string;
  placeholderAmount: string;
  sqrtMinPrice: string;
  sqrtMaxPrice: string;
  liquidity: string;
  bondLamports: string;
  /** sha256 of the secret handed to the creator's browser; picking a draft up again needs the secret. */
  tokenHash?: string;
}

const b64 = (tx: VersionedTransaction) => Buffer.from(tx.serialize()).toString("base64");
const messageHash = (tx: VersionedTransaction) => createHash("sha256").update(tx.message.serialize()).digest("hex");
const sha256 = (v: string) => createHash("sha256").update(v).digest();

/** What became of a transaction this server relayed, without waiting: landed, gone for good, or still able to land. */
async function relayed(conn: Connection, signature: string, lastValidBlockHeight: number): Promise<"landed" | "gone" | "pending"> {
  try {
    return (await attemptOutcome(conn, { signature, lastValidBlockHeight }, { waitMs: 0 })) === "landed" ? "landed" : "gone";
  } catch (e) {
    if (e instanceof AttemptInFlight) return "pending";
    throw e;
  }
}

function createRefs(l: Record<string, any>): CreateRefs {
  const refs = (typeof l.refs === "string" ? JSON.parse(l.refs) : l.refs) ?? {};
  if (!refs.create) throw new Error("This throw was not created on the launch page.");
  return refs.create as CreateRefs;
}

async function setCreateRefs(db: Db, id: string, patch: Partial<CreateRefs>): Promise<void> {
  await db.query(
    `UPDATE launches SET refs = jsonb_set(refs, '{create}', (refs->'create') || $2::jsonb), updated_at=now() WHERE id=$1`,
    [id, JSON.stringify(patch)]);
}

async function buildPoolTx(conn: Connection, cfg: Config, setup: LaunchSetup, creator: PublicKey, mint: PublicKey, shape: PoolShape, bond: bigint) {
  const positionNft = Keypair.generate();
  const pool = await createPresalePool(conn, {
    deployer: creator, owner: setup.treasury, placeholderMint: mint, shape, feeBps: cfg.POOL_FEE_BPS, positionNft,
  });
  const ixs = [...pool.instructions];
  // The refund bond travels with the pool: either both exist or neither does.
  if (bond > 0n) ixs.push(SystemProgram.transfer({ fromPubkey: creator, toPubkey: setup.treasury, lamports: bond }));
  const built = await buildTx(conn, creator, ixs, [positionNft], { cuLimit: 500_000, priorityMicroLamports: cfg.PRIORITY_FEE_MICROLAMPORTS });
  return { ...built, pool: pool.pool, positionNft: positionNft.publicKey, liquidity: pool.liquidity };
}

/** Drafts nobody signed, and images no throw uses, do not stay in the database. Tidying up never fails a request. */
async function pruneAbandoned(db: Db): Promise<void> {
  try {
    await db.query(
      `DELETE FROM launches l WHERE status='draft' AND creator IS NOT NULL AND created_at < now() - interval '6 hours'
         AND refs->'create'->>'mintSig' IS NULL AND refs->'create'->>'poolSig' IS NULL
         AND NOT EXISTS (SELECT 1 FROM tx_log t WHERE t.launch_id = l.id)
         AND NOT EXISTS (SELECT 1 FROM flags f WHERE f.launch_id = l.id)`);
    await db.query(
      `DELETE FROM images WHERE created_at < now() - interval '6 hours'
         AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.image_id = images.id)`);
  } catch (e) {
    console.error(`could not prune abandoned drafts: ${(e as Error).message}`);
  }
}

/**
 * Step one of opening a throw. Stores the image and a draft, and returns two
 * transactions for the creator's wallet: one creates the locked placeholder
 * token, the other deposits its whole supply into the pool, hands the
 * liquidity position to the treasury wallet and posts the refund bond. The
 * creator pays for and signs both. The only keys this server uses are the two
 * brand-new account addresses, which exist for this request alone and control
 * nothing afterwards.
 */
export async function prepareThrow(db: Db, conn: Connection, cfg: Config, input: ThrowInput): Promise<ThrowProgress> {
  const setup = requireSetup(cfg);
  const creator = new PublicKey(input.wallet);
  const terms = await throwTerms(conn, cfg);
  await pruneAbandoned(db);

  let id = throwId(input.symbol);
  while ((await db.query(`SELECT 1 FROM launches WHERE id=$1`, [id])).rows.length) id = throwId(input.symbol);

  const mint = Keypair.generate();
  const mintIxs = await placeholderMintInstructions(conn, {
    mint, deployer: creator, freezer: setup.freezer, metadataAuthority: setup.treasury,
    name: `LOCKED THROW - ${input.symbol}`.slice(0, 32), symbol: `${input.symbol}-LOCK`.slice(0, 10),
    uri: `${cfg.PUBLIC_BASE_URL}/api/launches/${id}/metadata.json`,
    supply: terms.shape.placeholderAmount, decimals: PLACEHOLDER_DECIMALS,
  });
  const mintTx = await buildTx(conn, creator, mintIxs, [mint], { cuLimit: 200_000, priorityMicroLamports: cfg.PRIORITY_FEE_MICROLAMPORTS });
  const poolTx = await buildPoolTx(conn, cfg, setup, creator, mint.publicKey, terms.shape, terms.bondLamports);

  const token = randomBytes(24).toString("base64url");
  const create: CreateRefs = {
    creator: input.wallet, pool: poolTx.pool.toBase58(), tokenHash: sha256(token).toString("hex"),
    mintMsg: messageHash(mintTx.tx), mintLvbh: mintTx.lastValidBlockHeight,
    poolMsg: messageHash(poolTx.tx), poolLvbh: poolTx.lastValidBlockHeight,
    placeholderAmount: terms.shape.placeholderAmount.toString(), sqrtMinPrice: terms.shape.sqrtMinPrice.toString(),
    sqrtMaxPrice: terms.shape.sqrtMaxPrice.toString(), liquidity: poolTx.liquidity.toString(), bondLamports: terms.bondLamports.toString(),
  };
  await db.tx(async (q) => {
    await q.query(`INSERT INTO images (id, mime, bytes, size) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
      [input.image.id, input.image.mime, input.image.bytes, input.image.bytes.length]);
    await q.query(
      `INSERT INTO launches (id, name, symbol, cluster, status, placeholder_mint, treasury, freezer, deadline,
         target_lamports, sellout_lamports, pool_fee_bps, position_nft, description, website, x_url, image_id, creator, refs)
       VALUES ($1,$2,$3,$4,'draft',$5,$6,$7, now() + make_interval(mins => $8::int), $9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb)`,
      [id, input.name, input.symbol, cfg.CLUSTER, mint.publicKey.toBase58(), setup.treasury.toBase58(),
        setup.freezer.toBase58(), cfg.THROW_DURATION_MINUTES, terms.targetLamports.toString(), terms.shape.selloutLamports.toString(),
        cfg.POOL_FEE_BPS, poolTx.positionNft.toBase58(), input.description, input.website, input.xUrl, input.image.id, input.wallet,
        JSON.stringify({ create })]);
  });
  return { id, token, done: false, transactions: [{ step: "mint", transaction: b64(mintTx.tx) }, { step: "pool", transaction: b64(poolTx.tx) }] };
}

/** Turns a failed simulation into something a creator can act on. */
function simulationError(err: unknown, logs: string[]): Error {
  const text = `${JSON.stringify(err)} ${logs.join(" ")}`;
  if (/insufficient (lamports|funds)|InsufficientFundsForRent|InsufficientFundsForFee|"Custom":1\b/i.test(text)) {
    return new Error("Your wallet does not hold enough SOL for the network rent, fees and the refund bond.");
  }
  if (/BlockhashNotFound/i.test(text)) return new Error("The approval came too late and the transaction expired before it was sent. Press Continue to pick the throw up again.");
  const last = logs.filter((l) => /error|failed/i.test(l)).pop() ?? JSON.stringify(err);
  return new Error(`The network would reject this transaction, so it was not sent: ${last}`);
}

/** Resolves as soon as the network has processed a transaction, without waiting for it to be confirmed. */
async function processed(conn: Connection, signature: string, lastValidBlockHeight: number): Promise<void> {
  for (let i = 0; ; i++) {
    const st = (await conn.getSignatureStatuses([signature])).value[0];
    if (st?.err) throw new Error(`The transaction failed on chain: ${JSON.stringify(st.err)}`);
    if (st) return;
    if (i % 10 === 9 && (await conn.getBlockHeight("processed")) > lastValidBlockHeight) {
      throw new Error("The transaction expired before it landed. Press Continue to pick the throw up again.");
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Sends a transaction the creator signed. It is only ever one this server
 * built (the caller matched its message hash), it is simulated with signature
 * checks first, and its signature is stored before it is broadcast, so a
 * crash in between can be picked up again.
 *
 * When the token and the pool transaction arrive together they are sent back
 * to back: the token one is only waited on until the network has processed it
 * (`quick`), and the pool one is checked against that newest state (`fresh`)
 * and sent at once. The pool's address is fixed by the token, and anyone may
 * create a pool at it once the token exists, so the time between the two is
 * kept to about a block instead of however long a second approval takes.
 */
async function relay(
  db: Db, conn: Connection, id: string, step: ThrowStep, tx: VersionedTransaction, lastValidBlockHeight: number,
  opts: { quick?: boolean; fresh?: boolean } = {},
): Promise<void> {
  if (tx.signatures.some((s) => s.every((b) => b === 0))) throw new Error("The transaction is missing a signature. Approve it in your wallet and try again.");
  const signature = bs58.encode(tx.signatures[0]!);
  for (let attempt = 0; ; attempt++) {
    const sim = await conn.simulateTransaction(tx, { sigVerify: true, commitment: opts.fresh ? "processed" : "confirmed" });
    if (!sim.value.err) break;
    // The node answering may be a moment behind the one that saw the previous step.
    if (attempt >= (opts.fresh ? 8 : 3)) throw simulationError(sim.value.err, sim.value.logs ?? []);
    await new Promise((r) => setTimeout(r, opts.fresh ? 250 : 900));
  }
  // Written down before it is sent, and only while this is still the transaction the draft expects: a pool
  // transaction that was rebuilt in the meantime carries another position, and must never be the one that lands.
  const field = step === "mint" ? "mint" : "pool";
  const claimed = await db.query(
    `UPDATE launches SET refs = jsonb_set(refs, ARRAY['create', $2::text], to_jsonb($3::text)), updated_at=now()
     WHERE id=$1 AND status='draft' AND refs->'create'->>($4::text) = $5 RETURNING id`,
    [id, `${field}Sig`, signature, `${field}Msg`, messageHash(tx)]);
  if (!claimed.rows.length) throw new Error("This throw was prepared again in the meantime, so nothing was sent. Press Continue to pick it up.");
  await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  if (opts.quick) await processed(conn, signature, lastValidBlockHeight);
  else await confirm(conn, signature, tx.message.recentBlockhash, lastValidBlockHeight);
  await logTx(db, id, step === "mint" ? "placeholder_mint" : "pool_create", opts.quick ? "processed" : "confirmed", signature, {});
}

async function observeThrow(conn: Connection, a: { mint: PublicKey; pool: PublicKey; positionNft: PublicKey }): Promise<ObservedThrow> {
  const position = derivePositionAddress(a.positionNft);
  const [mintInfo, metaInfo, nftInfo, poolInfo, positionInfo] = await conn.getMultipleAccountsInfo(
    [a.mint, metadataPda(a.mint), derivePositionNftAccount(a.positionNft), a.pool, position], "confirmed");
  const out: ObservedThrow = { mint: null, metadataUpdateAuthority: null, pool: null, position: null, positionNftOwner: null };
  if (mintInfo && mintInfo.owner.equals(TOKEN_PROGRAM_ID)) {
    const m = unpackMint(a.mint, mintInfo, TOKEN_PROGRAM_ID);
    out.mint = {
      supply: m.supply, decimals: m.decimals,
      mintAuthority: m.mintAuthority?.toBase58() ?? null, freezeAuthority: m.freezeAuthority?.toBase58() ?? null,
    };
  }
  if (metaInfo && metaInfo.owner.equals(METADATA_PROGRAM_ID) && metaInfo.data.length >= 33) {
    out.metadataUpdateAuthority = new PublicKey(metaInfo.data.subarray(1, 33)).toBase58();
  }
  // The position NFT is a Token-2022 account: owner at byte 32, amount at byte 64.
  if (nftInfo && nftInfo.owner.equals(TOKEN_2022_PROGRAM_ID) && nftInfo.data.length >= 72 && nftInfo.data.readBigUInt64LE(64) === 1n) {
    out.positionNftOwner = new PublicKey(nftInfo.data.subarray(32, 64)).toBase58();
  }
  const amm = new CpAmm(conn);
  if (poolInfo) {
    const p = await amm.fetchPoolState(a.pool);
    out.pool = {
      tokenAMint: p.tokenAMint.toBase58(), tokenBMint: p.tokenBMint.toBase58(), sqrtMinPrice: toBig(p.sqrtMinPrice),
      sqrtMaxPrice: toBig(p.sqrtMaxPrice), liquidity: toBig(p.liquidity), collectFeeMode: p.collectFeeMode,
      protocolFeePercent: p.poolFees.protocolFeePercent,
    };
  }
  if (positionInfo) {
    const s = await amm.fetchPositionState(position);
    out.position = { pool: s.pool.toBase58(), liquidity: toBig(s.unlockedLiquidity.add(s.vestedLiquidity).add(s.permanentLockedLiquidity)) };
  }
  return out;
}

/**
 * Lists a draft as an open throw. Runs only after the pool transaction this
 * server built has confirmed, and only if the chain then matches a correct
 * throw in every respect that protects buyers (see throwProblems). The
 * clock starts here.
 */
export async function activateThrow(db: Db, conn: Connection, cfg: Config, id: string): Promise<ThrowProgress> {
  const l = await getLaunch(db, id);
  if (l.status !== "draft") return { id, done: true };
  const c = createRefs(l);
  const setup = requireSetup(cfg);
  if (!c.poolSig) throw new Error("The pool for this throw was not created through this site, so it cannot be listed.");
  const st = (await conn.getSignatureStatuses([c.poolSig], { searchTransactionHistory: true })).value[0];
  if (!st || st.err || !["confirmed", "finalized"].includes(st.confirmationStatus ?? "")) {
    throw new Error("The pool transaction has not confirmed. Wait a few seconds and continue.");
  }
  const mint = new PublicKey(l.placeholder_mint);
  const pool = new PublicKey(c.pool);
  const positionNft = new PublicKey(l.position_nft);
  const expected: ExpectedThrow = {
    mint: mint.toBase58(), treasury: setup.treasury.toBase58(), freezer: setup.freezer.toBase58(), supply: big(c.placeholderAmount),
    decimals: PLACEHOLDER_DECIMALS, sqrtMinPrice: big(c.sqrtMinPrice), sqrtMaxPrice: big(c.sqrtMaxPrice), liquidity: big(c.liquidity),
    pool: pool.toBase58(), wsolMint: NATIVE_MINT.toBase58(),
  };
  const problems = throwProblems(expected, await observeThrow(conn, { mint, pool, positionNft }));
  if (problems.length) {
    await raiseFlag(db, id, "create_check", c.creator, c.poolSig, { problems });
    throw new Error(`This throw did not pass its on-chain checks and was not listed: ${problems.join("; ")}.`);
  }
  const tokenVault = (await new CpAmm(conn).fetchPoolState(pool)).tokenAVault;
  await db.tx(async (q) => {
    const r = await q.query(
      `UPDATE launches SET status='live', pool=$2, pool_token_vault=$3, position=$4, reserve_lamports=$5,
         deadline = now() + make_interval(mins => $6::int), created_at=now(), updated_at=now()
       WHERE id=$1 AND status='draft' RETURNING id`,
      [id, pool.toBase58(), tokenVault.toBase58(), derivePositionAddress(positionNft).toBase58(), c.bondLamports, cfg.THROW_DURATION_MINUTES]);
    if (!r.rows.length) return;
    // The pool's own token account and the treasury's are never frozen: the withdrawal needs both. The creator's is frozen like anyone's.
    const exempt: [string, string][] = [
      [tokenVault.toBase58(), "pool"],
      [getAssociatedTokenAddressSync(mint, setup.treasury, true).toBase58(), setup.treasury.toBase58()],
    ];
    for (const [address, owner] of exempt) {
      await q.query(
        `INSERT INTO token_accounts (launch_id, address, owner, state) VALUES ($1,$2,$3,'exempt')
         ON CONFLICT (launch_id, address) DO UPDATE SET state='exempt'`, [id, address, owner]);
    }
  });
  return { id, done: true };
}

/** True when `token` is the secret this draft's creator was given. */
function holdsDraft(c: CreateRefs, token: string | undefined): boolean {
  if (!c.tokenHash || !token) return false;
  const want = Buffer.from(c.tokenHash, "hex");
  const got = sha256(token);
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Where a draft stands, read from the chain: listed already, ready to be
 * listed, waiting for a (freshly built) pool transaction, or never broadcast.
 * Only the browser that started the draft may do this (it holds the draft's
 * secret), and a new pool transaction is only built once the previous one can
 * no longer land: two pool transactions for one throw would each create a
 * different position, and only one of them is the one this draft checks.
 */
export async function nextThrowStep(db: Db, conn: Connection, cfg: Config, id: string, token?: string): Promise<ThrowProgress> {
  let l: Record<string, any>;
  try {
    l = await getLaunch(db, id);
  } catch {
    throw new DraftGone("This draft no longer exists. Start again from the form; nothing was charged.");
  }
  if (l.status !== "draft") return { id, done: true };
  const c = createRefs(l);
  if (!holdsDraft(c, token)) throw new Error("This draft can only be continued from the browser that started it.");
  return continueDraft(db, conn, cfg, l);
}

async function continueDraft(db: Db, conn: Connection, cfg: Config, l: Record<string, any>): Promise<ThrowProgress> {
  const id = l.id as string;
  const c = createRefs(l);
  const setup = requireSetup(cfg);
  const mint = new PublicKey(l.placeholder_mint);
  if (await conn.getAccountInfo(new PublicKey(c.pool), "confirmed")) return activateThrow(db, conn, cfg, id);
  if (c.poolSig) {
    const was = await relayed(conn, c.poolSig, c.poolLvbh);
    if (was === "landed") return activateThrow(db, conn, cfg, id);
    if (was === "pending") throw new Error("The pool transaction is still being confirmed. Wait a minute, then press Continue.");
  }
  if (!(await conn.getAccountInfo(mint, "confirmed"))) {
    const was = c.mintSig ? await relayed(conn, c.mintSig, c.mintLvbh) : "gone";
    if (was !== "gone") throw new Error("The token transaction is still being confirmed. Wait a minute, then press Continue.");
    throw new DraftGone("Nothing was sent for this draft before its transactions expired. Start again from the form; nothing was charged.");
  }
  const shape: PoolShape = {
    placeholderAmount: big(c.placeholderAmount), sqrtMinPrice: big(c.sqrtMinPrice), sqrtMaxPrice: big(c.sqrtMaxPrice),
    selloutLamports: big(l.sellout_lamports),
  };
  const poolTx = await buildPoolTx(conn, cfg, setup, new PublicKey(c.creator), mint, shape, big(c.bondLamports));
  // One statement, and only if nothing was relayed since this draft was read: the position recorded here is always
  // the one the current pool transaction creates.
  const patch = { poolMsg: messageHash(poolTx.tx), poolLvbh: poolTx.lastValidBlockHeight, liquidity: poolTx.liquidity.toString() };
  const swapped = await db.query(
    `UPDATE launches SET position_nft=$2, refs = jsonb_set(refs, '{create}', ((refs->'create') - 'poolSig') || $3::jsonb), updated_at=now()
     WHERE id=$1 AND status='draft' AND refs->'create'->>'poolMsg' = $4
       AND (refs->'create'->>'poolSig') IS NOT DISTINCT FROM $5 RETURNING id`,
    [id, poolTx.positionNft.toBase58(), JSON.stringify(patch), c.poolMsg, c.poolSig ?? null]);
  if (!swapped.rows.length) throw new Error("This throw changed while it was being prepared. Press Continue again.");
  return { id, done: false, transactions: [{ step: "pool", transaction: b64(poolTx.tx) }] };
}

/**
 * Takes the transactions back from the creator's wallet, signed, and carries
 * the throw as far as it will go: placeholder token, then pool, then the
 * on-chain checks and listing. Anything that is not byte-for-byte a
 * transaction prepared for this draft is refused.
 */
export async function submitThrow(db: Db, conn: Connection, cfg: Config, id: string, signed: string[]): Promise<ThrowProgress> {
  const l = await getLaunch(db, id);
  if (l.status !== "draft") return { id, done: true };
  const c = createRefs(l);
  const byHash = new Map<string, VersionedTransaction>();
  for (const s of signed.slice(0, 2)) {
    const tx = VersionedTransaction.deserialize(Buffer.from(String(s), "base64"));
    byHash.set(messageHash(tx), tx);
  }
  const mintTx = byHash.get(c.mintMsg);
  const poolTx = byHash.get(c.poolMsg);
  if (!mintTx && !poolTx) throw new Error("These are not the transactions prepared for this throw. Press Continue to get the current one.");
  // Both in hand: send them back to back, so the token exists without its pool for about one block.
  const together = !!mintTx && !!poolTx;
  let mintJustSent = false;
  if (mintTx && !(await conn.getAccountInfo(new PublicKey(l.placeholder_mint), "confirmed"))) {
    await relay(db, conn, id, "mint", mintTx, c.mintLvbh, { quick: together });
    mintJustSent = together;
  }
  if (!poolTx) return continueDraft(db, conn, cfg, await getLaunch(db, id));
  if (!(await conn.getAccountInfo(new PublicKey(c.pool), "confirmed"))) await relay(db, conn, id, "pool", poolTx, c.poolLvbh, { fresh: mintJustSent });
  return activateThrow(db, conn, cfg, id);
}
