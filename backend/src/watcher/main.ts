import { Connection } from "@solana/web3.js";
import { config } from "../core/config";
import { loadKeypair } from "../chain/keys";
import { migrate, openDb } from "../db/db";
import { Watcher } from "./service";
import { Supervisor } from "./supervisor";

// With a launch id: watch that one throw. Without: follow every throw on this cluster, as they are opened.
const launchId = process.argv[2] ?? process.env.LAUNCH_ID;

const cfg = config();
const db = await openDb(cfg.DATABASE_URL);
await migrate(db);
const conn = new Connection(cfg.RPC_URL, { commitment: "confirmed", wsEndpoint: cfg.WS_URL });
const freezer = cfg.FREEZER_KEYPAIR ? loadKeypair(cfg.FREEZER_KEYPAIR, "FREEZER_KEYPAIR") : null;
if (!freezer) console.warn("[watcher] FREEZER_KEYPAIR is not set: recording the ledger only, buyer accounts will NOT be locked");
const make = (id: string) => new Watcher(db, conn, id, freezer, {
  pollIntervalMs: cfg.POLL_INTERVAL_MS, sweepIntervalMs: cfg.SWEEP_INTERVAL_MS, priorityMicroLamports: cfg.PRIORITY_FEE_MICROLAMPORTS,
});

const service = launchId ? make(launchId) : new Supervisor(db, cfg.CLUSTER, make);
await service.start();

const shutdown = async () => {
  await service.stop();
  await db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
