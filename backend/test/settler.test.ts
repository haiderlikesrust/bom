import { afterEach, describe, expect, it } from "vitest";
import { AttemptInFlight } from "../src/chain/attempt";
import { SimulationFailed } from "../src/chain/send";
import { PUMP_REFERENCE } from "../src/core/curve";
import { armFailpoint, disarmFailpoints } from "../src/core/failpoint";
import type { Db } from "../src/db/db";
import {
  abortLaunch, AIRDROP_ACCOUNT_LAMPORTS, airdropRecipientLimit, closeForOutsideLiquidity, evaluateLaunch, LAUNCH_RENT_LAMPORTS, launchSpendLimit, LaunchUnaffordable, recordLaunch,
} from "../src/flows/flows";
import { getLaunch, recordSwap, refsOf, walletLedger, type SwapRecord } from "../src/ledger/ledger";
import type { PayoutExecutor } from "../src/payout/engine";
import { MIN_TRANSFER_LAMPORTS, type PayoutItem, type PayoutRun } from "../src/payout/manifest";
import type { Launch, SettleChain, TreasuryTxKey } from "../src/settler/ports";
import { Settler, SURPLUS_MIN_SHARE } from "../src/settler/service";
import type { SimPool } from "../src/sim/simPool";
import { BUDGET, freshDb, newLaunch, SOL } from "./helpers";

afterEach(() => disarmFailpoints());

const TREASURY = "TreasuryWallet";
const BOND = 110_000_000n;
const MINUTE = 60_000;

/**
 * The chain as the settler sees it, over the simulated pool. Money only moves
 * here, so a test can count exactly what was sent and to whom. Like the real
 * thing, each send happens at most once and can be asked about afterwards.
 */
class FakeSettle implements SettleChain {
  readonly treasury = TREASURY;
  sol = BOND;
  coin = 0n;
  /** Buys that landed on the pool but that the ledger has not read yet. */
  unseen: SwapRecord[] = [];
  /** The pool cannot be read right now: nothing new reaches the ledger. */
  lag = false;
  /** Buys that will never reach the ledger: a watcher bug, in other words. */
  lost = false;
  /** Buys the newest-first reading keeps missing; only going through the pool's whole history finds them. */
  missed: SwapRecord[] = [];
  rescans = 0;
  /** Placeholder tokens that left a wallet before its account was locked. */
  readonly movedOut = new Map<string, bigint>();
  /** Addresses that cannot be sent SOL. */
  readonly programs = new Set<string>();
  /** Someone else has liquidity in the pool right now. */
  outside = false;
  /** SOL that went to that someone instead of the treasury: the position returns this much less. */
  leak = 0n;
  pumpCost = BUDGET.curveCostLamports + BUDGET.pumpFeeLamports;
  launchError: Error | null = null;
  inFlight = new Set<TreasuryTxKey>();
  /** Dies right after the named send went out, before the caller hears about it. */
  crashAfter = new Set<string>();
  beforeWithdraw: (() => void) | null = null;
  withdrawSends = 0;
  launchSends = 0;
  chunkSends = 0;
  readonly paidSol = new Map<string, bigint>();
  readonly paidCoin = new Map<string, bigint>();
  private readonly sigs = new Map<TreasuryTxKey, string>();
  private withdrawnLamports = 0n;
  private readonly chunks = new Map<string, string>();
  private readonly costs = new Map<string, bigint>();

  constructor(private readonly db: Db, readonly pool: SimPool, private readonly id = "test") {}

  /** A buy. By default the watcher has already written it to the ledger. */
  async buy(wallet: string, lamports: bigint, seen = true): Promise<bigint> {
    const s = this.pool.buy(wallet, lamports);
    if (!s) throw new Error("pool sold out");
    if (seen) await recordSwap(this.db, this.id, s);
    else this.unseen.push(s);
    return s.solLamports;
  }

  private crash(point: string): void {
    if (this.crashAfter.delete(point)) throw new Error(`crashed after ${point}`);
  }

  async catchUp(_l?: Launch, _through?: string, rescan?: boolean): Promise<boolean> {
    if (this.lag) return false;
    if (!this.lost) for (const s of this.unseen.splice(0)) await recordSwap(this.db, this.id, s);
    if (rescan) {
      this.rescans += 1;
      for (const s of this.missed.splice(0)) await recordSwap(this.db, this.id, s);
    }
    return true;
  }

  async principal(): Promise<bigint> {
    return this.pool.liquidityRemoved ? 0n : this.pool.principal;
  }

  /** What every wallet holds: what the pool sold it, less whatever it moved away. */
  async holdings(): Promise<Map<string, bigint>> {
    const held = new Map<string, bigint>();
    for (const r of await walletLedger(this.db, this.id)) {
      const have = r.netTokens - (this.movedOut.get(r.wallet) ?? 0n);
      if (have > 0n) held.set(r.wallet, have);
    }
    return held;
  }

  async unpayable(wallets: string[]): Promise<Set<string>> {
    return new Set(wallets.filter((w) => this.programs.has(w)));
  }

