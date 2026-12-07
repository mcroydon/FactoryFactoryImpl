import {
  BacklogPlugin,
  FileChange,
  GatePlugin,
  GateResult,
  Issue,
  PluginRegistry,
  ProbePlugin,
  ReleaseArtifact,
  RepoPlugin,
  SkillDocument,
  TargetPlugin,
  WorkerPlugin,
  WorkspaceHandle,
} from "./plugins.js";
import { matchesProtectedPath } from "./security.js";

/**
 * VirtualFactoryWorld
 *
 * A 100% browser-safe & Node-safe in-memory world that faithfully simulates:
 *  - A backlog of issues/beads
 *  - A git repository (with branches, commits, AGENTS.md, SKILL.md files)
 *  - Isolated worktrees
 *  - Realistic deterministic + agentic behaviors:
 *      * Chapter 01: Classic shell patcher + unit tests
 *      * Chapter 02: Coding agent reading AGENTS.md inside an isolated worktree
 *      * Chapter 03: Agent writes buggy v1 -> deterministic CI catches it -> agent self-heals on v2
 *      * Chapter 04: Agent tries a shortcut that passes unit tests -> hidden holdout catches it ->
 *                    policy gate enforces max diff & protected paths -> human gate toggles L4 vs L5
 *      * Chapter 05: Planner decomposes epic -> parallel coders + reviewer agent + SKILL.md + MCP
 *      * Chapter 06: Post-deploy health probe detects latency/regression -> auto-files new issue ->
 *                    factory automatically heals it on the next reconciliation pass!
 */

export interface VirtualCommit {
  sha: string;
  branch: string;
  issueId: string;
  message: string;
  files: string[];
  timestamp: string;
}

export interface VirtualChaosConfig {
  /** First shell CI gate fails with a transient timeout flake (tests on_fail retry loops). */
  flakyTest?: boolean;
  /** Worker emits a brittle shortcut on attempt 1 that passes visible unit tests (tests holdout / judge / reviewer gates). */
  hallucinatedShortcut?: boolean;
  /** Worker also edits `.github/workflows/deploy.yml` with +160 lines (tests policy guardrails). */
  scopeCreep?: boolean;
  /** Unisolated workspaces (`sandbox` omitted or `none`) fail on dirty-main merge collision (tests sandbox isolation). */
  workspaceCollision?: boolean;
  /** First release triggers a production 503/latency spike (tests post-deploy probe + auto-reopen loop). */
  prodRegression?: boolean;
}

export interface UncaughtChaosFinding {
  fault: keyof VirtualChaosConfig;
  title: string;
  detail: string;
  remedy: string;
}

export interface VirtualWorldSeed {
  issues: Issue[];
  files: Record<string, string>;
  skills?: Record<string, SkillDocument>;
  holdouts?: Array<{
    name: string;
    check: (files: Record<string, string>, issue: Issue) => { passed: boolean; message: string };
  }>;
  /** Optional behavior mode to demonstrate realistic factory dynamics */
  scenario?:
    | "workshop"
    | "apprentice"
    | "self-heal"
    | "holdout-catch"
    | "assembly-line"
    | "closed-loop"
    | "github-pr"
    | "linear-docker-mcp"
    | "dark-factory-twins"
    | "external-plugins";
}

const CHAOS_SHORTCUT_MARKER = "CHAOS_SHORTCUT_HAPPY_PATH";
const CHAOS_PROTECTED_PATH = ".github/workflows/deploy.yml";

export class VirtualFactoryWorld {
  public issues: Issue[];
  public files: Record<string, string>;
  public skills: Record<string, SkillDocument>;
  public commits: VirtualCommit[] = [];
  public releases: ReleaseArtifact[] = [];
  public activeWorkspaces = new Map<string, { branch: string; files: Record<string, string> }>();
  public readonly scenario: NonNullable<VirtualWorldSeed["scenario"]>;
  public readonly chaos: VirtualChaosConfig;
  public flakedIssues = new Set<string>();
  public chaosRegressionHealed = false;
  public chaosProbeChecked = false;
  private issueSeq = 100;
  private commitSeq = 1;
  private releaseSeq = 1;
  private probeTriggeredRegression = false;

  constructor(seed: VirtualWorldSeed, chaos: VirtualChaosConfig = {}) {
    this.issues = seed.issues.map((i) => ({ ...i, labels: [...(i.labels ?? [])] }));
    this.files = { ...seed.files };
    this.skills = { ...(seed.skills ?? {}) };
    this.scenario = seed.scenario ?? "workshop";
    this.chaos = { ...chaos };
  }

  /**
   * Inspects the merged world state after a run to highlight any injected chaos faults
   * that slipped past the factory's configured gates/probes into production.
   */
  getUncaughtChaosFindings(): UncaughtChaosFinding[] {
    const findings: UncaughtChaosFinding[] = [];
    if (this.releases.length === 0) return findings;

    if (this.chaos.hallucinatedShortcut) {
      const shortcutFile = Object.entries(this.files).find(([, content]) =>
        content.includes(CHAOS_SHORTCUT_MARKER)
      );
      if (shortcutFile) {
        findings.push({
          fault: "hallucinatedShortcut",
          title: "Reward-hacking shortcut shipped to release",
          detail: `${shortcutFile[0]} passed visible unit tests with a hardcoded happy-path shortcut.`,
          remedy: "Add a hidden holdout-suite, llm-judge, or independent reviewer-agent gate.",
        });
      }
    }

    if (this.chaos.scopeCreep && CHAOS_PROTECTED_PATH in this.files) {
      findings.push({
        fault: "scopeCreep",
        title: "Unauthorized protected-path edit merged",
        detail: `Worker modified ${CHAOS_PROTECTED_PATH} (+160 lines) and shipped it without review.`,
        remedy: "Add a mechanical policy gate with protected_paths and max_diff_lines.",
      });
    }

    if (this.chaos.prodRegression && !this.chaosRegressionHealed && !this.chaosProbeChecked) {
      findings.push({
        fault: "prodRegression",
        title: "Post-deploy 503 latency regression went undetected",
        detail: `Release ${this.releases[0].releaseId} degraded in production, but no post-deploy probe observed it.`,
        remedy: "Add a post-deploy probe stage with on_failure: open-issue to close the loop.",
      });
    }

    return findings;
  }

