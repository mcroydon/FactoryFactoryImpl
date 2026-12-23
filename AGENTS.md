# AGENTS.md — FactoryFactoryImpl (`ffimpl`)

Instructions for autonomous coding agents and human contributors working in this repository.

## Monorepo Architecture

- `packages/core` (`@ffimpl/core`) — Declarative schema (`factory.yml` + Open Factory Spec), orchestration engine, readiness scorer, benchmark scorecard engine, cassette replay, and workflow exporter. **CRITICAL: Must remain 100% browser-safe with ZERO `node:*` imports** so `apps/story` can bundle it directly in the browser.
- `packages/plugins` (`@ffimpl/plugins`) — Node-side plugin adapters for backlogs (GitHub, Linear, local JSONL), repos, sandboxes (Docker, Podman, Apple Container, remote microVM, git-worktree), workers (LLM tool-loop, Claude Code, Codex, Gemini CLI, Pi, ACP), gates (shell, policy, holdout, `llm-judge`, `browser-verify`), targets, probes, twins, and durable state (SQLite, PostgreSQL, HTTP).
- `packages/cli` (`@ffimpl/cli`) — `ffimpl` CLI entrypoint, HTTP Control Plane server (`ui-server.ts`), webhook receivers (GitHub + Linear), and `readiness` / `bench` / `replay` / `export` commands.
- `apps/ui` (`@ffimpl/ui`) — Live Inspector / Control Plane web UI served by `ffimpl ui`.
- `apps/story` (`@ffimpl/story`) — Interactive story & architecture explorer deployed to GitHub Pages.
- `examples/` — Runnable chapter factories and reference topologies; live dogfood factory config is at repo root (`factory.yml`).

## Verification Commands

Run these checks before finishing any change:
```bash
npm run lint
npm run build
npm test
npm run story:build
```

When changing `packages/core/src/schema.ts`, regenerate the JSON Schema:
```bash
npm run schema:emit
```

## Guardrails & Conventions

- Keep diffs tightly scoped to the issue specification; avoid unrelated refactors.
- Add or update automated tests (`node:test` under `packages/*/src/test/`) covering every behavior change or bug fix.
- Never import `node:*` modules in `packages/core/src/`.
- Preserve security invariants documented in `SECURITY.md` (strict host-env scrubbing, SSRF loopback defaults, CSRF protection on mutating Control Plane endpoints, path-traversal checks, and non-root `--network none` container isolation).
- Use the term **Live Inspector** or **Control Plane** for `ffimpl ui`.
- Never modify `.github/workflows/**`, `factory.yml`, `AGENTS.md`, `SECURITY.md`, `docker/**`, or secrets.
- Never commit credentials, API keys, or `.factory/` runtime artifacts.
