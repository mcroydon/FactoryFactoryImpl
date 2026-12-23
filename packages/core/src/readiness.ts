import type { FactoryConfig } from "./schema.js";

export type ReadinessPillarId =
  | "documentation"
  | "style-validation"
  | "build-system"
  | "testing"
  | "dev-environment"
  | "factory-automation"
  | "security-governance"
  | "observability";

export interface ReadinessCheckResult {
  id: string;
  label: string;
  passed: boolean;
  weight: number;
  detail: string;
  recommendation?: string;
  autoFixable?: boolean;
}

export interface ReadinessPillarResult {
  id: ReadinessPillarId;
  name: string;
  score: number;
  passed: number;
  total: number;
  checks: ReadinessCheckResult[];
}

export interface ReadinessLevelInfo {
  level: 1 | 2 | 3 | 4 | 5;
  tag: "L1" | "L2" | "L3" | "L4" | "L5";
  name: string;
  summary: string;
}

export interface ReadinessRecommendation {
  pillar: string;
  checkId: string;
  label: string;
  action: string;
  autoFixable: boolean;
}

export interface ReadinessReport {
  repoName: string;
  evaluatedAt: string;
  overallScore: number;
  level: ReadinessLevelInfo;
  passedChecks: number;
  totalChecks: number;
  pillars: ReadinessPillarResult[];
  recommendations: ReadinessRecommendation[];
}

export interface ReadinessSignals {
  repoName: string;
  /** Relative file paths discovered in the repo (shallow/bounded scan) */
  files: string[];
  /** Parsed package.json scripts/deps if present */
  packageScripts?: Record<string, string>;
  hasGit: boolean;
  factoryIgnoredInGitignore: boolean;
  agentsMdLines: number;
  hasReadme: boolean;
  hasRoadmap: boolean;
  hasSkills: boolean;
  hasCatalogInfo: boolean;
  hasCiWorkflow: boolean;
  ciPinsActionShas: boolean;
  hasDependabotOrRenovate: boolean;
  hasSecurityMd: boolean;
  hasCodeowners: boolean;
  hasContainerOrDevbox: boolean;
  hasHoldoutDir: boolean;
  hasBenchmarksSuite: boolean;
  hasCassettes: boolean;
  hasEventsLog: boolean;
  /** Parsed factory.yml / OFS config if present */
  factoryConfig?: FactoryConfig | null;
}

const READINESS_LEVELS: Array<{ minScore: number; info: ReadinessLevelInfo }> = [
  {
    minScore: 90,
    info: {
      level: 5,
      tag: "L5",
      name: "Autonomous Ready",
      summary: "Independent verification, hardened sandboxes, probes, durable state, and replayability are in place for L5 dark-factory loops.",
    },
  },
  {
    minScore: 73,
    info: {
      level: 4,
      tag: "L4",
      name: "Governed Factory Ready",
      summary: "Trust boundaries, budgets, container isolation, and declarative pipelines support supervised L4 autonomous fleets.",
    },
  },
  {
    minScore: 55,
    info: {
      level: 3,
      tag: "L3",
      name: "Self-Healing Ready",
      summary: "Automated tests, deterministic builds, and agent context support bounded L3 self-healing Draft PR loops.",
    },
  },
  {
    minScore: 35,
    info: {
      level: 2,
      tag: "L2",
      name: "Documented & Testable",
      summary: "Baseline tests and repo guidance exist for scoped L2 apprentice tasks, but stronger gates and sandboxes are needed.",
    },
  },
  {
    minScore: 0,
    info: {
      level: 1,
      tag: "L1",
      name: "Functional Baseline",
      summary: "Repository is structured primarily for human developers; add AGENTS.md, reproducible tests, and CI before delegating to agents.",
    },
  },
];

export function scoreToReadinessLevel(score: number): ReadinessLevelInfo {
  for (const tier of READINESS_LEVELS) {
    if (score >= tier.minScore) return tier.info;
  }
  return READINESS_LEVELS[READINESS_LEVELS.length - 1].info;
}

function hasAnyFile(files: readonly string[], patterns: readonly RegExp[]): boolean {
  return files.some((f) => patterns.some((re) => re.test(f)));
}

function buildPillar(
  id: ReadinessPillarId,
  name: string,
  checks: ReadinessCheckResult[]
): ReadinessPillarResult {
  const totalWeight = checks.reduce((sum, c) => sum + c.weight, 0);
  const earnedWeight = checks.reduce((sum, c) => sum + (c.passed ? c.weight : 0), 0);
  const score = totalWeight > 0 ? Math.round((earnedWeight / totalWeight) * 100) : 0;
  const passed = checks.filter((c) => c.passed).length;
  return { id, name, score, passed, total: checks.length, checks };
}

