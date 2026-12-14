import type { Connection } from "@solana/web3.js";

/** A signed transaction that was written down just before it was broadcast. */
export interface Attempt {
  signature: string;
  lastValidBlockHeight: number;
}

export type AttemptOutcome = "landed" | "failed" | "expired";

/** Thrown when an earlier attempt can still land, so it is not yet safe to send another. */
export class AttemptInFlight extends Error {}

/**
 * Blocks to wait past a transaction's expiry before calling it dead. A
 * transaction cannot be included after its last valid block height; the margin
 * covers an RPC node that reports the height a moment before it can serve the
 * status of a transaction in those last blocks.
 */
const EXPIRY_MARGIN_BLOCKS = 32;

/**
 * What became of an earlier attempt, read from the chain. This is what makes
 * a hot-wallet send happen at most once: a new transaction is only built once
 * the previous one is known to have failed or to have expired unseen.
 *
 *  - landed:  confirmed without error. Never send again.
 *  - failed:  confirmed with an error. It changed nothing; sending again is safe.
 *  - expired: never seen and past its last valid block. It can no longer land.
 *
 * Waits up to `waitMs` for one of those; after that it refuses to guess.
 */
export async function attemptOutcome(conn: Connection, a: Attempt, opts: { waitMs?: number; pollMs?: number } = {}): Promise<AttemptOutcome> {
  const until = Date.now() + (opts.waitMs ?? 120_000);
  for (;;) {
    // Height first, status second: a status that is still missing was read after the height that expires it.
    const height = await conn.getBlockHeight("finalized");
    const st = (await conn.getSignatureStatuses([a.signature], { searchTransactionHistory: true })).value[0];
    const settled = st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized";
    if (st && settled) return st.err ? "failed" : "landed";
    if (!st && height > a.lastValidBlockHeight + EXPIRY_MARGIN_BLOCKS) return "expired";
    if (Date.now() >= until) {
      throw new AttemptInFlight(`transaction ${a.signature} was sent earlier and may still land; run this again in a minute`);
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 2_000));
  }
}
