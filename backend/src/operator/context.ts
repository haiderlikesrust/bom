import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { addressOf, loadKeypair } from "../chain/keys";
import { config, type Config } from "../core/config";
import { migrate, openDb, type Db } from "../db/db";

export interface Ctx {
  cfg: Config;
  db: Db;
  conn: Connection;
}

export async function openCtx(): Promise<Ctx> {
  const cfg = config();
  const db = await openDb(cfg.DATABASE_URL);
  await migrate(db);
  return { cfg, db, conn: new Connection(cfg.RPC_URL, { commitment: "confirmed", wsEndpoint: cfg.WS_URL }) };
}

/** The hot wallet that owns every throw's liquidity and pays everything out. */
export function treasury(cfg: Config): Keypair {
  const kp = loadKeypair(cfg.TREASURY_KEYPAIR, "TREASURY_KEYPAIR");
  // Refuses to run when the site was told a different treasury address than this key's.
  addressOf(cfg.TREASURY_PUBKEY, cfg.TREASURY_KEYPAIR, "TREASURY");
  return kp;
}

export const freezer = (cfg: Config) => loadKeypair(cfg.FREEZER_KEYPAIR, "FREEZER_KEYPAIR");
/** Pays for throws opened with the operator command. The treasury does, unless a separate wallet is set. */
export const deployer = (cfg: Config) => (cfg.DEPLOYER_KEYPAIR?.trim() ? loadKeypair(cfg.DEPLOYER_KEYPAIR, "DEPLOYER_KEYPAIR") : treasury(cfg));

/** Loads a keypair from .keys/, creating it on first use, so a re-run reuses the same addresses. */
export function stableKeypair(name: string): Keypair {
  const path = join(".keys", `${name}.json`);
  if (existsSync(path)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  mkdirSync(dirname(path), { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(path, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  return kp;
}

export { solToLamports } from "../core/curve";

export function print(obj: unknown): void {
  console.log(JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}
