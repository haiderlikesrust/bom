import * as multisig from "@sqds/multisig";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, type Signer } from "@solana/web3.js";
import { Command } from "commander";
import { loadKeypair } from "../chain/keys";
import { createPresalePool, fetchPool, PLACEHOLDER_DECIMALS, positionWithdrawable, withdrawInstructions } from "../chain/meteora";
import { fetchPumpQuote, launchInstructions, migrateInstruction, presaleTargetLamports } from "../chain/pump";
import { submit } from "../chain/send";
import { createMultisigInstructions, ephemeralSignerPda, nextTransactionIndex } from "../chain/squads";
import { proposePayoutBatch, SquadsPayoutExecutor, type SquadsCtx, type TokenAsset } from "../chain/squadsPayout";
import { placeholderMintInstructions, thawIx } from "../chain/token";
import { explorerTx } from "../core/config";
import { feeLamports, lamportsToSol, poolShape } from "../core/curve";
import { big } from "../db/db";
import { abortLaunch, buildAirdropRun, buildRefundRun, buildSurplusRun, evaluateLaunch, finishIfDone, markProposed } from "../flows/flows";
import { getLaunch, launchTotals, logTx, walletLedger } from "../ledger/ledger";
import { reconcile } from "../ledger/reconcile";
import { runPayout } from "../payout/engine";
import { getRun, runItems } from "../payout/manifest";
import { bot, deployer, freezer, multisigOf, openCtx, print, solToLamports, stableKeypair, type Ctx } from "./context";
import { afterLaunch, afterWithdraw, executeVaultTxs, proposeWithAltFallback, refsOf, setRefs } from "./vaultExec";

const program = new Command().name("op").description("Boomerang launch operator");
const SIM = "build and simulate against live state without broadcasting";

function squadsCtx(c: Ctx): SquadsCtx {
  return {
    conn: c.conn, multisigPda: multisigOf(c.cfg).multisigPda, vaultIndex: c.cfg.VAULT_INDEX, bot: bot(c.cfg),
    priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS,
  };
}

/** What the presale must collect: pump.fun's live price for the whole curve, plus launch costs and a margin. */
async function presaleTarget(c: Ctx, fixedCosts: string, marginBps: string) {
  const quote = await fetchPumpQuote(c.conn);
  const target = presaleTargetLamports(quote, solToLamports(fixedCosts), BigInt(marginBps));
  return { quote, target };
}

// ------------------------------------------------------------------ setup

program.command("init-db").description("create or update the database schema").action(async () => {
  const c = await openCtx();
  console.log("schema ready");
  await c.db.close();
});

program.command("quote").description("price the full pump.fun curve from live chain state (read-only)")
  .option("--fixed-costs <sol>", "rent, tips and account costs paid at launch", "0.1")
  .option("--margin-bps <bps>", "safety margin on the curve cost", "20")
  .action(async (o) => {
    const c = await openCtx();
    const { quote: q, target } = await presaleTarget(c, o.fixedCosts, o.marginBps);
    print({
      curve: q.curve, curveCostSol: lamportsToSol(q.curveCostLamports, 6), pumpFeeSol: lamportsToSol(q.feeLamports, 6),
      pumpFeeBps: q.feeBps, totalCostSol: lamportsToSol(q.totalCostLamports, 6),
      migrationFeeSol: lamportsToSol(q.migrationFeeLamports, 6), presaleTargetSol: lamportsToSol(target, 6),
    });
    await c.db.close();
  });

program.command("multisig:create").description("create the custody multisig: voters vote, the bot only proposes and executes")
  .requiredOption("--voters <pubkeys>", "comma separated voter public keys")
  .requiredOption("--threshold <n>", "approvals required (at least 2)")
  .option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const d = deployer(c.cfg);
    const createKey = stableKeypair("multisig-create-key");
    const r = await createMultisigInstructions(c.conn, {
      creator: d.publicKey, createKey, voters: String(o.voters).split(",").map((v) => new PublicKey(v.trim())),
      bot: bot(c.cfg).publicKey, threshold: Number(o.threshold),
    });
    const res = await submit(c.conn, d, r.instructions, [createKey], { simulateOnly: !!o.simulate });
    print({ multisig: r.multisigPda, vault: r.vault, signature: res.signature, simulated: res.simulated, next: "set MULTISIG in .env to the multisig address" });
    await c.db.close();
  });

