import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, type AddressLookupTableAccount, type Signer, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { attemptOutcome, type Attempt } from "../chain/attempt";
import { HotWalletPayoutExecutor, type TokenAsset } from "../chain/hotPayout";
import { positionWithdrawable, withdrawInstructions } from "../chain/meteora";
import { fetchPumpQuote, launchInstructions, migrateInstruction } from "../chain/pump";
import { buildTx, confirm, createLookupTable, simulate, submit } from "../chain/send";
import { listTokenAccounts } from "../chain/token";
import { explorerTx } from "../core/config";
import { lamportsToSol } from "../core/curve";
import { big } from "../db/db";
import { finishIfDone, LAUNCH_RENT_LAMPORTS, launchSpendLimit, LaunchUnaffordable, markProposed, recordLaunch, settleWithdrawal } from "../flows/flows";
import { getLaunch, logTx, refsOf, saveHoldings } from "../ledger/ledger";
import { runPayout, type PayoutProgress } from "../payout/engine";
import { getRun } from "../payout/manifest";
import type { TreasuryTxKey } from "../settler/ports";
import { treasury, type Ctx } from "./context";

export { LaunchUnaffordable, refsOf };

export interface TreasuryTx {
  instructions: TransactionInstruction[];
  /** Signers besides the treasury, such as a new mint's own key. */
  signers?: Signer[];
  cuLimit: number;
  /** Runs after the transaction is written down and before it is broadcast. */
  beforeSend?: () => Promise<void>;
}

export type { TreasuryTxKey };

/**
 * The signature of an earlier attempt that landed, or null when there was no
 * attempt or it provably failed or expired. Throws AttemptInFlight while an
 * earlier attempt could still land.
 */
export async function landedAttempt(c: Ctx, launchId: string, key: TreasuryTxKey, waitMs?: number): Promise<string | null> {
  const prev = refsOf(await getLaunch(c.db, launchId))[key] as Attempt | undefined;
  if (!prev) return null;
  return (await attemptOutcome(c.conn, prev, { waitMs })) === "landed" ? prev.signature : null;
}

/**
 * Sends one treasury transaction for a throw at most once per purpose. The
 * signed transaction's signature and expiry are stored on the throw before it
 * is broadcast. Running this again first settles what became of that attempt:
 * if it landed, its signature is returned and nothing is sent; only if it
 * failed or expired unseen is a new one built. A transaction too large to send
 * is retried through a lookup table. Returns null when only simulating.
 */
export async function sendOnce(
  c: Ctx, launchId: string, key: TreasuryTxKey, build: () => Promise<TreasuryTx>, simulateOnly: boolean, waitMs?: number,
  /** The throw must still be in one of these states when the transaction is written down, or nothing is sent. */
  whileStatus?: string[],
): Promise<string | null> {
  const prev = refsOf(await getLaunch(c.db, launchId))[key] as Attempt | undefined;
  if (prev && (await attemptOutcome(c.conn, prev, { waitMs })) === "landed") return prev.signature;

  const t = treasury(c.cfg);
  const b = await build();
  const opts = { cuLimit: b.cuLimit, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS };
  const signers = [t, ...(b.signers ?? [])];
  let built: Awaited<ReturnType<typeof buildTx>>;
  try {
    built = await buildTx(c.conn, t.publicKey, b.instructions, signers, opts);
  } catch (e) {
    if (!/over the 1232 byte limit|too large|encoding overruns/i.test((e as Error).message)) throw e;
    if (simulateOnly) throw new Error("this transaction needs an address lookup table, which must exist on chain first; it cannot be simulated end to end");
    const skip = new Set(signers.map((s) => s.publicKey.toBase58()));
    const keys = b.instructions.flatMap((ix) => [ix.programId, ...ix.keys.map((k) => k.pubkey)]).filter((k) => !skip.has(k.toBase58()));
    const alt: AddressLookupTableAccount = await createLookupTable(c.conn, t, keys);
    built = await buildTx(c.conn, t.publicKey, b.instructions, signers, { ...opts, alts: [alt] });
  }
  await simulate(c.conn, built.tx);
  if (simulateOnly) return null;

  const attempt: Attempt = { signature: bs58.encode(built.tx.signatures[0]!), lastValidBlockHeight: built.lastValidBlockHeight };
  // Written before the send, and only if no other process has written an attempt since we looked.
  const claimed = await c.db.query(
    `UPDATE launches SET refs = jsonb_set(refs, ARRAY[$2::text], $3::jsonb), updated_at=now()
     WHERE id=$1 AND (refs->($2::text)->>'signature') IS NOT DISTINCT FROM $4
       AND ($5::text[] IS NULL OR status = ANY($5::text[])) RETURNING id`,
    [launchId, key, JSON.stringify(attempt), prev?.signature ?? null, whileStatus ?? null]);
  if (!claimed.rows.length) throw new Error("another process is sending this transaction, or the throw has moved on; nothing was sent");
  await b.beforeSend?.();
  await c.conn.sendRawTransaction(built.tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  await confirm(c.conn, attempt.signature, built.blockhash, built.lastValidBlockHeight);
  return attempt.signature;
}

/** Net lamports the given accounts gained in a confirmed transaction, and the network fee its payer was charged. */
export async function lamportDelta(conn: Connection, signature: string, accounts: PublicKey[]): Promise<{ delta: bigint; fee: bigint; payer: PublicKey }> {
  const tx = await conn.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx?.meta) throw new Error(`transaction ${signature} not found`);
  if (tx.meta.err) throw new Error(`transaction ${signature} failed on chain`);
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
  let delta = 0n;
  for (let i = 0; i < keys.length; i++) {
    if (accounts.some((a) => a.equals(keys.get(i)!))) delta += BigInt(tx.meta.postBalances[i]!) - BigInt(tx.meta.preBalances[i]!);
  }
  return { delta, fee: BigInt(tx.meta.fee), payer: keys.get(0)! };
}