  async withdrawable(): Promise<bigint> {
    return this.pool.liquidityRemoved ? 0n : this.pool.principal + this.pool.lpFees - this.leak;
  }

  async outsideLiquidity(): Promise<boolean> {
    return this.outside;
  }

  async landed(_l: Launch, key: TreasuryTxKey): Promise<string | null> {
    if (this.inFlight.has(key)) throw new AttemptInFlight("an earlier transaction may still land");
    return this.sigs.get(key) ?? null;
  }

  async withdraw(): Promise<string> {
    if (!this.sigs.has("withdrawTx")) {
      this.beforeWithdraw?.();
      this.withdrawSends += 1;
      // Rounding inside the pool leaves a couple of lamports behind, when there is anything in it at all.
      this.withdrawnLamports = this.pool.withdrawAll(this.pool.principal > 0n ? 2n : 0n) - this.leak;
      this.sol += this.withdrawnLamports;
      this.sigs.set("withdrawTx", "withdraw-sig");
      this.crash("withdraw");
    }
    return "withdraw-sig";
  }

  async withdrawn(): Promise<bigint> {
    return this.withdrawnLamports;
  }

  async launch(l: Launch): Promise<string> {
    if (!this.sigs.has("launchTx")) {
      if (this.launchError) throw this.launchError;
      const max = launchSpendLimit(this.pumpCost, BigInt(l.withdrawn_lamports), BigInt(l.reserve_lamports));
      if (max === null) throw new LaunchUnaffordable("pump.fun's price for the curve is more than this throw has");
      this.launchSends += 1;
      this.sol -= this.pumpCost + LAUNCH_RENT_LAMPORTS;
      this.coin = PUMP_REFERENCE.realTokenReserves;
      this.sigs.set("launchTx", "launch-sig");
      this.crash("launch");
    }
    return "launch-sig";
  }

  async launched(_l: Launch, signature: string) {
    return { signature, mint: "RealCoinMint", tokens: PUMP_REFERENCE.realTokenReserves, costLamports: this.pumpCost + LAUNCH_RENT_LAMPORTS };
  }

  async migrate(): Promise<string | null> {
    this.sol -= 5_000n;
    this.costs.set("migrate-sig", 5_000n);
    return "migrate-sig";
  }

  async executor(run: PayoutRun): Promise<PayoutExecutor> {
    const key = (i: number) => `${run.id}:${i}`;
    return {
      isApproved: async () => true,
      chunkState: async (_r, i) => (this.chunks.has(key(i)) ? { executed: true, signature: this.chunks.get(key(i)) } : { executed: false }),
      executeChunk: async (_r, i, items: PayoutItem[]) => {
        if (this.chunks.has(key(i))) throw new Error("this chunk was already paid");
        const total = items.reduce((s, it) => s + it.amount, 0n);
        const sig = `pay-${run.kind}-${i}`;
        // A coin transfer opens an account for each wallet; the treasury pays that rent.
        const cost = run.asset === "SOL" ? 5_000n : 5_000n + 2_100_000n * BigInt(items.length);
        if (run.asset === "SOL") {
          if (total + cost > this.sol) throw new Error("the treasury is short of SOL");
          this.sol -= total;
          for (const it of items) this.paidSol.set(it.wallet, (this.paidSol.get(it.wallet) ?? 0n) + it.amount);
        } else {
          if (total > this.coin) throw new Error("the treasury is short of the coin");
          this.coin -= total;
          for (const it of items) this.paidCoin.set(it.wallet, (this.paidCoin.get(it.wallet) ?? 0n) + it.amount);
        }
        this.sol -= cost;
        this.costs.set(sig, cost);
        this.chunks.set(key(i), sig);
        this.chunkSends += 1;
        this.crash("chunk");
        return sig;
      },
    };
  }

  async spent(signatures: string[]): Promise<bigint> {
    return signatures.reduce((s, sig) => s + (this.costs.get(sig) ?? 0n), 0n);
  }
}

interface World {
  db: Db;
  chain: FakeSettle;
  settler: Settler;
  clock: { t: number };
  logs: string[];
  /** Runs passes, moving the clock on between them, until the throw stops changing. */
  settle(passes?: number): Promise<Launch>;
}

async function world(o: { deadlinePassed?: boolean } = {}): Promise<World> {
  const db = await freshDb();
  const pool = await newLaunch(db, "test", { reserve: BOND });
  const clock = { t: Date.now() };
  await db.query(`UPDATE launches SET treasury=$1, pool='PoolAddress', deadline=to_timestamp($2::double precision / 1000) WHERE id='test'`,
    [TREASURY, clock.t + (o.deadlinePassed === false ? 60 : -1) * MINUTE]);
  const chain = new FakeSettle(db, pool);
  const logs: string[] = [];
  const settler = new Settler(db, chain, {
    cluster: "mainnet-beta", refundChunkSize: 3, airdropChunkSize: 2, graceMs: 10 * MINUTE, giveUpMs: 20 * MINUTE,
    now: () => clock.t, log: (m) => logs.push(m),
  });
  const settle = async (passes = 12) => {
    for (let i = 0; i < passes; i++) {
      await settler.tick();
      clock.t += 6 * MINUTE; // past any back-off
    }
    return getLaunch(db, "test");
  };
  return { db, chain, settler, clock, logs, settle };
}

