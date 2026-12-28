# Image of the provisioner, see docs/provisioner.md
# docker build -f apps/cli/Dockerfile .
FROM node:26-bookworm-slim

LABEL org.opencontainers.image.title="WireLock provisioner" \
      org.opencontainers.image.description="Gives new members of a team its key while nobody else is online" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.vendor="WireCore GmbH"

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/client/package.json ./packages/client/
COPY packages/core/package.json ./packages/core/
COPY apps/cli/package.json ./apps/cli/
RUN npm ci --omit=dev --ignore-scripts -w @wirelock/cli \
    && npm cache clean --force

# Node runs the TypeScript as it is.
COPY packages/client/src/ ./packages/client/src/
COPY packages/core/src/ ./packages/core/src/
COPY apps/cli/src/ ./apps/cli/src/
# The source can be private to its owner (umask 077). A new volume gets the owner and the
# rights of /data.
RUN chmod -R a+rX /app/apps /app/packages \
    && install -d -o node -g node -m 700 /data

USER node
VOLUME /data

ENTRYPOINT ["node", "/app/apps/cli/src/main.ts"]
CMD ["provision", "--key-file", "/data/provisioner.json"]
