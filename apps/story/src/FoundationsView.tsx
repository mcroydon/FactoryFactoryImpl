import { ArchitectureComparator } from "./ArchitectureComparator";

interface FoundationsViewProps {
  onSelectChapter: (chapterIndex: number) => void;
  onGoToSecurity?: () => void;
  onGoToTools?: (tab?: "converter" | "trace" | "preview" | "readiness") => void;
}

type AccessKind = "open" | "spec" | "hosted" | "internal";

interface SotaSystem {
  name: string;
  access: { kind: AccessKind; label: string };
  links: Array<{ label: string; href: string }>;
  model: string;
  mechanisms: string;
  takeaway: string;
}

const SOTA_SYSTEMS: SotaSystem[] = [
  {
    name: "StrongDM Dark Factory & Attractor",
    access: { kind: "spec", label: "Open Spec · Internal Factory" },
    links: [
      { label: "factory.strongdm.ai", href: "https://factory.strongdm.ai" },
      { label: "strongdm/attractor", href: "https://github.com/strongdm/attractor" },
    ],
    model: "No human writes code and no human reviews diffs (Level 5).",
    mechanisms:
      "Natural-language specs (NLSpecs), Graphviz DOT pipelines with conditional cycles, hidden holdout scenarios, Digital Twin Universe, and a separate satisfaction judge.",
    takeaway:
      "Removing human diff review only works if you replace it with external behavioral tests the coding agent cannot inspect or game.",
  },
  {
    name: "Stripe Minions",
    access: { kind: "internal", label: "Internal only" },
    links: [
      {
        label: "Blog Part 1",
        href: "https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents",
      },
      {
        label: "Part 2",
        href: "https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2",
      },
    ],
    model: "Unattended one-shot background agents merging 1,000+ PRs a week in an existing enterprise codebase.",
    mechanisms:
      "Blueprints that alternate deterministic steps (git, lint, test, PR) with bounded agent steps, pre-warmed devboxes, and curated internal MCP servers (Toolshed).",
    takeaway:
      "Keep the workflow deterministic and confine model reasoning to narrow, well-tooled steps.",
  },
  {
    name: "OpenAI Symphony, Harness Engineering & Performance Factory",
    access: { kind: "open", label: "Open Source (Symphony)" },
    links: [
      { label: "openai/symphony", href: "https://github.com/openai/symphony" },
      { label: "Harness Engineering", href: "https://openai.com/index/harness-engineering/" },
      {
        label: "Performance Factory",
        href: "https://openai.com/index/how-openai-performance-factory-keeps-chatgpt-fast/",
      },
    ],
    model: "Issue tracker & telemetry alerts as control planes; Agent = Model + Harness.",
    mechanisms:
      "Repo-owned WORKFLOW.md, continuous poll/dispatch/reconcile daemon, isolated per-issue workspaces, and closed-loop telemetry triage (alert → investigate → patch → independent Codex challenge → post-deploy check).",
    takeaway:
      "Fix the environment instead of lengthening prompts, and close the outer loop by routing production alerts back into automated root-cause and verification.",
  },
  {
    name: "Anthropic Claude Ship",
    access: { kind: "hosted", label: "Commercial" },
    links: [
      { label: "Introducing Claude Ship", href: "https://claude.com/blog/introducing-claude-ship" },
    ],
    model: "Automates everything after a PR opens—turning human-in-the-loop review bottlenecks into policy-governed shipping.",
    mechanisms:
      "Adversarially verified Code Review, PR Steward (fixes failing CI, merge conflicts, and review comments without merge rights), and policy-driven Claude Approvals (approves routine changes, escalates risky diffs).",
    takeaway:
      "When code generation gets cheap, review and PR maintenance become the bottleneck—separate fixing rights from approval rights using declarative risk policies.",
  },
  {
    name: "Cloudflare + Astro Software Factory (Flue)",
    access: { kind: "open", label: "Open Source" },
    links: [
      {
        label: "Cloudflare Blog",
        href: "https://blog.cloudflare.com/how-we-built-a-software-factory-to-drive-astros-github-issue-count-to-zero/",
      },
      { label: "withastro/flue", href: "https://github.com/withastro/flue" },
      { label: "withastro/factory", href: "https://github.com/withastro/factory" },
    ],
    model: "Live open-source maintenance factory on withastro/astro that cut open GitHub issues by >85% without issue bankruptcy (Cloudflare ADLC).",
    mechanisms:
      "GitHub label-driven state machine dispatched via Cloudflare Workers & Durable Objects, passing structured artifacts across isolated Flue subagents (reproduce → diagnose → verify → fix) and publishing preview releases onto issues.",
    takeaway:
      "Splitting triage, sandbox reproduction, diagnosis, and patching into artifact-passing subagents scales real open-source maintenance—and exposes codebase blind spots when agents fail.",
  },
  {
    name: "Vercel eve Software Factory",
    access: { kind: "open", label: "Open Source · Template" },
    links: [
      { label: "Introducing eve", href: "https://vercel.com/blog/introducing-eve" },
      {
        label: "eve-software-factory-template",
        href: "https://github.com/vercel-labs/eve-software-factory-template",
      },
      { label: "eve.dev", href: "https://eve.dev" },
    ],
    model: "Filesystem-first durable agent framework used internally at Vercel (e.g. AI SDK factory) with an official deployable Foreman software factory template.",
    mechanisms:
      "Directory-structured agents (agent.ts, instructions.md, tools/, skills/), checkpointed durable execution, Vercel/Docker sandboxes, and a 4-station pipeline (Classifier → Analyst → Implementer → blind cross-vendor Reviewer) that opens Draft PRs with no merge permission.",
    takeaway:
      "A blind reviewer from a different model vendor—combined with intentionally omitting merge rights—delivers high-signal automated Draft PRs while keeping humans at the final gate.",
  },
  {
    name: "Uber Software Factory",
    access: { kind: "internal", label: "Internal only" },
    links: [
      {
        label: "Uber Engineering Blog",
        href: "https://www.uber.com/blog/efficient-software-factory/",
      },
    ],
    model: "Enterprise-scale managed software factory where >70% of PRs are agent-attributed across 3,600+ managed skills (30,000+ daily invocations).",
    mechanisms:
      "Six platform pillars—Model Gateway, on-demand CLI/MCP Gateway (cutting 50K+ token MCP startup tax), Agentified Dev Pods, Managed Skills Marketplace, a 24M+ entity Context Graph, and dynamic cost-equation model routing.",
    takeaway:
      "At scale, unit economics make or break the factory: lazy tool loading, context graphs, caching, and dynamic model routing kept spend flat through 9.4× volume growth.",
  },
  {
    name: "Shopify River",
    access: { kind: "internal", label: "Internal only" },
    links: [
      { label: "Under the River", href: "https://shopify.engineering/under-the-river" },
    ],
    model: "Slack-native internal coding agent co-authoring ~1 in 8 merged PRs across Shopify's World monorepo—explicitly barred from private DMs.",
    mechanisms:
      "Public Slack channel invocation (@river) backed by the World monorepo, Nix reproducible sandboxes (Aquifer / Remote Dev), shared organizational memory, and closed-loop verification.",
    takeaway:
      "Forcing background agents to work only in public channels turns every automated run into shared team memory and peer-auditable engineering craft.",
  },
  {
    name: "Ramp Inspect",
    access: { kind: "internal", label: "Internal only" },
    links: [
      {
        label: "Why We Built Inspect",
        href: "https://builders.ramp.com/blog/why-we-built-our-own-background-agent",
      },
    ],
    model: "Multiplayer background coding agent merging ~30% of production PRs across engineering and product teams.",
    mechanisms:
      "Snapshot-cached cloud sandboxes (Modal), multi-surface entry points (Slack, Chrome extension, Linear, web UI), and shared live sessions humans can join mid-run.",
    takeaway:
      "Fast pre-warmed sandboxes and low-friction triggers matter as much as model quality for driving real adoption across a team.",
  },
  {
    name: "GitHub Agentic Workflows (gh-aw)",
    access: { kind: "open", label: "Open Source" },
    links: [{ label: "github/gh-aw", href: "https://github.com/github/gh-aw" }],
    model: "CI-native continuous AI workflows authored in Markdown + YAML and compiled into locked-down GitHub Actions.",
    mechanisms:
      "Read-only defaults, sandboxed Actions runners, and explicit \"safe outputs\" that gate every write, issue comment, or PR mutation.",
    takeaway:
      "Compile high-level agent intent down to strict, least-privilege CI primitives so agents cannot exfiltrate tokens or mutate outside declared outputs.",
  },
  {
    name: "Gas Town → Gas City (Steve Yegge)",
    access: { kind: "open", label: "Open Source" },
    links: [
      { label: "gastownhall/gastown", href: "https://github.com/gastownhall/gastown" },
      { label: "github.com/steveyegge", href: "https://github.com/steveyegge" },
    ],
    model: "Multi-agent fleet orchestration backed by a durable work ledger and mechanical guardrails.",
    mechanisms:
      "Beads (Git/Dolt-backed issue graph), city.toml, Rigs (repo boundaries), Formulas (workflow recipes), Packs, and outbound event streams.",
    takeaway:
      "Context windows reset; durable state has to live outside the agent. Watch out for over-constraining the fleet and flooding downstream reviewers.",
  },
  {
    name: "Spotify Honk + Fleetshift",
    access: { kind: "internal", label: "Internal only" },
    links: [
      {
        label: "1,500+ PRs Later (Honk)",
        href: "https://engineering.atspotify.com/2025/11/1500-prs-later-spotifys-journey-with-our-background-coding-agent-honk-part-1/",
      },
    ],
    model: "Fleet-wide background migrations across hundreds of microservices.",
    mechanisms:
      "Backstage Software Catalog (catalog-info.yaml) as shared context paired with strict automated verifiers.",
    takeaway:
      "Existing platform metadata doubles as an accurate map of service boundaries for coding agents.",
  },
  {
    name: "Factory (Droids, Workstreams & OpenCompute)",
    access: { kind: "hosted", label: "Commercial · BYO Compute" },
    links: [
      { label: "factory.com", href: "https://factory.com" },
      { label: "Factory Docs", href: "https://docs.factory.ai" },
    ],
    model: "Commercial agent-native software factory combining multi-model Droids, long-horizon multiplayer Workstreams, and customer-VPC sandboxes (OpenCompute).",
    mechanisms:
      "Orchestrated Workstreams (evolved from Missions) spawning fresh scoped worker sessions over shared spec filesystems, Agent Readiness repository scoring (8 pillars × 5 maturity levels via /readiness-report & /readiness-fix), Droid Shield pre-commit secret scanning, headless droid exec, and outbound-only OpenCompute sandboxes inside customer K8s/EC2/on-prem.",
    takeaway:
      "Explicitly measuring and fixing 'Agent Readiness' before turning on autonomous fleets proves that repo hygiene—fast builds, reliable tests, clear docs, and observability—is the true prerequisite for Level 4 delivery, while BYO-compute sandboxes solve enterprise data residency.",
  },
  {
    name: "Linear (Code, Loops & Reviews)",
    access: { kind: "hosted", label: "Hosted · Agent API" },
    links: [
      { label: "Linear Agents", href: "https://linear.app/agents" },
      { label: "Linear Changelog", href: "https://linear.app/changelog" },
    ],
    model: "The issue tracker absorbs the factory: native cloud Coding Sessions, plain-language Loops, and unified Diffs + Review Agent inside Linear.",
    mechanisms:
      "Managed cloud sandboxes (running Claude Code or Codex with BYOK) with live preview browser screenshots, scheduled/event Loops, noise-reduced Linear Diffs + Review Agent, and an open AgentSession/AgentActivity SDK for external agents.",
    takeaway:
      "Putting cloud sandboxes, visual diffs, and a standardized AgentSession lifecycle directly inside the tracker removes context-switching—and turns the tracker into a universal control plane for external factories like `ffimpl` too.",
  },
  {
    name: "Warp Factories & Open Factory Spec (OFS)",
    access: { kind: "spec", label: "Open Spec · Hosted" },
    links: [
      { label: "warpdotdev/open-factory-spec", href: "https://github.com/warpdotdev/open-factory-spec" },
      { label: "warp-factory-examples", href: "https://github.com/warpdotdev/warp-factory-examples" },
    ],
    model: "Multi-file declarative factory spec (`factory.yaml` + Markdown roles/scorers) run on Warp's Oz cloud ambient-agent platform.",
    mechanisms:
      "Directory-scoped `workers/*/worker.md` with a coordinating `foreman`, `blueprint.stages` with approval gates, `runners/*.yaml` cloud sandboxes, LLM-as-a-judge `scorers/*/scorer.md`, and SHA-pinned `benchmarks/`.",
    takeaway:
      "Separating a version-controlled factory spec from its execution runtime enables portable evaluation and replay—and lets local runtimes like `ffimpl` compile OFS definitions down to deterministic pipelines.",
  },
  {
    name: "Ralph Wiggum Loop (Geoffrey Huntley)",
    access: { kind: "open", label: "Open Source" },
    links: [
      { label: "how-to-ralph-wiggum", href: "https://github.com/ghuntley/how-to-ralph-wiggum" },
    ],
    model: "Minimalist loop engineering (\"Ralph is a Bash loop\"): one task per fresh context window.",
    mechanisms:
      "Headless CLI coding agent wrapped in a simple shell loop reading a persistent spec/task file, committing one item, and wiping the context window before the next iteration.",
    takeaway:
      "Resetting context every iteration prevents context rot—git history and a durable task file often beat elaborate multi-agent chat memory.",
  },
];

