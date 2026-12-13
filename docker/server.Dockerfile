# Deployable ffimpl Control Plane + Scheduler Server (`ffimpl serve`)
# Build from repository root:
#   docker build -f docker/server.Dockerfile -t ffimpl-server:latest .
#
# Run with a persistent /data volume and your factory repo mounted at /workspace:
#   docker run -p 4310:4310 \
#     -e FFIMPL_UI_TOKEN=change-me-strong-token \
#     -e FFIMPL_WEBHOOK_SECRET=change-me-webhook-secret \
#     -e GITHUB_TOKEN=... \
#     -v "$(pwd):/workspace" \
#     -v ffimpl_data:/data \
#     ffimpl-server:latest

FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY apps/ui/package.json apps/ui/package.json
COPY apps/story/package.json apps/story/package.json

RUN npm ci

COPY packages ./packages
COPY apps/ui ./apps/ui

RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4310
ENV FFIMPL_DATA_DIR=/data

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages

RUN mkdir -p /data /workspace && chown -R node:node /data /workspace
USER node

VOLUME ["/data", "/workspace"]
EXPOSE 4310

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4310/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/packages/cli/dist/cli.js", "serve", "/workspace", "--host", "0.0.0.0", "--port", "4310", "--data-dir", "/data"]
