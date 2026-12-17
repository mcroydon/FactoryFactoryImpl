# Roadmap & Known Shortcomings

`FactoryFactoryImpl` (`ffimpl`) is a working reference engine and CLI (`v0.x`), currently being dogfooded on real repositories. This document tracks honest **known limitations today** alongside the **planned next steps**—especially around stronger OS/container sandboxing for unattended and public-repo factories.

---

## Known Shortcomings Today

1. **`sandbox: git-worktree` is branch isolation, not an OS sandbox.**
   - Git worktrees isolate `main` and concurrent worker filesystems, and `ffimpl` scrubs host secrets (`GITHUB_TOKEN`, `*_SECRET`, `*_API_KEY`) from child processes, omits `Bash` from default `claude-code`/`pi` tool permissions, and mediates ACP `fs/*` + `session/request_permission` callbacks in flight (enforcing `deny_paths`, path confinement, and `readOnly` scout mode).
   - However, non-Docker shell gates, holdout scripts, and host-executed CLI/ACP agent binaries still run under your local OS user with normal host filesystem and network visibility (and ACP `fs/*` delegation is cooperative, not a kernel sandbox).
2. **CLI agent harnesses default to host execution unless `sandbox.agent_image` is configured.**
   - With `sandbox: { plugin: docker | podman | apple-container, image: node:26-alpine }`, shell gates, shell workers, `command-agent`, hidden `holdout-suite` scripts, and containerized MCP tool servers (`mcp_servers[].containerized` or `sandbox.agent_image`) all run inside isolated containers (`docker`/`podman` with `--network none --read-only --cap-drop=ALL`, or macOS Virtualization.framework microVMs via `apple-container`).
   - To run `claude-code`, `codex`, or `gemini-cli` inside containers too, build `docker/agent.Dockerfile` (`docker build -f docker/agent.Dockerfile -t ffimpl-agent:node26 .`), set `sandbox.agent_image: ffimpl-agent:node26`, and export your provider API key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`) on the host. On `docker`/`podman`, `ffimpl` now defaults to **zero-network Unix-socket egress** (`--network none` + mounted `/run/ffimpl-llm.sock` host LLM proxy bridge) so containers have zero LAN or internet access while still reaching allowlisted LLM APIs; TCP bridge fallback remains available for `apple-container` or explicit `proxy_transport: tcp`. (Subscription-only `claude login` OAuth sessions still require host execution or an API key.)
3. **Host-side `git worktree` `.git` pointer inside containers (mitigated via `workspace_mode: clone` + `--separate-git-dir`).**
   - Default `git worktree` workspaces point back to the parent repo's `.git/worktrees/<id>` path on the host; set `sandbox.workspace_mode: clone` to create a self-contained shallow clone with `--separate-git-dir` stored outside `/workspace` and masked read-only so `git` metadata cannot be tampered with by untrusted container code.
4. **JSON file state store (`.factory/state.json`) is the default; SQLite, Postgres, and HTTP remote state are opt-in.**
   - `FileStateStore` uses atomic rename + in-process locking, and `state: { backend: sqlite }` (`SqliteStateStore` via `node:sqlite`) adds ACID multi-process leases on a single host. For multi-host CI/cloud runners, configure `state: { backend: postgres, url: ... }` (`PostgresStateStore`, requires optional `pg` package) or `state: { backend: http, url: ... }` (`HttpStateStore` for Cloudflare Workers/D1/DO).
5. **Merge conflicts on overlapping lines still escalate to retry/operator.**
   - `GitHubRepoPlugin` and `GitHubPullRequestTargetPlugin` automatically rebase stale branches (`auto_rebase: true`) and retry HTTP 409 via GitHub `update-branch`, but true same-line merge conflicts abort cleanly and surface the conflicting files.
6. **Server deployments require auth + HTTPS termination, and `scout (mode: auto)` requires human-curated north-star docs.**
   - `ffimpl ui` binds to `127.0.0.1` by default (zero-friction local mode) and `ffimpl serve` fails closed on non-loopback hosts unless `--auth-token`, pinned `--trust-proxy` (`cloudflare` / `tailscale` / `oauth2-proxy` / `header:<name>` + `--trusted-proxies`), or GitHub OAuth (`GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`, mapped onto `trust.authorized_actors`) is configured, with CSRF protection, rate limiting, and persistent session revocation. Always terminate TLS in front of `ffimpl serve` on public networks.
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
- [x] **Pluggable local & cloud microVM sandbox backends:** First-class `docker`, rootless `podman`, and macOS `apple-container` (`container` CLI / Virtualization.framework) backends, plus HTTP remote microVM sandbox adapters (`cloudflare-sandbox`, `e2b`, `modal`, `remote-sandbox`) with path-confined file syncing.

- [x] **Strict zero-network container egress (Unix-socket LLM proxy) & containerized MCP tool loops:** OCI containers (`docker`/`podman`) now run with `--network none` and a bind-mounted host Unix domain socket (`/run/ffimpl-llm.sock`) bridged to an in-container loopback forwarder (`buildUnixSocketBridgeArgv`) so containerized CLI agents reach *only* the host LLM proxy with zero LAN/internet network interfaces; stdio MCP tool servers auto-containerize with `--network none --read-only --cap-drop=ALL` when running under a container sandbox.

Remaining sandbox work:
- [ ] **macOS `apple-container` vsock / Unix-socket egress parity:** Extend zero-network host-socket egress to `apple-container` microVMs once VirtioFS Unix-socket forwarding is available (currently falls back to scoped host-gateway TCP proxy).

### 2. Post-Merge Lifecycle, Queue Progression & Durable Runtime
Progress made:
- [x] **Tracker-agnostic issue dependency queues:** `Issue.dependsOn` / `unmetDependencies` with automatic deferral (`factory.issue.deferred`) and unblocking across local JSONL, GitHub Issues (`Depends on #N`), and Linear native `blocks` relations.
- [x] **Post-merge verification (`post_merge:` & `ffimpl post-merge`):** Run gates, smoke probes, and release targets on `main` after landing a PR, with deduplicated auto-regression issue filing on failure.
- [x] **CLI landing & Level 4/5 merge loops (`ffimpl merge`, `merge_policy`):** Provider-neutral `TargetPlugin.checkMergeReady()` + `merge()` (implemented for `github-pr` with GraphQL draft-to-ready, trust-authorized approval/check enforcement, squash/merge/rebase, branch cleanup, automatic `post_merge` chaining, and multi-wave dependency unblocking).
- [x] **Closed-loop outer sensing & safety circuit breakers:** Standalone `ffimpl probe`, periodic `ffimpl watch --probe-interval <sec>`, rolling 24h spend cap (`budgets.max_cost_usd_per_day`), and consecutive-failure auto-pause (`budgets.max_consecutive_failures`).
- [x] **Proactive Backlog Scout (`scout:` & `ffimpl scout`):** Read-only discovery loop (`mode: propose | auto`, `watch --scout-on-idle`) grounded in `ROADMAP.md`, repo files, and telemetry traces with open-proposal caps, cooldowns, and anti-churn deduplication.
- [x] **Built-in `SqliteStateStore` (`state: { backend: sqlite }`):** Zero-dependency `node:sqlite` WAL-mode ACID leases, approvals, 24h spend history, and scout memory.
- [x] **Speculative auto-rebase & roadmap-aware judge:** Automatic rebase onto fresh `origin/<default_branch>` before push + GitHub `update-branch` 409 recovery, plus `ROADMAP.md` context inside `llm-judge`.
- [x] **Control Plane Web UI (`apps/ui` + `ffimpl ui`):** Full React/Vite SPA bundled directly into `@ffimpl/cli` with a Kanban Board, Approval Inbox, built-in file-tree Git Diff Viewer, **Request Changes & Re-run with feedback** loop, **Spend & Pass-Rate Economics charts**, Stage Waterfall Replay with nested ACP `factory.worker.progress` steps, interactive clickable Blueprint graph, Benchmark Scorecard launcher, Doctor & Config inspector, and multi-repo Factory Switcher.
- [x] **Deployable Multi-Repo Server & Cloud-Native Backends (`ffimpl serve`):** Single-process server combining multi-repo routing (`--factories dir1,dir2`), background `watch`/`probe`/`scout` scheduler, pluggable auth (`--auth-token`, `--trust-proxy`, GitHub OAuth mapped to `trust.authorized_actors`), HMAC-SHA256 GitHub/Linear webhooks, short-lived **GitHub App RS256 installation tokens**, multi-host **`PostgresStateStore`** & **`HttpStateStore`** (`state.backend: postgres | http`), `/healthz` + `/readyz` probes, `--data-dir /data`, and graceful `SIGTERM` lease draining.
- [x] **Exact CLI USD cost accounting & blast-radius caps:** Captures exact USD spend directly from `claude-code` (`total_cost_usd` / `modelUsage`) and `pi` (`usage.cost.total`) JSON outputs (falling back to token estimates), plus `budgets.max_wall_time_ms` and `budgets.max_files_changed` enforced inside `FactoryEngine`.
- [x] **OFS-compatible benchmark harness (`ffimpl bench`):** Replays `benchmarks/suite.yaml` + `benchmarks/tasks/*.yaml` against pinned Git `baseCommit` SHAs across `--compare` harnesses and `--models` variants with optional `verifyCommand` and OFS `scorers/<slug>/scorer.md` gates, writing scorecards to `.factory/bench/<benchId>.json`.
- [x] **ACP, Pi & Open Factory Spec (OFS) interoperability:** First-class `pi` preset, zero-dependency stdio JSON-RPC **ACP** workers (`opencode`, `goose`, `copilot`, `cursor`, `gemini-acp`, `claude-acp`, `codex-acp`, `acp`), OFS `factory.yaml` auto-detection & `ffimpl import`, and browser-side Validator / OFS Converter / Trace Replay Workbench (`apps/story`).