// ------------------------------------------------------------------ withdrawal

/**
 * Withdraws everything the treasury's position holds, at most once.
 * `precheck` runs with what the position would return, just before the
 * transaction is built; throwing from it sends nothing.
 */
export async function withdrawThrow(c: Ctx, launchId: string, o: {
  simulateOnly?: boolean; waitMs?: number; precheck?: (w: { totalLamports: bigint; liquidityLamports: bigint }) => Promise<void>;
} = {}): Promise<string | null> {
  const l = await getLaunch(c.db, launchId);
  const t = treasury(c.cfg);
  return sendOnce(c, launchId, "withdrawTx", async () => {
    const w = await positionWithdrawable(c.conn, new PublicKey(l.pool), new PublicKey(l.position));
    await o.precheck?.(w);
    return {
      cuLimit: 400_000,
      instructions: await withdrawInstructions(c.conn, {
        owner: t.publicKey, pool: new PublicKey(l.pool), positionNft: new PublicKey(l.position_nft),
        minLamports: (w.liquidityLamports * 999n) / 1000n,
      }),
    };
  }, !!o.simulateOnly, o.waitMs);
}

/** The SOL a confirmed withdrawal brought into the treasury, read from the transaction itself. */
export async function withdrawnBy(c: Ctx, l: Record<string, any>, signature: string): Promise<{ withdrawn: bigint; fee: bigint }> {
  const owner = new PublicKey(l.treasury);
  // The treasury's placeholder token account may be created (rent paid by the treasury) in the same transaction.
  const ata = getAssociatedTokenAddressSync(new PublicKey(l.placeholder_mint), owner, true);
  // The SOL arrives wrapped and is unwrapped by closing the treasury's wrapped-SOL account. If that account already
  // existed, its own rent comes back with it; counting the account too keeps that rent out of the withdrawal.
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true);
  const d = await lamportDelta(c.conn, signature, [owner, ata, wsol]);
  // The treasury also paid the network fee out of the same balance; that is a cost, not something the pool kept.
  return { withdrawn: d.delta + (d.payer.equals(owner) ? d.fee : 0n), fee: d.fee };
}

/**
 * Placeholder tokens each wallet holds right now, across all its token
 * accounts. Read once the pool is withdrawn, this is what payouts are capped
 * by: see payableLedger.
 */
export async function holdingsOf(c: Ctx, l: Record<string, any>): Promise<Map<string, bigint>> {
  const held = new Map<string, bigint>();
  for (const a of await listTokenAccounts(c.conn, new PublicKey(l.placeholder_mint))) {
    if (a.amount > 0n) held.set(a.owner, (held.get(a.owner) ?? 0n) + a.amount);
  }
  return held;
}

/** Records the withdrawal from its transaction, reconciles it against the ledger, and halts on mismatch. */
export async function afterWithdraw(c: Ctx, launchId: string, signature: string): Promise<void> {
  const l = await getLaunch(c.db, launchId);
  if (l.withdrawn_lamports !== null) return;
  const w = await withdrawnBy(c, l, signature);
  await saveHoldings(c.db, launchId, await holdingsOf(c, l));
  const rec = await settleWithdrawal(c.db, launchId, w.withdrawn, signature, { feeLamports: w.fee.toString() });
  if (!rec.ok) {
    throw new Error(`HALTED after withdrawal: ${rec.reason}. Funds are in the treasury; nothing will be paid out until this is resolved.`);
  }
  console.log(`withdrawn ${lamportsToSol(w.withdrawn, 9)} SOL, reconciled (diff ${rec.diffLamports} lamports) ${explorerTx(signature)}`);
}

// ------------------------------------------------------------------ pump.fun launch

/**
 * Creates the real coin and buys its whole curve from the treasury in one
 * transaction, at most once. Spends no more than the throw raised plus its
 * own reserve; throws LaunchUnaffordable when that is not enough.
 */
