import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { ceilDiv } from "../core/curve";

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const X_HOSTS = new Set(["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);

export interface ThrowInput {
  wallet: string;
  name: string;
  symbol: string;
  description: string;
  website: string | null;
  xUrl: string | null;
  image: { mime: string; bytes: Buffer; id: string };
}

/** Recognises an image by its first bytes. The declared type and file name are never trusted, and SVG is not accepted. */
export function sniffImage(b: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (b.length >= 6 && at(0, 0x47, 0x49, 0x46, 0x38) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

function link(raw: unknown, label: string, hosts?: Set<string>): string | null {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) return null;
  if (v.length > 200) throw new Error(`${label} is too long (200 characters at most)`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${label} must be a full link starting with https://`);
  }
  if (u.protocol !== "https:" || u.username || u.password) throw new Error(`${label} must be a plain https:// link`);
  if (hosts && !hosts.has(u.hostname.toLowerCase())) throw new Error(`${label} must be a link on x.com`);
  return u.toString();
}

/**
 * Checks everything a creator typed before anything is stored or built.
 * Every error is a sentence the form can show as is.
 */
export function parseThrowInput(raw: Record<string, unknown> | null | undefined): ThrowInput {
  const r = raw ?? {};
  let wallet: string;
  try {
    wallet = new PublicKey(String(r.wallet)).toBase58();
  } catch {
    throw new Error("Connect a wallet first");
  }
  const name = String(r.name ?? "").trim().replace(/\s+/g, " ");
  if (!name) throw new Error("Give the coin a name");
  if (Buffer.byteLength(name) > 32) throw new Error("The name is too long (32 characters at most)");
  const symbol = String(r.symbol ?? "").trim().replace(/^\$/, "").toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(symbol)) throw new Error("The ticker must be 2 to 10 letters or digits");
  const description = String(r.description ?? "").trim();
  if (description.length > 600) throw new Error("The description is too long (600 characters at most)");

  const b64 = typeof r.image === "string" ? r.image.replace(/^data:[^,]*,/, "") : "";
  if (!b64) throw new Error("Add an image for the coin");
  if (b64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error("The image is too large or unreadable (2 MB at most)");
  }
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("The image is too large (2 MB at most)");
  const mime = sniffImage(bytes);
  if (!mime) throw new Error("The image must be a PNG, JPEG, GIF or WebP file");

  return {
    wallet, name, symbol, description,
    website: link(r.website, "The website"),
    xUrl: link(r.xUrl, "The X link", X_HOSTS),
    image: { mime, bytes, id: createHash("sha256").update(bytes).digest("hex").slice(0, 40) },
  };
}

/** `sunb-k3x9`: readable, unique enough, and safe in a URL. */
export function throwId(symbol: string, rand: () => number = Math.random): string {
  const tail = Array.from({ length: 5 }, () => "abcdefghijkmnpqrstuvwxyz23456789"[Math.floor(rand() * 32)]).join("");
  return `${symbol.toLowerCase()}-${tail}`;
}

/** Meteora keeps this share of every pool fee; it never comes back when liquidity is withdrawn. */
export const POOL_PROTOCOL_FEE_PERCENT = 20n;

/**
 * What the creator posts so a failed throw can refund in full. Buyers are
 * refunded what they paid including the pool fee, but the protocol's share of
 * that fee is gone. Sized for a throw that sells out completely, plus a
 * quarter on top for fees on sells and rounding.
 */
export function creatorBondLamports(selloutLamports: bigint, poolFeeBps: number): bigint {
  const protocolShare = ceilDiv(selloutLamports * BigInt(poolFeeBps) * POOL_PROTOCOL_FEE_PERCENT, 10_000n * 100n);
  return ceilDiv(protocolShare * 125n, 100n);
}

export interface ExpectedThrow {
  mint: string;
  treasury: string;
  freezer: string;
  supply: bigint;
  decimals: number;
  sqrtMinPrice: bigint;
  sqrtMaxPrice: bigint;
  liquidity: bigint;
  pool: string;
  wsolMint: string;
}

/** What is actually on chain, read after the creator's transactions confirmed. `null` means the account is missing. */
export interface ObservedThrow {
  mint: { supply: bigint; decimals: number; mintAuthority: string | null; freezeAuthority: string | null } | null;
  metadataUpdateAuthority: string | null;
  pool: {
    tokenAMint: string; tokenBMint: string; sqrtMinPrice: bigint; sqrtMaxPrice: bigint; liquidity: bigint;
    collectFeeMode: number; protocolFeePercent: number;
  } | null;
  position: { pool: string; liquidity: bigint } | null;
  positionNftOwner: string | null;
}

/**
 * The gate between "a creator signed something" and "buyers can see this
 * throw". Returns every way the chain differs from what a throw must be; an
 * empty list means it is safe to list. Nothing here trusts the creator: a
 * throw with spare placeholder tokens, a different price range, another
 * liquidity owner or a live mint authority could take buyers' SOL.
 */
export function throwProblems(e: ExpectedThrow, o: ObservedThrow): string[] {
  const out: string[] = [];
  if (!o.mint) out.push("the placeholder token does not exist");
  else {
    if (o.mint.supply !== e.supply) out.push(`placeholder supply is ${o.mint.supply}, expected ${e.supply}`);
    if (o.mint.decimals !== e.decimals) out.push(`placeholder has ${o.mint.decimals} decimals, expected ${e.decimals}`);
    if (o.mint.mintAuthority !== null) out.push("the placeholder can still be minted");
    if (o.mint.freezeAuthority !== e.freezer) out.push("the placeholder's freeze authority is not the platform's");
  }
  if (o.metadataUpdateAuthority !== e.treasury) out.push("the placeholder's metadata is not controlled by the platform's treasury");
  if (!o.pool) out.push("the pool does not exist");
  else {
    if (o.pool.tokenAMint !== e.mint || o.pool.tokenBMint !== e.wsolMint) out.push("the pool does not pair the placeholder with SOL");
    if (o.pool.sqrtMinPrice !== e.sqrtMinPrice || o.pool.sqrtMaxPrice !== e.sqrtMaxPrice) out.push("the pool's price range is not the throw's");
    // The whole supply deposited at the bottom of this range gives exactly this liquidity; less means tokens were kept back.
    if (o.pool.liquidity !== e.liquidity) out.push(`pool liquidity is ${o.pool.liquidity}, expected ${e.liquidity}`);
    if (o.pool.collectFeeMode !== 1) out.push("the pool does not collect its fee in SOL only");
    if (BigInt(o.pool.protocolFeePercent) > POOL_PROTOCOL_FEE_PERCENT) out.push(`the pool's protocol fee share is ${o.pool.protocolFeePercent}%, above the ${POOL_PROTOCOL_FEE_PERCENT}% the refund bond covers`);
  }
  if (!o.position) out.push("the liquidity position does not exist");
  else {
    if (o.position.pool !== e.pool) out.push("the liquidity position belongs to another pool");
    if (o.pool && o.position.liquidity !== o.pool.liquidity) out.push("the pool has liquidity the treasury does not own");
  }
  if (o.positionNftOwner !== e.treasury) out.push("the liquidity position is not owned by the platform's treasury");
  return out;
}
