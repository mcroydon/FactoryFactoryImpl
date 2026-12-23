import { useMemo, useState } from "react";

export type PrimitiveKey =
  | "backlog"
  | "repo"
  | "sandbox"
  | "workers"
  | "pipeline"
  | "gates"
  | "target"
  | "probes";

export type CoverageLevel = "native" | "partial" | "omitted";

interface PrimitiveColumn {
  key: PrimitiveKey;
  label: string;
  chapterIdx: number;
  chapterLabel: string;
}

const PRIMITIVE_COLUMNS: PrimitiveColumn[] = [
  { key: "backlog", label: "backlog", chapterIdx: 0, chapterLabel: "Ch 01" },
  { key: "repo", label: "repo", chapterIdx: 0, chapterLabel: "Ch 01–02" },
  { key: "sandbox", label: "sandbox", chapterIdx: 1, chapterLabel: "Ch 02" },
  { key: "workers", label: "workers", chapterIdx: 4, chapterLabel: "Ch 02, 05" },
  { key: "pipeline", label: "pipeline", chapterIdx: 2, chapterLabel: "Ch 03" },
  { key: "gates", label: "gates", chapterIdx: 3, chapterLabel: "Ch 04" },
  { key: "target", label: "target", chapterIdx: 0, chapterLabel: "Ch 01" },
  { key: "probes", label: "probes", chapterIdx: 5, chapterLabel: "Ch 06" },
];

type SystemCategory = "autonomous" | "ci-pr" | "fleet" | "minimal";
type AccessKind = "open" | "spec" | "hosted" | "internal";

interface ArchitectureProfile {
  id: string;
  name: string;
  shortName: string;
  autonomy: string;
  access: { kind: AccessKind; label: string };
  category: SystemCategory;
  isReference?: boolean;
  summary: string;
  primitives: Record<PrimitiveKey, { level: CoverageLevel; note: string }>;
}

