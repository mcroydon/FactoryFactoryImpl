import {
  BacklogConfig,
  GateConfig,
  McpServerConfig,
  ProbeConfig,
  RepoConfig,
  SandboxConfig,
  TargetConfig,
  TrustConfig,
  TwinConfig,
  WorkerConfig,
} from "./schema.js";
import { StateStore } from "./state.js";

/**
 * Narrow, Tool-Agnostic Provider Interfaces
 *
 * Inspired by Terraform's provider model: Core knows NOTHING about GitHub,
 * Linear, Anthropic, Docker, or the local filesystem. It speaks solely through
 * these six provider contracts.
 */

export type IssueStatus = "todo" | "in_progress" | "in_review" | "done" | "blocked";

export interface Issue {
  id: string;
  title: string;
  description: string;
  status: IssueStatus;
  labels?: string[];
  priority?: "low" | "medium" | "high" | "critical";
  parentId?: string;
  /** Issue IDs that must be closed/done before this issue can be claimed (e.g. ["ISS-1"], ["ENG-42"], ["GH-1"]). */
  dependsOn?: string[];
  /** Optional pre-resolved open/unmet dependencies populated by remote backlog adapters (e.g. GitHub, Linear). */
  unmetDependencies?: string[];
  spec?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/**
 * Derives the tracker prefix from an issue ID so bare `#N` references resolve generically
 * without hardcoding any single tracker (e.g. "ENG-42" -> "ENG-", "GH-5" -> "GH-", "ISS-1" -> "ISS-", "42" -> "").
 */
export function extractIssueIdPrefix(issueId: string): string {
  const match = /^([A-Za-z][A-Za-z0-9]*-)/.exec(issueId.trim());
  return match ? match[1].toUpperCase() : "";
}

/**
 * Parses issue dependency declarations from freeform Markdown descriptions:
 *   - "Depends on #1", "Depends on #1, #2" (expanded with `hashPrefix` when provided)
 *   - "Blocked by ENG-3", "Requires GH-4", "After ISS-2"
 */
export function parseIssueDependencies(text: string | undefined, hashPrefix = ""): string[] {
  if (!text) return [];
  const deps = new Set<string>();
  const lineRe = /\b(?:depends\s+on|blocked\s+by|requires|after)\s*:?\s*([^\n]+)/gi;
  let lineMatch: RegExpExecArray | null;
  while ((lineMatch = lineRe.exec(text)) !== null) {
    const segment = lineMatch[1];
    const tokenRe = /#(\d+)\b|\b([A-Z]{2,10}-\d+)\b/g;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRe.exec(segment)) !== null) {
      if (tok[1]) {
        deps.add(`${hashPrefix}${tok[1]}`);
      } else if (tok[2]) {
        deps.add(tok[2].toUpperCase());
      }
    }
  }
  return [...deps];
}

export interface FileChange {
  path: string;
  content: string;
  previousContent?: string;
  linesAdded: number;
  linesRemoved: number;
  /** True when the file was deleted in the workspace (used by authoritative git diff inspection). */
  deleted?: boolean;
}

export interface WorkspaceHandle {
  id: string;
  branch: string;
  /** Absolute directory on disk (local plugins) or virtual root (browser/in-memory plugins) */
  path: string;
  isolated: boolean;
  /** Optional snapshot of modified files in this sandbox */
  changes: FileChange[];
  /** Repo context loaded from AGENTS.md / catalog-info.yaml */
  agentsMd?: string;
  catalogInfo?: string;
  /** Active sandbox configuration (e.g. docker/podman/apple-container image/network) passed to workers & gates */
  sandbox?: SandboxConfig;
  /** Workspace creation strategy used for this handle ("worktree" or container-native "clone") */
  workspaceMode?: "worktree" | "clone";
  /** Optional host-side separate git metadata directory (outside the container workspace mount). */
  gitDir?: string;
  /** Immutable base commit SHA captured when the workspace was created (for authoritative git diff checks). */
  baseCommitSha?: string;
  /** Visual verification screenshots/reports captured during gate evaluation (surfaced in PRs & Control Plane UI). */
  visualArtifacts?: GateArtifact[];
}

export interface SkillDocument {
  path: string;
  name: string;
  description?: string;
  body: string;
}

export interface FeedbackItem {
  gateId: string;
  reason: string;
  details: string;
}

export interface WorkerInput {
  issue: Issue;
  workspace: WorkspaceHandle;
  attempt: number;
  feedback: FeedbackItem[];
  skills: SkillDocument[];
  priorNotes?: string[];
  workerId: string;
  config: WorkerConfig;
  /** When true (e.g. `ffimpl scout`), worker must run read-only without editing files or running shell commands */
  readOnly?: boolean;
}