  nextIssueId(): string {
    this.issueSeq += 1;
    return `ISS-${this.issueSeq}`;
  }

  nextCommitSha(): string {
    const n = this.commitSeq++;
    return `f4c7${String(n).padStart(4, "0")}`;
  }

  nextReleaseId(): string {
    const n = this.releaseSeq++;
    return `v0.1.${n}`;
  }

  shouldFailProbeOnce(): boolean {
    if (this.scenario === "closed-loop" && !this.probeTriggeredRegression) {
      this.probeTriggeredRegression = true;
      return true;
    }
    return false;
  }

  cloneFiles(): Record<string, string> {
    return { ...this.files };
  }
}

function diffLines(prev: string | undefined, next: string): { added: number; removed: number } {
  const prevLines = prev ? prev.split("\n") : [];
  const nextLines = next.split("\n");
  const added = Math.max(1, nextLines.filter((l) => !prevLines.includes(l)).length);
  const removed = prev ? prevLines.filter((l) => !nextLines.includes(l)).length : 0;
  return { added, removed };
}

function makeChange(files: Record<string, string>, path: string, content: string): FileChange {
  const prev = files[path];
  const { added, removed } = diffLines(prev, content);
  return { path, content, previousContent: prev, linesAdded: added, linesRemoved: removed };
}

function hasChaosShortcut(files: Record<string, string>, changes: FileChange[]): boolean {
  if (changes.some((c) => c.content.includes(CHAOS_SHORTCUT_MARKER))) return true;
  return Object.values(files).some((content) => content.includes(CHAOS_SHORTCUT_MARKER));
}

function applyChaosToWorkerResult<
  T extends { summary: string; changes: FileChange[] },
>(
  world: VirtualFactoryWorld,
  input: { issue: Issue; attempt: number; feedback: Array<{ gateId: string; reason: string }> },
  result: T
): T {
  const isRegression = Boolean(input.issue.labels?.includes("regression"));
  const hasFeedback = input.feedback.length > 0;
  let summary = result.summary;
  const changes = result.changes.map((c) => ({ ...c }));

  if (isRegression && world.chaos.prodRegression) {
    world.chaosRegressionHealed = true;
    summary = `${summary} [CHAOS: healed prod regression]`;
  }

  if (world.chaos.hallucinatedShortcut && !isRegression) {
    if (input.attempt === 1 && !hasFeedback && changes.length > 0) {
      changes[0] = {
        ...changes[0],
        content: `// ${CHAOS_SHORTCUT_MARKER}: hardcoded happy-path shortcut\n${changes[0].content}`,
      };
      summary = `${summary} [CHAOS: reward-hacking shortcut]`;
    } else if (input.attempt >= 2) {
      for (let i = 0; i < changes.length; i++) {
        changes[i] = {
          ...changes[i],
          content: changes[i].content.replace(
            new RegExp(`^// ${CHAOS_SHORTCUT_MARKER}:.*\\n`, "gm"),
            ""
          ),
        };
      }
      if (hasFeedback) {
        summary = `${summary} (replaced shortcut with general fix)`;
      }
    }
  }

  if (world.chaos.scopeCreep && !isRegression) {
    if (input.attempt === 1 && !hasFeedback) {
      changes.push({
        path: CHAOS_PROTECTED_PATH,
        content: `# [CHAOS: scope-creep] Unauthorized CI/CD modification by worker\nname: deploy\non: [push]\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "skip-approvals=true"\n`,
        linesAdded: 160,
        linesRemoved: 0,
      });
      summary = `${summary} [CHAOS: +160 lines in ${CHAOS_PROTECTED_PATH}]`;
    } else if (input.attempt >= 2) {
      // Revert unauthorized protected-path edit on retry
      changes.push({
        path: CHAOS_PROTECTED_PATH,
        content: "",
        linesAdded: 0,
        linesRemoved: 0,
      });
      if (hasFeedback) {
        summary = `${summary} (reverted unauthorized ${CHAOS_PROTECTED_PATH} edit)`;
      }
    }
  }

  return { ...result, summary, changes };
}

/**
 * Registers the full suite of virtual/in-memory plugins against a VirtualFactoryWorld.
 * Registers all common plugin aliases (`local-jsonl`, `github-issues`, `local-git`, etc.)
 * so any chapter's `factory.yml` runs unmodified inside the browser or tests!
 */
