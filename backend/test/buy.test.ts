import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { minimumOut, redirectSwapOutput } from "../src/chain/meteora";
import { sdkSolAmount } from "../src/chain/pump";
import { payableLedger, recordSwap, saveHoldings } from "../src/ledger/ledger";
import { freshDb, newLaunch, SOL } from "./helpers";

const key = () => Keypair.generate().publicKey;
const CP_AMM = new PublicKey("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
const ix = (programId: PublicKey, keys: PublicKey[]) =>
  new TransactionInstruction({ programId, keys: keys.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })), data: Buffer.alloc(0) });

describe("buying: the least a buyer accepts", () => {
  it("is the quote less the slippage in basis points, rounded down", () => {
    expect(minimumOut(1_000_000n, 50)).toBe(995_000n);
    expect(minimumOut(4_502_355_600n, 50)).toBe(4_479_843_822n);
    expect(minimumOut(199n, 50)).toBe(198n);
    expect(minimumOut(1_000_000n, 0)).toBe(1_000_000n);
  });
});

describe("buying: tokens go to a new account on every buy", () => {
  const buyer = key();
  const ata = key();
  const fresh = key();

  it("drops the creation of the buyer's usual account and sends the swap's output to the new one", () => {
    const createAta = ix(ASSOCIATED_TOKEN_PROGRAM_ID, [buyer, ata, buyer, key(), SystemProgram.programId, TOKEN_PROGRAM_ID]);
    const wrap = SystemProgram.transfer({ fromPubkey: buyer, toPubkey: key(), lamports: 1 });
    const swap = ix(CP_AMM, [key(), key(), key(), ata, key(), buyer]);
    const out = redirectSwapOutput([createAta, wrap, swap], ata, fresh);
    expect(out.length).toBe(2);
    expect(out[0]).toBe(wrap);
    expect(out[1]!.keys.map((k) => k.pubkey.toBase58())).toContain(fresh.toBase58());
    expect(out.flatMap((i) => i.keys.map((k) => k.pubkey.toBase58()))).not.toContain(ata.toBase58());
  });

  it("refuses a transaction it does not recognise rather than guessing", () => {
    const swap = ix(CP_AMM, [key(), ata]);
    expect(() => redirectSwapOutput([ix(key(), [ata]), swap], ata, fresh)).toThrow();
    expect(() => redirectSwapOutput([ix(CP_AMM, [key()])], ata, fresh)).toThrow();
    expect(() => redirectSwapOutput([swap, ix(CP_AMM, [ata])], ata, fresh)).toThrow();
  });
});

describe("launch: the spend limit that goes on chain", () => {
  it("is never above the budget once pump.fun's SDK has added its 1%, and is the largest such amount", () => {
    const onChain = (s: bigint) => s + (s * 10n) / 1000n;
    for (const max of [1n, 99n, 100n, 101n, 1_009n, 1_010n, 86_330_000_000n, 87_193_300_001n, 123_456_789_012n]) {
      const s = sdkSolAmount(max);
      expect(onChain(s)).toBeLessThanOrEqual(max);
      expect(onChain(s + 1n)).toBeGreaterThan(max);
    }
  });
});

describe("ledger: what a wallet is paid for", () => {
  it("is the swap ledger until the pool is withdrawn, then capped by what each wallet still holds", async () => {
    const db = await freshDb();
    const pool = await newLaunch(db, "test");
    for (const w of ["kept", "half", "gone"]) await recordSwap(db, "test", pool.buy(w, 2n * SOL)!);
    const before = await payableLedger(db, "test");
    expect(before.every((r) => r.movedTokens === 0n)).toBe(true);
    const tokens = new Map(before.map((r) => [r.wallet, r.netTokens]));
    const paid = new Map(before.map((r) => [r.wallet, r.netLamports]));

    // "extra" holds tokens it never bought from the pool: holding alone earns nothing.
    const held = new Map([["kept", tokens.get("kept")! * 3n], ["half", tokens.get("half")! / 2n], ["extra", 5n]]);
    expect(await saveHoldings(db, "test", held)).toBe(true);
    const after = new Map((await payableLedger(db, "test")).map((r) => [r.wallet, r]));
    expect(after.get("kept")!.netTokens).toBe(tokens.get("kept"));
    expect(after.get("kept")!.netLamports).toBe(paid.get("kept"));
    expect(after.get("half")!.netTokens).toBe(tokens.get("half")! / 2n);
    expect(after.get("half")!.netLamports).toBe((paid.get("half")! * (tokens.get("half")! / 2n)) / tokens.get("half")!);
    expect(after.get("gone")!.netTokens).toBe(0n);
    expect(after.get("gone")!.netLamports).toBe(0n);
    expect(after.get("gone")!.movedTokens).toBe(tokens.get("gone"));
    expect(after.has("extra")).toBe(false);

    // The first snapshot stands.
    expect(await saveHoldings(db, "test", new Map([["gone", tokens.get("gone")!]]))).toBe(false);
    expect(new Map((await payableLedger(db, "test")).map((r) => [r.wallet, r.netTokens])).get("gone")).toBe(0n);
    await db.close();
  });
});
