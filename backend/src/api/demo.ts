/**
 * Local demo: an in-memory database filled by the simulated pool, served by
 * the real API. It exists so the status page can be seen without a wallet, a
 * funded multisig or a live launch. Every launch here is marked
 * cluster='simulated'; the UI labels it as such and disables explorer links
 * and buying. Nothing in this file touches a chain.
 */
import { config } from "../core/config";
import { launchBudget, poolShape, PUMP_REFERENCE } from "../core/curve";
import { migrate, pgliteDb, type Db } from "../db/db";
import { buildAirdropRun, buildRefundRun, evaluateLaunch, finishIfDone, markProposed, recordWithdrawal } from "../flows/flows";
import { logTx, recordSwap, setStatus } from "../ledger/ledger";
import { reconcile } from "../ledger/reconcile";
import { runPayout, type PayoutExecutor } from "../payout/engine";
import { getRun, type PayoutItem, type PayoutRun } from "../payout/manifest";
import { SimPool } from "../sim/simPool";
import { buildServer, serve } from "./server";

const SOL = 1_000_000_000n;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Deterministic fake address, so the demo looks the same on every start. */
function addr(seed: string): string {
  let h = 2166136261;
  let out = "";
  for (let i = 0; i < 44; i++) {
    for (const ch of seed + i) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    out += B58[h % 58];
  }
  return out;
}

class SimExecutor implements PayoutExecutor {
  private readonly done = new Map<string, string>();
  constructor(private readonly stopAfter = Infinity) {}
  async isApproved(): Promise<boolean> {
    return true;
  }
  async chunkState(run: PayoutRun, idx: number) {
    const sig = this.done.get(`${run.id}:${idx}`);
    return sig ? { executed: true, signature: sig } : { executed: false };
  }
  async executeChunk(run: PayoutRun, idx: number, _items: PayoutItem[]): Promise<string> {
    if (this.done.size >= this.stopAfter) throw new Error("demo: paused");
    const sig = addr(`pay-${run.id}-${idx}`) + addr(`pay2-${run.id}-${idx}`);
    this.done.set(`${run.id}:${idx}`, sig);
    return sig;
  }
}

const budget = launchBudget({ curve: PUMP_REFERENCE, pumpFeeBps: 125n, fixedCostsLamports: SOL / 10n, marginBps: 20n });
const shape = poolShape(PUMP_REFERENCE, budget.targetLamports + budget.targetLamports / 500n);

const MIN = 60_000;
const DAY = 86_400_000;

async function seed(db: Db, a: { id: string; name: string; symbol: string; about: string; deadline: Date; reserve: bigint }): Promise<SimPool> {
  // Every throw runs for one hour.
  const created = new Date(a.deadline.getTime() - 60 * MIN);
  await db.query(
    `INSERT INTO launches (id, name, symbol, cluster, status, placeholder_mint, pool, pool_token_vault, position, position_nft,
       multisig, vault, freezer, deadline, target_lamports, sellout_lamports, pool_fee_bps, reserve_lamports, created_at)
     VALUES ($1,$2,$3,'simulated','live',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,50,$15,$16)`,
    [a.id, a.name, a.symbol, addr(a.id + "mint"), addr(a.id + "pool"), addr(a.id + "pv"), addr(a.id + "pos"), addr(a.id + "nft"),
      addr(a.id + "ms"), addr(a.id + "vault"), addr(a.id + "fz"), a.deadline.toISOString(), budget.targetLamports.toString(),
      shape.selloutLamports.toString(), a.reserve.toString(), created.toISOString()]);
  await db.query(`UPDATE launches SET description=$2 WHERE id=$1`, [a.id, a.about]);
  return new SimPool(shape, 50n);
}

async function buy(db: Db, id: string, pool: SimPool, wallet: string, sol: bigint, minutesAgo: number): Promise<void> {
  const sw = pool.buy(wallet, sol);
  if (!sw) return;
  sw.signature = addr(`${id}-${sw.signature}`) + addr(`${id}-b-${sw.signature}`);
  sw.blockTime = Math.floor(Date.now() / 1000) - Math.round(minutesAgo * 60);
  sw.tokenAccount = addr(`${id}-ata-${wallet}`);
  await recordSwap(db, id, sw);
  await db.query(
    `UPDATE token_accounts SET state='frozen', freeze_signature=$3 WHERE launch_id=$1 AND address=$2`,
    [id, sw.tokenAccount, addr(`${id}-fz-${wallet}`)]);
}

function wallets(id: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => addr(`${id}-wallet-${i}`));
}