export interface WorkerResult {
  summary: string;
  changes: FileChange[];
  /** Optional untruncated text/JSON output returned by read-only analytical/scout workers */
  rawOutput?: string;
  /** Optional sub-issues created when a planner decomposes an epic */
  subIssues?: Array<Pick<Issue, "title" | "description" | "labels" | "priority" | "spec">>;
  /** Optional review verdict when acting as an evaluator/reviewer */
  approved?: boolean;
  reviewNotes?: string;
  tokensUsed: {
    input: number;
    output: number;
  };
  /** Exact USD cost reported directly by the worker/CLI (e.g. Claude Code total_cost_usd or Pi usage.cost.total); falls back to token estimate when omitted */
  costUsd?: number;
  model?: string;
  toolCalls?: Array<{ tool: string; summary: string }>;
}

export interface ScoutProposal {
  title: string;
  description: string;
  priority?: "low" | "medium" | "high" | "critical";
  labels?: string[];
  dependsOn?: string[];
  rationale?: string;
}

/**
 * Extracts and validates structured issue proposals from a scout worker's output
 * (supports raw JSON array, `{ proposals: [...] }`, or fenced ```json blocks).
 */
export function parseScoutProposals(text: string | undefined, maxCount = 5): ScoutProposal[] {
  if (!text || !text.trim()) return [];
  const trimmed = text.trim();

  const candidates: string[] = [];
  const fencedRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fencedRe.exec(trimmed)) !== null) {
    if (m[1]?.trim()) candidates.push(m[1].trim());
  }
  candidates.push(trimmed);

  // Also try extracting the outermost JSON object or array if there's prose around it
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr >= 0 && lastArr > firstArr) {
    candidates.push(trimmed.slice(firstArr, lastArr + 1));
  }
  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj >= 0 && lastObj > firstObj) {
    candidates.push(trimmed.slice(firstObj, lastObj + 1));
  }

  let parsedRaw: unknown;
  for (const cand of candidates) {
    try {
      parsedRaw = JSON.parse(cand);
      break;
    } catch {
      // try next candidate
    }
  }
  if (!parsedRaw) return [];

  const list = Array.isArray(parsedRaw)
    ? parsedRaw
    : typeof parsedRaw === "object" && parsedRaw !== null && Array.isArray((parsedRaw as { proposals?: unknown }).proposals)
      ? (parsedRaw as { proposals: unknown[] }).proposals
      : [];

  const validPriorities = new Set(["low", "medium", "high", "critical"]);
  const out: ScoutProposal[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const description = typeof obj.description === "string" ? obj.description.trim() : "";
    if (!title || !description) continue;
    const prio =
      typeof obj.priority === "string" && validPriorities.has(obj.priority.toLowerCase())
        ? (obj.priority.toLowerCase() as ScoutProposal["priority"])
        : "medium";
    const labels = Array.isArray(obj.labels)
      ? obj.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : undefined;
    const dependsOn = Array.isArray(obj.dependsOn)
      ? obj.dependsOn.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      : Array.isArray(obj.depends_on)
        ? obj.depends_on.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : undefined;
    const rationale = typeof obj.rationale === "string" ? obj.rationale.trim() : undefined;
    out.push({ title, description, priority: prio, labels, dependsOn, rationale });
    if (out.length >= maxCount) break;
  }
  return out;
}

export interface GateInput {
  gateId: string;
  config: GateConfig;
  issue: Issue;
  workspace: WorkspaceHandle;
  attempt: number;
  tokensSpentOnIssue: number;
  /** Optional evaluator worker callback for AI reviewer gates */
  invokeWorker?: (workerId: string) => Promise<WorkerResult>;
}

export interface GateArtifact {
  kind: "screenshot" | "report" | "diff";
  label: string;
  /** Relative artifact path under `.factory/artifacts/<issueId>/...` or filename */
  path: string;
  mimeType: string;
  route?: string;
  viewport?: string;
  consoleErrors?: number;
  httpStatus?: number;
  baselinePath?: string;
  pixelDiffRatio?: number;
  capturedAt?: string;
}

export interface GateResult {
  passed: boolean;
  reason: string;
  details?: string;
  needsHuman?: boolean;
  metrics?: Record<string, number | string | boolean>;
  artifacts?: GateArtifact[];
}

export interface ReleaseArtifact {
  releaseId: string;
  issueId: string;
  branch: string;
  commitSha?: string;
  environment: string;
  location: string;
  deployedAt: string;
  summary: string;
  /** True when deploy directly merged changes into default_branch (e.g. GitHub auto_merge && !draft) */
  merged?: boolean;
}

export interface ProbeResult {
  healthy: boolean;
  summary: string;
  details?: string;
  suggestedIssue?: {
    title: string;
    description: string;
  };
}