const FIVE_PROPERTIES = [
  {
    num: "01",
    name: "Deterministic skeleton, agentic muscle",
    detail:
      "The outer loop is a plain state machine or directed graph with bounded retries. Models run inside scoped nodes rather than deciding their own workflow.",
  },
  {
    num: "02",
    name: "Hard workspace isolation",
    detail:
      "Each issue runs in its own sandbox (git worktree, container, or ephemeral devbox). Failed runs stay off main and parallel workers do not clobber each other.",
  },
  {
    num: "03",
    name: "Separate generator and evaluator",
    detail:
      "Models are unreliable judges of their own output. Verification comes from compilers, test suites, hidden holdout scenarios, or an independent reviewer.",
  },
  {
    num: "04",
    name: "Durable externalized state",
    detail:
      "Issue status, retry counts, diffs, and events live in files or databases outside the prompt window, so work can pause, resume, and be audited.",
  },
  {
    num: "05",
    name: "Mechanical budgets and escalation gates",
    detail:
      "Hard caps on retries, tokens, diff size, and protected paths, plus configurable human checkpoints, keep autonomy predictable and tunable.",
  },
];

const EIGHT_PRIMITIVES = [
  {
    key: "backlog",
    role: "Work ledger",
    detail: "Tracks specs and issue states (todo, in_progress, in_review, done, blocked) across context resets.",
    standards: "JSONL beads, GitHub Issues",
    chapterIdx: 0,
    chapterLabel: "Ch 01",
  },
  {
    key: "repo",
    role: "Code & context",
    detail: "Versioned source tree plus repo-level instructions and service metadata loaded automatically.",
    standards: "AGENTS.md, catalog-info.yaml",
    chapterIdx: 0,
    chapterLabel: "Ch 01–02",
  },
  {
    key: "sandbox",
    role: "Isolation",
    detail: "Per-issue execution boundary (such as a git worktree) paired with a serialized merge queue.",
    standards: "git worktree",
    chapterIdx: 1,
    chapterLabel: "Ch 02",
  },
  {
    key: "workers / teams",
    role: "Execution",
    detail: "Deterministic commands or AI agents (model + skills + tools), composable into specialist teams.",
    standards: "SKILL.md, MCP, ACP, JSON-RPC 2.0",
    chapterIdx: 4,
    chapterLabel: "Ch 01, 02, 05",
  },
  {
    key: "pipeline",
    role: "Flow & retries",
    detail: "Directed graph of stages with bounded on_fail edges that feed failure diagnostics back to workers.",
    standards: "JSON Schema, Graphviz DOT",
    chapterIdx: 2,
    chapterLabel: "Ch 03",
  },
  {
    key: "gates",
    role: "Verification",
    detail: "Shell CI checks, hidden holdout suites, policy guardrails, independent AI review, and human sign-off.",
    standards: "Holdout suites, policy rules",
    chapterIdx: 3,
    chapterLabel: "Ch 04",
  },
  {
    key: "target",
    role: "Delivery",
    detail: "Where verified changes land: local versioned release folders, preview servers, or production targets.",
    standards: "Release manifests",
    chapterIdx: 0,
    chapterLabel: "Ch 01",
  },
  {
    key: "events / probes",
    role: "Telemetry loop",
    detail: "Append-only event log for replay and auditing, plus post-deploy probes that file regression tickets.",
    standards: "CloudEvents 1.0, OTel GenAI",
    chapterIdx: 5,
    chapterLabel: "Ch 06",
  },
];

