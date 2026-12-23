import { Dirent, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import {
  evaluateAgentReadiness,
  FactoryConfig,
  parseFactoryYaml,
  ReadinessReport,
  ReadinessSignals,
} from "@ffimpl/core";
import { loadOfsDirectory } from "./ofs-loader.js";

const SKIP_DIRS = new Set([
  ".git",
  ".factory",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".turbo",
]);

async function walkBoundedFiles(
  rootDir: string,
  maxDepth = 3,
  maxFiles = 800
): Promise<string[]> {
  const results: string[] = [];

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        await visit(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const rel = path.relative(rootDir, path.join(dir, ent.name)).split(path.sep).join("/");
        results.push(rel);
      }
    }
  }

  await visit(rootDir, 0);
  return results;
}

async function readTextIfExists(filePath: string, maxBytes = 256 * 1024): Promise<string | null> {
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function tryLoadSafeFactoryConfig(rootDir: string): Promise<FactoryConfig | null> {
  for (const name of ["factory.yml", "factory.yaml"]) {
    const full = path.join(rootDir, name);
    const raw = await readTextIfExists(full);
    if (!raw) continue;
    try {
      return parseFactoryYaml(raw).config;
    } catch {
      // May be an Open Factory Spec `factory.yaml`
      try {
        const ofs = await loadOfsDirectory(rootDir, raw);
        if (ofs) return ofs.config;
      } catch {
        // ignore invalid/unreadable config during readiness scan
      }
    }
  }
  return null;
}

export interface InspectReadinessOptions {
  /** Pre-loaded factory config if already available (avoids double-parsing) */
  factoryConfig?: FactoryConfig | null;
  /** Optional explicit path to factory.yml/factory.yaml (useful when config lives in a subfolder) */
  configPath?: string;
  /** Optional custom dataDir where `.factory/cassettes` & `.factory/events.jsonl` live */
  dataDir?: string;
}

/**
 * Inspects a repository read-only (zero arbitrary script execution) and computes
 * an 8-pillar × 5-level Agent Readiness scorecard via `@ffimpl/core`.
 */
export async function inspectRepoReadiness(
  targetPath?: string,
  opts: InspectReadinessOptions = {}
): Promise<{ rootDir: string; report: ReadinessReport }> {
  let rootDir = path.resolve(targetPath ?? process.cwd());
  try {
    const st = await fs.stat(rootDir);
    if (st.isFile()) {
      rootDir = path.dirname(rootDir);
    }
  } catch {
    throw new Error(`Readiness target path does not exist: ${rootDir}`);
  }

  const files = await walkBoundedFiles(rootDir, 3, 800);
  const pkgRaw = await readTextIfExists(path.join(rootDir, "package.json"));
  let packageScripts: Record<string, string> | undefined;
  let repoName = path.basename(rootDir);
  if (pkgRaw) {
    try {
      const parsed = JSON.parse(pkgRaw) as { name?: string; scripts?: Record<string, string> };
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        repoName = parsed.name.trim();
      }
      if (parsed.scripts && typeof parsed.scripts === "object") {
        packageScripts = parsed.scripts;
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const hasGit = existsSync(path.join(rootDir, ".git"));
  const gitignoreRaw = await readTextIfExists(path.join(rootDir, ".gitignore"));
  const factoryIgnoredInGitignore = Boolean(
    gitignoreRaw && /(?:^|\n)\s*\.factory\/?\s*(?:#.*)?(?:\r?\n|$)/.test(gitignoreRaw)
  );

  const agentsRaw =
    (await readTextIfExists(path.join(rootDir, "AGENTS.md"))) ??
    (await readTextIfExists(path.join(rootDir, "CLAUDE.md")));
  const agentsMdLines = agentsRaw
    ? agentsRaw.split(/\r?\n/).filter((l) => l.trim().length > 0).length
    : 0;

  const hasReadme = files.some((f) => /^readme\.md$/i.test(f));
  const hasRoadmap = files.some((f) => /^roadmap\.md$/i.test(f));
  const hasSkills = files.some((f) => /(^|\/)skill\.md$/i.test(f));
  const hasCatalogInfo = files.some((f) => /(^|\/)catalog-info\.ya?ml$/i.test(f));
  const hasSecurityMd = files.some((f) => /(^|\/)security\.md$/i.test(f));
  const hasCodeowners = files.some((f) => /(^|\/)codeowners$/i.test(f));
  const hasDependabotOrRenovate = files.some((f) =>
    /^\.github\/dependabot\.ya?ml$|^renovate\.json5?$|^\.github\/renovate\.json5?$/i.test(f)
  );
  const hasContainerOrDevbox = files.some((f) =>
    /(^|\/)(dockerfile(\.[^/]+)?|compose(\.[^/]+)?\.ya?ml|docker-compose\.ya?ml|devcontainer\.json|flake\.nix)$/i.test(f)
  );
  const hasBenchmarksSuite = files.some((f) => /^benchmarks\/suite\.ya?ml$/i.test(f));
  const hasHoldoutDir =
    existsSync(path.join(rootDir, "holdouts")) ||
    files.some((f) => /^holdouts\//i.test(f));

  const workflowFiles = files.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/i.test(f));
  const hasCiWorkflow =
    workflowFiles.length > 0 ||
    files.some((f) => /^\.gitlab-ci\.ya?ml$|^circleci\/config\.yml$|^\.circleci\/config\.yml$/i.test(f));

  let ciPinsActionShas = false;
  if (workflowFiles.length > 0) {
    let usesCount = 0;
    let pinnedCount = 0;
    for (const wf of workflowFiles.slice(0, 10)) {
      const content = await readTextIfExists(path.join(rootDir, wf));
      if (!content) continue;
      for (const m of content.matchAll(/uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+)@([^\s#]+)/g)) {
        usesCount += 1;
        if (/^[0-9a-f]{40}$/i.test(m[2])) {
          pinnedCount += 1;
        }
      }
    }
    ciPinsActionShas = usesCount > 0 && pinnedCount === usesCount;
  }

  const factoryDir = opts.dataDir ? path.resolve(opts.dataDir) : path.join(rootDir, ".factory");
  const cassettesDir = path.join(factoryDir, "cassettes");
  const cassetteFiles = await fs.readdir(cassettesDir).catch(() => []);
  const hasCassettes = cassetteFiles.some((f) => f.endsWith(".json") && !f.endsWith(".replay.json"));
  const hasEventsLog = existsSync(path.join(factoryDir, "events.jsonl"));

  let factoryConfig = opts.factoryConfig;
  if (factoryConfig === undefined) {
    if (opts.configPath) {
      const explicitPath = path.resolve(opts.configPath);
      const rawCfg = await readTextIfExists(explicitPath);
      if (!rawCfg) {
        throw new Error(`Readiness --config file not found or unreadable: ${explicitPath}`);
      }
      factoryConfig = parseFactoryYaml(rawCfg).config;
    } else {
      factoryConfig = await tryLoadSafeFactoryConfig(rootDir);
    }
  }

  const signals: ReadinessSignals = {
    repoName,
    files,
    packageScripts,
    hasGit,
    factoryIgnoredInGitignore,
    agentsMdLines,
    hasReadme,
    hasRoadmap,
    hasSkills,
    hasCatalogInfo,
    hasCiWorkflow,
    ciPinsActionShas,
    hasDependabotOrRenovate,
    hasSecurityMd,
    hasCodeowners,
    hasContainerOrDevbox,
    hasHoldoutDir,
    hasBenchmarksSuite,
    hasCassettes,
    hasEventsLog,
    factoryConfig,
  };

  return { rootDir, report: evaluateAgentReadiness(signals) };
}

export interface ReadinessFixResult {
  created: string[];
  updated: string[];
  skipped: string[];
}

/**
 * Safely scaffolds missing non-destructive Agent Readiness baseline files
 * (`.gitignore` `.factory/` entry, repo-aware `AGENTS.md`, and starter `ROADMAP.md`).
 * Never overwrites existing files.
 */
export async function applyReadinessFixes(targetPath?: string): Promise<ReadinessFixResult> {
  let rootDir = path.resolve(targetPath ?? process.cwd());
  const st = await fs.stat(rootDir);
  if (st.isFile()) rootDir = path.dirname(rootDir);

  const created: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  // 1. Ensure `.factory/` is in `.gitignore`
  const gitignorePath = path.join(rootDir, ".gitignore");
  const existingGitignore = await readTextIfExists(gitignorePath);
  if (existingGitignore === null) {
    await fs.writeFile(gitignorePath, ".factory/\n", "utf8");
    created.push(".gitignore");
  } else if (!/(?:^|\n)\s*\.factory\/?\s*(?:#.*)?(?:\r?\n|$)/.test(existingGitignore)) {
    const prefix = existingGitignore.endsWith("\n") ? existingGitignore : `${existingGitignore}\n`;
    await fs.writeFile(gitignorePath, `${prefix}.factory/\n`, "utf8");
    updated.push(".gitignore");
  } else {
    skipped.push(".gitignore");
  }

  const pkgRawForFix = await readTextIfExists(path.join(rootDir, "package.json"));
  let projectName = path.basename(rootDir);
  if (pkgRawForFix) {
    try {
      const parsedPkg = JSON.parse(pkgRawForFix) as { name?: string };
      if (typeof parsedPkg.name === "string" && parsedPkg.name.trim()) {
        projectName = parsedPkg.name.trim();
      }
    } catch {
      // keep basename fallback
    }
  }

  // 2. Scaffold starter `AGENTS.md` if neither `AGENTS.md` nor `CLAUDE.md` exists
  const agentsPath = path.join(rootDir, "AGENTS.md");
  const claudePath = path.join(rootDir, "CLAUDE.md");
  if (!existsSync(agentsPath) && !existsSync(claudePath)) {
    let buildCmd = "npm run build";
    let testCmd = "npm test";
    let lintCmd = "";
    if (pkgRawForFix) {
      try {
        const parsed = JSON.parse(pkgRawForFix) as { scripts?: Record<string, string> };
        if (!parsed.scripts?.build) buildCmd = "# (configure build command)";
        if (!parsed.scripts?.test) testCmd = "# (configure test command)";
        if (parsed.scripts?.lint) lintCmd = "npm run lint";
      } catch {
        // keep defaults
      }
    } else if (existsSync(path.join(rootDir, "Cargo.toml"))) {
      buildCmd = "cargo build";
      testCmd = "cargo test";
      lintCmd = "cargo clippy";
    } else if (existsSync(path.join(rootDir, "go.mod"))) {
      buildCmd = "go build ./...";
      testCmd = "go test ./...";
      lintCmd = "go vet ./...";
    } else if (existsSync(path.join(rootDir, "pyproject.toml"))) {
      buildCmd = "python -m build";
      testCmd = "pytest";
      lintCmd = "ruff check .";
    }

    const agentsContent = [
      `# AGENTS.md — ${projectName}`,
      "",
      "Instructions for autonomous coding agents and contributors working in this repository.",
      "",
      "## Verification Commands",
      "",
      "Run these checks before finishing any change:",
      "```bash",
      buildCmd,
      testCmd,
      ...(lintCmd ? [lintCmd] : []),
      "```",
      "",
      "## Guardrails & Conventions",
      "",
      "- Keep diffs tightly scoped to the issue specification; avoid unrelated refactors.",
      "- Add or update automated tests covering every behavior change or bug fix.",
      "- Never modify `.github/workflows/**`, `factory.yml`, `AGENTS.md`, or secrets.",
      "- Never commit credentials, API keys, or `.factory/` runtime artifacts.",
      "",
    ].join("\n");
    await fs.writeFile(agentsPath, agentsContent, "utf8");
    created.push("AGENTS.md");
  } else {
    skipped.push("AGENTS.md");
  }

  // 3. Scaffold starter `ROADMAP.md` if missing
  const roadmapPath = path.join(rootDir, "ROADMAP.md");
  if (!existsSync(roadmapPath)) {
    const roadmapContent = [
      `# ${projectName} Roadmap`,
      "",
      "North-star milestones used by engineers, proactive backlog scouts (`ffimpl scout`), and review judges.",
      "",
      "## Next Milestones",
      "",
      "- [ ] Expand deterministic test coverage for core modules",
      "- [ ] Add isolated container verification (`sandbox: docker`) for unattended runs",
      "- [ ] Define post-merge health probes and SLA targets",
      "",
    ].join("\n");
    await fs.writeFile(roadmapPath, roadmapContent, "utf8");
    created.push("ROADMAP.md");
  } else {
    skipped.push("ROADMAP.md");
  }

  return { created, updated, skipped };
}
