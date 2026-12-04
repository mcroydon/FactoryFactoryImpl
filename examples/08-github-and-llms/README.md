# Bonus Chapter 08 — Real-World Factory: GitHub + Claude / OpenAI / Codex

This example wires `FactoryFactoryImpl` to real external services with zero changes to the core engine:

- **Backlog:** `github-issues` (polls open issues with label `factory-ready`)
- **Repo:** `github` (clones/fetches via `git`, isolates each issue in a `git worktree`, commits & pushes a feature branch)
- **Workers:**
  - `factory.yml` — Direct multi-provider LLM APIs with full repo-tree + `AGENTS.md` context (`anthropic/claude-sonnet-4-20250514` as coder, `openai/gpt-4.1` as independent reviewer; also supports `gemini/*` and `openai-compat/*` with `base_url` for Ollama/OpenRouter/LiteLLM).
  - `factory-cli-agents.yml` — Runs an installed coding agent CLI (`codex`, `claude-code`, or `gemini-cli`) directly inside each isolated `git worktree`.
- **Target:** `github-pr` (opens a real Pull Request linking `Fixes #<issue>`, with optional `draft` and `auto_merge`).
- **Optional Remote CI Gate:** `github-checks` (waits for GitHub Actions check runs on the pushed branch).

## Setup

1. Replace `YOUR_ORG/YOUR_REPO` in `factory.yml` with a real GitHub repository you have push access to.
2. Authenticate GitHub (either `gh auth login` or `export GITHUB_TOKEN=ghp_...`).
3. Export your model API key(s):
   ```bash
   export ANTHROPIC_API_KEY="sk-ant-..."
   export OPENAI_API_KEY="sk-..."
   ```
4. Run preflight diagnostics and preview the plan before executing:
   ```bash
   npm run ffimpl -- doctor examples/08-github-and-llms
   npm run ffimpl -- plan   examples/08-github-and-llms
   npm run ffimpl -- tick   examples/08-github-and-llms
   ```