const DISCIPLINE_SHIFT = [
  {
    layer: "Prompt engineering",
    scope: "Single turn",
    focus: "Wording instructions for a stateless model.",
    limit: "Fragile when tasks span files, tools, or multi-step verification.",
    chapterIdx: null as number | null,
    chapterLabel: "Baseline",
  },
  {
    layer: "Harness engineering",
    scope: "Environment around the model",
    focus: "Repo context (AGENTS.md), isolated sandboxes, MCP tools, holdout tests, and policy caps.",
    limit: "Makes individual attempts safe and grounded, but still one-shot without feedback.",
    chapterIdx: 1,
    chapterLabel: "Ch 02, 04",
  },
  {
    layer: "Loop engineering",
    scope: "Concentric feedback cycles",
    focus: "Bounded retries (on_fail + stderr), inner tool-use loops (max_turns), and outer backlog/probe reconciliation.",
    limit: "Needs explicit topology once work fans out across specialists and conditional branches.",
    chapterIdx: 2,
    chapterLabel: "Ch 03, 06, 09",
  },
  {
    layer: "Graph engineering",
    scope: "Full factory topology",
    focus: "Explicit directed graphs with bounded cycles, fan-out teams, conditional gates, and DOT/Mermaid export.",
    limit: "Inspectable, diffable, and schedulable before any model runs.",
    chapterIdx: 4,
    chapterLabel: "Ch 05–06",
  },
];