export async function launchCoin(c: Ctx, launchId: string, o: {
  name?: string; symbol?: string; uri?: string; simulateOnly?: boolean; waitMs?: number;
} = {}): Promise<string | null> {
  const l = await getLaunch(c.db, launchId);
  const t = treasury(c.cfg);
  const name = o.name ?? l.name;
  const symbol = o.symbol ?? l.symbol;
  const uri = o.uri ?? `${c.cfg.PUBLIC_BASE_URL}/api/launches/${launchId}/coin.json`;
  return sendOnce(c, launchId, "launchTx", async () => {
    const quote = await fetchPumpQuote(c.conn);
    const maxCost = launchSpendLimit(quote.totalCostLamports, big(l.withdrawn_lamports), big(l.reserve_lamports));
    if (maxCost === null) {
      throw new LaunchUnaffordable(
        `pump.fun's price for the curve is ${lamportsToSol(quote.totalCostLamports, 4)} SOL, more than the ` +
        `${lamportsToSol(big(l.withdrawn_lamports) + big(l.reserve_lamports), 4)} SOL this throw has`);
    }
    const have = BigInt(await c.conn.getBalance(t.publicKey, "confirmed"));
    if (have < quote.totalCostLamports + LAUNCH_RENT_LAMPORTS) throw new Error(`the treasury holds ${lamportsToSol(have)} SOL: not enough for the curve plus rent`);
    // A new address for every attempt: an attempt that did not land never created its coin.
    const mint = Keypair.generate();
    return {
      cuLimit: 600_000, signers: [mint],
      instructions: await launchInstructions({ quote, mint: mint.publicKey, owner: t.publicKey, name, symbol, uri, maxCostLamports: maxCost }),
      beforeSend: async () => {
        await c.db.query(`UPDATE launches SET real_mint=$2, real_name=$3, real_symbol=$4, updated_at=now() WHERE id=$1`,
          [launchId, mint.publicKey.toBase58(), name, symbol]);
      },
    };
  }, !!o.simulateOnly, o.waitMs, ["withdrawn"]);
}

/** What a confirmed launch transaction bought, read from chain: the coin, the units the treasury holds, and the cost. */
export async function launchResult(c: Ctx, launchId: string, signature: string): Promise<{ signature: string; mint: string; tokens: bigint; costLamports: bigint }> {
  const l = await getLaunch(c.db, launchId);
  const owner = new PublicKey(l.treasury);
  const mint = new PublicKey(l.real_mint);
  const ata = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID);
  const bal = await c.conn.getTokenAccountBalance(ata, "confirmed");
  const cost = -(await lamportDelta(c.conn, signature, [owner])).delta;
  return { signature, mint: mint.toBase58(), tokens: BigInt(bal.value.amount), costLamports: cost };
}

/** Records the pump.fun purchase from chain. */
export async function afterLaunch(c: Ctx, launchId: string, signature: string): Promise<void> {
  if ((await getLaunch(c.db, launchId)).launch_signature) return;
  const r = await launchResult(c, launchId, signature);
  await recordLaunch(c.db, launchId, r);
  console.log(`launched ${r.mint}: bought ${r.tokens} units for ${lamportsToSol(r.costLamports, 9)} SOL ${explorerTx(signature)}`);
}

/** Moves the completed curve's liquidity to PumpSwap. Anyone may do this; the treasury pays for it here. */
export async function migrateCoin(c: Ctx, launchId: string, simulateOnly = false): Promise<string | null> {
  const l = await getLaunch(c.db, launchId);
  const t = treasury(c.cfg);
  const quote = await fetchPumpQuote(c.conn);
  const ix = await migrateInstruction({ global: quote.global, mint: new PublicKey(l.real_mint), payer: t.publicKey });
  const r = await submit(c.conn, t, [ix], [], { cuLimit: 600_000, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS, simulateOnly });
  if (!simulateOnly) await logTx(c.db, launchId, "pump_migrate", "confirmed", r.signature, {});
  return r.signature;
}

// ------------------------------------------------------------------ payouts

export async function tokenAssetOf(c: Ctx, asset: string): Promise<TokenAsset | undefined> {
  if (asset === "SOL") return undefined;
  const mint = new PublicKey(asset);
  const info = await c.conn.getParsedAccountInfo(mint, "confirmed");
  if (!info.value) throw new Error(`mint ${asset} not found`);
  const parsed = (info.value.data as { parsed?: { info?: { decimals?: number } } }).parsed;
  if (parsed?.info?.decimals === undefined) throw new Error(`could not read decimals of mint ${asset}`);
  return { mint, program: info.value.owner, decimals: parsed.info.decimals };
}

/** The executor that pays a run out of the treasury hot wallet. */
export async function hotExecutor(c: Ctx, asset: string, waitMs?: number): Promise<HotWalletPayoutExecutor> {
  return new HotWalletPayoutExecutor(
    { db: c.db, conn: c.conn, treasury: treasury(c.cfg), priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS, waitMs },
    await tokenAssetOf(c, asset));
}

/** Pays a manifest from the treasury. Safe to call again at any point. */
export async function payRun(c: Ctx, runId: number): Promise<PayoutProgress> {
  const run = await getRun(c.db, runId);
  // With a hot wallet there is nobody else to approve: running the payout releases it.
  await markProposed(c.db, run.id, { treasury: treasury(c.cfg).publicKey.toBase58() });
  const p = await runPayout(c.db, run.id, await hotExecutor(c, run.asset));
  await finishIfDone(c.db, await getRun(c.db, run.id));
  return p;
}