program.command("launch:create").description("create the placeholder token and the single-sided Meteora pool, and register the launch")
  .requiredOption("--id <slug>").requiredOption("--name <name>").requiredOption("--symbol <symbol>")
  .option("--deadline <iso>", "ISO 8601 deadline; by default the standard throw length from now")
  .option("--reserve <sol>", "operator reserve already sent to the vault", "0")
  .option("--fixed-costs <sol>", "launch-time rent and tips")
  .option("--margin-bps <bps>", "margin on the curve cost")
  .option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const d = deployer(c.cfg);
    const { multisigPda, vault } = multisigOf(c.cfg);
    const fz = freezer(c.cfg).publicKey;
    const deadline = o.deadline ? new Date(o.deadline) : new Date(Date.now() + c.cfg.THROW_DURATION_MINUTES * 60_000);
    if (Number.isNaN(deadline.getTime()) || deadline.getTime() <= Date.now()) throw new Error("deadline must be a future ISO date");

    const { quote, target } = await presaleTarget(c, o.fixedCosts ?? c.cfg.LAUNCH_FIXED_COSTS_SOL, o.marginBps ?? String(c.cfg.LAUNCH_MARGIN_BPS));
    // 0.2% headroom above the target, so success never depends on someone buying the last dust of the range.
    const shape = poolShape(quote.curve, target + feeLamports(target, 20n));
    const mint = stableKeypair(`${o.id}-placeholder-mint`);
    const positionNft = stableKeypair(`${o.id}-position-nft`);
    const symbol = String(o.symbol).toUpperCase();
    const uri = `${c.cfg.PUBLIC_BASE_URL}/api/launches/${o.id}/metadata.json`;

    if (!o.simulate) {
      await c.db.query(
        `INSERT INTO launches (id, name, symbol, cluster, status, placeholder_mint, multisig, vault, freezer, deadline,
           target_lamports, sellout_lamports, pool_fee_bps, reserve_lamports, position_nft)
         VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING`,
        [o.id, o.name, symbol, c.cfg.CLUSTER, mint.publicKey.toBase58(), multisigPda.toBase58(), vault.toBase58(), fz.toBase58(),
          deadline.toISOString(), target.toString(), shape.selloutLamports.toString(), c.cfg.POOL_FEE_BPS,
          solToLamports(o.reserve).toString(), positionNft.publicKey.toBase58()]);
    }

    const vaultAta = getAssociatedTokenAddressSync(mint.publicKey, vault, true);
    if (!(await c.conn.getAccountInfo(mint.publicKey))) {
      const ixs = await placeholderMintInstructions(c.conn, {
        mint, deployer: d.publicKey, freezer: fz, metadataAuthority: vault,
        name: `LOCKED THROW - ${symbol}`.slice(0, 32), symbol: `${symbol}-LOCK`.slice(0, 10), uri,
        supply: shape.placeholderAmount, decimals: PLACEHOLDER_DECIMALS,
      });
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(d.publicKey, vaultAta, vault, mint.publicKey));
      const r = await submit(c.conn, d, ixs, [mint], { simulateOnly: !!o.simulate, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS });
      console.log(`placeholder mint ${mint.publicKey.toBase58()} ${r.simulated ? "(simulated ok)" : explorerTx(r.signature!)}`);
      if (o.simulate) {
        console.log("the pool transaction needs the mint to exist, so it cannot be simulated before the mint is created");
        await c.db.close();
        return;
      }
      await logTx(c.db, o.id, "placeholder_mint", "confirmed", r.signature, { mint: mint.publicKey.toBase58() });
    }

    const pool = await createPresalePool(c.conn, {
      deployer: d.publicKey, vault, placeholderMint: mint.publicKey, shape, feeBps: c.cfg.POOL_FEE_BPS, positionNft,
    });
    if (!(await c.conn.getAccountInfo(pool.pool))) {
      const r = await submit(c.conn, d, pool.instructions, [positionNft], {
        simulateOnly: !!o.simulate, cuLimit: 500_000, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS,
      });
      console.log(`pool ${pool.pool.toBase58()} ${r.simulated ? "(simulated ok)" : explorerTx(r.signature!)}`);
      if (o.simulate) {
        await c.db.close();
        return;
      }
      await logTx(c.db, o.id, "pool_create", "confirmed", r.signature, { pool: pool.pool.toBase58() });
    }

    const view = await fetchPool(c.conn, pool.pool);
    await c.db.query(
      `UPDATE launches SET pool=$2, pool_token_vault=$3, position=$4,
         status = CASE WHEN status='draft' THEN 'live' ELSE status END, updated_at=now() WHERE id=$1`,
      [o.id, pool.pool.toBase58(), view.state.tokenAVault.toBase58(), pool.position.toBase58()]);
    const exempt: [string, string][] = [
      [view.state.tokenAVault.toBase58(), "pool"],
      [vaultAta.toBase58(), vault.toBase58()],
      [getAssociatedTokenAddressSync(mint.publicKey, d.publicKey).toBase58(), d.publicKey.toBase58()],
    ];
    for (const [address, owner] of exempt) {
      await c.db.query(
        `INSERT INTO token_accounts (launch_id, address, owner, state) VALUES ($1,$2,$3,'exempt')
         ON CONFLICT (launch_id, address) DO UPDATE SET state='exempt'`, [o.id, address, owner]);
    }
    print({
      launch: o.id, placeholderMint: mint.publicKey, pool: pool.pool, position: pool.position, vault,
      targetSol: lamportsToSol(target, 4), selloutSol: lamportsToSol(shape.selloutLamports, 4), metadataUri: uri,
      next: `pnpm watcher ${o.id}`,
    });
    await c.db.close();
  });

