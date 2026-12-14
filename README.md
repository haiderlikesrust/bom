# Boomerang

Token launches that bond on pump.fun, or refund every buyer exactly what they paid.

Buyers buy a locked placeholder token from a Meteora pool. If the pool collects enough SOL to buy the whole pump.fun
bonding curve before the deadline, a multisig creates the real coin, buys the entire curve in one transaction and airdrops
it pro rata. Otherwise every buyer gets back exactly the SOL they paid.

There is no custom on-chain program. Everything is SPL Token, Meteora DAMM v2, pump.fun and Squads v4, driven by the
scripts in this repository. The user-facing explanation, including the risks, is the `/docs` page of the web app
([web/src/Docs.tsx](web/src/Docs.tsx)).

## Status: read this first

| | |
|---|---|
| Ledger, reconciliation, payout engine, crash recovery | Tested: 81 tests against an embedded Postgres and an integer model of the pool |
| Self-serve creation: form checks, image storage, the listing checks, the watcher supervisor | Tested (same suite) |
| Self-serve creation transactions (placeholder token, pool + bond) | **Simulated against mainnet state, read-only, with a stand-in payer. Never signed by a wallet, never broadcast.** The listing checks passed on the simulated result. |
| Swap event parser | Tested against Meteora's own encoder |
| pump.fun pricing | Read live from mainnet (read-only): 85.005 SOL curve + fee = 86.07 SOL |
| **Every other transaction-building module** (withdrawal, pump.fun launch, payouts, freezes, the buy) | **Typechecked against the SDKs only. Never executed on any cluster.** |
| Buy button with a real wallet | Not exercised |

