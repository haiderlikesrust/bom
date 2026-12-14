import * as multisig from "@sqds/multisig";
import {
  AddressLookupTableAccount, Connection, Keypair, PublicKey, TransactionMessage, type Signer, type TransactionInstruction,
} from "@solana/web3.js";
import { submit, type SubmitOpts, type SubmitResult } from "./send";

const { Permission, Permissions } = multisig.types;

export function vaultPda(multisigPda: PublicKey, vaultIndex: number): PublicKey {
  return multisig.getVaultPda({ multisigPda, index: vaultIndex })[0];
}

export function transactionPda(multisigPda: PublicKey, index: bigint): PublicKey {
  return multisig.getTransactionPda({ multisigPda, index })[0];
}

/** The address a vault transaction's Nth ephemeral signer will have, known before it is proposed. */
export function ephemeralSignerPda(multisigPda: PublicKey, index: bigint, n = 0): PublicKey {
  return multisig.getEphemeralSignerPda({ transactionPda: transactionPda(multisigPda, index), ephemeralSignerIndex: n })[0];
}

export async function nextTransactionIndex(conn: Connection, multisigPda: PublicKey): Promise<bigint> {
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, multisigPda, "confirmed");
  return multisig.utils.toBigInt(ms.transactionIndex) + 1n;
}

/**
 * Creates the custody multisig. Human signers get Vote only; the bot gets
 * Initiate + Execute only, so it can queue and run transactions but can never
 * approve one. There is no config authority: membership changes need a vote.
 */
export async function createMultisigInstructions(conn: Connection, a: {
  creator: PublicKey; createKey: Keypair; voters: PublicKey[]; bot: PublicKey; threshold: number; timeLockSeconds?: number;
}): Promise<{ instructions: TransactionInstruction[]; multisigPda: PublicKey; vault: PublicKey }> {
  if (a.threshold < 2) throw new Error("threshold must be at least 2: no single key may control funds");
  if (a.threshold > a.voters.length) throw new Error("threshold exceeds the number of voters");
  if (a.voters.some((v) => v.equals(a.bot))) throw new Error("the bot key must not be a voter");
  const [multisigPda] = multisig.getMultisigPda({ createKey: a.createKey.publicKey });
  const [programConfigPda] = multisig.getProgramConfigPda({});
  const programConfig = await multisig.accounts.ProgramConfig.fromAccountAddress(conn, programConfigPda);
  const ix = multisig.instructions.multisigCreateV2({
    treasury: programConfig.treasury, creator: a.creator, multisigPda, configAuthority: null,
    threshold: a.threshold, timeLock: a.timeLockSeconds ?? 0, createKey: a.createKey.publicKey, rentCollector: null,
    members: [
      ...a.voters.map((key) => ({ key, permissions: Permissions.fromPermissions([Permission.Vote]) })),
      { key: a.bot, permissions: Permissions.fromPermissions([Permission.Initiate, Permission.Execute]) },
    ],
  });
  return { instructions: [ix], multisigPda, vault: vaultPda(multisigPda, 0) };
}

export type ProposalState = "None" | "Draft" | "Active" | "Rejected" | "Approved" | "Executing" | "Executed" | "Cancelled";

export async function proposalState(conn: Connection, multisigPda: PublicKey, index: bigint): Promise<ProposalState> {
  const [pda] = multisig.getProposalPda({ multisigPda, transactionIndex: index });
  const info = await conn.getAccountInfo(pda, "confirmed");
  if (!info) return "None";
  const [p] = multisig.accounts.Proposal.fromAccountInfo(info);
  return p.status.__kind as ProposalState;
}

export const isApprovedState = (s: ProposalState) => s === "Approved" || s === "Executing" || s === "Executed";

