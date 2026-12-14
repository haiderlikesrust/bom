import {
  ActivationType, BaseFeeMode, CollectFeeMode, CP_AMM_PROGRAM_ID, CpAmm, derivePositionAddress, derivePositionNftAccount,
  getAmountBFromLiquidityDelta, getBaseFeeParams, getCurrentPoint, getUnClaimLpFee, Rounding, SwapMode,
  type PoolState, type PositionState,
} from "@meteora-ag/cp-amm-sdk";
import {
  createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync,
  NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Connection, Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import type { PoolShape } from "../core/curve";

export const PLACEHOLDER_DECIMALS = 6;
const bn = (v: bigint) => new BN(v.toString());
export const toBig = (v: BN) => BigInt(v.toString());

const onlyProgram = (ixs: TransactionInstruction[], program: PublicKey) => ixs.filter((ix) => ix.programId.equals(program));

/**
 * Presale pool: placeholder (token A) against wSOL (token B), single-sided at
 * the bottom of a range that reproduces pump.fun's curve. The deployer pays
 * in the tokens; the position NFT, and so the only right to withdraw, is
 * minted to the multisig vault.
 */
export async function createPresalePool(conn: Connection, a: {
  deployer: PublicKey; vault: PublicKey; placeholderMint: PublicKey; shape: PoolShape; feeBps: number; positionNft: Keypair;
}): Promise<{ instructions: TransactionInstruction[]; pool: PublicKey; position: PublicKey; liquidity: bigint }> {
  const amm = new CpAmm(conn);
  const sqrtMin = bn(a.shape.sqrtMinPrice);
  const sqrtMax = bn(a.shape.sqrtMaxPrice);
  const liquidityDelta = amm.preparePoolCreationSingleSide({
    tokenAAmount: bn(a.shape.placeholderAmount), minSqrtPrice: sqrtMin, maxSqrtPrice: sqrtMax, initSqrtPrice: sqrtMin,
    collectFeeMode: CollectFeeMode.OnlyB,
  });
  // Flat fee: a time scheduler with identical start and end, no dynamic component.
  const baseFee = getBaseFeeParams({
    baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear,
    feeTimeSchedulerParam: { startingFeeBps: a.feeBps, endingFeeBps: a.feeBps, numberOfPeriod: 0, totalDuration: 0 },
  });
  const { tx, pool, position } = await amm.createCustomPool({
    payer: a.deployer, creator: a.vault, positionNft: a.positionNft.publicKey,
    tokenAMint: a.placeholderMint, tokenBMint: NATIVE_MINT,
    tokenAAmount: bn(a.shape.placeholderAmount), tokenBAmount: new BN(0),
    sqrtMinPrice: sqrtMin, sqrtMaxPrice: sqrtMax, initSqrtPrice: sqrtMin, liquidityDelta,
    poolFees: { baseFee, compoundingFeeBps: 0, padding: 0, dynamicFee: null },
    hasAlphaVault: false, activationType: ActivationType.Timestamp, activationPoint: null,
    collectFeeMode: CollectFeeMode.OnlyB, tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID,
    isLockLiquidity: false,
  });
  return { instructions: tx.instructions, pool, position, liquidity: toBig(liquidityDelta) };
}

export interface PoolView {
  pool: PublicKey;
  state: PoolState;
  /** lamports of principal currently in the range (fees excluded) */
  principalLamports: bigint;
  soldOut: boolean;
}

export async function fetchPool(conn: Connection, pool: PublicKey): Promise<PoolView> {
  const amm = new CpAmm(conn);
  const state = await amm.fetchPoolState(pool);
  const principal = getAmountBFromLiquidityDelta(state.sqrtMinPrice, state.sqrtPrice, state.liquidity, Rounding.Down, state.collectFeeMode);
  return { pool, state, principalLamports: toBig(principal), soldOut: state.sqrtPrice.gte(state.sqrtMaxPrice) };
}

/** What the multisig position would return right now: its SOL liquidity plus unclaimed SOL fees. */
export async function positionWithdrawable(conn: Connection, pool: PublicKey, position: PublicKey): Promise<{
  liquidityLamports: bigint; feeLamports: bigint; totalLamports: bigint; poolState: PoolState; positionState: PositionState;
}> {
  const amm = new CpAmm(conn);
  const [poolState, positionState] = await Promise.all([amm.fetchPoolState(pool), amm.fetchPositionState(position)]);
  const liq = positionState.unlockedLiquidity.add(positionState.vestedLiquidity).add(positionState.permanentLockedLiquidity);
  const amountB = getAmountBFromLiquidityDelta(poolState.sqrtMinPrice, poolState.sqrtPrice, liq, Rounding.Down, poolState.collectFeeMode);
  const fees = getUnClaimLpFee(poolState, positionState);
  const liquidityLamports = toBig(amountB);
  const feeLamports = toBig(fees.feeTokenB);
  return { liquidityLamports, feeLamports, totalLamports: liquidityLamports + feeLamports, poolState, positionState };
}

/**
 * Instructions for the multisig vault to claim its fees, remove all liquidity
 * and unwrap the SOL, in that order. Built to run inside a Squads vault
 * transaction: the vault is owner and payer of everything.
 */
export async function withdrawInstructions(conn: Connection, a: {
  vault: PublicKey; pool: PublicKey; positionNft: PublicKey; minLamports: bigint;
}): Promise<TransactionInstruction[]> {
  const amm = new CpAmm(conn);
  const poolState = await amm.fetchPoolState(a.pool);
  const position = derivePositionAddress(a.positionNft);
  const positionNftAccount = derivePositionNftAccount(a.positionNft);
  const common = {
    owner: a.vault, pool: a.pool, position, positionNftAccount,
    tokenAMint: poolState.tokenAMint, tokenBMint: poolState.tokenBMint,
    tokenAVault: poolState.tokenAVault, tokenBVault: poolState.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID,
  };
  const claim = await amm.claimPositionFee2({ ...common, receiver: a.vault, feePayer: a.vault });
  const remove = await amm.removeAllLiquidity({
    ...common, tokenAAmountThreshold: new BN(0), tokenBAmountThreshold: bn(a.minLamports), vestings: [],
    currentPoint: await getCurrentPoint(conn, poolState.activationType),
  });
  const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, a.vault, true);
  const tokenAta = getAssociatedTokenAddressSync(poolState.tokenAMint, a.vault, true);
  // The SDK adds its own ATA setup and unwrap around each call; here they share one
  // transaction, so keep only the program instructions and wrap them once.
  return [
    createAssociatedTokenAccountIdempotentInstruction(a.vault, wsolAta, a.vault, NATIVE_MINT),
    createAssociatedTokenAccountIdempotentInstruction(a.vault, tokenAta, a.vault, poolState.tokenAMint),
    ...onlyProgram(claim.instructions, CP_AMM_PROGRAM_ID),
    ...onlyProgram(remove.instructions, CP_AMM_PROGRAM_ID),
    createCloseAccountInstruction(wsolAta, a.vault, a.vault),
  ];
}

