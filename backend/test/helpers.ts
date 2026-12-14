import { migrate, pgliteDb, type Db } from "../src/db/db";
import { launchBudget, poolShape, PUMP_REFERENCE, type PoolShape } from "../src/core/curve";
import { recordSwap, type SwapRecord } from "../src/ledger/ledger";
import type { PayoutExecutor } from "../src/payout/engine";
import type { PayoutItem, PayoutRun } from "../src/payout/manifest";
import { SimPool } from "../src/sim/simPool";

export const SOL = 1_000_000_000n;

export async function freshDb(): Promise<Db> {
  const db = await pgliteDb();
  await migrate(db);
  return db;
}

export const BUDGET = launchBudget({ curve: PUMP_REFERENCE, pumpFeeBps: 125n, fixedCostsLamports: SOL / 10n, marginBps: 20n });
export const SHAPE: PoolShape = poolShape(PUMP_REFERENCE, BUDGET.targetLamports);

export async function newLaunch(db: Db, id = "test", opts: { reserve?: bigint; feeBps?: bigint } = {}): Promise<SimPool> {
  await db.query(
    `INSERT INTO launches (id, name, symbol, status, deadline, target_lamports, sellout_lamports, pool_fee_bps, reserve_lamports)
     VALUES ($1,'Test','TEST','live', now() + interval '1 day', $2, $3, $4, $5)`,
    [id, BUDGET.targetLamports.toString(), SHAPE.selloutLamports.toString(), Number(opts.feeBps ?? 50n), (opts.reserve ?? 0n).toString()],
  );
  return new SimPool(SHAPE, opts.feeBps ?? 50n);
}

export async function ingest(db: Db, launchId: string, s: SwapRecord | null): Promise<SwapRecord> {
  if (!s) throw new Error("pool returned no swap");
  await recordSwap(db, launchId, s);
  return s;
}

/**
 * Stand-in for the chain behind a payout. It holds the "vault", pays wallets,
 * and can be configured to behave like the real executor (each chunk executes at most
 * once) or like a naive sender with no such protection, so tests can prove the
 * engine itself prevents double payment.
 */
export class FakeChain implements PayoutExecutor {
  approved = true;
  vault: bigint;
  readonly paid = new Map<string, bigint>();
  readonly executed = new Map<string, string>();
  executeCalls = 0;
  private n = 0;

  constructor(vaultBalance: bigint, private readonly atMostOnce = true) {
    this.vault = vaultBalance;
  }

  private key(run: PayoutRun, idx: number): string {
    return `${run.id}:${idx}`;
  }

  async isApproved(): Promise<boolean> {
    return this.approved;
  }

  async chunkState(run: PayoutRun, idx: number): Promise<{ executed: boolean; signature?: string }> {
    const sig = this.executed.get(this.key(run, idx));
    return sig ? { executed: true, signature: sig } : { executed: false };
  }

  async executeChunk(run: PayoutRun, idx: number, items: PayoutItem[]): Promise<string> {
    this.executeCalls += 1;
    const k = this.key(run, idx);
    if (this.atMostOnce && this.executed.has(k)) throw new Error("chunk already executed on chain");
    const total = items.reduce((s, i) => s + i.amount, 0n);
    if (total > this.vault) throw new Error("vault has insufficient funds");
    this.vault -= total;
    for (const it of items) this.paid.set(it.wallet, (this.paid.get(it.wallet) ?? 0n) + it.amount);
    const sig = `paysig${++this.n}`;
    this.executed.set(k, sig);
    return sig;
  }
}
