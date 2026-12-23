#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  aggregateOrgReadiness,
  buildDeterministicSpecPlan,
  buildSpecPlannerPrompt,
  CassettePlayer,
  CassetteRecorder,
  computeRollingSpendUsd,
  countRecentConsecutiveFailures,
  createCassettePluginRegistry,
  exportFactoryTarget,
  exportGraphToDot,
  exportGraphToMermaid,
  ExportTarget,
  FactoryCloudEvent,
  FactoryConfig,
  FactoryEngine,
  formatBenchmarkMarkdown,
  formatOrgReadinessHtml,
  formatOrgReadinessMarkdown,
  formatReadinessBadgeSvg,
  formatReadinessDeltaMarkdown,
  formatReadinessMarkdown,
  formatSpecPlanMarkdown,
  parseSpecPlanJson,
  ReadinessReport,
  SpecPlan,
  generateFactoryJsonSchema,
  isOpenFactorySpecYaml,
  MemoryStateStore,
  parseBenchmarkVariants,
  parseCassetteJson,
  parseFactoryObject,
  parseFactoryYaml,
  renderCompiledFactoryYaml,
  resolveUnmetDependencies,
} from "@ffimpl/core";
import {
  ACP_PRESETS,
  AcpPresetName,
  ConformancePrimitiveKind,
  createDefaultPluginRegistry,
  createStateStore,
  describeRpcPlugin,
  formatConformanceMarkdown,
  isContainerSandbox,
  isLiveModel,
  loadExternalPlugins,
  resolveAcpCommand,
  resolveContainerBin,
  resolveGitHubToken,
  resolveProviderCredentials,
  RpcBacklogPlugin,
  RpcGatePlugin,
  RpcProbePlugin,
  RpcRepoPlugin,
  RpcTargetPlugin,
  RpcTwinPlugin,
  RpcWorkerPlugin,
  runPluginConformance,
  shouldContainerizeCliWorker,
} from "@ffimpl/plugins";
import { runBenchmarkSuite } from "./bench-runner.js";
import { InitTemplate, InitWorker, scaffoldFactory } from "./init.js";
import { createLiveRunRecorder } from "./observability.js";
import { loadOfsDirectory } from "./ofs-loader.js";
import { applyReadinessFixes, inspectRepoReadiness } from "./readiness.js";
import { isLoopbackHost, resolveTrustProxyConfig } from "./server-auth.js";
import { startFactoryUiServer } from "./ui-server.js";
import { sanitizeFactoryRouteId, startMultiFactoryUiServer } from "./multi-server.js";

const execFileAsync = promisify(execFile);

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
};

const CONFIG_CANDIDATES = ["factory.yml", "factory.yaml", "factory.json", "factory.ts", "factory.mjs"];

class ConfigNotFoundError extends Error {
  constructor(public readonly searchedDir: string) {
    super(
      `No factory config found in ${searchedDir}. Expected one of: ${CONFIG_CANDIDATES.join(", ")}. Run \`ffimpl init\` to scaffold one.`
    );
    this.name = "ConfigNotFoundError";
  }
}

async function resolveConfigFile(targetArg?: string): Promise<{ filePath: string; baseDir: string }> {
  const resolved = path.resolve(process.cwd(), targetArg ?? ".");
  const stat = await fs.stat(resolved).catch(() => null);

  if (stat?.isFile()) {
    return { filePath: resolved, baseDir: path.dirname(resolved) };
  }

  for (const name of CONFIG_CANDIDATES) {
    const candidate = path.join(resolved, name);
    try {
      await fs.access(candidate);
      return { filePath: candidate, baseDir: resolved };
    } catch {
      // continue
    }
  }

  throw new ConfigNotFoundError(resolved);
}

export async function loadFactoryConfig(
  targetArg?: string,
  options: { trustConfig?: boolean } = {}
): Promise<{
  config: FactoryConfig;
  filePath: string;
  baseDir: string;
  sourceFormat: "ffimpl" | "ofs";
  ofsWarnings: string[];
}> {
  const { filePath, baseDir } = await resolveConfigFile(targetArg);
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".ts" || ext === ".mjs" || ext === ".js") {
    const trustConfig =
      options.trustConfig === true || process.env.FFIMPL_TRUST_CONFIG === "true";
    if (!trustConfig) {
      throw new Error(
        `Security violation: refusing to execute JS/TS factory config "${filePath}" without explicit opt-in. Pass \`--trust-config\` (or set \`FFIMPL_TRUST_CONFIG=true\`) only for trusted repositories.`
      );
    }
    const mod = (await import(pathToFileURL(filePath).href)) as { default?: unknown; factory?: unknown };
    const raw = mod.default ?? mod.factory;
    const { config } = parseFactoryObject(raw);
    return { config, filePath, baseDir, sourceFormat: "ffimpl", ofsWarnings: [] };
  }

  const rawText = await fs.readFile(filePath, "utf8");
  if (isOpenFactorySpecYaml(rawText)) {
    const compiled = await loadOfsDirectory(baseDir, rawText);
    return {
      config: compiled.config,
      filePath,
      baseDir,
      sourceFormat: "ofs",
      ofsWarnings: compiled.warnings,
    };
  }

  const { config } = parseFactoryYaml(rawText);
  return { config, filePath, baseDir, sourceFormat: "ffimpl", ofsWarnings: [] };
}

function formatEventLine(ev: FactoryCloudEvent): string {
  const tag = ev.subject ? `${C.cyan}[${ev.subject}]${C.reset} ` : "";
  const d = ev.data as Record<string, unknown>;

  switch (ev.type) {
    case "factory.issue.claimed":
      return `${C.bold}→ Claimed${C.reset} ${tag}${String(d.title ?? "")}`;
    case "factory.issue.deferred":
      return `${C.dim}⏳ Deferred${C.reset} ${tag}${String(d.title ?? "")} ${C.yellow}(waiting on ${((d.waitingOn as string[]) ?? []).join(", ")})${C.reset}`;
    case "factory.merge.started":
      return `${C.bold}→ Merging${C.reset} ${C.cyan}${String(d.ref ?? "")}${C.reset}${d.dryRun ? ` ${C.yellow}(dry-run)${C.reset}` : ""} ${C.dim}(via ${String(d.plugin ?? "target")})${C.reset}`;
    case "factory.merge.completed":
      return d.dryRun
        ? `${C.yellow}○${C.reset} ${String(d.summary ?? "")}`
        : d.merged
          ? `${C.green}⎇${C.reset} ${String(d.summary ?? "")}`
          : `${C.red}✗${C.reset} ${String(d.summary ?? "")}`;
    case "factory.merge.skipped":
      return `${C.dim}⏸ Review${C.reset}  ${tag}${String(d.reason ?? "awaiting merge readiness")}`;
    case "factory.post_merge.started":
      return `${C.bold}→ Post-Merge${C.reset} ${C.cyan}${String(d.branch ?? "main")}${C.reset}${d.commitSha ? ` @ ${String(d.commitSha)}` : ""}${d.prNumber ? ` (PR #${String(d.prNumber)})` : ""}`;
    case "factory.post_merge.completed":
      return d.healthy
        ? `${C.green}✓ Post-Merge Healthy${C.reset} (${String(d.stagesRun ?? 0)} stage(s) passed)`
        : `${C.red}✗ Post-Merge Failed${C.reset}${((d.openedIssueIds as string[]) ?? []).length ? ` — opened ${((d.openedIssueIds as string[]) ?? []).join(", ")}` : ""}`;
    case "factory.probe.run.started":
      return `${C.bold}→ Probing${C.reset} ${C.cyan}${String(d.branch ?? "main")}${C.reset} ${C.dim}(${((d.probeIds as string[]) ?? []).join(", ") || "none"})${C.reset}`;
    case "factory.probe.run.completed":
      return d.healthy
        ? `${C.green}✓ Probes Healthy${C.reset} (${String(d.checked ?? 0)} checked)`
        : `${C.red}✗ Probes Failed${C.reset} (${String(d.failed ?? 0)}/${String(d.checked ?? 0)} failed${((d.openedIssueIds as string[]) ?? []).length ? ` — opened ${((d.openedIssueIds as string[]) ?? []).join(", ")}` : ""})`;
    case "factory.scout.started":
      return `${C.bold}→ Scouting${C.reset} ${C.cyan}${String(d.workerId ?? "scout")}${C.reset} ${C.dim}(mode=${String(d.mode ?? "propose")}${d.dryRun ? ", dry-run" : ""}, max=${String(d.maxProposals ?? 2)})${C.reset}`;
    case "factory.scout.skipped":
      return `${C.dim}⏸ Scout${C.reset}   ${String(d.reason ?? "skipped")}`;
    case "factory.scout.completed":
      return `${C.green}✓ Scout Complete${C.reset} (proposed=${String(d.proposedCount ?? 0)}${((d.createdIds as string[]) ?? []).length ? `, created=${((d.createdIds as string[]) ?? []).join(", ")}` : ""}${d.dryRun ? ", dry-run" : ""})`;
    case "factory.budget.halted":
      return `${C.red}⛔ Circuit Breaker${C.reset} ${String(d.reason ?? "budget/failure limit reached")}`;
    case "factory.sandbox.created": {
      const plugin = d.sandboxPlugin ? String(d.sandboxPlugin) : d.isolated ? "git-worktree" : "none";
      const dockerMeta =
        plugin === "docker" || plugin === "podman" || plugin === "apple-container"
          ? ` (${String(d.sandboxImage ?? "node:26-alpine")}${d.sandboxAgentImage ? `, agent=${String(d.sandboxAgentImage)}` : ""}, network=${String(d.sandboxNetwork ?? "none")})`
          : "";
      return `  ${C.dim}sandbox${C.reset} ${tag}branch=${String(d.branch)} plugin=${plugin}${dockerMeta}${d.hasAgentsMd ? " (AGENTS.md loaded)" : ""}`;
    }
    case "factory.worker.invoked":
      return `  ${C.magenta}worker${C.reset}  ${tag}${String(d.workerId)} (${String(d["gen_ai.request.model"] ?? d.plugin)}) attempt=${String(d.attempt)}`;
    case "factory.worker.progress":
      return `  ${C.cyan}· step${C.reset}  ${tag}${String(d.tool ?? d.kind ?? "progress")}: ${String(d.message ?? "")}`;
    case "factory.worker.completed":
      return `  ${C.dim}result${C.reset}  ${tag}${String(d.summary ?? "")}`;
    case "factory.gate.evaluated": {
      const ok = Boolean(d.passed);
      const badge = ok ? `${C.green}PASS${C.reset}` : d.needsHuman ? `${C.yellow}PAUSE${C.reset}` : `${C.red}FAIL${C.reset}`;
      const hidden = d.hiddenFromWorkers ? " [holdout]" : "";
      return `  ${badge}    ${tag}gate=${String(d.gateId)}${hidden} — ${String(d.reason ?? "")}`;
    }
    case "factory.retry.triggered":
      return `  ${C.yellow}↻ retry${C.reset} ${tag}${String(d.fromStage)} → ${String(d.toStage)} (${String(d.retryNumber)}/${String(d.maxRetries)})`;
    case "factory.issue.decomposed":
      return `  ${C.cyan}⑂ split${C.reset} ${tag}${String(d.summary ?? "")}`;
    case "factory.sandbox.merged":
      return `  ${C.green}⎇ merge${C.reset} ${tag}${String(d.branch)} → ${String(d.targetBranch)} (${String(d.commitSha)})`;
    case "factory.deploy.completed":
      return `  ${C.green}🚀 deploy${C.reset} ${tag}${String(d.releaseId)} → ${String(d.environment)} (${String(d.location)})`;
    case "factory.probe.evaluated": {
      const ok = Boolean(d.healthy);
      const badge = ok ? `${C.green}HEALTHY${C.reset}` : `${C.red}DEGRADED${C.reset}`;
      return `  ${badge} ${tag}probe=${String(d.probeId)} — ${String(d.summary ?? "")}`;
    }
    case "factory.issue.opened":
      return `  ${C.yellow}+ issue${C.reset} ${tag}opened: ${String(d.title ?? "")}`;
    case "factory.issue.completed":
      return `${C.green}✓ Done${C.reset}    ${tag}attempts=${String(d.attempts)} tokens=${String(d.tokensUsed)}${d.reason ? ` (${String(d.reason)})` : ""}`;
    case "factory.issue.blocked":
      return `${C.yellow}⏸ Halted${C.reset}  ${tag}status=${String(d.finalStatus)} — ${String(d.reason ?? "")}`;
    case "factory.twin.started":
      return `  ${C.cyan}◈ twin${C.reset}  started ${String(d.twinName)} (${String(d.plugin)})${d.url ? ` @ ${String(d.url)}` : ""}`;
    case "factory.twin.stopped":
      return `  ${C.dim}◈ twin${C.reset}  stopped ${String(d.twinName)}`;
    case "factory.lease.skipped":
      return `  ${C.dim}⏭ lease${C.reset} ${tag}skipped (${String(d.reason ?? "leased")})`;
    default:
      return "";
  }
}

const BOOLEAN_FLAGS = new Set([
  "approve",
  "force",
  "dry-run",
  "no-post-merge",
  "no-delete-branch",
  "no-open-issue",
  "scout-on-idle",
  "no-scout-on-idle",
  "auto-merge",
  "no-auto-merge",
  "draft",
  "no-draft",
  "reconcile-merges",
  "no-reconcile-merges",
  "keep-sandbox",
  "trust-config",
  "allow-anonymous-read",
  "allow-host-bench",
  "allow-autonomy-override",
  "watch",
  "no-watch",
  "paused",
  "record-cassette",
  "re-evaluate-gates",
  "no-schedule",
  "rpc",
  "fix",
  "dispatch",
  "offline",
]);

export function parseScoutModeFlag(
  raw: string | boolean | undefined,
  flagName: string
): "propose" | "auto" | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "propose" && raw !== "auto") {
    throw new Error(`Invalid ${flagName} "${String(raw)}". Expected "propose" or "auto".`);
  }
  return raw;
}