/**
 * Pure, browser-safe 8-pillar × 5-level Agent Readiness evaluator.
 * Scores whether a repository has the docs, fast validation, reproducible builds,
 * independent tests, sandboxing, declarative pipeline, governance, and observability
 * needed for reliable autonomous factory execution.
 */
export function evaluateAgentReadiness(signals: ReadinessSignals): ReadinessReport {
  const files = signals.files.map((f) => f.replace(/\\/g, "/"));
  const scripts = signals.packageScripts ?? {};
  const cfg = signals.factoryConfig ?? null;

  const hasTypedLang = hasAnyFile(files, [
    /(^|\/)tsconfig(\.[^/]+)?\.json$/i,
    /(^|\/)go\.mod$/i,
    /(^|\/)Cargo\.toml$/i,
    /(^|\/)mypy\.ini$/i,
    /(^|\/)pyrightconfig\.json$/i,
    /(^|\/)pom\.xml$/i,
    /(^|\/)build\.gradle(\.kts)?$/i,
  ]);

  const hasLinterOrFormatter =
    hasAnyFile(files, [
      /(^|\/)\.?eslintrc(\.[^/]+)?$/i,
      /(^|\/)eslint\.config\.(js|mjs|cjs|ts)$/i,
      /(^|\/)biome\.jsonc?$/i,
      /(^|\/)\.?prettierrc(\.[^/]+)?$/i,
      /(^|\/)ruff\.toml$/i,
      /(^|\/)\.golangci\.ya?ml$/i,
      /(^|\/)rustfmt\.toml$/i,
      /(^|\/)\.editorconfig$/i,
    ]) || Boolean(scripts.lint || scripts.typecheck || scripts.check || scripts.format);

  const hasLockfile = hasAnyFile(files, [
    /(^|\/)package-lock\.json$/i,
    /(^|\/)pnpm-lock\.yaml$/i,
    /(^|\/)yarn\.lock$/i,
    /(^|\/)bun\.lockb?$/i,
    /(^|\/)uv\.lock$/i,
    /(^|\/)poetry\.lock$/i,
    /(^|\/)Cargo\.lock$/i,
    /(^|\/)go\.sum$/i,
    /(^|\/)Gemfile\.lock$/i,
  ]);

  const hasBuildSystem =
    Boolean(scripts.build) ||
    hasAnyFile(files, [
      /(^|\/)Makefile$/i,
      /(^|\/)Cargo\.toml$/i,
      /(^|\/)go\.mod$/i,
      /(^|\/)pyproject\.toml$/i,
      /(^|\/)CMakeLists\.txt$/i,
      /(^|\/)justfile$/i,
    ]);

  const hasTests =
    Boolean(scripts.test) ||
    hasAnyFile(files, [
      /(^|\/)(test|tests|__tests__|spec)\//i,
      /\.(test|spec)\.(ts|tsx|js|jsx|mjs|py|go|rs)$/i,
      /_test\.go$/i,
      /(^|\/)pytest\.ini$/i,
      /(^|\/)vitest\.config\./i,
      /(^|\/)jest\.config\./i,
    ]);

  const gateEntries = Object.values(cfg?.gates ?? {});
  const hasIndependentGate =
    signals.hasHoldoutDir ||
    gateEntries.some((g) =>
      ["holdout-suite", "llm-judge", "reviewer-agent", "browser-verify"].includes(g.plugin)
    );

  const hasRetryLoop = (cfg?.pipeline ?? []).some((s) => Boolean(s.on_fail?.goto));
  const hasPostMergeOrScout = Boolean((cfg?.post_merge?.length ?? 0) > 0 || cfg?.scout);

  const sandboxPlugin = cfg?.sandbox?.plugin ?? "";
  const isHardenedSandbox = ["docker", "podman", "apple-container", "cloudflare-sandbox", "e2b", "modal", "remote-sandbox"].includes(
    sandboxPlugin
  );

  const hasTrustActors = (cfg?.trust?.authorized_actors?.length ?? 0) > 0;
  const hasDenyPaths = (cfg?.trust?.deny_paths?.length ?? 0) > 0;
  const hasSafeDraftAndBudget = Boolean(
    cfg &&
      (cfg.target?.draft !== false || cfg.target?.plugin === "local-release") &&
      (cfg.budgets?.max_cost_usd_per_run || cfg.budgets?.max_cost_usd_per_day || cfg.budgets?.max_tokens_per_run)
  );

  const hasProbes = Object.keys(cfg?.probes ?? {}).length > 0;
  const hasDurableState = Boolean(cfg?.state?.backend && cfg.state.backend !== "file");

  const pillars: ReadinessPillarResult[] = [
    buildPillar("documentation", "Agent Context & Docs", [
      {
        id: "doc.agents-md",
        label: "AGENTS.md / CLAUDE.md instructions",
        passed: signals.agentsMdLines >= 8,
        weight: 4,
        detail:
          signals.agentsMdLines >= 8
            ? `Found agent instructions (${signals.agentsMdLines} lines).`
            : signals.agentsMdLines > 0
              ? `AGENTS.md is very short (${signals.agentsMdLines} lines).`
              : "No AGENTS.md or CLAUDE.md found at repo root.",
        recommendation: "Add an AGENTS.md documenting repo architecture, build/test commands, and conventions (or run `ffimpl readiness --fix`).",
        autoFixable: true,
      },
      {
        id: "doc.readme",
        label: "README.md overview",
        passed: signals.hasReadme,
        weight: 2,
        detail: signals.hasReadme ? "README.md present." : "No README.md found.",
        recommendation: "Add a concise README.md explaining project goals and local setup.",
      },
      {
        id: "doc.roadmap",
        label: "North-star ROADMAP.md / specs",
        passed: signals.hasRoadmap,
        weight: 2,
        detail: signals.hasRoadmap ? "ROADMAP.md present for scout & judge alignment." : "No ROADMAP.md found.",
        recommendation: "Add a concrete ROADMAP.md so proactive scouts and LLM judges stay aligned with priorities (`ffimpl readiness --fix`).",
        autoFixable: true,
      },
      {
        id: "doc.skills-catalog",
        label: "SKILL.md packs or catalog-info.yaml",
        passed: signals.hasSkills || signals.hasCatalogInfo,
        weight: 2,
        detail:
          signals.hasSkills || signals.hasCatalogInfo
            ? `Detected ${[signals.hasSkills ? "SKILL.md" : "", signals.hasCatalogInfo ? "catalog-info.yaml" : ""].filter(Boolean).join(" + ")}.`
            : "No SKILL.md packs or Backstage catalog-info.yaml found.",
        recommendation: "Add reusable SKILL.md playbooks or catalog-info.yaml service ownership metadata.",
      },
    ]),

    buildPillar("style-validation", "Style, Linting & Types", [
      {
        id: "style.types",
        label: "Static type system configured",
        passed: hasTypedLang,
        weight: 4,
        detail: hasTypedLang
          ? "Static typing config detected (TypeScript/Go/Rust/Python typing/JVM)."
          : "No static type checker config detected.",
        recommendation: "Enable strict static typing (e.g. TypeScript `tsconfig.json`, mypy/pyright) so agents get instant compiler feedback.",
      },
      {
        id: "style.linter",
        label: "Automated linter or formatter",
        passed: hasLinterOrFormatter,
        weight: 3,
        detail: hasLinterOrFormatter
          ? "Linter/formatter config or script detected."
          : "No linter/formatter configuration detected.",
        recommendation: "Add a fast linter/formatter (ESLint, Biome, Ruff, golangci-lint) so style checks run mechanically instead of in human review.",
      },
    ]),

    buildPillar("build-system", "Build System & CI", [
      {
        id: "build.lockfile",
        label: "Deterministic dependency lockfile",
        passed: hasLockfile,
        weight: 3,
        detail: hasLockfile ? "Lockfile present for reproducible installs." : "No dependency lockfile detected.",
        recommendation: "Commit a lockfile (package-lock.json, pnpm-lock.yaml, uv.lock, Cargo.lock, go.sum) for deterministic agent sandboxes.",
      },
      {
        id: "build.script",
        label: "Single-command build entrypoint",
        passed: hasBuildSystem,
        weight: 3,
        detail: hasBuildSystem ? "Build script / manifest detected." : "No standardized build command detected.",
        recommendation: "Expose a deterministic single-command build (`npm run build`, `Makefile`, etc.) that agents and CI can invoke identically.",
      },
      {
        id: "build.ci",
        label: "Automated CI workflow",
        passed: signals.hasCiWorkflow,
        weight: 4,
        detail: signals.hasCiWorkflow ? "CI workflow configuration detected." : "No CI workflow found under .github/workflows/ or CI config.",
        recommendation: "Add a CI workflow (or generate one via `ffimpl export --target github-actions`) to verify every PR independently.",
      },
    ]),

    buildPillar("testing", "Testing & Independent Verification", [
      {
        id: "test.suite",
        label: "Automated test suite",
        passed: hasTests,
        weight: 5,
        detail: hasTests ? "Automated test script or test files detected." : "No automated test suite detected.",
        recommendation: "Add fast, deterministic unit/integration tests runnable via a single command (`npm test`, `pytest`, `go test`).",
      },
      {
        id: "test.independent",
        label: "Independent verification (holdouts / judge / visual)",
        passed: hasIndependentGate,
        weight: 3,
        detail: hasIndependentGate
          ? "Independent evaluation layer detected (holdout-suite, llm-judge, reviewer-agent, or browser-verify)."
          : "No hidden holdouts, AI judge, or visual verification gate configured.",
        recommendation: "Add a hidden `holdout-suite`, `llm-judge`, or `browser-verify` gate in `factory.yml` to catch reward hacking and UI regressions.",
      },
      {
        id: "test.benchmarks",
        label: "SHA-pinned benchmark suite",
        passed: signals.hasBenchmarksSuite,
        weight: 2,
        detail: signals.hasBenchmarksSuite
          ? "Found `benchmarks/suite.yaml` for repeatable harness evaluation."
          : "No `benchmarks/suite.yaml` benchmark suite found.",
        recommendation: "Add `benchmarks/suite.yaml` to measure pass rates and cost-per-solved across models with `ffimpl bench`.",
      },
    ]),

    buildPillar("dev-environment", "Sandboxes & Dev Environment", [
      {
        id: "env.git-clean",
        label: "Git repo with `.factory/` ignored",
        passed: signals.hasGit && signals.factoryIgnoredInGitignore,
        weight: 3,
        detail:
          signals.hasGit && signals.factoryIgnoredInGitignore
            ? "Git initialized and `.factory/` ignored in `.gitignore`."
            : !signals.hasGit
              ? "Directory is not a Git repository."
              : "`.factory/` is not listed in `.gitignore`.",
        recommendation: "Initialize Git and add `.factory/` to `.gitignore` (`ffimpl readiness --fix`).",
        autoFixable: true,
      },
      {
        id: "env.container-def",
        label: "Container / devbox definition",
        passed: signals.hasContainerOrDevbox || isHardenedSandbox,
        weight: 4,
        detail:
          signals.hasContainerOrDevbox || isHardenedSandbox
            ? "Container image, devcontainer, Nix, or container sandbox detected."
            : "No Dockerfile, devcontainer, Nix flake, or container sandbox configured.",
        recommendation: "Add a Dockerfile/devcontainer or set `sandbox: { plugin: docker, network: none }` for reproducible isolated runs.",
      },
      {
        id: "env.hardened-sandbox",
        label: "Hardened container/VM sandbox in factory.yml",
        passed: isHardenedSandbox,
        weight: 3,
        detail: isHardenedSandbox
          ? `Factory uses hardened sandbox plugin \`${sandboxPlugin}\`.`
          : cfg
            ? `Factory uses \`${sandboxPlugin || "git-worktree"}\` (branch isolation, not OS/container sandbox).`
            : "No factory.yml container sandbox configured yet.",
        recommendation: "Switch `sandbox.plugin` to `docker`, `podman`, `apple-container`, or a remote microVM for OS-level isolation.",
      },
    ]),

    buildPillar("factory-automation", "Factory Pipeline & Feedback Loops", [
      {
        id: "factory.spec",
        label: "Declarative factory config (`factory.yml` / OFS)",
        passed: Boolean(cfg),
        weight: 4,
        detail: cfg
          ? `Valid factory config loaded (\`${cfg.name}\`, ${cfg.pipeline.length} stage(s)).`
          : "No `factory.yml` or Open Factory Spec `factory.yaml` found.",
        recommendation: "Run `ffimpl init` (or `ffimpl init --template github`) to declare your factory topology.",
      },
      {
        id: "factory.retry",
        label: "Bounded self-healing retry loop (`on_fail`)",
        passed: hasRetryLoop,
        weight: 3,
        detail: hasRetryLoop
          ? "Pipeline includes bounded `on_fail` self-healing feedback loop."
          : "No `on_fail` retry loop configured in pipeline.",
        recommendation: "Add `on_fail: { goto: code, max_retries: 3, feedback: true }` to your verification stage.",
      },
      {
        id: "factory.outer-loop",
        label: "Post-merge verification or proactive scout",
        passed: hasPostMergeOrScout,
        weight: 3,
        detail: hasPostMergeOrScout
          ? "Configured post-merge verification and/or read-only backlog scout."
          : "No `post_merge` stages or `scout` configured.",
        recommendation: "Add `post_merge:` checks on main and/or a read-only `scout: { mode: propose }` to close the outer loop.",
      },
    ]),

    buildPillar("security-governance", "Security & Governance", [
      {
        id: "sec.trust-policy",
        label: "Explicit trust boundaries (`authorized_actors` + `deny_paths`)",
        passed: (hasTrustActors && hasDenyPaths) || (signals.hasSecurityMd && signals.hasCodeowners),
        weight: 4,
        detail:
          hasTrustActors && hasDenyPaths
            ? `Explicit trust allowlist (${cfg?.trust?.authorized_actors.length} actor(s)) and ${cfg?.trust?.deny_paths.length} denied path pattern(s).`
            : signals.hasSecurityMd
              ? "SECURITY.md present, but explicit `trust.authorized_actors` not configured in factory.yml."
              : "No explicit trust allowlist or SECURITY.md found.",
        recommendation: "Declare `trust.authorized_actors` and `trust.deny_paths` in `factory.yml` (and add `SECURITY.md`).",
      },
      {
        id: "sec.budgets-draft",
        label: "Draft PR backstop & hard cost/blast-radius budgets",
        passed: hasSafeDraftAndBudget,
        weight: 3,
        detail: hasSafeDraftAndBudget
          ? "Draft PR / local-release backstop and spend budgets configured."
          : "Missing explicit spend budgets or Draft PR safeguard in factory.yml.",
        recommendation: "Keep `target.draft: true`, `auto_merge: false`, and set `budgets.max_cost_usd_per_run` / `max_cost_usd_per_day`.",
      },
      {
        id: "sec.supply-chain",
        label: "Supply-chain hygiene (Dependabot / SHA-pinned CI)",
        passed: signals.hasDependabotOrRenovate || signals.ciPinsActionShas,
        weight: 3,
        detail:
          signals.hasDependabotOrRenovate || signals.ciPinsActionShas
            ? `Detected ${[signals.hasDependabotOrRenovate ? "Dependabot/Renovate" : "", signals.ciPinsActionShas ? "SHA-pinned GitHub Actions" : ""].filter(Boolean).join(" + ")}.`
            : "No Dependabot/Renovate config or SHA-pinned Actions detected.",
        recommendation: "Enable Dependabot/Renovate and pin GitHub Actions to full 40-char commit SHAs.",
      },
    ]),

    buildPillar("observability", "Observability & Replayability", [
      {
        id: "obs.probes",
        label: "Post-deploy / outer-loop health probes",
        passed: hasProbes,
        weight: 3,
        detail: hasProbes
          ? `Configured ${Object.keys(cfg?.probes ?? {}).length} health probe(s).`
          : "No outer-loop health probes configured.",
        recommendation: "Add `probes:` in `factory.yml` to verify releases and auto-file regressions on drift.",
      },
      {
        id: "obs.telemetry-state",
        label: "Durable state store or event telemetry",
        passed: hasDurableState || signals.hasEventsLog,
        weight: 4,
        detail: hasDurableState
          ? `Durable state backend \`${cfg?.state?.backend}\` configured.`
          : signals.hasEventsLog
            ? "Local CloudEvents telemetry log (`.factory/events.jsonl`) active."
            : "Using default local JSON state with no recorded telemetry yet.",
        recommendation: "Enable `state: { backend: sqlite | postgres }` for ACID multi-process leases and audit history.",
      },
      {
        id: "obs.cassettes",
        label: "Deterministic replay cassettes",
        passed: signals.hasCassettes,
        weight: 3,
        detail: signals.hasCassettes
          ? "Recorded replay cassette(s) found under `.factory/cassettes/`."
          : "No replay cassettes recorded yet.",
        recommendation: "Run `ffimpl tick --record-cassette` so gate/prompt regressions can be tested offline at $0 LLM cost.",
      },
    ]),
  ];

  const totalChecks = pillars.reduce((s, p) => s + p.total, 0);
  const passedChecks = pillars.reduce((s, p) => s + p.passed, 0);
  const overallScore = Math.round(
    pillars.reduce((s, p) => s + p.score, 0) / Math.max(1, pillars.length)
  );
  const level = scoreToReadinessLevel(overallScore);

  const recommendations: ReadinessRecommendation[] = [];
  for (const pillar of pillars) {
    for (const chk of pillar.checks) {
      if (!chk.passed && chk.recommendation) {
        recommendations.push({
          pillar: pillar.name,
          checkId: chk.id,
          label: chk.label,
          action: chk.recommendation,
          autoFixable: Boolean(chk.autoFixable),
        });
      }
    }
  }

  return {
    repoName: signals.repoName,
    evaluatedAt: new Date().toISOString(),
    overallScore,
    level,
    passedChecks,
    totalChecks,
    pillars,
    recommendations,
  };
}

