# syntax=docker/dockerfile:1
# One image: the status API, which also serves the built web app from the same origin. Dokploy runs it
# as a Swarm service and updates it start-first, so the new version takes over before the old one stops
# (docs/DOKPLOY.md). The same image runs the watcher when ROLE=watcher.
# Node 26: the version the code and its SDKs are tested on. Node 22 cannot load the pump.fun SDK's ES module build.
FROM node:26-bookworm-slim AS base
RUN npm install -g pnpm@10.11.0 --no-audit --no-fund
WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY backend/package.json backend/
COPY web/package.json web/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY backend backend
COPY web web
RUN pnpm --filter @refund/web build

FROM base AS production-dependencies
RUN pnpm install --frozen-lockfile --prod --filter @refund/backend

FROM node:26-bookworm-slim AS app
WORKDIR /app
# STATIC_DIR is filled at start (deploy/publish-static.mjs); a Dokploy volume there keeps earlier builds' files.
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 WEB_DIST=/app/web/dist STATIC_DIR=/app/static/assets
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=production-dependencies --chown=node:node /app/backend/node_modules ./backend/node_modules
COPY --chown=node:node backend/package.json backend/tsconfig.json ./backend/
COPY --chown=node:node backend/src ./backend/src
COPY --chown=node:node deploy ./deploy
COPY --from=build --chown=node:node /app/web/dist ./web/dist
RUN mkdir -p static/assets && chown -R node:node static
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3 CMD ["node", "deploy/health.mjs"]
CMD ["sh", "deploy/start.sh"]