export function parseIssueIdsFlag(raw: string | boolean | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Invalid --issue value. Expected an issue ID (e.g. --issue GH-42 or --issue 42).`);
  }
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error(`Invalid --issue value. Expected at least one issue ID.`);
  }
  return ids;
}

function parsePositiveNumberFlag(raw: string | boolean | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Invalid ${flagName}. Expected a positive number.`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a positive number.`);
  }
  return n;
}

function parseNonNegativeNumberFlag(raw: string | boolean | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Invalid ${flagName}. Expected a non-negative number.`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a non-negative number.`);
  }
  return n;
}

function parseMutuallyExclusiveBool(
  flags: Record<string, string | boolean>,
  posFlag: string,
  negFlag: string
): boolean | undefined {
  const pos = Boolean(flags[posFlag]);
  const neg = Boolean(flags[negFlag]);
  if (pos && neg) {
    throw new Error(`Cannot specify both --${posFlag} and --${negFlag}.`);
  }
  if (pos) return true;
  if (neg) return false;
  return undefined;
}

/**
 * Applies runtime CLI overrides on top of a validated FactoryConfig without mutating `trust.*`.
 * Lets repos commit conservative defaults in `factory.yml` while enabling supervised runtime tuning.
 */
export function applyCliConfigOverrides(
  baseConfig: FactoryConfig,
  flags: Record<string, string | boolean>
): { config: FactoryConfig; activeOverrides: string[] } {
  const activeOverrides: string[] = [];
  const next: FactoryConfig = {
    ...baseConfig,
    workers: Object.fromEntries(
      Object.entries(baseConfig.workers).map(([id, w]) => [id, { ...w }])
    ),
    targets: Object.fromEntries(
      Object.entries(baseConfig.targets).map(([id, t]) => [id, { ...t }])
    ),
    target: baseConfig.target ? { ...baseConfig.target } : undefined,
    sandbox: baseConfig.sandbox ? { ...baseConfig.sandbox } : undefined,
    budgets: baseConfig.budgets ? { ...baseConfig.budgets } : undefined,
    merge_policy: baseConfig.merge_policy ? { ...baseConfig.merge_policy } : undefined,
    scout: baseConfig.scout ? { ...baseConfig.scout } : undefined,
  };

  // 1. Autonomy & merge levers
  const autoMerge = parseMutuallyExclusiveBool(flags, "auto-merge", "no-auto-merge");
  if (autoMerge !== undefined) {
    if (next.target) next.target.auto_merge = autoMerge;
    for (const t of Object.values(next.targets)) t.auto_merge = autoMerge;
    activeOverrides.push(`target.auto_merge=${autoMerge}`);
  }

  const draft = parseMutuallyExclusiveBool(flags, "draft", "no-draft");
  if (draft !== undefined) {
    if (next.target) next.target.draft = draft;
    for (const t of Object.values(next.targets)) t.draft = draft;
    activeOverrides.push(`target.draft=${draft}`);
  }

  const reconcileMerges = parseMutuallyExclusiveBool(flags, "reconcile-merges", "no-reconcile-merges");
  if (reconcileMerges !== undefined) {
    next.merge_policy = {
      reconcile_on_run: reconcileMerges,
      require_approval: next.merge_policy?.require_approval ?? true,
      require_checks: next.merge_policy?.require_checks ?? true,
      allow_draft_when_approved: next.merge_policy?.allow_draft_when_approved ?? true,
      merge_method: next.merge_policy?.merge_method ?? "squash",
      delete_branch: next.merge_policy?.delete_branch ?? true,
      target: next.merge_policy?.target ?? "default",
    };
    activeOverrides.push(`merge_policy.reconcile_on_run=${reconcileMerges}`);
  }

  const scoutOnIdle = parseMutuallyExclusiveBool(flags, "scout-on-idle", "no-scout-on-idle");
  if (scoutOnIdle !== undefined && next.scout) {
    next.scout.on_idle = scoutOnIdle;
    activeOverrides.push(`scout.on_idle=${scoutOnIdle}`);
  }

  const scoutMode = parseScoutModeFlag(flags["scout-mode"], "--scout-mode");
  if (scoutMode !== undefined && next.scout) {
    next.scout.mode = scoutMode;
    activeOverrides.push(`scout.mode=${scoutMode}`);
  }

  const scoutCooldown = parseNonNegativeNumberFlag(flags["scout-cooldown"], "--scout-cooldown");
  if (scoutCooldown !== undefined && next.scout) {
    next.scout.cooldown_minutes = scoutCooldown;
    activeOverrides.push(`scout.cooldown_minutes=${scoutCooldown}`);
  }

  // 2. Throughput & budget guardrails
  const maxCost = parsePositiveNumberFlag(flags["max-cost"], "--max-cost");
  const maxDailyCost = parsePositiveNumberFlag(flags["max-daily-cost"], "--max-daily-cost");
  if (maxCost !== undefined || maxDailyCost !== undefined) {
    next.budgets = {
      max_tokens_per_run: next.budgets?.max_tokens_per_run ?? 100_000,
      max_issues_per_run: next.budgets?.max_issues_per_run ?? 10,
      max_stage_executions: next.budgets?.max_stage_executions ?? 50,
      ...next.budgets,
      ...(maxCost !== undefined ? { max_cost_usd_per_run: maxCost } : {}),
      ...(maxDailyCost !== undefined ? { max_cost_usd_per_day: maxDailyCost } : {}),
    };
    if (maxCost !== undefined) activeOverrides.push(`budgets.max_cost_usd_per_run=$${maxCost}`);
    if (maxDailyCost !== undefined) activeOverrides.push(`budgets.max_cost_usd_per_day=$${maxDailyCost}`);
  }

  if (flags.concurrency !== undefined) {
    if (typeof flags.concurrency !== "string" || !/^\d+$/.test(flags.concurrency.trim())) {
      throw new Error(`Invalid --concurrency "${String(flags.concurrency)}". Expected an integer between 1 and 16.`);
    }
    const c = Number(flags.concurrency.trim());
    if (!Number.isInteger(c) || c < 1 || c > 16) {
      throw new Error(`Invalid --concurrency "${flags.concurrency}". Expected an integer between 1 and 16.`);
    }
    next.concurrency = c;
    activeOverrides.push(`concurrency=${c}`);
  }

  // 3. Model swaps & debugging
  if (flags.model !== undefined) {
    if (typeof flags.model !== "string" || !flags.model.trim()) {
      throw new Error(`Invalid --model value. Expected a non-empty model identifier.`);
    }
    const model = flags.model.trim();
    for (const worker of Object.values(next.workers)) {
      if (worker.plugin !== "shell") {
        worker.model = model;
      }
    }
    activeOverrides.push(`workers.*.model=${model}`);
  }

  if (flags["worker-model"] !== undefined) {
    if (typeof flags["worker-model"] !== "string" || !flags["worker-model"].trim()) {
      throw new Error(
        `Invalid --worker-model value. Expected workerId=model (e.g. --worker-model coder=sonnet).`
      );
    }
    const entries = flags["worker-model"]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const entry of entries) {
      const eq = entry.indexOf("=");
      if (eq <= 0 || eq === entry.length - 1) {
        throw new Error(
          `Invalid --worker-model entry "${entry}". Expected workerId=model (e.g. coder=sonnet).`
        );
      }
      const workerId = entry.slice(0, eq).trim();
      const model = entry.slice(eq + 1).trim();
      if (!next.workers[workerId]) {
        const known = Object.keys(next.workers).join(", ") || "(none)";
        throw new Error(`Unknown worker "${workerId}" in --worker-model. Available workers: ${known}`);
      }
      next.workers[workerId].model = model;
      activeOverrides.push(`workers.${workerId}.model=${model}`);
    }
  }

  if (flags["keep-sandbox"]) {
    if (next.sandbox) {
      next.sandbox.cleanup = false;
    }
    activeOverrides.push(`sandbox.cleanup=false`);
  }

  return { config: next, activeOverrides };
}

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  console.log(`
${C.bold}ffimpl${C.reset} — First-principles, tool-agnostic software factory CLI

${C.bold}Usage:${C.reset}
  ffimpl init       [dir] [--template local|github] [--repo owner/name] [--worker ...] [--actor user]
                                                             Scaffold factory.yml, AGENTS.md, and .gitignore
  ffimpl import     [ofs-dir] [--out factory.yml] [--mode local|github] [--actor user] [--force]
                                                             Compile an Open Factory Spec (OFS) repo into ffimpl factory.yml
  ffimpl doctor     [path]                                   Check environment, credentials, Docker, and CLI binaries
  ffimpl plan       [path] [--issue ID] [overrides...]       Validate config, resolve plugins, preview execution plan
  ffimpl run        [path] [--approve] [--max-issues N] [--issue ID] [overrides...]
                                                             Reconcile backlog through the factory pipeline
  ffimpl tick       [path] [--approve] [--issue ID] [overrides...]
                                                             Reconcile a single backlog issue
  ffimpl watch      [path] [--interval 30] [--probe-interval 300] [--scout-on-idle|--no-scout-on-idle]
                           [--scout-mode propose|auto] [--scout-cooldown M] [--approve] [overrides...]
                                                             Run continuous reconciliation daemon (+ optional probes & idle scout)
  ffimpl probe      [path] [--probe id] [--no-open-issue]    Run configured outer-loop probes & auto-file drift/regressions
  ffimpl scout      [path] [--dry-run] [--force] [--mode propose|auto] [--model M] [--worker-model id=M]
                                                             Proactively inspect ROADMAP/codebase/traces and propose next issues
  ffimpl bench      [path] [--suite benchmarks/suite.yaml] [--compare w1,w2] [--models m1,m2] [--format table|markdown|json]
                                                             Run SHA-pinned OFS-compatible replay benchmarks & compare harnesses/models
  ffimpl replay     <cassette> [path] [--re-evaluate-gates] [--issue ID] [--approve]
                                                             Deterministically replay a recorded cassette offline at $0 LLM cost
  ffimpl export     [path] --target github-actions|compose|temporal|cloudflare-workflows [--out file] [--no-schedule]
                                                             Transpile factory.yml into GitHub Actions, Compose, Temporal, or CF Workflows
  ffimpl readiness  [path] [--config factory.yml] [--format table|markdown|json|badge|html] [--baseline base.json]
                           [--repos d1,d2] [--org-name Org] [--fix] [--min-score N] [--out file]
                                                             Score L1–L5 Agent Readiness, SVG badge, PR delta, or org heatmap
  ffimpl spec       <spec.md> [factory.yml] [--dispatch] [--offline] [--max-tasks N] [--format table|markdown|json] [--out file]
                                                             Slice an RFC/spec into a dependency-ordered task DAG and dispatch to backlog
  ffimpl conformance <plugin|module|cmd> --kind <primitive> [--rpc] [--format table|markdown|json] [--trust-config]
                                                             Run 7-primitive contract & security conformance suite against a plugin
  ffimpl merge      <pr|issue> [path] [--method squash|merge|rebase] [--no-post-merge] [--dry-run]
                                                             Ready & merge a staged PR via target plugin, then run post_merge
  ffimpl post-merge [path] [--sha S] [--pr N]                Run post_merge gates/probes on main & file regressions
  ffimpl approve    <issueId> [path] [--gate id] [--by me]   Record async human approval to resume an in_review issue
  ffimpl graph      [path] [--format mermaid|dot|json]       Export implicit topology graph
  ffimpl status     [path]                                   Inspect backlog, active leases, approvals, and USD cost
  ffimpl ui         [path] [--port 4310] [--host 127.0.0.1] [--watch] [--data-dir dir]
                                                             Start local Control Plane web UI (Board, Diffs, Approvals, Replay, Bench)
  ffimpl serve      [path] [--factories dir1,dir2] [--host 0.0.0.0] [--port 4310] [--data-dir /data] [--auth-token T] [--trust-proxy <provider>] [--trusted-proxies CIDRS]
                           [--webhook-secret S] [--interval 60] [--probe-interval 300] [--scout-on-idle] [--paused]
                                                             Run deployable server (multi-repo UI + Auth + Webhooks + Watch + /healthz)
  ffimpl schema     [--out file]                             Print or write JSON Schema (Draft 2020-12) for factory.yml

${C.bold}Runtime Config Overrides${C.reset} ${C.dim}(keep safe defaults in factory.yml; tune locally — never weakens trust.*):${C.reset}
  --auto-merge | --no-auto-merge           Override target.auto_merge (L4 ↔ L5 toggle)
  --draft | --no-draft                     Override target.draft
  --reconcile-merges | --no-reconcile-merges
                                           Override merge_policy.reconcile_on_run
  --scout-on-idle | --no-scout-on-idle     Enable or disable idle scouting inside \`watch\`
  --scout-mode propose|auto                Override scout.mode inside \`watch\`
  --scout-cooldown <minutes>               Override scout.cooldown_minutes
  --max-cost <usd>                         Override budgets.max_cost_usd_per_run
  --max-daily-cost <usd>                   Override budgets.max_cost_usd_per_day
  --concurrency <1-16>                     Override concurrency
  --issue <id[,id2,...]>                   Target specific issue ID(s) in \`plan\` / \`run\` / \`tick\` / \`watch\`
  --model <model>                          Override model for all non-shell workers
  --worker-model <id=model[,id2=model2]>   Override model for specific worker ID(s)
  --keep-sandbox                           Keep worktree sandbox after completion/failure (sandbox.cleanup=false)
  --record-cassette                        Record deterministic replay cassette to .factory/cassettes/ during \`run\`/\`tick\`

${C.bold}Security & Server Flags${C.reset} ${C.dim}(fail-closed by default):${C.reset}
  --trust-config                           Allow executing JS/TS factory configs & external plugins (or FFIMPL_TRUST_CONFIG=true)
  --trust-proxy <provider>                 Pin reverse-proxy auth: cloudflare | tailscale | oauth2-proxy | header:<name>
  --trusted-proxies <cidrs>                Comma-separated proxy peer IPs/CIDRs (default: 127.0.0.1,::1)
  --allow-anonymous-read                   Explicitly allow unauthenticated read-only UI on non-loopback hosts
  --allow-host-bench                       Allow HTTP /api/bench verifyCommand execution without container/remote sandbox
  --allow-autonomy-override                Allow HTTP /api/tick to weaken draft/auto_merge settings
`);
}