/** A throw in progress: about 60% raised, 41 minutes of its hour left. */
async function liveLaunch(db: Db): Promise<void> {
  const id = "sunbird";
  const pool = await seed(db, { id, name: "Sunbird", symbol: "SUNB", about: "A small bird that only flies toward the light.", deadline: new Date(Date.now() + 41 * MIN), reserve: 3n * SOL });
  const ws = wallets(id, 41);
  for (let i = 0; i < 96; i++) {
    if (pool.principal > (budget.targetLamports * 61n) / 100n) break;
    await buy(db, id, pool, ws[(i * 7) % ws.length]!, (BigInt(2 + ((i * 13) % 17)) * SOL) / 10n + BigInt(i) * 1_234_567n, 18.5 - i * 0.19);
  }
  await evaluateLaunch(db, id);
}

/** A throw that missed its target: withdrawn, reconciled, every buyer refunded. */
async function refundedLaunch(db: Db): Promise<void> {
  const id = "moth";
  const pool = await seed(db, { id, name: "Paper Moth", symbol: "MOTH", about: "Drawn to every lamp on the street. This one did not make it.", deadline: new Date(Date.now() - DAY), reserve: 2n * SOL });
  const ws = wallets(id, 23);
  for (let i = 0; i < 38; i++) await buy(db, id, pool, ws[(i * 5) % ws.length]!, (BigInt(3 + ((i * 11) % 9)) * SOL) / 10n, 1440 + 58 - i * 1.5);
  await evaluateLaunch(db, id, new Date());
  const withdrawn = pool.withdrawAll(4n);
  const wsig = addr(id + "withdraw") + addr(id + "withdraw2");
  await recordWithdrawal(db, id, withdrawn, wsig);
  await logTx(db, id, "withdraw", "confirmed", wsig, {});
  await reconcile(db, id, "withdrawal", withdrawn, { checkRefundFunding: true });
  const run = await buildRefundRun(db, id, 10);
  await markProposed(db, run.id, { batchIndex: "7" });
  await runPayout(db, run.id, new SimExecutor());
  await finishIfDone(db, await getRun(db, run.id));
}

/** A throw that bonded: curve bought on pump.fun, real coin airdropped. */
async function bondedLaunch(db: Db): Promise<void> {
  const id = "kelp";
  const pool = await seed(db, { id, name: "Kelp Forest", symbol: "KELP", about: "Slow, green and very deep.", deadline: new Date(Date.now() - 4 * DAY), reserve: 2n * SOL });
  const ws = wallets(id, 58);
  for (let i = 0; !pool.soldOut && i < 400; i++) await buy(db, id, pool, ws[(i * 9) % ws.length]!, (BigInt(4 + ((i * 7) % 23)) * SOL) / 10n, 4 * 1440 + 58 - i * 0.2);
  await evaluateLaunch(db, id);
  const withdrawn = pool.withdrawAll(6n);
  const wsig = addr(id + "withdraw") + addr(id + "withdraw2");
  await recordWithdrawal(db, id, withdrawn, wsig);
  await logTx(db, id, "withdraw", "confirmed", wsig, {});
  await reconcile(db, id, "withdrawal", withdrawn);
  await setStatus(db, id, ["target_reached"], "withdrawn");
  const lsig = addr(id + "launch") + addr(id + "launch2");
  await db.query(
    `UPDATE launches SET real_mint=$2, real_name='Kelp Forest', real_symbol='KELP', real_tokens_bought=$3, launch_signature=$4, launch_cost_lamports=$5 WHERE id=$1`,
    [id, addr(id + "real").slice(0, 40) + "pump", PUMP_REFERENCE.realTokenReserves.toString(), lsig, (budget.curveCostLamports + budget.pumpFeeLamports).toString()]);
  await logTx(db, id, "pump_launch", "confirmed", lsig, {});
  await setStatus(db, id, ["withdrawn"], "launched");
  const run = await buildAirdropRun(db, id, 4);
  await markProposed(db, run.id, { batchIndex: "12" });
  await runPayout(db, run.id, new SimExecutor());
  await finishIfDone(db, await getRun(db, run.id));
}

const cfg = config();
const db = await pgliteDb();
await migrate(db);
await liveLaunch(db);
await refundedLaunch(db);
await bondedLaunch(db);
// The open throw's hour is slid forward before it runs out, so the demo never shows a dead clock.
setInterval(() => void (async () => {
  const r = await db.query<{ left: string }>(`SELECT EXTRACT(EPOCH FROM (deadline - now()))::text AS left FROM launches WHERE id='sunbird'`);
  const left = Number(r.rows[0]?.left ?? 0);
  if (left > 25 * 60) return;
  const shift = Math.round(41 * 60 - left);
  await db.query(`UPDATE launches SET deadline = deadline + make_interval(secs => $1), created_at = created_at + make_interval(secs => $1) WHERE id='sunbird'`, [shift]);
  await db.query(`UPDATE swaps SET block_time = block_time + make_interval(secs => $1) WHERE launch_id='sunbird'`, [shift]);
})().catch(() => undefined), 60_000);

const app = await buildServer(db, cfg);
await serve(app, db, cfg.API_PORT);
console.log(`demo API with simulated launches on :${cfg.API_PORT}`);
