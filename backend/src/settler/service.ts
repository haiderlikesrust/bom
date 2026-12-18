import { randomUUID } from "node:crypto";
import { AttemptInFlight } from "../chain/attempt";
import { SimulationFailed } from "../chain/send";
import { lamportsToSol } from "../core/curve";
import { big, type Db } from "../db/db";
import {
  abortLaunch, buildAirdropRun, buildRefundRun, buildSurplusRun, closeForOutsideLiquidity, evaluateLaunch, EXPIRY_MARGIN_MS, finishIfDone,
  LaunchUnaffordable, markProposed,
  recordLaunch, settleWithdrawal,
} from "../flows/flows";
import { getLaunch, launchTotals, logTx, payableLedger, raiseFlag, refsOf, saveHoldings, setStatus } from "../ledger/ledger";
import { defaultTolerance, reconcile } from "../ledger/reconcile";
import { PayoutHalted, runPayout } from "../payout/engine";
import { getRun, liveRun, MIN_TRANSFER_LAMPORTS, refundItems, type PayoutKind } from "../payout/manifest";
import type { Launch, SettleChain } from "./ports";

export interface SettlerOpts {
  cluster: string;
  refundChunkSize: number;
  airdropChunkSize: number;
  /** How long the pool and the ledger may disagree before a withdrawal. After that the throw is halted. */
  graceMs: number;
  /** How long the pump.fun launch may keep being refused before the throw is refunded instead. */
  giveUpMs: number;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Statuses in which a throw still has a step for the settler to take. */
const IN_PROGRESS = ["target_reached", "expired", "withdrawn", "launched", "airdropping", "refunding"];
const LEASE_MS = 90_000;
/** Left in the treasury after a successful throw: fees for sending the leftover back. */
const SURPLUS_FEE_ALLOWANCE = 10_000_000n;
/** Below this, the leftover is not worth the transactions it takes to return it. */
const SURPLUS_MIN_TOTAL = 20_000_000n;
/** A share smaller than this is not sent: it is below what an emptied wallet can receive. */
export const SURPLUS_MIN_SHARE = 1_000_000n;

const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 300);
const abs = (v: bigint) => (v < 0n ? -v : v);

/**
 * Finishes every throw by itself. Once a throw ends it withdraws the pool to
 * the treasury and reconciles it against the ledger; then, if the target was
 * reached, it creates the coin on pump.fun, buys the whole curve and airdrops
 * it, and otherwise it refunds every buyer.
 *
 * It holds no state of its own. Each pass reads a throw's status from the
 * database and takes the one step that follows from it, so it can be stopped
 * at any point and started again. Every step that sends money is at most once
 * (see SettleChain), and a failed reconciliation halts the throw: a halted
 * throw is never touched again until a person resolves it.
 */
export class Settler {
  private readonly holder = randomUUID();
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private readonly retryAt = new Map<string, { at: number; n: number }>();
  /** Throws left alone until a time: a step that was refused is not tried again on every pass. */
  private readonly restUntil = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private busy = false;
  private leader = false;

