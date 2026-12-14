import { Connection } from "@solana/web3.js";
import { config } from "../core/config";
import { loadKeypair } from "../chain/keys";
import { migrate, openDb } from "../db/db";
import { Watcher } from "./service";

const launchId = process.argv[2] ?? process.env.LAUNCH_ID;
if (!launchId) {
  console.error("usage: pnpm watcher <launch-id>");
  process.exit(1);
}

const cfg = config();
const db = await openDb(cfg.DATABASE_URL);
await migrate(db);
const conn = new Connection(cfg.RPC_URL, { commitment: "confirmed", wsEndpoint: cfg.WS_URL });
const freezer = cfg.FREEZER_KEYPAIR ? loadKeypair(cfg.FREEZER_KEYPAIR, "FREEZER_KEYPAIR") : null;
const watcher = new Watcher(db, conn, launchId, freezer, {
  pollIntervalMs: cfg.POLL_INTERVAL_MS, sweepIntervalMs: cfg.SWEEP_INTERVAL_MS, priorityMicroLamports: cfg.PRIORITY_FEE_MICROLAMPORTS,
});
await watcher.start();

const shutdown = async () => {
  await watcher.stop();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
