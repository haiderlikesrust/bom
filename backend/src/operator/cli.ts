import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, type Signer } from "@solana/web3.js";
import { Command } from "commander";
import { HotWalletPayoutExecutor, chunkInstructions, type TokenAsset } from "../chain/hotPayout";
import { createPresalePool, fetchPool, PLACEHOLDER_DECIMALS, positionWithdrawable, withdrawInstructions } from "../chain/meteora";
import { fetchPumpQuote, launchInstructions, migrateInstruction, presaleTargetLamports } from "../chain/pump";
import { buildTx, simulate, submit } from "../chain/send";
import { placeholderMintInstructions, thawIx } from "../chain/token";
import { explorerTx } from "../core/config";
import { feeLamports, lamportsToSol, poolShape } from "../core/curve";
import { big } from "../db/db";
import { abortLaunch, buildAirdropRun, buildRefundRun, buildSurplusRun, evaluateLaunch, finishIfDone, markProposed } from "../flows/flows";
import { getLaunch, launchTotals, logTx, walletLedger } from "../ledger/ledger";
import { reconcile } from "../ledger/reconcile";
import { runPayout } from "../payout/engine";
import { getRun, runItems } from "../payout/manifest";
import { deployer, freezer, openCtx, print, solToLamports, stableKeypair, treasury, type Ctx } from "./context";
import { afterLaunch, afterWithdraw, refsOf, sendOnce } from "./treasuryOps";

const program = new Command().name("op").description("Boomerang launch operator");
const SIM = "build and simulate against live state without broadcasting";

/** The treasury key, after checking it is the wallet that owns this throw's funds. */
function treasuryFor(c: Ctx, l: Record<string, any>): Keypair {
  const t = treasury(c.cfg);
  if (l.treasury !== t.publicKey.toBase58()) {
    throw new Error(`TREASURY_KEYPAIR is ${t.publicKey.toBase58()}, but this throw's funds belong to ${l.treasury}`);
  }
  return t;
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

program.command("wallets").description("print the treasury and freezer addresses (for TREASURY_PUBKEY and FREEZER_PUBKEY) and the treasury's balance")
  .action(async () => {
    const c = await openCtx();
    const t = treasury(c.cfg).publicKey;
    const fz = c.cfg.FREEZER_KEYPAIR?.trim() ? freezer(c.cfg).publicKey : null;
    print({
      TREASURY_PUBKEY: t, FREEZER_PUBKEY: fz ?? "FREEZER_KEYPAIR is not set here",
      treasurySol: lamportsToSol(BigInt(await c.conn.getBalance(t, "confirmed")), 4),
    });
    await c.db.close();
  });

program.command("launch:create").description("create the placeholder token and the single-sided Meteora pool, and register the launch")
  .requiredOption("--id <slug>").requiredOption("--name <name>").requiredOption("--symbol <symbol>")
  .option("--deadline <iso>", "ISO 8601 deadline; by default the standard throw length from now")
  .option("--reserve <sol>", "operator reserve already in the treasury for this throw", "0")
  .option("--fixed-costs <sol>", "launch-time rent and tips")
  .option("--margin-bps <bps>", "margin on the curve cost")
  .option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const d = deployer(c.cfg);
    const owner = treasury(c.cfg).publicKey;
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
        `INSERT INTO launches (id, name, symbol, cluster, status, placeholder_mint, treasury, freezer, deadline,
           target_lamports, sellout_lamports, pool_fee_bps, reserve_lamports, position_nft)
         VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING`,
        [o.id, o.name, symbol, c.cfg.CLUSTER, mint.publicKey.toBase58(), owner.toBase58(), fz.toBase58(),
          deadline.toISOString(), target.toString(), shape.selloutLamports.toString(), c.cfg.POOL_FEE_BPS,
          solToLamports(o.reserve).toString(), positionNft.publicKey.toBase58()]);
    }

    const ownerAta = getAssociatedTokenAddressSync(mint.publicKey, owner, true);
    if (!(await c.conn.getAccountInfo(mint.publicKey))) {
      const ixs = await placeholderMintInstructions(c.conn, {
        mint, deployer: d.publicKey, freezer: fz, metadataAuthority: owner,
        name: `LOCKED THROW - ${symbol}`.slice(0, 32), symbol: `${symbol}-LOCK`.slice(0, 10), uri,
        supply: shape.placeholderAmount, decimals: PLACEHOLDER_DECIMALS,
      });
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(d.publicKey, ownerAta, owner, mint.publicKey));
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
      deployer: d.publicKey, owner, placeholderMint: mint.publicKey, shape, feeBps: c.cfg.POOL_FEE_BPS, positionNft,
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
      [ownerAta.toBase58(), owner.toBase58()],
      [getAssociatedTokenAddressSync(mint.publicKey, d.publicKey).toBase58(), d.publicKey.toBase58()],
    ];
    for (const [address, owner] of exempt) {
      await c.db.query(
        `INSERT INTO token_accounts (launch_id, address, owner, state) VALUES ($1,$2,$3,'exempt')
         ON CONFLICT (launch_id, address) DO UPDATE SET state='exempt'`, [o.id, address, owner]);
    }
    print({
      launch: o.id, placeholderMint: mint.publicKey, pool: pool.pool, position: pool.position, treasury: owner,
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

// ------------------------------------------------------------------ settlement

program.command("settle").description("after a throw ends: reconcile against the pool, withdraw everything to the treasury, reconcile again")
  .requiredOption("--launch <id>").option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    await evaluateLaunch(c.db, o.launch);
    const l = await getLaunch(c.db, o.launch);
    if (l.status === "halted") throw new Error(`launch is halted: ${l.halted_reason}`);
    if (l.withdrawn_lamports !== null) {
      console.log("already withdrawn; nothing to do");
      await c.db.close();
      return;
    }
    if (!["target_reached", "expired"].includes(l.status)) {
      throw new Error(`launch is '${l.status}'; withdrawal needs target_reached or expired`);
    }
    const t = treasuryFor(c, l);
    const signature = await sendOnce(c, o.launch, "withdrawTx", async () => {
      const w = await positionWithdrawable(c.conn, new PublicKey(l.pool), new PublicKey(l.position));
      const rec = await reconcile(c.db, o.launch, "pre_withdrawal", w.totalLamports);
      if (!rec.ok) throw new Error(`HALTED: ${rec.reason}`);
      console.log(`pool holds ${lamportsToSol(w.totalLamports, 9)} SOL for the treasury; ledger agrees (diff ${rec.diffLamports} lamports)`);
      return {
        cuLimit: 400_000,
        instructions: await withdrawInstructions(c.conn, {
          owner: t.publicKey, pool: new PublicKey(l.pool), positionNft: new PublicKey(l.position_nft),
          minLamports: (w.liquidityLamports * 999n) / 1000n,
        }),
      };
    }, !!o.simulate);
    if (!signature) {
      console.log("simulation ok; nothing was broadcast");
      await c.db.close();
      return;
    }
    await afterWithdraw(c, o.launch, signature);
    const now = await getLaunch(c.db, o.launch);
    print({
      status: now.status, withdrawnSol: lamportsToSol(big(now.withdrawn_lamports), 9),
      next: now.status === "withdrawn" ? "op launch --launch <id>" : "op payout:build --launch <id> --kind refund",
    });
    await c.db.close();
  });