/** Buyers who between them miss the target. Returns what each paid. */
async function someBuyers(w: World, n = 7): Promise<Map<string, bigint>> {
  const paid = new Map<string, bigint>();
  for (let i = 0; i < n; i++) paid.set(`buyer${i}`, await w.chain.buy(`buyer${i}`, BigInt(1 + (i % 4)) * SOL / 2n));
  return paid;
}

/** Buyers who fill the throw. The watcher has marked it as having reached its target. */
async function fullThrow(w: World): Promise<Map<string, bigint>> {
  const paid = new Map<string, bigint>();
  for (let i = 0; !w.chain.pool.soldOut; i++) {
    const wallet = `buyer${i % 9}`;
    paid.set(wallet, (paid.get(wallet) ?? 0n) + (await w.chain.buy(wallet, BigInt(3 + (i % 5)) * SOL)));
  }
  expect(await evaluateLaunch(w.db, "test", new Date(w.clock.t))).toBe("target_reached");
  return paid;
}

const sum = (m: Map<string, bigint>) => [...m.values()].reduce((a, b) => a + b, 0n);

describe("settler: a throw that missed its target", () => {
  it("ends it, withdraws, and refunds every wallet exactly what it paid, with nobody running anything", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(refsOf(l).settled).toBe(true);
    expect(w.chain.paidSol).toEqual(paid);
    expect(w.chain.withdrawSends).toBe(1);
    // The bond covered Meteora's share of the fees and nothing else was taken from the treasury.
    expect(w.chain.sol).toBeGreaterThan(0n);
    expect(w.chain.sol).toBeLessThan(BOND);
    await w.db.close();
  });

  it("does nothing while the hour is still running", async () => {
    const w = await world({ deadlinePassed: false });
    await someBuyers(w);
    const l = await w.settle(3);
    expect(l.status).toBe("live");
    expect(w.chain.withdrawSends).toBe(0);
    await w.db.close();
  });

  it("further passes after it is finished send nothing", async () => {
    const w = await world();
    await someBuyers(w);
    await w.settle();
    const sends = w.chain.chunkSends;
    await w.settle(5);
    expect(w.chain.chunkSends).toBe(sends);
    expect(w.chain.withdrawSends).toBe(1);
    await w.db.close();
  });

  it("a throw nobody bought is closed: the pool is emptied and there is nothing to pay", async () => {
    const w = await world();
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(refsOf(l).settled).toBe(true);
    expect(w.chain.withdrawSends).toBe(1);
    expect(w.chain.chunkSends).toBe(0);
    expect(w.chain.sol).toBe(BOND);
    await w.db.close();
  });
});