/**
 * A buy for the status page's buy panel: partial-fill so the buy that crosses
 * the top of the range succeeds and is charged only for what it got, with a
 * tight minimum-out. A tight slippage limit is the buyer's real protection
 * against being sandwiched in the moment before their account is frozen.
 */
export async function buildBuyInstructions(conn: Connection, a: {
  pool: PublicKey; buyer: PublicKey; lamports: bigint; slippageBps: number;
}): Promise<{ instructions: TransactionInstruction[]; expectedTokens: bigint; minTokens: bigint; consumedLamports: bigint }> {
  const amm = new CpAmm(conn);
  const poolState = await amm.fetchPoolState(a.pool);
  const quote = amm.getQuote2({
    inputTokenMint: NATIVE_MINT, slippage: a.slippageBps / 100,
    currentPoint: await getCurrentPoint(conn, poolState.activationType), poolState,
    tokenADecimal: PLACEHOLDER_DECIMALS, tokenBDecimal: 9, hasReferral: false,
    swapMode: SwapMode.PartialFill, amountIn: bn(a.lamports),
  });
  const expected = toBig(quote.outputAmount);
  const min = quote.minimumAmountOut ? toBig(quote.minimumAmountOut) : (expected * BigInt(10_000 - a.slippageBps)) / 10_000n;
  const tx = await amm.swap2({
    payer: a.buyer, pool: a.pool, inputTokenMint: NATIVE_MINT, outputTokenMint: poolState.tokenAMint,
    tokenAMint: poolState.tokenAMint, tokenBMint: poolState.tokenBMint,
    tokenAVault: poolState.tokenAVault, tokenBVault: poolState.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, referralTokenAccount: null, poolState,
    swapMode: SwapMode.PartialFill, amountIn: bn(a.lamports), minimumAmountOut: bn(min),
  });
  return { instructions: tx.instructions, expectedTokens: expected, minTokens: min, consumedLamports: toBig(quote.includedFeeInputAmount) };
}

export { CP_AMM_PROGRAM_ID, derivePositionAddress, derivePositionNftAccount, TOKEN_2022_PROGRAM_ID };