- [x] **Deterministic cassette replay (`ffimpl replay` + `--record-cassette`):** Record secret-redacted worker/gate/backlog boundaries to `.factory/cassettes/<id>.json` and replay them offline deterministically (`ffimpl replay`) or re-evaluate stricter gates live against replayed worker edits at $0 LLM cost (`--re-evaluate-gates`), with Control Plane `GET /api/cassettes` visibility.

### 3. Ecosystem, Tooling & Spec
Progress made:
- [x] **Multi-target transpiler (`ffimpl export`):** Compile a single `factory.yml` into SHA-pinned GitHub Actions workflows (`--target github-actions`), hardened Docker Compose stacks (`--target compose`), Temporal TypeScript workflow skeletons (`--target temporal`), or Cloudflare Workflows (`--target cloudflare-workflows`) — also available live in the browser Converter & Validator workbench (`apps/story`).
- [x] **Plugin conformance suite (`ffimpl conformance`):** Automated contract + security invariant harness (`runPluginConformance`, `table`/`markdown`/`json` output) verifying all 7 primitives (`backlog`, `repo`, `worker`, `gate`, `target`, `probe`, `twin`) across built-in, ESM, and JSON-RPC 2.0 external plugins.
- [x] **Self-hosting CI dogfooding (`examples/self-host/` + `.github/workflows/factory-dogfood.yml`):** Manual `workflow_dispatch`-gated dogfood factory for `FactoryFactoryImpl` itself with Docker sandboxing, `authorized_actors`, Draft PRs only, and automatic cassette recording.