describe("settler: a throw that reached its target", () => {
  it("withdraws, buys the curve, airdrops every unit pro rata and returns what is left over", async () => {
    const w = await world({ deadlinePassed: false });
    const paid = await fullThrow(w);
    const l = await w.settle();
    expect(l.status).toBe("complete");
    expect(refsOf(l).settled).toBe(true);
    expect(w.chain.launchSends).toBe(1);
    expect(l.real_mint).toBe("RealCoinMint");
    // Every unit bought went out, and to exactly the wallets that paid.
    expect(sum(w.chain.paidCoin)).toBe(PUMP_REFERENCE.realTokenReserves);
    expect(w.chain.coin).toBe(0n);
    expect([...w.chain.paidCoin.keys()].sort()).toEqual([...paid.keys()].sort());
    // The leftover went back, never more than was left, and the treasury kept its bond.
    const surplus = refsOf(l).surplus;
    expect(surplus.runId).toBeDefined();
    expect(sum(w.chain.paidSol)).toBeLessThanOrEqual(BigInt(surplus.lamports));
    expect(sum(w.chain.paidSol)).toBeGreaterThan(0n);
    for (const v of w.chain.paidSol.values()) expect(v).toBeGreaterThanOrEqual(SURPLUS_MIN_SHARE);
    expect(w.chain.sol).toBeGreaterThanOrEqual(BOND);
    await w.db.close();
  });

  it("refunds everyone instead when pump.fun's price has risen above what the throw raised", async () => {
    const w = await world({ deadlinePassed: false });
    const paid = await fullThrow(w);
    w.chain.pumpCost = BUDGET.targetLamports * 2n;
    await w.settler.tick();
    await w.settler.tick();
    // Read twice so far: not acted on yet.
    expect((await getLaunch(w.db, "test")).status).toBe("withdrawn");
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(refsOf(l).aborted).toMatch(/price for the curve rose/);
    expect(w.chain.launchSends).toBe(0);
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("keeps trying while pump.fun refuses the launch, then refunds once it has refused for long enough", async () => {
    const w = await world({ deadlinePassed: false });
    const paid = await fullThrow(w);
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    for (let i = 0; i < 8; i++) {
      await w.settler.tick();
      w.clock.t += MINUTE;
    }
    // Eight refusals in eight minutes: still inside the twenty it is given.
    expect((await getLaunch(w.db, "test")).status).toBe("withdrawn");
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.launchSends).toBe(0);
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("launches after all if pump.fun accepts it before the time is up", async () => {
    const w = await world({ deadlinePassed: false });
    await fullThrow(w);
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    for (let i = 0; i < 3; i++) {
      await w.settler.tick();
      w.clock.t += MINUTE;
    }
    w.chain.launchError = null;
    const l = await w.settle();
    expect(l.status).toBe("complete");
    expect(w.chain.launchSends).toBe(1);
    await w.db.close();
  });

  it("never refunds while a launch that was sent could still land", async () => {
    const w = await world({ deadlinePassed: false });
    await fullThrow(w);
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    for (let i = 0; i < 4; i++) {
      await w.settler.tick();
      w.clock.t += 6 * MINUTE;
    }
    // One more refusal would end it in a refund, but an earlier launch is unaccounted for.
    w.chain.inFlight.add("launchTx");
    for (let i = 0; i < 4; i++) {
      await w.settler.tick();
      w.clock.t += 5 * MINUTE;
    }
    expect((await getLaunch(w.db, "test")).status).toBe("withdrawn");
    expect(w.chain.chunkSends).toBe(0);
    // It did land: the throw is launched, not refunded.
    w.chain.inFlight.clear();
    w.chain.launchError = null;
    expect((await w.settle()).status).toBe("complete");
    await w.db.close();
  });

  it("a network error is not pump.fun refusing: it is retried and never turns into a refund", async () => {
    const w = await world({ deadlinePassed: false });
    await fullThrow(w);
    w.chain.launchError = new Error("fetch failed");
    for (let i = 0; i < 12; i++) {
      await w.settler.tick();
      w.clock.t += 6 * MINUTE;
    }
    expect((await getLaunch(w.db, "test")).status).toBe("withdrawn");
    w.chain.launchError = null;
    expect((await w.settle()).status).toBe("complete");
    await w.db.close();
  });
});

describe("settler: buys racing the end of a throw", () => {
  it("does not end a throw while the pool's transactions cannot be read", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    paid.set("late", await w.chain.buy("late", SOL, false));
    w.chain.lag = true;
    await w.settler.tick();
    w.clock.t += MINUTE;
    await w.settler.tick();
    let l = await getLaunch(w.db, "test");
    expect(l.status).toBe("live");
    expect(w.chain.withdrawSends).toBe(0);

    w.chain.lag = false;
    l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("does not end a throw in the first seconds after its deadline", async () => {
    const w = await world({ deadlinePassed: false });
    await someBuyers(w);
    w.clock.t += 60 * MINUTE + 5_000; // five seconds past the deadline
    await w.settler.tick();
    expect((await getLaunch(w.db, "test")).status).toBe("live");
    w.clock.t += 30_000;
    await w.settler.tick();
    expect((await getLaunch(w.db, "test")).status).not.toBe("live");
    await w.db.close();
  });

  it("finds a buy the newest-first reading never showed it by reading the pool's whole history again", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    const s = w.chain.pool.buy("hidden", SOL)!;
    w.chain.missed.push(s);
    paid.set("hidden", s.solLamports);
    await w.settler.tick();
    expect(refsOf(await getLaunch(w.db, "test")).settler.step).toBe("pool-differs");
    expect(w.chain.rescans).toBe(0);
    const l = await w.settle();
    expect(w.chain.rescans).toBe(1);
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("does not expire a throw whose pool holds the target, even when the ledger has not seen it", async () => {
    const w = await world();
    const paid = new Map<string, bigint>();
    for (let i = 0; !w.chain.pool.soldOut; i++) {
      const s = w.chain.pool.buy(`buyer${i % 9}`, BigInt(3 + (i % 5)) * SOL)!;
      paid.set(s.wallet, (paid.get(s.wallet) ?? 0n) + s.solLamports);
      // The last buys are ones the ordinary reading keeps missing.
      if (w.chain.pool.soldOut || i % 7 === 6) w.chain.missed.push(s);
      else await recordSwap(w.db, "test", s);
    }
    expect(await evaluateLaunch(w.db, "test", new Date(w.clock.t - MINUTE), { poolPrincipal: () => w.chain.principal() })).toBe("live");
    const l = await w.settle();
    expect(l.status).toBe("complete");
    expect(w.chain.rescans).toBeGreaterThan(0);
    expect([...w.chain.paidCoin.keys()].sort()).toEqual([...paid.keys()].sort());
    expect(w.chain.paidSol.size === 0 || [...w.chain.paidSol.keys()].every((k) => paid.has(k))).toBe(true);
    await w.db.close();
  });

  it("halts, with nothing withdrawn, when the pool and the ledger still differ after the grace period", async () => {
    const w = await world();
    await someBuyers(w);
    await w.chain.buy("ghost", SOL, false);
    w.chain.lost = true;
    await w.settler.tick();
    expect((await getLaunch(w.db, "test")).status).toBe("expired");
    w.clock.t += 11 * MINUTE;
    const l = await w.settle(3);
    expect(l.status).toBe("halted");
    expect(l.halted_reason).toMatch(/ledger is missing swaps/);
    expect(w.chain.withdrawSends).toBe(0);
    expect(w.chain.chunkSends).toBe(0);
    await w.db.close();
  });

  it("refunds a buy that landed between the last check and the withdrawal", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    w.chain.beforeWithdraw = () => {
      const s = w.chain.pool.buy("sniper", 2n * SOL)!;
      w.chain.unseen.push(s);
      paid.set("sniper", s.solLamports);
    };
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("after withdrawing, pays nothing until the ledger has caught up with the withdrawal", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    w.chain.beforeWithdraw = () => {
      const s = w.chain.pool.buy("sniper", 2n * SOL)!;
      w.chain.unseen.push(s);
      paid.set("sniper", s.solLamports);
      w.chain.lag = true;
    };
    await w.settler.tick();
    w.clock.t += MINUTE;
    await w.settler.tick();
    let l = await getLaunch(w.db, "test");
    expect(w.chain.withdrawSends).toBe(1);
    expect(l.status).toBe("expired");
    expect(l.withdrawn_lamports).toBeNull();
    expect(w.chain.chunkSends).toBe(0);

    w.chain.lag = false;
    l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.withdrawSends).toBe(1);
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("halts, with nothing paid out, when what was withdrawn does not match the ledger", async () => {
    const w = await world();
    await someBuyers(w);
    w.chain.beforeWithdraw = () => {
      w.chain.unseen.push(w.chain.pool.buy("ghost", 2n * SOL)!);
      w.chain.lost = true;
    };
    const l = await w.settle();
    expect(l.status).toBe("halted");
    expect(l.halted_reason).toMatch(/reconciliation failed/);
    expect(w.chain.withdrawSends).toBe(1);
    expect(w.chain.chunkSends).toBe(0);
    await w.db.close();
  });
});

describe("settler: dying and starting again", () => {
  for (const point of ["withdraw", "chunk"]) {
    it(`refund path, killed right after a ${point} was sent: everyone is still paid exactly once`, async () => {
      const w = await world();
      const paid = await someBuyers(w, 8);
      w.chain.crashAfter.add(point);
      const l = await w.settle();
      expect(l.status).toBe("refunded");
      expect(w.chain.withdrawSends).toBe(1);
      expect(w.chain.paidSol).toEqual(paid);
      await w.db.close();
    });
  }

  for (const point of ["withdraw", "launch", "chunk"]) {
    it(`launch path, killed right after a ${point} was sent: one launch, every unit airdropped once`, async () => {
      const w = await world({ deadlinePassed: false });
      await fullThrow(w);
      w.chain.crashAfter.add(point);
      const l = await w.settle();
      expect(l.status).toBe("complete");
      expect(w.chain.withdrawSends).toBe(1);
      expect(w.chain.launchSends).toBe(1);
      expect(sum(w.chain.paidCoin)).toBe(PUMP_REFERENCE.realTokenReserves);
      await w.db.close();
    });
  }

  for (const point of ["payout.before_execute", "payout.after_execute", "payout.after_record"]) {
    it(`killed inside a payout at ${point}: resumes and pays everyone exactly once`, async () => {
      const w = await world();
      const paid = await someBuyers(w, 8);
      armFailpoint(point);
      const l = await w.settle();
      expect(l.status).toBe("refunded");
      expect(w.chain.paidSol).toEqual(paid);
      await w.db.close();
    });
  }

  it("killed at every step in turn, over and over, it still finishes with everyone paid once", async () => {
    const w = await world({ deadlinePassed: false });
    await fullThrow(w);
    const points = ["withdraw", "launch", "chunk"];
    for (let i = 0; i < 30; i++) {
      w.chain.crashAfter.add(points[i % 3]!);
      armFailpoint(["payout.before_execute", "payout.after_execute", "payout.after_record"][i % 3]!);
      await w.settler.tick();
      w.clock.t += 6 * MINUTE;
    }
    w.chain.crashAfter.clear();
    disarmFailpoints();
    const l = await w.settle();
    expect(l.status).toBe("complete");
    expect(w.chain.withdrawSends).toBe(1);
    expect(w.chain.launchSends).toBe(1);
    expect(sum(w.chain.paidCoin)).toBe(PUMP_REFERENCE.realTokenReserves);
    await w.db.close();
  });

  it("waits for an earlier withdrawal that may still land instead of sending another", async () => {
    const w = await world();
    await someBuyers(w);
    w.chain.inFlight.add("withdrawTx");
    await w.settle(3);
    expect(w.chain.withdrawSends).toBe(0);
    expect(refsOf(await getLaunch(w.db, "test")).settler.step).toBe("in-flight");
    w.chain.inFlight.clear();
    expect((await w.settle()).status).toBe("refunded");
    expect(w.chain.withdrawSends).toBe(1);
    await w.db.close();
  });
});

describe("settler: what it leaves alone", () => {
  it("a halted throw is never touched", async () => {
    const w = await world();
    await someBuyers(w);
    await w.db.query(`UPDATE launches SET status='halted', halted_reason='stopped by hand' WHERE id='test'`);
    const l = await w.settle(4);
    expect(l.status).toBe("halted");
    expect(w.chain.withdrawSends).toBe(0);
    await w.db.close();
  });

  it("a throw whose funds belong to another treasury is never touched", async () => {
    const w = await world();
    await someBuyers(w);
    await w.db.query(`UPDATE launches SET treasury='SomeoneElse' WHERE id='test'`);
    const l = await w.settle(4);
    expect(l.status).toBe("live");
    expect(w.chain.withdrawSends).toBe(0);
    await w.db.close();
  });

  it("only one settler works at a time; a second takes over when the first stops or dies", async () => {
    const w = await world();
    await someBuyers(w);
    const second = new Settler(w.db, w.chain, {
      cluster: "mainnet-beta", refundChunkSize: 3, airdropChunkSize: 2, graceMs: 10 * MINUTE, giveUpMs: 20 * MINUTE, now: () => w.clock.t, log: () => undefined,
    });
    expect(await w.settler.hold()).toBe(true);
    expect(await second.hold()).toBe(false);
    await second.tick();
    expect(w.chain.withdrawSends).toBe(0);

    await w.settler.release();
    expect(await second.hold()).toBe(true);
    expect(await w.settler.hold()).toBe(false);
    // The holder died without letting go: its claim runs out.
    w.clock.t += 2 * MINUTE;
    expect(await w.settler.hold()).toBe(true);
    await w.db.close();
  });
});

describe("settler: tokens that left the wallet that bought them", () => {
  it("refunds nothing for tokens a wallet no longer held when the pool was withdrawn", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    // buyer0 bought, sent its tokens to another wallet before its account was locked, and that wallet sold them.
    const all = (await walletLedger(w.db, "test")).find((r) => r.wallet === "buyer0")!.netTokens;
    w.chain.movedOut.set("buyer0", all);
    await w.chain.buy("other", SOL);
    paid.set("other", (await walletLedger(w.db, "test")).find((r) => r.wallet === "other")!.netLamports);
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol.has("buyer0")).toBe(false);
    paid.delete("buyer0");
    expect(w.chain.paidSol).toEqual(paid);
    const flags = await w.db.query<{ kind: string; wallet: string }>(`SELECT kind, wallet FROM flags WHERE launch_id='test' AND kind='moved_out'`);
    expect(flags.rows).toEqual([{ kind: "moved_out", wallet: "buyer0" }]);
    await w.db.close();
  });

  it("refunds a wallet that kept part of its tokens that part of what it paid", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    const row = (await walletLedger(w.db, "test")).find((r) => r.wallet === "buyer1")!;
    w.chain.movedOut.set("buyer1", row.netTokens / 4n);
    const kept = row.netTokens - row.netTokens / 4n;
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol.get("buyer1")).toBe((paid.get("buyer1")! * kept) / row.netTokens);
    for (const [wallet, lamports] of paid) if (wallet !== "buyer1") expect(w.chain.paidSol.get(wallet)).toBe(lamports);
    await w.db.close();
  });

  it("airdrops the coin only to wallets that still hold their placeholder tokens", async () => {
    const w = await world();
    const paid = await fullThrow(w);
    const all = (await walletLedger(w.db, "test")).find((r) => r.wallet === "buyer3")!.netTokens;
    w.chain.movedOut.set("buyer3", all);
    const l = await w.settle();
    expect(l.status).toBe("complete");
    expect(w.chain.paidCoin.has("buyer3")).toBe(false);
    expect(w.chain.paidSol.has("buyer3")).toBe(false);
    expect(w.chain.paidCoin.size).toBe(paid.size - 1);
    // Every unit of the coin still went out: to the wallets that hold what they bought.
    expect(sum(w.chain.paidCoin)).toBe(PUMP_REFERENCE.realTokenReserves);
    await w.db.close();
  });

  it("keeps the first snapshot: a wallet cannot change what it is paid after the withdrawal", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    w.chain.crashAfter.add("chunk");
    await w.settle(2);
    const all = (await walletLedger(w.db, "test")).find((r) => r.wallet === "buyer2")!.netTokens;
    w.chain.movedOut.set("buyer2", all);
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });
});

describe("settler: recipients that cannot be paid", () => {
  it("holds back a refund too small to deliver instead of letting it block the others", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    const dust = await w.chain.buy("dust", MIN_TRANSFER_LAMPORTS / 2n);
    expect(dust).toBeLessThan(MIN_TRANSFER_LAMPORTS);
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    const flags = await w.db.query<{ wallet: string }>(`SELECT wallet FROM flags WHERE launch_id='test' AND kind='refund_too_small'`);
    expect(flags.rows).toEqual([{ wallet: "dust" }]);
    await w.db.close();
  });

  it("holds back a refund to an address that cannot receive SOL and pays everyone else", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    await w.chain.buy("program", SOL);
    w.chain.programs.add("program");
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    const flags = await w.db.query<{ wallet: string }>(`SELECT wallet FROM flags WHERE launch_id='test' AND kind='refund_unpayable'`);
    expect(flags.rows).toEqual([{ wallet: "program" }]);
    await w.db.close();
  });
});

