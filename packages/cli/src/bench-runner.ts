import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BenchmarkReport,
  BenchmarkTask,
  BenchmarkTaskResult,
  BenchmarkVariant,
  FactoryConfig,
  FactoryEngine,
  GateConfig,
  parseBenchmarkSuiteYaml,
  parseBenchmarkTaskYaml,
  parseMarkdownFrontmatter,
  PluginRegistry,
  summarizeBenchmarkResults,
} from "@ffimpl/core";
import { isContainerSandbox, isRemoteSandbox } from "@ffimpl/plugins";

const execFileAsync = promisify(execFile);

export interface LoadedBenchmarkSuite {
  name: string;
  description?: string;
  suiteDir: string;
  tasks: Array<BenchmarkTask & { baseCommit: string }>;
}

export interface LoadBenchmarkSuiteOptions {
  /** Confine suite & task files strictly inside `<baseDir>/benchmarks/` (used by HTTP `/api/bench`). */
  confineToBenchmarksDir?: boolean;
}

export interface RunBenchmarkOptions {
  baseDir: string;
  config: FactoryConfig;
  registry: PluginRegistry;
  suitePath?: string;
  variants: BenchmarkVariant[];
  taskFilter?: string[];
  /** Confine suite & task paths strictly inside `<baseDir>/benchmarks/` (enforced on HTTP `/api/bench`). */
  confineToBenchmarksDir?: boolean;
  /** Allow executing `task.verifyCommand` directly on the host without a container/remote sandbox (default: true for CLI, false for HTTP `/api/bench`). */
  allowHostVerifyCommand?: boolean;
  onProgress?: (msg: string) => void;
}

async function assertPathWithinRoot(rootDir: string, targetPath: string, label: string): Promise<string> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const lexicalRel = path.relative(resolvedRoot, resolvedTarget);
  if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
    throw new Error(`Security violation: ${label} "${targetPath}" escapes allowed directory "${rootDir}".`);
  }
  const realRoot = await fs.realpath(resolvedRoot);
  const realTarget = await fs.realpath(resolvedTarget);
  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`Security violation: symlink in ${label} "${targetPath}" escapes allowed directory "${rootDir}".`);
  }
  return realTarget;
}

export async function loadBenchmarkSuite(
  baseDir: string,
  suitePathArg?: string,
  opts: LoadBenchmarkSuiteOptions = {}
): Promise<LoadedBenchmarkSuite> {
  const confineRoot = opts.confineToBenchmarksDir
    ? path.join(baseDir, "benchmarks")
    : undefined;

  let candidate: string;
  if (opts.confineToBenchmarksDir) {
    const rawRel = (suitePathArg ?? "suite.yaml").trim();
    // Accept both "suite.yaml" and "benchmarks/suite.yaml" relative to baseDir/benchmarks
    const stripped = rawRel.replace(/^(\.\/)?benchmarks\//, "");
    candidate = path.resolve(confineRoot!, stripped);
  } else {
    candidate = path.resolve(baseDir, suitePathArg ?? "benchmarks/suite.yaml");
  }

  const stat = await fs.stat(candidate).catch(() => null);
  const resolvedSuitePath = stat?.isDirectory() ? path.join(candidate, "suite.yaml") : candidate;

  if (confineRoot) {
    await assertPathWithinRoot(confineRoot, resolvedSuitePath, "benchmark suite").catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(
          `Benchmark suite not found at "${resolvedSuitePath}". Create \`benchmarks/suite.yaml\` (OFS-compatible) or pass \`--suite <path>\`.`
        );
      }
      throw err;
    });
  }

  const suiteDir = path.dirname(resolvedSuitePath);
  const raw = await fs.readFile(resolvedSuitePath, "utf8").catch(() => {
    throw new Error(
      `Benchmark suite not found at "${resolvedSuitePath}". Create \`benchmarks/suite.yaml\` (OFS-compatible) or pass \`--suite <path>\`.`
    );
  });

  const suite = parseBenchmarkSuiteYaml(raw);
  const defaultCommit = suite.baseCommit ?? "HEAD";
  const tasks: Array<BenchmarkTask & { baseCommit: string }> = [];

  for (const entry of suite.tasks) {
    if (typeof entry === "string") {
      const taskPath = path.resolve(suiteDir, entry);
      await assertPathWithinRoot(confineRoot ?? suiteDir, taskPath, "benchmark task");
      const taskYaml = await fs.readFile(taskPath, "utf8");
      const fallbackId = path.basename(taskPath).replace(/\.ya?ml$/i, "");
      const parsed = parseBenchmarkTaskYaml(taskYaml, fallbackId);
      tasks.push({ ...parsed, baseCommit: parsed.baseCommit ?? defaultCommit });
    } else {
      tasks.push({ ...entry, baseCommit: entry.baseCommit ?? defaultCommit });
    }
  }

  return {
    name: suite.name,
    description: suite.description,
    suiteDir,
    tasks,
  };
}

