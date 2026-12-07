import type { VirtualWorldSeed } from "@ffimpl/core";

export interface StoryChapter {
  id: string;
  number: string;
  shortTitle: string;
  title: string;
  autonomyTag: string;
  bonus?: boolean;
  devopsBridge: string;
  whatChanged: string;
  cliCommand: string;
  yaml: string;
  seed: VirtualWorldSeed;
  experiments: Array<{
    label: string;
    description: string;
    transform: (yaml: string) => string;
  }>;
}

export const CHAPTERS: StoryChapter[] = [
  {
    id: "01-workshop",
    number: "01",
    shortTitle: "Workshop",
    title: "The Workshop — Classic DevOps Baseline",
    autonomyTag: "Level 0 · Classic DevOps",
    devopsBridge:
      "Starts with the four primitives every DevOps engineer already knows: a backlog, a Git repo, a shell CI test gate, and a local release target. Zero AI yet.",
    whatChanged:
      "Minimal ~22-line factory.yml wiring backlog → deterministic shell patcher → unit tests → local release.",
    cliCommand: "npm run ffimpl -- run examples/01-workshop",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 01-tiny-workshop

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

workers:
  patcher:
    plugin: shell
    command: node ../scripts/apply-patch.mjs

gates:
  unit-tests:
    plugin: shell
    command: node --test

target:
  plugin: local-release
  path: ./releases

pipeline:
  - stage: implement
    worker: patcher
  - stage: verify
    gate: unit-tests
  - stage: release
    target: default`,
    seed: {
      scenario: "workshop",
      issues: [
        {
          id: "ISS-1",
          title: "Add friendly greeting helper",
          description: "Export greet(name) returning 'Hello, <name>!'",
          status: "todo",
          labels: ["feature"],
        },
      ],
      files: {
        "src/greet.js": `export function greet(name = "world") {\n  return \`Hi, \${name}\`;\n}\n`,
        "tests/greet.test.js": `test("greet", () => assert.equal(greet("Factory"), "Hello, Factory!"));\n`,
      },
    },
    experiments: [],
  },
  {
    id: "02-first-apprentice",
    number: "02",
    shortTitle: "Apprentice",
    title: "The First Apprentice — Single Coding Agent + Sandbox",
    autonomyTag: "Level 2 · Harness Engineering",
    devopsBridge:
      "Git branching becomes an automated `git worktree` sandbox, and README tribal knowledge becomes `AGENTS.md` — machine-readable context for the worker.",
    whatChanged:
      "Added `sandbox: git-worktree` to isolate `main`, and swapped the shell script for `worker: coding-agent` reading `AGENTS.md`.",
    cliCommand: "npm run ffimpl -- run examples/02-first-apprentice",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 02-first-apprentice

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
    context:
      agents_md: true

gates:
  unit-tests:
    plugin: shell
    command: node --test

target:
  plugin: local-release
  path: ./releases

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gate: unit-tests
  - stage: release
    target: default`,
    seed: {
      scenario: "apprentice",
      issues: [
        {
          id: "ISS-1",
          title: "Add formatCurrency helper",
          description: "Format cents into USD strings like '$12.50'",
          status: "todo",
          labels: ["feature"],
          spec: { targetFile: "src/currency.js" },
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Use ES Modules.\n- Put domain helpers in src/ and run node --test.\n`,
        "tests/currency.test.js": `test("formatCurrency", () => assert.equal(formatCurrency(1250), "$12.50"));\n`,
      },
    },
    experiments: [
      {
        label: "Remove sandbox (see warning!)",
        description: "Notice how `ffimpl plan` warns when an agent runs without workspace isolation.",
        transform: (y) => y.replace(/sandbox:\n  plugin: git-worktree\n  cleanup: true\n\n/, ""),
      },
    ],
  },
  {
    id: "03-verification-loop",
    number: "03",
    shortTitle: "Self-Heal",
    title: "The Verification Loop — Loop Engineering with Bounded Cycles",
    autonomyTag: "Level 3 · Loop Engineering",
    devopsBridge:
      "Classic CI only rejects a PR after a human pushes. Loop engineering turns CI into a deterministic sensor: test stderr routes back to the coder through a bounded cycle (`max_retries: 3`) instead of relying on one-shot prompting.",
    whatChanged:
      "Added `syntax` + `unit-tests` gates with a bounded cycle (`on_fail: { goto: code, max_retries: 3, feedback: true }`).",
    cliCommand: "npm run ffimpl -- run examples/03-verification-loop",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 03-verification-loop

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
    context:
      agents_md: true

gates:
  syntax:
    plugin: shell
    command: node --check src/pricing.js
  unit-tests:
    plugin: shell
    command: node --test

target:
  plugin: local-release
  path: ./releases

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [syntax, unit-tests]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: release
    target: default`,
    seed: {
      scenario: "self-heal",
      issues: [
        {
          id: "ISS-1",
          title: "Implement calculateDiscount(price, pct)",
          description: "Apply percentage discount clamped to [0, 100].",
          status: "todo",
          labels: ["feature"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Implement calculateDiscount(price, pct) in src/pricing.js.\n- Run node --test.\n`,
        "tests/pricing.test.js": `test("20% off 100 is 80", () => assert.equal(calculateDiscount(100, 20), 80));\n`,
      },
    },
    experiments: [
      {
        label: "Disable retries (`max_retries: 0`)",
        description: "See the issue block immediately on Attempt 1's percentage bug without self-healing.",
        transform: (y) => y.replace("max_retries: 3", "max_retries: 0"),
      },
    ],
  },
  {
    id: "04-holdouts-and-gates",
    number: "04",
    shortTitle: "Holdouts",
    title: "Trust Without Reading Every Line — Holdouts, Policies & L4/L5 Slider",
    autonomyTag: "Level 4 ↔ 5 · Dark Factory Lever",
    devopsBridge:
      "DevSecOps policy-as-code (OPA) evolves into mechanical guardrails (diff caps, protected paths, token budgets) plus hidden holdout scenarios that prevent reward hacking.",
    whatChanged:
      "Added hidden `holdouts` (StrongDM pattern), `guardrails` (`policy`), and `approval` (`human`, toggleable between `required` and `auto`).",
    cliCommand: "npm run ffimpl -- run examples/04-holdouts-and-gates --approve",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 04-holdouts-and-gates

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
    context:
      agents_md: true

gates:
  unit-tests:
    plugin: shell
    command: node --test
  holdouts:
    plugin: holdout-suite
    path: ./holdouts
    hidden_from_workers: true
  guardrails:
    plugin: policy
    max_diff_lines: 120
    protected_paths: [holdouts/**, factory.yml]
    max_tokens_per_issue: 25000
  approval:
    plugin: human
    mode: required

target:
  plugin: local-release
  path: ./releases

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, holdouts, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: approve
    gate: approval
  - stage: release
    target: default`,
    seed: {
      scenario: "holdout-catch",
      issues: [
        {
          id: "ISS-1",
          title: "Implement normalizeSlug(input)",
          description: "Convert arbitrary strings (including unicode and punctuation) into clean URL slugs.",
          status: "todo",
          labels: ["feature"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Implement normalizeSlug(input) in src/slug.js.\n- Never touch holdouts/.\n`,
        "tests/slug.test.js": `test("basic", () => assert.equal(normalizeSlug("Hello World"), "hello-world"));\n`,
      },
    },
    experiments: [
      {
        label: "Flip to Level 5 Dark Factory (`mode: auto`)",
        description: "Remove the manual approval pause and ship automatically once holdouts & policies pass!",
        transform: (y) => y.replace("mode: required", "mode: auto"),
      },
      {
        label: "Tighten diff cap (`max_diff_lines: 3`)",
        description: "Watch the mechanical policy guardrail block an oversized change.",
        transform: (y) => y.replace("max_diff_lines: 120", "max_diff_lines: 3"),
      },
    ],
  },
  {
    id: "05-assembly-line",
    number: "05",
    shortTitle: "Assembly Line",
    title: "The Assembly Line — Graph Engineering, Multi-Agent Teams & MCP",
    autonomyTag: "Level 4.5 · Graph Engineering",
    devopsBridge:
      "Instead of free-roaming agent chat, graph engineering makes coordination explicit: `planner` fans an epic out into parallel worktrees, `coder` and `reviewer` run as bounded nodes, and Backstage's `catalog-info.yaml` + `SKILL.md` supply shared context.",
    whatChanged:
      "Added `concurrency: 2`, a `teams.delivery` pipeline (`planner → coder → reviewer`), `SKILL.md` skills, MCP tools, and `catalog_info: true`.",
    cliCommand: "npm run ffimpl -- run examples/05-assembly-line",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 05-assembly-line
concurrency: 2

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  planner:
    plugin: planner-agent
    role: planner
    model: mock-opus
    skills: [./skills/decompose/SKILL.md]
  coder:
    plugin: coding-agent
    role: coder
    model: mock-sonnet
    skills: [./skills/tdd/SKILL.md]
    tools: [mcp://repo-search, mcp://test-runner]
    context:
      agents_md: true
      catalog_info: true
  reviewer:
    plugin: reviewer-agent
    role: reviewer
    model: mock-opus
    skills: [./skills/security-review/SKILL.md]

teams:
  delivery:
    members: [planner, coder, reviewer]
    strategy: decompose-parallel-review

gates:
  unit-tests:
    plugin: shell
    command: node --test
  guardrails:
    plugin: policy
    max_diff_lines: 150
    protected_paths: [factory.yml, skills/**]

target:
  plugin: local-release
  path: ./releases

pipeline:
  - stage: build-team
    team: delivery
  - stage: verify
    gates: [unit-tests, guardrails]
    on_fail:
      goto: build-team
      max_retries: 2
      feedback: true
  - stage: release
    target: default`,
    seed: {
      scenario: "assembly-line",
      issues: [
        {
          id: "EPIC-1",
          title: "Ship public Status API with rate limiting",
          description: "Decompose into API handler and rate limiter, implement in parallel sandboxes, review, and ship.",
          status: "todo",
          labels: ["epic"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Keep modules cleanly separated for parallel worktrees.\n`,
        "catalog-info.yaml": `apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: factory-status-api\nspec:\n  owner: platform-team\n`,
      },
      skills: {
        "skills/decompose/SKILL.md": {
          path: "./skills/decompose/SKILL.md",
          name: "decompose-epic",
          body: "Split epics along clean module boundaries for parallel worktrees.",
        },
        "skills/tdd/SKILL.md": {
          path: "./skills/tdd/SKILL.md",
          name: "tdd-loop",
          body: "Keep modules pure and deterministically testable.",
        },
        "skills/security-review/SKILL.md": {
          path: "./skills/security-review/SKILL.md",
          name: "security-review",
          body: "Reject eval(), hardcoded secrets, or out-of-scope edits.",
        },
      },
    },
    experiments: [],
  },
  {
    id: "06-closed-loop",
    number: "06",
    shortTitle: "Closed Loop",
    title: "The Closed-Loop Neo-Factory — Outer Loop & Graph Topology",
    autonomyTag: "Level 5 · Outer Loop + Graph",
    devopsBridge:
      "Completes the outer reconciliation loop: a degraded post-deploy probe adds a feedback edge straight back to `backlog`, closing the graph so regressions self-heal autonomously (inspect the DOT/Mermaid tab to see the full cycle).",
    whatChanged:
      "Added `budgets` (including 24h spend & failure circuit breakers), `probes.health` feeding regressions back into `backlog`, and plugin swap points (`github-issues`, live LLMs, `http-health`) with zero pipeline changes.",
    cliCommand: "npm run ffimpl -- run examples/06-closed-loop",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 06-closed-loop-factory
concurrency: 2

budgets:
  max_tokens_per_run: 50000
  max_issues_per_run: 5
  max_stage_executions: 30
  max_cost_usd_per_day: 10.00
  max_consecutive_failures: 3

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
    context:
      agents_md: true
  reviewer:
    plugin: reviewer-agent
    model: mock-opus

gates:
  unit-tests:
    plugin: shell
    command: node --test
  ai-review:
    plugin: reviewer-agent
    worker: reviewer
  guardrails:
    plugin: policy
    max_diff_lines: 120
    protected_paths: [factory.yml]
  approval:
    plugin: human
    mode: auto

target:
  plugin: local-release
  path: ./releases
  environment: production

probes:
  health:
    plugin: local-health
    target: default
    on_failure:
      action: open-issue
      labels: [regression, auto-filed]
      priority: high

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, ai-review, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: approve
    gate: approval
  - stage: release
    target: default
  - stage: observe
    probe: health`,
    seed: {
      scenario: "closed-loop",
      issues: [
        {
          id: "ISS-1",
          title: "Ship /health telemetry endpoint",
          description: "Expose healthStatus() for production probes.",
          status: "todo",
          labels: ["feature"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- /health must satisfy p99 < 50ms SLO (warm cache).\n`,
      },
    },
    experiments: [
      {
        label: "Swap backlog to `github-issues`",
        description: "Change only the plugin name — notice the pipeline and graph stay completely intact!",
        transform: (y) =>
          y.replace(
            "backlog:\n  plugin: local-jsonl\n  path: ./backlog.jsonl",
            "backlog:\n  plugin: github-issues\n  repo: acme/factory-demo"
          ),
      },
    ],
  },
  {
    id: "08-github-and-llms",
    number: "08",
    shortTitle: "GitHub + LLMs",
    title: "Bonus 08 — Real GitHub PRs + Claude Coder + OpenAI Reviewer",
    autonomyTag: "Bonus · Real GitHub & LLMs",
    bonus: true,
    devopsBridge:
      "Swap local stubs for real external providers: github-issues polls labeled tickets, github repo pushes isolated worktree branches, and github-pr opens Draft PRs linking Fixes #N while two separate model families enforce generator/evaluator separation.",
    whatChanged:
      "Swapped plugins to `github-issues`, `github`, `github-pr`, `anthropic/claude-sonnet-4-20250514`, and `openai/gpt-4.1`, plus Level 4 `merge_policy` reconciliation and `post_merge` verification—zero changes to the core engine.",
    cliCommand: "npm run ffimpl -- doctor examples/08-github-and-llms && npm run ffimpl -- tick examples/08-github-and-llms",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 08-github-and-llms
concurrency: 2

budgets:
  max_tokens_per_run: 80000
  max_issues_per_run: 3
  max_stage_executions: 25
  max_cost_usd_per_run: 5.00

trust:
  authorized_actors: [alice]
  allowed_associations: [OWNER, MEMBER, COLLABORATOR]
  issue_policy: authorized-only
  require_approver_match: true
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true

backlog:
  plugin: github-issues
  repo: acme/demo
  labels: [factory-ready]
  close_on_done: false

repo:
  plugin: github
  repo: acme/demo
  default_branch: main
  push_branch: true

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: coding-agent
    model: anthropic/claude-sonnet-4-20250514
    max_context_files: 25
    context:
      agents_md: true
      catalog_info: true
  reviewer:
    plugin: reviewer-agent
    model: openai/gpt-4.1

gates:
  unit-tests:
    plugin: shell
    command: npm test
  ai-review:
    plugin: reviewer-agent
    worker: reviewer
  guardrails:
    plugin: policy
    max_diff_lines: 300
    protected_paths: [.github/**, factory.yml]
    max_tokens_per_issue: 30000

target:
  plugin: github-pr
  repo: acme/demo
  base: main
  draft: true
  auto_merge: false

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, ai-review, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: open-pr
    target: default

merge_policy:
  reconcile_on_run: true
  require_approval: true
  require_checks: true
  merge_method: squash

post_merge:
  - stage: verify-main
    gate: unit-tests`,
    seed: {
      scenario: "github-pr",
      issues: [
        {
          id: "GH-42",
          title: "Implement add(a, b) in src/math.js",
          description: "Export pure add(a, b) function and ensure npm test passes.",
          status: "todo",
          labels: ["factory-ready"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Keep pure functions in src/ and run npm test.\n`,
        "src/math.js": `export function add() { return 0; }\n`,
        "tests/math.test.js": `test("add", () => assert.equal(add(2, 3), 5));\n`,
      },
    },
    experiments: [
      {
        label: "Swap coder to installed `codex` CLI",
        description: "Run an installed coding agent CLI directly inside the git worktree sandbox.",
        transform: (y) =>
          y.replace(
            "  coder:\n    plugin: coding-agent\n    model: anthropic/claude-sonnet-4-20250514\n    max_context_files: 25",
            "  coder:\n    plugin: codex"
          ),
      },
      {
        label: "Swap coder to OpenCode (native ACP)",
        description:
          "Drive any Agent Client Protocol agent (opencode, goose, copilot, cursor, gemini-acp, or generic acp) over stdio JSON-RPC with in-flight deny_paths & permission mediation.",
        transform: (y) =>
          y.replace(
            "  coder:\n    plugin: coding-agent\n    model: anthropic/claude-sonnet-4-20250514\n    max_context_files: 25",
            "  coder:\n    plugin: opencode\n    model: ollama/qwen2.5-coder:32b"
          ),
      },
      {
        label: "Enable full L5 auto-merge PRs",
        description: "Switch from Draft PRs to automatic squash merge once gates pass.",
        transform: (y) => y.replace("draft: true\n  auto_merge: false", "draft: false\n  auto_merge: true"),
      },
    ],
  },
  {
    id: "09-linear-docker-mcp",
    number: "09",
    shortTitle: "Linear + Docker + MCP",
    title: "Bonus 09 — Linear + Docker Sandbox + Multi-Turn MCP Tool Loop",
    autonomyTag: "Bonus · Symphony / Minions Stack",
    bonus: true,
    devopsBridge:
      "Combines OpenAI Symphony's Linear control plane with Stripe Minions' container devbox (`--network none`) and Toolshed MCP servers: the coder inspects files, queries an internal MCP server, writes code, and runs tests inside Docker.",
    whatChanged:
      "Swapped backlog to `linear`, upgraded sandbox to `docker` (`network: none`), added `mcp_servers`, and switched `coder` to `agent_loop: tool-loop`.",
    cliCommand: "npm run ffimpl -- doctor examples/09-linear-docker-mcp && npm run ffimpl -- tick examples/09-linear-docker-mcp",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 09-linear-docker-mcp
concurrency: 2

budgets:
  max_tokens_per_run: 100000
  max_issues_per_run: 3
  max_stage_executions: 30

backlog:
  plugin: linear
  team: ENG
  labels: [factory-ready]

repo:
  plugin: github
  repo: acme/demo
  default_branch: main
  push_branch: true

sandbox:
  plugin: docker
  image: node:26-alpine
  network: none
  workdir: /workspace
  cleanup: true

mcp_servers:
  conventions:
    command: node
    args: [./mcp/conventions-server.mjs]

workers:
  coder:
    plugin: coding-agent
    model: anthropic/claude-sonnet-4-20250514
    agent_loop: tool-loop
    max_turns: 10
    mcp_servers: [conventions]
    context:
      agents_md: true
      catalog_info: true
  reviewer:
    plugin: reviewer-agent
    model: openai/gpt-4.1

gates:
  unit-tests:
    plugin: shell
    command: npm test
  ai-review:
    plugin: reviewer-agent
    worker: reviewer
  guardrails:
    plugin: policy
    max_diff_lines: 300
    protected_paths: [.github/**, factory.yml]

target:
  plugin: github-pr
  repo: acme/demo
  base: main
  draft: true

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, ai-review, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: open-pr
    target: default

merge_policy:
  reconcile_on_run: true
  require_approval: true
  require_checks: true
  merge_method: squash

post_merge:
  - stage: verify-main
    gate: unit-tests`,
    seed: {
      scenario: "linear-docker-mcp",
      issues: [
        {
          id: "ENG-101",
          title: "Implement multiply(a, b) following team testing conventions",
          description: "Query conventions MCP server, implement src/multiply.js, and verify tests inside Docker.",
          status: "todo",
          labels: ["factory-ready"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Query the conventions MCP server before creating new modules.\n`,
        "tests/multiply.test.js": `test("multiply", () => assert.equal(multiply(6, 7), 42));\n`,
      },
    },
    experiments: [],
  },
  {
    id: "10-dark-factory-twins",
    number: "10",
    shortTitle: "Dark Factory",
    title: "Bonus 10 — Digital Twins, Probabilistic LLM Judge & Async Approvals",
    autonomyTag: "Bonus · StrongDM Dark Factory",
    bonus: true,
    devopsBridge:
      "Completes the SOTA set with StrongDM's two signature ideas: ephemeral Digital Twins replace flaky staging environments, and a scored llm-judge rubric catches missing behavior that happy-path unit tests miss—paired with crash-safe async approvals and OTLP traces.",
    whatChanged:
      "Added `twins.payments` (ephemeral dependency lifecycle), `gates.satisfaction` (`llm-judge` with `min_score: 0.85`), async `ffimpl approve` resumption, and OTLP trace export.",
    cliCommand:
      "npm run ffimpl -- run examples/10-dark-factory-twins && npm run ffimpl -- approve ISS-1 examples/10-dark-factory-twins && npm run ffimpl -- run examples/10-dark-factory-twins",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 10-dark-factory-twins

budgets:
  max_tokens_per_run: 50000
  max_issues_per_run: 3
  max_stage_executions: 25

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

twins:
  payments:
    plugin: mock
    ready_url: http://twin.payments.local/health
    env:
      PAYMENTS_MODE: twin

workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
    context:
      agents_md: true

gates:
  twin-tests:
    plugin: shell
    command: node --test
  satisfaction:
    plugin: llm-judge
    model: mock-opus
    min_score: 0.85
    rubric: Evaluate behavioral completeness, input validation, and adherence to AGENTS.md.
    criteria:
      - Routes requests to TWIN_PAYMENTS_URL without hardcoding production endpoints
      - Rejects non-positive payment amounts with an explicit error code
      - Leaves zero unfinished TODO/FIXME stubs
  guardrails:
    plugin: policy
    max_diff_lines: 100
    protected_paths: [factory.yml]
  approval:
    plugin: human
    mode: required

target:
  plugin: local-release
  path: ./releases

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [twin-tests, satisfaction, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: approve
    gate: approval
  - stage: release
    target: default`,
    seed: {
      scenario: "dark-factory-twins",
      issues: [
        {
          id: "ISS-1",
          title: "Implement charge() against Payments Digital Twin",
          description:
            "Export charge(amount) targeting TWIN_PAYMENTS_URL and reject non-positive amounts with an explicit error code.",
          status: "todo",
          labels: ["feature"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- Read process.env.TWIN_PAYMENTS_URL; never hardcode prod URLs.\n- Reject amount <= 0 with INVALID_AMOUNT.\n`,
        "tests/payments.test.js": `test("routes to twin", () => assert.equal(charge(42).ok, true));\n`,
      },
    },
    experiments: [
      {
        label: "Flip to full L5 (`mode: auto`)",
        description: "Ship automatically once Digital Twin tests, llm-judge (0.95 >= 0.85), and policy pass.",
        transform: (y) => y.replace("mode: required", "mode: auto"),
      },
      {
        label: "Raise judge bar (`min_score: 0.98`)",
        description: "See the issue block when even Attempt 2's 0.95 rubric score falls below an ultra-strict threshold.",
        transform: (y) => y.replace("min_score: 0.85", "min_score: 0.98"),
      },
    ],
  },
  {
    id: "11-external-plugins",
    number: "11",
    shortTitle: "Plugins",
    title: "Bonus 11 — External Plugins (ESM/npm + Python JSON-RPC 2.0)",
    autonomyTag: "Bonus · Bring Your Own Tools",
    bonus: true,
    devopsBridge:
      "Circles back to Terraform's provider model: declare third-party npm packages or out-of-process Python/Go/Rust JSON-RPC 2.0 executables under `plugins:` and use them anywhere in `factory.yml` without forking the engine.",
    whatChanged:
      "Added top-level `plugins:` loading an external ESM target (`changelog-release`) and an external Python JSON-RPC 2.0 gate (`license-check`).",
    cliCommand:
      "npm run ffimpl -- doctor examples/11-external-plugins && npm run ffimpl -- run examples/11-external-plugins",
    yaml: `apiVersion: ffimpl/v1alpha1
name: 11-external-plugins

plugins:
  # 1. External ESM file or npm package (e.g. "@acme/factory-plugin-jira")
  - name: changelog-release
    module: ./plugins/changelog-target.mjs

  # 2. Language-agnostic JSON-RPC 2.0 executable (Python, Go, Rust, Bash)
  - name: license-check
    kind: gate
    command: python3 ./plugins/license_gate.py

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: ./repo

sandbox:
  plugin: git-worktree
  cleanup: true

workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
    context:
      agents_md: true

gates:
  unit-tests:
    plugin: shell
    command: node --test
  mit-license:
    plugin: license-check
    forbidden: ["GPL-3.0", "AGPL"]

target:
  plugin: changelog-release
  path: ./CHANGELOG.md
  environment: production

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, mit-license]
    on_fail:
      goto: code
      max_retries: 2
      feedback: true
  - stage: release
    target: default`,
    seed: {
      scenario: "external-plugins",
      issues: [
        {
          id: "ISS-1",
          title: "Add MIT-licensed formatter helper",
          description: "Export formatTitle() without any forbidden license headers.",
          status: "todo",
          labels: ["feature"],
        },
      ],
      files: {
        "AGENTS.md": `# AGENTS.md\n- All source files must use MIT-compatible license headers.\n- Run node --test.\n`,
        "plugins/license_gate.py": `#!/usr/bin/env python3\nimport json, sys\n\nreq = json.loads(sys.stdin.readline())\nparams = req.get("params") or {}\nforbidden = (params.get("config") or {}).get("forbidden", ["GPL-3.0"])\nchanges = (params.get("workspace") or {}).get("changes", [])\nviolations = [f"{c['path']}: forbidden {t}" for c in changes for t in forbidden if t in c.get("content", "")]\nresult = {"passed": not violations, "reason": violations[0] if violations else "License check passed"}\nprint(json.dumps({"jsonrpc": "2.0", "id": req.get("id", 1), "result": result}))\n`,
        "plugins/changelog-target.mjs": `import { promises as fs } from "node:fs";\n\nexport function register(registry) {\n  registry.registerTarget({\n    name: "changelog-release",\n    async deploy(config, _ctx, issue, workspace, sha) {\n      await fs.appendFile(config.path ?? "./CHANGELOG.md", \`- **\${issue.id}** (\${sha}): \${issue.title}\\n\`);\n      return { releaseId: \`changelog-\${issue.id.toLowerCase()}\`, issueId: issue.id, branch: workspace.branch, environment: "production", location: config.path, deployedAt: new Date().toISOString(), summary: "Updated CHANGELOG.md" };\n    },\n  });\n}\n`,
        "CHANGELOG.md": `# Changelog\n\n`,
      },
    },
    experiments: [
      {
        label: "Forbid MIT too (watch Python gate block!)",
        description: "Add MIT to the Python gate's `forbidden` list and watch retries exhaust and block the build.",
        transform: (y) => y.replace('forbidden: ["GPL-3.0", "AGPL"]', 'forbidden: ["GPL-3.0", "AGPL", "MIT"]'),
      },
    ],
  },
];
