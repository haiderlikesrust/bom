import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { Connection, PublicKey, type TransactionInstruction, type VersionedTransaction } from "@solana/web3.js";
import { buildTx, createLookupTable, jitoTipInstruction, sendBundle, simulate } from "../chain/send";
import { executeVaultTxInstruction, isApprovedState, proposalState, proposeVaultTx, transactionPda } from "../chain/squads";
import { explorerTx } from "../core/config";
import { lamportsToSol } from "../core/curve";
import { recordWithdrawal } from "../flows/flows";
import { getLaunch, logTx, setStatus } from "../ledger/ledger";
import { reconcile } from "../ledger/reconcile";
import { bot, multisigOf, type Ctx } from "./context";

export async function setRefs(c: Ctx, launchId: string, refs: Record<string, unknown>): Promise<void> {
  await c.db.query(`UPDATE launches SET refs = refs || $2::jsonb, updated_at=now() WHERE id=$1`, [launchId, JSON.stringify(refs)]);
}

export function refsOf(l: Record<string, any>): Record<string, any> {
  return typeof l.refs === "string" ? JSON.parse(l.refs) : (l.refs ?? {});
}

/** Proposes a vault transaction; if it does not fit, moves its accounts into a lookup table and retries. */
export async function proposeWithAltFallback(c: Ctx, a: {
  index: bigint; instructions: TransactionInstruction[]; ephemeralSigners?: number; memo: string;
  /** keys that sign inside the vault transaction and so cannot live in a lookup table */
  signers: PublicKey[]; forceAlt?: boolean; simulateOnly?: boolean;
}): Promise<{ signature: string | null; alt?: string }> {
  const { multisigPda } = multisigOf(c.cfg);
  const b = bot(c.cfg);
  const base = {
    multisigPda, vaultIndex: c.cfg.VAULT_INDEX, bot: b, index: a.index, instructions: a.instructions,
    ephemeralSigners: a.ephemeralSigners, memo: a.memo,
  };
  const opts = { simulateOnly: a.simulateOnly, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS };
  if (!a.forceAlt) {
    try {
      const r = await proposeVaultTx(c.conn, base, opts);
      return { signature: r.signature };
    } catch (e) {
      if (!/over the 1232 byte limit|too large|encoding overruns/i.test((e as Error).message)) throw e;
    }
  }
  if (a.simulateOnly) {
    throw new Error("this proposal needs an address lookup table, which must exist on chain first; it cannot be simulated end to end");
  }
  const skip = new Set(a.signers.map((s) => s.toBase58()));
  const keys = a.instructions
    .flatMap((ix) => [ix.programId, ...ix.keys.map((k) => k.pubkey)])
    .filter((k) => !skip.has(k.toBase58()));
  const alt = await createLookupTable(c.conn, b, keys);
  const r = await proposeVaultTx(c.conn, { ...base, alts: [alt] }, opts);
  return { signature: r.signature, alt: alt.key.toBase58() };
}

/**
 * Executes approved vault transactions in order: one Jito bundle when USE_JITO
 * is on (tip inside the last transaction), plain sends otherwise. Proposals
 * that already executed are skipped and their signatures recovered from chain,
 * so re-running after a crash never executes anything twice.
 */
export async function executeVaultTxs(c: Ctx, indices: bigint[], simulateOnly: boolean): Promise<(string | null)[]> {
  const { multisigPda } = multisigOf(c.cfg);
  const b = bot(c.cfg);
  const out: (string | null)[] = indices.map(() => null);
  const pending: number[] = [];
  for (let i = 0; i < indices.length; i++) {
    const st = await proposalState(c.conn, multisigPda, indices[i]!);
    if (st === "Executed") {
      const sigs = await c.conn.getSignaturesForAddress(transactionPda(multisigPda, indices[i]!), { limit: 10 }, "confirmed");
      out[i] = sigs.find((s) => s.err === null)?.signature ?? null;
    } else if (isApprovedState(st)) {
      pending.push(i);
    } else {
      throw new Error(`proposal ${indices[i]} is '${st}', not approved`);
    }
  }
  if (!pending.length) return out;

  const built: { tx: VersionedTransaction; lastValidBlockHeight: number; blockhash: string }[] = [];
  for (const i of pending) {
    const { instruction, alts } = await executeVaultTxInstruction(c.conn, { multisigPda, index: indices[i]!, bot: b.publicKey });
    const ixs = [instruction];
    if (c.cfg.USE_JITO && i === pending[pending.length - 1]) {
      ixs.push(await jitoTipInstruction(c.cfg.JITO_BLOCK_ENGINE_URL, b.publicKey, c.cfg.JITO_TIP_LAMPORTS));
    }
    built.push(await buildTx(c.conn, b.publicKey, ixs, [b], {
      alts, cuLimit: 1_000_000, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS,
    }));
  }
  // Only the first transaction can be simulated alone; later ones depend on its effects.
  await simulate(c.conn, built[0]!.tx);
  if (simulateOnly) return out;

  if (c.cfg.USE_JITO) {
    const r = await sendBundle(c.conn, c.cfg.JITO_BLOCK_ENGINE_URL, built.map((x) => x.tx), built[0]!.lastValidBlockHeight);
    pending.forEach((i, k) => (out[i] = r.signatures[k]!));
  } else {
    for (let k = 0; k < built.length; k++) {
      const x = built[k]!;
      const sig = await c.conn.sendRawTransaction(x.tx.serialize(), { skipPreflight: k > 0, maxRetries: 5 });
      const res = await c.conn.confirmTransaction({ signature: sig, blockhash: x.blockhash, lastValidBlockHeight: x.lastValidBlockHeight }, "confirmed");
      if (res.value.err) throw new Error(`vault transaction ${indices[pending[k]!]} failed: ${JSON.stringify(res.value.err)}`);
      out[pending[k]!] = sig;
    }
  }
  return out;
}

