# FactoryFactoryImpl

A **first-principles, tool-agnostic software factory** built to help engineers understand how modern autonomous software factories ("neo-factories") work from the ground up — and how every primitive evolves directly from classic DevOps.

> [!WARNING]
> **Early development — not suitable for production use.**
> `FactoryFactoryImpl` (`ffimpl`, `v0.x`) is an experimental reference implementation built for learning, prototyping, and isolated testing. Schemas, plugin APIs, and sandboxing guarantees are still evolving. Do not run it against production repositories or unattended production deployments; see [ROADMAP.md](./ROADMAP.md) for known limitations.

**Live Interactive Story & Playground:** [https://mcroydon.github.io/FactoryFactoryImpl/](https://mcroydon.github.io/FactoryFactoryImpl/) — explore the interactive architecture comparator, edit `factory.yml` live with shareable permalinks, inject chaos faults, and run `@ffimpl/core` directly in your browser with zero setup.

## Core Idea

```text
factory.yml  (declarative, diffable, 90% of use cases)  ──┐
factory.ts   (optional CDK-style defineFactory(...))    ──┼──▶ Canonical JSON IR ──▶ Engine (plan / run / state / CloudEvents) ──▶ Plugins
OFS repo     (Open Factory Spec `factory.yaml` import)  ──┘
```

- **Terraform-inspired architecture without HCL lock-in:** strict separation between Core Engine (`plan`, `run`, implicit DAG, budgets, state) and pluggable Providers (`backlog`, `repo`, `sandbox`, `worker`, `gate`, `target`, `probe`).
- **Open standards reused:** JSON Schema (Draft 2020-12), Linux Foundation AAIF **`AGENTS.md`** & **`SKILL.md`**, **MCP** (agent ↔ tools), **ACP** (Agent Client Protocol — factory ↔ agent), CNCF **CloudEvents 1.0**, **OpenTelemetry GenAI** attributes, Graphviz **DOT** export, and stdio **JSON-RPC 2.0** external plugins.
- **Local-first & zero API keys required:** runs real `git`, real `git worktree` sandboxes, real `backlog.jsonl` ledgers, real `node --test` CI gates, real hidden holdout suites, and real `./releases/` snapshots out of the box — with drop-in plugins for GitHub Issues, OpenAI/Anthropic/Gemini APIs, HTTP health probes, or any out-of-process RPC plugin.
- **One engine everywhere:** `@ffimpl/core` runs identically in the CLI *and* live inside the browser for the interactive side-by-side story.

## Quickstart

### Bootstrap in Any Repo via npm

```bash
npm install -D @ffimpl/cli
npx ffimpl init --template github   # or `npx ffimpl init` for local-only mode
npx ffimpl doctor                   # verify git, Docker, credentials, and CLI tools
npx ffimpl readiness --fix          # score repo Agent Readiness (8 pillars × L1–L5) & scaffold missing baseline docs
npx ffimpl readiness --format badge --out readiness.svg             # generate shields.io-style SVG readiness badge
npx ffimpl readiness --repos ./api,./web --format html --out heatmap.html  # multi-repo executive readiness heatmap
npx ffimpl spec rfc.md --dispatch   # slice a Markdown RFC into a dependency-ordered task DAG & create backlog issues
npx ffimpl plan                     # preview claimable & dependency-deferred issues
npx ffimpl tick --record-cassette   # claim 1 issue → sandbox → gates → Draft PR (+ save replay cassette)
npx ffimpl replay .factory/cassettes/<id>.json --re-evaluate-gates  # offline deterministic replay & $0 gate regression check
npx ffimpl export --target github-actions --out .github/workflows/factory.yml  # transpile to GHA / compose / temporal / cloudflare-workflows
npx ffimpl conformance local-git --kind repo --format markdown      # verify contract & security invariants for any built-in/ESM/RPC plugin
npx ffimpl merge <pr|issue>         # ready & merge PR, then run post_merge checks on main
npx ffimpl probe                    # run outer-loop probes on main & auto-file regressions
npx ffimpl scout --dry-run          # read-only discovery: propose next issues from ROADMAP/code/traces
npx ffimpl watch --interval 60 --probe-interval 300 --scout-on-idle   # full closed-loop daemon
npx ffimpl watch --no-draft --auto-merge --scout-mode auto            # supervised runtime overrides (never weakens trust.*)
npx ffimpl ui                       # local Control Plane UI (Kanban, Diffs + browser-verify screenshots, Approvals, Cassettes Regression Matrix & Benchmarks)
npx ffimpl serve --factories ./repo-a,./repo-b --host 0.0.0.0 --auth-token "$FFIMPL_UI_TOKEN" --webhook-secret "$FFIMPL_WEBHOOK_SECRET" --data-dir /data
                                    # deployable multi-repo server (Web UI + Auth + HMAC webhooks + Watch + /healthz)
npx ffimpl bench --compare claude-code,opencode --format markdown   # replay SHA-pinned OFS benchmark suite across harnesses/models
```

### Build & Explore This Monorepo

```bash
npm install
npm run build
npm test
```

### Run the Interactive Side-by-Side Web Story

Try the hosted version directly at **[mcroydon.github.io/FactoryFactoryImpl](https://mcroydon.github.io/FactoryFactoryImpl/)**, or run it locally:

```bash
npm run story:dev
```

Open the local URL to step through the full story arc (`00 Foundations` + interactive architecture comparator → `01–06` live editable `factory.yml` playground + chaos toggles → `07 DevOps Bridge` summary → Bonus `08–11`).

### Run the CLI Against Real Local Chapters

```bash
# 1. Preview plan & resolved plugins (zero mutations)
npm run ffimpl -- plan examples/01-workshop

# 2. Export implicit topology graph (Mermaid or Graphviz DOT)
npm run ffimpl -- graph examples/06-closed-loop --format dot

# 3. Execute a chapter locally (real git worktrees, tests, holdouts, releases)
npm run ffimpl -- run examples/03-verification-loop

# 4. Try CDK-style TypeScript config (compiles to the exact same IR — requires --trust-config!)
npm run ffimpl -- plan examples/cdk-example --trust-config
```

## The Growing Factory Story (`examples/`)

| Chapter | Folder | What Grows in `factory.yml` | DevOps → Neo-Factory Bridge |
| :--- | :--- | :--- | :--- |
| **01** | `examples/01-workshop` | `backlog`, `repo`, `shell` worker/gate, `local-release` | Classic DevOps baseline (zero AI yet) |
| **02** | `examples/02-first-apprentice` | `+ sandbox: git-worktree`, `+ coding-agent`, `AGENTS.md` | Git branching → isolated agent sandboxes + harness context |
| **03** | `examples/03-verification-loop` | `+ on_fail: { goto, max_retries, feedback }` | CI gate → bounded inner self-healing feedback sensor |
| **04** | `examples/04-holdouts-and-gates` | `+ holdout-suite`, `+ policy`, `+ human (required/auto)` | Policy-as-code → guardrails, hidden evals & L4↔L5 lever |
| **05** | `examples/05-assembly-line` | `+ concurrency: 2`, `+ teams`, `SKILL.md`, MCP tools, `catalog-info.yaml` | Backstage IDP catalog → agent semantic map + specialist fleet |
| **06** | `examples/06-closed-loop` | `+ budgets`, `+ probes (open-issue)`, swappable plugins | Observability alerts → self-healing backlog feedback loop |
| **07** | Web Story (`07 DevOps Bridge`) | Synthesis & Autonomy Ladder | Summary of how all classic DevOps primitives evolved |
| **Bonus 08** | `examples/08-github-and-llms` | `github-issues`, `github` repo, `github-pr`, Claude/OpenAI/Codex | Real GitHub PR workflow with live LLMs or CLI coding agents |
| **Bonus 09** | `examples/09-linear-docker-mcp` | `linear`, `sandbox: docker`, `mcp_servers`, `agent_loop: tool-loop` | Symphony/Minions stack: Linear + Docker + real stdio MCP loop |
| **Bonus 10** | `examples/10-dark-factory-twins` | `twins:`, `llm-judge`, async `ffimpl approve`, OTLP traces | StrongDM Dark Factory: Digital Twins + probabilistic satisfaction |
| **Bonus 11** | `examples/11-external-plugins` | `plugins:` (`module:` ESM/npm + `command:` Python JSON-RPC 2.0) | Extending any of the 7 primitives without modifying core |
| **Bonus CDK** | `examples/cdk-example` | `factory.ts` (`defineFactory(...)`) | CDK-style TypeScript authoring compiling to the same IR |
| **Self-Host** | `factory.yml` (repo root) | Pre-baked offline Docker sandbox, `authorized_actors`, Biome + `llm-judge`, Draft PRs, `http-health` probe | Dogfooding `ffimpl` on `FactoryFactoryImpl` itself (`.github/workflows/factory-dogfood.yml`) |

## Monorepo Layout

- `packages/core` — Browser- & Node-safe engine, Zod/JSON Schema IR, implicit graph builder, tracker-agnostic issue dependency queues, `merge` / `post_merge` orchestration, CloudEvents bus with W3C `traceparent` OTel stitching, Agent Readiness scorer (badges/PR deltas/org heatmaps), Spec-to-Fleet DAG planner, plugin interfaces, and virtual in-memory plugins.
- `packages/plugins` — Real local `git` / `git worktree` / container-native shallow `clone`, hardened `docker` / rootless `podman` / macOS `apple-container` sandboxes, `backlog.jsonl`, GitHub Issues (`Depends on #N`) & Linear (`blocks` relations + `AgentSession` / `AgentActivity` live streaming), shell & live LLM/CLI workers (`claude-code`, `codex`, `gemini-cli`, `pi`) + **ACP** (`acp`, `agy`, `opencode`, `goose`, `copilot`, `cursor`, `gemini-acp`), shell/holdout/`browser-verify`/policy/human gates, local releases & GitHub PR targets (deploy + ready/merge), health probes, File/SQLite/Postgres/HTTP state parity, and stdio JSON-RPC 2.0 plugin bridge.
- `packages/cli` — `ffimpl` CLI (`init`, `import`, `doctor`, `readiness`, `spec`, `plan`, `run`, `tick`, `watch`, `replay`, `export`, `conformance`, `probe`, `scout`, `bench`, `merge`, `post-merge`, `approve`, `graph`, `status`, `ui`, `serve`, `schema`).
- `apps/ui` — React/Vite Control Plane UI (Kanban board, Approval Inbox, Workstreams Spec-to-Fleet DAG Planner, Git Diff + `browser-verify` Visual Gallery, Stage Waterfall Replay, Cassettes & Gate Regression Matrix, Blueprint, Benchmarks, Doctor & Readiness) compiled directly into `@ffimpl/cli`.
- `apps/story` — Interactive side-by-side web story powered live by `@ffimpl/core`.
- `docker/` — Hardened `sandbox.Dockerfile` (pre-baked offline Node 26 dogfood sandbox), `agent.Dockerfile` (containerized CLI workers), and `server.Dockerfile` + `compose.server.yml` (non-root deployable `ffimpl serve` server with `/data` volume and `/healthz`).
- `schema/factory.schema.json` — Generated JSON Schema (Draft 2020-12) for editor autocomplete.

## Security & Public GitHub Repositories

Most production factories were built first for private enterprise repos. When pointing `ffimpl` at a **public GitHub repository**, declare an explicit `trust:` boundary (also enforced with secure defaults whenever `github-issues` or GitHub `/approve` is used):

```yaml
trust:
  authorized_actors: [your-github-handle]         # Strict allowlist for triggers, /approve & Control Plane mutations
  readonly_actors: [teammate-handle]              # Optional read-only Control Plane viewers (no mutations)
  allowed_associations: [OWNER, MEMBER, COLLABORATOR]
  issue_policy: authorized-only                   # authorized-only | locked-only | labeled-by-authorized
  require_approver_match: true                    # Ignore /approve from untrusted commenters
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true                            # Allowlist-scrub host secrets from gates/workers/MCP/ACP/twins

budgets:
  max_cost_usd_per_run: 5.00                      # Hard per-run USD circuit breaker (uses exact CLI cost when reported)
  max_cost_usd_per_day: 15.00                     # Rolling 24-hour USD cap across `run` / `watch`
  max_consecutive_failures: 3                     # Auto-pause `watch` after N consecutive failures
  max_wall_time_ms: 900000                        # Hard wall-clock cap per run
  max_files_changed: 25                           # Max distinct modified files per issue

merge_policy:
  reconcile_on_run: true                          # Land approved `in_review` PRs on `run` / `watch`
  require_approval: true                          # Authorized PR review, `/approve`, or `ffimpl approve`
  require_checks: true
  merge_method: squash
```

Additional built-in hardening (see [SECURITY.md](./SECURITY.md) for full threat model & reporting policy):
- **Ephemeral env-based git auth & redaction:** `GitHubRepoPlugin` passes HTTPS tokens via `GIT_CONFIG_COUNT` environment variables (never CLI `argv` or `.git/config`) and redacts tokens, auth headers, and URL credentials from errors, telemetry, `/api/doctor`, and GitHub comments.
- **Allowlist host credential scrubbing & hardened zero-network container sandboxes:** Non-container workers, gates, MCP servers, ACP workers, and twins receive only a minimal OS allowlist of host env vars by default. `sandbox: docker | podman | apple-container` runs gates, holdouts, probes, and containerized stdio MCP tool loops non-root (`--user`), offline (`--network none`), read-only (`--read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit 128 --memory 1g`), with secret-free `-e KEY` argv and `.git` metadata stored outside the container mount (`worktree` or `--separate-git-dir` `clone`) and masked read-only. Containerized CLI workers (`sandbox.agent_image`) on `docker`/`podman` stay on `--network none` and reach allowlisted LLM APIs exclusively via a bind-mounted host Unix domain socket (`/run/ffimpl-llm.sock`) + ephemeral bearer-protected LLM egress proxy (with scoped TCP bridge fallback for `apple-container`).
- **Fail-closed Control Plane & config execution:** `ffimpl serve` refuses non-loopback binds without auth (`--auth-token`, pinned `--trust-proxy <cloudflare|tailscale|oauth2-proxy|header:<name>>` + `--trusted-proxies`, or GitHub OAuth; optional Cloudflare Access RS256 JWKS verification via `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`), enforces per-session CSRF + security headers + login/webhook rate limits + persistent session revocation, and gates dangerous operations behind explicit opt-in flags (`--trust-config` for JS/TS configs & external plugins, `--allow-host-bench`, `--allow-autonomy-override`, `--allow-anonymous-read`).
- **Safe outputs backstop & supervised overrides:** Keep `target.draft: true`, `auto_merge: false`, `scout.mode: propose`, a fine-grained token without `workflows: write`, and GitHub branch protection on `main`. When supervising locally, tune runtime behavior without editing `factory.yml` via `--auto-merge` / `--no-auto-merge`, `--draft` / `--no-draft`, `--reconcile-merges` / `--no-reconcile-merges`, `--scout-mode`, `--no-scout-on-idle`, `--scout-cooldown`, `--max-cost`, `--max-daily-cost`, `--concurrency`, `--issue`, `--model` / `--worker-model`, and `--keep-sandbox` (CLI overrides never relax `trust.*`).

## Hosting the Interactive Story

`apps/story` bundles `@ffimpl/core` directly into static HTML/JS/CSS with zero backend required (`base: "./"` in `vite.config.ts`), so it deploys cleanly anywhere static files are served:

- **GitHub Pages (included):** Enable **Settings → Pages → Source: GitHub Actions** and push to `main`. `.github/workflows/deploy-pages.yml` builds and publishes `apps/story/dist` automatically.
- **Cloudflare Workers Static Assets (optional):** Deploy `apps/story/dist` with Wrangler if you later want custom edge headers, PR preview URLs, or a backend Worker API.

## Roadmap & Known Shortcomings

See [ROADMAP.md](./ROADMAP.md) for honest current limitations (including host vs. containerized worker boundaries) alongside completed `v0.4.0` capabilities (Unix-socket `--network none` LLM egress proxy, containerized MCP, `ffimpl replay`, `ffimpl export`, `ffimpl conformance`, and self-hosting dogfooding) and next steps.

## License

MIT — see [LICENSE](./LICENSE).