program.command("status").requiredOption("--launch <id>").action(async (o) => {
  const c = await openCtx();
  await evaluateLaunch(c.db, o.launch);
  const l = await getLaunch(c.db, o.launch);
  const t = await launchTotals(c.db, o.launch);
  const flags = await c.db.query<{ kind: string; n: string }>(
    `SELECT kind, COUNT(*)::text AS n FROM flags WHERE launch_id=$1 AND NOT resolved GROUP BY kind`, [o.launch]);
  print({
    status: l.status, haltedReason: l.halted_reason, deadline: l.deadline,
    raisedSol: lamportsToSol(t.principalLamports), targetSol: lamportsToSol(big(l.target_lamports)),
    buyers: t.buyers, swaps: t.swapCount, expectedWithdrawSol: lamportsToSol(t.expectedWithdrawLamports, 9),
    withdrawnSol: l.withdrawn_lamports ? lamportsToSol(big(l.withdrawn_lamports), 9) : null,
    openFlags: Object.fromEntries(flags.rows.map((f) => [f.kind, Number(f.n)])), refs: refsOf(l),
  });
  await c.db.close();
});

program.command("approve").description("a voter approves a proposal with their own key (or use the Squads app)")
  .requiredOption("--index <n>").requiredOption("--keypair <path>").option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const voter = loadKeypair(o.keypair, "--keypair");
    const ix = multisig.instructions.proposalApprove({
      multisigPda: multisigOf(c.cfg).multisigPda, transactionIndex: BigInt(o.index), member: voter.publicKey,
    });
    const r = await submit(c.conn, voter, [ix], [], { simulateOnly: !!o.simulate });
    print({ approved: o.index, by: voter.publicKey, signature: r.signature, simulated: r.simulated });
    await c.db.close();
  });

// ------------------------------------------------------------------ settlement

