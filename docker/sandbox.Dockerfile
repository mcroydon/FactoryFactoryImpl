# Pre-baked zero-network sandbox image for dogfooding FactoryFactoryImpl (`ffimpl-sandbox:node26`).
#
# Build locally or in CI before running `ffimpl tick`:
#   docker build -f docker/sandbox.Dockerfile -t ffimpl-sandbox:node26 .
#
# Why `/node_modules`?
# At runtime `ffimpl` bind-mounts a clean git clone at `/workspace` with `--network none --read-only`.
# Placing pre-installed dependencies in `/node_modules` (and linking `@ffimpl/*` workspaces back to
# `/workspace/*`) lets Node ESM resolution, TypeScript (`tsc`), and Biome work 100% offline with zero
# host network access and zero writes outside `/workspace` and `/tmp`.

FROM node:26-alpine

RUN apk add --no-cache git ca-certificates python3 \
 && git config --system user.name "Software Factory" \
 && git config --system user.email "ffimpl@example.invalid" \
 && git config --system init.defaultBranch main

WORKDIR /workspace

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY apps/ui/package.json apps/ui/package.json
COPY apps/story/package.json apps/story/package.json

RUN npm ci --ignore-scripts \
 && mv /workspace/node_modules /node_modules \
 && rm -rf /node_modules/@ffimpl \
 && mkdir -p /node_modules/@ffimpl \
 && ln -s /workspace/packages/core /node_modules/@ffimpl/core \
 && ln -s /workspace/packages/plugins /node_modules/@ffimpl/plugins \
 && ln -s /workspace/packages/cli /node_modules/@ffimpl/cli \
 && ln -s /workspace/apps/ui /node_modules/@ffimpl/ui \
 && ln -s /workspace/apps/story /node_modules/@ffimpl/story \
 && ln -s /tmp /node_modules/.vite-temp \
 && ln -s /tmp /node_modules/.vite \
 && rm -rf /workspace/* \
 && chown -R node:node /workspace

ENV PATH="/node_modules/.bin:${PATH}"

USER node
WORKDIR /workspace
