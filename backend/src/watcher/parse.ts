import { CP_AMM_PROGRAM_ID, CpAmmIdl } from "@meteora-ag/cp-amm-sdk";
import { PublicKey, type VersionedTransactionResponse } from "@solana/web3.js";
import bs58 from "bs58";
import type { SwapRecord } from "../ledger/ledger";

/** A transaction reduced to what the parser needs, in execution order. */
export interface FlatTx {
  signature: string;
  slot: number;
  blockTime: number | null;
  failed: boolean;
  feePayer: string;
  accountKeys: string[];
  instructions: { programId: string; accounts: number[]; data: Buffer }[];
  /** token account index -> { mint, owner }, from pre and post token balances */
  tokenOwners: Map<number, { mint: string; owner: string }>;
}

export function flattenTransaction(signature: string, tx: VersionedTransactionResponse): FlatTx {
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses ?? undefined });
  const accountKeys: string[] = [];
  for (let i = 0; i < keys.length; i++) accountKeys.push(keys.get(i)!.toBase58());
  const inner = new Map<number, { programIdIndex: number; accounts: number[]; data: string }[]>();
  for (const g of tx.meta?.innerInstructions ?? []) inner.set(g.index, g.instructions);
  const instructions: FlatTx["instructions"] = [];
  tx.transaction.message.compiledInstructions.forEach((ix, i) => {
    instructions.push({ programId: accountKeys[ix.programIdIndex]!, accounts: [...ix.accountKeyIndexes], data: Buffer.from(ix.data) });
    for (const sub of inner.get(i) ?? []) {
      instructions.push({ programId: accountKeys[sub.programIdIndex]!, accounts: sub.accounts, data: Buffer.from(bs58.decode(sub.data)) });
    }
  });
  const tokenOwners = new Map<number, { mint: string; owner: string }>();
  for (const b of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) {
    if (b.owner) tokenOwners.set(b.accountIndex, { mint: b.mint, owner: b.owner });
  }
  return {
    signature, slot: tx.slot, blockTime: tx.blockTime ?? null, failed: !!tx.meta?.err,
    feePayer: accountKeys[0]!, accountKeys, instructions, tokenOwners,
  };
}

const disc = (name: string): Buffer => {
  const ix = (CpAmmIdl.instructions as { name: string; discriminator: number[] }[]).find((i) => i.name === name);
  if (!ix) throw new Error(`cp-amm IDL has no instruction '${name}'`);
  return Buffer.from(ix.discriminator);
};
const SWAP_DISCS = [disc("swap"), disc("swap2")];
const swapAccountIndex = (name: string): number => {
  const ix = (CpAmmIdl.instructions as { name: string; accounts: { name: string }[] }[]).find((i) => i.name === "swap2")!;
  const i = ix.accounts.findIndex((a) => a.name === name);
  if (i < 0) throw new Error(`cp-amm swap2 has no account '${name}'`);
  return i;
};
const IX_POOL = swapAccountIndex("pool");
const IX_INPUT = swapAccountIndex("input_token_account");
const IX_OUTPUT = swapAccountIndex("output_token_account");
const IX_PAYER = swapAccountIndex("payer");

/** Anchor's self-CPI event marker, followed by the event's own discriminator. */
export const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const EVT_SWAP2 = Buffer.from(
  (CpAmmIdl.events as { name: string; discriminator: number[] }[]).find((e) => e.name === "EvtSwap2")!.discriminator,
);

export interface SwapEvent {
  pool: string;
  /** 0 = placeholder -> SOL (sell), 1 = SOL -> placeholder (buy) */
  tradeDirection: number;
  collectFeeMode: number;
  hasReferral: boolean;
  includedFeeInputAmount: bigint;
  excludedFeeInputAmount: bigint;
  amountLeft: bigint;
  outputAmount: bigint;
  claimingFee: bigint;
  protocolFee: bigint;
  compoundingFee: bigint;
  referralFee: bigint;
}

/** Decodes an EvtSwap2 event body (bytes after the 16 byte prefix). Fixed layout, no variable fields. */
export function decodeSwapEvent(body: Buffer): SwapEvent {
  let o = 0;
  const u64 = () => { const v = body.readBigUInt64LE(o); o += 8; return v; };
  const u8 = () => { const v = body.readUInt8(o); o += 1; return v; };
  const pool = new PublicKey(body.subarray(o, o + 32)).toBase58(); o += 32;
  const tradeDirection = u8();
  const collectFeeMode = u8();
  const hasReferral = u8() === 1;
  o += 8 + 8 + 1; // params: amount_0, amount_1, swap_mode
  const includedFeeInputAmount = u64();
  const excludedFeeInputAmount = u64();
  const amountLeft = u64();
  const outputAmount = u64();
  o += 16; // next_sqrt_price u128
  const claimingFee = u64();
  const protocolFee = u64();
  const compoundingFee = u64();
  const referralFee = u64();
  return {
    pool, tradeDirection, collectFeeMode, hasReferral, includedFeeInputAmount, excludedFeeInputAmount, amountLeft,
    outputAmount, claimingFee, protocolFee, compoundingFee, referralFee,
  };
}

