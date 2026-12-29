# Production image of the server.
# docker build -f .docker/prod/Dockerfile .

# ---------- Build Stage ----------
# On the platform of the machine: what it builds is JavaScript only, the same for all, and
# `prisma generate` fails when arm64 is emulated.
FROM --platform=$BUILDPLATFORM node:26-bookworm-slim AS builder

WORKDIR /app

# Dependencies first, so the layer is reused while the manifests are unchanged.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/client/package.json ./packages/client/
COPY packages/core/package.json ./packages/core/
COPY apps/server/package.json apps/server/prisma.config.ts ./apps/server/
# `postinstall` of the server runs `prisma generate`, which needs the schema.
COPY apps/server/prisma/ ./apps/server/prisma/
# The root has the compiler.
RUN npm ci -w @wirelock/server --include-workspace-root

COPY apps/server/ ./apps/server/
RUN npm run build -w @wirelock/server

# ---------- Production Stage ----------
FROM node:26-bookworm-slim

LABEL org.opencontainers.image.title="WireLock server" \
      org.opencontainers.image.description="Sync server of WireLock, end-to-end encrypted bookmarks and notes" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.vendor="WireCore GmbH"

# Prisma's schema engine (migrate deploy) needs openssl.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8100 \
    CHECKPOINT_DISABLE=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

# Only what runs, without install scripts: the Prisma client is already compiled
# into dist/. The Prisma CLI is a dependency, for the migration at the start.
# Without `optional` and `peer`, npm adds vitest, vite and React, which better-auth
# and Prisma name as optional peers.
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/prisma.config.ts ./apps/server/
RUN npm ci --omit=dev --omit=optional --omit=peer --ignore-scripts -w @wirelock/server \
    && npm cache clean --force

# The scripts for the operator are called from here: `node dist/scripts/...`
WORKDIR /app/apps/server
COPY apps/server/prisma/ ./prisma/
# Fetches the schema engine while still root: `node` cannot write there.
RUN npx prisma version

COPY --from=builder /app/apps/server/dist ./dist
COPY --chmod=755 .docker/prod/docker-entrypoint.sh /app/
# The source can be private to its owner (umask 077).
RUN chmod -R a+rX /app/apps

USER node
EXPOSE 8100

# `/health` has no limit of its own once a database connection is open.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/app/docker-entrypoint.sh"]