async function loadScorerGate(baseDir: string, slug: string): Promise<GateConfig | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(slug) || slug.includes("..")) {
    throw new Error(`Security violation: invalid benchmark scorer slug "${slug}".`);
  }
  const scorersRoot = path.join(baseDir, "scorers");
  const scorerPath = path.join(scorersRoot, slug, "scorer.md");
  const exists = await fs.access(scorerPath).then(() => true).catch(() => false);
  if (!exists) return null;
  const safeScorerPath = await assertPathWithinRoot(scorersRoot, scorerPath, `scorer "${slug}"`);
  const md = await fs.readFile(safeScorerPath, "utf8").catch(() => null);
  if (md === null) return null;
  const { frontmatter, body } = parseMarkdownFrontmatter(md);
  const rawThreshold = frontmatter.minScore ?? frontmatter.passingScore ?? frontmatter.threshold;
  const minScore =
    typeof rawThreshold === "number" && rawThreshold >= 0 && rawThreshold <= 1 ? rawThreshold : 0.85;
  const criteria = Array.isArray(frontmatter.criteria) ? frontmatter.criteria.map(String) : undefined;
  return {
    plugin: "llm-judge",
    hidden_from_workers: true,
    rubric: body || `Evaluate task solution against scorer "${slug}".`,
    ...(criteria ? { criteria } : {}),
    min_score: minScore,
    ...(typeof frontmatter.model === "string" ? { model: frontmatter.model } : {}),
  };
}

async function resolveSourceGitRepo(baseDir: string, config: FactoryConfig): Promise<string> {
  const candidates = [
    config.repo.path ? path.resolve(baseDir, config.repo.path) : null,
    baseDir,
  ].filter(Boolean) as string[];

  for (const dir of candidates) {
    const hasGit = await fs.access(path.join(dir, ".git")).then(() => true).catch(() => false);
    if (hasGit) return dir;
  }
  throw new Error(
    `No local git repository found for benchmarking in "${baseDir}". Initialize git or configure \`repo.path\`.`
  );
}

async function cloneAtPinnedCommit(
  sourceRepo: string,
  targetRepoDir: string,
  baseCommit: string
): Promise<string> {
  if (!baseCommit || baseCommit.startsWith("-") || /\s/.test(baseCommit)) {
    throw new Error(`Invalid benchmark baseCommit "${baseCommit}".`);
  }
  await execFileAsync("git", ["clone", "--no-hardlinks", `file://${sourceRepo}`, targetRepoDir]);
  await execFileAsync("git", ["checkout", "-B", "bench-base", baseCommit], { cwd: targetRepoDir });
  const { stdout } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: targetRepoDir });
  return stdout.trim();
}

function buildBenchConfig(
  baseConfig: FactoryConfig,
  tempDir: string,
  tempRepoDir: string,
  backlogPath: string,
  variant: BenchmarkVariant,
  task: BenchmarkTask,
  extraScorerGates: Record<string, GateConfig>
): FactoryConfig {
  const workers = Object.fromEntries(
    Object.entries(baseConfig.workers).map(([id, w]) => {
      if (w.plugin === "shell") return [id, { ...w }];
      return [
        id,
        {
          ...w,
          ...(variant.workerPlugin ? { plugin: variant.workerPlugin } : {}),
          ...(variant.model ? { model: variant.model } : {}),
        },
      ];
    })
  );

  const gates: Record<string, GateConfig> = { ...baseConfig.gates, ...extraScorerGates };
  const pipeline = [...baseConfig.pipeline];

  const extraGateIds: string[] = [];
  if (task.verifyCommand) {
    gates["bench-verify"] = {
      plugin: "shell",
      command: task.verifyCommand,
      hidden_from_workers: false,
    };
    extraGateIds.push("bench-verify");
  }
  for (const gid of Object.keys(extraScorerGates)) {
    extraGateIds.push(gid);
  }

  if (extraGateIds.length > 0) {
    // Insert extra benchmark verification stage right before final target stage
    const lastTargetIdx = pipeline.findIndex((s) => Boolean(s.target));
    const benchStage = { stage: "bench-eval", gates: extraGateIds };
    if (lastTargetIdx >= 0) {
      pipeline.splice(lastTargetIdx, 0, benchStage);
    } else {
      pipeline.push(benchStage);
    }
  }

  return {
    ...baseConfig,
    concurrency: 1,
    backlog: {
      plugin: "local-jsonl",
      path: backlogPath,
    },
    repo: {
      plugin: "local-git",
      path: tempRepoDir,
      default_branch: "bench-base",
    },
    sandbox: baseConfig.sandbox
      ? {
          ...baseConfig.sandbox,
          root: path.join(tempDir, "sandboxes"),
          cleanup: true,
        }
      : {
          plugin: "git-worktree",
          root: path.join(tempDir, "sandboxes"),
          network: "none",
          workdir: "/workspace",
          read_only: true,
          cleanup: true,
        },
    workers,
    gates,
    target: {
      plugin: "local-release",
      path: path.join(tempDir, "releases"),
      environment: "benchmark",
    },
    targets: {},
    post_merge: [],
    merge_policy: undefined,
    pipeline,
  };
}

