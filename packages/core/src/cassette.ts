import {
  BacklogPlugin,
  GateInput,
  GatePlugin,
  GateResult,
  Issue,
  IssueStatus,
  PluginContext,
  PluginRegistry,
  ProbePlugin,
  ReleaseArtifact,
  RepoPlugin,
  TargetPlugin,
  TwinPlugin,
  WorkerInput,
  WorkerPlugin,
  WorkerResult,
  WorkspaceHandle,
} from "./plugins.js";
import type { BacklogConfig, TargetConfig } from "./schema.js";
import { redactSecrets } from "./security.js";

export interface CassetteWorkerEntry {
  kind: "worker";
  recordedAt: string;
  workerId: string;
  plugin: string;
  issueId: string;
  attempt: number;
  model?: string;
  readOnly?: boolean;
  result: WorkerResult;
}

export interface CassetteGateEntry {
  kind: "gate";
  recordedAt: string;
  gateId: string;
  plugin: string;
  issueId: string;
  attempt: number;
  result: GateResult;
}

export type CassetteEntry = CassetteWorkerEntry | CassetteGateEntry;

export interface FactoryCassette {
  version: 1;
  id: string;
  factoryName: string;
  recordedAt: string;
  issues: Issue[];
  entries: CassetteEntry[];
}

export interface CassetteReplayStats {
  workerHits: number;
  gateHits: number;
  gateLiveReEvaluations: number;
  misses: number;
}

function redactWorkerResult(res: WorkerResult): WorkerResult {
  return {
    ...res,
    summary: redactSecrets(res.summary),
    ...(res.rawOutput ? { rawOutput: redactSecrets(res.rawOutput) } : {}),
    ...(res.reviewNotes ? { reviewNotes: redactSecrets(res.reviewNotes) } : {}),
  };
}

function redactGateResult(res: GateResult): GateResult {
  return {
    ...res,
    reason: redactSecrets(res.reason),
    ...(res.details ? { details: redactSecrets(res.details) } : {}),
  };
}

/**
 * Records worker results, gate verdicts, and input issues during a live factory run
 * into a portable, secret-redacted `FactoryCassette` JSON document.
 */
export class CassetteRecorder {
  private readonly id: string;
  private readonly factoryName: string;
  private readonly recordedAt: string;
  private readonly issuesById = new Map<string, Issue>();
  private readonly entries: CassetteEntry[] = [];

  constructor(factoryName: string, id?: string) {
    this.factoryName = factoryName;
    this.recordedAt = new Date().toISOString();
    this.id = id ?? `cassette-${this.recordedAt.replace(/[:.]/g, "-")}`;
  }

  recordIssue(issue: Issue): void {
    if (!this.issuesById.has(issue.id)) {
      this.issuesById.set(issue.id, structuredClone(issue));
    }
  }

  recordWorker(input: WorkerInput, plugin: string, result: WorkerResult): void {
    this.recordIssue(input.issue);
    this.entries.push({
      kind: "worker",
      recordedAt: new Date().toISOString(),
      workerId: input.workerId,
      plugin,
      issueId: input.issue.id,
      attempt: input.attempt,
      model: result.model ?? input.config.model,
      readOnly: input.readOnly,
      result: redactWorkerResult(structuredClone(result)),
    });
  }

  recordGate(input: GateInput, plugin: string, result: GateResult): void {
    this.recordIssue(input.issue);
    this.entries.push({
      kind: "gate",
      recordedAt: new Date().toISOString(),
      gateId: input.gateId,
      plugin,
      issueId: input.issue.id,
      attempt: input.attempt,
      result: redactGateResult(structuredClone(result)),
    });
  }

  toJSON(): FactoryCassette {
    return {
      version: 1,
      id: this.id,
      factoryName: this.factoryName,
      recordedAt: this.recordedAt,
      issues: [...this.issuesById.values()],
      entries: [...this.entries],
    };
  }
}

/**
 * Deterministically replays recorded `FactoryCassette` worker & gate entries offline
 * with zero model API calls. Supports `reEvaluateGates: true` to test updated policy,
 * shell, holdout, or judge gates against historical worker outputs at $0 LLM cost.
 */
export class CassettePlayer {
  private readonly consumedWorkerIdx = new Set<number>();
  private readonly consumedGateIdx = new Set<number>();
  public readonly stats: CassetteReplayStats = {
    workerHits: 0,
    gateHits: 0,
    gateLiveReEvaluations: 0,
    misses: 0,
  };

  constructor(public readonly cassette: FactoryCassette) {}