program.command("launch").description("success path: create the real coin on pump.fun and buy its whole curve from the treasury, in one transaction")
  .requiredOption("--launch <id>")
  .option("--coin-name <name>", "default: the throw's name").option("--coin-symbol <symbol>", "default: the throw's ticker")
  .option("--coin-uri <uri>", "default: the metadata this site serves for the throw (name, description, image, links)")
  .option("--simulate", SIM)
  .action(async (o) => {
    const c = await openCtx();
    const l = await getLaunch(c.db, o.launch);
    if (l.status === "halted") throw new Error(`launch is halted: ${l.halted_reason}`);
    const name = o.coinName ?? l.name;
    const symbol = o.coinSymbol ?? l.symbol;
    const uri = o.coinUri ?? `${c.cfg.PUBLIC_BASE_URL}/api/launches/${o.launch}/coin.json`;
    if (!l.launch_signature) {
      if (l.status !== "withdrawn") throw new Error(`launch is '${l.status}'; run settle first (it must be 'withdrawn')`);
      const t = treasuryFor(c, l);
      const signature = await sendOnce(c, o.launch, "launchTx", async () => {
        const quote = await fetchPumpQuote(c.conn);
        // The treasury holds other throws' SOL too. This throw may only spend what it raised plus its own reserve.
        const budget = big(l.withdrawn_lamports) + big(l.reserve_lamports);
        const rent = 30_000_000n;
        if (quote.totalCostLamports + rent > budget) {
          throw new Error(
            `pump.fun's price for the curve is ${lamportsToSol(quote.totalCostLamports, 4)} SOL, more than the ${lamportsToSol(budget, 4)} SOL this throw has; ` +
            `refund it instead: op launch:abort --launch ${o.launch} --reason "..."`);
        }
        const have = BigInt(await c.conn.getBalance(t.publicKey, "confirmed"));
        if (have < quote.totalCostLamports + rent) throw new Error(`the treasury holds ${lamportsToSol(have)} SOL: not enough for the curve plus rent`);
        const withSlack = quote.totalCostLamports + feeLamports(quote.totalCostLamports, 100n);
        const maxCost = withSlack < budget - rent ? withSlack : budget - rent;
        // A new address for every attempt: an attempt that did not land never created its coin.
        const mint = Keypair.generate();
        return {
          cuLimit: 600_000, signers: [mint],
          instructions: await launchInstructions({ quote, mint: mint.publicKey, owner: t.publicKey, name, symbol, uri, maxCostLamports: maxCost }),
          beforeSend: async () => {
            await c.db.query(`UPDATE launches SET real_mint=$2, real_name=$3, real_symbol=$4, updated_at=now() WHERE id=$1`,
              [o.launch, mint.publicKey.toBase58(), name, symbol]);
          },
        };
      }, !!o.simulate);
      if (!signature) {
        console.log("simulation ok; nothing was broadcast");
        await c.db.close();
        return;
      }
      await afterLaunch(c, o.launch, signature);
    }
    try {
      const quote = await fetchPumpQuote(c.conn);
      const fresh = await getLaunch(c.db, o.launch);
      const t = treasuryFor(c, fresh);
      const ix = await migrateInstruction({ global: quote.global, mint: new PublicKey(fresh.real_mint), payer: t.publicKey });
      const r = await submit(c.conn, t, [ix], [], { cuLimit: 600_000, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS, simulateOnly: !!o.simulate });
      if (!o.simulate) await logTx(c.db, o.launch, "pump_migrate", "confirmed", r.signature, {});
      console.log(o.simulate ? "migration simulated ok" : `migrated to PumpSwap ${explorerTx(r.signature!)}`);
    } catch (e) {
      console.log(`migration not sent (anyone can trigger it later): ${(e as Error).message.split("\n")[0]}`);
    }
    print({ status: (await getLaunch(c.db, o.launch)).status, next: "op payout:build --launch <id> --kind airdrop" });
    await c.db.close();
  });

