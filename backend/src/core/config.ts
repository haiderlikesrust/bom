import "dotenv/config";
import { z } from "zod";

const bool = z.string().transform((v) => ["1", "true", "yes"].includes(v.toLowerCase()));

const Env = z.object({
  CLUSTER: z.string().default("mainnet-beta"),
  RPC_URL: z.string().default("https://api.mainnet-beta.solana.com"),
  WS_URL: z.string().optional(),
  DATABASE_URL: z.string().default("pglite://.pglite"),

  // Wallets. Each key is a base58 private key, a JSON array, or a path to a file holding either.
  // The treasury is a hot wallet: it owns every throw's liquidity, buys the pump.fun curve and pays
  // every refund and airdrop. Whoever holds this key holds the funds. Only the operator commands need it.
  TREASURY_KEYPAIR: z.string().optional(),
  // The treasury's address. The site needs only this, never the key, to let creators open throws.
  TREASURY_PUBKEY: z.string().optional(),
  FREEZER_KEYPAIR: z.string().optional(), // freeze authority of the placeholder; can only freeze/thaw. The watcher needs it.
  FREEZER_PUBKEY: z.string().optional(), // its address, for the site
  DEPLOYER_KEYPAIR: z.string().optional(), // pays for throws opened with the operator command; defaults to the treasury

  PRIORITY_FEE_MICROLAMPORTS: z.coerce.number().int().default(50_000),

  POOL_FEE_BPS: z.coerce.number().int().min(1).max(1000).default(50),
  BUY_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(5000).default(50),
  REFUND_CHUNK_SIZE: z.coerce.number().int().min(1).max(20).default(10),
  AIRDROP_CHUNK_SIZE: z.coerce.number().int().min(1).max(8).default(4),

  // Every throw runs for the same fixed time, counted from the moment it is listed.
  THROW_DURATION_MINUTES: z.coerce.number().int().min(1).default(60),
  // Added to pump.fun's live price for the curve to get a throw's target.
  LAUNCH_FIXED_COSTS_SOL: z.string().default("0.1"),
  LAUNCH_MARGIN_BPS: z.coerce.number().int().min(0).max(1000).default(20),
  // The creator posts the refund bond in the pool transaction. false: you fund every throw's reserve yourself.
  CREATOR_BOND: bool.default(true),

  // The settler: finishes every throw by itself once it ends (withdraw, then launch and airdrop, or refund).
  SETTLE_INTERVAL_MS: z.coerce.number().int().min(1000).default(5_000),
  // How long the pool and the ledger may disagree before a withdrawal; after that the throw is halted.
  SETTLE_GRACE_MINUTES: z.coerce.number().min(0).default(10),
  // How long the pump.fun launch may keep being refused before the throw is refunded instead.
  LAUNCH_GIVE_UP_MINUTES: z.coerce.number().min(1).default(20),

  API_PORT: z.coerce.number().int().default(8787),
  // The platform's own token, shown on the site as its contract address. Optional.
  PLATFORM_TOKEN_MINT: z.string().optional(),
  PLATFORM_TOKEN_TICKER: z.string().optional(),
  PUBLIC_BASE_URL: z.string().default("http://localhost:8787"),
  POLL_INTERVAL_MS: z.coerce.number().int().default(2500),
  SWEEP_INTERVAL_MS: z.coerce.number().int().default(60_000),
});

export type Config = z.infer<typeof Env>;

let cached: Config | undefined;
/** Settings read from the given variables instead of the process environment (tests and tools). */
export function parseConfig(env: Record<string, string | undefined>): Config {
  // A variable left blank ("RPC_URL=") counts as not set, so a filled-in template with gaps still gets the defaults.
  return Env.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== "")));
}

export function config(): Config {
  cached ??= parseConfig(process.env);
  return cached;
}

export function explorerTx(sig: string, cluster = config().CLUSTER): string {
  return `https://solscan.io/tx/${sig}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;
}
