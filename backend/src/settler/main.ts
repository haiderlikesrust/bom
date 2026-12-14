import { config } from "../core/config";
import { lamportsToSol } from "../core/curve";
import { openCtx, treasury } from "../operator/context";
import { liveChain } from "./chain";
import { Settler } from "./service";

const cfg = config();
if (process.env.NODE_ENV === "production") {
  const missing = [
    cfg.DATABASE_URL.startsWith("pglite") && "DATABASE_URL (the same Postgres the site uses)",
    !cfg.TREASURY_KEYPAIR && "TREASURY_KEYPAIR (the treasury wallet's private key)",
    // Written into the real coin's metadata link, which cannot be changed after the launch.
    /\/\/(localhost|127\.0\.0\.1)/.test(cfg.PUBLIC_BASE_URL) && "PUBLIC_BASE_URL (the site's address, for example https://useboomerang.fun)",
  ].filter(Boolean);
  if (missing.length) {
    console.error(`[settler] not started. Set ${missing.join(", ")}, then deploy again.`);
    process.exit(1);
  }
}
// Fails here, before anything is touched, if the key is not the wallet the site opens throws under.
let wallet;
try {
  wallet = treasury(cfg).publicKey;
} catch (e) {
  console.error(`[settler] not started. ${(e as Error).message}`);
  process.exit(1);
}
const c = await openCtx();
const settler = new Settler(c.db, liveChain(c), {
  cluster: cfg.CLUSTER, refundChunkSize: cfg.REFUND_CHUNK_SIZE, airdropChunkSize: cfg.AIRDROP_CHUNK_SIZE,
  graceMs: cfg.SETTLE_GRACE_MINUTES * 60_000, giveUpMs: cfg.LAUNCH_GIVE_UP_MINUTES * 60_000,
});
const sol = await c.conn.getBalance(wallet, "confirmed").then((b) => lamportsToSol(BigInt(b), 4), () => "unknown");
console.log(`[settler] treasury ${wallet.toBase58()} holds ${sol} SOL; settling throws on ${cfg.CLUSTER}`);
await settler.start(cfg.SETTLE_INTERVAL_MS);

const shutdown = async () => {
  await settler.stop();
  await c.db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
