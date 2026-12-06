# `@ffimpl/plugins`

Provider plugins for **[FactoryFactoryImpl](https://github.com/mcroydon/FactoryFactoryImpl)** (`@ffimpl/core`).

> [!WARNING]
> **Early development — not suitable for production use.** `@ffimpl/plugins` (`v0.1.x`) is experimental pre-1.0 software for learning and isolated repositories. See [ROADMAP.md](https://github.com/mcroydon/FactoryFactoryImpl/blob/main/ROADMAP.md) for known limitations.

- **Backlogs:** `local-jsonl`, `github-issues` (with public-repo `trust:` actor authorization), `linear`
- **Repos & Sandboxes:** `local-git` + `git worktree` (serialized merge queue), `github` (ephemeral HTTPS auth — never writes tokens to `.git/config`), hardened `docker` (`--network none --cap-drop=ALL`)
- **Workers:** `shell`, live LLM API workers (`anthropic`, `openai`, `gemini`, `openai-compat`), multi-turn stdio MCP tool loop, CLI harnesses (`claude-code`, `codex`, `gemini-cli`, `command-agent`)
- **Gates & Twins:** `shell`, hidden `holdout-suite`, `policy`, `llm-judge`, `human` (local `ffimpl approve`, authorized GitHub `/approve`, Slack alerts), `github-checks`, `twins` (`process`/`docker`/`mock`)
- **Extensibility:** Dynamic ESM/npm plugins + language-agnostic stdio JSON-RPC 2.0 plugin bridge

## Install

```bash
npm install @ffimpl/core @ffimpl/plugins
```

- **Interactive Story & Playground:** https://mcroydon.github.io/FactoryFactoryImpl/
- **Repository:** https://github.com/mcroydon/FactoryFactoryImpl
- **License:** MIT