const EXEC_PROOF_POINTS = [
  {
    metric: "1,000+ / wk",
    org: "Stripe (Minions)",
    detail: "Unattended background changes merged weekly inside an existing enterprise codebase.",
  },
  {
    metric: ">70% of PRs",
    org: "Uber Software Factory",
    detail: "Agent-attributed production changes with flat unit spend across 9.4× volume growth.",
  },
  {
    metric: ">85% drop",
    org: "Cloudflare + Astro",
    detail: "Reduction in open issue backlog using structured triage-to-verified-fix pipelines.",
  },
  {
    metric: "~1 in 8 PRs",
    org: "Shopify (River)",
    detail: "Production changes co-authored in public team channels with shared auditability.",
  },
];

const EXEC_SHIFT_ROWS = [
  {
    dimension: "How work moves",
    traditional: "Manual handoffs across intake, build, QA, security, and release; work stalls in ticket queues.",
    factory: "Standardized, repeatable pipeline from business specification to verified release with automated handoffs.",
  },
  {
    dimension: "Role of AI",
    traditional: "Ad-hoc individual copilots (\"faster typing\") with inconsistent quality and no shared audit trail.",
    factory: "Bounded specialist workers operating inside governed steps with full cost, activity, and decision logs.",
  },
  {
    dimension: "Where humans spend time",
    traditional: "Writing routine code, chasing broken builds, and manually reviewing every low-risk line.",
    factory: "Clarifying intent and specs, setting policy/risk boundaries, resolving architecture tradeoffs, and owning release approval.",
  },
  {
    dimension: "Quality & risk control",
    traditional: "Late-stage manual QA and periodic security reviews that either slow delivery or miss edge cases.",
    factory: "Mechanical guardrails on every change: isolated environments, independent automated checks, protected sensitive files, and hard spend caps.",
  },
  {
    dimension: "Economics & backlog debt",
    traditional: "High fixed overhead per change; maintenance and migrations crowd out strategic product work.",
    factory: "Predictable unit cost per completed change; routine maintenance, upgrades, and fixes scale without linear headcount growth.",
  },
  {
    dimension: "Vendor & lock-in risk",
    traditional: "Multi-year lock-in to proprietary enterprise suites or a single AI vendor's opaque black box.",
    factory: "Portable operating blueprint separated from any one AI model or tool—swap underlying models as capabilities and prices shift.",
  },
];

