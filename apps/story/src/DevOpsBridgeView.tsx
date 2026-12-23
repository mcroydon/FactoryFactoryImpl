interface DevOpsBridgeViewProps {
  onSelectChapter: (chapterIndex: number) => void;
  onGoToFoundations: () => void;
  onGoToSecurity: () => void;
  onGoToRoadmap?: () => void;
}

interface BridgeRow {
  classic: string;
  before: string;
  after: string;
  evidence: string;
  chapterIdx: number;
  chapterLabel: string;
}

const BRIDGE_ROWS: BridgeRow[] = [
  {
    classic: "Issue tracker",
    before: "Sprint boards and human status updates (Jira, Linear, GitHub Issues).",
    after: "Durable work ledger and dispatch queue that survives context resets.",
    evidence:
      "backlog.jsonl tracked state transitions, spawned parallel sub-beads from EPIC-1, and accepted auto-filed regressions.",
    chapterIdx: 4,
    chapterLabel: "Ch 05–06",
  },
  {
    classic: "Git & branching",
    before: "Manual feature branches and line-by-line PR reviews.",
    after: "Ephemeral git worktree sandboxes, a serialized merge queue, and repo context via AGENTS.md.",
    evidence:
      "Workers coded on isolated branches off main without conflicts while automatically loading AGENTS.md.",
    chapterIdx: 1,
    chapterLabel: "Ch 02",
  },
  {
    classic: "CI pipeline",
    before: "Red/green gate that runs after a human pushes a commit.",
    after: "Inner verification sensor that feeds stderr back into a bounded retry loop.",
    evidence:
      "calculateDiscount failed node --test on Attempt 1, routed error output back to coder, and passed on Attempt 2.",
    chapterIdx: 2,
    chapterLabel: "Ch 03",
  },
  {
    classic: "IaC & GitOps",
    before: "Declarative infrastructure reconciled via plan/apply (Terraform, Argo CD).",
    after: "Declarative factory topology (factory.yml or factory.ts) reconciled against open work.",
    evidence:
      "Every chapter validated into one Canonical JSON IR with plan/run and swappable provider plugins.",
    chapterIdx: 0,
    chapterLabel: "Ch 01–06",
  },
  {
    classic: "DevSecOps / policy",
    before: "Static compliance gates and OPA rules at deploy time.",
    after: "Mechanical guardrails (diff caps, protected paths, token budgets), hidden holdouts, and human gates.",
    evidence:
      "Hidden holdouts caught a shortcut in normalizeSlug; approval.mode toggled cleanly between Level 4 and Level 5.",
    chapterIdx: 3,
    chapterLabel: "Ch 04",
  },
  {
    classic: "Developer portal",
    before: "Human web UI for service ownership and scaffolding (Backstage).",
    after: "Machine-readable catalog-info.yaml, SKILL.md packs, and MCP tool bindings.",
    evidence:
      "planner, coder, and reviewer loaded SKILL.md instructions and service catalog metadata directly.",
    chapterIdx: 4,
    chapterLabel: "Ch 05",
  },
  {
    classic: "Observability",
    before: "Dashboards and pager alerts for human incident triage.",
    after: "Post-deploy health probes that emit CloudEvents and open backlog issues automatically.",
    evidence:
      "A 420ms cold-cache SLO breach on v0.1.1 auto-filed a regression ticket, warmed the cache, and cut v0.1.2.",
    chapterIdx: 5,
    chapterLabel: "Ch 06",
  },
];

const PROGRESSION = [
  { ch: "01", idx: 0, level: "L0", discipline: "Classic DevOps", name: "Workshop", added: "backlog, repo, shell worker, unit-tests gate, local-release" },
  { ch: "02", idx: 1, level: "L2", discipline: "Harness engineering", name: "Apprentice", added: "sandbox (git-worktree), coding-agent, AGENTS.md context" },
  { ch: "03", idx: 2, level: "L3", discipline: "Loop engineering", name: "Self-Heal", added: "syntax gate + bounded on_fail retry loop with stderr feedback" },
  { ch: "04", idx: 3, level: "L4↔L5", discipline: "Harness + policy", name: "Holdouts", added: "hidden holdout-suite, policy guardrails, human gate (required/auto)" },
  { ch: "05", idx: 4, level: "L4.5", discipline: "Graph engineering", name: "Assembly Line", added: "concurrency: 2, fan-out team, SKILL.md, MCP tools, catalog-info.yaml" },
  { ch: "06", idx: 5, level: "L5", discipline: "Outer loop + graph", name: "Closed Loop", added: "run/24h budgets & circuit breakers, swappable plugins, post-merge & outer probes → backlog edge" },
];