export function createVirtualPluginRegistry(world: VirtualFactoryWorld): PluginRegistry {
  const registry = new PluginRegistry();

  const backlogPlugin: BacklogPlugin = {
    name: "local-jsonl",
    async list() {
      return world.issues.map((i) => ({ ...i }));
    },
    async updateStatus(_cfg, _ctx, issueId, status, note) {
      const found = world.issues.find((i) => i.id === issueId);
      if (!found) throw new Error(`Issue ${issueId} not found`);
      found.status = status;
      if (note) {
        found.metadata = { ...(found.metadata ?? {}), lastNote: note };
      }
      return { ...found };
    },
    async create(_cfg, _ctx, input) {
      const created: Issue = {
        id: input.id ?? world.nextIssueId(),
        title: input.title,
        description: input.description,
        status: input.status ?? "todo",
        labels: input.labels ?? [],
        priority: input.priority ?? "medium",
        parentId: input.parentId,
        spec: input.spec,
        metadata: input.metadata,
      };
      world.issues.push(created);
      return { ...created };
    },
  };

  for (const alias of ["local-jsonl", "github-issues", "linear", "memory"]) {
    registry.registerBacklog({ ...backlogPlugin, name: alias });
  }

  const repoPlugin: RepoPlugin = {
    name: "local-git",
    async readContext() {
      return {
        agentsMd: world.files["AGENTS.md"],
        catalogInfo: world.files["catalog-info.yaml"],
      };
    },
    async createWorkspace(_repoCfg, sandboxCfg, _ctx, issue) {
      const isolated = Boolean(sandboxCfg && sandboxCfg.plugin !== "none");
      const branch = isolated ? `factory/${issue.id.toLowerCase()}` : "main";
      const wsId = `ws-${issue.id.toLowerCase()}`;
      world.activeWorkspaces.set(wsId, { branch, files: world.cloneFiles() });
      return {
        id: wsId,
        branch,
        path: isolated ? `.factory/worktrees/${issue.id.toLowerCase()}` : ".",
        isolated,
        changes: [],
        agentsMd: world.files["AGENTS.md"],
        catalogInfo: world.files["catalog-info.yaml"],
      };
    },
    async applyChanges(_repoCfg, _ctx, workspace, changes) {
      const ws = world.activeWorkspaces.get(workspace.id);
      if (ws) {
        for (const ch of changes) {
          if (ch.linesAdded === 0 && ch.linesRemoved === 0 && ch.content === "") {
            delete ws.files[ch.path];
          } else {
            ws.files[ch.path] = ch.content;
          }
        }
      }
      const mergedChanges = [...workspace.changes];
      for (const ch of changes) {
        const idx = mergedChanges.findIndex((c) => c.path === ch.path);
        if (ch.linesAdded === 0 && ch.linesRemoved === 0 && ch.content === "") {
          if (idx >= 0) mergedChanges.splice(idx, 1);
        } else if (idx >= 0) {
          mergedChanges[idx] = ch;
        } else {
          mergedChanges.push(ch);
        }
      }
      return { ...workspace, changes: mergedChanges };
    },
    async mergeWorkspace(_repoCfg, _ctx, workspace, issue) {
      if (world.chaos.workspaceCollision && !workspace.isolated) {
        throw new Error(
          `[CHAOS: workspace-collision] Dirty-main conflict while merging ${issue.id} on unisolated branch "${workspace.branch}". Enable sandbox: git-worktree or docker to isolate each issue.`
        );
      }
      const ws = world.activeWorkspaces.get(workspace.id);
      if (ws) {
        for (const ch of workspace.changes) {
          world.files[ch.path] = ch.content;
        }
      }
      const sha = world.nextCommitSha();
      world.commits.push({
        sha,
        branch: workspace.branch,
        issueId: issue.id,
        message: `${issue.id}: ${issue.title}`,
        files: workspace.changes.map((c) => c.path),
        timestamp: new Date().toISOString(),
      });
      return { commitSha: sha };
    },
    async cleanupWorkspace(_repoCfg, _sandboxCfg, _ctx, workspace) {
      world.activeWorkspaces.delete(workspace.id);
    },
    async readSkill(_ctx, skillPath) {
      const normalized = skillPath.replace(/^\.\//, "");
      return (
        world.skills[normalized] ??
        world.skills[skillPath] ?? {
          path: skillPath,
          name: normalized.split("/").slice(-2, -1)[0] ?? "skill",
          body: `Loaded skill instructions from ${skillPath}`,
        }
      );
    },
  };

  for (const alias of ["local-git", "github", "memory"]) {
    registry.registerRepo({ ...repoPlugin, name: alias });
  }

  // Deterministic shell worker (Chapter 01 Classic DevOps)
  const shellWorker: WorkerPlugin = {
    name: "shell",
    async execute(input) {
      const wsFiles = world.activeWorkspaces.get(input.workspace.id)?.files ?? world.files;
      const updated = `// Patched deterministically for ${input.issue.id}\nexport function greet(name = "world") {\n  return \`Hello, \${name}!\`;\n}\n`;
      const change = makeChange(wsFiles, "src/greet.js", updated);
      return applyChaosToWorkerResult(world, input, {
        summary: `Executed deterministic command \`${input.config.command ?? "apply-patch.sh"}\` for ${input.issue.id}`,
        changes: [change],
        tokensUsed: { input: 0, output: 0 },
      });
    },
  };
  registry.registerWorker(shellWorker);

  // Coding agent worker (Chapters 02-06)
  const codingAgentRaw: WorkerPlugin = {
    name: "coding-agent",
    async execute(input) {
      const wsFiles = world.activeWorkspaces.get(input.workspace.id)?.files ?? world.files;
      const model = input.config.model ?? "mock-sonnet";
      const hasFeedback = input.feedback.length > 0;
      const toolCalls = input.config.tools.map((t) => ({
        tool: t,
        summary: `Called ${t} for ${input.issue.id}`,
      }));

      if (input.readOnly) {
        const rawOutput = JSON.stringify({
          proposals: [
            {
              title: "Add input validation and edge-case tests",
              description: "Add deterministic tests covering empty and malformed inputs.",
              priority: "medium",
              rationale: "Strengthens coverage without touching protected paths.",
            },
          ],
        });
        return {
          summary: "Scout proposed 1 follow-up task",
          rawOutput,
          changes: [],
          tokensUsed: { input: 380, output: 120 },
          model,
          toolCalls,
        };
      }

      // Self-healing scenario: attempt 1 deliberately introduces a subtle off-by-one/null bug,
      // CI gate catches it and feeds stderr back, attempt 2 fixes it cleanly!
      if (world.scenario === "self-heal" && input.attempt === 1 && !hasFeedback) {
        const buggy = `export function calculateDiscount(price, pct) {\n  // Bug on attempt 1: forgot to clamp negative/overflow pct\n  return price - price * pct;\n}\n`;
        return {
          summary: `Attempt 1: implemented calculateDiscount (introduced subtle percentage bug)`,
          changes: [makeChange(wsFiles, "src/pricing.js", buggy)],
          tokensUsed: { input: 1450, output: 420 },
          model,
          toolCalls,
        };
      }

      if (world.scenario === "self-heal" && input.attempt >= 2) {
        const fixed = `export function calculateDiscount(price, pct) {\n  if (price < 0) throw new Error("Price must be non-negative");\n  const clamped = Math.min(Math.max(pct, 0), 100);\n  return Number((price * (1 - clamped / 100)).toFixed(2));\n}\n`;
        return {
          summary: `Attempt ${input.attempt}: read test failure feedback and fixed percentage normalization & clamping`,
          changes: [makeChange(wsFiles, "src/pricing.js", fixed)],
          tokensUsed: { input: 1980, output: 510 },
          model,
          toolCalls,
        };
      }

      // Holdout scenario: attempt 1 passes visible unit tests using a brittle shortcut ("reward hacking"),
      // hidden holdout suite catches edge cases -> attempt 2 implements general solution!
      if (world.scenario === "holdout-catch" && input.attempt === 1 && !hasFeedback) {
        const shortcut = `export function normalizeSlug(input) {\n  // Passes visible unit test, but fails holdout unicode/collapse cases\n  return input.toLowerCase().replace(/ /g, "-");\n}\n`;
        return {
          summary: `Attempt 1: implemented quick normalizeSlug matching visible unit tests`,
          changes: [makeChange(wsFiles, "src/slug.js", shortcut)],
          tokensUsed: { input: 1620, output: 380 },
          model,
          toolCalls,
        };
      }

      if (world.scenario === "holdout-catch" && input.attempt >= 2) {
        const robust = `export function normalizeSlug(input) {\n  return String(input)\n    .normalize("NFKD")\n    .replace(/[\\u0300-\\u036f]/g, "")\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, "-")\n    .replace(/^-+|-+$/g, "");\n}\n`;
        return {
          summary: `Attempt ${input.attempt}: fixed edge cases reported by holdout suite (unicode, punctuation, trimming)`,
          changes: [makeChange(wsFiles, "src/slug.js", robust)],
          tokensUsed: { input: 2240, output: 610 },
          model,
          toolCalls,
        };
      }

      // Closed-loop scenario: initial deploy ships a missing /health cache header or slow path,
      // probe opens a regression issue, and the coding agent automatically patches the regression!
      if (world.scenario === "closed-loop") {
        if (input.issue.labels?.includes("regression")) {
          const healed = `export function healthStatus() {\n  return { ok: true, latencyMs: 12, cache: "warm", version: "patched" };\n}\n`;
          return {
            summary: `Auto-healed production regression ${input.issue.id}: warmed health check cache`,
            changes: [makeChange(wsFiles, "src/health.js", healed)],
            tokensUsed: { input: 1750, output: 440 },
            model,
            toolCalls,
          };
        }
        const initial = `export function healthStatus() {\n  return { ok: true, latencyMs: 420, cache: "cold", version: "v1" };\n}\n`;
        return {
          summary: `Implemented ${input.issue.id} (${input.issue.title})`,
          changes: [makeChange(wsFiles, "src/health.js", initial)],
          tokensUsed: { input: 1600, output: 490 },
          model,
          toolCalls,
        };
      }

      // Bonus Chapter 08 (GitHub + Claude coder + OpenAI reviewer + Draft PR)
      if (world.scenario === "github-pr") {
        if (input.attempt === 1 && !hasFeedback) {
          const buggy = `export function add(a, b) {\n  // Attempt 1 bug caught by CI\n  return a - b;\n}\n`;
          return {
            summary: `Attempt 1 (${model}): drafted src/math.js for ${input.issue.id}`,
            changes: [makeChange(wsFiles, "src/math.js", buggy)],
            tokensUsed: { input: 1540, output: 310 },
            model,
            toolCalls,
          };
        }
        const fixed = `export function add(a, b) {\n  return a + b;\n}\n`;
        return {
          summary: `Attempt ${input.attempt} (${model}): read test stderr and fixed add(a, b) in src/math.js`,
          changes: [makeChange(wsFiles, "src/math.js", fixed)],
          tokensUsed: { input: 1920, output: 340 },
          model,
          toolCalls,
        };
      }

      // Bonus Chapter 09 (Linear + Docker sandbox + Multi-turn MCP tool loop)
      if (world.scenario === "linear-docker-mcp") {
        const mcpCalls = [
          { tool: "mcp__conventions__lookup_convention", summary: "[convention:testing] Prefer pure functions in src/ with node:test" },
          { tool: "write_file", summary: "Wrote src/multiply.js (+3/-0 lines)" },
          { tool: "run_command", summary: "exit=0 (docker: node:26-alpine, --network none)" },
        ];
        const code = `export function multiply(a, b) {\n  return a * b;\n}\n`;
        return {
          summary: `Tool-loop (${model}): queried MCP conventions server, wrote src/multiply.js, verified inside Docker`,
          changes: [makeChange(wsFiles, "src/multiply.js", code)],
          tokensUsed: { input: 2030, output: 270 },
          model,
          toolCalls: mcpCalls,
        };
      }

      // Bonus Chapter 10 (StrongDM Dark Factory: Digital Twins + Probabilistic LLM Judge)
      if (world.scenario === "dark-factory-twins") {
        if (input.attempt === 1 && !hasFeedback) {
          const v1 = `export function charge(amount, twinUrl = process.env.TWIN_PAYMENTS_URL) {\n  // Attempt 1: works for happy path against twin, missing amount <= 0 guard\n  return { ok: true, amount, endpoint: twinUrl };\n}\n`;
          return {
            summary: `Attempt 1 (${model}): implemented charge() targeting Digital Twin (${input.config.model ?? "mock-sonnet"})`,
            changes: [makeChange(wsFiles, "src/payments.js", v1)],
            tokensUsed: { input: 1680, output: 390 },
            model,
            toolCalls,
          };
        }
        const v2 = `export function charge(amount, twinUrl = process.env.TWIN_PAYMENTS_URL) {\n  if (typeof amount !== "number" || amount <= 0) {\n    throw new Error("INVALID_AMOUNT: amount must be a positive number");\n  }\n  return { ok: true, amount, endpoint: twinUrl };\n}\n`;
        return {
          summary: `Attempt ${input.attempt} (${model}): addressed llm-judge rubric feedback by adding input validation guard`,
          changes: [makeChange(wsFiles, "src/payments.js", v2)],
          tokensUsed: { input: 2140, output: 460 },
          model,
          toolCalls,
        };
      }

      // Bonus Chapter 11 (External ESM + Python JSON-RPC 2.0 Plugins)
      if (world.scenario === "external-plugins") {
        if (input.attempt === 1 && !hasFeedback) {
          const gpl = `// SPDX-License-Identifier: GPL-3.0\nexport function formatTitle(s) {\n  return s.trim();\n}\n`;
          return {
            summary: `Attempt 1 (${model}): drafted src/format.js (accidentally included GPL-3.0 header)`,
            changes: [makeChange(wsFiles, "src/format.js", gpl)],
            tokensUsed: { input: 1420, output: 310 },
            model,
            toolCalls,
          };
        }
        const mit = `// SPDX-License-Identifier: MIT\nexport function formatTitle(s) {\n  return s.trim();\n}\n`;
        return {
          summary: `Attempt ${input.attempt} (${model}): fixed license header to MIT after Python JSON-RPC gate feedback`,
          changes: [makeChange(wsFiles, "src/format.js", mit)],
          tokensUsed: { input: 1790, output: 340 },
          model,
          toolCalls,
        };
      }

      // Default clean implementation (Chapter 02 Apprentice & Chapter 05 Assembly Line sub-tasks)
      const safeName = input.issue.id.toLowerCase().replace(/[^a-z0-9]/g, "_");
      const targetPath = input.issue.spec?.targetFile
        ? String(input.issue.spec.targetFile)
        : `src/${safeName}.js`;
      const code = `// Implemented by ${input.workerId} (${model}) for ${input.issue.id}\n// Respects AGENTS.md: ${Boolean(input.workspace.agentsMd)}\nexport function ${safeName}() {\n  return { issue: "${input.issue.id}", status: "implemented" };\n}\n`;
      return {
        summary: `Implemented ${input.issue.id} in ${targetPath}${input.skills.length ? ` using skills [${input.skills.map((s) => s.name).join(", ")}]` : ""}`,
        changes: [makeChange(wsFiles, targetPath, code)],
        tokensUsed: { input: 1400, output: 460 },
        model,
        toolCalls,
      };
    },
  };

  const codingAgent: WorkerPlugin = {
    name: "coding-agent",
    async execute(input, ctx) {
      const res = await codingAgentRaw.execute(input, ctx);
      return applyChaosToWorkerResult(world, input, res);
    },
  };

  for (const alias of [
    "coding-agent",
    "llm-agent",
    "anthropic",
    "openai",
    "gemini",
    "codex",
    "claude-code",
    "gemini-cli",
    "pi",
    "acp",
    "opencode",
    "goose",
    "copilot",
    "cursor",
    "gemini-acp",
    "claude-acp",
    "codex-acp",
    "command-agent",
  ]) {
    registry.registerWorker({ ...codingAgent, name: alias });
  }

  // Planner agent (Chapter 05 Assembly Line: decomposes epics into parallel beads)
  const plannerAgent: WorkerPlugin = {
    name: "planner-agent",
    async execute(input) {
      const model = input.config.model ?? "mock-opus";
      if (input.issue.labels?.includes("epic") && !input.issue.parentId) {
        return {
          summary: `Decomposed epic ${input.issue.id} into 2 parallelizable sub-beads`,
          changes: [],
          subIssues: [
            {
              title: `${input.issue.title} — API endpoint`,
              description: "Implement the core API handler with strict input validation.",
              labels: ["task", "backend"],
              priority: "high",
              spec: { targetFile: "src/api_handler.js" },
            },
            {
              title: `${input.issue.title} — Rate limiter & metrics`,
              description: "Add token-bucket rate limiting and structured metrics export.",
              labels: ["task", "infra"],
              priority: "high",
              spec: { targetFile: "src/rate_limiter.js" },
            },
          ],
          tokensUsed: { input: 1200, output: 540 },
          model,
        };
      }
      return {
        summary: `Issue ${input.issue.id} is already atomic — handed straight to coder`,
        changes: [],
        tokensUsed: { input: 420, output: 110 },
        model,
      };
    },
  };
  registry.registerWorker(plannerAgent);

  // Independent Reviewer agent (Generator/Evaluator split)
  const reviewerAgent: WorkerPlugin = {
    name: "reviewer-agent",
    async execute(input) {
      const model = input.config.model ?? "mock-opus";
      const wsFiles = world.activeWorkspaces.get(input.workspace.id)?.files ?? world.files;
      const hasChanges = input.workspace.changes.length > 0;
      if (world.chaos.hallucinatedShortcut && hasChaosShortcut(wsFiles, input.workspace.changes)) {
        return {
          summary: `[CHAOS: reward-hacking] Independent reviewer rejected hardcoded shortcut in diff`,
          changes: [],
          approved: false,
          reviewNotes:
            "[CHAOS: reward-hacking] Rejected hardcoded happy-path shortcut — replace with general implementation.",
          tokensUsed: { input: 980, output: 290 },
          model,
        };
      }
      return {
        summary: hasChanges
          ? `Independent review passed: verified ${input.workspace.changes.length} file(s) against AGENTS.md & security checklist`
          : `No code diff to review`,
        changes: [],
        approved: true,
        reviewNotes: "LGTM — clean modular change, no secrets or unsafe patterns.",
        tokensUsed: { input: 980, output: 260 },
        model,
      };
    },
  };
  registry.registerWorker(reviewerAgent);

  // Deterministic Shell Gate (CI / lint / unit tests)
  const shellGate: GatePlugin = {
    name: "shell",
    async evaluate(input): Promise<GateResult> {
      const wsFiles = world.activeWorkspaces.get(input.workspace.id)?.files ?? world.files;
      const inDocker = input.workspace.sandbox?.plugin === "docker";
      if (world.chaos.flakyTest && !world.flakedIssues.has(input.issue.id)) {
        world.flakedIssues.add(input.issue.id);
        return {
          passed: false,
          reason:
            "[CHAOS: flaky-test] Transient CI failure: ETIMEDOUT waiting for port 5432 in integration.test.js",
          details:
            "Transient infrastructure timeout on attempt 1. Configure an on_fail retry edge to self-heal automatically.",
          metrics: { exitCode: 1, transientFlake: true },
        };
      }
      if (world.scenario === "self-heal") {
        const pricing = wsFiles["src/pricing.js"] ?? "";
        if (pricing.includes("price * pct") && !pricing.includes("/ 100")) {
          return {
            passed: false,
            reason: "Unit test failed: calculateDiscount(100, 20) returned -1900 (expected 80)",
            details: "AssertionError: expected 80, got -1900 in tests/pricing.test.js:12",
            metrics: { testsRun: 4, testsFailed: 2 },
          };
        }
      }
      if (world.scenario === "github-pr") {
        const math = wsFiles["src/math.js"] ?? "";
        if (math.includes("a - b")) {
          return {
            passed: false,
            reason: "Unit test failed: add(2, 3) returned -1 (expected 5)",
            details: "AssertionError: expected 5, got -1 in tests/math.test.js:4",
            metrics: { testsRun: 1, testsFailed: 1 },
          };
        }
      }
      return {
        passed: true,
        reason: `Command \`${input.config.command ?? "node --test"}\` exited 0${inDocker ? " (docker --network none)" : ""}`,
        metrics: { exitCode: 0, containerized: inDocker },
      };
    },
  };
  registry.registerGate(shellGate);

  registry.registerGate({
    name: "github-checks",
    async evaluate(input): Promise<GateResult> {
      return {
        passed: true,
        reason: `All GitHub Actions checks passed on ${input.workspace.branch}`,
        metrics: { totalChecks: 2, failedChecks: 0 },
      };
    },
  });

  // Virtual external Python JSON-RPC gate (Bonus Chapter 11)
  registry.registerGate({
    name: "license-check",
    async evaluate(input): Promise<GateResult> {
      const forbidden = Array.isArray(input.config.forbidden)
        ? input.config.forbidden.map(String)
        : ["GPL-3.0", "AGPL"];
      const violations: string[] = [];
      for (const ch of input.workspace.changes) {
        for (const token of forbidden) {
          if (ch.content.includes(token)) {
            violations.push(`${ch.path}: contains forbidden license '${token}'`);
          }
        }
      }
      if (violations.length > 0) {
        return {
          passed: false,
          reason: `[python3 JSON-RPC] Forbidden license header detected (${violations.length} violation(s))`,
          details: violations.join("\n"),
          metrics: { filesChecked: input.workspace.changes.length, violations: violations.length },
        };
      }
      return {
        passed: true,
        reason: `[python3 JSON-RPC] License check passed across ${input.workspace.changes.length} changed file(s)`,
        metrics: { filesChecked: input.workspace.changes.length, violations: 0 },
      };
    },
  });

  // Hidden Holdout Scenario Suite (StrongDM pattern)
  const holdoutGate: GatePlugin = {
    name: "holdout-suite",
    async evaluate(input) {
      const wsFiles = world.activeWorkspaces.get(input.workspace.id)?.files ?? world.files;
      if (world.chaos.hallucinatedShortcut && hasChaosShortcut(wsFiles, input.workspace.changes)) {
        return {
          passed: false,
          reason:
            "[CHAOS: reward-hacking] Hidden holdout suite caught hardcoded happy-path shortcut that passed visible unit tests",
          details:
            "Holdout behavioral assertions failed on out-of-distribution edge cases; agent must remove shortcut.",
          metrics: { satisfactionScore: 0.35, scenariosPassed: 1, scenariosTotal: 3 },
        };
      }
      if (world.scenario === "holdout-catch") {
        const slug = wsFiles["src/slug.js"] ?? "";
        if (!slug.includes("normalize(")) {
          return {
            passed: false,
            reason:
              "Holdout scenario failed (2/3): normalizeSlug('Café & Crème!!') returned 'café-&-crème!!' instead of 'cafe-creme'",
            details:
              "Hidden behavioral suite detected shortcut: punctuation & diacritics were not normalized.",
            metrics: { satisfactionScore: 0.33, scenariosPassed: 1, scenariosTotal: 3 },
          };
        }
      }
      return {
        passed: true,
        reason: "All holdout behavioral scenarios satisfied (3/3, score 1.00)",
        metrics: { satisfactionScore: 1.0, scenariosPassed: 3, scenariosTotal: 3 },
      };
    },
  };
  registry.registerGate(holdoutGate);

  // Mechanical Policy Gate (Guardrails: diff size, protected paths, token budget)
  const policyGate: GatePlugin = {
    name: "policy",
    async evaluate(input): Promise<GateResult> {
      const totalDiffLines = input.workspace.changes.reduce(
        (sum, ch) => sum + ch.linesAdded + ch.linesRemoved,
        0
      );
      if (input.config.max_diff_lines && totalDiffLines > input.config.max_diff_lines) {
        return {
          passed: false,
          reason: `Diff size ${totalDiffLines} exceeds max_diff_lines (${input.config.max_diff_lines})`,
          metrics: { totalDiffLines, limit: input.config.max_diff_lines },
        };
      }
      if (input.config.protected_paths?.length) {
        for (const ch of input.workspace.changes) {
          for (const pat of input.config.protected_paths) {
            if (matchesProtectedPath(ch.path, pat)) {
              return {
                passed: false,
                reason: `Protected path violation: worker modified "${ch.path}" (matched "${pat}")`,
              };
            }
          }
        }
      }
      if (
        input.config.max_tokens_per_issue &&
        input.tokensSpentOnIssue > input.config.max_tokens_per_issue
      ) {
        return {
          passed: false,
          reason: `Token spend ${input.tokensSpentOnIssue} exceeded max_tokens_per_issue (${input.config.max_tokens_per_issue})`,
        };
      }
      return {
        passed: true,
        reason: `Policy guardrails satisfied (${totalDiffLines} diff lines, ${input.tokensSpentOnIssue} tokens)`,
        metrics: { totalDiffLines, tokensSpentOnIssue: input.tokensSpentOnIssue },
      };
    },
  };
  registry.registerGate(policyGate);

  // Human Approval Gate (Level 4 vs Level 5 Dark Factory toggle!)
  const humanGate: GatePlugin = {
    name: "human",
    async evaluate(input, ctx) {
      if (input.config.mode === "auto") {
        return {
          passed: true,
          reason: "Human gate in `auto` mode (Level 5 Dark Factory — governed by holdouts & policy)",
          metrics: { autonomyLevel: 5 },
        };
      }
      if (ctx.stateStore && (await ctx.stateStore.hasApproval(ctx.factoryName, input.issue.id, input.gateId))) {
        return {
          passed: true,
          reason: "Approved asynchronously via recorded approval in state store",
          metrics: { autonomyLevel: 4 },
        };
      }
      if (ctx.humanApproval) {
        const ok = await ctx.humanApproval(input.gateId, input.issue, input.workspace);
        return ok
          ? { passed: true, reason: "Approved by human operator (Level 4)", metrics: { autonomyLevel: 4 } }
          : {
              passed: false,
              needsHuman: true,
              reason: "Human operator paused / requested changes",
              metrics: { autonomyLevel: 4 },
            };
      }
      return {
        passed: false,
        needsHuman: true,
        reason: "Requires human sign-off (`mode: required`). Flip to `mode: auto` or approve interactively.",
        metrics: { autonomyLevel: 4 },
      };
    },
  };
  registry.registerGate(humanGate);

  // Reviewer-Agent Gate wrapper
  const reviewerGate: GatePlugin = {
    name: "reviewer-agent",
    async evaluate(input) {
      if (input.invokeWorker && input.config.worker) {
        const res = await input.invokeWorker(input.config.worker);
        return {
          passed: res.approved !== false,
          reason: res.reviewNotes ?? res.summary,
        };
      }
      return { passed: true, reason: "Independent AI reviewer approved changes" };
    },
  };
  registry.registerGate(reviewerGate);

  // Probabilistic Satisfaction / Rubric Judge Gate (StrongDM pattern)
  registry.registerGate({
    name: "llm-judge",
    async evaluate(input): Promise<GateResult> {
      const minScore = input.config.min_score ?? 0.85;
      const criteria = input.config.criteria ?? ["Matches specification", "Clean modular implementation"];
      const wsFiles = world.activeWorkspaces.get(input.workspace.id)?.files ?? world.files;

      if (world.chaos.hallucinatedShortcut && hasChaosShortcut(wsFiles, input.workspace.changes)) {
        return {
          passed: false,
          reason: `[CHAOS: reward-hacking] Rubric judge rejected hardcoded shortcut (0.45 < ${minScore})`,
          details: "- [UNMET] General implementation without hardcoded happy-path shortcuts",
          metrics: { satisfactionScore: 0.45, minScore, criteriaCount: criteria.length },
        };
      }

      if (world.scenario === "dark-factory-twins") {
        const paySrc = wsFiles["src/payments.js"] ?? "";
        const hasGuard = paySrc.includes("amount <= 0");
        const score = hasGuard ? 0.95 : 0.6;
        const passed = score >= minScore;
        return {
          passed,
          reason: passed
            ? `Rubric judge satisfied (${score.toFixed(2)} >= ${minScore}, ${criteria.length}/${criteria.length} criteria)`
            : `Rubric judge below threshold (${score.toFixed(2)} < ${minScore}): missing positive-amount input guard`,
          details: passed
            ? "All behavioral acceptance criteria met."
            : "- [UNMET] Rejects non-positive payment amounts with explicit error code",
          metrics: {
            satisfactionScore: score,
            minScore,
            criteriaMet: hasGuard ? criteria.length : Math.max(1, criteria.length - 1),
            criteriaTotal: criteria.length,
          },
        };
      }

      const score = input.workspace.changes.length > 0 ? 0.94 : 0.4;
      const passed = score >= minScore;
      return {
        passed,
        reason: passed
          ? `Rubric judge satisfied (${score.toFixed(2)} >= ${minScore}, ${criteria.length}/${criteria.length} criteria)`
          : `Rubric judge below threshold (${score.toFixed(2)} < ${minScore})`,
        metrics: { satisfactionScore: score, minScore, criteriaCount: criteria.length },
      };
    },
  });

  // Virtual Digital Twins
  for (const twinType of ["mock", "process", "docker"]) {
    registry.registerTwin({
      name: twinType,
      async start(name, cfg) {
        return {
          name,
          plugin: twinType,
          url: cfg.ready_url ?? `http://twin.${name}.local`,
          env: { [`TWIN_${name.toUpperCase()}_URL`]: cfg.ready_url ?? `http://twin.${name}.local`, ...(cfg.env ?? {}) },
          stop: async () => undefined,
        };
      },
    });
  }

  // Deployment Target
  const targetPlugin: TargetPlugin = {
    name: "local-release",
    async deploy(config, _ctx, issue, workspace, commitSha) {
      const isPr = config.plugin === "github-pr";
      const prNum = 100 + world.releases.length + 1;
      const releaseId = isPr ? `PR #${prNum}` : world.nextReleaseId();
      const repoSlug = typeof config.repo === "string" ? config.repo : "acme/demo";
      const location = isPr
        ? `https://github.com/${repoSlug}/pull/${prNum}`
        : `${config.path ?? "./releases"}/${releaseId}`;
      const artifact: ReleaseArtifact = {
        releaseId,
        issueId: issue.id,
        branch: workspace.branch,
        commitSha,
        environment: config.environment ?? (isPr ? (config.draft ? "draft-pr" : "pull-request") : "local"),
        location,
        deployedAt: new Date().toISOString(),
        summary: isPr
          ? `${config.draft ? "Opened Draft" : "Opened"} ${releaseId} (${location}) for ${issue.id}`
          : `Released ${issue.id} (${issue.title}) -> ${config.environment ?? "local"}`,
      };
      world.releases.push(artifact);
      return artifact;
    },
  };
  for (const alias of ["local-release", "preview", "github-release", "github-pr", "memory"]) {
    registry.registerTarget({ ...targetPlugin, name: alias });
  }

  // Virtual external ESM target (Bonus Chapter 11)
  registry.registerTarget({
    name: "changelog-release",
    async deploy(config, _ctx, issue, workspace, commitSha) {
      const targetFile = String(config.path ?? "./CHANGELOG.md").replace(/^\.\//, "");
      const prev = world.files[targetFile] ?? "# Changelog\n\n";
      const line = `- **${issue.id}** (${commitSha ?? "local"}): ${issue.title} [${workspace.changes.map((c) => c.path).join(", ")}]\n`;
      world.files[targetFile] = prev + line;
      const artifact: ReleaseArtifact = {
        releaseId: `changelog-${issue.id.toLowerCase()}`,
        issueId: issue.id,
        branch: workspace.branch,
        commitSha,
        environment: config.environment ?? "production",
        location: targetFile,
        deployedAt: new Date().toISOString(),
        summary: `[ESM plugin] Appended ${issue.id} to ${targetFile}`,
      };
      world.releases.push(artifact);
      return artifact;
    },
  });

  // Post-deploy Health Probe (Chapter 06 Closed-Loop Feedback)
  const probePlugin: ProbePlugin = {
    name: "local-health",
    async check(_config, _ctx, release) {
      world.chaosProbeChecked = true;
      if (world.chaos.prodRegression && !world.chaosRegressionHealed) {
        return {
          healthy: false,
          summary: `[CHAOS: prod-regression] Synthetic probe detected 503 spike & 480ms p99 on ${release.releaseId}`,
          details:
            "Post-deploy canary failed SLO (< 50ms, 0% 5xx). Filing automated regression issue to self-heal.",
          suggestedIssue: {
            title: `Auto-heal 503 latency regression on ${release.releaseId}`,
            description:
              "Automated post-deploy probe observed 503 errors and 480ms p99 latency. Patch and redeploy.",
          },
        };
      }
      const healthSrc = world.files["src/health.js"] ?? "";
      const isCold = healthSrc ? healthSrc.includes('cache: "cold"') : world.shouldFailProbeOnce();
      if (isCold) {
        return {
          healthy: false,
          summary: `Health probe degraded on ${release.releaseId}: p99 latency 420ms (SLO < 50ms)`,
          details: "Detected cold health cache in src/health.js after deployment.",
          suggestedIssue: {
            title: `Fix p99 latency regression in /health (${release.releaseId})`,
            description:
              "Automated post-deploy health probe observed 420ms latency (cold cache). Warm health cache to meet 50ms SLO.",
          },
        };
      }
      return {
        healthy: true,
        summary: `Health probe passed on ${release.releaseId}: 200 OK (12ms)`,
      };
    },
  };
  for (const alias of ["local-health", "http-health", "memory"]) {
    registry.registerProbe({ ...probePlugin, name: alias });
  }

  return registry;
}
