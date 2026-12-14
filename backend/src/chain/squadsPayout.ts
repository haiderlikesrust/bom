import {
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Connection, PublicKey, SystemProgram, type Signer, type TransactionInstruction } from "@solana/web3.js";
import type { Db } from "../db/db";
import { logTx } from "../ledger/ledger";
import type { PayoutExecutor } from "../payout/engine";
import { runItems, type PayoutItem, type PayoutRun } from "../payout/manifest";
import { submit, type SubmitOpts } from "./send";
import {
  batchAddInstruction, batchCreateInstructions, batchExecuteInstruction, batchInfo, batchTransactionPda, isApprovedState,
  nextTransactionIndex, proposalActivateInstruction, proposalState, vaultPda,
} from "./squads";

export interface SquadsCtx {
  conn: Connection;
  multisigPda: PublicKey;
  vaultIndex: number;
  bot: Signer;
  priorityMicroLamports?: number;
}

export interface TokenAsset {
  mint: PublicKey;
  program: PublicKey;
  decimals: number;
}

/** The vault-side instructions that pay one chunk of a manifest. */
export function chunkInstructions(vault: PublicKey, items: PayoutItem[], token?: TokenAsset): TransactionInstruction[] {
  if (!token) {
    return items.map((it) => SystemProgram.transfer({ fromPubkey: vault, toPubkey: new PublicKey(it.wallet), lamports: it.amount }));
  }
  const source = getAssociatedTokenAddressSync(token.mint, vault, true, token.program);
  return items.flatMap((it) => {
    const owner = new PublicKey(it.wallet);
    const dest = getAssociatedTokenAddressSync(token.mint, owner, true, token.program);
    return [
      createAssociatedTokenAccountIdempotentInstruction(vault, dest, owner, token.mint, token.program),
      createTransferCheckedInstruction(source, token.mint, dest, vault, it.amount, token.decimals, [], token.program),
    ];
  });
}

/**
 * Puts a payout run on chain as one Squads batch: a single proposal the
 * signers approve once, holding one vault transaction per chunk. Resumable at
 * every step: it reads how far the batch got and continues from there.
 */
export async function proposePayoutBatch(db: Db, ctx: SquadsCtx, run: PayoutRun, token?: TokenAsset, opts: SubmitOpts = {}): Promise<bigint> {
  const vault = vaultPda(ctx.multisigPda, ctx.vaultIndex);
  const send = { ...opts, priorityMicroLamports: ctx.priorityMicroLamports };
  const remembered = run.onchainRef.batchIndex ? BigInt(run.onchainRef.batchIndex) : null;
  let info = remembered !== null ? await batchInfo(ctx.conn, ctx.multisigPda, remembered) : { exists: false, size: 0, executed: 0 };
  let batchIndex = remembered ?? 0n;

  if (!info.exists) {
    const next = await nextTransactionIndex(ctx.conn, ctx.multisigPda);
    // If our remembered index was taken by something else, it can no longer become our batch.
    if (remembered === null || next > remembered) batchIndex = next;
    if (!opts.simulateOnly) {
      // Write the intended index down before sending, so a crash after the send resumes on the same batch.
      await db.query(`UPDATE payout_runs SET onchain_ref = onchain_ref || $2::jsonb, updated_at=now() WHERE id=$1`,
        [run.id, JSON.stringify({ batchIndex: batchIndex.toString(), multisig: ctx.multisigPda.toBase58() })]);
    }
    const r = await submit(ctx.conn, ctx.bot, batchCreateInstructions({
      multisigPda: ctx.multisigPda, vaultIndex: ctx.vaultIndex, bot: ctx.bot.publicKey, batchIndex,
      memo: `${run.kind} ${run.launchId} manifest ${run.manifestHash}`,
    }), [], send);
    await logTx(db, run.launchId, "batch_create", r.simulated ? "simulated" : "confirmed", r.signature, { runId: run.id, batchIndex: batchIndex.toString() });
    if (opts.simulateOnly) return batchIndex;
    info = await batchInfo(ctx.conn, ctx.multisigPda, batchIndex);
  }

  for (let pos = info.size + 1; pos <= run.chunkCount; pos++) {
    const items = await runItems(db, run.id, pos - 1);
    const r = await submit(ctx.conn, ctx.bot, [batchAddInstruction({
      multisigPda: ctx.multisigPda, vaultIndex: ctx.vaultIndex, bot: ctx.bot.publicKey, batchIndex, position: pos,
      instructions: chunkInstructions(vault, items, token),
    })], [], send);
    await logTx(db, run.launchId, "batch_add", "confirmed", r.signature, { runId: run.id, chunk: pos - 1 });
  }

  if ((await proposalState(ctx.conn, ctx.multisigPda, batchIndex)) === "Draft") {
    const r = await submit(ctx.conn, ctx.bot, [proposalActivateInstruction({ multisigPda: ctx.multisigPda, bot: ctx.bot.publicKey, index: batchIndex })], [], send);
    await logTx(db, run.launchId, "proposal_activate", "confirmed", r.signature, { runId: run.id, batchIndex: batchIndex.toString() });
  }
  return batchIndex;
}

/**
 * The production PayoutExecutor. Squads executes each batch transaction at
 * most once and strictly in order, and records how far it got in the batch
 * account, which is what chunkState reads.
 */
export class SquadsPayoutExecutor implements PayoutExecutor {
  constructor(private readonly ctx: SquadsCtx) {}

  private batchIndex(run: PayoutRun): bigint {
    if (!run.onchainRef.batchIndex) throw new Error(`payout run ${run.id} has no on-chain batch`);
    return BigInt(run.onchainRef.batchIndex);
  }

  async isApproved(run: PayoutRun): Promise<boolean> {
    return isApprovedState(await proposalState(this.ctx.conn, this.ctx.multisigPda, this.batchIndex(run)));
  }

  async chunkState(run: PayoutRun, chunkIndex: number): Promise<{ executed: boolean; signature?: string }> {
    const batchIndex = this.batchIndex(run);
    const info = await batchInfo(this.ctx.conn, this.ctx.multisigPda, batchIndex);
    if (!info.exists) throw new Error(`batch ${batchIndex} not found on chain`);
    if (info.size !== run.chunkCount) throw new Error(`batch ${batchIndex} holds ${info.size} transactions, manifest has ${run.chunkCount}`);
    if (info.executed < chunkIndex + 1) return { executed: false };
    // Newest successful signature touching this batch transaction account is its execution.
    const sigs = await this.ctx.conn.getSignaturesForAddress(
      batchTransactionPda(this.ctx.multisigPda, batchIndex, chunkIndex + 1), { limit: 10 }, "confirmed");
    return { executed: true, signature: sigs.find((s) => s.err === null)?.signature };
  }

  async executeChunk(run: PayoutRun, chunkIndex: number, _items: PayoutItem[]): Promise<string> {
    const { instruction, alts } = await batchExecuteInstruction(this.ctx.conn, {
      multisigPda: this.ctx.multisigPda, bot: this.ctx.bot.publicKey, batchIndex: this.batchIndex(run), position: chunkIndex + 1,
    });
    const r = await submit(this.ctx.conn, this.ctx.bot, [instruction], [], {
      alts, cuLimit: 400_000, priorityMicroLamports: this.ctx.priorityMicroLamports,
    });
    return r.signature!;
  }
}