  constructor(private readonly db: Db, private readonly chain: SettleChain, private readonly opts: SettlerOpts) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(`[settler] ${m}`));
  }

  // ------------------------------------------------------------------ one settler at a time

  /** Takes or renews the lease. Only its holder acts, so two settlers never work the same throw. */
  async hold(): Promise<boolean> {
    const r = await this.db.query(
      `INSERT INTO leases (name, holder, expires_at) VALUES ('settler', $1, to_timestamp($2::double precision / 1000))
       ON CONFLICT (name) DO UPDATE SET holder=$1, expires_at=to_timestamp($2::double precision / 1000)
       WHERE leases.holder=$1 OR leases.expires_at < to_timestamp($3::double precision / 1000) RETURNING holder`,
      [this.holder, this.now() + LEASE_MS, this.now()]);
    const mine = r.rows.length > 0;
    if (mine !== this.leader) this.log(mine ? "this process is now settling throws" : "another settler is running; standing by");
    this.leader = mine;
    return mine;
  }

  async release(): Promise<void> {
    await this.db.query(`DELETE FROM leases WHERE name='settler' AND holder=$1`, [this.holder]);
    this.leader = false;
  }

  // ------------------------------------------------------------------ notes on a throw

  /** Says on the throw what the settler is waiting for. Counts repeats and remembers when it started. */
  private async note(id: string, step: string, text: string): Promise<{ since: number; tries: number }> {
    const prev = refsOf(await getLaunch(this.db, id)).settler as { step?: string; since?: number; tries?: number } | undefined;
    const same = prev?.step === step;
    const n = { step, note: text, since: same ? prev!.since! : this.now(), tries: same ? (prev!.tries ?? 0) + 1 : 1 };
    await this.db.query(`UPDATE launches SET refs = jsonb_set(refs, '{settler}', $2::jsonb) WHERE id=$1`, [id, JSON.stringify(n)]);
    if (n.tries === 1) this.log(`${id}: ${text}`);
    return n;
  }

  private async setRef(id: string, patch: Record<string, unknown>): Promise<void> {
    await this.db.query(`UPDATE launches SET refs = refs || $2::jsonb, updated_at=now() WHERE id=$1`, [id, JSON.stringify(patch)]);
  }

  // ------------------------------------------------------------------ the steps

  /** Takes a throw's next step. True when it moved on and may have another step to take right away. */
  private async step(id: string): Promise<boolean> {
    const l = await getLaunch(this.db, id);
    const refs = refsOf(l);
    if (l.status === "halted" || refs.settled) return false;
    if (l.treasury !== this.chain.treasury) return false;
    switch (l.status) {
      case "live": {
        // Ending a throw cannot be undone, so it waits until every buy made before the deadline can be in the pool's
        // history, and it only happens on a ledger that was read to the end.
        if (this.now() < new Date(l.deadline).getTime() + EXPIRY_MARGIN_MS) return false;
        if (!(await this.chain.catchUp(l))) return false;
        const fate = await evaluateLaunch(this.db, id, new Date(this.now() - EXPIRY_MARGIN_MS), { poolPrincipal: () => this.chain.principal(l) });
        if (fate !== "live") return true;
        // The pool itself says the target was reached and the ledger does not: the ledger missed something. Read it all again.
        await this.note(id, "ledger-behind", "the pool holds the target but the ledger does not show it yet; reading the pool's history again");
        await this.chain.catchUp(l, undefined, true);
        this.restUntil.set(id, this.now() + 30_000);
        return (await evaluateLaunch(this.db, id, new Date(this.now() - EXPIRY_MARGIN_MS), { poolPrincipal: () => this.chain.principal(l) })) !== "live";
      }
      case "target_reached":
      case "expired":
        if (l.withdrawn_lamports === null) return this.withdraw(l);
        if (l.status === "target_reached") return (await settleWithdrawal(this.db, id, big(l.withdrawn_lamports), l.withdraw_signature)).ok;
        return this.startRefund(l);
      case "withdrawn": return this.launch(l);
      case "launched": return this.startAirdrop(l, refs);
      case "airdropping": return this.pay(l, "airdrop");
      case "refunding": return this.pay(l, "refund");
      case "complete": return this.surplus(l, refs);
      case "refunded": return this.finish(l);
      default: return false;
    }
  }

  private async withdraw(l: Launch): Promise<boolean> {
    let signature = await this.chain.landed(l, "withdrawTx");
    if (!signature) {
      if (!(await this.chain.catchUp(l))) {
        await this.note(l.id, "ledger", "reading the pool's transactions before withdrawing");
        return false;
      }
      const actual = await this.chain.withdrawable(l);
      // One reading of the ledger for both the comparison and the record of it.
      const totals = await launchTotals(this.db, l.id);
      const differs = abs(actual - totals.expectedWithdrawLamports) > defaultTolerance(totals.swapCount);
      // Someone else's liquidity in the pool explains a difference, and it grows with every further buy. Read fresh:
      // the ledger read just above records it when it finds it in the pool's history.
      let outside = !!refsOf(await getLaunch(this.db, l.id)).outside;
      if (differs && !outside && (await this.chain.outsideLiquidity(l))) {
        await closeForOutsideLiquidity(this.db, l.id, {});
        outside = true;
      }
      if (differs && outside) {
        // Nothing is gained by waiting: take the treasury's SOL out now. Whether it covers the refunds is decided
        // after the withdrawal, and nothing is paid unless it does.
        await this.note(l.id, "outside-liquidity",
          `someone else's liquidity is in the pool; it holds ${lamportsToSol(actual, 9)} SOL for the treasury and the ledger expects ${lamportsToSol(totals.expectedWithdrawLamports, 9)}. Withdrawing now`);
      } else if (differs) {
        // Usually a buy that landed a moment ago and is not in the ledger yet. Only a lasting difference is a real one.
        const n = await this.note(l.id, "pool-differs",
          `the pool holds ${lamportsToSol(actual, 9)} SOL for the treasury and the ledger expects ${lamportsToSol(totals.expectedWithdrawLamports, 9)}; checking again`);
        const giveUp = this.now() - n.since >= this.opts.graceMs;
        // A transaction the first reading was never shown stays missing however often the newest ones are read: go
        // through the pool's whole history again, once early on and once more before giving up.
        if (n.tries === 2 || giveUp) await this.chain.catchUp(l, undefined, true);
        if (!giveUp) return false;
        const again = await launchTotals(this.db, l.id);
        if (abs(actual - again.expectedWithdrawLamports) > defaultTolerance(again.swapCount)) {
          await reconcile(this.db, l.id, "pre_withdrawal", actual, { totals: again }); // records the difference and halts the throw
          this.log(`${l.id}: HALTED. The pool and the ledger still differ; nothing was withdrawn`);
        }
        return false;
      } else if (!(await reconcile(this.db, l.id, "pre_withdrawal", actual, { totals })).ok) return false;
      signature = await this.chain.withdraw(l);
    }
    // Buys can land right up to the withdrawal. The ledger must hold all of them before the two are compared.
    if (!(await this.chain.catchUp(l, signature))) {
      await this.note(l.id, "ledger", "withdrawn; reading the pool's last transactions before reconciling");
      return false;
    }
    // With the pool empty nothing can be sold any more. What each wallet holds now is what it is paid for.
    if (!refsOf(await getLaunch(this.db, l.id)).heldAt) await saveHoldings(this.db, l.id, await this.chain.holdings(l));
    const lamports = await this.chain.withdrawn(l, signature);
    const rec = await settleWithdrawal(this.db, l.id, lamports, signature);
    this.log(rec.ok
      ? `${l.id}: withdrew ${lamportsToSol(lamports, 9)} SOL, reconciled (off by ${rec.diffLamports} lamports) ${signature}`
      : `${l.id}: HALTED after withdrawal: ${rec.reason}. The SOL is in the treasury; nothing will be paid out`);
    return rec.ok;
  }

  private async startRefund(l: Launch): Promise<boolean> {
    // Refunds need proof that what was withdrawn, plus the throw's reserve, covers every buyer in full.
    const rec = await this.db.query<{ ok: boolean; detail: Record<string, unknown> | string }>(
      `SELECT ok, detail FROM reconciliations WHERE launch_id=$1 AND kind='withdrawal' ORDER BY id DESC LIMIT 1`, [l.id]);
    const last = rec.rows[0];
    const detail = typeof last?.detail === "string" ? JSON.parse(last.detail) : last?.detail;
    if (!last?.ok || detail?.liabilities === undefined) {
      if (!(await reconcile(this.db, l.id, "withdrawal", big(l.withdrawn_lamports), { checkRefundFunding: true, knownShortfall: !!refsOf(l).outside })).ok) {
        this.log(`${l.id}: HALTED. The refunds are not fully funded`);
        return false;
      }
    }
    const owed = refundItems(await payableLedger(this.db, l.id), MIN_TRANSFER_LAMPORTS);
    // An address that cannot receive SOL would fail the transaction it shares with other buyers, every time.
    const blocked = await this.chain.unpayable(owed.map((i) => i.wallet));
    for (const it of owed.filter((i) => blocked.has(i.wallet))) {
      await raiseFlag(this.db, l.id, "refund_unpayable", it.wallet, null, {
        lamports: it.amount.toString(), note: "this address is a program and cannot be sent SOL; its refund is held in the treasury",
      });
    }
    if (owed.length - blocked.size <= 0) {
      await setStatus(this.db, l.id, ["expired"], "refunded");
      await logTx(this.db, l.id, "payout_refund", "confirmed", null, { note: "nobody is owed a refund" });
      this.log(`${l.id}: ended with nobody to refund`);
      return true;
    }
    const run = await buildRefundRun(this.db, l.id, this.opts.refundChunkSize, blocked);
    this.log(`${l.id}: refunding ${run.itemCount} wallet(s), ${lamportsToSol(run.totalAmount, 9)} SOL`);
    return true;
  }

  private async launch(l: Launch): Promise<boolean> {
    let signature = await this.chain.landed(l, "launchTx");
    if (!signature) {
      try {
        signature = await this.chain.launch(l);
      } catch (e) {
        if (e instanceof LaunchUnaffordable) {
          // Read three times, a while apart, before acting on it: refunding a throw that reached its target cannot be undone.
          const n = await this.note(l.id, "launch-unaffordable", firstLine(e));
          if (n.tries >= 3) return this.abort(l, "pump.fun's price for the curve rose above what this throw raised");
          this.restUntil.set(l.id, this.now() + 20_000);
          return false;
        }
        // A node that does not know the blockhash yet says nothing about pump.fun: that is an ordinary error, retried.
        const refused = (e instanceof SimulationFailed && !/BlockhashNotFound/i.test(JSON.stringify(e.err) ?? ""))
          || /failed on chain/.test(String((e as Error).message));
        if (refused) {
          const n = await this.note(l.id, "launch-refused", `pump.fun refused the launch; trying again (${firstLine(e)})`);
          if (n.tries >= 5 && this.now() - n.since >= this.opts.giveUpMs) return this.abort(l, "the pump.fun launch could not be completed");
          // Each try can cost the treasury rent for a lookup table, so they are spaced out: 20 s, 40 s, ... up to 5 minutes.
          this.restUntil.set(l.id, this.now() + Math.min(300_000, 10_000 * 2 ** Math.min(n.tries, 5)));
          return false;
        }
        throw e;
      }
    }
    const r = await this.chain.launched(l, signature);
    await recordLaunch(this.db, l.id, r);
    this.log(`${l.id}: launched ${r.mint}, bought ${r.tokens} units for ${lamportsToSol(r.costLamports, 9)} SOL ${signature}`);
    return true;
  }

  /** Gives up on the pump.fun launch and refunds every buyer instead. Never once a launch could still land. */
  private async abort(l: Launch, reason: string): Promise<boolean> {
    if (await this.chain.landed(l, "launchTx")) return true; // it went through after all: the next step records it
    const r = await abortLaunch(this.db, l.id, reason, { launchCannotLand: true });
    this.log(`${l.id}: not launching (${reason}); ${r.refundsFunded === false ? "HALTED, the refunds are not fully funded" : "refunding every buyer"}`);
    return r.refundsFunded !== false;
  }

  private async startAirdrop(l: Launch, refs: Record<string, any>): Promise<boolean> {
    if (!refs.migrate) {
      // Tried once. It is optional and open to anyone, so a failure must not hold up the airdrop.
      let migrate: Record<string, unknown>;
      try {
        migrate = { signature: await this.chain.migrate(l) };
      } catch (e) {
        migrate = { skipped: firstLine(e) };
      }
      await this.setRef(l.id, { migrate });
    }
    const run = await buildAirdropRun(this.db, l.id, this.opts.airdropChunkSize);
    this.log(`${l.id}: airdropping to ${run.itemCount} wallet(s)`);
    return true;
  }

  private async pay(l: Launch, kind: PayoutKind): Promise<boolean> {
    const run = await liveRun(this.db, l.id, kind);
    if (!run) throw new Error(`no ${kind} run to pay`);
    await markProposed(this.db, run.id, { treasury: this.chain.treasury });
    const p = await runPayout(this.db, run.id, await this.chain.executor(run));
    await finishIfDone(this.db, await getRun(this.db, run.id));
    if (p.status === "done") this.log(`${l.id}: ${kind} paid in ${p.totalChunks} transaction(s)`);
    return p.status === "done";
  }

  /** After the airdrop: what the throw raised beyond what it cost goes back to its buyers. */
  private async surplus(l: Launch, refs: Record<string, any>): Promise<boolean> {
    if (!refs.surplus) {
      const air = await liveRun(this.db, l.id, "airdrop");
      const sigs = air ? (await this.db.query<{ signature: string }>(
        `SELECT signature FROM payout_chunks WHERE run_id=$1 AND signature IS NOT NULL ORDER BY chunk_index`, [air.id])).rows.map((r) => r.signature) : [];
      if (refs.migrate?.signature) sigs.push(refs.migrate.signature);
      const withdrawn = big(l.withdrawn_lamports);
      const cost = big(l.launch_cost_lamports);
      const left = withdrawn - cost - (await this.chain.spent(sigs)) - SURPLUS_FEE_ALLOWANCE;
      let surplus: Record<string, unknown>;
      if (left < SURPLUS_MIN_TOTAL) surplus = { lamports: left.toString(), skipped: "nothing left over worth returning" };
      // Far more than a throw can have left over: one of the numbers above is wrong, so pay nothing on it.
      else if (cost <= 0n || left > withdrawn / 10n) surplus = { lamports: left.toString(), skipped: "the leftover does not add up; not paid" };
      else {
        try {
          const wallets = (await payableLedger(this.db, l.id)).filter((r) => r.netTokens > 0n).map((r) => r.wallet);
          const blocked = await this.chain.unpayable(wallets);
          surplus = { lamports: left.toString(), runId: (await buildSurplusRun(this.db, l.id, left, this.opts.refundChunkSize, SURPLUS_MIN_SHARE, blocked)).id };
        } catch (e) {
          if (!/nothing to pay out/.test(String((e as Error).message))) throw e;
          surplus = { lamports: left.toString(), skipped: "every share is too small to send" };
        }
      }
      await this.setRef(l.id, { surplus });
      this.log(`${l.id}: ${lamportsToSol(left, 9)} SOL left over; ${surplus.skipped ?? "returning it to buyers"}`);
      return true;
    }
    if (refs.surplus.runId !== undefined && (await getRun(this.db, Number(refs.surplus.runId))).status !== "done") return this.pay(l, "surplus");
    return this.finish(l);
  }

  private async finish(l: Launch): Promise<boolean> {
    await this.db.query(`UPDATE launches SET refs = (refs - 'settler') || '{"settled": true}'::jsonb, updated_at=now() WHERE id=$1`, [l.id]);
    this.log(`${l.id}: finished (${l.status})`);
    return false;
  }

  // ------------------------------------------------------------------ the loop

  /** Takes a throw as far as it can go right now. A problem with one throw never stops the others. */
  async advance(id: string): Promise<void> {
    try {
      for (let i = 0; i < 16 && (await this.step(id)); i++);
      this.retryAt.delete(id);
    } catch (e) {
      if (e instanceof PayoutHalted) {
        this.log(`${id}: HALTED: ${firstLine(e)}`);
        return;
      }
      const waiting = e instanceof AttemptInFlight;
      const n = (this.retryAt.get(id)?.n ?? 0) + 1;
      // An earlier transaction that may still land is checked again soon; anything else backs off, up to five minutes.
      this.retryAt.set(id, { n, at: this.now() + (waiting ? 15_000 : Math.min(300_000, 10_000 * 2 ** Math.min(n, 5))) });
      await this.note(id, waiting ? "in-flight" : "error", waiting ? "an earlier transaction may still land; waiting for it" : firstLine(e)).catch(() => undefined);
      if (!waiting && n > 1) this.log(`${id}: still failing (${n}): ${firstLine(e)}`);
    }
  }

  /** One pass over every throw that has a step to take. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!(await this.hold())) return;
      const r = await this.db.query<{ id: string }>(
        `SELECT id FROM launches
         WHERE cluster=$1 AND treasury=$2 AND pool IS NOT NULL AND (
           (status='live' AND deadline <= to_timestamp($3::double precision / 1000))
           OR status = ANY($4::text[])
           OR (status IN ('complete','refunded') AND NOT COALESCE((refs->>'settled')::boolean, false)))
         ORDER BY deadline`,
        [this.opts.cluster, this.chain.treasury, this.now(), IN_PROGRESS]);
      for (const { id } of r.rows) {
        if ((this.retryAt.get(id)?.at ?? 0) > this.now() || (this.restUntil.get(id) ?? 0) > this.now()) continue;
        await this.advance(id);
      }
    } finally {
      this.busy = false;
    }
  }

  async start(intervalMs: number): Promise<void> {
    await this.tick();
    this.timers.push(setInterval(() => void this.tick().catch((e) => this.log(`pass failed: ${firstLine(e)}`)), intervalMs));
    // Renewed on its own clock: a long payout must not let the lease lapse.
    this.timers.push(setInterval(() => { if (this.leader) void this.hold().catch(() => undefined); }, LEASE_MS / 4));
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.timers = [];
    for (let i = 0; i < 300 && this.busy; i++) await new Promise((r) => setTimeout(r, 100));
    await this.release().catch(() => undefined);
  }
}
