import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { Connection, PublicKey, type AddressLookupTableAccount, type Signer, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { attemptOutcome, type Attempt } from "../chain/attempt";
import { buildTx, confirm, createLookupTable, simulate } from "../chain/send";
import { explorerTx } from "../core/config";
import { lamportsToSol } from "../core/curve";
import { recordWithdrawal } from "../flows/flows";
import { getLaunch, logTx, setStatus } from "../ledger/ledger";
import { reconcile } from "../ledger/reconcile";
import { treasury, type Ctx } from "./context";

export function refsOf(l: Record<string, any>): Record<string, any> {
  return typeof l.refs === "string" ? JSON.parse(l.refs) : (l.refs ?? {});
}

export interface TreasuryTx {
  instructions: TransactionInstruction[];
  /** Signers besides the treasury, such as a new mint's own key. */
  signers?: Signer[];
  cuLimit: number;
  /** Runs after the transaction is written down and before it is broadcast. */
  beforeSend?: () => Promise<void>;
}

/**
 * Sends one treasury transaction for a throw at most once per purpose (`key`
 * is "withdrawTx" or "launchTx"). The signed transaction's signature and
 * expiry are stored on the throw before it is broadcast. Running the command
 * again first settles what became of that attempt: if it landed, its signature
 * is returned and nothing is sent; only if it failed or expired unseen is a new
 * one built. A transaction too large to send is retried through a lookup table.
 * Returns null when only simulating.
 */
export async function sendOnce(c: Ctx, launchId: string, key: string, build: () => Promise<TreasuryTx>, simulateOnly: boolean): Promise<string | null> {
  const prev = refsOf(await getLaunch(c.db, launchId))[key] as Attempt | undefined;
  if (prev && (await attemptOutcome(c.conn, prev)) === "landed") return prev.signature;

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
     WHERE id=$1 AND (refs->($2::text)->>'signature') IS NOT DISTINCT FROM $4 RETURNING id`,
    [launchId, key, JSON.stringify(attempt), prev?.signature ?? null]);
  if (!claimed.rows.length) throw new Error("another process is sending this transaction; nothing was sent");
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

/** Records the withdrawal from its transaction, reconciles it against the ledger, and halts on mismatch. */
export async function afterWithdraw(c: Ctx, launchId: string, signature: string): Promise<void> {
  const l = await getLaunch(c.db, launchId);
  if (l.withdrawn_lamports !== null) return;
  const owner = new PublicKey(l.treasury);
  // The treasury's placeholder token account may be created (rent paid by the treasury) in the same transaction.
  const ata = getAssociatedTokenAddressSync(new PublicKey(l.placeholder_mint), owner, true);
  const d = await lamportDelta(c.conn, signature, [owner, ata]);
  // The treasury also paid the network fee out of the same balance; that is a cost, not something the pool kept.
  const withdrawn = d.delta + (d.payer.equals(owner) ? d.fee : 0n);
  await recordWithdrawal(c.db, launchId, withdrawn, signature);
  await logTx(c.db, launchId, "withdraw", "confirmed", signature, { lamports: withdrawn.toString(), feeLamports: d.fee.toString() });
  const rec = await reconcile(c.db, launchId, "withdrawal", withdrawn, { checkRefundFunding: l.status === "expired" });
  if (!rec.ok) {
    throw new Error(`HALTED after withdrawal: ${rec.reason}. Funds are in the treasury; nothing will be paid out until this is resolved.`);
  }
  if (l.status === "target_reached") await setStatus(c.db, launchId, ["target_reached"], "withdrawn");
  console.log(`withdrawn ${lamportsToSol(withdrawn, 9)} SOL, reconciled (diff ${rec.diffLamports} lamports) ${explorerTx(signature)}`);
}

/** Records the pump.fun purchase from chain: tokens now held by the treasury and what they cost. */
export async function afterLaunch(c: Ctx, launchId: string, signature: string): Promise<void> {
  const l = await getLaunch(c.db, launchId);
  if (l.launch_signature) return;
  const owner = new PublicKey(l.treasury);
  const mint = new PublicKey(l.real_mint);
  const ata = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID);
  const bal = await c.conn.getTokenAccountBalance(ata, "confirmed");
  const cost = -(await lamportDelta(c.conn, signature, [owner])).delta;
  await c.db.query(
    `UPDATE launches SET launch_signature=$2, real_tokens_bought=$3, launch_cost_lamports=$4, updated_at=now() WHERE id=$1`,
    [launchId, signature, bal.value.amount, cost.toString()]);
  await logTx(c.db, launchId, "pump_launch", "confirmed", signature, { mint: mint.toBase58(), tokens: bal.value.amount, costLamports: cost.toString() });
  await setStatus(c.db, launchId, ["withdrawn"], "launched");
  console.log(`launched ${mint.toBase58()}: bought ${bal.value.amount} units for ${lamportsToSol(cost, 9)} SOL ${explorerTx(signature)}`);
}