program.command("settle:propose").description("reconcile against the pool, then propose the multisig withdrawal")
  .requiredOption("--launch <id>").option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    await evaluateLaunch(c.db, o.launch);
    const l = await getLaunch(c.db, o.launch);
    if (!["target_reached", "expired"].includes(l.status)) {
      throw new Error(`launch is '${l.status}'; withdrawal needs target_reached or expired`);
    }
    const { multisigPda, vault } = multisigOf(c.cfg);
    const w = await positionWithdrawable(c.conn, new PublicKey(l.pool), new PublicKey(l.position));
    const rec = await reconcile(c.db, o.launch, "pre_withdrawal", w.totalLamports);
    if (!rec.ok) throw new Error(`HALTED: ${rec.reason}`);
    const instructions = await withdrawInstructions(c.conn, {
      vault, pool: new PublicKey(l.pool), positionNft: new PublicKey(l.position_nft),
      minLamports: (w.liquidityLamports * 999n) / 1000n,
    });
    const index = await nextTransactionIndex(c.conn, multisigPda);
    const r = await proposeWithAltFallback(c, { index, instructions, memo: `withdraw ${o.launch}`, signers: [vault], simulateOnly: !!o.simulate });
    if (!o.simulate) {
      await setRefs(c, o.launch, { withdrawIndex: index.toString(), withdrawAlt: r.alt ?? null });
      await logTx(c.db, o.launch, "withdraw_propose", "confirmed", r.signature, { index: index.toString(), expectLamports: w.totalLamports.toString() });
    }
    print({
      proposal: index, expectSol: lamportsToSol(w.totalLamports, 9), reconciliation: rec, signature: r.signature,
      next: "voters approve, then: op execute --launch <id> --what settle",
    });
    await c.db.close();
  });

program.command("launch:propose").description("success path: propose create + buy of the whole pump.fun curve from the vault")
  .requiredOption("--launch <id>")
  .option("--coin-name <name>", "default: the throw's name").option("--coin-symbol <symbol>", "default: the throw's ticker")
  .option("--coin-uri <uri>", "default: the metadata this site serves for the throw (name, description, image, links)")
  .action(async (o) => {
    const c = await openCtx();
    const l = await getLaunch(c.db, o.launch);
    o.coinName ??= l.name;
    o.coinSymbol ??= l.symbol;
    o.coinUri ??= `${c.cfg.PUBLIC_BASE_URL}/api/launches/${o.launch}/coin.json`;
    if (!["target_reached", "withdrawn"].includes(l.status)) throw new Error(`launch is '${l.status}'; needs target_reached or withdrawn`);
    const { multisigPda, vault } = multisigOf(c.cfg);
    const quote = await fetchPumpQuote(c.conn);
    const maxCost = quote.totalCostLamports + feeLamports(quote.totalCostLamports, 100n);
    const index = await nextTransactionIndex(c.conn, multisigPda);
    // The coin's mint is this proposal's ephemeral signer: its address is fixed the moment the proposal exists.
    const mint = ephemeralSignerPda(multisigPda, index, 0);
    const instructions = await launchInstructions({
      quote, mint, vault, name: o.coinName, symbol: o.coinSymbol, uri: o.coinUri, maxCostLamports: maxCost,
    });
    const r = await proposeWithAltFallback(c, {
      index, instructions, ephemeralSigners: 1, memo: `pump launch ${o.launch}`, signers: [vault, mint], forceAlt: true,
    });
    await c.db.query(`UPDATE launches SET real_mint=$2, real_name=$3, real_symbol=$4, updated_at=now() WHERE id=$1`,
      [o.launch, mint.toBase58(), o.coinName, o.coinSymbol]);
    await setRefs(c, o.launch, { launchIndex: index.toString(), launchAlt: r.alt ?? null, launchMaxCost: maxCost.toString() });
    await logTx(c.db, o.launch, "launch_propose", "confirmed", r.signature, { index: index.toString(), mint: mint.toBase58() });
    print({
      proposal: index, realMint: mint, quotedCostSol: lamportsToSol(quote.totalCostLamports, 6), maxCostSol: lamportsToSol(maxCost, 6),
      next: "voters approve, then: op execute --launch <id> --what launch (or both)",
    });
    await c.db.close();
  });

