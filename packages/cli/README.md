# `@ffimpl/cli` (`ffimpl`)

Command-line interface for **[FactoryFactoryImpl](https://github.com/mcroydon/FactoryFactoryImpl)** — a declarative, tool-agnostic software factory engine (`factory.yml` / `factory.ts`).

> [!WARNING]
> **Early development — not suitable for production use.** `ffimpl` (`v0.x`) is experimental pre-1.0 software for learning and isolated repositories. See [ROADMAP.md](https://github.com/mcroydon/FactoryFactoryImpl/blob/main/ROADMAP.md) for known limitations.

## Install & Use

```bash
# Run directly with npx
npx @ffimpl/cli --help

# Or install as a devDependency in your repo
npm install -D @ffimpl/cli
npx ffimpl init                          # Scaffold factory.yml, AGENTS.md, .gitignore (or --template github)
npx ffimpl import <ofs-dir> --out factory.yml   # Compile an Open Factory Spec (OFS) repo to ffimpl factory.yml
npx ffimpl doctor                        # Works before or after factory.yml exists
npx ffimpl plan
npx ffimpl run
npx ffimpl tick
npx ffimpl watch --interval 30 --probe-interval 300 --scout-on-idle   # Daemon + probes + idle scout (add --scout-mode auto when supervising locally)
npx ffimpl probe                         # Run outer-loop probes on main & auto-file deduplicated issues
npx ffimpl scout --dry-run               # Read-only discovery: propose next issues from ROADMAP/code/traces
npx ffimpl merge <pr|issue>              # Ready & merge a staged PR via target plugin, then run post_merge
npx ffimpl post-merge                    # Run post_merge gates/probes on main & file regressions
npx ffimpl approve <issue-id>
npx ffimpl graph --format mermaid
npx ffimpl status
npx ffimpl ui                            # Local Control Plane UI (Kanban board, git diffs, approvals, replay & benchmarks)
npx ffimpl serve --host 0.0.0.0 --data-dir /data --auth-token "$FFIMPL_UI_TOKEN" --webhook-secret "$FFIMPL_WEBHOOK_SECRET"
                                         # Deployable server (UI + Auth + HMAC webhooks + Watch scheduler + /healthz)
npx ffimpl bench --compare claude-code,opencode --format markdown   # Compare harnesses/models on SHA-pinned OFS benchmark suites
npx ffimpl schema --out factory.schema.json
```

## Runtime Config Overrides

Commit conservative defaults in `factory.yml` (`draft: true`, `auto_merge: false`, `scout.mode: propose`, `concurrency: 1`), and tune a single supervised local run from the CLI (runtime flags never weaken `trust.*`):

- **Autonomy & merge levers:** `--auto-merge` / `--no-auto-merge`, `--draft` / `--no-draft`, `--reconcile-merges` / `--no-reconcile-merges`, `--scout-on-idle` / `--no-scout-on-idle`, `--scout-mode propose|auto`, `--scout-cooldown <minutes>`
- **Throughput & budgets:** `--max-cost <usd>`, `--max-daily-cost <usd>`, `--concurrency <1-16>`
- **Targeting, models & debugging:** `--issue <id[,id2]>`, `--model <model>`, `--worker-model <id=model[,id2=model2]>`, `--keep-sandbox`

```bash
# Example: supervised Level 5 sprint without editing factory.yml
npx ffimpl watch --no-draft --auto-merge --scout-mode auto --scout-cooldown 15 --max-cost 2.00

# Example: target one issue with a specific model and keep the worktree for inspection
npx ffimpl tick --issue 42 --worker-model coder=claude-sonnet-4-5 --keep-sandbox
```

## Public GitHub Repo Example (`factory.yml`)

```yaml
apiVersion: ffimpl/v1alpha1
name: my-public-repo-factory

trust:
  authorized_actors: [your-github-handle]
  allowed_associations: [OWNER, MEMBER, COLLABORATOR]
  issue_policy: authorized-only
  require_approver_match: true
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true

budgets:
  max_tokens_per_run: 80000
  max_cost_usd_per_run: 5.00

backlog:
  plugin: github-issues
  repo: owner/repo
  labels: [factory:ready]

repo:
  plugin: github
  repo: owner/repo
  default_branch: main

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: claude-code   # Or codex, gemini-cli, pi, opencode, goose, copilot, cursor, gemini-acp, acp

gates:
  tests:
    plugin: shell
    command: npm test

target:
  plugin: github-pr
  repo: owner/repo
  draft: true
  auto_merge: false

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gate: tests
    on_fail: { goto: code, max_retries: 3, feedback: true }
  - stage: open-pr
    target: default
```

## Supported Coding Workers

- **Native CLI harnesses:** `claude-code`, `codex`, `gemini-cli`, `pi`, `command-agent`
- **ACP (Agent Client Protocol, stdio JSON-RPC):** `opencode`, `goose`, `copilot`, `cursor`, `gemini-acp`, generic `acp` (`command:` + `args:`), or opt-in `transport: acp` on `gemini-cli`, `claude-code`, and `codex`
- **Direct LLM APIs & MCP:** `coding-agent` (`anthropic/...`, `openai/...`, `gemini/...`, or OpenAI-compatible local/custom `base_url`)

- **Interactive Story & Playground:** https://mcroydon.github.io/FactoryFactoryImpl/
- **Repository:** https://github.com/mcroydon/FactoryFactoryImpl
- **License:** MIT