export function formatReadinessMarkdown(report: ReadinessReport): string {
  const lines: string[] = [
    `# Agent Readiness Report — ${report.repoName}`,
    "",
    `- **Overall Score:** **${report.overallScore} / 100** (${report.passedChecks}/${report.totalChecks} checks passed)`,
    `- **Maturity Level:** **${report.level.tag} — ${report.level.name}**`,
    `- **Assessment:** ${report.level.summary}`,
    "",
    "## Pillar Breakdown",
    "",
    "| Pillar | Score | Passed |",
    "| :--- | ---: | ---: |",
    ...report.pillars.map((p) => `| ${p.name} | ${p.score}% | ${p.passed}/${p.total} |`),
    "",
  ];

  if (report.recommendations.length > 0) {
    lines.push("## Prioritized Recommendations", "");
    for (const rec of report.recommendations.slice(0, 10)) {
      const fixTag = rec.autoFixable ? " *(auto-fixable via `--fix`)*" : "";
      lines.push(`- **[${rec.pillar}] ${rec.label}:** ${rec.action}${fixTag}`);
    }
    lines.push("");
  } else {
    lines.push("All Agent Readiness checks passed.", "");
  }

  return lines.join("\n");
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function levelBadgeColor(tag: ReadinessLevelInfo["tag"]): string {
  switch (tag) {
    case "L5":
      return "#10b981";
    case "L4":
      return "#3b82f6";
    case "L3":
      return "#f59e0b";
    case "L2":
      return "#f97316";
    default:
      return "#ef4444";
  }
}

/**
 * Renders a self-contained shields.io-style SVG badge (`Agent Readiness | L5 · 96/100`).
 */
export function formatReadinessBadgeSvg(
  report: ReadinessReport,
  label = "Agent Readiness"
): string {
  const rightText = `${report.level.tag} · ${report.overallScore}/100`;
  const leftWidth = Math.max(84, label.length * 6.6 + 16);
  const rightWidth = Math.max(76, rightText.length * 6.8 + 16);
  const totalWidth = Math.round(leftWidth + rightWidth);
  const lw = Math.round(leftWidth);
  const rw = totalWidth - lw;
  const color = levelBadgeColor(report.level.tag);
  const safeLabel = escapeXml(label);
  const safeRight = escapeXml(rightText);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${safeLabel}: ${safeRight}">`,
    `  <title>${safeLabel}: ${safeRight}</title>`,
    `  <linearGradient id="s" x2="0" y2="100%">`,
    `    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>`,
    `    <stop offset="1" stop-opacity=".1"/>`,
    `  </linearGradient>`,
    `  <clipPath id="r"><rect width="${totalWidth}" height="20" rx="3" fill="#fff"/></clipPath>`,
    `  <g clip-path="url(#r)">`,
    `    <rect width="${lw}" height="20" fill="#1e293b"/>`,
    `    <rect x="${lw}" width="${rw}" height="20" fill="${color}"/>`,
    `    <rect width="${totalWidth}" height="20" fill="url(#s)"/>`,
    `  </g>`,
    `  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">`,
    `    <text aria-hidden="true" x="${Math.round(lw / 2)}" y="15" fill="#010101" fill-opacity=".3">${safeLabel}</text>`,
    `    <text x="${Math.round(lw / 2)}" y="14">${safeLabel}</text>`,
    `    <text aria-hidden="true" x="${lw + Math.round(rw / 2)}" y="15" fill="#010101" fill-opacity=".3">${safeRight}</text>`,
    `    <text x="${lw + Math.round(rw / 2)}" y="14">${safeRight}</text>`,
    `  </g>`,
    `</svg>`,
    "",
  ].join("\n");
}

