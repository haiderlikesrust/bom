import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { loadKeypair } from "../chain/keys";
import { vaultPda } from "../chain/squads";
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

export function multisigOf(cfg: Config): { multisigPda: PublicKey; vault: PublicKey } {
  if (!cfg.MULTISIG) throw new Error("MULTISIG is not configured");
  const multisigPda = new PublicKey(cfg.MULTISIG);
  return { multisigPda, vault: vaultPda(multisigPda, cfg.VAULT_INDEX) };
}

export const bot = (cfg: Config) => loadKeypair(cfg.BOT_KEYPAIR, "BOT_KEYPAIR");
export const deployer = (cfg: Config) => loadKeypair(cfg.DEPLOYER_KEYPAIR, "DEPLOYER_KEYPAIR");
export const freezer = (cfg: Config) => loadKeypair(cfg.FREEZER_KEYPAIR, "FREEZER_KEYPAIR");

/** Loads a keypair from .keys/, creating it on first use, so a re-run reuses the same addresses. */
export function stableKeypair(name: string): Keypair {
  const path = join(".keys", `${name}.json`);
  if (existsSync(path)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  mkdirSync(dirname(path), { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(path, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  return kp;
}

/** "1.5" SOL -> lamports, without floats. */
export function solToLamports(v: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(v.trim());
  if (!m) throw new Error(`not a SOL amount: ${v}`);
  return BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}

export function print(obj: unknown): void {
  console.log(JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}
