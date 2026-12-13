# `@ffimpl/plugins`

Provider plugins for **[FactoryFactoryImpl](https://github.com/mcroydon/FactoryFactoryImpl)** (`@ffimpl/core`).

> [!WARNING]
> **Early development — not suitable for production use.** `@ffimpl/plugins` (`v0.x`) is experimental pre-1.0 software for learning and isolated repositories. See [ROADMAP.md](https://github.com/mcroydon/FactoryFactoryImpl/blob/main/ROADMAP.md) for known limitations.

- **Backlogs & State:** `local-jsonl`, `github-issues` (with public-repo `trust:` actor authorization, `Depends on #N` dependency resolution, and short-lived RS256 GitHub App installation tokens), `linear` (with native `blocks` relations + Markdown fallback), plus `FileStateStore`, `SqliteStateStore` (`node:sqlite`), multi-host `PostgresStateStore`, and `HttpStateStore` (Cloudflare Workers / D1 / DO)
- **Repos & Sandboxes:** `local-git` + `git worktree` or container-native shallow `clone` (`workspace_mode: clone`, serialized merge queue & symlink escape guard), `github` (ephemeral HTTPS auth — never writes tokens to `.git/config`), local container sandboxes (`docker`, rootless `podman`, macOS `apple-container`), and remote cloud microVM sandbox adapters (`cloudflare-sandbox`, `e2b`, `modal`, `remote-sandbox`)
- **Workers:** `shell`, live LLM API workers (`anthropic`, `openai`, `gemini`, `openai-compat`), multi-turn stdio MCP tool loop, CLI harnesses (`claude-code`, `codex`, `gemini-cli`, `pi`, `command-agent` with exact JSON USD cost capture for Claude Code & Pi), and **ACP** (Agent Client Protocol stdio JSON-RPC with live `factory.worker.progress` streaming: generic `acp`, `opencode`, `goose`, `copilot`, `cursor`, `gemini-acp`, plus `transport: acp` opt-in on `gemini-cli`/`claude-code`/`codex`)
- **Gates, Targets & Twins:** `shell`, containerized hidden `holdout-suite`, `policy`, `llm-judge`, `human` (local `ffimpl approve`, authorized GitHub `/approve`, Slack alerts), `github-checks`, `local-release`, `github-pr` (Draft/Ready PRs + `ffimpl merge` ready/squash/branch-cleanup), `local-health` & `http-health` probes, `twins` (`process`/`docker`/`mock`)
- **Extensibility:** Dynamic ESM/npm plugins + language-agnostic stdio JSON-RPC 2.0 plugin bridge

## Install

```bash
npm install @ffimpl/core @ffimpl/plugins
```

- **Interactive Story & Playground:** https://mcroydon.github.io/FactoryFactoryImpl/
- **Repository:** https://github.com/mcroydon/FactoryFactoryImpl
- **License:** MIT