export const READINESS_PR_COMMENT_MARKER = "<!-- ffimpl-readiness-comment -->";

/**
 * Formats a GitHub Pull Request Markdown comment comparing `current` against an optional `baseline`
 * readiness report, highlighting score deltas, level changes, newly passed checks, and regressions.
 */
export function formatReadinessDeltaMarkdown(
  current: ReadinessReport,
  baseline?: ReadinessReport | null
): string {
  const delta = baseline ? current.overallScore - baseline.overallScore : 0;
  const deltaBadge = baseline
    ? delta > 0
      ? ` (+${delta})`
      : delta < 0
        ? ` (${delta})`
        : " (±0)"
    : "";
  const levelLine =
    baseline && baseline.level.tag !== current.level.tag
      ? `**${baseline.level.tag} → ${current.level.tag}** (${current.level.name})`
      : `**${current.level.tag} — ${current.level.name}**`;

  const basePillarById = new Map((baseline?.pillars ?? []).map((p) => [p.id, p]));
  const baseCheckById = new Map<string, ReadinessCheckResult>();
  for (const p of baseline?.pillars ?? []) {
    for (const c of p.checks) baseCheckById.set(c.id, c);
  }

  const newlyPassed: string[] = [];
  const regressions: string[] = [];
  if (baseline) {
    for (const p of current.pillars) {
      for (const c of p.checks) {
        const prev = baseCheckById.get(c.id);
        if (!prev) continue;
        if (!prev.passed && c.passed) newlyPassed.push(`**${c.label}** (${p.name})`);
        if (prev.passed && !c.passed) regressions.push(`**${c.label}** (${p.name})`);
      }
    }
  }

  const lines: string[] = [
    READINESS_PR_COMMENT_MARKER,
    `## Agent Readiness Scorecard — \`${current.repoName}\``,
    "",
    `- **Score:** **${current.overallScore} / 100**${deltaBadge} (${current.passedChecks}/${current.totalChecks} checks)`,
    `- **Maturity Level:** ${levelLine}`,
    "",
    baseline
      ? "| Pillar | Score | Delta | Checks |"
      : "| Pillar | Score | Checks |",
    baseline
      ? "| :--- | ---: | ---: | ---: |"
      : "| :--- | ---: | ---: |",
    ...current.pillars.map((p) => {
      const prev = basePillarById.get(p.id);
      if (!baseline) return `| ${p.name} | ${p.score}% | ${p.passed}/${p.total} |`;
      const d = prev ? p.score - prev.score : 0;
      const dStr = d > 0 ? `+${d}%` : d < 0 ? `${d}%` : "0%";
      return `| ${p.name} | ${p.score}% | ${dStr} | ${p.passed}/${p.total} |`;
    }),
    "",
  ];

  if (newlyPassed.length > 0) {
    lines.push("### Newly Passing Checks", ...newlyPassed.map((item) => `- ✅ ${item}`), "");
  }
  if (regressions.length > 0) {
    lines.push("### Regressions Detected", ...regressions.map((item) => `- ❌ ${item}`), "");
  }
  if (current.recommendations.length > 0) {
    lines.push(
      "<details><summary>Top Recommendations</summary>",
      "",
      ...current.recommendations.slice(0, 6).map((r) => `- **[${r.pillar}] ${r.label}:** ${r.action}`),
      "",
      "</details>",
      ""
    );
  }

  return lines.join("\n");
}