const ARCHITECTURES: ArchitectureProfile[] = [
  {
    id: "strongdm",
    name: "StrongDM Dark Factory & Attractor",
    shortName: "StrongDM",
    autonomy: "Level 5",
    access: { kind: "spec", label: "Open Spec" },
    category: "autonomous",
    summary: "No human code or diff review; replaces review with hidden holdouts, Digital Twins, and DOT graphs.",
    primitives: {
      backlog: { level: "native", note: "Natural-language specifications (NLSpecs) act as executable work items." },
      repo: { level: "native", note: "Repo + spec artifacts versioned as inputs to each Attractor run." },
      sandbox: { level: "native", note: "Isolated execution sandboxes paired with Digital Twin Universe mocks." },
      workers: { level: "native", note: "Coding agents + separate satisfaction-judge evaluators." },
      pipeline: { level: "native", note: "Graphviz DOT directed graphs with conditional retry cycles." },
      gates: { level: "native", note: "Hidden holdout scenario suites + probabilistic satisfaction thresholds." },
      target: { level: "partial", note: "Produces verified artifacts; deployment hooks are environment-specific." },
      probes: { level: "partial", note: "Continuous scenario evaluation against twins; external prod telemetry." },
    },
  },
  {
    id: "stripe",
    name: "Stripe Minions",
    shortName: "Stripe Minions",
    autonomy: "Level 4",
    access: { kind: "internal", label: "Internal only" },
    category: "autonomous",
    summary: "1,000+ PRs/week via deterministic Blueprints alternating fixed CI/git steps with bounded agent turns.",
    primitives: {
      backlog: { level: "partial", note: "Triggered from Slack, Jira, or internal task queues rather than a custom ledger." },
      repo: { level: "native", note: "Deep monorepo context + curated internal documentation and lint rules." },
      sandbox: { level: "native", note: "Pre-warmed isolated cloud devboxes provisioned in seconds." },
      workers: { level: "native", note: "Bounded coding agents equipped with curated internal MCP servers (Toolshed)." },
      pipeline: { level: "native", note: "Blueprints: deterministic skeleton wrapping narrow agentic steps." },
      gates: { level: "native", note: "Fast local lint/autofix, CI test suite, and bounded retry cap (max 2 CI rounds)." },
      target: { level: "native", note: "Opens ready-to-review PRs for human merge sign-off." },
      probes: { level: "omitted", note: "One-shot PR delivery; post-deploy incident triage lives outside Minions." },
    },
  },
  {
    id: "openai-symphony",
    name: "OpenAI Symphony & Performance Factory",
    shortName: "OpenAI Symphony",
    autonomy: "Level 4–5",
    access: { kind: "open", label: "Open Source" },
    category: "autonomous",
    summary: "Poll/dispatch/reconcile daemon driven by WORKFLOW.md, Linear/issue queues, and closed-loop telemetry alerts.",
    primitives: {
      backlog: { level: "native", note: "Issue tracker (Linear) + telemetry alerts act as the durable control plane." },
      repo: { level: "native", note: "Repo-owned WORKFLOW.md + AGENTS.md define instructions and runtime policy." },
      sandbox: { level: "native", note: "Isolated per-issue workspaces with strict lifecycle cleanup." },
      workers: { level: "native", note: "Codex agents + independent Codex challenger/reviewer pass." },
      pipeline: { level: "native", note: "Continuous poll → claim → execute → verify → reconcile loop." },
      gates: { level: "native", note: "Automated tests, performance benchmarks, and independent adversarial review." },
      target: { level: "native", note: "PR creation + canary rollout verification." },
      probes: { level: "native", note: "Performance Factory closes the outer loop from prod alerts back into patches." },
    },
  },
  {
    id: "claude-ship",
    name: "Anthropic Claude Ship",
    shortName: "Claude Ship",
    autonomy: "Level 4",
    access: { kind: "hosted", label: "Commercial" },
    category: "ci-pr",
    summary: "Post-PR shipping layer: adversarially verified Code Review, PR Steward (no merge rights), and policy Approvals.",
    primitives: {
      backlog: { level: "partial", note: "Operates on open Pull Requests rather than upstream issue decomposition." },
      repo: { level: "native", note: "Reads repo policies, ownership, and PR diff context." },
      sandbox: { level: "partial", note: "Runs verification and PR Steward fixes against PR branches in CI." },
      workers: { level: "native", note: "Strict role split: Code Review verifier, PR Steward fixer, Approval evaluator." },
      pipeline: { level: "native", note: "Event-driven post-PR state machine (review → fix CI/conflicts → approve)." },
      gates: { level: "native", note: "Adversarial code review + declarative risk policies separating fix vs. approve." },
      target: { level: "native", note: "Policy-governed PR approval and merge readiness; escalates risky diffs." },
      probes: { level: "omitted", note: "Focused strictly on PR-to-merge governance, not post-deploy telemetry." },
    },
  },
  {
    id: "cloudflare-astro",
    name: "Cloudflare + Astro Software Factory (Flue)",
    shortName: "Cloudflare / Flue",
    autonomy: "Level 4",
    access: { kind: "open", label: "Open Source" },
    category: "ci-pr",
    summary: "Live OSS maintenance factory on withastro/astro using Flue, Cloudflare Workers, Durable Objects, and GitHub Actions.",
    primitives: {
      backlog: { level: "native", note: "GitHub Issues + label-driven state machine triaging incoming bug reports." },
      repo: { level: "native", note: "Reads repo source, docs, and tests; passes structured artifacts (`report.md`) across stages." },
      sandbox: { level: "native", note: "Isolated GitHub Actions / Cloudflare Sandbox environments for bug reproduction." },
      workers: { level: "native", note: "Specialized Flue subagents: Reproduction, Diagnosis, Verification, Fix, Blue/PurpleTeam." },
      pipeline: { level: "native", note: "Deterministic Cloudflare Worker dispatcher driving durable multi-stage workflows (ADLC)." },
      gates: { level: "native", note: "Failing-test reproduction gate, adversarial review, and preview-release validation." },
      target: { level: "native", note: "Builds preview packages posted directly onto issues plus reviewable PRs." },
      probes: { level: "partial", note: "Durable session recording and OpenTelemetry tracing; prod probes are external." },
    },
  },
  {
    id: "vercel-eve",
    name: "Vercel eve Software Factory",
    shortName: "Vercel eve",
    autonomy: "Level 3–4",
    access: { kind: "open", label: "Open Source" },
    category: "ci-pr",
    summary: "Filesystem-first durable agent framework (used internally at Vercel) + Foreman 4-station Draft PR factory template.",
    primitives: {
      backlog: { level: "native", note: "Ingests GitHub, Linear, and Slack work via `channels/` and `schedules/`." },
      repo: { level: "native", note: "Filesystem-first agent definitions (`agent.ts`, `instructions.md`, `tools/`, `skills/`) in Git." },
      sandbox: { level: "native", note: "Isolated Docker containers locally or Vercel Sandbox in production." },
      workers: { level: "native", note: "Foreman orchestrating Classifier, Analyst, Implementer, and blind cross-vendor Reviewer." },
      pipeline: { level: "native", note: "Durable checkpointed multi-station pipeline with bounded CI self-repair." },
      gates: { level: "native", note: "Repo test/lint checks + independent cross-vendor diff reviewer + human approval blocks." },
      target: { level: "native", note: "Opens Draft PRs only—merge permission is intentionally omitted so humans always merge." },
      probes: { level: "partial", note: "Built-in OpenTelemetry tracing and evals; post-deploy incident probes are external." },
    },
  },
  {
    id: "uber-factory",
    name: "Uber Software Factory",
    shortName: "Uber Factory",
    autonomy: "Level 4",
    access: { kind: "internal", label: "Internal only" },
    category: "fleet",
    summary: "Enterprise software factory driving >70% agent-attributed PRs via 3,600+ skills, Context Graph, and dynamic cost routing.",
    primitives: {
      backlog: { level: "native", note: "Managed agent workflows triggered from tickets, CI failures, PRs, and on-call alerts." },
      repo: { level: "native", note: "24M–40M-entity Context Graph + Managed Skills Marketplace (3,600+ peer-reviewed skills)." },
      sandbox: { level: "native", note: "Pre-provisioned cloud Agentified Dev Pods." },
      workers: { level: "native", note: "Cortana / Minion + dynamic subagent model routing through PII-safe Model & MCP Gateways." },
      pipeline: { level: "native", note: "Supervised SDLC pipelines spanning coding, self-healing CI, visual E2E validation, and review." },
      gates: { level: "native", note: "Automated code review, visual E2E PR verification, policy gateways, and human escalation." },
      target: { level: "native", note: "Lands >70% of Uber's pull requests with human oversight on escalations." },
      probes: { level: "native", note: "On-call alert triage agents and continuous unit-economics telemetry across sessions." },
    },
  },
  {
    id: "shopify-river",
    name: "Shopify River",
    shortName: "Shopify River",
    autonomy: "Level 3–4",
    access: { kind: "internal", label: "Internal only" },
    category: "ci-pr",
    summary: "Slack-native internal coding agent co-authoring ~1 in 8 PRs in public channels over the World monorepo & Nix sandboxes.",
    primitives: {
      backlog: { level: "partial", note: "Triggered via `@river` in public Slack channels (private DMs intentionally disabled)." },
      repo: { level: "native", note: "Unified `World` monorepo + Aquifer shared organizational memory and data/trace access." },
      sandbox: { level: "native", note: "Reproducible Nix development environments (`Aquifer` / `Remote Dev`), including mobile simulators." },
      workers: { level: "native", note: "Conversational & background coding/knowledge agent running code, tests, and warehouse queries." },
      pipeline: { level: "partial", note: "Durable thread-driven execution sessions + micro-spec verification loops for major rewrites." },
      gates: { level: "native", note: "Reproducible test suites, behavioral parity checks, and mandatory human PR review." },
      target: { level: "native", note: "Co-authors ~1 in 8 merged Shopify PRs directly from public Slack threads." },
      probes: { level: "partial", note: "Queries production traces & data warehouses on demand; automated alert-to-PR is external." },
    },
  },
  {
    id: "ramp-inspect",
    name: "Ramp Inspect",
    shortName: "Ramp Inspect",
    autonomy: "Level 3–4",
    access: { kind: "internal", label: "Internal only" },
    category: "ci-pr",
    summary: "Multiplayer background agent running in snapshot-cached Modal sandboxes with live human join-in.",
    primitives: {
      backlog: { level: "partial", note: "Multi-surface triggers (Slack, Linear, Chrome extension, web UI)." },
      repo: { level: "native", note: "Indexed repository context + live preview environment state." },
      sandbox: { level: "native", note: "Snapshot-cached cloud sandboxes (Modal) with instant boot." },
      workers: { level: "native", note: "Background coding agents with shared multiplayer session steering." },
      pipeline: { level: "partial", note: "Interactive background session loop rather than a multi-stage DAG." },
      gates: { level: "native", note: "In-sandbox build, tests, visual preview verification, and human PR review." },
      target: { level: "native", note: "Opens production PRs (~30% of Ramp merged PRs)." },
      probes: { level: "omitted", note: "No built-in post-deploy probe reopening backlog tickets." },
    },
  },
  {
    id: "gh-aw",
    name: "GitHub Agentic Workflows (gh-aw)",
    shortName: "GitHub gh-aw",
    autonomy: "Level 3–4",
    access: { kind: "open", label: "Open Source" },
    category: "ci-pr",
    summary: "Markdown + YAML intent compiled into least-privilege GitHub Actions with explicit safe outputs.",
    primitives: {
      backlog: { level: "partial", note: "Triggered by GitHub Issues, PRs, discussions, or cron schedules." },
      repo: { level: "native", note: "Lives directly inside `.github/workflows/` with repo-native permissions." },
      sandbox: { level: "native", note: "Ephemeral GitHub Actions runners with read-only defaults & network rules." },
      workers: { level: "native", note: "Pluggable coding/triage agents compiled into locked-down Actions steps." },
      pipeline: { level: "native", note: "Compiles high-level Markdown workflow into native GitHub Actions YAML." },
      gates: { level: "native", note: "Compile-time least-privilege permissions and explicit \"safe outputs\"." },
      target: { level: "native", note: "Scoped GitHub mutations (comments, labels, draft PRs) via safe-output layer." },
      probes: { level: "partial", note: "Scheduled workflow triggers can inspect metrics/logs and open issues." },
    },
  },
  {
    id: "gas-town",
    name: "Gas Town → Gas City (Steve Yegge)",
    shortName: "Gas Town",
    autonomy: "Level 4",
    access: { kind: "open", label: "Open Source" },
    category: "fleet",
    summary: "Multi-agent fleet orchestration over Beads (Git/Dolt issue graph), Rigs, Formulas, and event streams.",
    primitives: {
      backlog: { level: "native", note: "Beads: durable Git/Dolt-backed issue dependency graph surviving context resets." },
      repo: { level: "native", note: "Rigs define repository boundaries + Packs share conventions across fleets." },
      sandbox: { level: "native", note: "Per-agent isolated git worktrees coordinated under a Merge/Refinery role." },
      workers: { level: "native", note: "Specialized multi-agent fleet roles (Mayor, Polecats, Witness, Refinery)." },
      pipeline: { level: "native", note: "Formulas (declarative workflow recipes) compiled into Beads DAGs." },
      gates: { level: "partial", note: "Witness/Refinery checks + repo tests; guardrails depend on repo setup." },
      target: { level: "native", note: "Serialized merge queue (Refinery) landing work onto main branches." },
      probes: { level: "partial", note: "Outbound event streams & watchdog monitors; external prod probes." },
    },
  },
  {
    id: "spotify-honk",
    name: "Spotify Honk + Fleetshift",
    shortName: "Spotify Honk",
    autonomy: "Level 4",
    access: { kind: "internal", label: "Internal only" },
    category: "fleet",
    summary: "Fleet-wide automated migrations across hundreds of services grounded in Backstage catalog metadata.",
    primitives: {
      backlog: { level: "native", note: "Fleet migration campaigns targeting lists of Backstage-cataloged services." },
      repo: { level: "native", note: "Backstage Software Catalog (`catalog-info.yaml`) supplies service ownership & maps." },
      sandbox: { level: "native", note: "Isolated per-repository migration workspaces at fleet scale." },
      workers: { level: "native", note: "Background coding agents paired with deterministic codemods." },
      pipeline: { level: "native", note: "Campaign orchestration across repos with automated verify-and-retry." },
      gates: { level: "native", note: "Strict automated build, test, and migration-specific verifiers." },
      target: { level: "native", note: "Opens 1,500+ standardized PRs routed via Backstage service owners." },
      probes: { level: "omitted", note: "Campaign-oriented migrations; runtime SLO monitoring is external." },
    },
  },
  {
    id: "ralph-loop",
    name: "Ralph Wiggum Loop (Geoffrey Huntley)",
    shortName: "Ralph Loop",
    autonomy: "Level 3",
    access: { kind: "open", label: "Open Source" },
    category: "minimal",
    summary: "Minimalist loop engineering: a shell loop feeding one task per fresh context window until specs pass.",
    primitives: {
      backlog: { level: "partial", note: "Plain Markdown checklist / spec file (`PROMPT.md`, `IMPLEMENTATION_PLAN.md`)." },
      repo: { level: "native", note: "Git history + repo spec files serve as the only persistent memory." },
      sandbox: { level: "omitted", note: "Runs directly in local branch/container unless wrapped externally." },
      workers: { level: "native", note: "Single headless CLI coding agent reset to a clean context each iteration." },
      pipeline: { level: "partial", note: "Simple `while` loop; no multi-branch DAG or specialist fan-out." },
      gates: { level: "partial", note: "Relies on local test/build commands inside the agent's own loop." },
      target: { level: "partial", note: "Local git commits pushed manually or via outer script." },
      probes: { level: "omitted", note: "Stops once the local spec checklist completes." },
    },
  },
  {
    id: "warp-ofs",
    name: "Warp Factories & Open Factory Spec (OFS)",
    shortName: "Warp / OFS",
    autonomy: "Level 4",
    access: { kind: "spec", label: "Open Spec · Hosted" },
    category: "autonomous",
    summary: "MIT-licensed multi-file factory spec (`factory.yaml` + `worker.md` + `scorer.md`) executed on Warp's Oz cloud runtime.",
    primitives: {
      backlog: { level: "native", note: "Event, webhook, and cron `automations/` ingesting GitHub, Linear, Jira, and Slack tasks." },
      repo: { level: "native", note: "Versioned multi-directory spec (`factory.yaml`, `workers/`, `stages/`, `skills/SKILL.md`)." },
      sandbox: { level: "native", note: "Cloud sandboxes declared via `runners/<name>.yaml` (Linux, macOS, Windows)." },
      workers: { level: "native", note: "Mandatory LLM `foreman` orchestrator + specialist `worker.md` agents across multiple harnesses." },
      pipeline: { level: "native", note: "Factory Blueprints (`blueprint.stages`) with semantic transitions and approval checkpoints." },
      gates: { level: "native", note: "Human approval gates + LLM-as-a-judge `scorers/<slug>/scorer.md` & SHA-pinned `benchmarks/`." },
      target: { level: "native", note: "Opens reviewable PRs synced back to GitHub with Warp session replay." },
      probes: { level: "partial", note: "Cron/webhook automations & benchmark suites; prod regression probes are external." },
    },
  },
  {
    id: "factory-com",
    name: "Factory (Droids, Workstreams & OpenCompute)",
    shortName: "Factory.com",
    autonomy: "Level 3 → 4",
    access: { kind: "hosted", label: "Commercial · BYO Compute" },
    category: "fleet",
    summary: "Commercial agent-native factory: multi-model Droids, long-horizon multiplayer Workstreams, Agent Readiness scoring, and customer-VPC OpenCompute sandboxes.",
    primitives: {
      backlog: { level: "native", note: "Ingests Jira, Linear, GitHub, Slack, and incident alerts via scheduled/event Automations and goal-based Workstreams." },
      repo: { level: "native", note: "Shared Workstream spec filesystems, automated wikis, and Agent Readiness audits (8 pillars × 5 maturity levels via `/readiness-report`)." },
      sandbox: { level: "native", note: "Managed cloud computers or self-hosted OpenCompute orchestrator running inside customer K8s/EC2/on-prem (outbound-only, zero inbound ports)." },
      workers: { level: "native", note: "Multi-model Droids (CLI, desktop, headless `droid exec`, cloud) spawned in fresh scoped sessions by a Workstream orchestrator." },
      pipeline: { level: "native", note: "Long-horizon Workstreams (evolved from Missions) + scheduled/event Automations with milestone checkpoints and recovery." },
      gates: { level: "native", note: "Droid Shield pre-commit secret scanning, AI code review, automated test runs, validation videos, and enterprise DLP/autonomy ceilings." },
      target: { level: "native", note: "Structured GitHub/GitLab PRs complete with walkthroughs and validation videos, governed by Admin Console policies." },
      probes: { level: "native", note: "Production incident investigation Droids, scheduled vulnerability/bug Automations, and enterprise audit telemetry." },
    },
  },
  {
    id: "linear-code",
    name: "Linear (Code, Loops & Reviews)",
    shortName: "Linear Code",
    autonomy: "Level 3 → 4",
    access: { kind: "hosted", label: "Hosted · Agent API" },
    category: "fleet",
    summary: "The issue tracker absorbs the factory: plain-language Loops, cloud Coding Sessions, open AgentSession SDK, and native Diffs + Review Agent.",
    primitives: {
      backlog: { level: "native", note: "Native issues, projects, customer signals, Sentry/Datadog MCP context, and scheduled/event Loops (Automations)." },
      repo: { level: "native", note: "Connected GitHub/GitLab repos, codebase intelligence, workspace guidance rules, and linked issue/PR history." },
      sandbox: { level: "native", note: "Managed cloud sandboxes with auto-detected toolchains, custom setup scripts, live previews, and browser screenshot testing." },
      workers: { level: "native", note: "Native Linear Code (Claude Code / Codex with BYOK) plus open AgentSession API for Cursor, Devin, Droid, or ffimpl." },
      pipeline: { level: "partial", note: "Plain-language Loops and AgentSession state machine (`pending`/`active`/`awaitingInput`/`complete`) rather than a git-versioned DAG IR." },
      gates: { level: "native", note: "CI status checks, browser visual verification screenshots, noise-reduced Linear Diffs, and AI Review Agent pre-screening." },
      target: { level: "native", note: "Draft/ready GitHub & GitLab PRs with stacked PR awareness and check-aware auto-merge / merge-queue coordination." },
      probes: { level: "partial", note: "Live AgentActivity streaming & MCP bug signals (Sentry/Datadog), but no native post-merge prod probes or offline cassette replay." },
    },
  },
  {
    id: "ffimpl",
    name: "FactoryFactoryImpl (ffimpl)",
    shortName: "ffimpl (this repo)",
    autonomy: "Level 0 → 5",
    access: { kind: "open", label: "Open Source" },
    category: "autonomous",
    isReference: true,
    summary: "Unified declarative IR (`factory.yml`, `factory.ts`, or Open Factory Spec import) spanning all 8 primitives locally or in CI.",
    primitives: {
      backlog: { level: "native", note: "Pluggable ledger with dependency queues (JSONL, GitHub `Depends on #N`, Linear `blocks` + `AgentSession` streaming) + read-only `ffimpl scout`." },
      repo: { level: "native", note: "Auto-loads AGENTS.md, SKILL.md, ROADMAP.md, and catalog-info.yaml, plus 8-pillar `ffimpl readiness` scoring & `--fix`." },
      sandbox: { level: "native", note: "Per-issue git worktree or `--separate-git-dir` clone + Docker/Podman (`--network none` + Unix-socket LLM proxy & containerized MCP), `apple-container`, or remote microVMs." },
      workers: { level: "native", note: "Shell, LLM + stdio MCP loops, CLI harnesses (Claude/Codex/Gemini/Pi with exact USD cost), ACP (OpenCode/Goose/Copilot/Cursor/Gemini), and Teams." },
      pipeline: { level: "native", note: "Implicit DAG with bounded on_fail cycles, post_merge stages, SQLite/Postgres/HTTP state, DOT/Mermaid graphs, and `ffimpl export` (GHA/Compose/Temporal/CF Workflows)." },
      gates: { level: "native", note: "Shell CI, containerized hidden holdout suites, `browser-verify` visual screenshots, policy & blast-radius caps, LLM rubric judge, async human gates, `ffimpl bench`, and 7-primitive `ffimpl conformance`." },
      target: { level: "native", note: "Local releases, GitHub Draft/Ready PRs (`ffimpl merge`, L4 `merge_policy`, L5 `auto_merge`, visual verification tables), or JSON-RPC targets." },
      probes: { level: "native", note: "Outer & post-merge probes (`ffimpl probe`), deterministic `ffimpl replay` cassettes + UI Gate Regression Matrix, CloudEvents/OTLP + ACP streaming, 24h circuit breakers, and `ffimpl ui`/`serve`." },
    },
  },
];