  findWorkerResult(input: WorkerInput): WorkerResult | null {
    // 1. Exact match on (workerId, issueId, attempt)
    for (let i = 0; i < this.cassette.entries.length; i += 1) {
      if (this.consumedWorkerIdx.has(i)) continue;
      const e = this.cassette.entries[i];
      if (
        e.kind === "worker" &&
        e.workerId === input.workerId &&
        e.issueId === input.issue.id &&
        e.attempt === input.attempt
      ) {
        this.consumedWorkerIdx.add(i);
        this.stats.workerHits += 1;
        return structuredClone(e.result);
      }
    }
    // 2. Fallback match on (workerId, issueId) in recorded order
    for (let i = 0; i < this.cassette.entries.length; i += 1) {
      if (this.consumedWorkerIdx.has(i)) continue;
      const e = this.cassette.entries[i];
      if (e.kind === "worker" && e.workerId === input.workerId && e.issueId === input.issue.id) {
        this.consumedWorkerIdx.add(i);
        this.stats.workerHits += 1;
        return structuredClone(e.result);
      }
    }
    this.stats.misses += 1;
    return null;
  }

  findGateResult(input: GateInput): GateResult | null {
    for (let i = 0; i < this.cassette.entries.length; i += 1) {
      if (this.consumedGateIdx.has(i)) continue;
      const e = this.cassette.entries[i];
      if (
        e.kind === "gate" &&
        e.gateId === input.gateId &&
        e.issueId === input.issue.id &&
        e.attempt === input.attempt
      ) {
        this.consumedGateIdx.add(i);
        this.stats.gateHits += 1;
        return structuredClone(e.result);
      }
    }
    for (let i = 0; i < this.cassette.entries.length; i += 1) {
      if (this.consumedGateIdx.has(i)) continue;
      const e = this.cassette.entries[i];
      if (e.kind === "gate" && e.gateId === input.gateId && e.issueId === input.issue.id) {
        this.consumedGateIdx.add(i);
        this.stats.gateHits += 1;
        return structuredClone(e.result);
      }
    }
    this.stats.misses += 1;
    return null;
  }
}

export function parseCassetteJson(raw: string): FactoryCassette {
  const parsed = JSON.parse(raw) as Partial<FactoryCassette>;
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error("Invalid cassette JSON: expected `{ version: 1, factoryName, issues, entries }`.");
  }
  return {
    version: 1,
    id: typeof parsed.id === "string" ? parsed.id : "cassette",
    factoryName: typeof parsed.factoryName === "string" ? parsed.factoryName : "unknown",
    recordedAt: typeof parsed.recordedAt === "string" ? parsed.recordedAt : new Date().toISOString(),
    issues: Array.isArray(parsed.issues) ? (parsed.issues as Issue[]) : [],
    entries: parsed.entries as CassetteEntry[],
  };
}

class OfflineCassetteBacklog implements BacklogPlugin {
  readonly name: string;
  private readonly issues: Issue[];

  constructor(name: string, recordedIssues: Issue[]) {
    this.name = name;
    this.issues = recordedIssues.map((i) => ({
      ...structuredClone(i),
      status: "todo" as IssueStatus,
    }));
  }

  async list(_config: BacklogConfig, _ctx: PluginContext): Promise<Issue[]> {
    return this.issues.map((i) => structuredClone(i));
  }

  async updateStatus(
    _config: BacklogConfig,
    _ctx: PluginContext,
    issueId: string,
    status: IssueStatus
  ): Promise<Issue> {
    const found = this.issues.find((i) => i.id === issueId);
    if (found) {
      found.status = status;
      return structuredClone(found);
    }
    return { id: issueId, title: issueId, description: "", status };
  }

  async create(
    _config: BacklogConfig,
    _ctx: PluginContext,
    input: Omit<Issue, "id" | "status"> & { id?: string; status?: IssueStatus }
  ): Promise<Issue> {
    const created: Issue = {
      ...input,
      id: input.id ?? `REPLAY-${this.issues.length + 1}`,
      status: input.status ?? "todo",
    };
    this.issues.push(created);
    return structuredClone(created);
  }
}

class OfflineCassetteTarget implements TargetPlugin {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  async deploy(
    config: TargetConfig,
    _ctx: PluginContext,
    issue: Issue,
    workspace: WorkspaceHandle,
    commitSha?: string
  ): Promise<ReleaseArtifact> {
    return {
      releaseId: `replay-${issue.id}`,
      issueId: issue.id,
      branch: workspace.branch,
      commitSha: commitSha ?? "replay",
      environment: config.environment ?? "replay",
      location: `replay://${issue.id}`,
      deployedAt: new Date().toISOString(),
      summary: `[cassette replay] Simulated delivery for ${issue.id}`,
    };
  }
}

export interface CassetteRegistryOptions {
  mode: "record" | "replay";
  recorder?: CassetteRecorder;
  player?: CassettePlayer;
  /** When true in replay mode, re-run real gates live against replayed worker outputs instead of returning recorded verdicts. */
  reEvaluateGates?: boolean;
  /** When true in replay mode (default), replace backlog & target plugins with offline in-memory adapters so replay never mutates external trackers or repos. */
  offlineBacklogAndTarget?: boolean;
}

