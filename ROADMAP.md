# Roadmap & Known Shortcomings

`FactoryFactoryImpl` (`ffimpl`) is a working reference engine and CLI (`v0.1.x`), currently being dogfooded on real repositories. This document tracks honest **known limitations today** alongside the **planned next steps**—especially around stronger OS/container sandboxing for unattended and public-repo factories.

---

## Known Shortcomings Today

1. **`sandbox: git-worktree` is branch isolation, not an OS sandbox.**
   - Git worktrees isolate `main` and concurrent worker filesystems, and `ffimpl` scrubs host secrets (`GITHUB_TOKEN`, `*_SECRET`, `*_API_KEY`) from child processes and omits `Bash` from default `claude-code` tool permissions (`Read,Edit,Write,MultiEdit,Glob,Grep`).
   - However, non-Docker shell gates, holdout scripts, and host-executed CLI agent binaries still run under your local OS user with normal host filesystem and network visibility.
2. **CLI agent harnesses run on the host even when `sandbox: docker` is configured.**
   - Today, `sandbox: docker` containerizes shell gates and shell workers (`--network none --cap-drop=ALL --security-opt=no-new-privileges --pids-limit 128 --memory 1g`), while CLI harnesses (`claude-code`, `codex`, `gemini-cli`) and `holdout-suite` scripts still execute on the host.
3. **Host-side `git worktree` `.git` pointer inside Docker.**
   - A `git worktree`'s `.git` file points back to the parent repo's `.git/worktrees/<id>` path on the host, so `git` commands executed *inside* a container that only mounts the worktree directory cannot traverse git history unless handled via shallow clone or separate container volume.
4. **JSON file state store (`.factory/state.json`) is single-host only.**
   - `FileStateStore` uses atomic rename + in-process locking, which is great for a single laptop or single CI runner, but does not support multi-host distributed workers or crash-safe SQL transactions.
5. **No daily spend cap or automatic PR conflict rebasing yet.**
   - `budgets.max_cost_usd_per_run` caps a single run, not cumulative spend across a 24-hour `ffimpl watch` daemon. Concurrent PRs touching overlapping files require manual rebase rather than speculative merge-queue rebasing.

---

## Planned Work

### 1. Thorough Container / VM Sandboxing (Priority #1)
Move from "branch isolation + env scrubbing" to true **hermetic execution** for both coding agents and verification gates:
- **Containerized workers & holdouts:** Run `cli-agent` harnesses, MCP tool loops, and `holdout-suite` scripts *inside* the sandbox container (not just shell gates), mounting a clean copy or worktree with `--read-only` rootfs, non-root UID, `--tmpfs /tmp`, `--network none`, `--cap-drop=ALL`, and CPU/memory/PID caps.
- **Host-side LLM API egress proxy:** Keep containers at `--network none` while exposing a narrow Unix-socket / localhost reverse proxy that forwards *only* authenticated LLM API calls (injecting `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` on the host side so the container never holds raw API keys and cannot exfiltrate data to arbitrary URLs).
- **Zero-trust pluggable sandbox backends:** First-class sandbox plugins for:
  - Rootless Docker / Podman (hardened local Linux/macOS)
  - macOS native lightweight VMs (Apple `container` / Virtualization.framework) or Seatbelt profiles
  - Cloud microVM sandboxes (Firecracker, E2B, Modal, Cloudflare Sandbox) for CI & public-repo factories.
- **Symlink & path-escape hardening:** Resolve `fs.realpath` inside `applyChanges` and `PolicyGatePlugin` to reject symlink-based escapes outside the worktree root.

### 2. Durable Runtime & Economics
- **`SqliteStateStore` (and optional Postgres adapter):** ACID leases with heartbeats/TTL expiry, multi-host `ffimpl watch` safety, and queryable run history.
- **Rolling spend & blast-radius limits:** `budgets.max_cost_usd_per_day`, `max_wall_time_ms`, and `max_files_changed` enforced inside `FactoryEngine`.
- **Speculative merge queue & auto-rebase:** Automatically rebase/re-verify `factory/*` branches when `main` advances mid-run.
- **Deterministic replay & benchmark harness (`ffimpl replay` / `ffimpl bench`):** Record LLM/tool/gate boundaries so failed runs can be replayed deterministically against new prompts, models, or harnesses to measure pass rate, latency, and USD/issue.

### 3. Ecosystem, Tooling & Spec
- **Multi-target transpiler (`ffimpl export`):** Compile a single `factory.yml` into native GitHub Actions workflows, Docker Compose stacks for Digital Twins, or Temporal workflow skeletons.
- **Plugin conformance suite:** Automated test kit so third-party ESM or Python/Go/Rust JSON-RPC plugins can verify full compliance with all 7 primitives.
- **Local observability UI (`ffimpl ui`):** Reuse the story site's topology and CloudEvents inspector to tail `.factory/state.json` and OTLP spans live during `ffimpl watch`.
- **Self-hosting CI dogfooding:** Run `ffimpl tick` on `FactoryFactoryImpl` itself via scheduled GitHub Actions once containerized workers + branch-protected Draft PRs are in place.