const COMPARE_PRESETS: Array<{ label: string; ids: string[] }> = [
  { label: "StrongDM vs. Stripe", ids: ["strongdm", "stripe"] },
  { label: "Cloudflare Flue vs. Vercel eve", ids: ["cloudflare-astro", "vercel-eve"] },
  { label: "Uber vs. Shopify River", ids: ["uber-factory", "shopify-river"] },
  { label: "Factory.com vs. ffimpl", ids: ["factory-com", "ffimpl"] },
  { label: "Linear Code vs. ffimpl", ids: ["linear-code", "ffimpl"] },
  { label: "Warp OFS vs. ffimpl", ids: ["warp-ofs", "ffimpl"] },
  { label: "Claude Ship vs. Symphony", ids: ["claude-ship", "openai-symphony"] },
];

const CATEGORY_FILTERS: Array<{ id: "all" | SystemCategory; label: string }> = [
  { id: "all", label: "All systems (17)" },
  { id: "autonomous", label: "Autonomous L4–L5" },
  { id: "ci-pr", label: "CI & PR Native" },
  { id: "fleet", label: "Multi-Repo / Fleet" },
  { id: "minimal", label: "Minimalist Loop" },
];

type AccessFilter = "all" | "usable" | "internal";

const ACCESS_FILTERS: Array<{ id: AccessFilter; label: string }> = [
  { id: "all", label: "All access" },
  { id: "usable", label: "Usable today (OSS / Spec / Hosted)" },
  { id: "internal", label: "Internal-only case studies" },
];