/** Queues instructions for the vault to run and opens the proposal for voting. */
export async function proposeVaultTx(conn: Connection, a: {
  multisigPda: PublicKey; vaultIndex: number; bot: Signer; index: bigint; instructions: TransactionInstruction[];
  alts?: AddressLookupTableAccount[]; ephemeralSigners?: number; memo?: string;
}, opts: SubmitOpts = {}): Promise<SubmitResult> {
  const vault = vaultPda(a.multisigPda, a.vaultIndex);
  const message = new TransactionMessage({
    payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions: a.instructions,
  });
  const create = multisig.instructions.vaultTransactionCreate({
    multisigPda: a.multisigPda, transactionIndex: a.index, creator: a.bot.publicKey, vaultIndex: a.vaultIndex,
    ephemeralSigners: a.ephemeralSigners ?? 0, transactionMessage: message,
    addressLookupTableAccounts: a.alts, memo: a.memo,
  });
  const propose = multisig.instructions.proposalCreate({ multisigPda: a.multisigPda, creator: a.bot.publicKey, transactionIndex: a.index });
  return submit(conn, a.bot, [create, propose], [], opts);
}

export async function executeVaultTxInstruction(conn: Connection, a: { multisigPda: PublicKey; index: bigint; bot: PublicKey }): Promise<{
  instruction: TransactionInstruction; alts: AddressLookupTableAccount[];
}> {
  const r = await multisig.instructions.vaultTransactionExecute({
    connection: conn, multisigPda: a.multisigPda, transactionIndex: a.index, member: a.bot,
  });
  return { instruction: r.instruction, alts: r.lookupTableAccounts };
}

// ---------------------------------------------------------------- batches

export interface BatchInfo {
  exists: boolean;
  size: number;
  executed: number;
}

export async function batchInfo(conn: Connection, multisigPda: PublicKey, batchIndex: bigint): Promise<BatchInfo> {
  const info = await conn.getAccountInfo(transactionPda(multisigPda, batchIndex), "confirmed");
  if (!info) return { exists: false, size: 0, executed: 0 };
  const [b] = multisig.accounts.Batch.fromAccountInfo(info);
  return { exists: true, size: b.size, executed: b.executedTransactionIndex };
}

export function batchCreateInstructions(a: { multisigPda: PublicKey; vaultIndex: number; bot: PublicKey; batchIndex: bigint; memo?: string }): TransactionInstruction[] {
  return [
    multisig.instructions.batchCreate({ multisigPda: a.multisigPda, creator: a.bot, batchIndex: a.batchIndex, vaultIndex: a.vaultIndex, memo: a.memo }),
    multisig.instructions.proposalCreate({ multisigPda: a.multisigPda, creator: a.bot, transactionIndex: a.batchIndex, isDraft: true }),
  ];
}

/** `position` is 1-based, as Squads numbers batch transactions. */
export function batchAddInstruction(a: {
  multisigPda: PublicKey; vaultIndex: number; bot: PublicKey; batchIndex: bigint; position: number; instructions: TransactionInstruction[];
}): TransactionInstruction {
  const vault = vaultPda(a.multisigPda, a.vaultIndex);
  return multisig.instructions.batchAddTransaction({
    vaultIndex: a.vaultIndex, multisigPda: a.multisigPda, member: a.bot, batchIndex: a.batchIndex, transactionIndex: a.position,
    ephemeralSigners: 0,
    transactionMessage: new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions: a.instructions }),
  });
}

export function proposalActivateInstruction(a: { multisigPda: PublicKey; bot: PublicKey; index: bigint }): TransactionInstruction {
  return multisig.instructions.proposalActivate({ multisigPda: a.multisigPda, transactionIndex: a.index, member: a.bot });
}

export async function batchExecuteInstruction(conn: Connection, a: { multisigPda: PublicKey; bot: PublicKey; batchIndex: bigint; position: number }): Promise<{
  instruction: TransactionInstruction; alts: AddressLookupTableAccount[];
}> {
  const r = await multisig.instructions.batchExecuteTransaction({
    connection: conn, multisigPda: a.multisigPda, member: a.bot, batchIndex: a.batchIndex, transactionIndex: a.position,
  });
  return { instruction: r.instruction, alts: r.lookupTableAccounts };
}

export function batchTransactionPda(multisigPda: PublicKey, batchIndex: bigint, position: number): PublicKey {
  return multisig.getBatchTransactionPda({ multisigPda, batchIndex, transactionIndex: position })[0];
}
