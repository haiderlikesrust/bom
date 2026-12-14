import {
  AccountLayout, AuthorityType, createAssociatedTokenAccountIdempotentInstruction, createFreezeAccountInstruction,
  createInitializeMint2Instruction, createMintToInstruction, createSetAuthorityInstruction, createThawAccountInstruction,
  getAssociatedTokenAddressSync, MINT_SIZE, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

export const METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

export function metadataPda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("metadata"), METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], METADATA_PROGRAM_ID)[0];
}

function borshString(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(b.length);
  return Buffer.concat([len, b]);
}

/** Metaplex CreateMetadataAccountV3, hand-encoded to avoid pulling in the whole Metaplex client. */
export function createMetadataV3Instruction(a: {
  mint: PublicKey; mintAuthority: PublicKey; payer: PublicKey; updateAuthority: PublicKey;
  name: string; symbol: string; uri: string; isMutable: boolean;
}): TransactionInstruction {
  if (Buffer.byteLength(a.name) > 32) throw new Error("metadata name is limited to 32 bytes");
  if (Buffer.byteLength(a.symbol) > 10) throw new Error("metadata symbol is limited to 10 bytes");
  if (Buffer.byteLength(a.uri) > 200) throw new Error("metadata uri is limited to 200 bytes");
  const data = Buffer.concat([
    Buffer.from([33]), // CreateMetadataAccountV3
    borshString(a.name), borshString(a.symbol), borshString(a.uri),
    Buffer.from([0, 0]), // seller_fee_basis_points
    Buffer.from([0]), // creators: None
    Buffer.from([0]), // collection: None
    Buffer.from([0]), // uses: None
    Buffer.from([a.isMutable ? 1 : 0]),
    Buffer.from([0]), // collection_details: None
  ]);
  return new TransactionInstruction({
    programId: METADATA_PROGRAM_ID,
    keys: [
      { pubkey: metadataPda(a.mint), isSigner: false, isWritable: true },
      { pubkey: a.mint, isSigner: false, isWritable: false },
      { pubkey: a.mintAuthority, isSigner: true, isWritable: false },
      { pubkey: a.payer, isSigner: true, isWritable: true },
      { pubkey: a.updateAuthority, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/**
 * The placeholder: a legacy SPL Token mint (Meteora DAMM v2 always accepts
 * those) whose whole supply is minted once to the deployer for the pool
 * deposit. Mint authority is then burned; the freeze authority is the watcher's
 * freezer key; metadata is owned by the treasury wallet.
 */
export async function placeholderMintInstructions(conn: Connection, a: {
  mint: Keypair; deployer: PublicKey; freezer: PublicKey; metadataAuthority: PublicKey;
  name: string; symbol: string; uri: string; supply: bigint; decimals: number;
}): Promise<TransactionInstruction[]> {
  const rent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  const ata = getAssociatedTokenAddressSync(a.mint.publicKey, a.deployer);
  return [
    SystemProgram.createAccount({ fromPubkey: a.deployer, newAccountPubkey: a.mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(a.mint.publicKey, a.decimals, a.deployer, a.freezer),
    createMetadataV3Instruction({
      mint: a.mint.publicKey, mintAuthority: a.deployer, payer: a.deployer, updateAuthority: a.metadataAuthority,
      name: a.name, symbol: a.symbol, uri: a.uri, isMutable: true,
    }),
    createAssociatedTokenAccountIdempotentInstruction(a.deployer, ata, a.deployer, a.mint.publicKey),
    createMintToInstruction(a.mint.publicKey, ata, a.deployer, a.supply),
    createSetAuthorityInstruction(a.mint.publicKey, a.deployer, AuthorityType.MintTokens, null),
  ];
}

export const freezeIx = (account: PublicKey, mint: PublicKey, freezer: PublicKey) => createFreezeAccountInstruction(account, mint, freezer);
export const thawIx = (account: PublicKey, mint: PublicKey, freezer: PublicKey) => createThawAccountInstruction(account, mint, freezer);

export interface TokenAccountInfo {
  address: string;
  owner: string;
  amount: bigint;
  frozen: boolean;
}

export function decodeTokenAccount(address: PublicKey, data: Buffer | Uint8Array): TokenAccountInfo & { mint: string } {
  const d = AccountLayout.decode(Buffer.from(data));
  return { address: address.toBase58(), mint: d.mint.toBase58(), owner: d.owner.toBase58(), amount: d.amount, frozen: d.state === 2 };
}

/** Every token account of the mint. This is the sweep that catches accounts the event path never saw. */
export async function listTokenAccounts(conn: Connection, mint: PublicKey): Promise<TokenAccountInfo[]> {
  const accs = await conn.getProgramAccounts(TOKEN_PROGRAM_ID, {
    commitment: "confirmed",
    filters: [{ dataSize: AccountLayout.span }, { memcmp: { offset: 0, bytes: mint.toBase58() } }],
  });
  return accs.map((a) => decodeTokenAccount(a.pubkey, a.account.data));
}
