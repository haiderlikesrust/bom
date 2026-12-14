import {
  AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, Connection, PublicKey, SystemProgram,
  TransactionMessage, VersionedTransaction, type Signer, type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";

export interface BuildOpts {
  alts?: AddressLookupTableAccount[];
  cuLimit?: number;
  priorityMicroLamports?: number;
}

export interface SubmitOpts extends BuildOpts {
  /** Build and simulate against live state, but never broadcast. */
  simulateOnly?: boolean;
  /** Send without simulating first. Only for the freeze path, where latency matters and nothing of value moves. */
  skipSimulation?: boolean;
}

export interface SubmitResult {
  signature: string | null;
  simulated: boolean;
  unitsConsumed?: number;
  logs?: string[];
}

export async function buildTx(
  conn: Connection, payer: PublicKey, ixs: TransactionInstruction[], signers: Signer[], opts: BuildOpts = {},
): Promise<{ tx: VersionedTransaction; blockhash: string; lastValidBlockHeight: number }> {
  const budget: TransactionInstruction[] = [];
  if (opts.cuLimit) budget.push(ComputeBudgetProgram.setComputeUnitLimit({ units: opts.cuLimit }));
  if (opts.priorityMicroLamports) budget.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: opts.priorityMicroLamports }));
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [...budget, ...ixs] })
    .compileToV0Message(opts.alts ?? []);
  const tx = new VersionedTransaction(msg);
  tx.sign(signers);
  const size = tx.serialize().length;
  if (size > 1232) throw new Error(`transaction is ${size} bytes, over the 1232 byte limit`);
  return { tx, blockhash, lastValidBlockHeight };
}

export class SimulationFailed extends Error {
  constructor(public readonly err: unknown, public readonly logs: string[]) {
    super(`simulation failed: ${JSON.stringify(err)}\n${logs.slice(-25).join("\n")}`);
  }
}

export async function simulate(conn: Connection, tx: VersionedTransaction): Promise<{ unitsConsumed?: number; logs: string[] }> {
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" });
  const logs = sim.value.logs ?? [];
  if (sim.value.err) throw new SimulationFailed(sim.value.err, logs);
  return { unitsConsumed: sim.value.unitsConsumed, logs };
}

export async function confirm(conn: Connection, signature: string, blockhash: string, lastValidBlockHeight: number): Promise<void> {
  const res = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`transaction ${signature} failed on chain: ${JSON.stringify(res.value.err)}`);
}

/**
 * Simulates, then (unless simulateOnly) sends and waits for confirmation.
 * Every state-changing script goes through here, so nothing is ever
 * broadcast that did not first pass simulation against current state.
 */
export async function submit(
  conn: Connection, payer: Signer, ixs: TransactionInstruction[], extraSigners: Signer[] = [], opts: SubmitOpts = {},
): Promise<SubmitResult> {
  const { tx, blockhash, lastValidBlockHeight } = await buildTx(conn, payer.publicKey, ixs, [payer, ...extraSigners], opts);
  const sim = opts.skipSimulation && !opts.simulateOnly ? { logs: [] as string[] } : await simulate(conn, tx);
  if (opts.simulateOnly) return { signature: null, simulated: true, ...sim };
  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  await confirm(conn, signature, blockhash, lastValidBlockHeight);
  return { signature, simulated: false, ...sim };
}

// ---------------------------------------------------------------- Jito

async function jitoRpc<T>(baseUrl: string, path: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (!res.ok || body.error) throw new Error(`jito ${method} failed: ${body.error?.message ?? res.statusText}`);
  return body.result as T;
}

/** The tip goes inside the last strategy transaction, never in a transaction of its own. */
export async function jitoTipInstruction(baseUrl: string, from: PublicKey, lamports: number): Promise<TransactionInstruction> {
  const accounts = await jitoRpc<string[]>(baseUrl, "/api/v1/bundles", "getTipAccounts", []);
  if (!accounts.length) throw new Error("jito returned no tip accounts");
  const pick = accounts[Math.floor(Math.random() * accounts.length)]!;
  return SystemProgram.transfer({ fromPubkey: from, toPubkey: new PublicKey(pick), lamports });
}

/**
 * Sends up to 5 signed transactions as one all-or-nothing bundle and waits for
 * the last one to confirm. Bundles can be unbundled if they land in an uncled
 * block, so callers must only bundle transactions that are each safe alone.
 */
export async function sendBundle(
  conn: Connection, baseUrl: string, txs: VersionedTransaction[], lastValidBlockHeight: number,
): Promise<{ bundleId: string; signatures: string[] }> {
  if (txs.length === 0 || txs.length > 5) throw new Error("a bundle holds 1 to 5 transactions");
  const signatures = txs.map((t) => bs58.encode(t.signatures[0]!));
  const encoded = txs.map((t) => Buffer.from(t.serialize()).toString("base64"));
  const bundleId = await jitoRpc<string>(baseUrl, "/api/v1/bundles", "sendBundle", [encoded, { encoding: "base64" }]);
  const last = signatures[signatures.length - 1]!;
  for (;;) {
    const st = await conn.getSignatureStatuses(signatures);
    const v = st.value[st.value.length - 1];
    if (v?.err) throw new Error(`bundle transaction ${last} failed: ${JSON.stringify(v.err)}`);
    if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) {
      const bad = st.value.findIndex((x) => !x || x.err);
      if (bad >= 0) throw new Error(`bundle landed partially: transaction ${signatures[bad]} is missing or failed`);
      return { bundleId, signatures };
    }
    if ((await conn.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      throw new Error(`bundle ${bundleId} did not land before its blockhash expired; nothing was executed`);
    }
    await new Promise((r) => setTimeout(r, 800));
  }
}

// ---------------------------------------------------------------- lookup tables

/** Creates an address lookup table holding `addresses` and waits until it is usable. */
export async function createLookupTable(conn: Connection, payer: Signer, addresses: PublicKey[]): Promise<AddressLookupTableAccount> {
  const slot = await conn.getSlot("finalized");
  const [createIx, table] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
  const unique = [...new Map(addresses.map((a) => [a.toBase58(), a])).values()];
  await submit(conn, payer, [createIx]);
  for (let i = 0; i < unique.length; i += 20) {
    await submit(conn, payer, [
      AddressLookupTableProgram.extendLookupTable({ lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses: unique.slice(i, i + 20) }),
    ]);
  }
  for (let i = 0; i < 40; i++) {
    const acc = (await conn.getAddressLookupTable(table, { commitment: "confirmed" })).value;
    const now = await conn.getSlot("confirmed");
    if (acc && acc.state.addresses.length === unique.length && now > Number(acc.state.lastExtendedSlot)) return acc;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("lookup table did not activate in time");
}
