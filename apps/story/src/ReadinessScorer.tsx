import { useMemo, useState } from "react";
import {
  defineFactory,
  evaluateAgentReadiness,
  formatReadinessBadgeSvg,
  formatReadinessMarkdown,
  ReadinessSignals,
} from "@ffimpl/core";

interface ReadinessFlags {
  repoName: string;
  agentsMd: boolean;
  readme: boolean;
  roadmap: boolean;
  skillsOrCatalog: boolean;
  typedLang: boolean;
  linter: boolean;
  lockfile: boolean;
  buildScript: boolean;
  ciWorkflow: boolean;
  tests: boolean;
  independentGate: boolean;
  benchmarks: boolean;
  gitAndIgnore: boolean;
  containerDef: boolean;
  hardenedSandbox: boolean;
  factorySpec: boolean;
  retryLoop: boolean;
  outerLoop: boolean;
  trustBoundaries: boolean;
  draftAndBudgets: boolean;
  supplyChain: boolean;
  probes: boolean;
  durableState: boolean;
  cassettes: boolean;
}

const PRESETS: Record<string, { label: string; flags: ReadinessFlags }> = {
  dogfood: {
    label: "FactoryFactoryImpl (Live Dogfood · L5)",
    flags: {
      repoName: "factory-factory-impl",
      agentsMd: true,
      readme: true,
      roadmap: true,
      skillsOrCatalog: true,
      typedLang: true,
      linter: true,
      lockfile: true,
      buildScript: true,
      ciWorkflow: true,
      tests: true,
      independentGate: true,
      benchmarks: true,
      gitAndIgnore: true,
      containerDef: true,
      hardenedSandbox: true,
      factorySpec: true,
      retryLoop: true,
      outerLoop: true,
      trustBoundaries: true,
      draftAndBudgets: true,
      supplyChain: true,
      probes: true,
      durableState: true,
      cassettes: false,
    },
  },
  enterprise: {
    label: "Typical Enterprise Repo (L1)",
    flags: {
      repoName: "acme-legacy-billing",
      agentsMd: false,
      readme: true,
      roadmap: false,
      skillsOrCatalog: false,
      typedLang: true,
      linter: false,
      lockfile: true,
      buildScript: true,
      ciWorkflow: false,
      tests: false,
      independentGate: false,
      benchmarks: false,
      gitAndIgnore: false,
      containerDef: false,
      hardenedSandbox: false,
      factorySpec: false,
      retryLoop: false,
      outerLoop: false,
      trustBoundaries: false,
      draftAndBudgets: false,
      supplyChain: false,
      probes: false,
      durableState: false,
      cassettes: false,
    },
  },
  modernCi: {
    label: "Modern CI Repo (L3)",
    flags: {
      repoName: "acme-web-app",
      agentsMd: true,
      readme: true,
      roadmap: true,
      skillsOrCatalog: false,
      typedLang: true,
      linter: true,
      lockfile: true,
      buildScript: true,
      ciWorkflow: true,
      tests: true,
      independentGate: false,
      benchmarks: false,
      gitAndIgnore: true,
      containerDef: true,
      hardenedSandbox: false,
      factorySpec: true,
      retryLoop: true,
      outerLoop: false,
      trustBoundaries: true,
      draftAndBudgets: true,
      supplyChain: true,
      probes: false,
      durableState: false,
      cassettes: false,
    },
  },
  l5Factory: {
    label: "Full Autonomous Factory (L5)",
    flags: {
      repoName: "acme-dark-factory",
      agentsMd: true,
      readme: true,
      roadmap: true,
      skillsOrCatalog: true,
      typedLang: true,
      linter: true,
      lockfile: true,
      buildScript: true,
      ciWorkflow: true,
      tests: true,
      independentGate: true,
      benchmarks: true,
      gitAndIgnore: true,
      containerDef: true,
      hardenedSandbox: true,
      factorySpec: true,
      retryLoop: true,
      outerLoop: true,
      trustBoundaries: true,
      draftAndBudgets: true,
      supplyChain: true,
      probes: true,
      durableState: true,
      cassettes: true,
    },
  },
};

