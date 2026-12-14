import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";

/**
 * Loads a solana-keygen style keypair: either a path to the JSON file, or the
 * JSON array itself (for hosts such as Dokploy, where secrets are environment
 * variables rather than files). Key material never leaves this process.
 */
export function loadKeypair(value: string | undefined, name: string): Keypair {
  if (!value) throw new Error(`${name} is not configured (set ${name} to a keypair file path or its JSON array)`);
  const text = value.trim().startsWith("[") ? value : readFileSync(value, "utf8");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(text) as number[]));
}