function coverageSymbol(level: CoverageLevel): string {
  if (level === "native") return "●";
  if (level === "partial") return "◐";
  return "○";
}

function coverageText(level: CoverageLevel): string {
  if (level === "native") return "Native";
  if (level === "partial") return "Partial / BYO";
  return "Omitted";
}

interface ArchitectureComparatorProps {
  onSelectChapter: (chapterIndex: number) => void;
}

export function ArchitectureComparator({ onSelectChapter }: ArchitectureComparatorProps) {
  const [category, setCategory] = useState<"all" | SystemCategory>("all");
  const [accessFilter, setAccessFilter] = useState<AccessFilter>("all");
  const [requiredPrimitives, setRequiredPrimitives] = useState<PrimitiveKey[]>([]);
  const [compareIds, setCompareIds] = useState<string[]>(["strongdm", "stripe"]);
  const [inspected, setInspected] = useState<{ systemId: string; primitive: PrimitiveKey } | null>({
    systemId: "strongdm",
    primitive: "gates",
  });

  const toggleRequired = (key: PrimitiveKey) => {
    setRequiredPrimitives((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const toggleCompare = (id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 3) return [...prev.slice(1), id];
      return [...prev, id];
    });
  };

  const filtered = useMemo(() => {
    return ARCHITECTURES.filter((arch) => {
      if (category !== "all" && arch.category !== category) return false;
      if (accessFilter === "usable" && arch.access.kind === "internal") return false;
      if (accessFilter === "internal" && arch.access.kind !== "internal") return false;
      for (const req of requiredPrimitives) {
        if (arch.primitives[req].level !== "native") return false;
      }
      return true;
    });
  }, [category, accessFilter, requiredPrimitives]);

  const comparedSystems = useMemo(
    () =>
      compareIds
        .map((id) => ARCHITECTURES.find((a) => a.id === id))
        .filter((a): a is ArchitectureProfile => Boolean(a)),
    [compareIds]
  );

  const inspectedSystem = inspected
    ? ARCHITECTURES.find((a) => a.id === inspected.systemId)
    : undefined;
  const inspectedCol = inspected
    ? PRIMITIVE_COLUMNS.find((c) => c.key === inspected.primitive)
    : undefined;

  return (
    <div className="comparator">
      <div className="comp-controls">
        <div className="comp-filter-row">
          <span className="comp-label">Scope:</span>
          <div className="comp-chips">
            {CATEGORY_FILTERS.map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`comp-chip ${category === cat.id ? "active" : ""}`}
                onClick={() => setCategory(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        <div className="comp-filter-row">
          <span className="comp-label">Access:</span>
          <div className="comp-chips">
            {ACCESS_FILTERS.map((af) => (
              <button
                key={af.id}
                type="button"
                className={`comp-chip ${accessFilter === af.id ? "active" : ""}`}
                onClick={() => setAccessFilter(af.id)}
              >
                {af.label}
              </button>
            ))}
          </div>
        </div>

        <div className="comp-filter-row">
          <span className="comp-label">Must have native:</span>
          <div className="comp-chips">
            {PRIMITIVE_COLUMNS.map((col) => {
              const active = requiredPrimitives.includes(col.key);
              return (
                <button
                  key={col.key}
                  type="button"
                  className={`comp-chip mono ${active ? "active" : ""}`}
                  onClick={() => toggleRequired(col.key)}
                >
                  {col.label}
                </button>
              );
            })}
            {requiredPrimitives.length > 0 && (
              <button
                type="button"
                className="comp-reset"
                onClick={() => setRequiredPrimitives([])}
              >
                Clear filters
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="comp-legend">
        <span>
          <span className="cov-dot cov-native">●</span> Native primitive
        </span>
        <span>
          <span className="cov-dot cov-partial">◐</span> Partial / BYO / external
        </span>
        <span>
          <span className="cov-dot cov-omitted">○</span> Intentionally omitted
        </span>
        <span className="comp-legend-hint">Click any cell to inspect · Select up to 3 rows to compare</span>
      </div>

      <div className="doc-table-wrap">
        <table className="doc-table comp-table">
          <thead>
            <tr>
              <th className="comp-col-check">Cmp</th>
              <th>System</th>
              <th>Autonomy</th>
              {PRIMITIVE_COLUMNS.map((col) => (
                <th key={col.key} className="comp-col-prim">
                  <button
                    type="button"
                    className={`comp-th-btn ${requiredPrimitives.includes(col.key) ? "active" : ""}`}
                    onClick={() => toggleRequired(col.key)}
                    title={`Filter to systems with native ${col.label}`}
                  >
                    {col.label}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={3 + PRIMITIVE_COLUMNS.length} className="comp-empty">
                  No systems match all selected native primitive filters.{" "}
                  <button
                    type="button"
                    className="doc-inline-link"
                    onClick={() => {
                      setCategory("all");
                      setAccessFilter("all");
                      setRequiredPrimitives([]);
                    }}
                  >
                    Reset filters
                  </button>
                </td>
              </tr>
            ) : (
              filtered.map((arch) => {
                const isCompared = compareIds.includes(arch.id);
                return (
                  <tr
                    key={arch.id}
                    className={`${arch.isReference ? "comp-ref-row" : ""} ${isCompared ? "comp-selected-row" : ""}`}
                  >
                    <td className="comp-col-check">
                      <input
                        type="checkbox"
                        checked={isCompared}
                        onChange={() => toggleCompare(arch.id)}
                        aria-label={`Compare ${arch.name}`}
                      />
                    </td>
                    <td className="col-nowrap">
                      <div className="sys-title">{arch.shortName}</div>
                      <span className={`access-badge access-${arch.access.kind} compact`}>
                        {arch.access.label}
                      </span>
                    </td>
                    <td className="col-nowrap col-muted">{arch.autonomy}</td>
                    {PRIMITIVE_COLUMNS.map((col) => {
                      const cell = arch.primitives[col.key];
                      const isInspected =
                        inspected?.systemId === arch.id && inspected?.primitive === col.key;
                      return (
                        <td key={col.key} className="comp-cell">
                          <button
                            type="button"
                            className={`comp-cell-btn cov-${cell.level} ${isInspected ? "inspected" : ""}`}
                            title={`${arch.shortName} · ${col.label} (${coverageText(cell.level)}): ${cell.note}`}
                            onClick={() => setInspected({ systemId: arch.id, primitive: col.key })}
                          >
                            {coverageSymbol(cell.level)}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {inspectedSystem && inspectedCol && (
        <div className="comp-inspector">
          <div className="comp-inspector-head">
            <div>
              <strong>{inspectedSystem.name}</strong>
              <span className={`access-badge access-${inspectedSystem.access.kind} inline`}>
                {inspectedSystem.access.label}
              </span>
              <span className="comp-sep">·</span>
              <code>{inspectedCol.label}</code>
              <span className={`comp-pill cov-${inspectedSystem.primitives[inspectedCol.key].level}`}>
                {coverageSymbol(inspectedSystem.primitives[inspectedCol.key].level)}{" "}
                {coverageText(inspectedSystem.primitives[inspectedCol.key].level)}
              </span>
            </div>
            <button
              type="button"
              className="doc-inline-link"
              onClick={() => onSelectChapter(inspectedCol.chapterIdx)}
            >
              See <code>{inspectedCol.label}</code> live in {inspectedCol.chapterLabel} →
            </button>
          </div>
          <p className="comp-inspector-note">
            {inspectedSystem.primitives[inspectedCol.key].note}
          </p>
        </div>
      )}

      <div className="comp-compare-box">
        <div className="comp-compare-head">
          <div>
            <strong>Side-by-side diff</strong>
            <span className="comp-sub"> — pick 2 or 3 rows above, or choose a preset:</span>
          </div>
          <div className="comp-presets">
            {COMPARE_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`comp-chip ${
                  preset.ids.length === compareIds.length &&
                  preset.ids.every((id) => compareIds.includes(id))
                    ? "active"
                    : ""
                }`}
                onClick={() => setCompareIds(preset.ids)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {comparedSystems.length >= 2 ? (
          <div className="doc-table-wrap">
            <table className="doc-table compact comp-diff-table">
              <thead>
                <tr>
                  <th>Primitive</th>
                  {comparedSystems.map((sys) => (
                    <th key={sys.id}>
                      {sys.shortName} <span className="col-muted">({sys.autonomy})</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {PRIMITIVE_COLUMNS.map((col) => {
                  const levels = comparedSystems.map((s) => s.primitives[col.key].level);
                  const diverges = new Set(levels).size > 1;
                  return (
                    <tr key={col.key} className={diverges ? "comp-diverge-row" : ""}>
                      <td className="col-code col-nowrap">
                        <code>{col.label}</code>
                        {diverges && <span className="comp-diff-tag">diff</span>}
                      </td>
                      {comparedSystems.map((sys) => {
                        const cell = sys.primitives[col.key];
                        return (
                          <td key={sys.id}>
                            <div className={`comp-diff-status cov-${cell.level}`}>
                              {coverageSymbol(cell.level)} {coverageText(cell.level)}
                            </div>
                            <div className="comp-diff-note">{cell.note}</div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="comp-empty-note">Select at least two systems in the matrix above to compare them side-by-side.</p>
        )}
      </div>
    </div>
  );
}