function flagsToSignals(f: ReadinessFlags): ReadinessSignals {
  const files: string[] = [];
  if (f.typedLang) files.push("tsconfig.json");
  if (f.linter) files.push("eslint.config.mjs");
  if (f.lockfile) files.push("package-lock.json");
  if (f.tests) files.push("tests/app.test.ts");
  if (f.containerDef) files.push("Dockerfile");

  const factoryConfig = f.factorySpec
    ? defineFactory({
        name: f.repoName || "my-repo",
        ...(f.durableState ? { state: { backend: "sqlite", path: ".factory/state.db" } } : {}),
        ...(f.trustBoundaries
          ? {
              trust: {
                authorized_actors: ["maintainer"],
                deny_paths: [".github/workflows/**", "factory.yml", "AGENTS.md", ".git/**"],
              },
            }
          : {}),
        ...(f.draftAndBudgets
          ? { budgets: { max_cost_usd_per_run: 5, max_cost_usd_per_day: 15 } }
          : {}),
        backlog: { plugin: "local-jsonl", path: "backlog.jsonl" },
        repo: { plugin: "local-git", path: ".", default_branch: "main" },
        sandbox: f.hardenedSandbox
          ? { plugin: "docker", image: "node:26-alpine", network: "none", workspace_mode: "clone" }
          : { plugin: "git-worktree", cleanup: true },
        workers: { coder: { plugin: "coding-agent", model: "mock-sonnet" } },
        gates: {
          tests: { plugin: "shell", command: "npm test" },
          ...(f.independentGate
            ? { holdouts: { plugin: "holdout-suite", path: "./holdouts", hidden_from_workers: true } }
            : {}),
        },
        target: { plugin: "local-release", path: "./releases", draft: true, auto_merge: false },
        ...(f.probes ? { probes: { health: { plugin: "local-health", target: "default" } } } : {}),
        pipeline: [
          { stage: "code", worker: "coder" },
          {
            stage: "verify",
            gates: f.independentGate ? ["tests", "holdouts"] : ["tests"],
            ...(f.retryLoop ? { on_fail: { goto: "code", max_retries: 3, feedback: true } } : {}),
          },
          { stage: "release", target: "default" },
        ],
        ...(f.outerLoop
          ? { scout: { worker: "coder", mode: "propose", sources: ["ROADMAP.md"] } }
          : {}),
      })
    : null;

  return {
    repoName: f.repoName || "my-repo",
    files,
    packageScripts: {
      ...(f.buildScript ? { build: "npm run build" } : {}),
      ...(f.tests ? { test: "npm test" } : {}),
      ...(f.linter ? { lint: "eslint ." } : {}),
    },
    hasGit: f.gitAndIgnore,
    factoryIgnoredInGitignore: f.gitAndIgnore,
    agentsMdLines: f.agentsMd ? 28 : 0,
    hasReadme: f.readme,
    hasRoadmap: f.roadmap,
    hasSkills: f.skillsOrCatalog,
    hasCatalogInfo: f.skillsOrCatalog,
    hasCiWorkflow: f.ciWorkflow,
    ciPinsActionShas: f.supplyChain,
    hasDependabotOrRenovate: f.supplyChain,
    hasSecurityMd: f.trustBoundaries,
    hasCodeowners: f.trustBoundaries,
    hasContainerOrDevbox: f.containerDef,
    hasHoldoutDir: f.independentGate,
    hasBenchmarksSuite: f.benchmarks,
    hasCassettes: f.cassettes,
    hasEventsLog: f.durableState,
    factoryConfig,
  };
}