/**
 * Executes an OFS-compatible benchmark suite across one or more worker/model variants,
 * pinning each task to its exact Git commit SHA inside an ephemeral isolated clone,
 * and saves the resulting scorecard JSON under `.factory/bench/<benchId>.json`.
 */
export async function runBenchmarkSuite(options: RunBenchmarkOptions): Promise<{
  report: BenchmarkReport;
  savedPath: string;
}> {
  const suite = await loadBenchmarkSuite(options.baseDir, options.suitePath, {
    confineToBenchmarksDir: options.confineToBenchmarksDir,
  });
  const sourceRepo = await resolveSourceGitRepo(options.baseDir, options.config);

  const selectedTasks =
    options.taskFilter && options.taskFilter.length > 0
      ? suite.tasks.filter((t) => options.taskFilter!.includes(t.id))
      : suite.tasks;

  if (selectedTasks.length === 0) {
    throw new Error(`No benchmark tasks matched filter [${(options.taskFilter ?? []).join(", ")}].`);
  }

  const sandboxed =
    isContainerSandbox(options.config.sandbox) || isRemoteSandbox(options.config.sandbox);
  if (options.allowHostVerifyCommand === false && !sandboxed) {
    const taskWithVerify = selectedTasks.find((t) => Boolean(t.verifyCommand));
    if (taskWithVerify) {
      throw new Error(
        `Security violation: refusing to execute benchmark verifyCommand for task "${taskWithVerify.id}" directly on the host over HTTP. Configure a container/remote sandbox or start the server with --allow-host-bench.`
      );
    }
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  const safeSuite = suite.name.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase();
  const benchId = `${stamp}-${safeSuite}`;
  const results: BenchmarkTaskResult[] = [];
  const resolvedTasksMeta = new Map<string, { id: string; title: string; baseCommit: string }>();

  for (const variant of options.variants) {
    for (const task of selectedTasks) {
      options.onProgress?.(`Running [${variant.label}] on task "${task.id}" @ ${task.baseCommit}...`);
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-bench-"));
      const tempRepoDir = path.join(tempDir, "repo");
      const backlogPath = path.join(tempDir, "backlog.jsonl");
      const startMs = Date.now();

      try {
        const pinnedSha = await cloneAtPinnedCommit(sourceRepo, tempRepoDir, task.baseCommit);
        resolvedTasksMeta.set(task.id, { id: task.id, title: task.title, baseCommit: pinnedSha });

        const issueLine = JSON.stringify({
          id: task.id,
          title: task.title,
          description: task.prompt,
          status: "todo",
          labels: task.labels,
          ...(task.spec ? { spec: task.spec } : {}),
        });
        await fs.writeFile(backlogPath, `${issueLine}\n`, "utf8");

        const scorerGates: Record<string, GateConfig> = {};
        for (const slug of task.scorers ?? []) {
          const gate = await loadScorerGate(options.baseDir, slug);
          if (gate) {
            scorerGates[`bench-scorer-${slug}`] = gate;
          }
        }

        const benchCfg = buildBenchConfig(
          options.config,
          tempDir,
          tempRepoDir,
          backlogPath,
          variant,
          task,
          scorerGates
        );
        const engine = new FactoryEngine(benchCfg, options.registry);
        const runReport = await engine.run({
          baseDir: options.baseDir,
          maxIssues: 1,
          humanApproval: async () => true,
        });

        const outcome = runReport.outcomes[0];
        const passed = Boolean(outcome && outcome.finalStatus === "done");
        results.push({
          taskId: task.id,
          taskTitle: task.title,
          variantId: variant.id,
          baseCommit: pinnedSha,
          passed,
          finalStatus: outcome?.finalStatus ?? "error",
          attempts: outcome?.attempts ?? 0,
          wallTimeMs: Date.now() - startMs,
          tokensUsed: runReport.totalTokensUsed,
          costUsd: runReport.totalCostUsd,
          reason: outcome?.reason ?? runReport.haltedReason,
        });
      } catch (err) {
        results.push({
          taskId: task.id,
          taskTitle: task.title,
          variantId: variant.id,
          baseCommit: task.baseCommit,
          passed: false,
          finalStatus: "error",
          attempts: 0,
          wallTimeMs: Date.now() - startMs,
          tokensUsed: 0,
          costUsd: 0,
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  const summaries = summarizeBenchmarkResults(options.variants, results);
  const report: BenchmarkReport = {
    benchId,
    suiteName: suite.name,
    factoryName: options.config.name,
    createdAt: new Date().toISOString(),
    variants: options.variants,
    tasks: selectedTasks.map(
      (t) => resolvedTasksMeta.get(t.id) ?? { id: t.id, title: t.title, baseCommit: t.baseCommit }
    ),
    results,
    summaries,
  };

  const benchDir = path.join(options.baseDir, ".factory", "bench");
  await fs.mkdir(benchDir, { recursive: true });
  const savedPath = path.join(benchDir, `${benchId}.json`);
  await fs.writeFile(savedPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  return { report, savedPath };
}