export function DevOpsBridgeView({
  onSelectChapter,
  onGoToFoundations,
  onGoToSecurity,
  onGoToRoadmap,
}: DevOpsBridgeViewProps) {
  return (
    <article className="doc-page">
      <div className="doc-shell">
        <header className="doc-header">
          <div className="doc-meta">07 / DEVOPS BRIDGE</div>
          <h2>From Classic DevOps to Neo-Factories</h2>
          <p className="doc-intro">
            Across Chapters 01–06, the factory grew from a 22-line deterministic pipeline into a
            closed-loop multi-agent system. Every classic DevOps tool stayed in place—its role shifted
            from a human UI to a machine-readable control surface for workers and verifiers.
          </p>
        </header>

        <section className="doc-section">
          <h3>1. Primitive-by-primitive summary</h3>
          <p className="doc-sub">
            How each familiar DevOps component mapped to what ran in the chapters above.
          </p>

          <div className="doc-table-wrap">
            <table className="doc-table">
              <thead>
                <tr>
                  <th>Classic DevOps</th>
                  <th>Human-speed role</th>
                  <th>Neo-factory role</th>
                  <th>Demonstrated in</th>
                </tr>
              </thead>
              <tbody>
                {BRIDGE_ROWS.map((row) => (
                  <tr key={row.classic}>
                    <td className="col-name">
                      <div className="sys-title">{row.classic}</div>
                    </td>
                    <td>{row.before}</td>
                    <td>{row.after}</td>
                    <td className="col-strong">
                      <div>{row.evidence}</div>
                      <button
                        type="button"
                        className="doc-inline-link block-link"
                        onClick={() => onSelectChapter(row.chapterIdx)}
                      >
                        Revisit {row.chapterLabel} →
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="doc-section">
          <h3>2. How autonomy was earned: harness, loop, and graph engineering</h3>
          <p className="doc-sub">
            Each move up the autonomy scale came from engineering the surrounding harness, concentric
            feedback loops (tool loop, retry loop, outer reconciliation loop), and explicit pipeline
            graph—never from a longer prompt.
          </p>

          <div className="doc-table-wrap">
            <table className="doc-table compact">
              <thead>
                <tr>
                  <th>Chapter</th>
                  <th>Level</th>
                  <th>Discipline</th>
                  <th>Stage</th>
                  <th>Primitives added to factory.yml</th>
                </tr>
              </thead>
              <tbody>
                {PROGRESSION.map((row) => (
                  <tr key={row.ch}>
                    <td className="col-code">
                      <button
                        type="button"
                        className="doc-inline-link"
                        onClick={() => onSelectChapter(row.idx)}
                      >
                        Ch {row.ch}
                      </button>
                    </td>
                    <td className="col-code">{row.level}</td>
                    <td className="col-muted">{row.discipline}</td>
                    <td className="col-nowrap">{row.name}</td>
                    <td>{row.added}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="doc-section">
          <h3>3. Running locally and scaling past YAML</h3>
          <p className="doc-sub">
            The same <code>@ffimpl/core</code> engine that ran in this page also drives the CLI
            against real local <code>git worktree</code> sandboxes, shell tests, GitHub Issues, live
            LLMs, or out-of-process JSON-RPC plugins. When static YAML is no longer enough,{" "}
            <code>factory.ts</code> compiles into the same IR.
          </p>

          <aside className="doc-disclaimer" role="note">
            <span className="dev-disclaimer-tag">EXPERIMENTAL</span>
            <span>
              <code>ffimpl</code> is in early development (<code>v0.x</code>) and{" "}
              <strong>not suitable for production repositories or unattended production deploys</strong>.
              Test only on throwaway or isolated repos with strict <code>trust:</code> boundaries,
              Draft PRs, and low USD budgets. See{" "}
              {onGoToRoadmap ? (
                <button type="button" className="doc-inline-link" onClick={onGoToRoadmap}>
                  Known limitations &amp; roadmap
                </button>
              ) : (
                <a
                  href="https://github.com/mcroydon/FactoryFactoryImpl/blob/main/ROADMAP.md"
                  target="_blank"
                  rel="noreferrer"
                >
                  ROADMAP.md
                </a>
              )}{" "}
              for details.
            </span>
          </aside>

          <pre className="doc-code-block">{`factory.yml  (declarative, diffable)       ──┐
factory.ts   (CDK-style defineFactory)     ──┼──▶ Canonical JSON IR ──▶ Engine (plan / run / CloudEvents) ──▶ Plugins
OFS repo     (Open Factory Spec import)    ──┘`}</pre>

          <pre className="doc-code-block">{`# Bootstrap in any new or existing repo via npm:
npm install -D @ffimpl/cli
npx ffimpl init --template github   # or \`npx ffimpl init\` for local-only mode
npx ffimpl doctor && npx ffimpl readiness && npx ffimpl plan && npx ffimpl tick

# Land a reviewed Draft PR (marks ready, merges, cleans branch, runs post_merge on main):
npx ffimpl merge <pr-or-issue>      # e.g. \`npx ffimpl merge 9\` or \`npx ffimpl merge GH-7\`
npx ffimpl post-merge               # or run post_merge gates/probes standalone (e.g. from CI)

# Closed-loop outer sensing & proactive discovery (detect drift + propose next work on idle):
npx ffimpl probe                    # run configured probes on main right now
npx ffimpl scout --dry-run          # read-only scout: propose next issues from ROADMAP/code/traces
npx ffimpl watch --interval 60 --probe-interval 300 --scout-on-idle   # full closed-loop daemon
npx ffimpl watch --no-draft --auto-merge --scout-mode auto            # supervised runtime overrides (never weakens trust.*)
npx ffimpl tick  --issue 42 --model claude-sonnet-4-5 --keep-sandbox  # target one issue & keep worktree for debugging
npx ffimpl tick  --record-cassette                                    # save secret-redacted replay cassette to .factory/cassettes/
npx ffimpl replay .factory/cassettes/<id>.json --re-evaluate-gates    # offline deterministic replay & $0 gate regression checks
npx ffimpl export --target github-actions --out .github/workflows/factory.yml  # transpile to GHA / compose / temporal / cloudflare-workflows
npx ffimpl conformance local-git --kind repo --format markdown        # verify contract & security invariants on any built-in/ESM/RPC plugin
npx ffimpl import <ofs-dir> --out factory.yml                         # compile an Open Factory Spec repo to factory.yml
npx ffimpl bench --compare claude-code,opencode --format markdown     # benchmark harnesses/models on SHA-pinned OFS suites
npx ffimpl ui                       # open Control Plane UI (Kanban, Diffs + Visuals, Approvals, Cassettes Matrix, Bench) at 127.0.0.1:4310
npx ffimpl serve --host 0.0.0.0 --data-dir /data --auth-token "$FFIMPL_UI_TOKEN"   # deployable server + webhooks + /healthz

# Or explore the bundled chapter examples in this repo:
npm run ffimpl -- plan  examples/03-verification-loop
npm run ffimpl -- run   examples/03-verification-loop
npm run ffimpl -- watch examples/10-dark-factory-twins --interval 15

# Approve a paused Level 4 issue asynchronously & inspect USD cost / OTLP traces:
npm run ffimpl -- approve ISS-1 examples/10-dark-factory-twins
npm run ffimpl -- status  examples/10-dark-factory-twins

# Bonus real-world provider chapters & CDK / DOT export:
npm run ffimpl -- doctor examples/08-github-and-llms
npm run ffimpl -- plan   examples/cdk-example --trust-config
npm run ffimpl -- graph  examples/06-closed-loop --format dot`}</pre>
        </section>

        <section className="doc-section">
          <h3>4. Threat Model &amp; Running Safely on Public Repositories</h3>
          <p className="doc-sub">
            Most first-wave software factories assume a private enterprise repo behind corporate SSO.
            On a public repository—or any network-exposed Control Plane—an autonomous factory crosses
            four hostile trust boundaries (<strong>Network → Control Plane</strong>,{" "}
            <strong>Public Repo → Engine</strong>, <strong>Compromised Worker → Host</strong>, and{" "}
            <strong>Untrusted Config → Host CLI</strong>). <code>ffimpl</code> enforces declarative
            and mechanical defenses across all four by default:
          </p>

          <div className="doc-grid">
            <div className="doc-card">
              <h4>Mechanical Sandbox &amp; Git Isolation</h4>
              <p>
                Non-root containers (<code>--network none --read-only --cap-drop=ALL</code>) with
                Unix-socket LLM egress proxying (<code>/run/ffimpl-llm.sock</code>) and containerized
                stdio MCP servers, <code>--separate-git-dir</code> read-only <code>.git</code>{" "}
                masking, allowlist <code>scrubHostEnv()</code>, symlink-safe <code>realpath</code>/
                <code>lstat</code> checks, and immutable <code>baseCommitSha</code> diffs so
                worker-created commits can never bypass <code>deny_paths</code>.
              </p>
            </div>
            <div className="doc-card">
              <h4>Fail-Closed Auth, Merges &amp; Configs</h4>
              <p>
                Empty <code>authorized_actors</code> fails closed, pinned <code>--trust-proxy</code>{" "}
                + Cloudflare Access RS256 JWKS, per-session CSRF &amp; rate limits, same-repo
                SHA-bound PR merges (blocking fork PR hijacks), env-based{" "}
                <code>GIT_CONFIG_COUNT</code> auth with secret redaction, and explicit{" "}
                <code>--trust-config</code> opt-in for JS/TS configs and external plugins.
              </p>
            </div>
          </div>

          <pre className="doc-code-block">{`trust:
  authorized_actors: [your-github-handle]       # Explicit allowlist for triggers, /approve & Control Plane
  readonly_actors: [teammate-handle]            # Optional read-only Control Plane viewers (no mutations)
  allowed_associations: [OWNER, MEMBER, COLLABORATOR]
  issue_policy: authorized-only                 # authorized-only | locked-only | labeled-by-authorized
  require_approver_match: true                  # Reject /approve comments from untrusted users
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true                          # Allowlist-scrub host secrets from gates/workers/MCP/ACP/twins

budgets:
  max_cost_usd_per_run: 5.00                    # Hard per-run USD cap (uses exact CLI cost when reported)
  max_cost_usd_per_day: 15.00                   # Rolling 24h USD cap across \`run\` / \`watch\`
  max_consecutive_failures: 3                   # Auto-pause \`watch\` on repeated failures
  max_wall_time_ms: 900000                      # Hard per-run wall-clock cap
  max_files_changed: 25                         # Max distinct modified files per issue

merge_policy:
  reconcile_on_run: true                        # Land approved in_review PRs on \`run\` / \`watch\`
  require_approval: true                        # Authorized PR review, /approve, or \`ffimpl approve\`
  require_checks: true                          # Wait for passing GitHub Checks before merging
  merge_method: squash

scout:
  worker: coder                                 # Invoked read-only (Read/Glob/Grep only)
  sources: [ROADMAP.md, README.md, .factory/events.jsonl]
  mode: propose                                 # "propose" (human promotes) | "auto" (factory:ready)
  max_open_proposals: 3
  cooldown_minutes: 60`}</pre>

          <p className="doc-sub">
            Pair <code>trust:</code> with Draft PR targets (<code>draft: true</code>,{" "}
            <code>auto_merge: false</code>, <code>scout.mode: propose</code>) and GitHub branch
            protection on <code>main</code> so an untrusted prompt can never merge code or exfiltrate
            secrets. When supervising locally, you can dial autonomy, budgets, targeting, or models
            via runtime CLI flags (<code>--auto-merge</code>, <code>--scout-mode auto</code>,{" "}
            <code>--max-cost</code>, <code>--concurrency</code>, <code>--issue</code>,{" "}
            <code>--model</code>, <code>--keep-sandbox</code>) without committing riskier defaults—and
            CLI overrides never relax <code>trust:</code>.
          </p>

          <div className="sec-bridge-cta">
            <div>
              <strong>Want to inspect all 12 real-world attack vectors &amp; mechanical defenses?</strong>
              <span>
                Explore the interactive 4-boundary Threat Model Explorer &amp; fail-closed opt-in matrix
                (or read{" "}
                <a
                  href="https://github.com/mcroydon/FactoryFactoryImpl/blob/main/SECURITY.md"
                  target="_blank"
                  rel="noreferrer"
                >
                  SECURITY.md
                </a>
                ).
              </span>
            </div>
            <button type="button" className="doc-primary-btn" onClick={onGoToSecurity}>
              Open Security &amp; Trust Explorer →
            </button>
          </div>
        </section>

        <footer className="doc-footer">
          <button type="button" className="secondary-btn" onClick={onGoToFoundations}>
            ← Back to 00: Foundations
          </button>
          <button type="button" className="doc-primary-btn" onClick={() => onSelectChapter(6)}>
            Bonus 08: Real GitHub + LLMs →
          </button>
        </footer>
      </div>
    </article>
  );
}