export interface PluginContext {
  baseDir: string;
  factoryName: string;
  /** Top-level MCP server definitions declared in factory.yml */
  mcpServers?: Record<string, McpServerConfig>;
  /** Environment variables exported by running Digital Twins */
  twinEnv?: Record<string, string>;
  /** Optional durable StateStore for leases & async approvals */
  stateStore?: StateStore;
  /** Optional trust / public-repo authorization policy declared in factory.yml */
  trust?: TrustConfig;
  /** Optional sandbox configuration (allows post-merge probes/commands to execute inside Docker) */
  sandbox?: SandboxConfig;
  /** Optional interactive human approval hook (defaults to blocking unless auto-approved) */
  humanApproval?: (gateId: string, issue: Issue, workspace: WorkspaceHandle) => Promise<boolean>;
  /** W3C Trace Context `traceparent` for cross-runner OpenTelemetry correlation */
  traceparent?: string;
  /** Optional W3C Trace Context `tracestate` */
  tracestate?: string;
  /** Optional real-time worker progress hook (wired by FactoryEngine to emit `factory.worker.progress`) */
  onProgress?: (progress: {
    kind: string;
    message: string;
    tool?: string;
    path?: string;
    metadata?: Record<string, unknown>;
  }) => void;
}

export interface TwinHandle {
  name: string;
  plugin: string;
  url?: string;
  env: Record<string, string>;
  stop: () => Promise<void>;
}

export interface TwinPlugin {
  readonly name: string;
  start(name: string, config: TwinConfig, ctx: PluginContext): Promise<TwinHandle>;
}

export interface BacklogPlugin {
  readonly name: string;
  list(config: BacklogConfig, ctx: PluginContext): Promise<Issue[]>;
  updateStatus(
    config: BacklogConfig,
    ctx: PluginContext,
    issueId: string,
    status: IssueStatus,
    note?: string
  ): Promise<Issue>;
  create(
    config: BacklogConfig,
    ctx: PluginContext,
    issue: Omit<Issue, "id" | "status"> & { id?: string; status?: IssueStatus }
  ): Promise<Issue>;
}

export interface RepoPlugin {
  readonly name: string;
  readContext(config: RepoConfig, ctx: PluginContext): Promise<{ agentsMd?: string; catalogInfo?: string }>;
  createWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    issue: Issue
  ): Promise<WorkspaceHandle>;
  applyChanges(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    changes: FileChange[]
  ): Promise<WorkspaceHandle>;
  mergeWorkspace(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    issue: Issue
  ): Promise<{ commitSha: string }>;
  cleanupWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<void>;
  /**
   * Optional authoritative workspace diff inspector (captures committed, uncommitted,
   * deleted, and renamed files against `workspace.baseCommitSha` so workers/gates cannot
   * bypass `deny_paths`, `max_files_changed`, or reviewers).
   */
  inspectWorkspaceChanges?(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<FileChange[]>;
  readSkill?(ctx: PluginContext, skillPath: string): Promise<SkillDocument | undefined>;
}

export interface WorkerPlugin {
  readonly name: string;
  execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult>;
}

export interface GatePlugin {
  readonly name: string;
  evaluate(input: GateInput, ctx: PluginContext): Promise<GateResult>;
}

export interface TargetMergeInput {
  config: TargetConfig;
  ctx: PluginContext;
  /** PR number (e.g. "9" or "#9"), issue ID (e.g. "GH-7"), or target-specific staged change ref */
  ref: string;
  mergeMethod?: "squash" | "merge" | "rebase";
  deleteBranch?: boolean;
  dryRun?: boolean;
  /** Optional head commit SHA verified during `checkMergeReady()` to prevent TOCTOU races */
  expectedHeadSha?: string;
  /** When true, require CI checks to pass on the new head SHA after an auto-rebase `/update-branch` */
  requireChecks?: boolean;
}

export interface TargetMergeResult {
  merged: boolean;
  alreadyMerged?: boolean;
  dryRun?: boolean;
  ref: string;
  prNumber?: number;
  issueId?: string;
  branch?: string;
  baseBranch?: string;
  commitSha?: string;
  url?: string;
  summary: string;
}

export interface TargetMergeReadinessInput {
  config: TargetConfig;
  ctx: PluginContext;
  issue: Issue;
  requireApproval?: boolean;
  requireChecks?: boolean;
  allowDraftWhenApproved?: boolean;
  /** True when an operator recorded an approval in local StateStore (`ffimpl approve <id>`) */
  localApproved?: boolean;
}

