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
npx ffimpl doctor                        # Works before or after factory.yml exists
npx ffimpl plan
npx ffimpl run
npx ffimpl tick
npx ffimpl watch --interval 30 --probe-interval 300 --scout-on-idle   # Daemon + probes + idle scout
npx ffimpl probe                         # Run outer-loop probes on main & auto-file deduplicated issues
npx ffimpl scout --dry-run               # Read-only discovery: propose next issues from ROADMAP/code/traces
npx ffimpl merge <pr|issue>              # Ready & merge a staged PR via target plugin, then run post_merge
npx ffimpl post-merge                    # Run post_merge gates/probes on main & file regressions
npx ffimpl approve <issue-id>
npx ffimpl graph --format mermaid
npx ffimpl status
npx ffimpl ui                            # Local Live Inspector (SSE tail of events, topology & state)
npx ffimpl schema --out factory.schema.json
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
    plugin: claude-code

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

- **Interactive Story & Playground:** https://mcroydon.github.io/FactoryFactoryImpl/
- **Repository:** https://github.com/mcroydon/FactoryFactoryImpl
- **License:** MIT