/** Net lamports the given accounts gained in a confirmed transaction. */
export async function lamportDelta(conn: Connection, signature: string, accounts: PublicKey[]): Promise<bigint> {
  const tx = await conn.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx?.meta) throw new Error(`transaction ${signature} not found`);
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
  let d = 0n;
  for (let i = 0; i < keys.length; i++) {
    if (accounts.some((a) => a.equals(keys.get(i)!))) d += BigInt(tx.meta.postBalances[i]!) - BigInt(tx.meta.preBalances[i]!);
  }
  return d;
}

/** Records the withdrawal from its transaction, reconciles it against the ledger, and halts on mismatch. */
export async function afterWithdraw(c: Ctx, launchId: string, signature: string): Promise<void> {
  const l = await getLaunch(c.db, launchId);
  if (l.withdrawn_lamports !== null) return;
  const { vault } = multisigOf(c.cfg);
  // The vault's placeholder token account may be created (rent paid by the vault) in the same transaction.
  const ata = getAssociatedTokenAddressSync(new PublicKey(l.placeholder_mint), vault, true);
  const withdrawn = await lamportDelta(c.conn, signature, [vault, ata]);
  await recordWithdrawal(c.db, launchId, withdrawn, signature);
  await logTx(c.db, launchId, "withdraw", "confirmed", signature, { lamports: withdrawn.toString() });
  const rec = await reconcile(c.db, launchId, "withdrawal", withdrawn, { checkRefundFunding: l.status === "expired" });
  if (!rec.ok) {
    throw new Error(`HALTED after withdrawal: ${rec.reason}. Funds are in the vault; nothing will be paid out until this is resolved.`);
  }
  if (l.status === "target_reached") await setStatus(c.db, launchId, ["target_reached"], "withdrawn");
  console.log(`withdrawn ${lamportsToSol(withdrawn, 9)} SOL, reconciled (diff ${rec.diffLamports} lamports) ${explorerTx(signature)}`);
}

/** Records the pump.fun purchase from chain: tokens now held by the vault and what they cost. */
export async function afterLaunch(c: Ctx, launchId: string, signature: string): Promise<void> {
  const l = await getLaunch(c.db, launchId);
  if (l.launch_signature) return;
  const { vault } = multisigOf(c.cfg);
  const mint = new PublicKey(l.real_mint);
  const ata = getAssociatedTokenAddressSync(mint, vault, true, TOKEN_2022_PROGRAM_ID);
  const bal = await c.conn.getTokenAccountBalance(ata, "confirmed");
  const cost = -(await lamportDelta(c.conn, signature, [vault]));
  await c.db.query(
    `UPDATE launches SET launch_signature=$2, real_tokens_bought=$3, launch_cost_lamports=$4, updated_at=now() WHERE id=$1`,
    [launchId, signature, bal.value.amount, cost.toString()]);
  await logTx(c.db, launchId, "pump_launch", "confirmed", signature, { mint: mint.toBase58(), tokens: bal.value.amount, costLamports: cost.toString() });
  await setStatus(c.db, launchId, ["withdrawn"], "launched");
  console.log(`launched ${mint.toBase58()}: bought ${bal.value.amount} units for ${lamportsToSol(cost, 9)} SOL ${explorerTx(signature)}`);
}
