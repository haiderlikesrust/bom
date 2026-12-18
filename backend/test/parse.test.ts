import { CP_AMM_PROGRAM_ID, cpAmmCoder, CpAmmIdl } from "@meteora-ag/cp-amm-sdk";
import { Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { describe, expect, it } from "vitest";
import { decodeSwapEvent, EVENT_IX_TAG, parseOutsideLiquidity, parseSwaps, type FlatTx } from "../src/watcher/parse";

const key = () => Keypair.generate().publicKey.toBase58();
const PROGRAM = CP_AMM_PROGRAM_ID.toBase58();
const POOL = key();
const MINT = key();
const OTHER = key();

const idl = CpAmmIdl as unknown as {
  instructions: { name: string; discriminator: number[] }[];
  events: { name: string; discriminator: number[] }[];
};
const SWAP2 = Buffer.from(idl.instructions.find((i) => i.name === "swap2")!.discriminator);
const EVT = Buffer.from(idl.events.find((e) => e.name === "EvtSwap2")!.discriminator);

/** Encodes an event with Meteora's own coder, so the test checks our decoder against theirs. */
function eventData(o: { pool: string; buy: boolean; included: bigint; excluded: bigint; out: bigint; lp: bigint; protocol: bigint; left?: bigint }): Buffer {
  const n = (v: bigint | number) => new BN(v.toString());
  const body = cpAmmCoder.types.encode("EvtSwap2", {
    pool: new PublicKey(o.pool), trade_direction: o.buy ? 1 : 0, collect_fee_mode: 1, has_referral: false,
    params: { amount_0: n(o.included), amount_1: n(0), swap_mode: 1 },
    swap_result: {
      included_fee_input_amount: n(o.included), excluded_fee_input_amount: n(o.excluded), amount_left: n(o.left ?? 0n),
      output_amount: n(o.out), next_sqrt_price: n(123456789), claiming_fee: n(o.lp), protocol_fee: n(o.protocol),
      compounding_fee: n(0), referral_fee: n(0),
    },
    included_transfer_fee_amount_in: n(0), included_transfer_fee_amount_out: n(0), excluded_transfer_fee_amount_out: n(0),
    current_timestamp: n(1_700_000_000), reserve_a_amount: n(1), reserve_b_amount: n(2),
  });
  return Buffer.concat([EVENT_IX_TAG, EVT, body]);
}

/**
 * accountKeys layout: 0 fee payer, 1 program, 2 pool, 3 input token account,
 * 4 output token account, 5 swap payer, 6 some other program (a router).
 */
function tx(over: Partial<FlatTx> & { instructions: FlatTx["instructions"] }): FlatTx {
  return {
    signature: "sig1", slot: 77, blockTime: 1_700_000_000, failed: false, feePayer: "payer",
    accountKeys: ["payer", PROGRAM, POOL, "wsolAta", "tokenAta", "swapPayer", "router"],
    tokenOwners: new Map([[4, { mint: MINT, owner: "alice" }], [3, { mint: "So11111111111111111111111111111111111111112", owner: "alice" }]]),
    ...over,
  };
}

const swapIx = (input = 3, output = 4) => ({
  programId: PROGRAM, accounts: [9, 2, input, output, 9, 9, 9, 9, 5, 9, 9, 9, 9, 9], data: Buffer.concat([SWAP2, Buffer.alloc(17)]),
});
const eventIx = (data: Buffer) => ({ programId: PROGRAM, accounts: [9], data });

describe("swap event decoding", () => {
  it("matches Meteora's own encoder field for field", () => {
    const data = eventData({ pool: POOL, buy: true, included: 1_000_000_000n, excluded: 995_000_000n, out: 31_415_926_535n, lp: 4_000_000n, protocol: 1_000_000n, left: 42n });
    const ev = decodeSwapEvent(data.subarray(16));
    expect(ev).toMatchObject({
      pool: POOL, tradeDirection: 1, collectFeeMode: 1, hasReferral: false,
      includedFeeInputAmount: 1_000_000_000n, excludedFeeInputAmount: 995_000_000n, amountLeft: 42n,
      outputAmount: 31_415_926_535n, claimingFee: 4_000_000n, protocolFee: 1_000_000n, compoundingFee: 0n, referralFee: 0n,
    });
  });
});

describe("parseSwaps", () => {
  it("records a direct buy against the token account's owner", () => {
    const swaps = parseSwaps(tx({
      instructions: [swapIx(), eventIx(eventData({ pool: POOL, buy: true, included: 2_000n, excluded: 1_990n, out: 500n, lp: 8n, protocol: 2n }))],
    }), POOL, MINT);
    expect(swaps).toHaveLength(1);
    expect(swaps[0]).toMatchObject({
      signature: "sig1", eventIndex: 0, slot: 77, wallet: "alice", tokenAccount: "tokenAta", direction: "buy",
      solLamports: 2_000n, tokenAmount: 500n, lpFeeLamports: 8n, protocolFeeLamports: 2n, attributed: true,
    });
  });

  it("finds a buy routed through another program", () => {
    const router = { programId: "router", accounts: [0], data: Buffer.from([1, 2, 3]) };
    const swaps = parseSwaps(tx({
      instructions: [router, swapIx(), { programId: "tokenProgram", accounts: [3], data: Buffer.alloc(9) },
        eventIx(eventData({ pool: POOL, buy: true, included: 9_000n, excluded: 8_955n, out: 1_234n, lp: 36n, protocol: 9n }))],
    }), POOL, MINT);
    expect(swaps).toHaveLength(1);
    expect(swaps[0]!.wallet).toBe("alice");
    expect(swaps[0]!.solLamports).toBe(9_000n);
  });

  it("records a sell with the SOL the seller received, from the input token account", () => {
    const swaps = parseSwaps(tx({
      tokenOwners: new Map([[3, { mint: MINT, owner: "mallory" }]]),
      instructions: [swapIx(3, 4), eventIx(eventData({ pool: POOL, buy: false, included: 700n, excluded: 700n, out: 3_300n, lp: 13n, protocol: 3n }))],
    }), POOL, MINT);
    expect(swaps[0]).toMatchObject({ direction: "sell", wallet: "mallory", tokenAccount: "wsolAta", solLamports: 3_300n, tokenAmount: 700n });
  });

  it("numbers several swaps in one transaction and keeps them apart", () => {
    const swaps = parseSwaps(tx({
      instructions: [
        swapIx(), eventIx(eventData({ pool: POOL, buy: true, included: 100n, excluded: 99n, out: 10n, lp: 1n, protocol: 0n })),
        swapIx(), eventIx(eventData({ pool: POOL, buy: true, included: 200n, excluded: 198n, out: 19n, lp: 2n, protocol: 0n })),
      ],
    }), POOL, MINT);
    expect(swaps.map((s) => [s.eventIndex, s.solLamports])).toEqual([[0, 100n], [1, 200n]]);
  });

  it("ignores other pools and failed transactions", () => {
    const instructions = [swapIx(), eventIx(eventData({ pool: OTHER, buy: true, included: 100n, excluded: 99n, out: 10n, lp: 1n, protocol: 0n }))];
    expect(parseSwaps(tx({ instructions }), POOL, MINT)).toHaveLength(0);
    const good = [swapIx(), eventIx(eventData({ pool: POOL, buy: true, included: 100n, excluded: 99n, out: 10n, lp: 1n, protocol: 0n }))];
    expect(parseSwaps(tx({ instructions: good, failed: true }), POOL, MINT)).toHaveLength(0);
  });

  it("falls back to the swap payer and marks the swap unattributed when the owner is unknown", () => {
    const swaps = parseSwaps(tx({
      tokenOwners: new Map(),
      instructions: [swapIx(), eventIx(eventData({ pool: POOL, buy: true, included: 100n, excluded: 99n, out: 10n, lp: 1n, protocol: 0n }))],
    }), POOL, MINT);
    expect(swaps[0]).toMatchObject({ wallet: "swapPayer", attributed: false });
  });
});

describe("liquidity added by someone other than the treasury", () => {
  const program = CP_AMM_PROGRAM_ID.toBase58();
  const k = () => Keypair.generate().publicKey;
  const LIQ = Buffer.from((CpAmmIdl.events as { name: string; discriminator: number[] }[]).find((e) => e.name === "EvtLiquidityChange")!.discriminator);
  const change = (pool: PublicKey, position: PublicKey, owner: PublicKey) =>
    ({ programId: program, accounts: [], data: Buffer.concat([EVENT_IX_TAG, LIQ, pool.toBuffer(), position.toBuffer(), owner.toBuffer(), Buffer.alloc(81)]) });
  const flat = (instructions: FlatTx["instructions"], failed = false): FlatTx =>
    ({ signature: "sig", slot: 1, blockTime: 1, failed, feePayer: k().toBase58(), accountKeys: [], instructions, tokenOwners: new Map() });

  it("reports another position in this pool with its owner, and ignores the treasury's own", () => {
    const pool = k(), ours = k(), theirs = k(), owner = k();
    const tx = flat([change(pool, ours, k()), change(pool, theirs, owner), change(k(), k(), k())]);
    expect(parseOutsideLiquidity(tx, pool.toBase58(), ours.toBase58())).toEqual([{ position: theirs.toBase58(), owner: owner.toBase58() }]);
  });

  it("ignores a transaction that failed, and events from any other program", () => {
    const pool = k(), ours = k();
    expect(parseOutsideLiquidity(flat([change(pool, k(), k())], true), pool.toBase58(), ours.toBase58())).toEqual([]);
    const other = { ...change(pool, k(), k()), programId: k().toBase58() };
    expect(parseOutsideLiquidity(flat([other]), pool.toBase58(), ours.toBase58())).toEqual([]);
  });
});
