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
npx ffimpl plan                     # preview claimable & dependency-deferred issues
npx ffimpl tick                     # claim 1 issue → sandbox → gates → Draft PR
npx ffimpl merge <pr|issue>         # ready & merge PR, then run post_merge checks on main
npx ffimpl probe                    # run outer-loop probes on main & auto-file regressions
npx ffimpl scout --dry-run          # read-only discovery: propose next issues from ROADMAP/code/traces
npx ffimpl watch --interval 60 --probe-interval 300 --scout-on-idle   # full closed-loop daemon
npx ffimpl watch --no-draft --auto-merge --scout-mode auto            # supervised runtime overrides (never weakens trust.*)
npx ffimpl ui                       # local Control Plane UI (Kanban board, git diffs, approvals, replay & benchmarks)
npx ffimpl serve --host 0.0.0.0 --auth-token "$FFIMPL_UI_TOKEN" --webhook-secret "$FFIMPL_WEBHOOK_SECRET" --data-dir /data
                                    # deployable server (Web UI + Auth + HMAC webhooks + Watch scheduler + /healthz)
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

# 4. Try CDK-style TypeScript config (compiles to the exact same IR!)
npm run ffimpl -- plan examples/cdk-example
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

## Monorepo Layout

- `packages/core` — Browser- & Node-safe engine, Zod/JSON Schema IR, implicit graph builder, tracker-agnostic issue dependency queues, `merge` / `post_merge` orchestration, CloudEvents bus, plugin interfaces, and virtual in-memory plugins.
- `packages/plugins` — Real local `git` / `git worktree` / container-native shallow `clone`, hardened `docker` / rootless `podman` / macOS `apple-container` sandboxes, `backlog.jsonl`, GitHub Issues (`Depends on #N`) & Linear (`blocks` relations), shell & live LLM/CLI workers (`claude-code`, `codex`, `gemini-cli`, `pi`) + **ACP** (`acp`, `opencode`, `goose`, `copilot`, `cursor`, `gemini-acp`), shell/holdout/policy/human gates, local releases & GitHub PR targets (deploy + ready/merge), health probes, SQLite state, and stdio JSON-RPC 2.0 plugin bridge.
- `packages/cli` — `ffimpl` CLI (`init`, `import`, `doctor`, `plan`, `run`, `tick`, `watch`, `probe`, `scout`, `bench`, `merge`, `post-merge`, `approve`, `graph`, `status`, `ui`, `serve`, `schema`).
- `apps/ui` — React/Vite Control Plane UI (Kanban board, Approval Inbox, Git Diff Viewer, Stage Waterfall Replay, Blueprint, Benchmarks, Doctor & Config) compiled directly into `@ffimpl/cli`.
- `apps/story` — Interactive side-by-side web story powered live by `@ffimpl/core`.
- `docker/` — Hardened `agent.Dockerfile` (containerized CLI workers) and `server.Dockerfile` + `compose.server.yml` (non-root deployable `ffimpl serve` server with `/data` volume and `/healthz`).
- `schema/factory.schema.json` — Generated JSON Schema (Draft 2020-12) for editor autocomplete.

## Security & Public GitHub Repositories

Most production factories were built first for private enterprise repos. When pointing `ffimpl` at a **public GitHub repository**, declare an explicit `trust:` boundary (also enforced with secure defaults whenever `github-issues` or GitHub `/approve` is used):

```yaml
trust:
  authorized_actors: [your-github-handle]         # Strict allowlist for triggers & /approve
  allowed_associations: [OWNER, MEMBER, COLLABORATOR]
  issue_policy: authorized-only                   # authorized-only | locked-only | labeled-by-authorized
  require_approver_match: true                    # Ignore /approve from untrusted commenters
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true                            # Strip GITHUB_TOKEN & *_SECRET from gates/workers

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

Additional built-in hardening:
- **Ephemeral git auth:** `GitHubRepoPlugin` passes HTTPS tokens transiently via `git -c http.<origin>.extraheader=...` on `clone`/`fetch`/`push` only — tokens are never written to `.git/config`.
- **Host credential scrubbing & hardened container sandboxes:** Non-container shell gates/workers strip `GITHUB_TOKEN`, `*_API_KEY`, `*_SECRET`, and `*_TOKEN` by default; `sandbox: docker | podman | apple-container` (`node:26-alpine`, plus optional `workspace_mode: clone` for self-contained `.git` inside `/workspace`) runs shell gates, hidden `holdout-suite` checks, and `local-health` probes in isolated containers/microVMs (`--network none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit 128 --memory 1g` on Docker/Podman, plus optional containerized CLI workers via `sandbox.agent_image` and an ephemeral host-side LLM egress proxy).
- **Safe outputs backstop & supervised overrides:** Keep `target.draft: true`, `auto_merge: false`, `scout.mode: propose`, a fine-grained token without `workflows: write`, and GitHub branch protection on `main`. When supervising locally, tune runtime behavior without editing `factory.yml` via `--auto-merge` / `--no-auto-merge`, `--draft` / `--no-draft`, `--reconcile-merges` / `--no-reconcile-merges`, `--scout-mode`, `--no-scout-on-idle`, `--scout-cooldown`, `--max-cost`, `--max-daily-cost`, `--concurrency`, `--issue`, `--model` / `--worker-model`, and `--keep-sandbox` (CLI overrides never relax `trust.*`).

## Hosting the Interactive Story

`apps/story` bundles `@ffimpl/core` directly into static HTML/JS/CSS with zero backend required (`base: "./"` in `vite.config.ts`), so it deploys cleanly anywhere static files are served:

- **GitHub Pages (included):** Enable **Settings → Pages → Source: GitHub Actions** and push to `main`. `.github/workflows/deploy-pages.yml` builds and publishes `apps/story/dist` automatically.
- **Cloudflare Workers Static Assets (optional):** Deploy `apps/story/dist` with Wrangler if you later want custom edge headers, PR preview URLs, or a backend Worker API.

## Roadmap & Known Shortcomings

See [ROADMAP.md](./ROADMAP.md) for honest current limitations (including host vs. containerized worker boundaries and single-host `file`/`sqlite` state) alongside remaining planned work on strict egress firewalls, cloud microVM sandboxes, multi-host Postgres state stores, and deterministic cassette replay (`ffimpl replay`).

## License

MIT — see [LICENSE](./LICENSE).
