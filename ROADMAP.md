# Roadmap & Known Shortcomings

`FactoryFactoryImpl` (`ffimpl`) is a working reference engine and CLI (`v0.x`), currently being dogfooded on real repositories. This document tracks honest **known limitations today** alongside the **planned next steps**—especially around stronger OS/container sandboxing for unattended and public-repo factories.

---

## Known Shortcomings Today

1. **`sandbox: git-worktree` is branch isolation, not an OS sandbox.**
   - Git worktrees isolate `main` and concurrent worker filesystems, and `ffimpl` scrubs host secrets (`GITHUB_TOKEN`, `*_SECRET`, `*_API_KEY`) from child processes, omits `Bash` from default `claude-code`/`pi` tool permissions, and mediates ACP `fs/*` + `session/request_permission` callbacks in flight (enforcing `deny_paths`, path confinement, and `readOnly` scout mode).
   - However, non-Docker shell gates, holdout scripts, and host-executed CLI/ACP agent binaries still run under your local OS user with normal host filesystem and network visibility (and ACP `fs/*` delegation is cooperative, not a kernel sandbox).
2. **CLI agent harnesses default to host execution unless `sandbox.agent_image` is configured.**
   - With `sandbox: { plugin: docker | podman | apple-container, image: node:26-alpine }`, shell gates, shell workers, `command-agent`, and hidden `holdout-suite` scripts all run inside isolated containers (`docker`/`podman` with `--network none --read-only --cap-drop=ALL`, or macOS Virtualization.framework microVMs via `apple-container`).
   - To run `claude-code`, `codex`, or `gemini-cli` inside containers too, build `docker/agent.Dockerfile` (`docker build -f docker/agent.Dockerfile -t ffimpl-agent:node26 .`), set `sandbox.agent_image: ffimpl-agent:node26`, and export your provider API key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`) on the host so `ffimpl` can route calls through its ephemeral host-side LLM egress proxy. (Subscription-only `claude login` OAuth sessions still require host execution or an API key.)
3. **Host-side `git worktree` `.git` pointer inside containers (mitigated via `workspace_mode: clone`).**
   - Default `git worktree` workspaces point back to the parent repo's `.git/worktrees/<id>` path on the host; set `sandbox.workspace_mode: clone` to create a self-contained shallow clone inside the mounted workspace so `git` commands inside containers work cleanly with zero host `.git` references.
4. **JSON file state store (`.factory/state.json`) is the default; SQLite is single-host.**
   - `FileStateStore` uses atomic rename + in-process locking, and `state: { backend: sqlite }` (`SqliteStateStore` via Node's built-in `node:sqlite` in WAL mode) adds ACID multi-process leases and indexed run history on a single host. Distributed multi-host runners will still need a shared Postgres/network state adapter.
5. **Merge conflicts on overlapping lines still escalate to retry/operator.**
   - `GitHubRepoPlugin` and `GitHubPullRequestTargetPlugin` automatically rebase stale branches (`auto_rebase: true`) and retry HTTP 409 via GitHub `update-branch`, but true same-line merge conflicts abort cleanly and surface the conflicting files.
6. **Server deployments require auth + HTTPS termination, and `scout (mode: auto)` requires human-curated north-star docs.**
   - `ffimpl ui` binds to `127.0.0.1` by default (zero-friction local mode) and disables interactive mutations on non-loopback hosts unless `--auth-token`, `--trust-proxy` (Cloudflare Access / Tailscale), or GitHub OAuth (`GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`, mapped onto `trust.authorized_actors`) is configured via `ffimpl serve`. Always terminate TLS in front of `ffimpl serve` on public networks.
   - `scout` in `mode: auto` slices work directly from `ROADMAP.md` / traces bounded by `max_open_proposals`, `cooldown_minutes`, and `budgets.max_cost_usd_per_day`, so keeping `ROADMAP.md` concrete and protected in `trust.deny_paths` is essential to prevent scope drift.

---

## Planned Work

### 1. Thorough Container / VM Sandboxing (Priority #1)
Progress made:
- [x] **Hardened Docker runner:** `--network none`, `--read-only` rootfs, `--tmpfs /tmp`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit 128`, `--memory 1g`, `--cpus 2`.
- [x] **Containerized hidden holdouts:** `HoldoutSuiteGatePlugin` now executes inside Docker with `/workspace:ro` and `/holdouts:ro` read-only mounts and zero network.
- [x] **Containerized CLI workers + Host-Side LLM Egress Proxy:** `docker/agent.Dockerfile` + `sandbox.agent_image` + `llm-proxy.ts` (ephemeral 256-bit single-run token, strict `/anthropic/*`, `/openai/*`, `/gemini/*` allowlist so containers never hold raw API keys).
- [x] **Symlink escape guard:** `LocalGitRepoPlugin.applyChanges` validates `realpath` / `lstat` before writing any file change.
- [x] **Shallow-clone / container-native `.git` handling (`sandbox.workspace_mode: clone`):** Self-contained shallow clones inside `/workspace` so `git` commands run cleanly inside containers without referencing host `.git/worktrees/*` paths, fetching results back on merge.
- [x] **Pluggable local container/VM sandbox backends:** First-class `docker`, rootless `podman`, and macOS `apple-container` (`container` CLI / Virtualization.framework) backends with optional `sandbox.runtime_bin`.

Remaining sandbox work:
- [ ] **Containerized MCP tool loops & strict egress firewall:** Enforce container-side network rules (iptables / sidecar proxy) so containerized CLI agents using `bridge` can reach *only* the host LLM proxy and nothing else on the LAN or internet.
- [ ] **Cloud microVM sandbox backends:** Remote sandbox plugins for Firecracker, E2B, Modal, and Cloudflare Sandbox.

