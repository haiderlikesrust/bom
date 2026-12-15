import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

/** A secret key as text: a solana-keygen JSON array, or the base58 string a wallet app exports as "private key". */
function parseSecret(text: string, name: string): Keypair {
  const t = text.trim();
  let bytes: Uint8Array;
  try {
    bytes = t.startsWith("[") ? Uint8Array.from(JSON.parse(t) as number[]) : bs58.decode(t);
  } catch {
    // Never echo the value: it is a secret.
    throw new Error(`${name} is not a valid private key (expected a base58 string or a JSON array of numbers)`);
  }
  if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return Keypair.fromSeed(bytes);
  throw new Error(`${name} decodes to ${bytes.length} bytes; a private key is 64 bytes (or a 32 byte seed)`);
}

/**
 * Loads a wallet's key from a setting. It may be the base58 private key as
 * Phantom or Solflare export it, a solana-keygen JSON array, or a path to a
 * file holding either. Key material never leaves this process.
 */
export function loadKeypair(value: string | undefined, name: string): Keypair {
  const v = value?.trim();
  if (!v) throw new Error(`${name} is not configured (set ${name} to a base58 private key, a JSON array, or a keypair file path)`);
  if (v.startsWith("[")) return parseSecret(v, name);
  // A base58 private key has no path separators or dots and is 43 to 88 characters long.
  if (/^[1-9A-HJ-NP-Za-km-z]{43,88}$/.test(v)) return parseSecret(v, name);
  let file: string;
  try {
    file = readFileSync(v, "utf8");
  } catch {
    throw new Error(`${name} is not a base58 private key or a JSON array, and no file exists at that path (the value is not shown: it may be a key)`);
  }
  return parseSecret(file, name);
}

/** A wallet's address from its `*_PUBKEY` setting, or from its key when that is set in the same environment. */
export function addressOf(pubkey: string | undefined, keypair: string | undefined, name: string): PublicKey | null {
  const fromKey = keypair?.trim() ? loadKeypair(keypair, `${name}_KEYPAIR`).publicKey : null;
  if (!pubkey?.trim()) return fromKey;
  const address = new PublicKey(pubkey.trim());
  if (fromKey && !fromKey.equals(address)) throw new Error(`${name}_PUBKEY is not the address of ${name}_KEYPAIR`);
  return address;
}
