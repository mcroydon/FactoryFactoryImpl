import { ArchitectureComparator } from "./ArchitectureComparator";

interface FoundationsViewProps {
  onSelectChapter: (chapterIndex: number) => void;
}

interface SotaSystem {
  name: string;
  links: Array<{ label: string; href: string }>;
  model: string;
  mechanisms: string;
  takeaway: string;
}

const SOTA_SYSTEMS: SotaSystem[] = [
  {
    name: "StrongDM Dark Factory & Attractor",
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
    name: "Ramp Inspect",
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
    links: [{ label: "github/gh-aw", href: "https://github.com/github/gh-aw" }],
    model: "CI-native continuous AI workflows authored in Markdown + YAML and compiled into locked-down GitHub Actions.",
    mechanisms:
      "Read-only defaults, sandboxed Actions runners, and explicit \"safe outputs\" that gate every write, issue comment, or PR mutation.",
    takeaway:
      "Compile high-level agent intent down to strict, least-privilege CI primitives so agents cannot exfiltrate tokens or mutate outside declared outputs.",
  },
  {
    name: "Gas Town → Gas City (Steve Yegge)",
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
    name: "Warp Factories & Open Factory Spec (OFS)",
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

export function FoundationsView({ onSelectChapter }: FoundationsViewProps) {
  return (
    <article className="doc-page">
      <div className="doc-shell">
        <header className="doc-header">
          <div className="doc-meta">00 / FOUNDATIONS</div>
          <h2>Software Factories from First Principles</h2>
          <p className="doc-intro">
            A software factory turns backlog items or specifications into verified, deployed changes
            without interactive hand-holding. Before writing a line of <code>factory.yml</code>, here is
            what real-world systems actually do, the five properties they share, and the eight primitives
            we will build with in Chapters 01–06.
          </p>
          <aside className="doc-disclaimer" role="note">
            <span className="dev-disclaimer-tag">STATUS: PRE-1.0</span>
            <span>
              This interactive story and the accompanying <code>ffimpl</code> engine/CLI are in
              early development and are <strong>not suitable for production use</strong>. Treat them
              as an educational reference and isolated experimentation tool while schemas, sandboxing,
              and guardrails evolve.
            </span>
          </aside>
          <div className="doc-actions">
            <button type="button" className="doc-primary-btn" onClick={() => onSelectChapter(0)}>
              Start Chapter 01: The Workshop →
            </button>
          </div>
        </header>

        <section className="doc-section">
          <h3>1. State of the art</h3>
          <p className="doc-sub">
            Nine production and open-source systems that define how autonomous software factories work
            today.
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

        <section className="doc-section">
          <h3>2. Interactive architecture comparator</h3>
          <p className="doc-sub">
            Map the nine production systems—plus <code>ffimpl</code>—onto the eight factory primitives.
            Filter by scope or required native primitives, inspect individual cells, or compare
            architectures side-by-side to see where they converge and where they intentionally diverge.
          </p>

          <ArchitectureComparator onSelectChapter={onSelectChapter} />
        </section>

        <section className="doc-section">
          <h3>3. Five universal properties</h3>
          <p className="doc-sub">
            Across different languages, team sizes, and autonomy levels, the working factories converge
            on the same five rules.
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

        <section className="doc-section">
          <h3>4. Prompt, harness, loop, and graph engineering</h3>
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

        <section className="doc-section">
          <h3>5. Eight primitives in FactoryFactoryImpl</h3>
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