program.command("execute").description("execute approved multisig proposals: the withdrawal, the pump.fun launch, or both in one bundle")
  .requiredOption("--launch <id>").requiredOption("--what <settle|launch|both>").option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const l = await getLaunch(c.db, o.launch);
    if (l.status === "halted") throw new Error(`launch is halted: ${l.halted_reason}`);
    const refs = refsOf(l);
    const what = String(o.what);
    if (!["settle", "launch", "both"].includes(what)) throw new Error("--what must be settle, launch or both");
    const wantSettle = what !== "launch";
    const wantLaunch = what !== "settle";
    const indices: bigint[] = [];
    if (wantSettle) {
      if (!refs.withdrawIndex) throw new Error("no withdrawal proposal; run settle:propose first");
      indices.push(BigInt(refs.withdrawIndex));
    }
    if (wantLaunch) {
      if (!refs.launchIndex) throw new Error("no launch proposal; run launch:propose first");
      if (what === "launch" && l.status !== "withdrawn") {
        throw new Error(`launch is '${l.status}'; withdraw and reconcile first, or use --what both`);
      }
      if (what === "both" && !["target_reached", "withdrawn"].includes(l.status)) throw new Error(`launch is '${l.status}'`);
      const quote = await fetchPumpQuote(c.conn);
      if (quote.totalCostLamports > BigInt(refs.launchMaxCost)) {
        throw new Error("pump.fun's price for the curve now exceeds the approved maximum; propose again");
      }
      const { vault } = multisigOf(c.cfg);
      const incoming = wantSettle && l.withdrawn_lamports === null
        ? (await positionWithdrawable(c.conn, new PublicKey(l.pool), new PublicKey(l.position))).totalLamports : 0n;
      const have = BigInt(await c.conn.getBalance(vault, "confirmed")) + incoming;
      if (have < quote.totalCostLamports + 50_000_000n) {
        throw new Error(`vault would hold ${lamportsToSol(have)} SOL: not enough for the curve (${lamportsToSol(quote.totalCostLamports)} SOL) plus rent`);
      }
      indices.push(BigInt(refs.launchIndex));
    }
    const sigs = await executeVaultTxs(c, indices, !!o.simulate);
    if (o.simulate) {
      console.log("simulation ok; nothing was broadcast");
      await c.db.close();
      return;
    }
    let k = 0;
    if (wantSettle) await afterWithdraw(c, o.launch, sigs[k++]!);
    if (wantLaunch) {
      await afterLaunch(c, o.launch, sigs[k++]!);
      try {
        const quote = await fetchPumpQuote(c.conn);
        const b = bot(c.cfg);
        const fresh = await getLaunch(c.db, o.launch);
        const ix = await migrateInstruction({ global: quote.global, mint: new PublicKey(fresh.real_mint), payer: b.publicKey });
        const r = await submit(c.conn, b, [ix], [], { cuLimit: 600_000, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS });
        await logTx(c.db, o.launch, "pump_migrate", "confirmed", r.signature, {});
        console.log(`migrated to PumpSwap ${explorerTx(r.signature!)}`);
      } catch (e) {
        console.log(`migration not sent (anyone can trigger it later): ${(e as Error).message.split("\n")[0]}`);
      }
    }
    await c.db.close();
  });

program.command("launch:abort").description("target reached but the pump.fun launch cannot be completed: switch to refunding every buyer")
  .requiredOption("--launch <id>").requiredOption("--reason <text>", "shown on the public status page")
  .action(async (o) => {
    const c = await openCtx();
    const r = await abortLaunch(c.db, o.launch, o.reason);
    print({
      launch: o.launch, status: (await getLaunch(c.db, o.launch)).status, refundsFunded: r.refundsFunded,
      next: r.refundsFunded === null ? "op settle:propose --launch <id>" : r.refundsFunded ? "op payout:build --launch <id> --kind refund" : "HALTED: top up the reserve; refunds are not fully funded",
    });
    await c.db.close();
  });

// ------------------------------------------------------------------ payouts

program.command("payout:build").description("build a payout manifest from the ledger")
  .requiredOption("--launch <id>").requiredOption("--kind <refund|airdrop|surplus>")
  .option("--surplus <sol>", "SOL to return, for --kind surplus")
  .action(async (o) => {
    const c = await openCtx();
    const run = o.kind === "refund" ? await buildRefundRun(c.db, o.launch, c.cfg.REFUND_CHUNK_SIZE)
      : o.kind === "airdrop" ? await buildAirdropRun(c.db, o.launch, c.cfg.AIRDROP_CHUNK_SIZE)
      : o.kind === "surplus" ? await buildSurplusRun(c.db, o.launch, solToLamports(o.surplus ?? "0"), c.cfg.REFUND_CHUNK_SIZE)
      : null;
    if (!run) throw new Error("--kind must be refund, airdrop or surplus");
    print({
      run: run.id, kind: run.kind, asset: run.asset, items: run.itemCount, chunks: run.chunkCount, total: run.totalAmount,
      manifestHash: run.manifestHash, next: `op payout:propose --run ${run.id}`,
    });
    await c.db.close();
  });