describe("settler: what an airdrop may cost the treasury", () => {
  it("a throw can open as many coin accounts as its own money pays for", () => {
    const withdrawn = 87n * SOL;
    const cost = 86n * SOL;
    expect(airdropRecipientLimit(withdrawn, 0n, cost)).toBe(Number((SOL - 10_000_000n) / AIRDROP_ACCOUNT_LAMPORTS));
    expect(airdropRecipientLimit(withdrawn, SOL, cost)).toBeGreaterThan(airdropRecipientLimit(withdrawn, 0n, cost));
    expect(airdropRecipientLimit(cost, 0n, cost)).toBe(0);
  });

  it("delivers the largest shares and holds the rest when the throw cannot afford an account for every wallet", async () => {
    const w = await world();
    const paid = await fullThrow(w);
    // Stop before the launch so its price can be set against what was actually withdrawn.
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    await w.settler.tick();
    const mid = await getLaunch(w.db, "test");
    expect(mid.status).toBe("withdrawn");
    // Leave the throw enough for exactly three coin accounts.
    w.chain.pumpCost = BigInt(mid.withdrawn_lamports) + BOND - LAUNCH_RENT_LAMPORTS - 10_000_000n - 3n * AIRDROP_ACCOUNT_LAMPORTS - 1_000n;
    w.chain.launchError = null;
    w.clock.t += 6 * MINUTE;
    const l = await w.settle();
    expect(l.status).toBe("complete");
    expect(w.chain.paidCoin.size).toBe(3);
    const shares = [...(await walletLedger(w.db, "test"))].sort((a, b) => (a.netTokens > b.netTokens ? -1 : 1));
    expect([...w.chain.paidCoin.keys()].sort()).toEqual(shares.slice(0, 3).map((r) => r.wallet).sort());
    // The held shares are still in the treasury, each recorded against its wallet.
    const held = await w.db.query<{ wallet: string; detail: { amount: string } | string }>(`SELECT wallet, detail FROM flags WHERE launch_id='test' AND kind='airdrop_held'`);
    expect(held.rows.length).toBe(paid.size - 3);
    const heldTotal = held.rows.reduce((s, r) => s + BigInt((typeof r.detail === "string" ? JSON.parse(r.detail) : r.detail).amount), 0n);
    expect(w.chain.coin).toBe(heldTotal);
    expect(sum(w.chain.paidCoin) + heldTotal).toBe(PUMP_REFERENCE.realTokenReserves);
    await w.db.close();
  });
});

