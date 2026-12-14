# Boomerang

Token launches that bond on pump.fun, or refund every buyer exactly what they paid.

Buyers buy a locked placeholder token from a Meteora pool. If the pool collects enough SOL to buy the whole pump.fun
bonding curve before the deadline, the platform's treasury wallet creates the real coin, buys the entire curve in one
transaction and airdrops it pro rata. Otherwise every buyer gets back exactly the SOL they paid.

There is no custom on-chain program. Everything is SPL Token, Meteora DAMM v2 and pump.fun, driven by the
scripts in this repository. Funds are held by a **hot wallet** (one key, no multisig): see [Custody](#custody). The user-facing explanation, including the risks, is the `/docs` page of the web app
([web/src/Docs.tsx](web/src/Docs.tsx)).

## Status: read this first

| | |
|---|---|
| Ledger, reconciliation, payout engine, crash recovery | Tested: 108 tests against an embedded Postgres and an integer model of the pool |
| Hot-wallet payouts: signature recorded before sending, never sent twice, two processes cannot both pay | Tested against a stand-in chain (same suite) |
| pump.fun create + buy of the whole curve, sent directly from one wallet | **Simulated against mainnet state, read-only, with a stand-in payer: succeeds, 201,819 compute units, 1,229 bytes for a short name.** Longer names need a lookup table (1,266 bytes without, 649 with), a path that has never run. |
| Self-serve creation: form checks, image storage, the listing checks, the watcher supervisor | Tested (same suite) |
| Self-serve creation transactions (placeholder token, pool + bond) | **Simulated against mainnet state, read-only, with a stand-in payer. Never signed by a wallet, never broadcast.** The listing checks passed on the simulated result. |
| Swap event parser | Tested against Meteora's own encoder |
| pump.fun pricing | Read live from mainnet (read-only): 85.005 SOL curve + fee = 86.07 SOL |
| **Every other transaction-building module** (withdrawal, payouts, freezes, the buy) | **Typechecked against the SDKs only. Never executed on any cluster.** |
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
backend/src/chain     SPL Token, Meteora and pump.fun adapters, hot-wallet sending
backend/src/watcher   records swaps, freezes buyer accounts, sweeps for mismatches
backend/src/operator  the `op` command line
backend/src/api       public read-only API (+ demo data server)
backend/src/sim       simulated pool used by tests and the demo
web/                  status site: home, /explore (every throw, searchable), throw page, buy panel, /launch, /docs
```

## Try it locally (simulated data, touches no chain)

```
pnpm install
pnpm demo        # API on :8787 with eight simulated launches
pnpm web         # site on http://localhost:5173
pnpm test
```

Simulated launches are labelled as such in the UI; explorer links and buying are disabled for them.

## Production setup

1. **Database.** Create a Postgres database and set `DATABASE_URL`. `pnpm op init-db`.
2. **Wallets.** Create two new wallets used for nothing else: a **treasury** and a **freezer**. Set
   `TREASURY_KEYPAIR` and `FREEZER_KEYPAIR` (see [backend/.env.example](backend/.env.example)); each takes the base58
   private key a wallet app exports, a JSON array, or a path to a file. `pnpm op wallets` prints both addresses for
   `TREASURY_PUBKEY` and `FREEZER_PUBKEY`. Fund each with a little SOL for fees.
3. **Where each key lives.** The watcher needs the freezer key. Only the `op` commands need the treasury key; the
   site and the watcher need its address at most. Keep `TREASURY_KEYPAIR` out of the site's environment.
4. **Reserve.** With `CREATOR_BOND=true` each creator posts their throw's reserve. For throws you open yourself, send
   the reserve to the treasury. It must cover Meteora's protocol share of pool fees (20% of the pool fee on everything
   raised, about 0.09 SOL per 86 SOL at 0.5%) plus a cushion for sandwich losses.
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
the treasury, and registers the launch. It is safe to re-run after a failure. The throw runs for
`THROW_DURATION_MINUTES` (one hour) unless you pass `--deadline`.

### Throws opened by creators

With `TREASURY_PUBKEY` and `FREEZER_PUBKEY` set, the site's `/launch` page lets anyone open a throw: name, ticker, image
(stored in the `images` table, not on a pinning service), description, website and X link. The API builds two
transactions (placeholder token; pool with the position owned by the treasury, plus the refund bond), the creator's
wallet signs them, and the API relays only transactions whose message it built itself. A throw is listed only after
it is read back from the chain and passes `throwProblems` in [backend/src/throws/input.ts](backend/src/throws/input.ts):
supply, no mint authority, freeze authority, price range, the whole supply in the pool, and the treasury owning all
liquidity. The creator's own token account is locked like any buyer's. All throws share the one treasury wallet.

### Target reached

```
pnpm op settle --launch sunb                   # reconciles pool vs ledger, withdraws to the treasury, reconciles again
pnpm op launch --launch sunb                   # create + buy the whole curve in one transaction; name, ticker and
                                               # metadata default to the throw's own (/api/launches/sunb/coin.json)
pnpm op payout:build --launch sunb --kind airdrop
pnpm op payout:run --run 1
pnpm op payout:build --launch sunb --kind surplus --surplus <SOL left over>   # optional, then payout:run
pnpm op thaw --launch sunb
```

If the pump.fun purchase cannot be completed (for example its price rose and the raise no
longer covers it; `launch` refuses to spend more than the throw raised plus its reserve): `pnpm op launch:abort --launch sunb --reason "..."`, then follow the refund steps.

### Deadline passed

```
pnpm op settle --launch sunb                   # withdraws, reconciles, checks refunds are fully funded
pnpm op payout:build --launch sunb --kind refund
pnpm op payout:run --run 1
pnpm op thaw --launch sunb
```

## Safety properties

- <a id="custody"></a>**Custody.** SOL is in the pool (position owned by the treasury) or in the treasury wallet. The treasury is a
  hot wallet with a single key: whoever holds `TREASURY_KEYPAIR` can move every unsettled throw's funds, and nothing on
  chain requires a second approval. Protect that key accordingly, and keep it off the public site's server.
- **Reconciliation.** Before any payout, SOL withdrawn must equal buys − sells − Meteora protocol fees within
  2 lamports per swap + 10. For refunds, withdrawn + reserve must also cover every refund. Failure halts the launch.
- **Payouts.** A manifest is hashed and frozen, and each chunk is one transaction signed by the treasury. Nothing on
  chain stops a hot wallet paying twice, so the software keeps that rule: a transaction's signature and expiry are
  stored before it is broadcast, and a chunk is sent again only once the earlier transaction is confirmed failed or has
  expired unseen ([backend/src/chain/attempt.ts](backend/src/chain/attempt.ts)). Two processes cannot both claim a
  chunk. `payout:run` can be killed at any point and re-run; tests crash it at three points and confirm every wallet
  is paid exactly once. The withdrawal and the pump.fun launch are sent under the same rule.
- **Buy/freeze race.** Accounts are frozen as soon as the watcher sees them (account subscription at `processed`
  plus a periodic full sweep). A buy and sell inside one transaction cannot be prevented without a custom program:
  such trades are netted in the ledger and flagged, and sandwich profit taken from a loose-slippage buyer is a real
  loss that the reserve must cover. The site's buy button uses `BUY_SLIPPAGE_BPS` (0.5%) to keep that small.

## Unverified on chain

These follow the SDKs and docs but have not been run:

- Meteora accepting pool creation with a legacy SPL mint that has a freeze authority, and zero-SOL single-sided creation at the range minimum.
- The withdrawal transaction (claim fees, remove all liquidity, unwrap) sent by the treasury, and its size.
- pump.fun `create_v2` + full-curve buy on chain (it simulates cleanly), and the lookup-table path longer names need.
- Hot-wallet payout transactions on chain: sizes at `REFUND_CHUNK_SIZE` and `AIRDROP_CHUNK_SIZE`, and the compute limits.
- The watcher's subscriptions against a real RPC, and how quickly it freezes in practice.
- Self-serve creation with a real wallet: `signTransaction` on the two partially signed transactions, and the relay and confirmation that follow.
- pump.fun and its front ends accepting a metadata link and image served from this site rather than IPFS.
- `signAndSendTransaction` with the buy transaction in real wallets.

## Rehearsal on mainnet

pump.fun's price cannot be scaled down, but most of the flow can be exercised for a few dollars:

1. Run `op wallets`, then `launch:create --simulate`, then for real, with a throwaway symbol and a deadline an hour away.
2. Start the watcher. Buy 0.01 SOL from two wallets through the site. Confirm both appear in the ledger and both accounts get frozen; note how long the freeze takes.
3. Try to sell from a frozen account (it must fail).
4. Let the deadline pass. Run the refund path end to end. Kill `payout:run` midway once and re-run it.
5. Check each wallet received exactly what it paid and the page links every transaction.

Only the pump.fun create-and-buy step remains untested after this; simulate it with `op launch --launch <id> --simulate`
on a real launch before sending.

## Deploying

The public site and API ship as one Docker image and run on Dokploy with start-first (zero-downtime) updates:
see [docs/DOKPLOY.md](docs/DOKPLOY.md). The platform token shown on the site is set with `PLATFORM_TOKEN_MINT` and
`PLATFORM_TOKEN_TICKER`. A launch round is called a **throw** throughout the site.