Do not run a public launch on this until you have done the [small-value rehearsal](#rehearsal-on-mainnet) below. The
points most likely to need adjusting are listed under [Unverified on chain](#unverified-on-chain).

## Layout

```
backend/src/core      curve maths, config, failpoints
backend/src/db        schema and Postgres / PGlite access
backend/src/ledger    swap ledger, flags, reconciliation
backend/src/payout    manifests and the idempotent payout engine
backend/src/flows     launch state machine
backend/src/chain     SPL Token, Meteora, pump.fun, Squads, Jito adapters
backend/src/watcher   records swaps, freezes buyer accounts, sweeps for mismatches
backend/src/operator  the `op` command line
backend/src/api       public read-only API (+ demo data server)
backend/src/sim       simulated pool used by tests and the demo
web/                  status site: home, /explore (every throw, searchable), throw page, buy panel, /launch, /docs
```

## Try it locally (simulated data, touches no chain)

```
pnpm install
pnpm demo        # API on :8787 with three simulated launches
pnpm web         # site on http://localhost:5173
pnpm test
```

Simulated launches are labelled as such in the UI; explorer links and buying are disabled for them.

## Production setup

1. **Database.** Create a Postgres database and set `DATABASE_URL`. `pnpm op init-db`.
2. **Keys.** Generate three keypairs outside the repo and point `DEPLOYER_KEYPAIR`, `FREEZER_KEYPAIR`, `BOT_KEYPAIR` at
   them (see [backend/.env.example](backend/.env.example)). None of them can move presale funds alone. The freezer and
   bot keys live on the server; fund each with a little SOL for fees.
3. **Multisig.** The voters are your signers' own wallets (hardware wallets recommended):
   `pnpm op multisig:create --voters A,B,C --threshold 2`. The tool refuses a threshold below 2 and gives the bot
   propose/execute rights only. Put the printed address in `MULTISIG`.
4. **Reserve.** Send the operator reserve to the vault address. It must cover Meteora's protocol share of pool fees
   (20% of the pool fee on everything raised, about 0.09 SOL per 86 SOL at 0.5%) plus a cushion for sandwich losses.
5. **Hosting.** Serve `web/` (`pnpm --filter @refund/web build`) and proxy `/api` to `pnpm api` on one origin; set
   `PUBLIC_BASE_URL` to it before creating a launch.

Every state-changing `op` command takes `--simulate`: it builds the transaction and simulates it against live state
without broadcasting.

## Running a launch

```
pnpm op quote                                  # live pump.fun price and the resulting target
pnpm watcher                                   # follows every throw; keep it running
pnpm op launch:create --id sunb --name "Sunbird" --symbol SUNB --reserve 3   # or let creators use /launch
pnpm api                                       # public status API
pnpm op status --launch sunb
```

`launch:create` mints the placeholder (fixed supply, mint authority removed, freeze authority = freezer key, name
`LOCKED THROW - SUNB`), creates the single-sided Meteora pool shaped like pump.fun's curve with the position owned by
the vault, and registers the launch. It is safe to re-run after a failure. The throw runs for
`THROW_DURATION_MINUTES` (one hour) unless you pass `--deadline`.

### Throws opened by creators

With `MULTISIG` and `FREEZER_PUBKEY` set, the site's `/launch` page lets anyone open a throw: name, ticker, image
(stored in the `images` table, not on a pinning service), description, website and X link. The API builds two
transactions (placeholder token; pool with the position owned by the vault, plus the refund bond), the creator's
wallet signs them, and the API relays only transactions whose message it built itself. A throw is listed only after
it is read back from the chain and passes `throwProblems` in [backend/src/throws/input.ts](backend/src/throws/input.ts):
supply, no mint authority, freeze authority, price range, the whole supply in the pool, and the vault owning all
liquidity. The creator's own token account is locked like any buyer's. All throws share the one multisig vault.

### Target reached

```
pnpm op settle:propose --launch sunb           # reconciles pool vs ledger, proposes the withdrawal
pnpm op launch:propose --launch sunb           # name, ticker and metadata default to the throw's own (/api/launches/sunb/coin.json)
# signers approve both proposals in the Squads app (or: pnpm op approve --index N --keypair ...)
pnpm op execute --launch sunb --what both      # one Jito bundle: withdraw, then create + buy the whole curve
pnpm op payout:build --launch sunb --kind airdrop
pnpm op payout:propose --run 1                 # signers approve the batch
pnpm op payout:run --run 1
pnpm op payout:build --launch sunb --kind surplus --surplus <SOL left over>   # optional, same propose/run steps
pnpm op thaw --launch sunb
```

If the pump.fun purchase cannot be completed (for example its price rose above the approved maximum and the raise no
longer covers it): `pnpm op launch:abort --launch sunb --reason "..."`, then follow the refund steps.

### Deadline passed

```
pnpm op settle:propose --launch sunb
pnpm op execute --launch sunb --what settle    # withdraws, reconciles, checks refunds are fully funded
pnpm op payout:build --launch sunb --kind refund
pnpm op payout:propose --run 1
pnpm op payout:run --run 1
pnpm op thaw --launch sunb
```

## Safety properties

- **Custody.** SOL is in the pool (position owned by the vault) or in the vault. Moving it needs the multisig threshold.
- **Reconciliation.** Before any payout, SOL withdrawn must equal buys − sells − Meteora protocol fees within
  2 lamports per swap + 10. For refunds, withdrawn + reserve must also cover every refund. Failure halts the launch.
- **Payouts.** A manifest is hashed and frozen; the signers approve it as one Squads batch. The batch program executes
  each transaction at most once and in order. The engine checks chain state before every send and records intent
  before sending, so `payout:run` can be killed at any point and re-run. Tests crash it at three points and confirm
  every wallet is paid exactly once.
- **Buy/freeze race.** Accounts are frozen as soon as the watcher sees them (account subscription at `processed`
  plus a periodic full sweep). A buy and sell inside one transaction cannot be prevented without a custom program:
  such trades are netted in the ledger and flagged, and sandwich profit taken from a loose-slippage buyer is a real
  loss that the reserve must cover. The site's buy button uses `BUY_SLIPPAGE_BPS` (0.5%) to keep that small.

## Unverified on chain

These follow the SDKs and docs but have not been run:

- Meteora accepting pool creation with a legacy SPL mint that has a freeze authority, and zero-SOL single-sided creation at the range minimum.
- The withdrawal instruction set (claim fees, remove all liquidity, unwrap) executing inside a Squads vault transaction, and its size.
- pump.fun `create_v2` + full-curve buy from a Squads vault with the mint as an ephemeral signer; whether the vault as creator and buyer avoids the same-block fee; compute budget.
- Squads batch creation and execution with a propose/execute-only member.
- Jito bundle submission and the tip placement.
- The watcher's subscriptions against a real RPC, and how quickly it freezes in practice.
- Self-serve creation with a real wallet: `signTransaction` on the two partially signed transactions, and the relay and confirmation that follow.
- pump.fun and its front ends accepting a metadata link and image served from this site rather than IPFS.
- `signAndSendTransaction` with the buy transaction in real wallets.

## Rehearsal on mainnet

pump.fun's price cannot be scaled down, but most of the flow can be exercised for a few dollars:

1. Run `multisig:create`, then `launch:create --simulate`, then for real, with a throwaway symbol and a deadline an hour away.
2. Start the watcher. Buy 0.01 SOL from two wallets through the site. Confirm both appear in the ledger and both accounts get frozen; note how long the freeze takes.
3. Try to sell from a frozen account (it must fail).
4. Let the deadline pass. Run the refund path end to end. Kill `payout:run` midway once and re-run it.
5. Check each wallet received exactly what it paid and the page links every transaction.

Only the pump.fun create-and-buy step remains untested after this; simulate it with `execute --what both --simulate`
on a real launch before signing.

## Deploying

The public site and API ship as one Docker image and run on Dokploy with start-first (zero-downtime) updates:
see [docs/DOKPLOY.md](docs/DOKPLOY.md). The platform token shown on the site is set with `PLATFORM_TOKEN_MINT` and
`PLATFORM_TOKEN_TICKER`. A launch round is called a **throw** throughout the site.