const EXEC_PRINCIPLES = [
  {
    title: "Governance beats better prompts",
    body: "Safety comes from mechanical rules—isolated sandboxes, independent automated checks, spend caps, and explicit human sign-off—never from hoping an AI model behaves.",
  },
  {
    title: "Dial autonomy up gradually",
    body: "This is not an all-or-nothing switch. Start with human-approved drafts on well-scoped maintenance work, measure pass rates and cost per change, and expand only where verification earns trust.",
  },
  {
    title: "Own the factory, not the model",
    body: "Models commoditize every quarter. The durable enterprise advantage is your specifications, automated verification suites, and governance rules.",
  },
];

const AUTONOMY_LEVELS: Array<{
  level: string;
  name: string;
  aiRole: string;
  humanRole: string;
  examples: string;
  chapterIdx: number | null;
  chapterLabel: string;
  sweetSpot?: boolean;
}> = [
  {
    level: "L0",
    name: "Classic DevOps",
    aiRole: "None — deterministic build, test, and release scripts.",
    humanRole: "Writes every change, reviews every diff, operates pipelines.",
    examples: "Traditional CI/CD",
    chapterIdx: 0,
    chapterLabel: "Ch 01",
  },
  {
    level: "L1",
    name: "Individual Copilot",
    aiRole: "Autocomplete and inline chat inside a developer's editor.",
    humanRole: "Drives every edit, test run, and review manually.",
    examples: "GitHub Copilot, Cursor Tab",
    chapterIdx: null,
    chapterLabel: "Baseline",
  },
  {
    level: "L2",
    name: "Scoped Apprentice",
    aiRole: "Implements one well-defined ticket inside an isolated workspace.",
    humanRole: "Writes the spec, inspects the diff, fixes test failures, merges.",
    examples: "Single-turn background agents",
    chapterIdx: 1,
    chapterLabel: "Ch 02",
  },
  {
    level: "L3",
    name: "Self-Healing Loop",
    aiRole: "Builds, runs automated checks, reads failures, and iterates before handoff.",
    humanRole: "Reviews verified Draft changes and owns merge approval.",
    examples: "Ralph Loop, Linear Code (draft)",
    chapterIdx: 2,
    chapterLabel: "Ch 03",
    sweetSpot: true,
  },
  {
    level: "L4",
    name: "Governed Factory",
    aiRole: "Runs multi-stage pipelines (triage → build → hidden checks → AI review) across a fleet.",
    humanRole: "Sets policies, risk boundaries, and budgets; approves escalations and final merges.",
    examples: "Stripe Minions, Uber, Factory.com, Shopify River, Vercel eve, Warp OFS",
    chapterIdx: 3,
    chapterLabel: "Ch 04–05",
    sweetSpot: true,
  },
  {
    level: "L5",
    name: "Dark Factory",
    aiRole: "Specs go in; independently verified software ships and self-heals from production signals.",
    humanRole: "Designs specs, hidden evaluation suites, and guardrails (no line-by-line diff review).",
    examples: "StrongDM Dark Factory, OpenAI Performance Factory",
    chapterIdx: 5,
    chapterLabel: "Ch 04 / 06",
  },
];