describe("settler: the launch and the refund never both happen", () => {
  it("refuses to abort while a launch transaction was sent and is not known to have failed", async () => {
    const w = await world();
    await fullThrow(w);
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    await w.settler.tick();
    await w.db.query(`UPDATE launches SET refs = refs || '{"launchTx": {"signature": "sent", "lastValidBlockHeight": 5}}'::jsonb WHERE id='test'`);
    await expect(abortLaunch(w.db, "test", "operator gave up")).rejects.toThrow(/launch transaction was sent/);
    expect((await getLaunch(w.db, "test")).status).toBe("withdrawn");
    await w.db.close();
  });

  it("records the purchase and moves the throw on in one step, and only from 'withdrawn'", async () => {
    const w = await world();
    await fullThrow(w);
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    await w.settler.tick();
    const bought = { signature: "launch-sig", mint: "RealCoinMint", tokens: 5n, costLamports: 7n };
    await recordLaunch(w.db, "test", bought);
    let l = await getLaunch(w.db, "test");
    expect([l.status, l.launch_signature]).toEqual(["launched", "launch-sig"]);
    await recordLaunch(w.db, "test", { ...bought, signature: "another" }); // a repeat changes nothing
    l = await getLaunch(w.db, "test");
    expect(l.launch_signature).toBe("launch-sig");

    const other = await world();
    await someBuyers(other);
    await expect(recordLaunch(other.db, "test", bought)).rejects.toThrow(/cannot be recorded/);
    expect((await getLaunch(other.db, "test")).launch_signature).toBeNull();
    await w.db.close();
    await other.db.close();
  });

  it("spaces out its tries when pump.fun keeps refusing the launch", async () => {
    const w = await world();
    await fullThrow(w);
    w.chain.launchError = new SimulationFailed({ InstructionError: [2, "Custom"] }, []);
    await w.settler.tick();
    const tries = async () => refsOf(await getLaunch(w.db, "test")).settler.tries as number;
    expect(await tries()).toBe(1);
    for (let i = 0; i < 3; i++) {
      w.clock.t += 5_000;
      await w.settler.tick();
    }
    expect(await tries()).toBe(1); // fifteen seconds later it has not tried again
    w.clock.t += 10_000;
    await w.settler.tick();
    expect(await tries()).toBe(2);
    await w.db.close();
  });

  it("does not count a node that does not know the blockhash as pump.fun refusing", async () => {
    const w = await world();
    await fullThrow(w);
    w.chain.launchError = new SimulationFailed("BlockhashNotFound", []);
    for (let i = 0; i < 8; i++) {
      await w.settler.tick();
      w.clock.t += 6 * MINUTE;
    }
    const l = await getLaunch(w.db, "test");
    expect(l.status).toBe("withdrawn");
    expect(refsOf(l).settler.step).toBe("error");
    w.chain.launchError = null;
    expect((await w.settle()).status).toBe("complete");
    await w.db.close();
  });
});