### 2. Post-Merge Lifecycle, Queue Progression & Durable Runtime
Progress made:
- [x] **Tracker-agnostic issue dependency queues:** `Issue.dependsOn` / `unmetDependencies` with automatic deferral (`factory.issue.deferred`) and unblocking across local JSONL, GitHub Issues (`Depends on #N`), and Linear native `blocks` relations.
- [x] **Post-merge verification (`post_merge:` & `ffimpl post-merge`):** Run gates, smoke probes, and release targets on `main` after landing a PR, with deduplicated auto-regression issue filing on failure.
- [x] **CLI landing & Level 4/5 merge loops (`ffimpl merge`, `merge_policy`):** Provider-neutral `TargetPlugin.checkMergeReady()` + `merge()` (implemented for `github-pr` with GraphQL draft-to-ready, trust-authorized approval/check enforcement, squash/merge/rebase, branch cleanup, automatic `post_merge` chaining, and multi-wave dependency unblocking).
- [x] **Closed-loop outer sensing & safety circuit breakers:** Standalone `ffimpl probe`, periodic `ffimpl watch --probe-interval <sec>`, rolling 24h spend cap (`budgets.max_cost_usd_per_day`), and consecutive-failure auto-pause (`budgets.max_consecutive_failures`).
- [x] **Proactive Backlog Scout (`scout:` & `ffimpl scout`):** Read-only discovery loop (`mode: propose | auto`, `watch --scout-on-idle`) grounded in `ROADMAP.md`, repo files, and telemetry traces with open-proposal caps, cooldowns, and anti-churn deduplication.
- [x] **Built-in `SqliteStateStore` (`state: { backend: sqlite }`):** Zero-dependency `node:sqlite` WAL-mode ACID leases, approvals, 24h spend history, and scout memory.
- [x] **Speculative auto-rebase & roadmap-aware judge:** Automatic rebase onto fresh `origin/<default_branch>` before push + GitHub `update-branch` 409 recovery, plus `ROADMAP.md` context inside `llm-judge`.
- [x] **Control Plane Web UI (`apps/ui` + `ffimpl ui`):** Full React/Vite SPA bundled directly into `@ffimpl/cli` with a Kanban Board (`Ready / Deferred / In Progress / In Review / Done`), Approval Inbox, built-in file-tree Git Diff Viewer (`GET /api/issue/:id/diff`), per-issue Stage Waterfall Replay with nested ACP `factory.worker.progress` steps, interactive clickable Blueprint graph, Benchmark Scorecard launcher, Doctor & Config inspector, and direct `tick` / `merge` / `approve` / `create issue` / `scout promote` actions.
- [x] **Deployable Server Mode (`ffimpl serve` + `docker/server.Dockerfile`):** Single-process production server combining the Web UI, background `watch`/`probe`/`scout` scheduler, pluggable auth (`--auth-token` Bearer/cookie, `--trust-proxy` for Cloudflare Access & Tailscale, GitHub OAuth mapped onto `trust.authorized_actors`), HMAC-SHA256 inbound GitHub & Linear webhooks (`/webhooks/github`, `/webhooks/linear`), `/healthz` + `/readyz` probes, `--data-dir /data` persistent volume routing, and graceful `SIGTERM` lease draining.
- [x] **Exact CLI USD cost accounting & blast-radius caps:** Captures exact USD spend directly from `claude-code` (`total_cost_usd` / `modelUsage`) and `pi` (`usage.cost.total`) JSON outputs (falling back to token estimates), plus `budgets.max_wall_time_ms` and `budgets.max_files_changed` enforced inside `FactoryEngine`.
- [x] **OFS-compatible benchmark harness (`ffimpl bench`):** Replays `benchmarks/suite.yaml` + `benchmarks/tasks/*.yaml` against pinned Git `baseCommit` SHAs across `--compare` harnesses and `--models` variants with optional `verifyCommand` and OFS `scorers/<slug>/scorer.md` gates, writing scorecards to `.factory/bench/<benchId>.json`.
- [x] **ACP, Pi & Open Factory Spec (OFS) interoperability:** First-class `pi` preset, zero-dependency stdio JSON-RPC **ACP** workers (`opencode`, `goose`, `copilot`, `cursor`, `gemini-acp`, `claude-acp`, `codex-acp`, `acp`), OFS `factory.yaml` auto-detection & `ffimpl import`, and browser-side Validator / OFS Converter / Trace Replay Workbench (`apps/story`).

Remaining runtime & economics work:
- [ ] **Multi-host Postgres / remote state store:** Distributed leases & history across multiple CI runners/hosts.
- [ ] **Deterministic cassette replay (`ffimpl replay`):** Record and replay raw LLM/MCP/gate request-response boundaries offline to reproduce non-deterministic failures without re-calling model APIs.

### 3. Ecosystem, Tooling & Spec
- **Multi-target transpiler (`ffimpl export`):** Compile a single `factory.yml` into native GitHub Actions workflows, Docker Compose stacks for Digital Twins, or Temporal workflow skeletons.
- **Plugin conformance suite:** Automated test kit so third-party ESM or Python/Go/Rust JSON-RPC plugins can verify full compliance with all 7 primitives.
- **Self-hosting CI dogfooding:** Run `ffimpl tick` on `FactoryFactoryImpl` itself via scheduled GitHub Actions once containerized workers + branch-protected Draft PRs are in place.