export interface OrgReadinessReport {
  orgName: string;
  evaluatedAt: string;
  repoCount: number;
  averageScore: number;
  averageLevel: ReadinessLevelInfo;
  levelCounts: Record<ReadinessLevelInfo["tag"], number>;
  pillarAverages: Array<{ id: ReadinessPillarId; name: string; averageScore: number }>;
  repos: ReadinessReport[];
}

/**
 * Aggregates multiple repository readiness reports into an executive org-wide maturity heatmap.
 */
export function aggregateOrgReadiness(
  reports: readonly ReadinessReport[],
  orgName = "Organization"
): OrgReadinessReport {
  const sorted = [...reports].sort(
    (a, b) => b.overallScore - a.overallScore || a.repoName.localeCompare(b.repoName)
  );
  const levelCounts: Record<ReadinessLevelInfo["tag"], number> = {
    L1: 0,
    L2: 0,
    L3: 0,
    L4: 0,
    L5: 0,
  };
  for (const r of sorted) {
    levelCounts[r.level.tag] += 1;
  }
  const averageScore =
    sorted.length > 0
      ? Math.round(sorted.reduce((sum, r) => sum + r.overallScore, 0) / sorted.length)
      : 0;

  const pillarTemplate = sorted[0]?.pillars ?? [];
  const pillarAverages = pillarTemplate.map((p) => {
    const avg =
      sorted.length > 0
        ? Math.round(
            sorted.reduce((sum, r) => sum + (r.pillars.find((rp) => rp.id === p.id)?.score ?? 0), 0) /
              sorted.length
          )
        : 0;
    return { id: p.id, name: p.name, averageScore: avg };
  });

  return {
    orgName,
    evaluatedAt: new Date().toISOString(),
    repoCount: sorted.length,
    averageScore,
    averageLevel: scoreToReadinessLevel(averageScore),
    levelCounts,
    pillarAverages,
    repos: sorted,
  };
}