describe("settler: someone else's liquidity in the pool", () => {
  it("withdraws at once and refunds everyone in full when the bond covers what the outsider took", async () => {
    const w = await world({ deadlinePassed: false });
    const paid = await someBuyers(w);
    // What the watcher does the moment it sees it: the throw is closed with most of its hour left.
    expect(await closeForOutsideLiquidity(w.db, "test", { owner: "outsider", signature: "add-liquidity" })).toBe(true);
    expect((await getLaunch(w.db, "test")).status).toBe("expired");
    w.chain.leak = SOL / 20n;
    await w.settler.tick(); // one pass, no ten-minute wait
    expect(w.chain.withdrawSends).toBe(1);
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    const rec = await w.db.query<{ ok: boolean; detail: any }>(`SELECT ok, detail FROM reconciliations WHERE launch_id='test' AND kind='withdrawal' ORDER BY id DESC LIMIT 1`);
    const detail = typeof rec.rows[0]!.detail === "string" ? JSON.parse(rec.rows[0]!.detail) : rec.rows[0]!.detail;
    expect(rec.rows[0]!.ok).toBe(true);
    expect(BigInt(detail.outsideLiquidityShortfall)).toBeGreaterThanOrEqual(SOL / 20n);
    await w.db.close();
  });

  it("withdraws, then halts with the SOL in the treasury, when the gap is more than the bond covers", async () => {
    const w = await world({ deadlinePassed: false });
    await someBuyers(w);
    await closeForOutsideLiquidity(w.db, "test", { owner: "outsider" });
    w.chain.leak = SOL;
    const l = await w.settle(4);
    expect(l.status).toBe("halted");
    expect(l.halted_reason).toMatch(/refund liabilities/);
    expect(w.chain.withdrawSends).toBe(1);
    expect(l.withdrawn_lamports).not.toBeNull();
    expect(w.chain.chunkSends).toBe(0);
    await w.db.close();
  });

  it("finds it by itself at the end of a throw the watcher did not flag", async () => {
    const w = await world();
    const paid = await someBuyers(w);
    w.chain.outside = true;
    w.chain.leak = SOL / 50n;
    await w.settler.tick();
    expect(w.chain.withdrawSends).toBe(1);
    expect(refsOf(await getLaunch(w.db, "test")).outside).toBeTruthy();
    const l = await w.settle();
    expect(l.status).toBe("refunded");
    expect(w.chain.paidSol).toEqual(paid);
    await w.db.close();
  });

  it("still halts with nothing withdrawn when SOL is missing and nothing explains it", async () => {
    const w = await world();
    await someBuyers(w);
    w.chain.leak = SOL / 50n;
    await w.settler.tick();
    w.clock.t += 11 * MINUTE;
    const l = await w.settle(3);
    expect(l.status).toBe("halted");
    expect(w.chain.withdrawSends).toBe(0);
    await w.db.close();
  });

  it("never excuses receiving more than the ledger expects", async () => {
    const w = await world({ deadlinePassed: false });
    await someBuyers(w);
    await w.chain.buy("ghost", SOL, false);
    w.chain.lost = true; // a buy the ledger never gets
    await closeForOutsideLiquidity(w.db, "test", { owner: "outsider" });
    const l = await w.settle(4);
    expect(l.status).toBe("halted");
    expect(l.halted_reason).toMatch(/ledger is missing swaps/);
    expect(w.chain.chunkSends).toBe(0);
    await w.db.close();
  });

  it("is recorded once, and leaves a throw that already reached its target on its path", async () => {
    const w = await world({ deadlinePassed: false });
    await fullThrow(w);
    expect((await getLaunch(w.db, "test")).status).toBe("target_reached");
    expect(await closeForOutsideLiquidity(w.db, "test", { owner: "outsider", signature: "s1" })).toBe(true);
    expect(await closeForOutsideLiquidity(w.db, "test", { owner: "outsider", signature: "s2" })).toBe(false);
    expect((await getLaunch(w.db, "test")).status).toBe("target_reached");
    expect((await w.settle()).status).toBe("complete");
    await w.db.close();
  });
});