export interface TargetMergeReadinessResult {
  ready: boolean;
  /** Target-specific ref (e.g. PR number "9" or issue ID "GH-7") to pass to `merge()` */
  ref?: string;
  prNumber?: number;
  /** Exact head commit SHA of the PR that passed approval and check verification */
  headSha?: string;
  alreadyMerged?: boolean;
  approvedBy?: string;
  reason: string;
}

export interface TargetPlugin {
  readonly name: string;
  deploy(
    config: TargetConfig,
    ctx: PluginContext,
    issue: Issue,
    workspace: WorkspaceHandle,
    commitSha?: string
  ): Promise<ReleaseArtifact>;
  /** Optional provider-neutral hook to check whether an `in_review` staged change is ready to merge. */
  checkMergeReady?(input: TargetMergeReadinessInput): Promise<TargetMergeReadinessResult>;
  /** Optional provider-neutral hook to land/merge a staged change (e.g. a Draft PR or MR). */
  merge?(input: TargetMergeInput): Promise<TargetMergeResult>;
}

export interface ProbePlugin {
  readonly name: string;
  check(config: ProbeConfig, ctx: PluginContext, release: ReleaseArtifact): Promise<ProbeResult>;
}

const PROTECTED_SECURITY_GATES = new Set(["policy", "human", "holdout-suite"]);

export class PluginRegistry {
  private readonly backlogs = new Map<string, BacklogPlugin>();
  private readonly repos = new Map<string, RepoPlugin>();
  private readonly workers = new Map<string, WorkerPlugin>();
  private readonly gates = new Map<string, GatePlugin>();
  private readonly targets = new Map<string, TargetPlugin>();
  private readonly probes = new Map<string, ProbePlugin>();
  private readonly twins = new Map<string, TwinPlugin>();

  registerBacklog(plugin: BacklogPlugin): this {
    this.backlogs.set(plugin.name, plugin);
    return this;
  }
  registerRepo(plugin: RepoPlugin): this {
    this.repos.set(plugin.name, plugin);
    return this;
  }
  registerWorker(plugin: WorkerPlugin): this {
    this.workers.set(plugin.name, plugin);
    return this;
  }
  registerGate(plugin: GatePlugin): this {
    if (PROTECTED_SECURITY_GATES.has(plugin.name) && this.gates.has(plugin.name)) {
      throw new Error(
        `Security violation: refusing to override built-in security gate plugin "${plugin.name}".`
      );
    }
    this.gates.set(plugin.name, plugin);
    return this;
  }
  registerTarget(plugin: TargetPlugin): this {
    this.targets.set(plugin.name, plugin);
    return this;
  }
  registerProbe(plugin: ProbePlugin): this {
    this.probes.set(plugin.name, plugin);
    return this;
  }
  registerTwin(plugin: TwinPlugin): this {
    this.twins.set(plugin.name, plugin);
    return this;
  }

  getBacklog(name: string): BacklogPlugin {
    const p = this.backlogs.get(name);
    if (!p) throw new Error(`Unknown backlog plugin "${name}". Registered: ${[...this.backlogs.keys()].join(", ")}`);
    return p;
  }
  getRepo(name: string): RepoPlugin {
    const p = this.repos.get(name);
    if (!p) throw new Error(`Unknown repo plugin "${name}". Registered: ${[...this.repos.keys()].join(", ")}`);
    return p;
  }
  getWorker(name: string): WorkerPlugin {
    const p = this.workers.get(name);
    if (!p) throw new Error(`Unknown worker plugin "${name}". Registered: ${[...this.workers.keys()].join(", ")}`);
    return p;
  }
  getGate(name: string): GatePlugin {
    const p = this.gates.get(name);
    if (!p) throw new Error(`Unknown gate plugin "${name}". Registered: ${[...this.gates.keys()].join(", ")}`);
    return p;
  }
  getTarget(name: string): TargetPlugin {
    const p = this.targets.get(name);
    if (!p) throw new Error(`Unknown target plugin "${name}". Registered: ${[...this.targets.keys()].join(", ")}`);
    return p;
  }
  getProbe(name: string): ProbePlugin {
    const p = this.probes.get(name);
    if (!p) throw new Error(`Unknown probe plugin "${name}". Registered: ${[...this.probes.keys()].join(", ")}`);
    return p;
  }
  getTwin(name: string): TwinPlugin {
    const p = this.twins.get(name);
    if (!p) throw new Error(`Unknown twin plugin "${name}". Registered: ${[...this.twins.keys()].join(", ")}`);
    return p;
  }

  listPlugins(): Record<string, string[]> {
    return {
      backlog: [...this.backlogs.keys()],
      repo: [...this.repos.keys()],
      worker: [...this.workers.keys()],
      gate: [...this.gates.keys()],
      target: [...this.targets.keys()],
      probe: [...this.probes.keys()],
      twin: [...this.twins.keys()],
    };
  }
}