const CHECKBOX_GROUPS: Array<{
  title: string;
  items: Array<{ key: keyof Omit<ReadinessFlags, "repoName">; label: string; fixable?: boolean }>;
}> = [
  {
    title: "Agent Context & Code Hygiene",
    items: [
      { key: "agentsMd", label: "AGENTS.md / CLAUDE.md instructions", fixable: true },
      { key: "readme", label: "README.md overview" },
      { key: "roadmap", label: "ROADMAP.md north-star milestones", fixable: true },
      { key: "skillsOrCatalog", label: "SKILL.md packs / catalog-info.yaml" },
      { key: "typedLang", label: "Static typing (TS / Go / Rust / mypy)" },
      { key: "linter", label: "Automated linter / formatter" },
    ],
  },
  {
    title: "Builds, Tests & Independent Gates",
    items: [
      { key: "lockfile", label: "Committed dependency lockfile" },
      { key: "buildScript", label: "Single-command build entrypoint" },
      { key: "ciWorkflow", label: "Automated CI workflow" },
      { key: "tests", label: "Fast automated test suite" },
      { key: "independentGate", label: "Hidden holdouts / AI judge / browser-verify" },
      { key: "benchmarks", label: "SHA-pinned benchmarks/suite.yaml" },
    ],
  },
  {
    title: "Sandboxes, Pipelines & Governance",
    items: [
      { key: "gitAndIgnore", label: "Git repo with .factory/ in .gitignore", fixable: true },
      { key: "containerDef", label: "Dockerfile / devcontainer / Nix" },
      { key: "hardenedSandbox", label: "Container/VM sandbox in factory.yml" },
      { key: "factorySpec", label: "Declarative factory.yml / OFS config" },
      { key: "retryLoop", label: "Bounded on_fail self-healing loop" },
      { key: "outerLoop", label: "post_merge checks or read-only scout" },
    ],
  },
  {
    title: "Security, Telemetry & Replay",
    items: [
      { key: "trustBoundaries", label: "trust.authorized_actors + deny_paths" },
      { key: "draftAndBudgets", label: "Draft PR backstop + hard USD budgets" },
      { key: "supplyChain", label: "Dependabot / SHA-pinned CI Actions" },
      { key: "probes", label: "Post-deploy / outer-loop health probes" },
      { key: "durableState", label: "SQLite / Postgres state or event log" },
      { key: "cassettes", label: "Deterministic replay cassettes" },
    ],
  },
];

export function ReadinessScorer() {
  const [activePreset, setActivePreset] = useState<string>("dogfood");
  const [flags, setFlags] = useState<ReadinessFlags>(PRESETS.dogfood.flags);
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedSvg, setCopiedSvg] = useState(false);

  const report = useMemo(() => evaluateAgentReadiness(flagsToSignals(flags)), [flags]);
  const badgeSvg = useMemo(() => formatReadinessBadgeSvg(report), [report]);
  const badgeDataUri = useMemo(
    () => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(badgeSvg)}`,
    [badgeSvg]
  );

  const terminalBlock = useMemo(() => {
    const lines = [
      `$ npx @ffimpl/cli readiness .`,
      "",
      `Agent Readiness: ${report.repoName} — ${report.overallScore}/100 (${report.level.tag} ${report.level.name})`,
      "",
      ...report.pillars.map((p) => {
        const filled = Math.round(p.score / 10);
        const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
        return `  ${p.name.padEnd(36)} ${bar} ${String(p.score).padStart(3)}%  (${p.passed}/${p.total})`;
      }),
    ];
    return lines.join("\n");
  }, [report]);

  const toggleFlag = (key: keyof Omit<ReadinessFlags, "repoName">) => {
    setActivePreset("custom");
    setFlags((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const applyPreset = (id: string) => {
    const p = PRESETS[id];
    if (!p) return;
    setActivePreset(id);
    setFlags(p.flags);
  };

  const handleCopyMarkdown = () => {
    const md = formatReadinessMarkdown(report);
    void navigator.clipboard?.writeText(md);
    setCopiedMd(true);
    setTimeout(() => setCopiedMd(false), 1800);
  };

  const handleCopySvg = () => {
    void navigator.clipboard?.writeText(badgeSvg);
    setCopiedSvg(true);
    setTimeout(() => setCopiedSvg(false), 1800);
  };

  return (
    <div className="readiness-workbench">
      <div className="readiness-preset-bar">
        <span className="readiness-preset-label">Presets:</span>
        <div className="tools-btn-row">
          {Object.entries(PRESETS).map(([id, preset]) => (
            <button
              key={id}
              type="button"
              className={`tools-mini-btn ${activePreset === id ? "active" : ""}`}
              onClick={() => applyPreset(id)}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      <div className="readiness-grid">
        <section className="tools-card readiness-checklist-card">
          <div className="tools-card-head">
            <span>Toggle What Your Repository Has Today</span>
            <input
              type="text"
              className="readiness-name-input"
              aria-label="Repository name"
              value={flags.repoName}
              onChange={(e) => {
                setActivePreset("custom");
                setFlags((prev) => ({ ...prev, repoName: e.target.value }));
              }}
            />
          </div>

          <div className="readiness-groups">
            {CHECKBOX_GROUPS.map((grp) => (
              <div key={grp.title} className="readiness-group">
                <h5>{grp.title}</h5>
                <div className="readiness-checks">
                  {grp.items.map((item) => (
                    <label key={item.key} className="readiness-check-label">
                      <input
                        type="checkbox"
                        checked={flags[item.key]}
                        onChange={() => toggleFlag(item.key)}
                      />
                      <span>{item.label}</span>
                      {item.fixable && <code className="readiness-fix-tag">--fix</code>}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className="readiness-recs">
            <div className="readiness-recs-head">
              <strong>CI Action, Badges &amp; Org Heatmaps (`v0.6.0`)</strong>
              <code>.github/actions/readiness/action.yml</code>
            </div>
            <pre className="readiness-terminal" style={{ marginTop: "8px", fontSize: "11px" }}>{`# Generate SVG badge or PR delta comment against a baseline report:
npx @ffimpl/cli readiness . --format badge --out readiness.svg
npx @ffimpl/cli readiness . --format markdown --baseline main-readiness.json

# Scan multiple repos into an executive HTML heatmap:
npx @ffimpl/cli readiness --repos ./api,./web,./infra --org-name "Acme" --format html --out heatmap.html`}</pre>
          </div>
        </section>

        <section className="tools-card readiness-output-card">
          <div className="tools-card-head">
            <span>Live `ffimpl readiness` Output (powered by @ffimpl/core)</span>
            <div className="tools-btn-row">
              <img
                src={badgeDataUri}
                alt={`Agent Readiness ${report.level.tag} ${report.overallScore}/100`}
                style={{ height: "20px", verticalAlign: "middle" }}
              />
              <button type="button" className="tools-mini-btn" onClick={handleCopySvg}>
                {copiedSvg ? "✓ Copied SVG" : "Copy SVG Badge"}
              </button>
              <button type="button" className="tools-mini-btn" onClick={handleCopyMarkdown}>
                {copiedMd ? "✓ Copied MD" : "Copy Markdown"}
              </button>
            </div>
          </div>

          <div className="readiness-summary-box">
            <strong>
              {report.level.tag} — {report.level.name}
            </strong>
            <p>{report.level.summary}</p>
          </div>

          <pre className="readiness-terminal">{terminalBlock}</pre>

          <div className="readiness-recs">
            <div className="readiness-recs-head">
              <strong>Top Prioritized Next Steps ({report.recommendations.length} open)</strong>
              <code>npx @ffimpl/cli readiness --fix</code>
            </div>
            {report.recommendations.length === 0 ? (
              <p className="readiness-all-pass">
                All 8 readiness pillars are at 100% — ready for autonomous factory execution.
              </p>
            ) : (
              <ul>
                {report.recommendations.slice(0, 6).map((rec) => (
                  <li key={rec.checkId}>
                    <strong>{rec.label}</strong>
                    {rec.autoFixable && <code className="readiness-fix-tag">--fix</code>} — {rec.action}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="readiness-recs">
            <div className="readiness-recs-head">
              <strong>CI Action, Badges &amp; Org Heatmaps (`v0.6.0`)</strong>
              <code>.github/actions/readiness/action.yml</code>
            </div>
            <pre className="readiness-terminal" style={{ marginTop: "8px", fontSize: "11px" }}>{`# Generate SVG badge or PR delta comment against a baseline report:
npx @ffimpl/cli readiness . --format badge --out readiness.svg
npx @ffimpl/cli readiness . --format markdown --baseline main-readiness.json

# Scan multiple repos into an executive HTML heatmap:
npx @ffimpl/cli readiness --repos ./api,./web,./infra --org-name "Acme" --format html --out heatmap.html`}</pre>
          </div>
        </section>
      </div>
    </div>
  );
}