export interface ParsedSwap extends SwapRecord {
  /** false when the token account's owner could not be read from the transaction */
  attributed: boolean;
}

/**
 * Extracts every swap against `pool` from one transaction: direct swaps and
 * swaps routed through another program alike. Amounts come from the pool's
 * own event, never from balance guesses; the wallet is the owner of the
 * placeholder token account the swap credited or debited.
 */
export function parseSwaps(tx: FlatTx, pool: string, placeholderMint: string): ParsedSwap[] {
  if (tx.failed) return [];
  const program = CP_AMM_PROGRAM_ID.toBase58();
  const out: ParsedSwap[] = [];
  let pending: { input: number; output: number; payer: number } | null = null;
  let eventIndex = 0;
  for (const ix of tx.instructions) {
    if (ix.programId !== program) continue;
    const head = ix.data.subarray(0, 8);
    if (SWAP_DISCS.some((d) => d.equals(head))) {
      if (tx.accountKeys[ix.accounts[IX_POOL]!] === pool) {
        pending = { input: ix.accounts[IX_INPUT]!, output: ix.accounts[IX_OUTPUT]!, payer: ix.accounts[IX_PAYER]! };
      }
      continue;
    }
    if (!head.equals(EVENT_IX_TAG) || !ix.data.subarray(8, 16).equals(EVT_SWAP2)) continue;
    const ev = decodeSwapEvent(ix.data.subarray(16));
    if (ev.pool !== pool) continue;
    const idx = eventIndex++;
    const isBuy = ev.tradeDirection === 1;
    const accIndex = pending ? (isBuy ? pending.output : pending.input) : -1;
    const meta = accIndex >= 0 ? tx.tokenOwners.get(accIndex) : undefined;
    const attributed = !!meta && meta.mint === placeholderMint;
    const wallet = attributed ? meta!.owner : pending ? tx.accountKeys[pending.payer]! : tx.feePayer;
    const fees = ev.claimingFee + ev.compoundingFee;
    out.push({
      signature: tx.signature, eventIndex: idx, slot: tx.slot, blockTime: tx.blockTime, wallet,
      tokenAccount: accIndex >= 0 ? tx.accountKeys[accIndex]! : "",
      direction: isBuy ? "buy" : "sell",
      // Buy: fees are taken from the SOL going in, so the included-fee input is what the buyer paid.
      // Sell: fees are taken from the SOL coming out, so the output is what the seller received.
      solLamports: isBuy ? ev.includedFeeInputAmount : ev.outputAmount,
      tokenAmount: isBuy ? ev.outputAmount : ev.includedFeeInputAmount,
      lpFeeLamports: fees, protocolFeeLamports: ev.protocolFee, referralFeeLamports: ev.referralFee,
      attributed,
    });
    pending = null;
  }
  return out;
}

const EVT_LIQUIDITY_CHANGE = Buffer.from(
  (CpAmmIdl.events as { name: string; discriminator: number[] }[]).find((e) => e.name === "EvtLiquidityChange")!.discriminator,
);

/**
 * Liquidity added to or removed from `pool` through any position other than
 * `ourPosition`, read from the pool program's own events. The treasury is
 * meant to be a throw's only liquidity provider: anyone else in the pool takes
 * a share of every later buy.
 */
export function parseOutsideLiquidity(tx: FlatTx, pool: string, ourPosition: string): { position: string; owner: string }[] {
  if (tx.failed) return [];
  const program = CP_AMM_PROGRAM_ID.toBase58();
  const out: { position: string; owner: string }[] = [];
  for (const ix of tx.instructions) {
    if (ix.programId !== program || ix.data.length < 16 + 96) continue;
    if (!ix.data.subarray(0, 8).equals(EVENT_IX_TAG) || !ix.data.subarray(8, 16).equals(EVT_LIQUIDITY_CHANGE)) continue;
    const body = ix.data.subarray(16);
    if (new PublicKey(body.subarray(0, 32)).toBase58() !== pool) continue;
    const position = new PublicKey(body.subarray(32, 64)).toBase58();
    if (position === ourPosition) continue;
    out.push({ position, owner: new PublicKey(body.subarray(64, 96)).toBase58() });
  }
  return out;
}