export function formatOrgReadinessMarkdown(org: OrgReadinessReport): string {
  const shortLabels = org.pillarAverages.map((p) => p.name.split(" ")[0]);
  const lines: string[] = [
    `# Organization Agent Readiness Heatmap — ${org.orgName}`,
    "",
    `- **Repositories Evaluated:** ${org.repoCount}`,
    `- **Org Average:** **${org.averageScore} / 100** (**${org.averageLevel.tag} — ${org.averageLevel.name}**)`,
    `- **Distribution:** L5: ${org.levelCounts.L5} · L4: ${org.levelCounts.L4} · L3: ${org.levelCounts.L3} · L2: ${org.levelCounts.L2} · L1: ${org.levelCounts.L1}`,
    "",
    `| Repository | Level | Score | ${shortLabels.join(" | ")} |`,
    `| :--- | :---: | ---: | ${shortLabels.map(() => "---:").join(" | ")} |`,
    ...org.repos.map((r) => {
      const cells = org.pillarAverages.map((pa) => {
        const sc = r.pillars.find((p) => p.id === pa.id)?.score ?? 0;
        return `${sc}%`;
      });
      return `| \`${r.repoName}\` | **${r.level.tag}** | **${r.overallScore}** | ${cells.join(" | ")} |`;
    }),
    "",
  ];
  return lines.join("\n");
}

