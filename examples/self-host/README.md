# Self-Hosting Dogfood Factory

The live self-hosting factory configuration for `FactoryFactoryImpl` lives directly at the repository root:

- **[`factory.yml`](../../factory.yml)** — declarative dogfood pipeline (`docker` zero-network sandbox, `coding-agent` tool-loop worker, Biome lint + TypeScript build/test + policy guardrails + `llm-judge` independent gate, Draft PR target, and GitHub Pages `http-health` probe)
- **[`docker/sandbox.Dockerfile`](../../docker/sandbox.Dockerfile)** — pre-baked Node 26 offline sandbox image (`ffimpl-sandbox:node26`) so `--network none --read-only` containers can run `npm run build && npm test && npm run lint` without internet access
- **[`.github/workflows/factory-dogfood.yml`](../../.github/workflows/factory-dogfood.yml)** — manual `workflow_dispatch` GitHub Actions runner

## Quick Local Dogfood Flow

```bash
# 1. Check repository readiness (should hit L5)
npm run ffimpl -- readiness .

# 2. Build the offline zero-network sandbox image
docker build -f docker/sandbox.Dockerfile -t ffimpl-sandbox:node26 .

# 3. Phase 1: Read-only backlog scout preview (no writes)
ANTHROPIC_API_KEY=... npm run ffimpl -- scout --dry-run

# 4. Phase 2: Process one authorized `factory:ready` issue into a Draft PR + cassette
GITHUB_TOKEN=... ANTHROPIC_API_KEY=... npm run ffimpl -- tick --issue GH-1 --record-cassette

# 5. Inspect runs, diffs, readiness, and replay cassettes locally
npm run ffimpl -- ui
```