class CassettePluginRegistry extends PluginRegistry {
  private readonly offlineBacklogs = new Map<string, OfflineCassetteBacklog>();

  constructor(
    private readonly inner: PluginRegistry,
    private readonly opts: CassetteRegistryOptions
  ) {
    super();
  }

  override getBacklog(name: string): BacklogPlugin {
    if (this.opts.mode === "replay" && this.opts.offlineBacklogAndTarget !== false && this.opts.player) {
      let cached = this.offlineBacklogs.get(name);
      if (!cached) {
        cached = new OfflineCassetteBacklog(name, this.opts.player.cassette.issues);
        this.offlineBacklogs.set(name, cached);
      }
      return cached;
    }
    const base = this.inner.getBacklog(name);
    if (this.opts.mode === "record" && this.opts.recorder) {
      const recorder = this.opts.recorder;
      return {
        name: base.name,
        async list(cfg, ctx) {
          const items = await base.list(cfg, ctx);
          for (const item of items) recorder.recordIssue(item);
          return items;
        },
        updateStatus: (cfg, ctx, id, status, note) => base.updateStatus(cfg, ctx, id, status, note),
        create: (cfg, ctx, input) => base.create(cfg, ctx, input),
      };
    }
    return base;
  }

  override getRepo(name: string): RepoPlugin {
    const base = this.inner.getRepo(name);
    if (this.opts.mode === "replay" && this.opts.offlineBacklogAndTarget !== false) {
      return {
        name: base.name,
        readContext: (cfg, ctx) => base.readContext(cfg, ctx),
        createWorkspace: (cfg, sb, ctx, issue) => base.createWorkspace(cfg, sb, ctx, issue),
        applyChanges: (cfg, ctx, ws, changes) => base.applyChanges(cfg, ctx, ws, changes),
        inspectWorkspaceChanges: base.inspectWorkspaceChanges
          ? (cfg, ctx, ws) => base.inspectWorkspaceChanges!(cfg, ctx, ws)
          : undefined,
        mergeWorkspace: async () => ({ commitSha: "replay-dryrun" }),
        cleanupWorkspace: (cfg, sb, ctx, ws) => base.cleanupWorkspace(cfg, sb, ctx, ws),
        readSkill: base.readSkill ? (ctx, p) => base.readSkill!(ctx, p) : undefined,
      };
    }
    return base;
  }

  override getWorker(name: string): WorkerPlugin {
    const base = this.inner.getWorker(name);
    if (this.opts.mode === "record" && this.opts.recorder) {
      const recorder = this.opts.recorder;
      return {
        name: base.name,
        async execute(input, ctx) {
          const res = await base.execute(input, ctx);
          recorder.recordWorker(input, base.name, res);
          return res;
        },
      };
    }
    if (this.opts.mode === "replay" && this.opts.player) {
      const player = this.opts.player;
      return {
        name: base.name,
        async execute(input) {
          const hit = player.findWorkerResult(input);
          if (!hit) {
            throw new Error(
              `Cassette replay miss: no recorded worker entry for worker="${input.workerId}" issue="${input.issue.id}" attempt=${input.attempt}`
            );
          }
          return hit;
        },
      };
    }
    return base;
  }

  override getGate(name: string): GatePlugin {
    const base = this.inner.getGate(name);
    if (this.opts.mode === "record" && this.opts.recorder) {
      const recorder = this.opts.recorder;
      return {
        name: base.name,
        async evaluate(input, ctx) {
          const res = await base.evaluate(input, ctx);
          recorder.recordGate(input, base.name, res);
          return res;
        },
      };
    }
    if (this.opts.mode === "replay" && this.opts.player) {
      const player = this.opts.player;
      if (this.opts.reEvaluateGates) {
        return {
          name: base.name,
          async evaluate(input, ctx) {
            player.stats.gateLiveReEvaluations += 1;
            return base.evaluate(input, ctx);
          },
        };
      }
      return {
        name: base.name,
        async evaluate(input, ctx) {
          const hit = player.findGateResult(input);
          if (hit) return hit;
          player.stats.gateLiveReEvaluations += 1;
          return base.evaluate(input, ctx);
        },
      };
    }
    return base;
  }

  override getTarget(name: string): TargetPlugin {
    if (this.opts.mode === "replay" && this.opts.offlineBacklogAndTarget !== false) {
      return new OfflineCassetteTarget(name);
    }
    return this.inner.getTarget(name);
  }

  override getProbe(name: string): ProbePlugin {
    return this.inner.getProbe(name);
  }

  override getTwin(name: string): TwinPlugin {
    return this.inner.getTwin(name);
  }

  override listPlugins() {
    return this.inner.listPlugins();
  }
}

export function createCassettePluginRegistry(
  inner: PluginRegistry,
  options: CassetteRegistryOptions
): PluginRegistry {
  return new CassettePluginRegistry(inner, options);
}