async function hasBinary(bin: string): Promise<boolean> {
  try {
    await execFileAsync("which", [bin]);
    return true;
  } catch {
    return false;
  }
}

async function runDoctor(
  config: FactoryConfig,
  filePath: string,
  baseDir: string,
  trustConfig = false
): Promise<boolean> {
  const checks: Array<{ ok: boolean; label: string; detail: string }> = [];

  const gitOk = await hasBinary("git");
  checks.push({
    ok: gitOk,
    label: "git",
    detail: gitOk ? "found in PATH" : "missing — install git",
  });

  // Check external plugins (ESM/npm modules + JSON-RPC executables) — only probe/import when explicitly trusted
  const allowExternalPlugins =
    trustConfig || process.env.FFIMPL_TRUST_CONFIG === "true";
  for (const ext of config.plugins ?? []) {
    if (!allowExternalPlugins) {
      checks.push({
        ok: true,
        label: `plugin (${ext.name ?? ext.module ?? ext.command})`,
        detail: `external plugin execution skipped during doctor (pass --trust-config to probe)`,
      });
      continue;
    }
    if (ext.module) {
      const tmpReg = createDefaultPluginRegistry();
      try {
        await loadExternalPlugins({ ...config, plugins: [ext] }, tmpReg, baseDir);
        checks.push({
          ok: true,
          label: `plugin (${ext.name ?? ext.module})`,
          detail: `loaded ESM/npm module \`${ext.module}\``,
        });
      } catch (err) {
        checks.push({
          ok: false,
          label: `plugin (${ext.name ?? ext.module})`,
          detail: `failed to load \`${ext.module}\`: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else if (ext.command) {
      const bin = ext.command.trim().split(/\s+/)[0];
      const binOk = (await hasBinary(bin)) || (await fs.access(path.resolve(baseDir, bin)).then(() => true).catch(() => false));
      const desc = binOk ? await describeRpcPlugin(ext.command, baseDir, ext.env) : null;
      checks.push({
        ok: binOk,
        label: `plugin (${ext.name ?? ext.command} · ${ext.kind})`,
        detail: !binOk
          ? `executable \`${bin}\` not found`
          : desc
            ? `JSON-RPC ready (${desc.name ?? ext.name}${desc.version ? ` v${desc.version}` : ""}${desc.description ? ` — ${desc.description}` : ""})`
            : `executable \`${bin}\` found (JSON-RPC command ready)`,
      });
    }
  }

  // Check GitHub credentials if any GitHub plugin is configured
  const usesGitHub =
    config.backlog.plugin === "github-issues" ||
    config.repo.plugin === "github" ||
    config.target?.plugin === "github-pr" ||
    Object.values(config.targets).some((t) => t.plugin === "github-pr") ||
    Object.values(config.gates).some((g) => g.plugin === "github-checks");

  if (usesGitHub) {
    const token = await resolveGitHubToken();
    checks.push({
      ok: Boolean(token),
      label: "GitHub auth",
      detail: token
        ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN
          ? "authenticated via GITHUB_TOKEN/GH_TOKEN"
          : "authenticated via `gh auth token`"
        : "missing — set GITHUB_TOKEN or run `gh auth login`",
    });
  }

  if (config.backlog.plugin === "linear") {
    const ok = Boolean(process.env.LINEAR_API_KEY);
    checks.push({
      ok,
      label: "backlog (linear)",
      detail: ok
        ? "LINEAR_API_KEY is set"
        : "missing LINEAR_API_KEY — run `export LINEAR_API_KEY=lin_api_...`",
    });
  }

  if (config.sandbox && isContainerSandbox(config.sandbox)) {
    const runtimeBin = resolveContainerBin(config.sandbox);
    const ok = await hasBinary(runtimeBin);
    const wsMode = config.sandbox.workspace_mode ?? "worktree";
    checks.push({
      ok,
      label: `sandbox (${config.sandbox.plugin}: ${config.sandbox.image ?? "node:26-alpine"})`,
      detail: ok
        ? `\`${runtimeBin}\` found in PATH (network=${config.sandbox.network ?? "none"}, read_only=${config.sandbox.read_only !== false}, workspace_mode=${wsMode})`
        : `\`${runtimeBin}\` not found in PATH — install ${config.sandbox.plugin} or switch sandbox to git-worktree`,
    });

    if (ok && config.sandbox.agent_image) {
      const img = config.sandbox.agent_image.trim();
      const imgValid = Boolean(img) && !img.startsWith("-") && !/\s/.test(img);
      const imgOk = imgValid
        ? await execFileAsync(runtimeBin, ["image", "inspect", "--", img])
            .then(() => true)
            .catch(() => false)
        : false;
      checks.push({
        ok: imgOk,
        label: `sandbox.agent_image (${config.sandbox.agent_image})`,
        detail: !imgValid
          ? "invalid container image name (must not start with '-' or contain whitespace)"
          : imgOk
            ? `image present locally (CLI workers will run inside ${config.sandbox.plugin} via host LLM egress proxy)`
            : `image not found locally — build with \`docker build -f docker/agent.Dockerfile -t ${config.sandbox.agent_image} .\``,
      });
    }
  }

  for (const [serverName, srv] of Object.entries(config.mcp_servers ?? {})) {
    const ok = await hasBinary(srv.command);
    checks.push({
      ok,
      label: `mcp_servers.${serverName}`,
      detail: ok
        ? `\`${srv.command}\` found in PATH`
        : `\`${srv.command}\` not found in PATH`,
    });
  }

  // Check workers (live LLM API keys + CLI coding agent binaries)
  for (const [id, worker] of Object.entries(config.workers)) {
    const baseUrl = typeof worker.base_url === "string" ? worker.base_url : undefined;
    if (
      worker.plugin === "acp" ||
      worker.plugin in ACP_PRESETS ||
      (worker.transport === "acp" &&
        (worker.plugin === "gemini-cli" || worker.plugin === "claude-code" || worker.plugin === "codex"))
    ) {
      const acpPreset: AcpPresetName =
        worker.plugin === "gemini-cli"
          ? "gemini-acp"
          : worker.plugin === "claude-code"
            ? "claude-acp"
            : worker.plugin === "codex"
              ? "codex-acp"
              : (worker.plugin as AcpPresetName);
      try {
        const spec = resolveAcpCommand(acpPreset, worker);
        const ok =
          (await hasBinary(spec.bin)) ||
          (await fs.access(path.resolve(baseDir, spec.bin)).then(() => true).catch(() => false));
        checks.push({
          ok,
          label: `worker.${id} (${worker.plugin} · ACP)`,
          detail: ok
            ? `\`${spec.bin}${spec.args.length > 0 ? ` ${spec.args.join(" ")}` : ""}\` found in PATH (stdio JSON-RPC ACP)`
            : `\`${spec.bin}\` not found in PATH`,
        });
      } catch (err) {
        checks.push({
          ok: false,
          label: `worker.${id} (${worker.plugin} · ACP)`,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (
      worker.plugin === "claude-code" ||
      worker.plugin === "codex" ||
      worker.plugin === "gemini-cli" ||
      worker.plugin === "pi"
    ) {
      if (shouldContainerizeCliWorker(worker.plugin, config.sandbox)) {
        const keyVar =
          worker.plugin === "claude-code"
            ? "ANTHROPIC_API_KEY"
            : worker.plugin === "codex"
              ? "OPENAI_API_KEY"
              : worker.plugin === "gemini-cli"
                ? "GEMINI_API_KEY"
                : "ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY";
        const keyOk =
          worker.plugin === "gemini-cli"
            ? Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
            : worker.plugin === "pi"
              ? Boolean(
                  process.env.ANTHROPIC_API_KEY ||
                    process.env.OPENAI_API_KEY ||
                    process.env.GEMINI_API_KEY ||
                    process.env.GOOGLE_API_KEY
                )
              : Boolean(process.env[keyVar]);
        checks.push({
          ok: keyOk,
          label: `worker.${id} (${worker.plugin} · containerized)`,
          detail: keyOk
            ? `${keyVar} set on host (injected via ephemeral LLM egress proxy; never exposed to container)`
            : `missing ${keyVar} on host — required for host-side LLM egress proxy`,
        });
      } else {
        const bin =
          typeof worker.command === "string"
            ? worker.command
            : worker.plugin === "claude-code"
              ? "claude"
              : worker.plugin === "codex"
                ? "codex"
                : worker.plugin === "gemini-cli"
                  ? "gemini"
                  : "pi";
        const ok = await hasBinary(bin);
        const dockerTip =
          ok && isContainerSandbox(config.sandbox)
            ? " (runs on host without Bash; set `sandbox.agent_image` to containerize worker too)"
            : "";
        checks.push({
          ok,
          label: `worker.${id} (${worker.plugin})`,
          detail: ok ? `\`${bin}\` found in PATH${dockerTip}` : `\`${bin}\` not found in PATH`,
        });
      }
    } else if (isLiveModel(worker.model, baseUrl)) {
      const creds = resolveProviderCredentials(worker.model!, baseUrl);
      const ok = Boolean(creds.apiKey || baseUrl || process.env.OPENAI_BASE_URL);
      checks.push({
        ok,
        label: `worker.${id} (${worker.model})`,
        detail: ok
          ? baseUrl
            ? `using custom endpoint ${creds.endpoint}`
            : `${creds.envVar} is set`
          : `missing ${creds.envVar} — run \`export ${creds.envVar}=...\``,
      });
    } else {
      checks.push({
        ok: true,
        label: `worker.${id} (${worker.model ?? worker.plugin})`,
        detail: "local / offline mode (no credentials required)",
      });
    }
  }

  console.log(`\n${C.bold}Factory Doctor:${C.reset} ${C.cyan}${config.name}${C.reset} ${C.dim}(${path.relative(process.cwd(), filePath) || filePath})${C.reset}\n`);
  for (const c of checks) {
    const icon = c.ok ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    console.log(`  ${icon} ${C.bold}${c.label}${C.reset} — ${c.detail}`);
  }
  console.log("");

  return checks.every((c) => c.ok);
}

async function runEnvironmentDoctor(targetDir: string): Promise<boolean> {
  const gitOk = await hasBinary("git");
  const dockerOk = await hasBinary("docker");
  const claudeOk = await hasBinary("claude");
  const codexOk = await hasBinary("codex");
  const geminiOk = await hasBinary("gemini");
  const piOk = await hasBinary("pi");
  const agyOk = await hasBinary("agy");
  const opencodeOk = await hasBinary("opencode");
  const copilotOk = await hasBinary("copilot");
  const cursorOk = await hasBinary("cursor-agent");
  const gooseOk = await hasBinary("goose");
  const ghToken = await resolveGitHubToken();
  const hasGitRepo = await fs
    .access(path.join(targetDir, ".git"))
    .then(() => true)
    .catch(() => false);

  const cliHarnesses = [
    claudeOk ? "claude" : null,
    codexOk ? "codex" : null,
    geminiOk ? "gemini (CLI/ACP)" : null,
    piOk ? "pi" : null,
    agyOk ? "agy (ACP)" : null,
    opencodeOk ? "opencode (ACP)" : null,
    copilotOk ? "copilot (ACP)" : null,
    cursorOk ? "cursor-agent (ACP)" : null,
    gooseOk ? "goose (ACP)" : null,
  ].filter(Boolean) as string[];

  const apiKeys = [
    process.env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : null,
    process.env.OPENAI_API_KEY ? "OPENAI_API_KEY" : null,
    process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY ? "GEMINI_API_KEY" : null,
    process.env.LINEAR_API_KEY ? "LINEAR_API_KEY" : null,
  ].filter(Boolean) as string[];

  const checks: Array<{ ok: boolean; optional?: boolean; label: string; detail: string }> = [
    { ok: true, label: "node", detail: process.version },
    {
      ok: gitOk,
      label: "git",
      detail: gitOk ? "found in PATH" : "missing — install git",
    },
    {
      ok: hasGitRepo,
      optional: true,
      label: "git repo",
      detail: hasGitRepo
        ? `initialized in ${targetDir}`
        : `not yet initialized — run \`git init -b main\``,
    },
    {
      ok: Boolean(ghToken),
      optional: true,
      label: "GitHub auth",
      detail: ghToken
        ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN
          ? "authenticated via GITHUB_TOKEN/GH_TOKEN"
          : "authenticated via `gh auth token`"
        : "not configured (optional for local mode; run `gh auth login` for GitHub mode)",
    },
    {
      ok: dockerOk,
      optional: true,
      label: "docker",
      detail: dockerOk
        ? "found in PATH (ready for `sandbox: docker`)"
        : "not found (optional; `sandbox: git-worktree` works without Docker)",
    },
    {
      ok: cliHarnesses.length > 0,
      optional: true,
      label: "CLI coding agents",
      detail:
        cliHarnesses.length > 0
          ? `detected: ${cliHarnesses.join(", ")}`
          : "none found in PATH (claude, codex, gemini, pi, agy, opencode, copilot, cursor-agent, goose)",
    },
    {
      ok: apiKeys.length > 0,
      optional: true,
      label: "API keys",
      detail:
        apiKeys.length > 0
          ? `set: ${apiKeys.join(", ")}`
          : "none set (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY)",
    },
  ];

  console.log(`\n${C.bold}Factory Doctor:${C.reset} ${C.cyan}Environment Check${C.reset} ${C.dim}(no factory.yml in ${targetDir})${C.reset}\n`);
  for (const c of checks) {
    const icon = c.ok
      ? `${C.green}✓${C.reset}`
      : c.optional
        ? `${C.yellow}○${C.reset}`
        : `${C.red}✗${C.reset}`;
    console.log(`  ${icon} ${C.bold}${c.label}${C.reset} — ${c.detail}`);
  }
  console.log(
    `\n${C.cyan}Next step:${C.reset} Run ${C.bold}ffimpl init${C.reset} (local) or ${C.bold}ffimpl init --template github${C.reset} (GitHub Issues/PRs) to scaffold a factory.yml.\n`
  );

  return checks.filter((c) => !c.optional).every((c) => c.ok);
}

async function readScoutSources(baseDir: string, sources: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const realRoot = await fs.realpath(baseDir).catch(() => path.resolve(baseDir));
  for (const rel of sources) {
    const abs = path.resolve(realRoot, rel);
    const relCheck = path.relative(realRoot, abs);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue;
    const lst = await fs.lstat(abs).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    const realAbs = await fs.realpath(abs).catch(() => null);
    if (!realAbs) continue;
    const realRel = path.relative(realRoot, realAbs);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) continue;
    const raw = await fs.readFile(realAbs, "utf8").catch(() => null);
    if (!raw) continue;
    out[rel] = rel.endsWith(".jsonl") ? raw.slice(-6000) : raw.slice(0, 6000);
  }
  return out;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const { positional, flags } = parseFlags(rest);

  if (cmd === "init") {
    const targetDir = path.resolve(process.cwd(), positional[0] ?? ".");
    const templateFlag = typeof flags.template === "string" ? flags.template : undefined;
    if (templateFlag && templateFlag !== "local" && templateFlag !== "github") {
      throw new Error(`Invalid --template "${templateFlag}". Expected "local" or "github".`);
    }
    const workerFlag = typeof flags.worker === "string" ? flags.worker : undefined;
    const validInitWorkers: readonly InitWorker[] = [
      "claude-code",
      "codex",
      "gemini-cli",
      "pi",
      "agy",
      "opencode",
      "goose",
      "copilot",
      "cursor",
      "gemini-acp",
      "acp",
      "coding-agent",
    ];
    if (workerFlag && !validInitWorkers.includes(workerFlag as InitWorker)) {
      throw new Error(
        `Invalid --worker "${workerFlag}". Expected one of: ${validInitWorkers.join(", ")}.`
      );
    }

    const res = await scaffoldFactory({
      dir: targetDir,
      name: typeof flags.name === "string" ? flags.name : undefined,
      template: templateFlag as InitTemplate | undefined,
      repo: typeof flags.repo === "string" ? flags.repo : undefined,
      worker: workerFlag as InitWorker | undefined,
      actor: typeof flags.actor === "string" ? flags.actor : undefined,
      testCommand: typeof flags["test-command"] === "string" ? flags["test-command"] : undefined,
      force: Boolean(flags.force),
    });

    console.log(
      `\n${C.green}✓ Initialized FactoryFactoryImpl${C.reset} in ${C.cyan}${res.dir}${C.reset} ${C.dim}(template=${res.template}, worker=${res.worker})${C.reset}`
    );
    if (res.created.length > 0) console.log(`  ${C.green}+ created:${C.reset} ${res.created.join(", ")}`);
    if (res.updated.length > 0) console.log(`  ${C.yellow}~ updated:${C.reset} ${res.updated.join(", ")}`);
    if (res.skipped.length > 0) console.log(`  ${C.dim}· skipped (already exists): ${res.skipped.join(", ")}${C.reset}`);
    console.log(`\n${C.bold}Next steps:${C.reset}`);
    if (res.template === "github") {
      console.log(`  1. Review ${C.cyan}factory.yml${C.reset} (set \`repo\` and \`trust.authorized_actors\`)`);
      console.log(`  2. Push your initial \`main\` commit to GitHub and label an issue \`factory:ready\``);
      console.log(`  3. Run ${C.bold}ffimpl doctor${C.reset} && ${C.bold}ffimpl plan${C.reset} && ${C.bold}ffimpl tick${C.reset}\n`);
    } else {
      console.log(`  1. Review ${C.cyan}factory.yml${C.reset}, ${C.cyan}AGENTS.md${C.reset}, and ${C.cyan}backlog.jsonl${C.reset}`);
      console.log(`  2. Run ${C.bold}ffimpl doctor${C.reset} && ${C.bold}ffimpl plan${C.reset} && ${C.bold}ffimpl tick${C.reset}\n`);
    }
    return;
  }

  if (cmd === "import") {
    const { filePath, baseDir } = await resolveConfigFile(positional[0]);
    const rawText = await fs.readFile(filePath, "utf8");
    if (!isOpenFactorySpecYaml(rawText)) {
      throw new Error(
        `"${filePath}" does not appear to be an Open Factory Spec file (expected \`schemaVersion: v1alpha1\` / \`v1alpha2\`).`
      );
    }
    const modeFlag = typeof flags.mode === "string" ? flags.mode : undefined;
    if (modeFlag && modeFlag !== "local" && modeFlag !== "github") {
      throw new Error(`Invalid --mode "${modeFlag}". Expected "local" or "github".`);
    }
    const compiled = await loadOfsDirectory(baseDir, rawText, {
      mode: modeFlag as "local" | "github" | undefined,
      defaultActor: typeof flags.actor === "string" ? flags.actor : undefined,
    });
    const rendered = renderCompiledFactoryYaml(compiled.config, [
      `Compiled from Open Factory Spec (${compiled.sourceSchemaVersion}) via \`ffimpl import\``,
      `Review trust.authorized_actors, worker plugins/models, and sandbox settings before running live.`,
    ]);

    if (typeof flags.out === "string") {
      const outPath = path.resolve(process.cwd(), flags.out);
      const exists = await fs.access(outPath).then(() => true).catch(() => false);
      if (exists && !flags.force) {
        throw new Error(`Refusing to overwrite existing "${outPath}" without --force.`);
      }
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, rendered, "utf8");
      console.log(
        `\n${C.green}✓ Imported Open Factory Spec${C.reset} (${compiled.sourceSchemaVersion}) → ${C.cyan}${flags.out}${C.reset}`
      );
      console.log(
        `  ${C.dim}workers=${compiled.mappedWorkers.join(", ") || "(none)"} · scorers=${compiled.mappedScorers.length}${C.reset}`
      );
      if (compiled.warnings.length > 0) {
        console.log(`\n${C.yellow}Compatibility Notes:${C.reset}`);
        for (const w of compiled.warnings) console.log(`  ⚠ ${w}`);
      }
      console.log("");
    } else {
      if (compiled.warnings.length > 0) {
        for (const w of compiled.warnings) {
          console.error(`${C.yellow}⚠ ${w}${C.reset}`);
        }
      }
      process.stdout.write(rendered);
    }
    return;
  }

  if (cmd === "schema") {
    const schemaJson = JSON.stringify(generateFactoryJsonSchema(), null, 2) + "\n";
    if (typeof flags.out === "string") {
      const outPath = path.resolve(process.cwd(), flags.out);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, schemaJson, "utf8");
      console.log(`${C.green}✓ Wrote JSON Schema${C.reset} → ${flags.out}`);
    } else {
      process.stdout.write(schemaJson);
    }
    return;
  }

  if (cmd === "approve") {
    const issueId = positional[0];
    if (!issueId) {
      throw new Error("Usage: ffimpl approve <issueId> [path] [--gate <gateId>] [--by <name>]");
    }
    const { config: appCfg, baseDir: appDir } = await loadFactoryConfig(positional[1]);
    const { store: stateStore } = createStateStore(appCfg, appDir);
    const gateId = typeof flags.gate === "string" ? flags.gate : "*";
    const approvedBy = typeof flags.by === "string" ? flags.by : process.env.USER ?? "operator";
    await stateStore.recordApproval(appCfg.name, {
      issueId,
      gateId,
      approvedBy,
      approvedAt: new Date().toISOString(),
      note: typeof flags.note === "string" ? flags.note : undefined,
    });
    console.log(
      `\n${C.green}✓ Recorded async approval${C.reset} for ${C.cyan}${issueId}${C.reset} (gate=${gateId}, by=${approvedBy})`
    );
    console.log(`${C.dim}Next \`ffimpl run\` / \`ffimpl watch\` cycle will resume and ship ${issueId}.${C.reset}\n`);
    return;
  }

  if (cmd === "doctor") {
    const trustConfig =
      Boolean(flags["trust-config"]) || process.env.FFIMPL_TRUST_CONFIG === "true";
    try {
      const { config, filePath, baseDir } = await loadFactoryConfig(positional[0], { trustConfig });
      const ok = await runDoctor(config, filePath, baseDir, trustConfig);
      if (!ok) process.exit(1);
    } catch (err) {
      if (err instanceof ConfigNotFoundError) {
        const ok = await runEnvironmentDoctor(err.searchedDir);
        if (!ok) process.exit(1);
        return;
      }
      throw err;
    }
    return;
  }

  if (cmd === "spec") {
    const specFileArg = positional[0];
    if (!specFileArg) {
      throw new Error(
        "Usage: ffimpl spec <spec.md> [factory.yml] [--dispatch] [--offline] [--max-tasks 8] [--format table|markdown|json] [--out plan.json]"
      );
    }
    const specPath = path.resolve(process.cwd(), specFileArg);
    const specMarkdown = await fs.readFile(specPath, "utf8");
    const maxTasks =
      typeof flags["max-tasks"] === "string" && /^\d+$/.test(flags["max-tasks"])
        ? Math.max(1, Math.min(20, Number(flags["max-tasks"])))
        : 8;
    const format = typeof flags.format === "string" ? flags.format.toLowerCase() : "table";
    const outFile = typeof flags.out === "string" ? flags.out : undefined;
    const dispatch = Boolean(flags.dispatch);
    const offline = Boolean(flags.offline);

    const cfgArg = positional[1] ?? (typeof flags.config === "string" ? flags.config : undefined);
    let plan: SpecPlan;
    let loadedCfg: FactoryConfig | undefined;
    let loadedBaseDir = process.cwd();
    let loadedRegistry: ReturnType<typeof createDefaultPluginRegistry> | undefined;

    if (cfgArg || dispatch || !offline) {
      try {
        const resolved = await loadFactoryConfig(cfgArg ?? ".", {
          trustConfig: Boolean(flags["trust-config"]),
        });
        loadedCfg = resolved.config;
        loadedBaseDir = resolved.baseDir;
        loadedRegistry = createDefaultPluginRegistry();
      } catch (err) {
        if (dispatch) throw err;
      }
    }

    if (!offline && loadedCfg && loadedRegistry) {
      const workerEntry =
        Object.entries(loadedCfg.workers).find(([, w]) => w.role === "planner") ??
        Object.entries(loadedCfg.workers).find(([, w]) => w.plugin !== "shell");
      if (workerEntry) {
        const [workerId, workerCfg] = workerEntry;
        const workerPlugin = loadedRegistry.getWorker(workerCfg.plugin);
        const prompt = buildSpecPlannerPrompt(specMarkdown, {
          maxTasks,
          repoName: loadedCfg.name,
        });
        const isMockModel = (workerCfg.model ?? "").startsWith("mock-");
        if (isMockModel) {
          plan = buildDeterministicSpecPlan(specMarkdown, maxTasks);
        } else {
          const wres = await workerPlugin.execute(
            {
              workerId,
              issue: {
                id: "SPEC-PLAN",
                title: `Slice specification: ${path.basename(specPath)}`,
                description: prompt,
                status: "in_progress",
              },
              workspace: {
                id: "ws-spec",
                branch: loadedCfg.repo.default_branch ?? "main",
                path: loadedBaseDir,
                isolated: false,
                changes: [],
              },
              config: workerCfg,
              attempt: 1,
              feedback: [],
              skills: [],
              priorNotes: [],
              readOnly: true,
            },
            {
              baseDir: loadedBaseDir,
              factoryName: loadedCfg.name,
              trust: loadedCfg.trust,
            }
          );
          const rawOut = wres.rawOutput ?? wres.summary;
          plan = parseSpecPlanJson(rawOut, path.basename(specPath, path.extname(specPath)));
        }
      } else {
        plan = buildDeterministicSpecPlan(specMarkdown, maxTasks);
      }
    } else {
      plan = buildDeterministicSpecPlan(specMarkdown, maxTasks);
    }

    let outputText: string;
    if (format === "json") {
      outputText = `${JSON.stringify(plan, null, 2)}\n`;
      if (!outFile) process.stdout.write(outputText);
    } else if (format === "markdown" || format === "md") {
      outputText = formatSpecPlanMarkdown(plan);
      if (!outFile) process.stdout.write(outputText);
    } else {
      console.log(
        `\n${C.bold}Workstream Spec Plan:${C.reset} ${C.cyan}${plan.title}${C.reset} (${plan.tasks.length} tasks · ${plan.waveOrder.length} waves · ~${plan.totalEstimatedFiles} files · ~$${plan.totalEstimatedCostUsd.toFixed(2)})\n`
      );
      const byId = new Map(plan.tasks.map((t) => [t.id, t]));
      plan.waveOrder.forEach((wave, waveIdx) => {
        console.log(`  ${C.bold}Wave ${waveIdx + 1}${C.reset}`);
        for (const id of wave) {
          const t = byId.get(id);
          if (!t) continue;
          const deps = t.dependsOn.length > 0 ? ` ${C.dim}(after ${t.dependsOn.join(", ")})${C.reset}` : "";
          console.log(
            `    ${C.cyan}${t.id}${C.reset} [${t.priority}] ${t.title}${deps} ${C.dim}~$${t.estimatedCostUsd.toFixed(2)}${C.reset}`
          );
        }
      });
      console.log("");
      outputText = formatSpecPlanMarkdown(plan);
    }

    if (outFile) {
      const resolvedOut = path.resolve(process.cwd(), outFile);
      await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
      await fs.writeFile(resolvedOut, outputText, "utf8");
      if (format === "table") {
        console.log(`${C.green}✓ Wrote spec plan:${C.reset} ${resolvedOut}`);
      }
    }

    if (dispatch && loadedCfg && loadedRegistry) {
      const backlog = loadedRegistry.getBacklog(loadedCfg.backlog.plugin);
      const idMap = new Map<string, string>();
      const byId = new Map(plan.tasks.map((t) => [t.id, t]));
      const created: Array<{ localId: string; issueId: string; title: string; dependsOn: string[] }> = [];
      for (const wave of plan.waveOrder) {
        for (const localId of wave) {
          const task = byId.get(localId);
          if (!task) continue;
          const resolvedDeps = task.dependsOn
            .map((d) => idMap.get(d))
            .filter((x): x is string => Boolean(x));
          const depLine =
            resolvedDeps.length > 0 ? `\n\nDepends on ${resolvedDeps.join(", ")}` : "";
          const issue = await backlog.create(
            loadedCfg.backlog,
            { baseDir: loadedBaseDir, factoryName: loadedCfg.name, trust: loadedCfg.trust },
            {
              title: task.title,
              description: `${task.description}${depLine}`,
              labels: [...new Set([...(loadedCfg.backlog.labels ?? []), ...task.labels])],
              priority: task.priority,
              dependsOn: resolvedDeps,
            }
          );
          idMap.set(localId, issue.id);
          created.push({ localId, issueId: issue.id, title: issue.title, dependsOn: resolvedDeps });
        }
      }
      if (format === "table") {
        console.log(`${C.green}✓ Dispatched ${created.length} issue(s) to ${loadedCfg.backlog.plugin}:${C.reset}`);
        for (const c of created) {
          const depNote = c.dependsOn.length > 0 ? ` (depends on ${c.dependsOn.join(", ")})` : "";
          console.log(`  ${C.cyan}${c.localId} → ${c.issueId}${C.reset}: ${c.title}${depNote}`);
        }
        console.log("");
      }
    }
    return;
  }

  if (cmd === "readiness") {
    const targetPath = positional[0] ?? process.cwd();
    const format = typeof flags.format === "string" ? flags.format.toLowerCase() : "table";
    const doFix = Boolean(flags.fix);
    const outFile = typeof flags.out === "string" ? flags.out : undefined;
    const configPath = typeof flags.config === "string" ? flags.config : undefined;
    const baselinePath = typeof flags.baseline === "string" ? flags.baseline : undefined;
    const reposFlag = typeof flags.repos === "string" ? flags.repos : undefined;
    const orgName = typeof flags["org-name"] === "string" ? flags["org-name"] : "Organization";
    const minScore =
      typeof flags["min-score"] === "string" ? Number(flags["min-score"]) : undefined;

    if (reposFlag) {
      const repoPaths = reposFlag
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const repoReports: ReadinessReport[] = [];
      for (const rp of repoPaths) {
        const { report } = await inspectRepoReadiness(path.resolve(process.cwd(), rp));
        repoReports.push(report);
      }
      const orgReport = aggregateOrgReadiness(repoReports, orgName);
      let orgOutput: string;
      if (format === "json") {
        orgOutput = `${JSON.stringify(orgReport, null, 2)}\n`;
        if (!outFile) process.stdout.write(orgOutput);
      } else if (format === "html") {
        orgOutput = formatOrgReadinessHtml(orgReport);
        if (!outFile) process.stdout.write(orgOutput);
      } else if (format === "markdown" || format === "md") {
        orgOutput = formatOrgReadinessMarkdown(orgReport);
        if (!outFile) process.stdout.write(orgOutput);
      } else {
        console.log(
          `\n${C.bold}Org Agent Readiness:${C.reset} ${C.cyan}${orgReport.orgName}${C.reset} — ${C.bold}${orgReport.averageScore}/100${C.reset} (${orgReport.averageLevel.tag} ${orgReport.averageLevel.name}, ${orgReport.repoCount} repos)\n`
        );
        for (const r of orgReport.repos) {
          const scoreColor = r.overallScore >= 73 ? C.green : r.overallScore >= 55 ? C.yellow : C.red;
          console.log(
            `  ${r.repoName.padEnd(32)} ${scoreColor}${String(r.overallScore).padStart(3)}/100${C.reset}  ${C.bold}${r.level.tag}${C.reset} ${C.dim}(${r.passedChecks}/${r.totalChecks})${C.reset}`
          );
        }
        console.log("");
        orgOutput = formatOrgReadinessMarkdown(orgReport);
      }
      if (outFile) {
        const resolvedOut = path.resolve(process.cwd(), outFile);
        await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
        await fs.writeFile(resolvedOut, orgOutput, "utf8");
        if (format === "table") {
          console.log(`${C.green}✓ Wrote org readiness report:${C.reset} ${resolvedOut}\n`);
        }
      }
      if (typeof minScore === "number" && Number.isFinite(minScore) && orgReport.averageScore < minScore) {
        console.error(
          `Org Agent Readiness average ${orgReport.averageScore}/100 is below required --min-score ${minScore}.`
        );
        process.exit(1);
      }
      return;
    }

    if (doFix) {
      const fixRes = await applyReadinessFixes(targetPath);
      if (format === "table") {
        if (fixRes.created.length > 0) {
          console.log(`${C.green}✓ Created:${C.reset} ${fixRes.created.join(", ")}`);
        }
        if (fixRes.updated.length > 0) {
          console.log(`${C.cyan}↻ Updated:${C.reset} ${fixRes.updated.join(", ")}`);
        }
        if (fixRes.created.length === 0 && fixRes.updated.length === 0) {
          console.log(`${C.dim}All auto-fixable baseline files already present.${C.reset}`);
        }
      }
    }

    const { report } = await inspectRepoReadiness(targetPath, { configPath });
    let baselineReport: ReadinessReport | null = null;
    if (baselinePath) {
      const rawBase = await fs.readFile(path.resolve(process.cwd(), baselinePath), "utf8");
      baselineReport = JSON.parse(rawBase) as ReadinessReport;
    }

    let outputText: string;
    if (format === "json") {
      outputText = `${JSON.stringify(report, null, 2)}\n`;
      if (!outFile) process.stdout.write(outputText);
    } else if (format === "badge" || format === "svg") {
      outputText = formatReadinessBadgeSvg(report);
      if (!outFile) process.stdout.write(outputText);
    } else if (format === "html") {
      outputText = formatOrgReadinessHtml(aggregateOrgReadiness([report], report.repoName));
      if (!outFile) process.stdout.write(outputText);
    } else if (format === "markdown" || format === "md") {
      outputText = baselineReport
        ? formatReadinessDeltaMarkdown(report, baselineReport)
        : formatReadinessMarkdown(report);
      if (!outFile) process.stdout.write(outputText);
    } else {
      const scoreColor =
        report.overallScore >= 73 ? C.green : report.overallScore >= 55 ? C.yellow : C.red;
      console.log(
        `\n${C.bold}Agent Readiness:${C.reset} ${C.cyan}${report.repoName}${C.reset} — ${scoreColor}${C.bold}${report.overallScore}/100${C.reset} (${C.bold}${report.level.tag} ${report.level.name}${C.reset})\n`
      );
      console.log(`${C.dim}${report.level.summary}${C.reset}\n`);
      for (const pillar of report.pillars) {
        const filled = Math.round(pillar.score / 10);
        const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
        const pColor = pillar.score >= 75 ? C.green : pillar.score >= 50 ? C.yellow : C.red;
        console.log(
          `  ${pillar.name.padEnd(36)} ${pColor}${bar}${C.reset} ${String(pillar.score).padStart(3)}%  ${C.dim}(${pillar.passed}/${pillar.total})${C.reset}`
        );
      }
      if (report.recommendations.length > 0) {
        console.log(`\n${C.bold}Top Recommendations:${C.reset}`);
        for (const rec of report.recommendations.slice(0, 6)) {
          const fixBadge = rec.autoFixable ? ` ${C.cyan}[--fix]${C.reset}` : "";
          console.log(`  • ${C.bold}${rec.label}${C.reset}${fixBadge} — ${rec.action}`);
        }
      }
      console.log("");
      outputText = baselineReport
        ? formatReadinessDeltaMarkdown(report, baselineReport)
        : formatReadinessMarkdown(report);
    }

    if (outFile) {
      const resolvedOut = path.resolve(process.cwd(), outFile);
      await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
      await fs.writeFile(resolvedOut, outputText, "utf8");
      if (format === "table") {
        console.log(`${C.green}✓ Wrote readiness report:${C.reset} ${resolvedOut}\n`);
      }
    }

    if (typeof minScore === "number" && Number.isFinite(minScore) && report.overallScore < minScore) {
      console.error(
        `Agent Readiness score ${report.overallScore}/100 is below required --min-score ${minScore}.`
      );
      process.exit(1);
    }
    return;
  }

  if (cmd === "conformance") {
    const targetPlugin = positional[0];
    const kind = typeof flags.kind === "string" ? flags.kind.trim().toLowerCase() : "";
    const validKinds: readonly ConformancePrimitiveKind[] = [
      "backlog",
      "repo",
      "worker",
      "gate",
      "target",
      "probe",
      "twin",
    ];
    if (!targetPlugin || !validKinds.includes(kind as ConformancePrimitiveKind)) {
      throw new Error(
        `Usage: ffimpl conformance <plugin-name|module-path|rpc-cmd> --kind <${validKinds.join("|")}> [--rpc] [--name <id>] [--config <json>] [--format table|markdown|json] [--trust-config]`
      );
    }
    const primitiveKind = kind as ConformancePrimitiveKind;
    const trustConfig =
      Boolean(flags["trust-config"]) || process.env.FFIMPL_TRUST_CONFIG === "true";
    const sampleConfig =
      typeof flags.config === "string"
        ? (JSON.parse(flags.config) as Record<string, unknown>)
        : undefined;
    const defaultReg = createDefaultPluginRegistry();

    let pluginObj:
      | ReturnType<typeof defaultReg.getBacklog>
      | ReturnType<typeof defaultReg.getRepo>
      | ReturnType<typeof defaultReg.getWorker>
      | ReturnType<typeof defaultReg.getGate>
      | ReturnType<typeof defaultReg.getTarget>
      | ReturnType<typeof defaultReg.getProbe>
      | ReturnType<typeof defaultReg.getTwin>;

    if (Boolean(flags.rpc)) {
      if (!trustConfig) {
        throw new Error(
          `Security violation: refusing to execute external JSON-RPC plugin "${targetPlugin}" without --trust-config.`
        );
      }
      const pluginName = typeof flags.name === "string" ? flags.name : `rpc-${primitiveKind}`;
      const rpcOpts = {
        name: pluginName,
        command: targetPlugin,
        env: {},
      };
      pluginObj =
        primitiveKind === "backlog"
          ? new RpcBacklogPlugin(rpcOpts)
          : primitiveKind === "repo"
            ? new RpcRepoPlugin(rpcOpts)
            : primitiveKind === "worker"
              ? new RpcWorkerPlugin(rpcOpts)
              : primitiveKind === "gate"
                ? new RpcGatePlugin(rpcOpts)
                : primitiveKind === "target"
                  ? new RpcTargetPlugin(rpcOpts)
                  : primitiveKind === "probe"
                    ? new RpcProbePlugin(rpcOpts)
                    : new RpcTwinPlugin(rpcOpts);
    } else if (
      targetPlugin.startsWith(".") ||
      targetPlugin.startsWith("/") ||
      /\.(?:mjs|js|cjs)$/i.test(targetPlugin)
    ) {
      if (!trustConfig) {
        throw new Error(
          `Security violation: refusing to import external plugin module "${targetPlugin}" without --trust-config.`
        );
      }
      const extReg = createDefaultPluginRegistry();
      const loaded = await loadExternalPlugins(
        {
          plugins: [
            {
              module: targetPlugin,
              kind: primitiveKind,
              name: typeof flags.name === "string" ? flags.name : undefined,
              env: {},
            },
          ],
        } as unknown as FactoryConfig,
        extReg,
        process.cwd()
      );
      const pluginName =
        typeof flags.name === "string"
          ? flags.name
          : loaded.find((l) => l.kind === primitiveKind)?.name;
      if (!pluginName) {
        throw new Error(`External module "${targetPlugin}" did not register a "${primitiveKind}" plugin.`);
      }
      pluginObj =
        primitiveKind === "backlog"
          ? extReg.getBacklog(pluginName)
          : primitiveKind === "repo"
            ? extReg.getRepo(pluginName)
            : primitiveKind === "worker"
              ? extReg.getWorker(pluginName)
              : primitiveKind === "gate"
                ? extReg.getGate(pluginName)
                : primitiveKind === "target"
                  ? extReg.getTarget(pluginName)
                  : primitiveKind === "probe"
                    ? extReg.getProbe(pluginName)
                    : extReg.getTwin(pluginName);
    } else {
      pluginObj =
        primitiveKind === "backlog"
          ? defaultReg.getBacklog(targetPlugin)
          : primitiveKind === "repo"
            ? defaultReg.getRepo(targetPlugin)
            : primitiveKind === "worker"
              ? defaultReg.getWorker(targetPlugin)
              : primitiveKind === "gate"
                ? defaultReg.getGate(targetPlugin)
                : primitiveKind === "target"
                  ? defaultReg.getTarget(targetPlugin)
                  : primitiveKind === "probe"
                    ? defaultReg.getProbe(targetPlugin)
                    : defaultReg.getTwin(targetPlugin);
    }

    const report = await runPluginConformance({
      kind: primitiveKind,
      plugin: pluginObj,
      sampleConfig,
    });
    const format = typeof flags.format === "string" ? flags.format.toLowerCase() : "table";
    if (format === "json") {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else if (format === "markdown" || format === "md") {
      process.stdout.write(formatConformanceMarkdown(report));
    } else {
      console.log(
        `\n${C.bold}Plugin Conformance:${C.reset} ${C.cyan}${report.pluginName}${C.reset} (${report.kind}) — ${report.passed ? `${C.green}PASS` : `${C.red}FAIL`}${C.reset} (${report.passedCount}/${report.totalCount}, ${report.durationMs}ms)`
      );
      for (const ch of report.checks) {
        const icon = ch.passed ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
        const tag = ch.category === "security" ? `${C.yellow}[security]${C.reset}` : `${C.dim}[contract]${C.reset}`;
        console.log(`  ${icon} ${tag} ${C.bold}${ch.id}${C.reset} — ${ch.detail}`);
      }
      console.log("");
    }
    if (!report.passed) process.exit(1);
    return;
  }

  if (cmd === "merge" && !positional[0]) {
    throw new Error(
      "Usage: ffimpl merge <pr-number|issue-id> [path] [--method squash|merge|rebase] [--no-post-merge] [--no-delete-branch] [--dry-run]"
    );
  }

  if (cmd === "replay" && !positional[0]) {
    throw new Error(
      "Usage: ffimpl replay <cassette-path-or-id> [factory-path] [--re-evaluate-gates] [--issue ID] [--approve]"
    );
  }

  const trustConfig =
    Boolean(flags["trust-config"]) || process.env.FFIMPL_TRUST_CONFIG === "true";
  const configPathArg = cmd === "merge" || cmd === "replay" ? positional[1] : positional[0];
  const { config: rawConfig, filePath, baseDir, sourceFormat, ofsWarnings } =
    await loadFactoryConfig(configPathArg, { trustConfig });
  const { config, activeOverrides } = applyCliConfigOverrides(rawConfig, flags);
  const issueIds = parseIssueIdsFlag(flags.issue);

  const registry = createDefaultPluginRegistry();
  const isReadOnlyInspectCmd = cmd === "graph" || cmd === "plan" || cmd === "status";
  if ((config.plugins ?? []).length > 0) {
    if (trustConfig) {
      await loadExternalPlugins(config, registry, baseDir);
    } else if (!isReadOnlyInspectCmd) {
      throw new Error(
        `Security violation: factory "${config.name}" declares ${(config.plugins ?? []).length} external plugin(s). Pass \`--trust-config\` (or set \`FFIMPL_TRUST_CONFIG=true\`) to load and execute external plugins.`
      );
    }
  }
  const engine = new FactoryEngine(config, registry);

  if (cmd === "graph") {
    const plan = await engine.plan({ baseDir });
    const fmt = String(flags.format ?? "mermaid");
    if (fmt === "dot") {
      console.log(exportGraphToDot(plan.graph));
    } else if (fmt === "json") {
      console.log(JSON.stringify(plan.graph, null, 2));
    } else {
      console.log(exportGraphToMermaid(plan.graph));
    }
    return;
  }

  if (cmd === "plan") {
    const plan = await engine.plan({ baseDir, issueIds });
    console.log(`\n${C.bold}Factory Plan:${C.reset} ${C.cyan}${plan.factoryName}${C.reset} ${C.dim}(${path.relative(process.cwd(), filePath) || filePath})${C.reset}`);
    if (sourceFormat === "ofs") {
      console.log(`${C.bold}Source Spec:${C.reset}  ${C.magenta}Open Factory Spec (auto-compiled to ffimpl/v1alpha1)${C.reset}`);
    }
    if (activeOverrides.length > 0 || issueIds) {
      const parts = [...activeOverrides, ...(issueIds ? [`issue=${issueIds.join(",")}`] : [])];
      console.log(`${C.bold}CLI Overrides:${C.reset} ${C.yellow}${parts.join(", ")}${C.reset}`);
    }
    console.log(`${C.bold}Pipeline:${C.reset}     ${plan.graph.stages.join(" → ")}`);
    if (config.post_merge.length > 0) {
      console.log(`${C.bold}Post-Merge:${C.reset}   ${config.post_merge.map((s) => s.stage).join(" → ")}`);
    }
    console.log(`${C.bold}Concurrency:${C.reset}  ${config.concurrency}`);
    console.log(`\n${C.bold}Providers Resolved:${C.reset}`);
    for (const p of plan.pluginsResolved) {
      const ok = p.available ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
      console.log(`  ${ok} ${p.primitive}.${p.id} → ${p.plugin}`);
    }
    const allWarnings = [...ofsWarnings, ...plan.warnings];
    if (allWarnings.length > 0) {
      console.log(`\n${C.yellow}Warnings:${C.reset}`);
      for (const w of allWarnings) console.log(`  ⚠ ${w}`);
    }
    console.log(`\n${C.bold}Planned Actions (${plan.plannedActions.length} claimable issue(s)):${C.reset}`);
    if (plan.plannedActions.length === 0) {
      console.log(`  ${C.dim}No claimable (todo) issues in backlog.${C.reset}`);
    } else {
      for (const a of plan.plannedActions) {
        console.log(
          `  ${C.green}+${C.reset} ${a.issueId}: ${a.issueTitle} ${C.dim}[${a.isolated ? "isolated worktree" : "direct repo"}]${C.reset}`
        );
      }
    }
    if (plan.deferredIssues.length > 0) {
      console.log(`\n${C.bold}Deferred (${plan.deferredIssues.length} waiting on dependencies):${C.reset}`);
      for (const d of plan.deferredIssues) {
        console.log(
          `  ${C.yellow}⏳${C.reset} ${d.issueId}: ${d.issueTitle} ${C.dim}[waiting on ${d.waitingOn.join(", ")}]${C.reset}`
        );
      }
    }
    console.log("");
    return;
  }

  if (cmd === "merge") {
    const ref = positional[0]!;
    const methodFlag = typeof flags.method === "string" ? flags.method : undefined;
    if (methodFlag && methodFlag !== "squash" && methodFlag !== "merge" && methodFlag !== "rebase") {
      throw new Error(`Invalid --method "${methodFlag}". Expected "squash", "merge", or "rebase".`);
    }
    const dryRun = Boolean(flags["dry-run"]);
    const { store: stateStore } = createStateStore(config, baseDir);
    const recorder = createLiveRunRecorder(baseDir, config.name, "merge", { persistLive: !dryRun });
    const report = await engine.merge({
      baseDir,
      ref,
      target: typeof flags.target === "string" ? flags.target : undefined,
      mergeMethod: methodFlag as "squash" | "merge" | "rebase" | undefined,
      deleteBranch: !Boolean(flags["no-delete-branch"]),
      dryRun,
      runPostMerge: !Boolean(flags["no-post-merge"]),
      openIssueOnFailure: !Boolean(flags["no-open-issue"]),
      stateStore,
      onEvent: (ev) => {
        recorder.onEvent(ev);
        const line = formatEventLine(ev);
        if (line) console.log(line);
      },
    });

    if (!dryRun) {
      await recorder.finalize(report.events);
    }

    const pmSummary = report.postMerge
      ? ` postMerge=${report.postMerge.healthy ? "healthy" : "FAILED"}`
      : "";
    console.log(
      `\n${C.bold}Merge Summary:${C.reset} ref=${report.result.ref} merged=${report.result.merged}${dryRun ? " (dry-run)" : ""}${pmSummary}\n`
    );
    if (report.postMerge && !report.postMerge.healthy) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "post-merge") {
    const { store: stateStore } = createStateStore(config, baseDir);
    const recorder = createLiveRunRecorder(baseDir, config.name, "post-merge");
    const report = await engine.runPostMerge({
      baseDir,
      commitSha: typeof flags.sha === "string" ? flags.sha : undefined,
      prNumber: typeof flags.pr === "string" ? flags.pr : undefined,
      openIssueOnFailure: !flags["no-open-issue"],
      stateStore,
      traceparent: typeof flags.traceparent === "string" ? flags.traceparent : process.env.TRACEPARENT,
      tracestate: typeof flags.tracestate === "string" ? flags.tracestate : process.env.TRACESTATE,
      onEvent: (ev) => {
        recorder.onEvent(ev);
        const line = formatEventLine(ev);
        if (line) console.log(line);
      },
    });

    await recorder.finalize(report.events);

    console.log(
      `\n${C.bold}Post-Merge Summary:${C.reset} healthy=${report.healthy} stages=${report.stages.length} openedIssues=${report.openedIssueIds.length} releases=${report.releases.length}\n`
    );
    if (!report.healthy) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "scout") {
    const modeOverride = parseScoutModeFlag(flags.mode, "--mode");
    const dryRun = Boolean(flags["dry-run"]);
    const force = Boolean(flags.force);
    if (activeOverrides.length > 0) {
      console.log(`${C.dim}CLI overrides: ${activeOverrides.join(", ")}${C.reset}`);
    }
    const { store: stateStore } = createStateStore(config, baseDir);
    const sourceContents = await readScoutSources(baseDir, config.scout?.sources ?? []);
    const recorder = createLiveRunRecorder(baseDir, config.name, "scout", { persistLive: false });
    const report = await engine.runScout({
      baseDir,
      dryRun,
      force,
      mode: modeOverride,
      sourceContents,
      stateStore,
      onEvent: (ev) => {
        const line = formatEventLine(ev);
        if (line) console.log(line);
      },
    });

    if (report.proposals.length > 0) {
      console.log(`\n${C.bold}${dryRun ? "Proposed Issues (dry-run):" : "Scouted Issues:"}${C.reset}`);
      for (let i = 0; i < report.proposals.length; i += 1) {
        const p = report.proposals[i];
        const created = report.createdIssues[i];
        const idTag = created ? `${C.cyan}[${created.id}]${C.reset} ` : `${C.yellow}[dry-run]${C.reset} `;
        console.log(`  ${idTag}${C.bold}${p.title}${C.reset} ${C.dim}(priority=${p.priority ?? "medium"})${C.reset}`);
        if (p.rationale) console.log(`    ${C.dim}${p.rationale}${C.reset}`);
      }
    }

    if (!dryRun && !report.skipped) {
      await recorder.finalize(report.events);
    }

    const skipMeta = report.skipped ? ` skipped=true (${report.skipReason})` : "";
    console.log(
      `\n${C.bold}Scout Summary:${C.reset} mode=${report.mode} proposed=${report.proposals.length} created=${report.createdIssues.length} tokens=${report.tokensUsed} cost=$${report.costUsd.toFixed(4)}${skipMeta}\n`
    );
    return;
  }

  if (cmd === "bench") {
    const firstWorker = Object.values(config.workers).find((w) => w.plugin !== "shell");
    const variants = parseBenchmarkVariants({
      compare: typeof flags.compare === "string" ? flags.compare : undefined,
      models: typeof flags.models === "string" ? flags.models : undefined,
      defaultWorkerPlugin: firstWorker?.plugin,
      defaultModel: firstWorker?.model,
    });
    const taskFilter =
      typeof flags.task === "string"
        ? flags.task
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const fmt = typeof flags.format === "string" ? flags.format : "table";

    console.log(
      `\n${C.bold}Running Factory Benchmark:${C.reset} ${C.cyan}${config.name}${C.reset} ${C.dim}(variants=${variants.map((v) => v.label).join(", ")})${C.reset}`
    );
    const { report, savedPath } = await runBenchmarkSuite({
      baseDir,
      config,
      registry,
      suitePath: typeof flags.suite === "string" ? flags.suite : undefined,
      variants,
      taskFilter,
      onProgress: (msg) => console.log(`  ${C.dim}${msg}${C.reset}`),
    });

    if (typeof flags.out === "string") {
      const outPath = path.resolve(process.cwd(), flags.out);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const content =
        fmt === "markdown"
          ? formatBenchmarkMarkdown(report)
          : JSON.stringify(report, null, 2) + "\n";
      await fs.writeFile(outPath, content, "utf8");
    }

    if (fmt === "json") {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else if (fmt === "markdown") {
      process.stdout.write("\n" + formatBenchmarkMarkdown(report));
    } else {
      console.log(`\n${C.bold}Benchmark Scorecard (${report.suiteName}):${C.reset}`);
      for (const s of report.summaries) {
        const cps = s.costPerSolvedUsd !== null ? `$${s.costPerSolvedUsd.toFixed(4)}/solved` : "n/a";
        const color = s.passed === s.total ? C.green : s.passed > 0 ? C.yellow : C.red;
        console.log(
          `  ${color}${s.passed}/${s.total} (${s.passRate}%)${C.reset} ${C.bold}${s.label}${C.reset} ${C.dim}avgRetries=${s.avgAttempts} avgTime=${(s.avgWallTimeMs / 1000).toFixed(1)}s tokens=${s.totalTokens} cost=$${s.totalCostUsd.toFixed(4)} (${cps})${C.reset}`
        );
      }
      console.log(`${C.dim}Saved scorecard → ${path.relative(process.cwd(), savedPath)}${C.reset}\n`);
    }
    return;
  }

  if (cmd === "probe") {
    const probeIds =
      typeof flags.probe === "string"
        ? flags.probe
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const recorder = createLiveRunRecorder(baseDir, config.name, "probe");
    const report = await engine.runProbes({
      baseDir,
      probeIds,
      openIssueOnFailure: !flags["no-open-issue"],
      traceparent: typeof flags.traceparent === "string" ? flags.traceparent : process.env.TRACEPARENT,
      tracestate: typeof flags.tracestate === "string" ? flags.tracestate : process.env.TRACESTATE,
      onEvent: (ev) => {
        recorder.onEvent(ev);
        const line = formatEventLine(ev);
        if (line) console.log(line);
      },
    });

    await recorder.finalize(report.events);

    console.log(
      `\n${C.bold}Probe Summary:${C.reset} healthy=${report.healthy} checked=${report.checks.length} openedIssues=${report.openedIssueIds.length}\n`
    );
    if (!report.healthy) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "ui" || cmd === "serve") {
    const isServe = cmd === "serve";
    const host =
      typeof flags.host === "string" ? flags.host : isServe ? "0.0.0.0" : "127.0.0.1";
    const port =
      flags.port !== undefined
        ? Number(flags.port)
        : process.env.PORT
          ? Number(process.env.PORT)
          : 4310;
    const dataDir =
      typeof flags["data-dir"] === "string"
        ? path.resolve(flags["data-dir"])
        : process.env.FFIMPL_DATA_DIR
          ? path.resolve(process.env.FFIMPL_DATA_DIR)
          : undefined;
    const stateConfig =
      dataDir
        ? {
            ...config,
            state: {
              ...(config.state ?? { backend: "file" as const }),
              path: path.join(
                dataDir,
                config.state?.backend === "sqlite" ? "state.db" : "state.json"
              ),
            },
          }
        : config;
    const { store: stateStore, backend: stateBackend, location: stateLocation } = createStateStore(
      stateConfig,
      baseDir
    );

    const authToken =
      typeof flags["auth-token"] === "string"
        ? flags["auth-token"]
        : process.env.FFIMPL_UI_TOKEN;
    const rawTrustProxy =
      typeof flags["trust-proxy"] === "string"
        ? flags["trust-proxy"]
        : flags["trust-proxy"] === true
          ? true
          : process.env.FFIMPL_TRUST_PROXY && process.env.FFIMPL_TRUST_PROXY !== "false"
            ? process.env.FFIMPL_TRUST_PROXY === "true"
              ? true
              : process.env.FFIMPL_TRUST_PROXY
            : undefined;
    const trustProxyConfig = resolveTrustProxyConfig(rawTrustProxy);
    const trustProxy = trustProxyConfig ? (typeof rawTrustProxy === "string" ? rawTrustProxy : undefined) : undefined;
    const trustedProxiesRaw =
      typeof flags["trusted-proxies"] === "string"
        ? flags["trusted-proxies"]
        : process.env.FFIMPL_TRUSTED_PROXIES;
    const trustedProxies = trustedProxiesRaw
      ? trustedProxiesRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const cfTeamDomain = process.env.CF_ACCESS_TEAM_DOMAIN;
    const cfAud = process.env.CF_ACCESS_AUD;
    const cloudflareAccess =
      cfTeamDomain && cfAud
        ? { teamDomain: cfTeamDomain, aud: cfAud }
        : undefined;
    const allowAnonymousRead = Boolean(flags["allow-anonymous-read"]);
    const allowHostBench = Boolean(flags["allow-host-bench"]);
    const allowAutonomyOverride = Boolean(flags["allow-autonomy-override"]);
    const webhookSecret =
      typeof flags["webhook-secret"] === "string"
        ? flags["webhook-secret"]
        : process.env.FFIMPL_WEBHOOK_SECRET;
    const githubClientId = process.env.GITHUB_CLIENT_ID;
    const githubClientSecret = process.env.GITHUB_CLIENT_SECRET;
    const githubOAuth =
      githubClientId && githubClientSecret
        ? {
            clientId: githubClientId,
            clientSecret: githubClientSecret,
            publicUrl: process.env.FFIMPL_PUBLIC_URL,
          }
        : undefined;

    const hasExplicitAuth = Boolean(authToken || trustProxyConfig || githubOAuth);
    if (!isLoopbackHost(host) && !hasExplicitAuth && !allowAnonymousRead) {
      throw new Error(
        `Refusing to bind ${cmd} to non-loopback host "${host}" without authentication. Configure --auth-token / FFIMPL_UI_TOKEN, --trust-proxy <cloudflare|tailscale|oauth2-proxy|header:name>, or GitHub OAuth (or pass --allow-anonymous-read for explicit read-only exposure).`
      );
    }

    const assertActorsConfigured = (cfg: FactoryConfig) => {
      if ((githubOAuth || trustProxyConfig) && !(cfg.trust?.authorized_actors && cfg.trust.authorized_actors.length > 0)) {
        throw new Error(
          `Refusing to start with ${githubOAuth ? "GitHub OAuth" : "--trust-proxy"} for factory "${cfg.name}" because trust.authorized_actors is empty. Add your authorized actor handles/emails to trust.authorized_actors in factory.yml.`
        );
      }
    };

    const schedulerEnabled = isServe ? !Boolean(flags["no-watch"]) : Boolean(flags.watch);
    const intervalSec = flags.interval !== undefined ? Number(flags.interval) : 60;
    const probeIntervalSec =
      flags["probe-interval"] !== undefined ? Number(flags["probe-interval"]) : 0;
    const scoutOnIdle = Boolean(flags["scout-on-idle"]);
    const paused = Boolean(flags.paused);

    const factoriesRaw =
      typeof flags.factories === "string"
        ? flags.factories
        : process.env.FFIMPL_FACTORIES;
    const factoryTargets = factoriesRaw
      ? factoriesRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : [];

    if (factoryTargets.length <= 1) {
      assertActorsConfigured(config);
    }

    const ui =
      factoryTargets.length > 1
        ? await (async () => {
            const mounted = [];
            for (const target of factoryTargets) {
              const loaded = await loadFactoryConfig(target);
              assertActorsConfigured(loaded.config);
              const routeId = sanitizeFactoryRouteId(loaded.config.name);
              const fDataDir = dataDir ? path.join(dataDir, routeId) : undefined;
              const fStateConfig = fDataDir
                ? {
                    ...loaded.config,
                    state: {
                      ...(loaded.config.state ?? { backend: "file" as const }),
                      path: path.join(
                        fDataDir,
                        loaded.config.state?.backend === "sqlite" ? "state.db" : "state.json"
                      ),
                    },
                  }
                : loaded.config;
              const fState = createStateStore(fStateConfig, loaded.baseDir);
              mounted.push({
                id: routeId,
                options: {
                  config: loaded.config,
                  baseDir: loaded.baseDir,
                  configPath: loaded.filePath,
                  dataDir: fDataDir,
                  registry,
                  stateStore: fState.store,
                  stateBackend: fState.backend,
                  stateLocation: fState.location,
                  host,
                  port,
                  authToken,
                  trustProxy,
                  trustedProxies,
                  cloudflareAccess,
                  githubOAuth,
                  allowAnonymousRead,
                  allowHostBench,
                  allowAutonomyOverride,
                  webhookSecret,
                  scheduler: {
                    enabled: schedulerEnabled,
                    intervalSec,
                    probeIntervalSec,
                    scoutOnIdle,
                    paused,
                  },
                },
              });
            }
            return startMultiFactoryUiServer({ host, port, factories: mounted });
          })()
        : await startFactoryUiServer({
            config,
            baseDir,
            configPath: filePath,
            dataDir,
            registry,
            stateStore,
            stateBackend,
            stateLocation,
            host,
            port,
            authToken,
            trustProxy,
            trustedProxies,
            cloudflareAccess,
            githubOAuth,
            allowAnonymousRead,
            allowHostBench,
            allowAutonomyOverride,
            webhookSecret,
            scheduler: {
              enabled: schedulerEnabled,
              intervalSec,
              probeIntervalSec,
              scoutOnIdle,
              paused,
            },
          });
    const modeLabel = isServe ? "ffimpl Server" : "ffimpl Control Plane";
    const authLabel = [
      authToken ? "token" : null,
      trustProxy ? "proxy" : null,
      githubOAuth ? "github-oauth" : null,
    ]
      .filter(Boolean)
      .join("+") || (host === "127.0.0.1" || host === "localhost" || host === "::1" ? "loopback" : "readonly");
    console.log(
      `\n${C.bold}${modeLabel}:${C.reset} ${C.cyan}${ui.url}${C.reset} ${C.dim}(factory=${config.name}, state=${stateBackend}, auth=${authLabel}, scheduler=${schedulerEnabled ? (paused ? "paused" : `${intervalSec}s`) : "manual"}, webhooks=${webhookSecret ? "enabled" : "off"})${C.reset}\n`
    );
    await new Promise<void>((resolve) => {
      const stop = () => {
        console.log(`\n${C.dim}Draining active runs and shutting down ${modeLabel}...${C.reset}`);
        void ui.close().then(resolve);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return;
  }

  if (cmd === "export") {
    const rawTarget = typeof flags.target === "string" ? flags.target.trim().toLowerCase() : "";
    const validTargets: readonly ExportTarget[] = [
      "github-actions",
      "compose",
      "temporal",
      "cloudflare-workflows",
    ];
    if (!validTargets.includes(rawTarget as ExportTarget)) {
      throw new Error(
        `Usage: ffimpl export [path] --target <${validTargets.join("|")}> [--out file] [--cron "0 * * * *"] [--no-schedule] [--force]`
      );
    }
    const relFactoryPath = path.relative(process.cwd(), filePath).replace(/\\/g, "/") || ".";
    const exported = exportFactoryTarget(config, rawTarget as ExportTarget, {
      factoryPath: relFactoryPath.startsWith("..") ? "." : relFactoryPath,
      cron: typeof flags.cron === "string" ? flags.cron : undefined,
      enableSchedule: !Boolean(flags["no-schedule"]),
    });

    if (typeof flags.out === "string") {
      const outPath = path.resolve(process.cwd(), flags.out);
      const exists = await fs.access(outPath).then(() => true).catch(() => false);
      if (exists && !flags.force) {
        throw new Error(`Refusing to overwrite existing "${outPath}" without --force.`);
      }
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, exported.content, "utf8");
      console.log(
        `\n${C.green}✓ Exported ${exported.target}${C.reset} → ${C.cyan}${flags.out}${C.reset}`
      );
      for (const note of exported.notes) {
        console.log(`  ${C.dim}· ${note}${C.reset}`);
      }
      console.log("");
    } else {
      process.stdout.write(exported.content);
    }
    return;
  }

  if (cmd === "replay") {
    const cassetteArg = positional[0];
    const directPath = path.resolve(process.cwd(), cassetteArg);
    const fallbackPath = path.join(
      baseDir,
      ".factory",
      "cassettes",
      cassetteArg.endsWith(".json") ? cassetteArg : `${cassetteArg}.json`
    );
    const resolvedPath = (await fs.access(directPath).then(() => directPath).catch(() => null)) ?? fallbackPath;
    const rawCassette = await fs.readFile(resolvedPath, "utf8");
    const cassette = parseCassetteJson(rawCassette);
    const reEvaluateGates = Boolean(flags["re-evaluate-gates"]);
    const player = new CassettePlayer(cassette);
    const replayRegistry = createCassettePluginRegistry(registry, {
      mode: "replay",
      player,
      reEvaluateGates,
      offlineBacklogAndTarget: true,
    });
    const replayEngine = new FactoryEngine(config, replayRegistry);

    console.log(
      `\n${C.bold}Cassette Replay:${C.reset} ${C.cyan}${cassette.id}${C.reset} ${C.dim}(factory=${cassette.factoryName}, reEvaluateGates=${reEvaluateGates}, issues=${cassette.issues.length}, entries=${cassette.entries.length})${C.reset}`
    );

    const report = await replayEngine.run({
      baseDir,
      issueIds,
      stateStore: new MemoryStateStore(),
      humanApproval: Boolean(flags.approve) ? async () => true : undefined,
      onEvent: (ev) => {
        const line = formatEventLine(ev);
        if (line) console.log(line);
      },
    });

    console.log(
      `\n${C.green}✓ Replay complete:${C.reset} outcomes=${report.outcomes.length} · workerHits=${player.stats.workerHits} · gateHits=${player.stats.gateHits} · liveGateChecks=${player.stats.gateLiveReEvaluations} · $0.00 live API cost\n`
    );
    return;
  }

  if (cmd === "status") {
    const backlogPlugin = registry.getBacklog(config.backlog.plugin);
    const issues = await backlogPlugin.list(config.backlog, {
      baseDir,
      factoryName: config.name,
      trust: config.trust,
    });
    const { store: stateStore, backend: stateBackend } = createStateStore(config, baseDir);
    const st = await stateStore.load(config.name);

    console.log(`\n${C.bold}Factory Status:${C.reset} ${C.cyan}${config.name}${C.reset} ${C.dim}(state=${stateBackend})${C.reset}`);
    for (const issue of issues) {
      const waitingOn = issue.status === "todo" ? resolveUnmetDependencies(issue, issues) : [];
      const color =
        issue.status === "done"
          ? C.green
          : issue.status === "in_review" || waitingOn.length > 0
            ? C.yellow
            : issue.status === "blocked"
              ? C.red
              : C.cyan;
      const waitTag = waitingOn.length > 0 ? ` ${C.dim}(waiting on ${waitingOn.join(", ")})${C.reset}` : "";
      console.log(`  ${color}[${issue.status.padEnd(11)}]${C.reset} ${issue.id} — ${issue.title}${waitTag}`);
    }

    const activeLeases = Object.values(st.leases).filter((l) => Date.parse(l.expiresAt) > Date.now());
    const spend24h = computeRollingSpendUsd(st);
    const failStreak = countRecentConsecutiveFailures(st);
    const dailyCapStr =
      config.budgets?.max_cost_usd_per_day !== undefined
        ? `/$${config.budgets.max_cost_usd_per_day.toFixed(2)}`
        : "";
    console.log(
      `\n${C.bold}State & Economics:${C.reset} processed=${st.totals.issuesProcessed} succeeded=${st.totals.issuesSucceeded} tokens=${st.totals.tokensUsed.toLocaleString()} cost=$${st.totals.costUsd.toFixed(4)} (24h=$${spend24h.toFixed(4)}${dailyCapStr}) failStreak=${failStreak} activeLeases=${activeLeases.length} approvals=${st.approvals.length}`
    );
    console.log("");
    return;
  }

  if (cmd === "run" || cmd === "tick" || cmd === "watch") {
    const { store: stateStore } = createStateStore(config, baseDir);
    const autoApprove = Boolean(flags.approve);
    const maxIssues = cmd === "tick" ? 1 : flags["max-issues"] ? Number(flags["max-issues"]) : undefined;
    const recordCassette = Boolean(flags["record-cassette"]);

    const runCycle = async () => {
      const recorder = createLiveRunRecorder(baseDir, config.name, cmd, { persistLive: true });
      const cassetteRecorder = recordCassette ? new CassetteRecorder(config.name) : undefined;
      const cycleEngine = cassetteRecorder
        ? new FactoryEngine(
            config,
            createCassettePluginRegistry(registry, { mode: "record", recorder: cassetteRecorder })
          )
        : engine;
      let streamingStarted = cmd !== "watch";
      const idleBuffer: FactoryCloudEvent[] = [];

      const traceparent =
        typeof flags.traceparent === "string" ? flags.traceparent : process.env.TRACEPARENT;
      const tracestate =
        typeof flags.tracestate === "string" ? flags.tracestate : process.env.TRACESTATE;
      const report = await cycleEngine.run({
        baseDir,
        maxIssues,
        issueIds,
        stateStore,
        ownerId: `cli-${process.pid}`,
        humanApproval: autoApprove ? async () => true : undefined,
        traceparent,
        tracestate,
        onEvent: (ev) => {
          if (!streamingStarted) {
            if (
              ev.type !== "factory.plan.created" &&
              ev.type !== "factory.run.started" &&
              ev.type !== "factory.run.completed"
            ) {
              streamingStarted = true;
              for (const buffered of idleBuffer) recorder.onEvent(buffered);
              idleBuffer.length = 0;
              recorder.onEvent(ev);
            } else {
              idleBuffer.push(ev);
            }
          } else {
            recorder.onEvent(ev);
          }
          const line = formatEventLine(ev);
          if (line) console.log(line);
        },
      });
      if (report.outcomes.length > 0 || report.merges.length > 0 || Boolean(report.haltedReason) || cmd !== "watch") {
        const { logPath, exportedSpans } = await recorder.finalize(report.events, report.outcomes);
        if (cassetteRecorder) {
          const cassetteDoc = cassetteRecorder.toJSON();
          const cassetteDir = path.join(baseDir, ".factory", "cassettes");
          await fs.mkdir(cassetteDir, { recursive: true });
          const cassettePath = path.join(cassetteDir, `${cassetteDoc.id}.json`);
          await fs.writeFile(cassettePath, JSON.stringify(cassetteDoc, null, 2) + "\n", "utf8");
          console.log(
            `${C.cyan}📼 Recorded cassette${C.reset} → ${path.relative(process.cwd(), cassettePath)} (${cassetteDoc.entries.length} entries)`
          );
        }
        if (exportedSpans) {
          console.log(`${C.dim}Exported ${exportedSpans} OTel spans to ${process.env.OTEL_EXPORTER_OTLP_ENDPOINT}${C.reset}`);
        }
        const costStr = `$${report.totalCostUsd.toFixed(4)}`;
        const mergedCount = report.merges.filter((m) => m.result.merged).length;
        const mergeMeta = mergedCount > 0 ? ` merges=${mergedCount}` : "";
        const pmMeta = report.postMerges.length > 0 ? ` postMerges=${report.postMerges.length}` : "";
        console.log(
          `\n${C.bold}Summary:${C.reset} processed=${report.outcomes.length} releases=${report.releases.length}${mergeMeta}${pmMeta} tokens=${report.totalTokensUsed} cost=${costStr} events=${report.events.length}`
        );
        console.log(`${C.dim}CloudEvents → ${path.relative(process.cwd(), logPath)} | OTLP → .factory/traces.otlp.json${C.reset}\n`);
      }
      return report;
    };

    if (cmd === "watch") {
      const intervalSec = Math.max(1, Number(flags.interval ?? 30));
      const probeIntervalSec =
        flags["probe-interval"] !== undefined ? Math.max(0, Number(flags["probe-interval"])) : 0;
      const scoutModeOverride = parseScoutModeFlag(flags["scout-mode"], "--scout-mode");
      let lastProbeAt = 0;
      let stopping = false;
      const stopHandler = () => {
        stopping = true;
        console.log(`\n${C.yellow}Shutting down factory daemon cleanly...${C.reset}`);
      };
      process.on("SIGINT", stopHandler);
      process.on("SIGTERM", stopHandler);

      const probeMeta =
        probeIntervalSec > 0 && Object.keys(config.probes ?? {}).length > 0
          ? `, probes every ${probeIntervalSec}s`
          : "";
      const scoutOnIdle = Boolean(config.scout?.on_idle);
      const effectiveScoutMode = scoutModeOverride ?? config.scout?.mode ?? "propose";
      const scoutMeta =
        scoutOnIdle && config.scout
          ? `, scout-on-idle (${effectiveScoutMode}${scoutModeOverride ? " via CLI" : ""})`
          : "";
      console.log(
        `\n${C.bold}Watching Factory:${C.reset} ${C.cyan}${config.name}${C.reset} ${C.dim}(poll every ${intervalSec}s${probeMeta}${scoutMeta}, Ctrl+C to stop)${C.reset}`
      );
      if (activeOverrides.length > 0 || issueIds) {
        const parts = [...activeOverrides, ...(issueIds ? [`issue=${issueIds.join(",")}`] : [])];
        console.log(`${C.dim}CLI overrides: ${parts.join(", ")}${C.reset}`);
      }
      while (!stopping) {
        if (
          probeIntervalSec > 0 &&
          Object.keys(config.probes ?? {}).length > 0 &&
          Date.now() - lastProbeAt >= probeIntervalSec * 1000
        ) {
          lastProbeAt = Date.now();
          const probeRec = createLiveRunRecorder(baseDir, config.name, "probe", { persistLive: false });
          const probeReport = await engine.runProbes({
            baseDir,
            openIssueOnFailure: !Boolean(flags["no-open-issue"]),
            onEvent: (ev) => {
              const line = formatEventLine(ev);
              if (line) console.log(line);
            },
          });
          if (!probeReport.healthy || probeReport.openedIssueIds.length > 0) {
            await probeRec.finalize(probeReport.events);
          }
        }

        const rep = await runCycle();
        if (rep.haltedReason) {
          console.log(
            `\n${C.red}⛔ Watch auto-paused:${C.reset} ${rep.haltedReason}\n${C.dim}Inspect \`ffimpl status\` or resolve the failure before restarting \`ffimpl watch\`.${C.reset}\n`
          );
          break;
        }
        if (rep.outcomes.length === 0 && rep.merges.length === 0) {
          if (scoutOnIdle && config.scout) {
            const sourceContents = await readScoutSources(baseDir, config.scout.sources ?? []);
            const scoutRec = createLiveRunRecorder(baseDir, config.name, "scout", { persistLive: false });
            const scoutRep = await engine.runScout({
              baseDir,
              mode: scoutModeOverride,
              sourceContents,
              stateStore,
              onEvent: (ev) => {
                const line = formatEventLine(ev);
                if (line) console.log(line);
              },
            });
            if (!scoutRep.skipped && scoutRep.createdIssues.length > 0) {
              await scoutRec.finalize(scoutRep.events);
            }
          }
          console.log(`${C.dim}[${new Date().toLocaleTimeString()}] Idle — no claimable issues${C.reset}`);
        }
        if (stopping) break;
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
      }
      return;
    }

    console.log(`\n${C.bold}Running Factory:${C.reset} ${C.cyan}${config.name}${C.reset}`);
    if (activeOverrides.length > 0 || issueIds) {
      const parts = [...activeOverrides, ...(issueIds ? [`issue=${issueIds.join(",")}`] : [])];
      console.log(`${C.dim}CLI overrides: ${parts.join(", ")}${C.reset}`);
    }
    await runCycle();
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run \`ffimpl --help\` for usage.`);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error(`\n${C.red}Error:${C.reset} ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