function heatCellBg(score: number): string {
  if (score >= 90) return "#064e3b";
  if (score >= 73) return "#1e3a8a";
  if (score >= 55) return "#78350f";
  if (score >= 35) return "#7c2d12";
  return "#7f1d1d";
}

/**
 * Generates a standalone, zero-dependency executive HTML heatmap report for multi-repo readiness.
 */
export function formatOrgReadinessHtml(org: OrgReadinessReport): string {
  const headers = org.pillarAverages
    .map((p) => `<th>${escapeXml(p.name)}<br><small>${p.averageScore}% avg</small></th>`)
    .join("");
  const rows = org.repos
    .map((r) => {
      const cells = org.pillarAverages
        .map((pa) => {
          const sc = r.pillars.find((p) => p.id === pa.id)?.score ?? 0;
          return `<td style="background:${heatCellBg(sc)};text-align:center;font-weight:600">${sc}%</td>`;
        })
        .join("");
      const badgeColor = levelBadgeColor(r.level.tag);
      return `<tr><td><strong>${escapeXml(r.repoName)}</strong></td><td style="text-align:center"><span class="badge" style="background:${badgeColor}">${r.level.tag}</span></td><td style="text-align:right;font-weight:700">${r.overallScore}/100</td>${cells}</tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Agent Readiness Heatmap — ${escapeXml(org.orgName)}</title>
<style>
  body{margin:0;padding:32px;background:#0b1120;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  h1{margin:0 0 8px;font-size:24px}
  .meta{color:#94a3b8;margin-bottom:24px;font-size:14px}
  .kpis{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:24px}
  .kpi{background:#111827;border:1px solid #1e293b;border-radius:10px;padding:14px 18px;min-width:140px}
  .kpi-val{font-size:24px;font-weight:700;color:#f8fafc}
  .kpi-lbl{font-size:12px;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em}
  table{width:100%;border-collapse:collapse;background:#111827;border-radius:10px;overflow:hidden;font-size:13px}
  th,td{padding:10px 12px;border:1px solid #1e293b}
  th{background:#0f172a;color:#cbd5e1;font-weight:600}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;color:#fff;font-size:12px;font-weight:700}
</style>
</head>
<body>
  <h1>Agent Readiness Heatmap — ${escapeXml(org.orgName)}</h1>
  <div class="meta">Generated by FactoryFactoryImpl (<code>ffimpl readiness</code>) · ${escapeXml(org.evaluatedAt)}</div>
  <div class="kpis">
    <div class="kpi"><div class="kpi-val">${org.averageScore}/100</div><div class="kpi-lbl">Org Average (${org.averageLevel.tag})</div></div>
    <div class="kpi"><div class="kpi-val">${org.repoCount}</div><div class="kpi-lbl">Repositories</div></div>
    <div class="kpi"><div class="kpi-val">${org.levelCounts.L5 + org.levelCounts.L4}</div><div class="kpi-lbl">Factory Ready (L4–L5)</div></div>
    <div class="kpi"><div class="kpi-val">${org.levelCounts.L1 + org.levelCounts.L2}</div><div class="kpi-lbl">Needs Baseline (L1–L2)</div></div>
  </div>
  <table>
    <thead><tr><th>Repository</th><th>Level</th><th>Score</th>${headers}</tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>
`;
}
