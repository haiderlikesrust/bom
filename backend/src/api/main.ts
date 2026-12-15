import { Connection } from "@solana/web3.js";
import { config } from "../core/config";
import { migrate, openDb } from "../db/db";
import { buildServer, serve } from "./server";

const cfg = config();
if (process.env.NODE_ENV === "production" && cfg.DATABASE_URL.startsWith("pglite")) {
  // The embedded database lives inside the container and would be wiped by every update.
  console.error("DATABASE_URL must point at Postgres in production (or set DEMO_DATA=true for the simulated demo)");
  process.exit(1);
}
const db = await openDb(cfg.DATABASE_URL);
await migrate(db);
const conn = new Connection(cfg.RPC_URL, { commitment: "confirmed", wsEndpoint: cfg.WS_URL });
const app = await buildServer(db, cfg, conn);
await serve(app, db, cfg.API_PORT);
console.log(`status API on :${cfg.API_PORT} (${cfg.CLUSTER})`);
