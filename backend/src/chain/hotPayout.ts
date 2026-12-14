import {
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Connection, PublicKey, SystemProgram, type Signer, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import type { Db } from "../db/db";
import type { PayoutExecutor } from "../payout/engine";
import type { PayoutItem, PayoutRun } from "../payout/manifest";
import { attemptOutcome } from "./attempt";
import { buildTx, confirm, simulate } from "./send";

export interface TokenAsset {
  mint: PublicKey;
  program: PublicKey;
  decimals: number;
}

/** The transfers that pay one chunk of a manifest out of the treasury wallet. */
export function chunkInstructions(treasury: PublicKey, items: PayoutItem[], token?: TokenAsset): TransactionInstruction[] {
  if (!token) {
    return items.map((it) => SystemProgram.transfer({ fromPubkey: treasury, toPubkey: new PublicKey(it.wallet), lamports: it.amount }));
  }
  const source = getAssociatedTokenAddressSync(token.mint, treasury, true, token.program);
  return items.flatMap((it) => {
    const owner = new PublicKey(it.wallet);
    const dest = getAssociatedTokenAddressSync(token.mint, owner, true, token.program);
    return [
      createAssociatedTokenAccountIdempotentInstruction(treasury, dest, owner, token.mint, token.program),
      createTransferCheckedInstruction(source, token.mint, dest, treasury, it.amount, token.decimals, [], token.program),
    ];
  });
}

export interface HotWalletCtx {
  db: Db;
  conn: Connection;
  treasury: Signer;
  priorityMicroLamports?: number;
  /** How long to wait for an earlier, unresolved send before refusing to continue. */
  waitMs?: number;
  pollMs?: number;
}

/**
 * Pays a manifest straight from the treasury hot wallet, one transaction per
 * chunk. Nothing on chain stops a hot wallet from paying twice, so the rule is
 * kept here: every transaction's signature and expiry are written to the
 * database before it is broadcast, and a chunk is only ever sent again once
 * its previous transaction is proven to have failed or expired unseen. Two
 * processes paying the same chunk cannot both pass the write, so only one of
 * them sends.
 */
export class HotWalletPayoutExecutor implements PayoutExecutor {
  /** Chunks whose earlier attempt (or absence of one) chunkState just read: key -> the signature it saw. */
  private readonly cleared = new Map<string, string | null>();

  constructor(private readonly ctx: HotWalletCtx, private readonly token?: TokenAsset) {}

  /** A hot wallet has no approval step: running the payout is the approval. */
  async isApproved(): Promise<boolean> {
    return true;
  }

  async chunkState(run: PayoutRun, chunkIndex: number): Promise<{ executed: boolean; signature?: string }> {
    const r = await this.ctx.db.query<{ signature: string | null; lvbh: string | null }>(
      `SELECT signature, last_valid_block_height::text AS lvbh FROM payout_chunks WHERE run_id=$1 AND chunk_index=$2`, [run.id, chunkIndex]);
    const row = r.rows[0];
    if (!row) throw new Error(`payout run ${run.id} has no chunk ${chunkIndex}`);
    const key = `${run.id}:${chunkIndex}`;
    if (!row.signature) {
      this.cleared.set(key, null);
      return { executed: false };
    }
    if (row.lvbh === null) throw new Error(`chunk ${chunkIndex} of run ${run.id} has a signature but no expiry; check ${row.signature} by hand before paying it again`);
    const outcome = await attemptOutcome(this.ctx.conn, { signature: row.signature, lastValidBlockHeight: Number(row.lvbh) },
      { waitMs: this.ctx.waitMs, pollMs: this.ctx.pollMs });
    if (outcome === "landed") return { executed: true, signature: row.signature };
    this.cleared.set(key, row.signature);
    return { executed: false };
  }

  async executeChunk(run: PayoutRun, chunkIndex: number, items: PayoutItem[]): Promise<string> {
    const key = `${run.id}:${chunkIndex}`;
    if (!this.cleared.has(key)) throw new Error("a chunk's state must be read from the chain before it is paid");
    const previous = this.cleared.get(key) ?? null;
    this.cleared.delete(key);

    const { conn, treasury } = this.ctx;
    const built = await buildTx(conn, treasury.publicKey, chunkInstructions(treasury.publicKey, items, this.token), [treasury], {
      cuLimit: this.token ? 100_000 * items.length : 5_000 + 500 * items.length, priorityMicroLamports: this.ctx.priorityMicroLamports,
    });
    await simulate(conn, built.tx);
    const signature = bs58.encode(built.tx.signatures[0]!);

    // Written before the send, and only if nobody else has written since the state was read.
    const claimed = await this.ctx.db.query(
      `UPDATE payout_chunks SET signature=$3, last_valid_block_height=$4, updated_at=now()
       WHERE run_id=$1 AND chunk_index=$2 AND status <> 'confirmed' AND signature IS NOT DISTINCT FROM $5 RETURNING chunk_index`,
      [run.id, chunkIndex, signature, built.lastValidBlockHeight, previous]);
    if (!claimed.rows.length) throw new Error(`chunk ${chunkIndex} of run ${run.id} is being paid by another process; nothing was sent`);

    await conn.sendRawTransaction(built.tx.serialize(), { skipPreflight: true, maxRetries: 5 });
    await confirm(conn, signature, built.blockhash, built.lastValidBlockHeight);
    return signature;
  }
}
