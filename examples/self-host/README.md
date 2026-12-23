# Self-Hosting Dogfood Factory

`FactoryFactoryImpl` ships two complementary self-hosting configurations:

- **[`factory.yml`](../../factory.yml)** *(CI / Headless API)* — repo-root dogfood pipeline using **Claude Opus 5.6** (`anthropic/claude-opus-5-6`, `reasoning_effort: high`) for both `coding-agent` (`tool-loop`) and `llm-judge`, with `--network none --read-only` Docker sandboxing (`ffimpl-sandbox:node26`), Draft PR target, and GitHub Pages `http-health` probe. Executed by [`.github/workflows/factory-dogfood.yml`](../../.github/workflows/factory-dogfood.yml).
- **[`factory.local.yml`](./factory.local.yml)** *(Local Mac · Antigravity CLI)* — uses your signed-in local **`agy`** CLI over native **ACP** (`agy acp`) with **Gemini Neon (High)** (`gemini-4-neon-high`) as coder and **Claude Opus 5.5 (High)** (`claude-opus-5-5-high`) as independent reviewer—zero extra API keys required—while Biome lint and build/test gates still execute inside `--network none --read-only` Docker.
- **[`docker/sandbox.Dockerfile`](../../docker/sandbox.Dockerfile)** — pre-baked Node 26 offline sandbox image (`ffimpl-sandbox:node26`) so `--network none --read-only` containers can run `npm run lint && npm run build && npm test` without internet access.

## Quick Local Dogfood Flow (Antigravity `agy` + Gemini Neon High)

```bash
# 1. Check repository readiness (96/100 · L5 Autonomous Ready)
npm run ffimpl -- readiness .

# 2. Build the offline zero-network sandbox image
docker build -f docker/sandbox.Dockerfile -t ffimpl-sandbox:node26 .

# 3. Verify local tooling (`gh`, `docker`, `agy`)
npm run ffimpl -- doctor examples/self-host/factory.local.yml

# 4. Phase 1: Read-only backlog scout preview (zero writes)
npm run ffimpl -- scout examples/self-host/factory.local.yml --dry-run

# 5. Phase 2: Process one authorized `factory:ready` issue into a Draft PR + cassette
npm run ffimpl -- tick examples/self-host/factory.local.yml --issue GH-1 --record-cassette

# 6. Inspect runs, diffs, readiness, and replay cassettes locally
npm run ffimpl -- ui
```