- [x] **Cassette diffing & regression matrix in Control Plane UI (`v0.5.0`):** `GET /api/cassettes`, `POST /api/cassettes/:id/replay`, and the new **Cassettes** view in `ffimpl ui` let operators re-evaluate current `factory.yml` gates against cached worker edits at $0 LLM cost with a side-by-side gate regression matrix (`PASS`, `REGRESSION`, `FIXED`, `NEW GATE`).
- [x] **Visual / browser-preview verification gate (`plugin: browser-verify`, `v0.5.0`):** Starts an optional dev server (or Digital Twin), visits configured routes via Playwright, headless Chromium, or a custom `capture_command` (with loopback-only SSRF protection by default), checks HTTP status & console errors, computes optional baseline diff ratios, attaches PNG screenshots + manifests to `.factory/artifacts/<issueId>/browser-verify/`, renders thumbnails & lightbox previews in `ffimpl ui`, and appends a Visual Verification table to GitHub PRs.
- [x] **Native Linear `AgentSession` & `AgentActivity` streaming (`v0.4.1`):** `LinearAgentSessionClient`, `createLinearAgentEventBridge()`, and `POST /webhooks/linear` `AgentSessionEvent` support allow `ffimpl serve` to operate as a first-class assignable Linear Agent with live `thought`/`action`/`elicitation`/`response` streaming and verified `/approve` handling.

Next up (post-`v0.5.0`):
- [ ] **Remote multi-region worker pools & distributed OTel correlation:** Cross-runner trace stitching and work-stealing queues for fleets spanning multiple CI/cloud regions.