export function FoundationsView({
  onSelectChapter,
  onGoToSecurity,
  onGoToTools,
}: FoundationsViewProps) {
  const scrollToSection = (id: string) => {
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <article className="doc-page">
      <div className="doc-shell">
        <header className="doc-header">
          <div className="doc-meta">00 / FOUNDATIONS</div>
          <h2>Software Factories from First Principles</h2>
          <p className="doc-intro">
            Software delivery is shifting from handcrafted, ticket-by-ticket enterprise IT toward
            governed, repeatable <strong>software factories</strong>—delivery systems that turn clear
            specifications into tested, reviewable software with measurable quality and cost controls.
            Start with the 2-minute Executive Summary below, or jump straight to the{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("universal-properties")}>
              five universal properties
            </button>
            ,{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("eight-primitives")}>
              eight primitives
            </button>
            ,{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("state-of-the-art")}>
              state of the art
            </button>
            , or{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("architecture-comparator")}>
              architecture comparator
            </button>
            .
          </p>
          <div className="doc-actions">
            <button type="button" className="doc-primary-btn" onClick={() => onSelectChapter(0)}>
              Start Interactive Walkthrough (Ch 01) →
            </button>
            <button type="button" className="secondary-btn" onClick={() => scrollToSection("technical-foundations")}>
              Skip to Technical Deep Dive ↓
            </button>
          </div>
        </header>

        <section className="exec-brief" aria-labelledby="exec-brief-heading">
          <div className="exec-brief-head">
            <span className="exec-eyebrow">EXECUTIVE SUMMARY · ~2 MIN READ · NON-TECHNICAL OVERVIEW</span>
            <h3 id="exec-brief-heading">
              Moving from Traditional Enterprise Software to a Software Factory Operating Model
            </h3>
          </div>

          <div className="exec-prose">
            <p>
              <strong>The bottleneck is no longer writing code—it is safely verifying and shipping it.</strong>{" "}
              Traditional enterprise software delivery was designed around human-speed handoffs: long
              requirements cycles, manual QA queues, and bespoke project builds where maintenance
              steadily crowds out new capabilities. Giving individual engineers AI copilots speeds up
              typing, but leaves the surrounding delivery system untouched—often creating a backlog of
              unreviewed code rather than faster business outcomes.
            </p>
            <p>
              A <strong>software factory</strong> redesigns the delivery system itself. Clear
              specifications enter at the front; isolated automated workers build and self-correct
              against objective quality checks in the middle; independent verification gates enforce
              security, budget, and compliance rules; and humans focus their attention on{" "}
              <em>what matters most</em>: defining intent, managing risk boundaries, and approving what
              ships.
            </p>
          </div>

          <div className="exec-proof-grid" aria-label="Real-world enterprise proof points">
            {EXEC_PROOF_POINTS.map((p) => (
              <div key={p.org} className="exec-proof-card">
                <span className="exec-proof-metric">{p.metric}</span>
                <span className="exec-proof-org">{p.org}</span>
                <p className="exec-proof-detail">{p.detail}</p>
              </div>
            ))}
          </div>

          <div className="exec-subsection">
            <h4>Traditional Enterprise Software vs. Software Factory</h4>
            <div className="doc-table-wrap">
              <table className="doc-table exec-shift-table">
                <thead>
                  <tr>
                    <th>Dimension</th>
                    <th>Traditional Enterprise Software</th>
                    <th>Software Factory Operating Model</th>
                  </tr>
                </thead>
                <tbody>
                  {EXEC_SHIFT_ROWS.map((row) => (
                    <tr key={row.dimension}>
                      <td className="col-name">
                        <div className="sys-title">{row.dimension}</div>
                      </td>
                      <td className="exec-col-old">{row.traditional}</td>
                      <td className="exec-col-new">{row.factory}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="exec-subsection">
            <h4>Levels of Software Factory Autonomy (L0 → L5)</h4>
            <p className="exec-subnote">
              Like self-driving car levels, autonomy is a dial—not a binary switch. Most enterprises
              sit at <strong>L0–L1</strong> today and target <strong>L3–L4</strong> (governed pipelines
              with explicit human approval) long before considering L5.
            </p>
            <div className="doc-table-wrap">
              <table className="doc-table compact exec-autonomy-table">
                <thead>
                  <tr>
                    <th>Level</th>
                    <th>Stage</th>
                    <th>What AI does</th>
                    <th>Human role</th>
                    <th>Examples</th>
                    <th>Walkthrough</th>
                  </tr>
                </thead>
                <tbody>
                  {AUTONOMY_LEVELS.map((row) => (
                    <tr key={row.level} className={row.sweetSpot ? "exec-sweet-spot" : ""}>
                      <td className="col-code">
                        <span className={`exec-level-pill ${row.sweetSpot ? "target" : ""}`}>
                          {row.level}
                        </span>
                      </td>
                      <td className="col-nowrap">
                        <div className="sys-title">{row.name}</div>
                        {row.sweetSpot && <span className="exec-target-tag">Enterprise target</span>}
                      </td>
                      <td>{row.aiRole}</td>
                      <td>{row.humanRole}</td>
                      <td className="col-muted">{row.examples}</td>
                      <td className="col-nowrap">
                        {row.chapterIdx !== null ? (
                          <button
                            type="button"
                            className="doc-inline-link"
                            onClick={() => onSelectChapter(row.chapterIdx!)}
                          >
                            {row.chapterLabel} →
                          </button>
                        ) : (
                          <span className="col-muted">{row.chapterLabel}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="exec-subsection">
            <h4>What Readiness Looks Like in Practice (Live Dogfood Snapshot)</h4>
            <p className="exec-subnote">
              Moving from L1 to L3–L4 starts with auditing your repository—not chasing a newer model.
              Here is <code>ffimpl readiness</code> run honestly against this repository itself,
              showing both what passes and where gaps remain:
            </p>
            <div className="exec-dogfood-box">
              <pre className="readiness-terminal exec-dogfood-pre">{`$ npx @ffimpl/cli readiness . --config examples/self-host/factory.yml

Agent Readiness: factory-factory-impl — 76/100 (L4 Governed Factory Ready)

  Agent Context & Docs                 ██████░░░░  60%  (3/4)
  Style, Linting & Types               ██████░░░░  57%  (1/2)
  Build System & CI                    ██████████ 100%  (3/3)
  Testing & Independent Verification   █████░░░░░  50%  (1/3)
  Sandboxes & Dev Environment          ██████████ 100%  (3/3)
  Factory Pipeline & Feedback Loops    ██████████ 100%  (3/3)
  Security & Governance                ██████████ 100%  (3/3)
  Observability & Replayability        ████░░░░░░  40%  (1/3)`}</pre>
              {onGoToTools && (
                <div className="exec-dogfood-foot">
                  <span>
                    Want to benchmark your own organization&apos;s repository right now? Toggle your
                    current practices live in the browser—no install required.
                  </span>
                  <button
                    type="button"
                    className="doc-primary-btn"
                    onClick={() => onGoToTools("readiness")}
                  >
                    Score Your Repo Interactively →
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="exec-subsection">
            <h4>Three Ground Rules for Transformation Leaders</h4>
            <div className="exec-principles-grid">
              {EXEC_PRINCIPLES.map((item, idx) => (
                <div key={item.title} className="exec-principle-card">
                  <span className="exec-principle-num">0{idx + 1}</span>
                  <h5>{item.title}</h5>
                  <p>{item.body}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="exec-signpost">
            <div className="exec-signpost-copy">
              <strong>How to explore this site without reading code</strong>
              <span>
                Inspect how risk and human oversight work in <strong>Security</strong>, click through a
                live operator dashboard in <strong>Tools → Control Plane Preview</strong>, or jump
                straight to the{" "}
                <button type="button" className="doc-inline-link" onClick={() => scrollToSection("state-of-the-art")}>
                  16 real-world systems
                </button>{" "}
                and{" "}
                <button type="button" className="doc-inline-link" onClick={() => scrollToSection("architecture-comparator")}>
                  interactive architecture comparator
                </button>{" "}
                below.
              </span>
            </div>
            <div className="exec-signpost-actions">
              {onGoToSecurity && (
                <button type="button" className="secondary-btn" onClick={onGoToSecurity}>
                  Governance &amp; Security →
                </button>
              )}
              {onGoToTools && (
                <button type="button" className="secondary-btn" onClick={() => onGoToTools("preview")}>
                  Operator UI Preview →
                </button>
              )}
              <button type="button" className="doc-primary-btn" onClick={() => scrollToSection("technical-foundations")}>
                Technical Deep Dive ↓
              </button>
            </div>
          </div>
        </section>

        <div id="technical-foundations" className="exec-divider">
          <span>TECHNICAL DEEP DIVE · ARCHITECTURE, PRIMITIVES &amp; BENCHMARKS</span>
        </div>

        <nav className="foundations-toc" aria-label="Technical sections">
          <button type="button" className="tools-mini-btn" onClick={() => scrollToSection("universal-properties")}>
            1. Five Properties
          </button>
          <button type="button" className="tools-mini-btn" onClick={() => scrollToSection("engineering-layers")}>
            2. Engineering Layers
          </button>
          <button type="button" className="tools-mini-btn" onClick={() => scrollToSection("eight-primitives")}>
            3. Eight Primitives
          </button>
          <button type="button" className="tools-mini-btn" onClick={() => scrollToSection("state-of-the-art")}>
            4. State of the Art (16)
          </button>
          <button type="button" className="tools-mini-btn" onClick={() => scrollToSection("architecture-comparator")}>
            5. Architecture Comparator
          </button>
        </nav>

        <section id="universal-properties" className="doc-section">
          <h3>1. Five universal properties</h3>
          <p className="doc-sub">
            Across different languages, team sizes, and autonomy levels, working software factories
            converge on the same five rules.
          </p>

          <ol className="spec-list">
            {FIVE_PROPERTIES.map((prop) => (
              <li key={prop.num} className="spec-row">
                <span className="spec-num">{prop.num}</span>
                <div>
                  <div className="spec-title">{prop.name}</div>
                  <p className="spec-detail">{prop.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section id="engineering-layers" className="doc-section">
          <h3>2. Prompt, harness, loop, and graph engineering</h3>
          <p className="doc-sub">
            Building a software factory shifts engineering effort up four layers. Each layer wraps the
            one below it rather than replacing it.
          </p>

          <div className="doc-table-wrap">
            <table className="doc-table compact">
              <thead>
                <tr>
                  <th>Discipline</th>
                  <th>Scope</th>
                  <th>What you engineer</th>
                  <th>Where to see it</th>
                </tr>
              </thead>
              <tbody>
                {DISCIPLINE_SHIFT.map((row) => (
                  <tr key={row.layer}>
                    <td className="col-nowrap">
                      <div className="sys-title">{row.layer}</div>
                    </td>
                    <td className="col-muted">{row.scope}</td>
                    <td>{row.focus}</td>
                    <td className="col-nowrap">
                      {row.chapterIdx !== null ? (
                        <button
                          type="button"
                          className="doc-inline-link"
                          onClick={() => onSelectChapter(row.chapterIdx!)}
                        >
                          {row.chapterLabel} →
                        </button>
                      ) : (
                        <span className="col-muted">{row.chapterLabel}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="eight-primitives" className="doc-section">
          <h3>3. Eight primitives in FactoryFactoryImpl</h3>
          <p className="doc-sub">
            Every primitive is backed by a swappable plugin interface (borrowed from Terraform&apos;s
            provider model) and leans on existing lightweight formats where possible. Select a chapter to
            jump straight to it.
          </p>

          <div className="doc-table-wrap">
            <table className="doc-table compact">
              <thead>
                <tr>
                  <th>Config key</th>
                  <th>Role</th>
                  <th>What it does</th>
                  <th>Standards / formats</th>
                  <th>First seen</th>
                </tr>
              </thead>
              <tbody>
                {EIGHT_PRIMITIVES.map((prim) => (
                  <tr key={prim.key}>
                    <td className="col-code">
                      <code>{prim.key}</code>
                    </td>
                    <td className="col-nowrap">{prim.role}</td>
                    <td>{prim.detail}</td>
                    <td className="col-muted">{prim.standards}</td>
                    <td className="col-nowrap">
                      <button
                        type="button"
                        className="doc-inline-link"
                        onClick={() => onSelectChapter(prim.chapterIdx)}
                      >
                        {prim.chapterLabel} →
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="state-of-the-art" className="doc-section">
          <h3>4. State of the art</h3>
          <p className="doc-sub">
            See how sixteen real-world software factories combine these{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("universal-properties")}>
              properties
            </button>{" "}
            and{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("eight-primitives")}>
              primitives
            </button>{" "}
            in practice—labeled by whether you can run them yourself (open source, open spec, or
            commercial) versus internal-only company systems documented via engineering blogs.
          </p>

          <div className="doc-table-wrap">
            <table className="doc-table">
              <thead>
                <tr>
                  <th>System</th>
                  <th>Operating model</th>
                  <th>Core mechanisms</th>
                  <th>Takeaway</th>
                </tr>
              </thead>
              <tbody>
                {SOTA_SYSTEMS.map((sys) => (
                  <tr key={sys.name}>
                    <td className="col-name">
                      <div className="sys-title">{sys.name}</div>
                      <div className="sys-badges">
                        <span className={`access-badge access-${sys.access.kind}`}>
                          {sys.access.label}
                        </span>
                      </div>
                      <div className="doc-links">
                        {sys.links.map((lnk, i) => (
                          <span key={lnk.href}>
                            {i > 0 && <span className="sep"> · </span>}
                            <a href={lnk.href} target="_blank" rel="noopener noreferrer">
                              {lnk.label} ↗
                            </a>
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>{sys.model}</td>
                    <td>{sys.mechanisms}</td>
                    <td className="col-strong">{sys.takeaway}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="architecture-comparator" className="doc-section">
          <h3>5. Interactive architecture comparator</h3>
          <p className="doc-sub">
            Map{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("state-of-the-art")}>
              all sixteen systems
            </button>
            —plus <code>ffimpl</code>—onto the{" "}
            <button type="button" className="doc-inline-link" onClick={() => scrollToSection("eight-primitives")}>
              eight factory primitives
            </button>{" "}
            above. Filter by scope, availability (usable today vs. internal-only), or required native
            primitives, inspect individual cells, or compare architectures side-by-side to see where
            they converge and where they intentionally diverge.
          </p>

          <ArchitectureComparator onSelectChapter={onSelectChapter} />
        </section>

        <footer className="doc-footer">
          <div className="doc-footer-note">
            Next up: Chapter 01 starts with a 22-line classic DevOps <code>factory.yml</code> (no AI
            yet) and runs the real engine live beside the config.
          </div>
          <button type="button" className="doc-primary-btn" onClick={() => onSelectChapter(0)}>
            Chapter 01: The Workshop →
          </button>
        </footer>
      </div>
    </article>
  );
}
