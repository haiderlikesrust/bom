# Deploy useboomerang.fun on Dokploy (zero-downtime updates)

The app is one Docker image (the [`Dockerfile`](../Dockerfile) at the repo root): a Node server that serves the web
app and the status API from the same origin. Dokploy runs it as a Docker Swarm **Application**:

| Dokploy service | What it is | Holds |
|---|---|---|
| **Application** `boomerang` | This repository, built from the `Dockerfile`. Traefik sends `useboomerang.fun` to it on port 3000. | No keys. It only reads the ledger and builds unsigned buy transactions. |
| **Database** `boomerang-db` | PostgreSQL 17. Not needed while `DEMO_DATA=true`. | The ledger: throws, swaps, flags, reconciliations, payouts |
| **Application** `boomerang-watcher` (later, one for all throws) | The same image with `ROLE=watcher`. No domain. | The freeze-authority key, which can only lock and unlock placeholder accounts |

The operator CLI (`pnpm op ...`) is not deployed. It runs on a machine you control, against the same `DATABASE_URL`,
and it is the only thing that needs the treasury wallet's private key (`TREASURY_KEYPAIR`). That wallet is a hot
wallet with a single key and it holds every throw's funds, so keep the key off the public site's application: the site
and the watcher work with its address alone.

## What happens on an update

1. **Build.** Dokploy builds the new image while the old version keeps serving. If the build fails, nothing changes.
2. **Start first.** Swarm starts the new container next to the old one. The server is stateless and the schema changes
   are additive, so both can run against the same database for a moment.
3. **Health.** Traffic moves only after `/api/health` answers 200 (the server is up and the database answers).
4. **Hand-over.** Swarm then stops the old container. On `SIGTERM` it finishes the requests in flight (8 seconds at
   most) and exits.
5. **Open pages keep working.** Scripts and styles are named by content hash and kept on a shared volume, so a page
   opened before the update can still load its code from the new server.
6. **Rollback.** If the new version does not become healthy within a minute, Swarm puts the previous one back.

## Set up

1. **Application.**
   - **Create Service → Application**, name it `boomerang`.
   - In **General**, set the provider to GitHub (`haiderlikesrust/bom`, branch `master`).
   - **Build Type** `Dockerfile`, **Dockerfile Path** `Dockerfile`, **Docker Context Path** `.`.
2. **Environment.** Paste [`deploy/dokploy.env.example`](../deploy/dokploy.env.example). For the first deploy keep
   `DEMO_DATA=true`: the site shows simulated throws, labelled as such, with buying switched off. These are runtime
   variables; never put secrets in **Build-time Arguments**.
3. **Domain.** In **Domains**, add `useboomerang.fun` with path `/`, container port **3000**, HTTPS with Let's
   Encrypt. Point the domain's DNS `A` record at the server first, or the certificate request fails.
4. **Zero-downtime settings.** In **Advanced → Cluster Settings**:
   - **Replicas:** `1`.
   - **Swarm Settings → Update Config:**
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "rollback", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Swarm Settings → Rollback Config:**
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "pause", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Health Check:** the same check that is built into the image. Paste it anyway, so an update never starts without one:
     ```json
     { "Test": ["CMD", "node", "deploy/health.mjs"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 60000000000, "Retries": 3 }
     ```
   - Durations are in nanoseconds (5000000000 = 5 s).
5. **Shared static files.** In **Advanced → Volumes**, add a **Volume Mount** with volume name `boomerang-static` and
   mount path `/app/static`. Without it updates still do not go down; someone who opened a page just before an update
   may need to refresh.
6. **Deploy.** Click **Deploy** and follow the build log. Then open `https://useboomerang.fun/api/health`: it should
   show `"ok": true`.
7. **Optional:** turn on **Autodeploy** so every push to `master` deploys the same way.

## Check an update yourself

Leave this running while you click **Deploy**. It should print only `200`:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://useboomerang.fun/api/health; sleep 0.5; done
```

## Go live (real throws instead of the demo)

1. **Database.** **Create Service → Database → PostgreSQL**, name `boomerang-db`, image `postgres:17`, a long password.
   Copy its **Internal Connection URL** into the application's `DATABASE_URL`. Add a backup destination and schedule in
   its **Backups** tab and test one restore: this database is the ledger refunds are paid from.
2. Set `RPC_URL` to a paid mainnet RPC, `DEMO_DATA=false`, and the platform token variables if you have them. Redeploy.
3. Create two new wallets used for nothing else, a **treasury** and a **freezer**. The treasury is a hot wallet: it
   owns every throw's liquidity and pays every refund and airdrop, so whoever holds its key holds the funds. On the
   machine you will run the operator commands from, point `backend/.env` at the same database (use the database's
   external connection, ideally over a tunnel), set `TREASURY_KEYPAIR` and `FREEZER_KEYPAIR`, and run
   `pnpm op wallets` to print both addresses. Then follow the README's small-value rehearsal.
4. **Watcher**: create a second Application `boomerang-watcher` from the same repository and Dockerfile, with no
   domain, and the environment `ROLE=watcher`, `CLUSTER`, `DATABASE_URL`, `RPC_URL` and `FREEZER_KEYPAIR` (the
   freezer wallet's private key: the base58 string a wallet app exports, or a JSON array). It follows every throw by itself, starting within seconds of one being listed, so it must
   be running **before** the launch page is switched on: without it nothing is recorded and no account is locked.
   In production it refuses to start, with a message in its logs, until `DATABASE_URL` and `FREEZER_KEYPAIR` are both
   set; a variable left blank counts as not set.
   Give it the same Update Config; two watchers overlapping for a few seconds is safe, because ledger writes are
   idempotent and an account can only be frozen once.
5. **Launch page**: set `TREASURY_PUBKEY` and `FREEZER_PUBKEY` (addresses, not keys) on the site application and
   redeploy. Creators can then open throws at `/launch`. Each throw runs for `THROW_DURATION_MINUTES` (60); afterwards
   someone runs `pnpm op settle` and then the launch or the refunds (README, "Running a launch"). Do not put
   `TREASURY_KEYPAIR` on the site application: the public server never needs it.

## Rules that keep updates seamless

- **Database changes must be additive.** Add tables and columns; do not rename or drop them in the same release as the
  code that stops using them. After a rollback, the previous version runs against the new schema.
- **Changing settings needs a redeploy.** Settings are read when the server starts.
- **The static volume outlives versions.** Never point two different apps at `boomerang-static`.

Reference: [Dokploy zero downtime](https://docs.dokploy.com/docs/core/applications/zero-downtime),
[Dokploy advanced settings](https://docs.dokploy.com/docs/core/applications/advanced).