async function tokenAssetOf(c: Ctx, asset: string): Promise<TokenAsset | undefined> {
  if (asset === "SOL") return undefined;
  const mint = new PublicKey(asset);
  const info = await c.conn.getParsedAccountInfo(mint, "confirmed");
  if (!info.value) throw new Error(`mint ${asset} not found`);
  const parsed = (info.value.data as { parsed?: { info?: { decimals?: number } } }).parsed;
  if (parsed?.info?.decimals === undefined) throw new Error(`could not read decimals of mint ${asset}`);
  return { mint, program: info.value.owner, decimals: parsed.info.decimals };
}

program.command("payout:propose").description("put a manifest on chain as one multisig batch proposal (resumable)")
  .requiredOption("--run <id>").option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const run = await getRun(c.db, Number(o.run));
    const batchIndex = await proposePayoutBatch(c.db, squadsCtx(c), run, await tokenAssetOf(c, run.asset), { simulateOnly: !!o.simulate });
    if (!o.simulate) {
      await markProposed(c.db, run.id, { batchIndex: batchIndex.toString(), multisig: multisigOf(c.cfg).multisigPda.toBase58() });
    }
    print({
      run: run.id, batchProposal: batchIndex, manifestHash: run.manifestHash, simulated: !!o.simulate,
      next: `voters approve proposal ${batchIndex}, then: op payout:run --run ${run.id}`,
    });
    await c.db.close();
  });

program.command("payout:run").description("execute an approved payout; safe to re-run or resume after a crash")
  .requiredOption("--run <id>")
  .action(async (o) => {
    const c = await openCtx();
    const p = await runPayout(c.db, Number(o.run), new SquadsPayoutExecutor(squadsCtx(c)));
    await finishIfDone(c.db, await getRun(c.db, Number(o.run)));
    print(p);
    await c.db.close();
  });

program.command("payout:export").description("print a manifest as CSV").requiredOption("--run <id>").action(async (o) => {
  const c = await openCtx();
  console.log("seq,wallet,amount");
  for (const it of await runItems(c.db, Number(o.run))) console.log(`${it.seq},${it.wallet},${it.amount}`);
  await c.db.close();
});

program.command("ledger").description("per-wallet ledger").requiredOption("--launch <id>").action(async (o) => {
  const c = await openCtx();
  print(await walletLedger(c.db, o.launch));
  await c.db.close();
});

program.command("thaw").description("thaw holder accounts once the pool has no liquidity, so they can close them and reclaim rent")
  .requiredOption("--launch <id>").option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const l = await getLaunch(c.db, o.launch);
    if (l.withdrawn_lamports === null) throw new Error("liquidity has not been withdrawn; thawing now would let holders sell");
    const fz: Signer = freezer(c.cfg);
    const mint = new PublicKey(l.placeholder_mint);
    const rows = await c.db.query<{ address: string }>(
      `SELECT address FROM token_accounts WHERE launch_id=$1 AND state='frozen' ORDER BY address`, [o.launch]);
    for (let i = 0; i < rows.rows.length; i += 10) {
      const batch = rows.rows.slice(i, i + 10).map((r) => r.address);
      const r = await submit(c.conn, fz, batch.map((a) => thawIx(new PublicKey(a), mint, fz.publicKey)), [], {
        simulateOnly: !!o.simulate, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS,
      });
      if (!o.simulate) {
        await c.db.query(`UPDATE token_accounts SET state='thawed', updated_at=now() WHERE launch_id=$1 AND address = ANY($2::text[])`, [o.launch, batch]);
        await logTx(c.db, o.launch, "thaw", "confirmed", r.signature, { accounts: batch });
      }
    }
    console.log(`${o.simulate ? "simulated" : "thawed"} ${rows.rows.length} account(s)`);
    await c.db.close();
  });

program.parseAsync().catch((e) => {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
});
