import { getBuySolAmountFromTokenAmount, OnlinePumpSdk, PUMP_SDK, type Global } from "@pump-fun/pump-sdk";
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import { curveCostLamports, feeLamports, type PumpCurveParams } from "../core/curve";

const toBig = (v: BN) => BigInt(v.toString());

export interface PumpQuote {
  global: Global;
  curve: PumpCurveParams;
  /** SOL for the whole curve before fees, by our own arithmetic */
  curveCostLamports: bigint;
  /** SOL for the whole curve including protocol and creator fees, by pump's own SDK */
  totalCostLamports: bigint;
  feeLamports: bigint;
  /** effective fee in bps, rounded up */
  feeBps: bigint;
  migrationFeeLamports: bigint;
}

/**
 * Reads pump.fun's live Global and fee schedule and prices a purchase of the
 * entire bonding curve. Nothing about the curve is assumed: if pump.fun
 * changes its parameters, the target moves with them.
 */
export async function fetchPumpQuote(conn: Connection): Promise<PumpQuote> {
  const sdk = new OnlinePumpSdk(conn);
  const [global, feeConfig] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig()]);
  if (!global.createV2Enabled) throw new Error("pump.fun create_v2 is currently disabled");
  const curve: PumpCurveParams = {
    virtualTokenReserves: toBig(global.initialVirtualTokenReserves),
    virtualSolReserves: toBig(global.initialVirtualSolReserves),
    realTokenReserves: toBig(global.initialRealTokenReserves),
    totalSupply: toBig(global.tokenTotalSupply),
  };
  const cost = curveCostLamports(curve);
  const total = toBig(getBuySolAmountFromTokenAmount({
    global, feeConfig, mintSupply: global.tokenTotalSupply, bondingCurve: null,
    amount: global.initialRealTokenReserves, quoteMint: NATIVE_MINT,
  }));
  if (total < cost) throw new Error(`pump SDK quote ${total} is below the bare curve cost ${cost}; refusing to continue`);
  const fee = total - cost;
  return {
    global, curve, curveCostLamports: cost, totalCostLamports: total, feeLamports: fee,
    feeBps: (fee * 10_000n + cost - 1n) / cost, migrationFeeLamports: toBig(global.poolMigrationFee),
  };
}

/** What a throw must collect: pump.fun's price for the whole curve, plus launch costs and a margin on the curve cost. */
export function presaleTargetLamports(quote: PumpQuote, fixedCostsLamports: bigint, marginBps: bigint): bigint {
  return quote.totalCostLamports + fixedCostsLamports + feeLamports(quote.curveCostLamports, marginBps);
}

/**
 * create_v2 followed by one buy of the entire curve, both in one transaction
 * so nobody can trade between them. The treasury is creator and buyer (creator
 * fees accrue to it; the creation-block surcharge on other buyers does not
 * apply). `amount` is exactly the curve's supply: if anyone has
 * somehow bought first, the buy fails instead of overpaying.
 */
/**
 * pump.fun's SDK adds 1% to the SOL amount it is given and puts the result on
 * chain as the most the buy may cost. This is the largest amount to give it so
 * that the on-chain limit does not exceed `maxCost`.
 */
export function sdkSolAmount(maxCost: bigint): bigint {
  const limit = (s: bigint) => s + (s * 10n) / 1000n;
  let s = (maxCost * 1000n) / 1010n;
  while (limit(s + 1n) <= maxCost) s += 1n;
  return s;
}

export async function launchInstructions(a: {
  quote: PumpQuote; mint: PublicKey; owner: PublicKey; name: string; symbol: string; uri: string; maxCostLamports: bigint;
}): Promise<TransactionInstruction[]> {
  const solAmount = sdkSolAmount(a.maxCostLamports);
  if (solAmount + (solAmount * 10n) / 1000n < a.quote.totalCostLamports) throw new Error("max cost is below the quoted cost of the curve");
  return PUMP_SDK.createV2AndBuyInstructions({
    global: a.quote.global, mint: a.mint, name: a.name, symbol: a.symbol, uri: a.uri,
    creator: a.owner, user: a.owner, amount: a.quote.global.initialRealTokenReserves,
    solAmount: new BN(solAmount.toString()), mayhemMode: false,
  });
}

/** Permissionless: moves the completed curve's liquidity to PumpSwap. */
export async function migrateInstruction(a: { global: Global; mint: PublicKey; payer: PublicKey }): Promise<TransactionInstruction> {
  return PUMP_SDK.migrateInstruction({ withdrawAuthority: a.global.withdrawAuthority, mint: a.mint, user: a.payer, tokenProgram: TOKEN_2022_PROGRAM_ID });
}
