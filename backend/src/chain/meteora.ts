import {
  ActivationType, BaseFeeMode, CollectFeeMode, CP_AMM_PROGRAM_ID, CpAmm, derivePositionAddress, derivePositionNftAccount,
  getAmountBFromLiquidityDelta, getBaseFeeParams, getCurrentPoint, getUnClaimLpFee, Rounding, SwapMode,
  type PoolState, type PositionState,
} from "@meteora-ag/cp-amm-sdk";
import { randomBytes } from "node:crypto";
import {
  AccountLayout, ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction,
  createInitializeAccount3Instruction, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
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
 * minted to the treasury wallet.
 */
export async function createPresalePool(conn: Connection, a: {
  deployer: PublicKey; owner: PublicKey; placeholderMint: PublicKey; shape: PoolShape; feeBps: number; positionNft: Keypair;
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
    payer: a.deployer, creator: a.owner, positionNft: a.positionNft.publicKey,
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

/**
 * The liquidity in the pool and how much of it is the treasury's position.
 * A throw's pool is created with the treasury as its only liquidity provider
 * and swaps never change liquidity, so the two are equal for as long as
 * nobody else has added any.
 */
export async function liquidityOwnership(conn: Connection, pool: PublicKey, position: PublicKey): Promise<{ pool: bigint; ours: bigint }> {
  const amm = new CpAmm(conn);
  const [p, s] = await Promise.all([amm.fetchPoolState(pool), amm.fetchPositionState(position)]);
  return { pool: toBig(p.liquidity), ours: toBig(s.unlockedLiquidity.add(s.vestedLiquidity).add(s.permanentLockedLiquidity)) };
}

/** What the treasury's position would return right now: its SOL liquidity plus unclaimed SOL fees. */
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
 * Instructions for the treasury wallet to claim its fees, remove all liquidity
 * and unwrap the SOL, in that order. The treasury is owner and payer of everything.
 */
export async function withdrawInstructions(conn: Connection, a: {
  owner: PublicKey; pool: PublicKey; positionNft: PublicKey; minLamports: bigint;
}): Promise<TransactionInstruction[]> {
  const amm = new CpAmm(conn);
  const poolState = await amm.fetchPoolState(a.pool);
  const position = derivePositionAddress(a.positionNft);
  const positionNftAccount = derivePositionNftAccount(a.positionNft);
  const common = {
    owner: a.owner, pool: a.pool, position, positionNftAccount,
    tokenAMint: poolState.tokenAMint, tokenBMint: poolState.tokenBMint,
    tokenAVault: poolState.tokenAVault, tokenBVault: poolState.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID,
  };
  const claim = await amm.claimPositionFee2({ ...common, receiver: a.owner, feePayer: a.owner });
  const remove = await amm.removeAllLiquidity({
    ...common, tokenAAmountThreshold: new BN(0), tokenBAmountThreshold: bn(a.minLamports), vestings: [],
    currentPoint: await getCurrentPoint(conn, poolState.activationType),
  });
  const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, a.owner, true);
  const tokenAta = getAssociatedTokenAddressSync(poolState.tokenAMint, a.owner, true);
  // The SDK adds its own ATA setup and unwrap around each call; here they share one
  // transaction, so keep only the program instructions and wrap them once.
  return [
    createAssociatedTokenAccountIdempotentInstruction(a.owner, wsolAta, a.owner, NATIVE_MINT),
    createAssociatedTokenAccountIdempotentInstruction(a.owner, tokenAta, a.owner, poolState.tokenAMint),
    ...onlyProgram(claim.instructions, CP_AMM_PROGRAM_ID),
    ...onlyProgram(remove.instructions, CP_AMM_PROGRAM_ID),
    createCloseAccountInstruction(wsolAta, a.owner, a.owner),
  ];
}

/** The least a buy may receive: the quote less the allowed slippage, rounded down. */
export function minimumOut(expected: bigint, slippageBps: number): bigint {
  return (expected * BigInt(10_000 - slippageBps)) / 10_000n;
}

/**
 * Sends a swap's output to `account` instead of the buyer's associated token
 * account. The watcher locks a buyer's placeholder account seconds after their
 * first buy, and a locked account cannot receive tokens, so every buy gets a
 * token account of its own. Refuses anything it does not recognise, so a change
 * in the SDK's instruction layout cannot silently send tokens somewhere else.
 */
export function redirectSwapOutput(ixs: TransactionInstruction[], ata: PublicKey, account: PublicKey): TransactionInstruction[] {
  let replaced = 0;
  const out: TransactionInstruction[] = [];
  for (const ix of ixs) {
    const mentions = ix.keys.some((k) => k.pubkey.equals(ata));
    if (!mentions) {
      out.push(ix);
    } else if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      // The SDK's "create the associated account if missing": not needed, and it would cost rent for an unused account.
    } else if (ix.programId.equals(CP_AMM_PROGRAM_ID)) {
      replaced += ix.keys.filter((k) => k.pubkey.equals(ata)).length;
      out.push(new TransactionInstruction({
        programId: ix.programId, data: ix.data,
        keys: ix.keys.map((k) => (k.pubkey.equals(ata) ? { ...k, pubkey: account } : k)),
      }));
    } else {
      throw new Error("the swap uses the buyer's token account in a way this server does not recognise");
    }
  }
  if (replaced !== 1) throw new Error("could not point the swap at a new token account");
  return out;
}

/**
 * A buy for the status page's buy panel: partial-fill so the buy that crosses
 * the top of the range succeeds and is charged only for what it got, with a
 * minimum-out. The slippage limit is the buyer's real protection against being
 * sandwiched in the moment before their account is frozen. The tokens land in
 * a new token account owned by the buyer (derived from their wallet and a
 * random seed, so only the buyer signs), never in an account that may already
 * be locked.
 */
export async function buildBuyInstructions(conn: Connection, a: {
  pool: PublicKey; buyer: PublicKey; lamports: bigint; slippageBps: number;
}): Promise<{ instructions: TransactionInstruction[]; expectedTokens: bigint; minTokens: bigint; consumedLamports: bigint; tokenAccount: PublicKey }> {
  const amm = new CpAmm(conn);
  const poolState = await amm.fetchPoolState(a.pool);
  const quote = amm.getQuote2({
    // The SDK reads this as basis points. Its own minimum is not used: see minimumOut.
    inputTokenMint: NATIVE_MINT, slippage: a.slippageBps,
    currentPoint: await getCurrentPoint(conn, poolState.activationType), poolState,
    tokenADecimal: PLACEHOLDER_DECIMALS, tokenBDecimal: 9, hasReferral: false,
    swapMode: SwapMode.PartialFill, amountIn: bn(a.lamports),
  });
  const expected = toBig(quote.outputAmount);
  if (expected <= 0n) throw new Error("this throw has nothing left to buy");
  const min = minimumOut(expected, a.slippageBps);
  const tx = await amm.swap2({
    payer: a.buyer, pool: a.pool, inputTokenMint: NATIVE_MINT, outputTokenMint: poolState.tokenAMint,
    tokenAMint: poolState.tokenAMint, tokenBMint: poolState.tokenBMint,
    tokenAVault: poolState.tokenAVault, tokenBVault: poolState.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, referralTokenAccount: null, poolState,
    swapMode: SwapMode.PartialFill, amountIn: bn(a.lamports), minimumAmountOut: bn(min),
  });
  const seed = randomBytes(16).toString("hex");
  const tokenAccount = await PublicKey.createWithSeed(a.buyer, seed, TOKEN_PROGRAM_ID);
  const rent = await conn.getMinimumBalanceForRentExemption(AccountLayout.span);
  const ata = getAssociatedTokenAddressSync(poolState.tokenAMint, a.buyer, true);
  const instructions = [
    SystemProgram.createAccountWithSeed({
      fromPubkey: a.buyer, newAccountPubkey: tokenAccount, basePubkey: a.buyer, seed, lamports: rent,
      space: AccountLayout.span, programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeAccount3Instruction(tokenAccount, poolState.tokenAMint, a.buyer),
    ...redirectSwapOutput(tx.instructions, ata, tokenAccount),
  ];
  return { instructions, expectedTokens: expected, minTokens: min, consumedLamports: toBig(quote.includedFeeInputAmount), tokenAccount };
}

export { CP_AMM_PROGRAM_ID, derivePositionAddress, derivePositionNftAccount, TOKEN_2022_PROGRAM_ID };
