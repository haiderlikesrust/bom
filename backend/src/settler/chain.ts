import { PublicKey } from "@solana/web3.js";
import { fetchPool, liquidityOwnership, positionWithdrawable } from "../chain/meteora";
import type { Ctx } from "../operator/context";
import { treasury } from "../operator/context";
import {
  holdingsOf, hotExecutor, lamportDelta, landedAttempt, launchCoin, launchResult, migrateCoin, withdrawnBy, withdrawThrow,
} from "../operator/treasuryOps";
import type { SettleChain } from "./ports";
import { Watcher } from "../watcher/service";

/** How long to wait on an earlier, unresolved transaction before moving on to other throws. */
const WAIT_MS = 20_000;

/** The real thing: Meteora, pump.fun and the treasury hot wallet. */
export function liveChain(c: Ctx): SettleChain {
  const owner = treasury(c.cfg).publicKey;
  return {
    treasury: owner.toBase58(),

    async catchUp(l, through, rescan) {
      const w = new Watcher(c.db, c.conn, l.id, null, { pollIntervalMs: 0, sweepIntervalMs: 0, priorityMicroLamports: 0, log: () => undefined });
      await w.init();
      await w.pollLedger({ rescan });
      if (!w.atHead) return false;
      if (!through) return true;
      const cur = await c.db.query<{ last_signature: string | null }>(`SELECT last_signature FROM watcher_cursor WHERE launch_id=$1`, [l.id]);
      const at = cur.rows[0]?.last_signature ?? null;
      if (!at) return false;
      // Newest first. The cursor moves through the pool's transactions oldest first, so the ledger holds everything up
      // to the withdrawal once the cursor sits on it or on something newer. The withdrawal itself must be in the
      // node's list: a node that has not caught up with it yet cannot vouch for what came before it.
      const pool = new PublicKey(l.pool);
      let before: string | undefined;
      let cursorSeen = false;
      for (let page = 0; page < 200; page++) {
        const list = await c.conn.getSignaturesForAddress(pool, { before, limit: 1000 }, "confirmed");
        for (const sig of list) {
          if (sig.signature === at) cursorSeen = true;
          if (sig.signature === through) return cursorSeen;
        }
        if (list.length < 1000) break;
        before = list[list.length - 1]!.signature;
      }
      return false;
    },

    async withdrawable(l) {
      return (await positionWithdrawable(c.conn, new PublicKey(l.pool), new PublicKey(l.position))).totalLamports;
    },

    async principal(l) {
      return (await fetchPool(c.conn, new PublicKey(l.pool))).principalLamports;
    },

    async outsideLiquidity(l) {
      const own = await liquidityOwnership(c.conn, new PublicKey(l.pool), new PublicKey(l.position));
      return own.pool !== own.ours;
    },

    holdings: (l) => holdingsOf(c, l),

    async unpayable(wallets) {
      const out = new Set<string>();
      for (let i = 0; i < wallets.length; i += 100) {
        const part = wallets.slice(i, i + 100);
        const infos = await c.conn.getMultipleAccountsInfo(part.map((w) => new PublicKey(w)), "confirmed");
        infos.forEach((info, j) => { if (info?.executable) out.add(part[j]!); });
      }
      return out;
    },

    landed: (l, key) => landedAttempt(c, l.id, key, WAIT_MS),

    async withdraw(l) {
      return (await withdrawThrow(c, l.id, { waitMs: WAIT_MS }))!;
    },

    async withdrawn(l, signature) {
      return (await withdrawnBy(c, l, signature)).withdrawn;
    },

    async launch(l) {
      return (await launchCoin(c, l.id, { waitMs: WAIT_MS }))!;
    },

    launched: (l, signature) => launchResult(c, l.id, signature),

    migrate: (l) => migrateCoin(c, l.id),

    executor: (run) => hotExecutor(c, run.asset, WAIT_MS),

    async spent(signatures) {
      let total = 0n;
      for (const s of signatures) total -= (await lamportDelta(c.conn, s, [owner])).delta;
      return total;
    },
  };
}
