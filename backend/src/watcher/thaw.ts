import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import { submit } from "../chain/send";
import { decodeTokenAccount, thawIx } from "../chain/token";
import type { Db } from "../db/db";
import { logTx } from "../ledger/ledger";

const BATCH = 10;

/**
 * Unlocks buyers' placeholder accounts once a throw is fully paid out, so they
 * can close them and take back the rent. Only then: while the pool still held
 * SOL, an unlocked account could have sold. Returns how many were unlocked.
 */
export async function thawFinished(
  db: Db, conn: Connection, freezer: Keypair, cluster: string, priorityMicroLamports: number,
  log: (msg: string) => void = (m) => console.log(`[watcher] ${m}`),
): Promise<number> {
  const rows = await db.query<{ launch_id: string; mint: string; address: string }>(
    `SELECT t.launch_id, l.placeholder_mint AS mint, t.address FROM token_accounts t JOIN launches l ON l.id = t.launch_id
     WHERE l.cluster=$1 AND l.freezer=$2 AND l.status IN ('refunded','complete') AND l.withdrawn_lamports IS NOT NULL AND t.state IN ('frozen','freeze_submitted')
     ORDER BY t.launch_id, t.address LIMIT 200`,
    [cluster, freezer.publicKey.toBase58()]);
  const byLaunch = new Map<string, { mint: string; addresses: string[] }>();
  for (const r of rows.rows) {
    const e = byLaunch.get(r.launch_id) ?? { mint: r.mint, addresses: [] };
    e.addresses.push(r.address);
    byLaunch.set(r.launch_id, e);
  }
  let thawed = 0;
  for (const [launchId, { mint, addresses }] of byLaunch) {
    for (let i = 0; i < addresses.length; i += BATCH) {
      const batch = addresses.slice(i, i + BATCH);
      // Chain first: an account that is gone or already unlocked would fail the whole batch.
      const infos = await conn.getMultipleAccountsInfo(batch.map((a) => new PublicKey(a)), "confirmed");
      const todo = batch.filter((a, j) => infos[j] && decodeTokenAccount(new PublicKey(a), infos[j]!.data).frozen);
      const done = batch.filter((a) => !todo.includes(a));
      try {
        let signature: string | null = null;
        if (todo.length) {
          signature = (await submit(conn, freezer, todo.map((a) => thawIx(new PublicKey(a), new PublicKey(mint), freezer.publicKey)), [], {
            cuLimit: 20_000 * todo.length, priorityMicroLamports,
          })).signature;
          await logTx(db, launchId, "thaw", "confirmed", signature, { accounts: todo });
          thawed += todo.length;
        }
        await db.query(`UPDATE token_accounts SET state='thawed', updated_at=now() WHERE launch_id=$1 AND address = ANY($2::text[])`, [launchId, [...todo, ...done]]);
      } catch (e) {
        log(`${launchId}: could not unlock ${todo.length} account(s), will retry: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    if (thawed) log(`${launchId}: unlocked buyers' placeholder accounts`);
  }
  return thawed;
}
