#!/bin/sh
# Container entrypoint. Node runs as PID 1 (exec), so it receives SIGTERM and can finish requests in flight.
set -e
export API_PORT="${PORT:-3000}"

if [ "$ROLE" = "watcher" ]; then
  # Records swaps and locks buyer accounts for every throw as it opens (or only LAUNCH_ID, if set). Needs FREEZER_KEYPAIR.
  cd backend
  exec node --import tsx src/watcher/main.ts
fi

if [ "$ROLE" = "settler" ]; then
  # Finishes every throw once it ends: withdraws, then launches and airdrops, or refunds. Needs TREASURY_KEYPAIR.
  cd backend
  exec node --import tsx src/settler/main.ts
fi

# Publish this build's hashed files next to earlier builds', then serve the site and the API.
node deploy/publish-static.mjs
cd backend
if [ "$DEMO_DATA" = "true" ]; then
  # Simulated throws from an in-memory database. Touches no chain and needs no Postgres.
  exec node --import tsx src/api/demo.ts
fi
exec node --import tsx src/api/main.ts
