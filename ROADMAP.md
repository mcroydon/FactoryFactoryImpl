# Roadmap & Known Shortcomings

`FactoryFactoryImpl` (`ffimpl`) is a working reference engine and CLI (`v0.x`), currently being dogfooded on real repositories. This document tracks honest **known limitations today** alongside the **planned next steps**—especially around stronger OS/container sandboxing for unattended and public-repo factories.

---

## Known Shortcomings Today

1. **`sandbox: git-worktree` is branch isolation, not an OS sandbox.**
   - Git worktrees isolate `main` and concurrent worker filesystems, and `ffimpl` scrubs host secrets (`GITHUB_TOKEN`, `*_SECRET`, `*_API_KEY`) from child processes and omits `Bash` from default `claude-code` tool permissions (`Read,Edit,Write,MultiEdit,Glob,Grep`).
   - However, non-Docker shell gates, holdout scripts, and host-executed CLI agent binaries still run under your local OS user with normal host filesystem and network visibility.
2. **CLI agent harnesses default to host execution unless `sandbox.agent_image` is configured.**
   - With `sandbox: { plugin: docker, image: node:26-alpine }`, shell gates, shell workers, `command-agent`, and hidden `holdout-suite` scripts all run inside `--network none --read-only --cap-drop=ALL` containers.
   - To run `claude-code`, `codex`, or `gemini-cli` inside Docker too, build `docker/agent.Dockerfile` (`docker build -f docker/agent.Dockerfile -t ffimpl-agent:node26 .`), set `sandbox.agent_image: ffimpl-agent:node26`, and export your provider API key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`) on the host so `ffimpl` can route calls through its ephemeral host-side LLM egress proxy. (Subscription-only `claude login` OAuth sessions still require host execution or an API key.)
3. **Host-side `git worktree` `.git` pointer inside Docker.**
   - A `git worktree`'s `.git` file points back to the parent repo's `.git/worktrees/<id>` path on the host, so `git` commands executed *inside* a container that only mounts the worktree directory cannot traverse git history unless handled via shallow clone or separate container volume.
4. **JSON file state store (`.factory/state.json`) is single-host only.**
   - `FileStateStore` uses atomic rename + in-process locking, which is great for a single laptop or single CI runner, but does not support multi-host distributed workers or crash-safe SQL transactions.
5. **No automatic PR conflict rebasing yet.**
   - `budgets.max_cost_usd_per_run`, `budgets.max_cost_usd_per_day`, and `budgets.max_consecutive_failures` protect single runs and `ffimpl watch` daemons, but concurrent PRs touching overlapping files still require manual rebase rather than speculative merge-queue rebasing.

---

## Planned Work

### 1. Thorough Container / VM Sandboxing (Priority #1)
Progress made:
- [x] **Hardened Docker runner:** `--network none`, `--read-only` rootfs, `--tmpfs /tmp`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit 128`, `--memory 1g`, `--cpus 2`.
- [x] **Containerized hidden holdouts:** `HoldoutSuiteGatePlugin` now executes inside Docker with `/workspace:ro` and `/holdouts:ro` read-only mounts and zero network.
- [x] **Containerized CLI workers + Host-Side LLM Egress Proxy:** `docker/agent.Dockerfile` + `sandbox.agent_image` + `llm-proxy.ts` (ephemeral 256-bit single-run token, strict `/anthropic/*`, `/openai/*`, `/gemini/*` allowlist so containers never hold raw API keys).
- [x] **Symlink escape guard:** `LocalGitRepoPlugin.applyChanges` validates `realpath` / `lstat` before writing any file change.

Remaining sandbox work:
- [ ] **Containerized MCP tool loops & strict egress firewall:** Enforce container-side network rules (iptables / sidecar proxy) so containerized CLI agents using `bridge` can reach *only* the host LLM proxy and nothing else on the LAN or internet.
- [ ] **Zero-trust pluggable sandbox backends:** First-class sandbox plugins for Rootless Podman, macOS lightweight VMs (Apple `container` / Virtualization.framework), and cloud microVMs (Firecracker, E2B, Modal, Cloudflare Sandbox).
- [ ] **Shallow-clone / container-native `.git` handling:** Support running git commands cleanly inside containers without referencing host `.git/worktrees/*` paths.

### 2. Post-Merge Lifecycle, Queue Progression & Durable Runtime
Progress made:
- [x] **Tracker-agnostic issue dependency queues:** `Issue.dependsOn` / `unmetDependencies` with automatic deferral (`factory.issue.deferred`) and unblocking across local JSONL, GitHub Issues (`Depends on #N`), and Linear native `blocks` relations.
- [x] **Post-merge verification (`post_merge:` & `ffimpl post-merge`):** Run gates, smoke probes, and release targets on `main` after landing a PR, with deduplicated auto-regression issue filing on failure.
- [x] **CLI landing & Level 4/5 merge loops (`ffimpl merge`, `merge_policy`):** Provider-neutral `TargetPlugin.checkMergeReady()` + `merge()` (implemented for `github-pr` with GraphQL draft-to-ready, trust-authorized approval/check enforcement, squash/merge/rebase, branch cleanup, automatic `post_merge` chaining, and multi-wave dependency unblocking).
- [x] **Closed-loop outer sensing & safety circuit breakers:** Standalone `ffimpl probe`, periodic `ffimpl watch --probe-interval <sec>`, rolling 24h spend cap (`budgets.max_cost_usd_per_day`), and consecutive-failure auto-pause (`budgets.max_consecutive_failures`).
- [x] **Proactive Backlog Scout (`scout:` & `ffimpl scout`):** Read-only discovery loop (`mode: propose | auto`, `watch --scout-on-idle`) grounded in `ROADMAP.md`, repo files, and telemetry traces with open-proposal caps, cooldowns, and anti-churn deduplication.

Remaining runtime & economics work:
- [ ] **`SqliteStateStore` (and optional Postgres adapter):** ACID leases with heartbeats/TTL expiry, multi-host `ffimpl watch` safety, and queryable run history.
- [ ] **Additional blast-radius caps:** `budgets.max_wall_time_ms` and `max_files_changed` enforced inside `FactoryEngine`.
- [ ] **Speculative merge queue & auto-rebase:** Automatically rebase/re-verify `factory/*` branches when `main` advances mid-run.
- [ ] **Deterministic replay & benchmark harness (`ffimpl replay` / `ffimpl bench`):** Record LLM/tool/gate boundaries so failed runs can be replayed deterministically against new prompts, models, or harnesses to measure pass rate, latency, and USD/issue.

### 3. Ecosystem, Tooling & Spec
- **Multi-target transpiler (`ffimpl export`):** Compile a single `factory.yml` into native GitHub Actions workflows, Docker Compose stacks for Digital Twins, or Temporal workflow skeletons.
- **Plugin conformance suite:** Automated test kit so third-party ESM or Python/Go/Rust JSON-RPC plugins can verify full compliance with all 7 primitives.
- **Local observability UI (`ffimpl ui`):** Reuse the story site's topology and CloudEvents inspector to tail `.factory/state.json` and OTLP spans live during `ffimpl watch`.
- **Self-hosting CI dogfooding:** Run `ffimpl tick` on `FactoryFactoryImpl` itself via scheduled GitHub Actions once containerized workers + branch-protected Draft PRs are in place.