program.command("launch:abort").description("target reached but the pump.fun launch cannot be completed: switch to refunding every buyer")
  .requiredOption("--launch <id>").requiredOption("--reason <text>", "shown on the public status page")
  .action(async (o) => {
    const c = await openCtx();
    const r = await abortLaunch(c.db, o.launch, o.reason);
    print({
      launch: o.launch, status: (await getLaunch(c.db, o.launch)).status, refundsFunded: r.refundsFunded,
      next: r.refundsFunded === null ? "op settle --launch <id>" : r.refundsFunded ? "op payout:build --launch <id> --kind refund" : "HALTED: top up the reserve; refunds are not fully funded",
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
      manifestHash: run.manifestHash, next: `op payout:run --run ${run.id} --simulate, then without --simulate`,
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

program.command("payout:run").description("pay a manifest from the treasury; safe to re-run or resume after a crash")
  .requiredOption("--run <id>").option("--simulate", "build and simulate the first unpaid chunk without broadcasting")
  .action(async (o) => {
    const c = await openCtx();
    const run = await getRun(c.db, Number(o.run));
    const t = treasuryFor(c, await getLaunch(c.db, run.launchId));
    const token = await tokenAssetOf(c, run.asset);
    if (o.simulate) {
      const next = await c.db.query<{ chunk_index: number }>(
        `SELECT chunk_index FROM payout_chunks WHERE run_id=$1 AND status <> 'confirmed' ORDER BY chunk_index LIMIT 1`, [run.id]);
      if (!next.rows.length) console.log("every chunk is already paid");
      else {
        const items = await runItems(c.db, run.id, Number(next.rows[0]!.chunk_index));
        const built = await buildTx(c.conn, t.publicKey, chunkInstructions(t.publicKey, items, token), [t], { cuLimit: token ? 100_000 * items.length : 5_000 + 500 * items.length });
        const sim = await simulate(c.conn, built.tx);
        print({ run: run.id, chunk: next.rows[0]!.chunk_index, items: items.length, unitsConsumed: sim.unitsConsumed, simulated: true });
      }
      await c.db.close();
      return;
    }
    // With a hot wallet there is nobody else to approve: running the payout releases it.
    await markProposed(c.db, run.id, { treasury: t.publicKey.toBase58() });
    const p = await runPayout(c.db, run.id, new HotWalletPayoutExecutor(
      { db: c.db, conn: c.conn, treasury: t, priorityMicroLamports: c.cfg.PRIORITY_FEE_MICROLAMPORTS }, token));
    await finishIfDone(c.db, await getRun(c.db, run.id));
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
