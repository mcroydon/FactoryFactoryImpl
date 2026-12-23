import { EventBus, EventSink, FactoryCloudEvent } from "./events.js";
import { buildFactoryGraph, FactoryGraph } from "./graph.js";
import {
  extractIssueIdPrefix,
  FeedbackItem,
  Issue,
  parseIssueDependencies,
  parseScoutProposals,
  PluginContext,
  PluginRegistry,
  ReleaseArtifact,
  ScoutProposal,
  SkillDocument,
  TargetMergeResult,
  TwinHandle,
  WorkspaceHandle,
} from "./plugins.js";
import { FactoryConfig, PipelineStageConfig, TargetConfig } from "./schema.js";
import { findDeniedPathViolation, redactSecrets, sanitizeInjectedEnv } from "./security.js";
import { computeRollingSpendUsd, countRecentConsecutiveFailures, StateStore } from "./state.js";
import { createTraceContext, estimateCostUsd } from "./telemetry.js";

export interface PlannedAction {
  issueId: string;
  issueTitle: string;
  stages: string[];
  isolated: boolean;
}

export interface DeferredAction {
  issueId: string;
  issueTitle: string;
  waitingOn: string[];
}

export interface FactoryPlan {
  factoryName: string;
  graph: FactoryGraph;
  pluginsResolved: Array<{ primitive: string; id: string; plugin: string; available: boolean }>;
  pendingIssues: Issue[];
  plannedActions: PlannedAction[];
  deferredIssues: DeferredAction[];
  warnings: string[];
}

export interface PostMergeOptions {
  baseDir?: string;
  commitSha?: string;
  prNumber?: string | number;
  openIssueOnFailure?: boolean;
  onEvent?: EventSink;
  stateStore?: StateStore;
  traceparent?: string;
  tracestate?: string;
}

export interface PostMergeStageOutcome {
  stage: string;
  kind: "gate" | "probe" | "target";
  passed: boolean;
  reason: string;
  openedIssueId?: string;
}

export interface PostMergeReport {
  factoryName: string;
  healthy: boolean;
  commitSha?: string;
  prNumber?: string;
  stages: PostMergeStageOutcome[];
  openedIssueIds: string[];
  releases: ReleaseArtifact[];
  events: readonly FactoryCloudEvent[];
}

export interface MergeOptions {
  baseDir?: string;
  /** Target name from factory.yml (default "default") */
  target?: string;
  /** PR number (e.g. "9" or "#9") or issue ID (e.g. "GH-7") */
  ref: string;
  mergeMethod?: "squash" | "merge" | "rebase";
  deleteBranch?: boolean;
  dryRun?: boolean;
  /** Optional head commit SHA verified during `checkMergeReady()` to prevent TOCTOU races */
  expectedHeadSha?: string;
  /** When true, require CI checks to pass on the new head SHA after an auto-rebase `/update-branch` */
  requireChecks?: boolean;
  /** Automatically run `post_merge` stages after merging (default true when `post_merge` is configured) */
  runPostMerge?: boolean;
  /** Whether a failed post_merge stage may open a regression issue (default true) */
  openIssueOnFailure?: boolean;
  stateStore?: StateStore;
  onEvent?: EventSink;
  traceparent?: string;
  tracestate?: string;
}

export interface MergeReport {
  factoryName: string;
  ref: string;
  target: string;
  result: TargetMergeResult;
  postMerge?: PostMergeReport;
  events: readonly FactoryCloudEvent[];
}

export interface ProbeRunOptions {
  baseDir?: string;
  /** Optional subset of probe IDs from `probes:` to run (defaults to all configured probes) */
  probeIds?: string[];
  /** Whether a failing probe with `on_failure.action: open-issue` may file a deduplicated backlog ticket (default true) */
  openIssueOnFailure?: boolean;
  onEvent?: EventSink;
  traceparent?: string;
  tracestate?: string;
}

export interface ProbeCheckOutcome {
  probeId: string;
  plugin: string;
  healthy: boolean;
  summary: string;
  details?: string;
  openedIssueId?: string;
}

export interface ProbeRunReport {
  factoryName: string;
  healthy: boolean;
  checks: ProbeCheckOutcome[];
  openedIssueIds: string[];
  events: readonly FactoryCloudEvent[];
}

export interface ScoutRunOptions {
  baseDir?: string;
  /** Preview proposals without creating backlog issues or advancing cooldown */
  dryRun?: boolean;
  /** Bypass `cooldown_minutes` check (useful for manual `ffimpl scout --force`) */
  force?: boolean;
  /** Override `scout.mode` ("propose" or "auto") for this run */
  mode?: "propose" | "auto";
  /** Optional pre-read contents of `scout.sources` (injected by CLI so core stays browser-safe) */
  sourceContents?: Record<string, string>;
  stateStore?: StateStore;
  onEvent?: EventSink;
  traceparent?: string;
  tracestate?: string;
}

export interface ScoutCreatedIssue {
  id: string;
  title: string;
  priority: "low" | "medium" | "high" | "critical";
  labels: string[];
  rationale?: string;
}

export interface ScoutRunReport {
  factoryName: string;
  mode: "propose" | "auto";
  dryRun: boolean;
  skipped: boolean;
  skipReason?: string;
  proposals: ScoutProposal[];
  createdIssues: ScoutCreatedIssue[];
  tokensUsed: number;
  costUsd: number;
  events: readonly FactoryCloudEvent[];
}

/**
 * Resolves which dependencies of `issue` are still open/unmet.
 * Honors pre-resolved `issue.unmetDependencies` from remote trackers (e.g. GitHub, Linear)
 * and also checks `issue.dependsOn` + description dependency references against `allIssues`.
 */
export function resolveUnmetDependencies(
  issue: Issue,
  allIssues: Issue[],
  resolvedIds?: ReadonlySet<string>
): string[] {
  const isResolved = (id: string): boolean => Boolean(resolvedIds?.has(id.toUpperCase()));
  const unmet = new Set<string>(
    (issue.unmetDependencies ?? []).filter((dep) => !isResolved(dep))
  );
  const byId = new Map<string, Issue>();
  for (const item of allIssues) {
    byId.set(item.id.toUpperCase(), item);
  }

  const hashPrefix = extractIssueIdPrefix(issue.id);
  const declared = new Set<string>([
    ...(issue.dependsOn ?? []),
    ...parseIssueDependencies(issue.description, hashPrefix),
  ]);

  for (const dep of declared) {
    if (dep.toUpperCase() === issue.id.toUpperCase()) continue;
    if (isResolved(dep)) continue;
    const found = byId.get(dep.toUpperCase());
    if (found && found.status !== "done") {
      unmet.add(found.id);
    }
  }

  return [...unmet];
}

export interface IssueRunOutcome {
  issueId: string;
  title: string;
  finalStatus: Issue["status"];
  attempts: number;
  tokensUsed: number;
  costUsd: number;
  commitSha?: string;
  release?: ReleaseArtifact;
  openedFollowUpIssueId?: string;
  reason?: string;
}

export interface FactoryRunReport {
  factoryName: string;
  plan: FactoryPlan;
  outcomes: IssueRunOutcome[];
  releases: ReleaseArtifact[];
  merges: MergeReport[];
  postMerges: PostMergeReport[];
  haltedReason?: string;
  totalTokensUsed: number;
  totalCostUsd: number;
  costPerDoneIssueUsd: number;
  totalStageExecutions: number;
  /** W3C Trace Context `traceparent` correlating all spans emitted during this run */
  traceparent?: string;
  events: readonly FactoryCloudEvent[];
}

export interface RunOptions {
  baseDir?: string;
  maxIssues?: number;
  /** Optional allowlist of issue IDs to target (e.g. ["GH-42"] or ["42"]); ignores other backlog issues */
  issueIds?: string[];
  onEvent?: EventSink;
  stateStore?: StateStore;
  ownerId?: string;
  leaseTtlMs?: number;
  humanApproval?: PluginContext["humanApproval"];
  /** Optional operator review feedback injected into the worker prompt on re-runs (e.g. from UI Request Changes) */
  initialFeedback?: FeedbackItem[];
  /** Optional upstream W3C `traceparent` header to stitch this run into an existing distributed trace */
  traceparent?: string;
  /** Optional upstream W3C `tracestate` header */
  tracestate?: string;
}

function matchesTargetIssueIds(issueId: string, targets?: readonly string[]): boolean {
  if (!targets || targets.length === 0) return true;
  const normIssue = issueId.trim().toUpperCase();
  const issueNum = normIssue.match(/(\d+)$/)?.[1];
  for (const raw of targets) {
    const normTarget = raw.trim().replace(/^#/, "").toUpperCase();
    if (!normTarget) continue;
    if (normIssue === normTarget) return true;
    if (/^\d+$/.test(normTarget) && issueNum === normTarget) return true;
  }
  return false;
}

/**
 * First-principles Software Factory Engine
 *
 * Implements Terraform-inspired separation:
 *   1. `plan()` — pure inspection: validates config, resolves plugins, queries backlog,
 *                 builds implicit topology graph, emits no side effects.
 *   2. `run()`  — reconciliation loop: claims pending work, isolates sandboxes, executes
 *                 pipeline stages with bounded retry loops, enforces budgets/gates,
 *                 deploys artifacts, runs probes, and emits CloudEvents.
 */
export class FactoryEngine {
  constructor(
    private readonly config: FactoryConfig,
    private readonly registry: PluginRegistry
  ) {}

  async plan(options: Pick<RunOptions, "baseDir" | "issueIds"> = {}): Promise<FactoryPlan> {
    const graph = buildFactoryGraph(this.config);
    const ctx: PluginContext = {
      baseDir: options.baseDir ?? ".",
      factoryName: this.config.name,
      mcpServers: this.config.mcp_servers,
      trust: this.config.trust,
      sandbox: this.config.sandbox,
    };

    const pluginsResolved: FactoryPlan["pluginsResolved"] = [];
    const check = (primitive: string, id: string, plugin: string, getter: () => unknown) => {
      try {
        getter();
        pluginsResolved.push({ primitive, id, plugin, available: true });
      } catch {
        pluginsResolved.push({ primitive, id, plugin, available: false });
      }
    };

    check("backlog", "default", this.config.backlog.plugin, () =>
      this.registry.getBacklog(this.config.backlog.plugin)
    );
    check("repo", "default", this.config.repo.plugin, () => this.registry.getRepo(this.config.repo.plugin));
    for (const [id, w] of Object.entries(this.config.workers)) {
      check("worker", id, w.plugin, () => this.registry.getWorker(w.plugin));
    }
    for (const [id, g] of Object.entries(this.config.gates)) {
      check("gate", id, g.plugin, () => this.registry.getGate(g.plugin));
    }
    if (this.config.target) {
      check("target", "default", this.config.target.plugin, () =>
        this.registry.getTarget(this.config.target!.plugin)
      );
    }
    for (const [id, t] of Object.entries(this.config.targets)) {
      check("target", id, t.plugin, () => this.registry.getTarget(t.plugin));
    }
    for (const [id, p] of Object.entries(this.config.probes)) {
      check("probe", id, p.plugin, () => this.registry.getProbe(p.plugin));
    }

    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const allIssues = await backlogPlugin.list(this.config.backlog, ctx);
    const todoIssues = allIssues.filter(
      (i) => i.status === "todo" && matchesTargetIssueIds(i.id, options.issueIds)
    );
    const pendingIssues: Issue[] = [];
    const deferredIssues: DeferredAction[] = [];

    for (const issue of todoIssues) {
      const waitingOn = resolveUnmetDependencies(issue, allIssues);
      if (waitingOn.length > 0) {
        deferredIssues.push({
          issueId: issue.id,
          issueTitle: issue.title,
          waitingOn,
        });
      } else {
        pendingIssues.push(issue);
      }
    }

    const maxIssues = this.config.budgets?.max_issues_per_run ?? 10;

    const plannedActions: PlannedAction[] = pendingIssues.slice(0, maxIssues).map((issue) => ({
      issueId: issue.id,
      issueTitle: issue.title,
      stages: graph.stages,
      isolated: Boolean(this.config.sandbox && this.config.sandbox.plugin !== "none"),
    }));

    return {
      factoryName: this.config.name,
      graph,
      pluginsResolved,
      pendingIssues,
      plannedActions,
      deferredIssues,
      warnings: graph.warnings,
    };
  }

  async run(options: RunOptions = {}): Promise<FactoryRunReport> {
    const traceCtx = createTraceContext(options.traceparent, `${this.config.name}:run`, options.tracestate);
    const bus = new EventBus(`factory://${this.config.name}`, traceCtx);
    if (options.onEvent) {
      bus.subscribe(options.onEvent);
    }

    const plan = await this.plan({ baseDir: options.baseDir, issueIds: options.issueIds });
    bus.emit("factory.plan.created", {
      factoryName: this.config.name,
      pendingCount: plan.pendingIssues.length,
      stages: plan.graph.stages,
      warnings: plan.warnings,
    });

    const twinEnv: Record<string, string> = {};
    const runningTwins: TwinHandle[] = [];

    const ctx: PluginContext = {
      baseDir: options.baseDir ?? ".",
      factoryName: this.config.name,
      mcpServers: this.config.mcp_servers,
      twinEnv,
      stateStore: options.stateStore,
      trust: this.config.trust,
      sandbox: this.config.sandbox,
      humanApproval: options.humanApproval,
      traceparent: traceCtx.traceparent,
      tracestate: traceCtx.tracestate,
    };

    const ownerId = options.ownerId ?? `run-${Date.now().toString(36)}`;
    const leaseTtlMs = options.leaseTtlMs ?? 10 * 60 * 1000;

    const budgets = this.config.budgets ?? {
      max_tokens_per_run: 100_000,
      max_issues_per_run: 10,
      max_stage_executions: 50,
    };
    const issueLimit = Math.min(options.maxIssues ?? budgets.max_issues_per_run, budgets.max_issues_per_run);

    bus.emit("factory.run.started", {
      factoryName: this.config.name,
      concurrency: this.config.concurrency,
      issueLimit,
      ownerId,
    });

    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const outcomes: IssueRunOutcome[] = [];
    const releases: ReleaseArtifact[] = [];
    const merges: MergeReport[] = [];
    const postMerges: PostMergeReport[] = [];
    const state = {
      totalTokensUsed: 0,
      totalCostUsd: 0,
      totalStageExecutions: 0,
      startedAtMs: Date.now(),
    };

    const processedIds = new Set<string>();
    const deferredEmittedIds = new Set<string>();
    const reconciledInReviewIds = new Set<string>();
    const resolvedDependencyIds = new Set<string>();
    let mainUnhealthy = false;
    let haltedReason: string | undefined;

    const halt = (kind: string, reason: string, extra: Record<string, unknown> = {}) => {
      haltedReason = reason;
      bus.emit("factory.budget.halted", { factoryName: this.config.name, kind, reason, ...extra });
    };

    const forwardSubEvent: EventSink = (ev) => {
      bus.emit(ev.type, ev.data, ev.subject);
    };

    try {
      // Check persistent 24h spend cap and consecutive-failure circuit breaker before any work or merges
      if (options.stateStore) {
        const persisted = await options.stateStore.load(this.config.name);
        if (budgets.max_cost_usd_per_day !== undefined) {
          const dailySpent = computeRollingSpendUsd(persisted);
          if (dailySpent >= budgets.max_cost_usd_per_day) {
            halt(
              "daily_cost",
              `Rolling 24h USD budget cap reached ($${dailySpent.toFixed(4)} >= $${budgets.max_cost_usd_per_day.toFixed(2)})`,
              { dailySpentUsd: dailySpent, limitUsd: budgets.max_cost_usd_per_day }
            );
          }
        }
        if (!haltedReason && budgets.max_consecutive_failures !== undefined) {
          const streak = countRecentConsecutiveFailures(persisted);
          if (streak >= budgets.max_consecutive_failures) {
            halt(
              "consecutive_failures",
              `Circuit breaker tripped after ${streak} consecutive failed/blocked issue(s) (limit=${budgets.max_consecutive_failures})`,
              { consecutiveFailures: streak, limit: budgets.max_consecutive_failures }
            );
          }
        }
      }

      // Spin up any declared Digital Twins before processing issues
      if (!haltedReason) {
        for (const [twinName, twinCfg] of Object.entries(this.config.twins ?? {})) {
          const twinPlugin = this.registry.getTwin(twinCfg.plugin);
          const handle = await twinPlugin.start(twinName, twinCfg, ctx);
          runningTwins.push(handle);
          Object.assign(twinEnv, sanitizeInjectedEnv(handle.env));
          bus.emit("factory.twin.started", {
            twinName,
            plugin: twinCfg.plugin,
            url: handle.url,
            envKeys: Object.keys(handle.env),
          });
        }
      }

      // Level 4 reconciliation: inspect `in_review` staged PRs/MRs and merge any that are ready
      // (without re-running the coding worker), then run `post_merge` and unblock downstream work.
      const mergePolicy = this.config.merge_policy;
      if (!haltedReason && mergePolicy?.reconcile_on_run) {
        const mergeTargetName = mergePolicy.target ?? "default";
        const mergeTargetCfg = this.resolveTarget(mergeTargetName);
        const mergeTargetPlugin = this.registry.getTarget(mergeTargetCfg.plugin);
        if (mergeTargetPlugin.checkMergeReady && mergeTargetPlugin.merge) {
          const initialIssues = await backlogPlugin.list(this.config.backlog, ctx);
          const inReviewIssues = initialIssues.filter((i) => i.status === "in_review");
          for (const issue of inReviewIssues) {
            reconciledInReviewIds.add(issue.id);
            const localApproved = options.stateStore
              ? await options.stateStore.hasApproval(this.config.name, issue.id)
              : false;
            const readiness = await mergeTargetPlugin.checkMergeReady({
              config: mergeTargetCfg,
              ctx,
              issue,
              requireApproval: mergePolicy.require_approval,
              requireChecks: mergePolicy.require_checks,
              allowDraftWhenApproved: mergePolicy.allow_draft_when_approved,
              localApproved,
            });

            if (readiness.alreadyMerged) {
              resolvedDependencyIds.add(issue.id.toUpperCase());
              if (this.config.backlog.close_on_done !== false) {
                await backlogPlugin.updateStatus(this.config.backlog, ctx, issue.id, "done", readiness.reason);
              }
              continue;
            }

            if (!readiness.ready) {
              bus.emit(
                "factory.merge.skipped",
                {
                  issueId: issue.id,
                  prNumber: readiness.prNumber,
                  reason: readiness.reason,
                },
                issue.id
              );
              continue;
            }

            const mergeReport = await this.merge({
              baseDir: ctx.baseDir,
              target: mergeTargetName,
              ref: readiness.ref ?? issue.id,
              expectedHeadSha: readiness.headSha,
              requireChecks: mergePolicy.require_checks,
              mergeMethod: mergePolicy.merge_method,
              deleteBranch: mergePolicy.delete_branch,
              runPostMerge: true,
              stateStore: options.stateStore,
              onEvent: forwardSubEvent,
            });
            merges.push(mergeReport);
            if (mergeReport.postMerge) {
              postMerges.push(mergeReport.postMerge);
            }
            if (mergeReport.result.merged) {
              resolvedDependencyIds.add(issue.id.toUpperCase());
              if (this.config.backlog.close_on_done !== false) {
                await backlogPlugin.updateStatus(
                  this.config.backlog,
                  ctx,
                  issue.id,
                  "done",
                  mergeReport.result.summary
                );
              }
            }
            if (mergeReport.postMerge && !mergeReport.postMerge.healthy) {
              mainUnhealthy = true;
              halt("post_merge_failed", `Halted run because post_merge failed after merging ${mergeReport.result.ref}`);
              break;
            }
          }
        }
      }

      while (!mainUnhealthy && !haltedReason && outcomes.length < issueLimit) {
        if (
          budgets.max_wall_time_ms !== undefined &&
          Date.now() - state.startedAtMs >= budgets.max_wall_time_ms
        ) {
          halt(
            "wall_time",
            `Run wall-clock budget exceeded (${Date.now() - state.startedAtMs}ms >= ${budgets.max_wall_time_ms}ms)`
          );
          break;
        }
        if (state.totalTokensUsed >= budgets.max_tokens_per_run) {
          halt("run_tokens", `Run token budget reached (${state.totalTokensUsed} >= ${budgets.max_tokens_per_run})`);
          break;
        }
        if (
          budgets.max_cost_usd_per_run !== undefined &&
          state.totalCostUsd >= budgets.max_cost_usd_per_run
        ) {
          halt(
            "run_cost",
            `Run USD budget cap reached ($${state.totalCostUsd.toFixed(4)} >= $${budgets.max_cost_usd_per_run.toFixed(2)})`
          );
          break;
        }
        if (state.totalStageExecutions >= budgets.max_stage_executions) {
          halt(
            "stage_executions",
            `Stage execution budget reached (${state.totalStageExecutions} >= ${budgets.max_stage_executions})`
          );
          break;
        }
        if (options.stateStore && (budgets.max_cost_usd_per_day !== undefined || budgets.max_consecutive_failures !== undefined)) {
          const persisted = await options.stateStore.load(this.config.name);
          if (budgets.max_cost_usd_per_day !== undefined) {
            const dailySpent = computeRollingSpendUsd(persisted);
            if (dailySpent >= budgets.max_cost_usd_per_day) {
              halt(
                "daily_cost",
                `Rolling 24h USD budget cap reached ($${dailySpent.toFixed(4)} >= $${budgets.max_cost_usd_per_day.toFixed(2)})`,
                { dailySpentUsd: dailySpent, limitUsd: budgets.max_cost_usd_per_day }
              );
              break;
            }
          }
          if (budgets.max_consecutive_failures !== undefined) {
            const streak = countRecentConsecutiveFailures(persisted);
            if (streak >= budgets.max_consecutive_failures) {
              halt(
                "consecutive_failures",
                `Circuit breaker tripped after ${streak} consecutive failed/blocked issue(s) (limit=${budgets.max_consecutive_failures})`,
                { consecutiveFailures: streak, limit: budgets.max_consecutive_failures }
              );
              break;
            }
          }
        }

        const currentIssues = await backlogPlugin.list(this.config.backlog, ctx);
        const candidates: Issue[] = [];

        for (const issue of currentIssues) {
          if (processedIds.has(issue.id)) continue;
          if (!matchesTargetIssueIds(issue.id, options.issueIds)) continue;
          if (issue.status === "todo") {
            const waitingOn = resolveUnmetDependencies(issue, currentIssues, resolvedDependencyIds);
            if (waitingOn.length > 0) {
              if (!deferredEmittedIds.has(issue.id)) {
                deferredEmittedIds.add(issue.id);
                bus.emit(
                  "factory.issue.deferred",
                  { issueId: issue.id, title: issue.title, waitingOn },
                  issue.id
                );
              }
              continue;
            }
            candidates.push(issue);
          } else if (
            issue.status === "in_review" &&
            !reconciledInReviewIds.has(issue.id) &&
            options.stateStore &&
            (await options.stateStore.hasApproval(this.config.name, issue.id))
          ) {
            // Resume issues paused at a pre-deploy human gate after async approval
            candidates.push(issue);
          }
        }

        const claimable: Issue[] = [];
        for (const issue of candidates) {
          if (claimable.length >= Math.min(this.config.concurrency, issueLimit - outcomes.length)) {
            break;
          }
          if (options.stateStore) {
            const acquired = await options.stateStore.acquireLease(
              this.config.name,
              issue.id,
              ownerId,
              leaseTtlMs
            );
            if (!acquired) {
              processedIds.add(issue.id);
              bus.emit("factory.lease.skipped", { issueId: issue.id, reason: "Active lease held by another worker" }, issue.id);
              continue;
            }
          }
          processedIds.add(issue.id);
          claimable.push(issue);
        }

        if (claimable.length === 0) {
          break;
        }

        // Execute up to `concurrency` issues in parallel
        const batchOutcomes = await Promise.all(
          claimable.map(async (issue) => {
            try {
              const out = await this.processIssue(
                issue,
                ctx,
                bus,
                state,
                budgets,
                releases,
                options.initialFeedback
              );
              if (options.stateStore) {
                await options.stateStore.recordOutcome(this.config.name, {
                  issueId: out.issueId,
                  title: out.title,
                  finalStatus: out.finalStatus,
                  attempts: out.attempts,
                  tokensUsed: out.tokensUsed,
                  costUsd: out.costUsd,
                  releaseId: out.release?.releaseId,
                  completedAt: new Date().toISOString(),
                });
              }
              return out;
            } finally {
              if (options.stateStore) {
                await options.stateStore.releaseLease(this.config.name, issue.id, ownerId);
              }
            }
          })
        );
        outcomes.push(...batchOutcomes);

        // Level 5 auto-merge chaining: when a deploy merged directly to default_branch,
        // mark its dependency resolved for subsequent waves and run `post_merge` immediately.
        for (const out of batchOutcomes) {
          const mergedDirectly =
            out.release?.merged === true ||
            (out.release?.merged === undefined && out.release?.environment === "merged");
          if (mergedDirectly) {
            resolvedDependencyIds.add(out.issueId.toUpperCase());
            if (this.config.post_merge && this.config.post_merge.length > 0) {
              const prMatch = /#(\d+)/.exec(out.release?.releaseId ?? "");
              const pm = await this.runPostMerge({
                baseDir: ctx.baseDir,
                commitSha: out.release?.commitSha ?? out.commitSha,
                prNumber: prMatch?.[1],
                stateStore: options.stateStore,
                onEvent: forwardSubEvent,
              });
              postMerges.push(pm);
              if (!pm.healthy) {
                mainUnhealthy = true;
                halt("post_merge_failed", `Halted run because post_merge failed after landing ${out.issueId}`);
                break;
              }
            }
          } else if (out.finalStatus === "done" && this.config.backlog.close_on_done !== false) {
            resolvedDependencyIds.add(out.issueId.toUpperCase());
          }
        }
      }
    } finally {
      for (const twin of runningTwins.reverse()) {
        await twin.stop().catch(() => undefined);
        bus.emit("factory.twin.stopped", { twinName: twin.name, plugin: twin.plugin });
      }
    }

    const succeededCount = outcomes.filter((o) => o.finalStatus === "done").length;
    const totalCostUsd = Number(state.totalCostUsd.toFixed(6));
    const costPerDoneIssueUsd =
      succeededCount > 0 ? Number((totalCostUsd / succeededCount).toFixed(6)) : 0;

    bus.emit("factory.run.completed", {
      factoryName: this.config.name,
      processed: outcomes.length,
      succeeded: succeededCount,
      merged: merges.filter((m) => m.result.merged).length,
      postMergesRun: postMerges.length,
      blocked: outcomes.filter((o) => o.finalStatus === "blocked" || o.finalStatus === "in_review").length,
      haltedReason,
      totalTokensUsed: state.totalTokensUsed,
      totalCostUsd,
      costPerDoneIssueUsd,
      totalStageExecutions: state.totalStageExecutions,
    });

    return {
      factoryName: this.config.name,
      plan,
      outcomes,
      releases,
      merges,
      postMerges,
      ...(haltedReason ? { haltedReason } : {}),
      totalTokensUsed: state.totalTokensUsed,
      totalCostUsd,
      costPerDoneIssueUsd,
      totalStageExecutions: state.totalStageExecutions,
      traceparent: traceCtx.traceparent,
      events: bus.all(),
    };
  }

  private async processIssue(
    issue: Issue,
    ctx: PluginContext,
    bus: EventBus,
    state: {
      totalTokensUsed: number;
      totalCostUsd: number;
      totalStageExecutions: number;
      startedAtMs?: number;
    },
    budgets: {
      max_tokens_per_run: number;
      max_issues_per_run: number;
      max_stage_executions: number;
      max_cost_usd_per_run?: number;
      max_wall_time_ms?: number;
      max_files_changed?: number;
    },
    releases: ReleaseArtifact[],
    initialFeedback?: FeedbackItem[]
  ): Promise<IssueRunOutcome> {
    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const repoPlugin = this.registry.getRepo(this.config.repo.plugin);

    await backlogPlugin.updateStatus(this.config.backlog, ctx, issue.id, "in_progress");
    bus.emit(
      "factory.issue.claimed",
      { issueId: issue.id, title: issue.title, labels: issue.labels ?? [] },
      issue.id
    );

    const pendingReview =
      !initialFeedback?.length && ctx.stateStore?.getPendingReview
        ? await ctx.stateStore.getPendingReview(this.config.name, issue.id)
        : undefined;

    let workspace: WorkspaceHandle;
    let stageIdx = 0;

    if (pendingReview && pendingReview.stageIndex < this.config.pipeline.length) {
      // Resume directly at the paused human-approval stage on the exact preserved worktree
      // so approved issues never re-run the coding agent to generate unreviewed V2 code!
      workspace = {
        id: pendingReview.workspaceId,
        branch: pendingReview.branch,
        path: pendingReview.workspacePath,
        isolated: pendingReview.isolated,
        workspaceMode: pendingReview.workspaceMode,
        baseCommitSha: pendingReview.baseCommitSha,
        changes: [],
        sandbox: this.config.sandbox,
      };
      if (repoPlugin.inspectWorkspaceChanges) {
        workspace = {
          ...workspace,
          changes: await repoPlugin
            .inspectWorkspaceChanges(this.config.repo, ctx, workspace)
            .catch(() => []),
        };
      }
      stageIdx = pendingReview.stageIndex;
    } else {
      workspace = await repoPlugin.createWorkspace(this.config.repo, this.config.sandbox, ctx, issue);
      if (!workspace.sandbox && this.config.sandbox) {
        workspace = { ...workspace, sandbox: this.config.sandbox };
      }
      bus.emit(
        "factory.sandbox.created",
        {
          workspaceId: workspace.id,
          branch: workspace.branch,
          isolated: workspace.isolated,
          sandboxPlugin: workspace.sandbox?.plugin ?? (workspace.isolated ? "git-worktree" : "none"),
          sandboxImage: workspace.sandbox?.image,
          sandboxAgentImage: workspace.sandbox?.agent_image,
          sandboxNetwork: workspace.sandbox?.network,
          hasAgentsMd: Boolean(workspace.agentsMd),
          hasCatalogInfo: Boolean(workspace.catalogInfo),
        },
        issue.id
      );
    }

    const stageIndexByName = new Map<string, number>();
    for (let i = 0; i < this.config.pipeline.length; i++) {
      stageIndexByName.set(this.config.pipeline[i].stage, i);
    }

    const retryCounts = new Map<string, number>();
    const feedback: FeedbackItem[] = initialFeedback ? [...initialFeedback] : [];
    const priorNotes: string[] = [];

    let attempts = 1;
    let tokensSpentOnIssue = 0;
    let costSpentOnIssue = 0;
    let commitSha: string | undefined;
    let latestRelease: ReleaseArtifact | undefined;
    let openedFollowUpIssueId: string | undefined;
    let finalStatus: Issue["status"] = "done";
    let finalReason: string | undefined;
    let pausedHumanGateId: string | undefined;

    try {
      while (stageIdx < this.config.pipeline.length) {
        if (state.totalStageExecutions >= budgets.max_stage_executions) {
          finalStatus = "blocked";
          finalReason = `Run budget exceeded: max_stage_executions (${budgets.max_stage_executions})`;
          break;
        }
        if (state.totalTokensUsed >= budgets.max_tokens_per_run) {
          finalStatus = "blocked";
          finalReason = `Run budget exceeded: max_tokens_per_run (${budgets.max_tokens_per_run})`;
          break;
        }
        if (
          budgets.max_wall_time_ms !== undefined &&
          state.startedAtMs !== undefined &&
          Date.now() - state.startedAtMs >= budgets.max_wall_time_ms
        ) {
          finalStatus = "blocked";
          finalReason = `Run budget exceeded: max_wall_time_ms (${budgets.max_wall_time_ms}ms)`;
          break;
        }
        if (
          budgets.max_cost_usd_per_run !== undefined &&
          state.totalCostUsd >= budgets.max_cost_usd_per_run
        ) {
          finalStatus = "blocked";
          finalReason = `Run budget exceeded: max_cost_usd_per_run ($${budgets.max_cost_usd_per_run})`;
          break;
        }

        const stage = this.config.pipeline[stageIdx];
        state.totalStageExecutions += 1;
        bus.emit("factory.stage.started", { stage: stage.stage, attempt: attempts }, issue.id);

        // --- WORKER STAGE ---
        if (stage.worker) {
          const workerResult = await this.invokeSingleWorker(
            stage.worker,
            issue,
            workspace,
            attempts,
            feedback,
            priorNotes,
            ctx,
            bus
          );
          const tok = Math.max(0, workerResult.tokensUsed.input) + Math.max(0, workerResult.tokensUsed.output);
          const cost =
            typeof workerResult.costUsd === "number" && Number.isFinite(workerResult.costUsd) && workerResult.costUsd >= 0
              ? workerResult.costUsd
              : Math.max(
                  0,
                  estimateCostUsd(
                    workerResult.model ?? this.config.workers[stage.worker]?.model,
                    Math.max(0, workerResult.tokensUsed.input),
                    Math.max(0, workerResult.tokensUsed.output)
                  )
                );
          tokensSpentOnIssue += tok;
          costSpentOnIssue += cost;
          state.totalTokensUsed += tok;
          state.totalCostUsd += cost;

          const inspectAndValidateWorkspace = async (
            sourceLabel: string
          ): Promise<string | null> => {
            if (repoPlugin.inspectWorkspaceChanges) {
              const diskChanges = await repoPlugin.inspectWorkspaceChanges(
                this.config.repo,
                ctx,
                workspace
              );
              if (diskChanges.length > 0) {
                const byPath = new Map(workspace.changes.map((c) => [c.path, c]));
                for (const dc of diskChanges) {
                  const prev = byPath.get(dc.path);
                  byPath.set(dc.path, prev?.previousContent !== undefined && dc.previousContent === undefined ? { ...dc, previousContent: prev.previousContent } : dc);
                }
                workspace = { ...workspace, changes: [...byPath.values()] };
              }
            }
            if (workspace.changes.length > 0) {
              const denyHit = findDeniedPathViolation(workspace.changes, this.config.trust?.deny_paths);
              if (denyHit) {
                return `Trust deny_paths violation (${sourceLabel}): attempted to modify "${denyHit.path}" (matched "${denyHit.pattern}")`;
              }
              if (
                budgets.max_files_changed !== undefined &&
                workspace.changes.length > budgets.max_files_changed
              ) {
                return `Blast-radius budget exceeded (${sourceLabel}): max_files_changed (${workspace.changes.length} > ${budgets.max_files_changed})`;
              }
            }
            return null;
          };

          if (workerResult.changes.length > 0) {
            const denyHit = findDeniedPathViolation(workerResult.changes, this.config.trust?.deny_paths);
            if (denyHit) {
              const reason = `Trust deny_paths violation: worker "${stage.worker}" attempted to modify "${denyHit.path}" (matched "${denyHit.pattern}")`;
              bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason }, issue.id);
              finalStatus = "blocked";
              finalReason = reason;
              break;
            }
            workspace = await repoPlugin.applyChanges(this.config.repo, ctx, workspace, workerResult.changes);
          }

          const workerPostErr = await inspectAndValidateWorkspace(`worker "${stage.worker}"`);
          if (workerPostErr) {
            bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason: workerPostErr }, issue.id);
            finalStatus = "blocked";
            finalReason = workerPostErr;
            break;
          }
          if (workerResult.summary) {
            priorNotes.push(`[${stage.worker}] ${workerResult.summary}`);
          }

          // Planner decomposition: spawn sub-issues into backlog & complete parent epic
          if (workerResult.subIssues && workerResult.subIssues.length > 0) {
            const createdIds: string[] = [];
            for (const sub of workerResult.subIssues) {
              const created = await backlogPlugin.create(this.config.backlog, ctx, {
                ...sub,
                parentId: issue.id,
                status: "todo",
              });
              createdIds.push(created.id);
              bus.emit(
                "factory.issue.opened",
                {
                  issueId: created.id,
                  title: created.title,
                  parentId: issue.id,
                  sourceStage: stage.stage,
                },
                created.id
              );
            }
            bus.emit(
              "factory.issue.decomposed",
              { parentId: issue.id, childIds: createdIds, summary: workerResult.summary },
              issue.id
            );
            bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
            finalStatus = "done";
            finalReason = `Decomposed into ${createdIds.length} sub-issues (${createdIds.join(", ")})`;
            break;
          }

          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
          stageIdx += 1;
          continue;
        }

        // --- TEAM STAGE ---
        if (stage.team) {
          const teamCfg = this.config.teams[stage.team];
          let teamFailedReason: string | undefined;
          let teamHardBlockedReason: string | undefined;
          let decomposed = false;

          for (const memberId of teamCfg.members) {
            const res = await this.invokeSingleWorker(
              memberId,
              issue,
              workspace,
              attempts,
              feedback,
              priorNotes,
              ctx,
              bus
            );
            const tok = Math.max(0, res.tokensUsed.input) + Math.max(0, res.tokensUsed.output);
            const cost =
              typeof res.costUsd === "number" && Number.isFinite(res.costUsd) && res.costUsd >= 0
                ? res.costUsd
                : Math.max(
                    0,
                    estimateCostUsd(
                      res.model ?? this.config.workers[memberId]?.model,
                      Math.max(0, res.tokensUsed.input),
                      Math.max(0, res.tokensUsed.output)
                    )
                  );
            tokensSpentOnIssue += tok;
            costSpentOnIssue += cost;
            state.totalTokensUsed += tok;
            state.totalCostUsd += cost;

            if (res.changes.length > 0) {
              const denyHit = findDeniedPathViolation(res.changes, this.config.trust?.deny_paths);
              if (denyHit) {
                teamHardBlockedReason = `Trust deny_paths violation: worker "${memberId}" attempted to modify "${denyHit.path}" (matched "${denyHit.pattern}")`;
                break;
              }
              workspace = await repoPlugin.applyChanges(this.config.repo, ctx, workspace, res.changes);
            }
            if (repoPlugin.inspectWorkspaceChanges) {
              const diskChanges = await repoPlugin.inspectWorkspaceChanges(
                this.config.repo,
                ctx,
                workspace
              );
              if (diskChanges.length > 0) {
                const byPath = new Map(workspace.changes.map((c) => [c.path, c]));
                for (const dc of diskChanges) byPath.set(dc.path, dc);
                workspace = { ...workspace, changes: [...byPath.values()] };
              }
            }
            if (workspace.changes.length > 0) {
              const denyHit = findDeniedPathViolation(workspace.changes, this.config.trust?.deny_paths);
              if (denyHit) {
                teamHardBlockedReason = `Trust deny_paths violation: worker "${memberId}" modified "${denyHit.path}" (matched "${denyHit.pattern}")`;
                break;
              }
              if (
                budgets.max_files_changed !== undefined &&
                workspace.changes.length > budgets.max_files_changed
              ) {
                teamHardBlockedReason = `Blast-radius budget exceeded: max_files_changed (${workspace.changes.length} > ${budgets.max_files_changed})`;
                break;
              }
            }
            if (res.summary) {
              priorNotes.push(`[${memberId}] ${res.summary}`);
            }

            if (res.subIssues && res.subIssues.length > 0) {
              const createdIds: string[] = [];
              for (const sub of res.subIssues) {
                const created = await backlogPlugin.create(this.config.backlog, ctx, {
                  ...sub,
                  parentId: issue.id,
                  status: "todo",
                });
                createdIds.push(created.id);
                bus.emit(
                  "factory.issue.opened",
                  { issueId: created.id, title: created.title, parentId: issue.id, sourceStage: stage.stage },
                  created.id
                );
              }
              bus.emit(
                "factory.issue.decomposed",
                { parentId: issue.id, childIds: createdIds, summary: res.summary },
                issue.id
              );
              decomposed = true;
              finalStatus = "done";
              finalReason = `Team "${stage.team}" decomposed epic into ${createdIds.join(", ")}`;
              break;
            }

            if (res.approved === false) {
              teamFailedReason = res.reviewNotes ?? `Reviewer "${memberId}" requested changes`;
              feedback.push({
                gateId: memberId,
                reason: teamFailedReason,
                details: res.reviewNotes ?? res.summary,
              });
              break;
            }
          }

          if (decomposed) {
            bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
            break;
          }

          if (teamHardBlockedReason) {
            bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason: teamHardBlockedReason }, issue.id);
            finalStatus = "blocked";
            finalReason = teamHardBlockedReason;
            break;
          }

          if (teamFailedReason) {
            const nextIdx = this.handleStageFailure(
              stage,
              stageIndexByName,
              retryCounts,
              teamFailedReason,
              issue.id,
              bus
            );
            if (nextIdx !== null) {
              attempts += 1;
              stageIdx = nextIdx;
              continue;
            }
            finalStatus = "blocked";
            finalReason = teamFailedReason;
            break;
          }

          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
          stageIdx += 1;
          continue;
        }

        // --- GATE STAGE ---
        if (stage.gate || stage.gates) {
          const gateIds = stage.gates ?? [stage.gate!];
          let failedGate: { gateId: string; reason: string; details?: string; needsHuman?: boolean } | null = null;

          for (const gateId of gateIds) {
            const gateCfg = this.config.gates[gateId];
            const gatePlugin = this.registry.getGate(gateCfg.plugin);
            const result = await gatePlugin.evaluate(
              {
                gateId,
                config: gateCfg,
                issue,
                workspace,
                attempt: attempts,
                tokensSpentOnIssue,
                invokeWorker: gateCfg.worker
                  ? async (wid) => {
                      const wres = await this.invokeSingleWorker(
                        wid,
                        issue,
                        workspace,
                        attempts,
                        feedback,
                        priorNotes,
                        ctx,
                        bus
                      );
                      const tok = wres.tokensUsed.input + wres.tokensUsed.output;
                      const cost =
                        typeof wres.costUsd === "number" && Number.isFinite(wres.costUsd) && wres.costUsd >= 0
                          ? wres.costUsd
                          : estimateCostUsd(
                              wres.model ?? this.config.workers[wid]?.model,
                              wres.tokensUsed.input,
                              wres.tokensUsed.output
                            );
                      tokensSpentOnIssue += tok;
                      costSpentOnIssue += cost;
                      state.totalTokensUsed += tok;
                      state.totalCostUsd += cost;
                      return wres;
                    }
                  : undefined,
              },
              ctx
            );

            if (result.artifacts && result.artifacts.length > 0) {
              workspace.visualArtifacts = [
                ...(workspace.visualArtifacts ?? []),
                ...result.artifacts,
              ];
            }

            bus.emit(
              "factory.gate.evaluated",
              {
                stage: stage.stage,
                gateId,
                plugin: gateCfg.plugin,
                hiddenFromWorkers: gateCfg.hidden_from_workers,
                passed: result.passed,
                needsHuman: Boolean(result.needsHuman),
                reason: result.reason,
                details: result.details,
                metrics: result.metrics,
                ...(result.artifacts && result.artifacts.length > 0 ? { artifacts: result.artifacts } : {}),
                "gen_ai.operation.name": "evaluate",
              },
              issue.id
            );

            if (!result.passed) {
              failedGate = {
                gateId,
                reason: result.reason,
                details: result.details,
                needsHuman: result.needsHuman,
              };
              break;
            }
          }

          if (failedGate) {
            bus.emit(
              "factory.stage.completed",
              { stage: stage.stage, passed: false, reason: failedGate.reason },
              issue.id
            );

            if (failedGate.needsHuman) {
              finalStatus = "in_review";
              pausedHumanGateId = failedGate.gateId;
              finalReason = `Awaiting human approval at gate "${failedGate.gateId}": ${failedGate.reason}`;
              break;
            }

            if (stage.on_fail?.feedback !== false) {
              feedback.push({
                gateId: failedGate.gateId,
                reason: failedGate.reason,
                details: failedGate.details ?? failedGate.reason,
              });
            }

            const nextIdx = this.handleStageFailure(
              stage,
              stageIndexByName,
              retryCounts,
              failedGate.reason,
              issue.id,
              bus
            );
            if (nextIdx !== null) {
              attempts += 1;
              stageIdx = nextIdx;
              continue;
            }

            finalStatus = "blocked";
            finalReason = `Gate "${failedGate.gateId}" failed: ${failedGate.reason}`;
            break;
          }

          // Re-inspect workspace after gate stage in case a shell gate or reviewer worker modified disk
          if (repoPlugin.inspectWorkspaceChanges) {
            const diskChanges = await repoPlugin.inspectWorkspaceChanges(
              this.config.repo,
              ctx,
              workspace
            );
            if (diskChanges.length > 0) {
              const byPath = new Map(workspace.changes.map((c) => [c.path, c]));
              for (const dc of diskChanges) byPath.set(dc.path, dc);
              workspace = { ...workspace, changes: [...byPath.values()] };
              const gateDeny = findDeniedPathViolation(workspace.changes, this.config.trust?.deny_paths);
              if (gateDeny) {
                const reason = `Trust deny_paths violation after gate stage "${stage.stage}": "${gateDeny.path}" matched "${gateDeny.pattern}"`;
                bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason }, issue.id);
                finalStatus = "blocked";
                finalReason = reason;
                break;
              }
              if (
                budgets.max_files_changed !== undefined &&
                workspace.changes.length > budgets.max_files_changed
              ) {
                const reason = `Blast-radius budget exceeded after gate stage "${stage.stage}": max_files_changed (${workspace.changes.length} > ${budgets.max_files_changed})`;
                bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason }, issue.id);
                finalStatus = "blocked";
                finalReason = reason;
                break;
              }
            }
          }

          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
          stageIdx += 1;
          continue;
        }

        // --- TARGET / DEPLOY STAGE ---
        if (stage.target) {
          if (repoPlugin.inspectWorkspaceChanges) {
            const diskChanges = await repoPlugin.inspectWorkspaceChanges(
              this.config.repo,
              ctx,
              workspace
            );
            if (diskChanges.length > 0) {
              const byPath = new Map(workspace.changes.map((c) => [c.path, c]));
              for (const dc of diskChanges) byPath.set(dc.path, dc);
              workspace = { ...workspace, changes: [...byPath.values()] };
            }
          }
          const denyHit = findDeniedPathViolation(workspace.changes, this.config.trust?.deny_paths);
          if (denyHit) {
            const reason = `Trust deny_paths violation before merge: "${denyHit.path}" matched "${denyHit.pattern}"`;
            bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason }, issue.id);
            finalStatus = "blocked";
            finalReason = reason;
            break;
          }
          if (
            budgets.max_files_changed !== undefined &&
            workspace.changes.length > budgets.max_files_changed
          ) {
            const reason = `Blast-radius budget exceeded before merge: max_files_changed (${workspace.changes.length} > ${budgets.max_files_changed})`;
            bus.emit("factory.stage.completed", { stage: stage.stage, passed: false, reason }, issue.id);
            finalStatus = "blocked";
            finalReason = reason;
            break;
          }
          const targetCfg = this.resolveTarget(stage.target);
          const mergeRes = await repoPlugin.mergeWorkspace(this.config.repo, ctx, workspace, issue);
          commitSha = mergeRes.commitSha;
          bus.emit(
            "factory.sandbox.merged",
            {
              branch: workspace.branch,
              targetBranch: this.config.repo.default_branch,
              commitSha,
              filesChanged: workspace.changes.map((c) => c.path),
            },
            issue.id
          );

          const targetPlugin = this.registry.getTarget(targetCfg.plugin);
          latestRelease = await targetPlugin.deploy(targetCfg, ctx, issue, workspace, commitSha);
          releases.push(latestRelease);

          bus.emit(
            "factory.deploy.completed",
            {
              stage: stage.stage,
              target: stage.target,
              plugin: targetCfg.plugin,
              releaseId: latestRelease.releaseId,
              environment: latestRelease.environment,
              location: latestRelease.location,
              commitSha,
            },
            issue.id
          );
          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
          stageIdx += 1;
          continue;
        }

        // --- PROBE / TELEMETRY FEEDBACK STAGE ---
        if (stage.probe) {
          const probeCfg = this.config.probes[stage.probe];
          const probePlugin = this.registry.getProbe(probeCfg.plugin);
          if (!latestRelease) {
            finalStatus = "blocked";
            finalReason = `Probe "${stage.probe}" ran before any target deployment`;
            break;
          }

          const probeRes = await probePlugin.check(probeCfg, ctx, latestRelease);
          bus.emit(
            "factory.probe.evaluated",
            {
              stage: stage.stage,
              probeId: stage.probe,
              plugin: probeCfg.plugin,
              releaseId: latestRelease.releaseId,
              healthy: probeRes.healthy,
              summary: probeRes.summary,
              details: probeRes.details,
            },
            issue.id
          );

          if (!probeRes.healthy && probeCfg.on_failure.action === "open-issue") {
            const followUp = await backlogPlugin.create(this.config.backlog, ctx, {
              title:
                probeRes.suggestedIssue?.title ??
                `[Regression] Health probe "${stage.probe}" failed on ${latestRelease.releaseId}`,
              description:
                probeRes.suggestedIssue?.description ??
                `Post-deploy probe "${stage.probe}" detected an issue after shipping ${issue.id}: ${probeRes.details ?? probeRes.summary}`,
              labels: probeCfg.on_failure.labels,
              priority: probeCfg.on_failure.priority,
              parentId: issue.id,
              metadata: {
                source: "probe",
                probeId: stage.probe,
                releaseId: latestRelease.releaseId,
                causedByIssueId: issue.id,
              },
            });
            openedFollowUpIssueId = followUp.id;
            bus.emit(
              "factory.issue.opened",
              {
                issueId: followUp.id,
                title: followUp.title,
                labels: followUp.labels ?? [],
                sourceProbe: stage.probe,
                causedByIssueId: issue.id,
              },
              followUp.id
            );
          }

          bus.emit("factory.stage.completed", { stage: stage.stage, passed: probeRes.healthy }, issue.id);
          stageIdx += 1;
          continue;
        }

        stageIdx += 1;
      }
    } catch (err) {
      const stageName = this.config.pipeline[stageIdx]?.stage ?? "pipeline";
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = redactSecrets(rawMessage);
      bus.emit("factory.stage.completed", { stage: stageName, passed: false, reason: message }, issue.id);
      finalStatus = "blocked";
      finalReason = message;
    } finally {
      if (finalStatus === "in_review" && pausedHumanGateId) {
        // Preserve the reviewed worktree/branch while paused at a pre-deploy human gate
        // so post-approval runs land the exact reviewed commit rather than re-running the coder.
        if (ctx.stateStore?.savePendingReview) {
          await ctx.stateStore.savePendingReview(this.config.name, {
            issueId: issue.id,
            workspaceId: workspace.id,
            branch: workspace.branch,
            workspacePath: workspace.path,
            isolated: workspace.isolated,
            workspaceMode: workspace.workspaceMode,
            baseCommitSha: workspace.baseCommitSha,
            stageIndex: stageIdx,
            gateId: pausedHumanGateId,
            pausedAt: new Date().toISOString(),
          });
        }
      } else {
        if (ctx.stateStore?.clearPendingReview) {
          await ctx.stateStore.clearPendingReview(this.config.name, issue.id).catch(() => undefined);
        }
        if (this.config.sandbox?.cleanup !== false) {
          await repoPlugin.cleanupWorkspace(this.config.repo, this.config.sandbox, ctx, workspace);
          bus.emit("factory.sandbox.cleaned", { workspaceId: workspace.id, branch: workspace.branch }, issue.id);
        }
      }
    }

    await backlogPlugin.updateStatus(this.config.backlog, ctx, issue.id, finalStatus, finalReason);
    if (finalStatus === "done") {
      bus.emit(
        "factory.issue.completed",
        {
          issueId: issue.id,
          attempts,
          tokensUsed: tokensSpentOnIssue,
          commitSha,
          releaseId: latestRelease?.releaseId,
          reason: finalReason,
        },
        issue.id
      );
    } else {
      bus.emit(
        "factory.issue.blocked",
        {
          issueId: issue.id,
          finalStatus,
          attempts,
          tokensUsed: tokensSpentOnIssue,
          reason: finalReason ?? "Pipeline halted",
        },
        issue.id
      );
    }

    return {
      issueId: issue.id,
      title: issue.title,
      finalStatus,
      attempts,
      tokensUsed: tokensSpentOnIssue,
      costUsd: Number(costSpentOnIssue.toFixed(6)),
      commitSha,
      release: latestRelease,
      openedFollowUpIssueId,
      reason: finalReason,
    };
  }

  private async invokeSingleWorker(
    workerId: string,
    issue: Issue,
    workspace: WorkspaceHandle,
    attempt: number,
    feedback: FeedbackItem[],
    priorNotes: string[],
    ctx: PluginContext,
    bus: EventBus
  ) {
    const workerCfg = this.config.workers[workerId];
    const workerPlugin = this.registry.getWorker(workerCfg.plugin);
    const repoPlugin = this.registry.getRepo(this.config.repo.plugin);

    const skills: SkillDocument[] = [];
    if (repoPlugin.readSkill && workerCfg.skills.length > 0) {
      for (const skillPath of workerCfg.skills) {
        const doc = await repoPlugin.readSkill(ctx, skillPath);
        if (doc) skills.push(doc);
      }
    }

    bus.emit(
      "factory.worker.invoked",
      {
        workerId,
        plugin: workerCfg.plugin,
        attempt,
        skillsLoaded: skills.map((s) => s.name),
        tools: workerCfg.tools,
        feedbackCount: feedback.length,
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": workerId,
        "gen_ai.request.model": workerCfg.model,
      },
      issue.id
    );

    const workerCtx: PluginContext = {
      ...ctx,
      onProgress: (progress) => {
        bus.emit(
          "factory.worker.progress",
          {
            workerId,
            plugin: workerCfg.plugin,
            attempt,
            kind: progress.kind,
            message: progress.message,
            ...(progress.tool ? { tool: progress.tool } : {}),
            ...(progress.path ? { path: progress.path } : {}),
            ...(progress.metadata ?? {}),
          },
          issue.id
        );
      },
    };

    const res = await workerPlugin.execute(
      {
        issue,
        workspace,
        attempt,
        feedback: [...feedback],
        skills,
        priorNotes: [...priorNotes],
        workerId,
        config: workerCfg,
      },
      workerCtx
    );

    const costUsd =
      typeof res.costUsd === "number" && Number.isFinite(res.costUsd)
        ? res.costUsd
        : estimateCostUsd(
            res.model ?? workerCfg.model,
            res.tokensUsed.input,
            res.tokensUsed.output
          );

    bus.emit(
      "factory.worker.completed",
      {
        workerId,
        plugin: workerCfg.plugin,
        summary: res.summary,
        filesChanged: res.changes.map((c) => c.path),
        approved: res.approved,
        toolCalls: res.toolCalls,
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": workerId,
        "gen_ai.request.model": res.model ?? workerCfg.model,
        "gen_ai.usage.input_tokens": res.tokensUsed.input,
        "gen_ai.usage.output_tokens": res.tokensUsed.output,
        "gen_ai.usage.cost_usd": costUsd,
      },
      issue.id
    );

    return res;
  }

  private handleStageFailure(
    stage: PipelineStageConfig,
    stageIndexByName: Map<string, number>,
    retryCounts: Map<string, number>,
    reason: string,
    issueId: string,
    bus: EventBus
  ): number | null {
    if (!stage.on_fail) return null;
    const used = retryCounts.get(stage.stage) ?? 0;
    if (used >= stage.on_fail.max_retries) {
      return null;
    }
    retryCounts.set(stage.stage, used + 1);
    const targetIdx = stageIndexByName.get(stage.on_fail.goto);
    if (targetIdx === undefined) return null;

    bus.emit(
      "factory.retry.triggered",
      {
        fromStage: stage.stage,
        toStage: stage.on_fail.goto,
        retryNumber: used + 1,
        maxRetries: stage.on_fail.max_retries,
        reason,
      },
      issueId
    );
    return targetIdx;
  }

  /**
   * Executes declared `post_merge:` stages (smoke gates, hidden holdouts, live probes,
   * and optional post-merge delivery targets) against a fresh checkout of `default_branch`.
   *
   * Automatically files a deduplicated `regression` issue back into the backlog when a
   * post-merge gate or probe fails, closing the outer self-healing loop after PR merge.
   */
  async runPostMerge(options: PostMergeOptions = {}): Promise<PostMergeReport> {
    const traceCtx = createTraceContext(options.traceparent, `${this.config.name}:post-merge`, options.tracestate);
    const bus = new EventBus(`factory://${this.config.name}`, traceCtx);
    if (options.onEvent) {
      bus.subscribe(options.onEvent);
    }

    const stagesCfg = this.config.post_merge ?? [];
    const defaultBranch = this.config.repo.default_branch ?? "main";
    const commitSha = options.commitSha;
    const prNumber = options.prNumber !== undefined ? String(options.prNumber) : undefined;
    const openIssueOnFailure = options.openIssueOnFailure !== false;

    bus.emit("factory.post_merge.started", {
      factoryName: this.config.name,
      branch: defaultBranch,
      commitSha,
      prNumber,
      stageCount: stagesCfg.length,
    });

    if (stagesCfg.length === 0) {
      bus.emit("factory.post_merge.completed", {
        factoryName: this.config.name,
        healthy: true,
        stagesRun: 0,
        openedIssueIds: [],
      });
      return {
        factoryName: this.config.name,
        healthy: true,
        commitSha,
        prNumber,
        stages: [],
        openedIssueIds: [],
        releases: [],
        events: bus.all(),
      };
    }

    const twinEnv: Record<string, string> = {};
    const runningTwins: TwinHandle[] = [];
    const ctx: PluginContext = {
      baseDir: options.baseDir ?? ".",
      factoryName: this.config.name,
      mcpServers: this.config.mcp_servers,
      twinEnv,
      stateStore: options.stateStore,
      trust: this.config.trust,
      sandbox: this.config.sandbox,
    };

    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const repoPlugin = this.registry.getRepo(this.config.repo.plugin);
    const refLabel = commitSha ?? defaultBranch;
    const syntheticIssue: Issue = {
      id: `POST-MERGE-${refLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "MAIN"}`,
      title: `Post-merge verification on ${defaultBranch}${prNumber ? ` (PR #${prNumber})` : ""}`,
      description: `Automated post-merge verification for ${refLabel}`,
      status: "in_progress",
      labels: ["post-merge"],
    };

    const stageOutcomes: PostMergeStageOutcome[] = [];
    const openedIssueIds: string[] = [];
    const releases: ReleaseArtifact[] = [];
    let healthy = true;

    const openRegressionIfNotDuplicate = async (input: {
      title: string;
      description: string;
      labels: string[];
      priority: "low" | "medium" | "high" | "critical";
      sourceStage: string;
    }): Promise<string | undefined> => {
      if (!openIssueOnFailure) return undefined;
      const existing = await backlogPlugin.list(this.config.backlog, ctx).catch(() => []);
      const dup = existing.find(
        (i) =>
          i.status !== "done" &&
          i.title.trim().toLowerCase() === input.title.trim().toLowerCase()
      );
      if (dup) return dup.id;

      const created = await backlogPlugin.create(this.config.backlog, ctx, {
        title: input.title,
        description: input.description,
        labels: input.labels,
        priority: input.priority,
        status: "todo",
        metadata: {
          source: "post-merge",
          sourceStage: input.sourceStage,
          commitSha,
          prNumber,
        },
      });
      openedIssueIds.push(created.id);
      bus.emit(
        "factory.issue.opened",
        {
          issueId: created.id,
          title: created.title,
          labels: created.labels ?? [],
          sourceStage: input.sourceStage,
          commitSha,
        },
        created.id
      );
      return created.id;
    };

    let workspace: WorkspaceHandle | undefined;
    try {
      for (const [twinName, twinCfg] of Object.entries(this.config.twins ?? {})) {
        const twinPlugin = this.registry.getTwin(twinCfg.plugin);
        const handle = await twinPlugin.start(twinName, twinCfg, ctx);
        runningTwins.push(handle);
        Object.assign(twinEnv, handle.env);
        bus.emit("factory.twin.started", {
          twinName,
          plugin: twinCfg.plugin,
          url: handle.url,
          envKeys: Object.keys(handle.env),
        });
      }

      workspace = await repoPlugin.createWorkspace(
        this.config.repo,
        this.config.sandbox,
        ctx,
        syntheticIssue
      );
      if (!workspace.sandbox && this.config.sandbox) {
        workspace = { ...workspace, sandbox: this.config.sandbox };
      }
      bus.emit(
        "factory.sandbox.created",
        {
          workspaceId: workspace.id,
          branch: workspace.branch,
          isolated: workspace.isolated,
          sandboxPlugin: workspace.sandbox?.plugin ?? (workspace.isolated ? "git-worktree" : "none"),
          sandboxImage: workspace.sandbox?.image,
          sandboxAgentImage: workspace.sandbox?.agent_image,
          sandboxNetwork: workspace.sandbox?.network,
          hasAgentsMd: Boolean(workspace.agentsMd),
          hasCatalogInfo: Boolean(workspace.catalogInfo),
        },
        syntheticIssue.id
      );

      let activeRelease: ReleaseArtifact = {
        releaseId: prNumber ? `${defaultBranch}@PR-${prNumber}` : `${defaultBranch}@${refLabel}`,
        issueId: syntheticIssue.id,
        branch: defaultBranch,
        commitSha,
        environment: defaultBranch,
        location: workspace.path,
        deployedAt: new Date().toISOString(),
        summary: `Merged ${defaultBranch} (${refLabel})`,
      };

      const defaultFailAction = this.config.post_merge_on_failure ?? {
        action: "open-issue" as const,
        labels: ["regression", "factory:ready"],
        priority: "high" as const,
      };

      for (const stage of stagesCfg) {
        bus.emit("factory.stage.started", { stage: stage.stage, attempt: 1 }, syntheticIssue.id);

        if (stage.gate || stage.gates) {
          const gateIds = stage.gates ?? [stage.gate!];
          let failed: { gateId: string; reason: string; details?: string } | null = null;

          for (const gateId of gateIds) {
            const gateCfg = this.config.gates[gateId];
            const gatePlugin = this.registry.getGate(gateCfg.plugin);
            const result = await gatePlugin.evaluate(
              {
                gateId,
                config: gateCfg,
                issue: syntheticIssue,
                workspace,
                attempt: 1,
                tokensSpentOnIssue: 0,
              },
              ctx
            );
            bus.emit(
              "factory.gate.evaluated",
              {
                stage: stage.stage,
                gateId,
                plugin: gateCfg.plugin,
                hiddenFromWorkers: gateCfg.hidden_from_workers,
                passed: result.passed,
                needsHuman: Boolean(result.needsHuman),
                reason: result.reason,
                details: result.details,
                metrics: result.metrics,
                "gen_ai.operation.name": "evaluate",
              },
              syntheticIssue.id
            );
            if (!result.passed) {
              failed = { gateId, reason: result.reason, details: result.details };
              break;
            }
          }

          if (failed) {
            healthy = false;
            let openedId: string | undefined;
            if (defaultFailAction.action === "open-issue") {
              openedId = await openRegressionIfNotDuplicate({
                title: `[Regression] Post-merge gate "${failed.gateId}" failed on ${defaultBranch}${prNumber ? ` (PR #${prNumber})` : ""}`,
                description: [
                  `Post-merge verification gate \`${failed.gateId}\` failed on \`${defaultBranch}\`${commitSha ? ` at commit \`${commitSha}\`` : ""}${prNumber ? ` after merging PR #${prNumber}` : ""}.`,
                  "",
                  `**Reason:** ${failed.reason}`,
                  failed.details ? `\n\`\`\`\n${failed.details}\n\`\`\`` : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
                labels: defaultFailAction.labels,
                priority: defaultFailAction.priority,
                sourceStage: stage.stage,
              });
            }
            stageOutcomes.push({
              stage: stage.stage,
              kind: "gate",
              passed: false,
              reason: failed.reason,
              openedIssueId: openedId,
            });
            bus.emit(
              "factory.stage.completed",
              { stage: stage.stage, passed: false, reason: failed.reason },
              syntheticIssue.id
            );
            break;
          }

          stageOutcomes.push({
            stage: stage.stage,
            kind: "gate",
            passed: true,
            reason: `Passed [${gateIds.join(", ")}]`,
          });
          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, syntheticIssue.id);
          continue;
        }

        if (stage.probe) {
          const probeCfg = this.config.probes[stage.probe];
          const probePlugin = this.registry.getProbe(probeCfg.plugin);
          const probeRes = await probePlugin.check(probeCfg, ctx, activeRelease);
          bus.emit(
            "factory.probe.evaluated",
            {
              stage: stage.stage,
              probeId: stage.probe,
              plugin: probeCfg.plugin,
              releaseId: activeRelease.releaseId,
              healthy: probeRes.healthy,
              summary: probeRes.summary,
              details: probeRes.details,
            },
            syntheticIssue.id
          );

          let openedId: string | undefined;
          if (!probeRes.healthy) {
            healthy = false;
            if (probeCfg.on_failure.action === "open-issue") {
              openedId = await openRegressionIfNotDuplicate({
                title:
                  probeRes.suggestedIssue?.title ??
                  `[Regression] Post-merge probe "${stage.probe}" failed on ${defaultBranch}`,
                description:
                  probeRes.suggestedIssue?.description ??
                  `Post-merge probe \`${stage.probe}\` failed on \`${defaultBranch}\`${commitSha ? ` (${commitSha})` : ""}:\n${probeRes.details ?? probeRes.summary}`,
                labels: probeCfg.on_failure.labels,
                priority: probeCfg.on_failure.priority,
                sourceStage: stage.stage,
              });
            }
          }

          stageOutcomes.push({
            stage: stage.stage,
            kind: "probe",
            passed: probeRes.healthy,
            reason: probeRes.summary,
            openedIssueId: openedId,
          });
          bus.emit(
            "factory.stage.completed",
            { stage: stage.stage, passed: probeRes.healthy, reason: probeRes.summary },
            syntheticIssue.id
          );
          if (!probeRes.healthy) break;
          continue;
        }

        if (stage.target) {
          const targetCfg = this.resolveTarget(stage.target);
          const targetPlugin = this.registry.getTarget(targetCfg.plugin);
          const rel = await targetPlugin.deploy(targetCfg, ctx, syntheticIssue, workspace, commitSha);
          activeRelease = rel;
          releases.push(rel);
          bus.emit(
            "factory.deploy.completed",
            {
              stage: stage.stage,
              target: stage.target,
              plugin: targetCfg.plugin,
              releaseId: rel.releaseId,
              environment: rel.environment,
              location: rel.location,
              commitSha,
            },
            syntheticIssue.id
          );
          stageOutcomes.push({
            stage: stage.stage,
            kind: "target",
            passed: true,
            reason: rel.summary,
          });
          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, syntheticIssue.id);
        }
      }
    } finally {
      if (workspace && this.config.sandbox?.cleanup !== false) {
        await repoPlugin.cleanupWorkspace(this.config.repo, this.config.sandbox, ctx, workspace).catch(() => undefined);
        bus.emit("factory.sandbox.cleaned", { workspaceId: workspace.id, branch: workspace.branch }, syntheticIssue.id);
      }
      for (const twin of runningTwins.reverse()) {
        await twin.stop().catch(() => undefined);
        bus.emit("factory.twin.stopped", { twinName: twin.name, plugin: twin.plugin });
      }
    }

    bus.emit("factory.post_merge.completed", {
      factoryName: this.config.name,
      healthy,
      commitSha,
      prNumber,
      stagesRun: stageOutcomes.length,
      openedIssueIds,
    });

    return {
      factoryName: this.config.name,
      healthy,
      commitSha,
      prNumber,
      stages: stageOutcomes,
      openedIssueIds,
      releases,
      events: bus.all(),
    };
  }

  /**
   * Land/merge a staged change (e.g. a Draft PR or MR) via the configured target plugin,
   * and optionally run `post_merge` verification immediately on the landed commit.
   */
  async merge(options: MergeOptions): Promise<MergeReport> {
    const baseDir = options.baseDir ?? ".";
    const targetName = options.target ?? "default";
    const targetCfg = this.resolveTarget(targetName);
    const targetPlugin = this.registry.getTarget(targetCfg.plugin);
    if (!targetPlugin.merge) {
      throw new Error(
        `Target plugin "${targetCfg.plugin}" does not support \`merge\` (available for PR/MR targets such as \`github-pr\`).`
      );
    }

    const traceCtx = createTraceContext(options.traceparent, `${this.config.name}:merge`, options.tracestate);
    const ctx: PluginContext = {
      baseDir,
      factoryName: this.config.name,
      trust: this.config.trust,
      traceparent: traceCtx.traceparent,
      tracestate: traceCtx.tracestate,
    };
    const bus = new EventBus(`ffimpl://${this.config.name}`, traceCtx);
    if (options.onEvent) bus.subscribe(options.onEvent);

    bus.emit("factory.merge.started", {
      factoryName: this.config.name,
      ref: options.ref,
      target: targetName,
      plugin: targetCfg.plugin,
      mergeMethod: options.mergeMethod,
      dryRun: Boolean(options.dryRun),
    });

    const result = await targetPlugin.merge({
      config: targetCfg,
      ctx,
      ref: options.ref,
      mergeMethod: options.mergeMethod,
      deleteBranch: options.deleteBranch,
      dryRun: options.dryRun,
      expectedHeadSha: options.expectedHeadSha,
      requireChecks: options.requireChecks,
    });

    bus.emit(
      "factory.merge.completed",
      {
        factoryName: this.config.name,
        ref: result.ref,
        merged: result.merged,
        alreadyMerged: Boolean(result.alreadyMerged),
        dryRun: Boolean(result.dryRun),
        prNumber: result.prNumber,
        issueId: result.issueId,
        branch: result.branch,
        baseBranch: result.baseBranch,
        commitSha: result.commitSha,
        url: result.url,
        summary: result.summary,
      },
      result.issueId ?? result.ref
    );

    let postMerge: PostMergeReport | undefined;
    const shouldRunPostMerge =
      result.merged &&
      !result.dryRun &&
      options.runPostMerge !== false &&
      Boolean(this.config.post_merge && this.config.post_merge.length > 0);

    if (shouldRunPostMerge) {
      postMerge = await this.runPostMerge({
        baseDir,
        commitSha: result.commitSha,
        prNumber: result.prNumber ? String(result.prNumber) : undefined,
        openIssueOnFailure: options.openIssueOnFailure,
        stateStore: options.stateStore,
        onEvent: options.onEvent,
        traceparent: traceCtx.traceparent,
        tracestate: traceCtx.tracestate,
      });
    }

    return {
      factoryName: this.config.name,
      ref: options.ref,
      target: targetName,
      result,
      postMerge,
      events: postMerge ? [...bus.all(), ...postMerge.events] : bus.all(),
    };
  }

  /**
   * Standalone outer-loop probe sensing (`ffimpl probe` / `ffimpl watch --probe-interval`).
   * Evaluates configured `probes:` against `default_branch` or live endpoints independently
   * of merges and auto-files deduplicated backlog issues when drift or regressions are detected.
   */
  async runProbes(options: ProbeRunOptions = {}): Promise<ProbeRunReport> {
    const baseDir = options.baseDir ?? ".";
    const traceCtx = createTraceContext(options.traceparent, `${this.config.name}:probe`, options.tracestate);
    const bus = new EventBus(`ffimpl://${this.config.name}`, traceCtx);
    if (options.onEvent) bus.subscribe(options.onEvent);

    const allProbeIds = Object.keys(this.config.probes ?? {});
    const targetIds = options.probeIds && options.probeIds.length > 0 ? options.probeIds : allProbeIds;
    for (const id of targetIds) {
      if (!this.config.probes[id]) {
        throw new Error(`Unknown probe "${id}". Configured probes: ${allProbeIds.join(", ") || "(none)"}`);
      }
    }

    const defaultBranch = this.config.repo.default_branch ?? "main";
    bus.emit("factory.probe.run.started", {
      factoryName: this.config.name,
      branch: defaultBranch,
      probeIds: targetIds,
    });

    if (targetIds.length === 0) {
      bus.emit("factory.probe.run.completed", {
        factoryName: this.config.name,
        healthy: true,
        checked: 0,
        failed: 0,
        openedIssueIds: [],
      });
      return {
        factoryName: this.config.name,
        healthy: true,
        checks: [],
        openedIssueIds: [],
        events: bus.all(),
      };
    }

    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const repoPlugin = this.registry.getRepo(this.config.repo.plugin);
    const ctx: PluginContext = {
      baseDir,
      factoryName: this.config.name,
      trust: this.config.trust,
      sandbox: this.config.sandbox,
    };

    const syntheticIssue: Issue = {
      id: `PROBE-${Date.now().toString(36)}`,
      title: `Scheduled probe check on ${defaultBranch}`,
      description: `Standalone probe evaluation on ${defaultBranch}`,
      status: "in_progress",
    };

    const openIssueOnFailure = options.openIssueOnFailure !== false;
    const checks: ProbeCheckOutcome[] = [];
    const openedIssueIds: string[] = [];
    let healthy = true;
    let workspace: WorkspaceHandle | undefined;

    const openProbeIssueIfNotDuplicate = async (params: {
      probeId: string;
      title: string;
      description: string;
      labels: string[];
      priority: "low" | "medium" | "high" | "critical";
    }): Promise<string | undefined> => {
      if (!openIssueOnFailure) return undefined;
      try {
        const existing = await backlogPlugin.list(this.config.backlog, ctx);
        const dup = existing.find(
          (i) => i.status !== "done" && i.title.toLowerCase() === params.title.toLowerCase()
        );
        if (dup) return undefined;
      } catch {
        // Proceed with issue creation if list check fails
      }
      const created = await backlogPlugin.create(this.config.backlog, ctx, {
        title: params.title,
        description: params.description,
        labels: params.labels,
        priority: params.priority,
      });
      openedIssueIds.push(created.id);
      bus.emit(
        "factory.issue.opened",
        {
          issueId: created.id,
          title: created.title,
          sourceStage: `probe:${params.probeId}`,
          labels: params.labels,
        },
        created.id
      );
      return created.id;
    };

    try {
      const needsWorkspace = targetIds.some((id) => this.config.probes[id].plugin === "local-health");
      if (needsWorkspace) {
        workspace = await repoPlugin.createWorkspace(
          this.config.repo,
          this.config.sandbox,
          ctx,
          syntheticIssue
        );
        if (!workspace.sandbox && this.config.sandbox) {
          workspace = { ...workspace, sandbox: this.config.sandbox };
        }
        bus.emit(
          "factory.sandbox.created",
          {
            workspaceId: workspace.id,
            branch: workspace.branch,
            isolated: workspace.isolated,
            sandboxPlugin: workspace.sandbox?.plugin ?? (workspace.isolated ? "git-worktree" : "none"),
            sandboxImage: workspace.sandbox?.image,
            sandboxNetwork: workspace.sandbox?.network,
            hasAgentsMd: Boolean(workspace.agentsMd),
          },
          syntheticIssue.id
        );
      }

      const activeRelease: ReleaseArtifact = {
        releaseId: `probe-${defaultBranch}`,
        issueId: syntheticIssue.id,
        branch: defaultBranch,
        environment: defaultBranch,
        location: workspace?.path ?? baseDir,
        deployedAt: new Date().toISOString(),
        summary: `Probe target ${defaultBranch}`,
      };

      for (const probeId of targetIds) {
        const probeCfg = this.config.probes[probeId];
        const probePlugin = this.registry.getProbe(probeCfg.plugin);
        const res = await probePlugin.check(probeCfg, ctx, activeRelease);

        bus.emit(
          "factory.probe.evaluated",
          {
            stage: `probe:${probeId}`,
            probeId,
            plugin: probeCfg.plugin,
            releaseId: activeRelease.releaseId,
            healthy: res.healthy,
            summary: res.summary,
            details: res.details,
          },
          syntheticIssue.id
        );

        let openedIssueId: string | undefined;
        if (!res.healthy) {
          healthy = false;
          if (probeCfg.on_failure.action === "open-issue") {
            openedIssueId = await openProbeIssueIfNotDuplicate({
              probeId,
              title:
                res.suggestedIssue?.title ??
                `[Probe] "${probeId}" detected failure on ${defaultBranch}`,
              description:
                res.suggestedIssue?.description ??
                `Outer-loop probe \`${probeId}\` (${probeCfg.plugin}) failed on \`${defaultBranch}\`:\n\n${res.details ?? res.summary}`,
              labels: probeCfg.on_failure.labels,
              priority: probeCfg.on_failure.priority,
            });
          }
        }

        checks.push({
          probeId,
          plugin: probeCfg.plugin,
          healthy: res.healthy,
          summary: res.summary,
          details: res.details,
          openedIssueId,
        });
      }
    } finally {
      if (workspace && this.config.sandbox?.cleanup !== false) {
        await repoPlugin.cleanupWorkspace(this.config.repo, this.config.sandbox, ctx, workspace).catch(() => undefined);
        bus.emit(
          "factory.sandbox.cleaned",
          { workspaceId: workspace.id, branch: workspace.branch },
          syntheticIssue.id
        );
      }
    }

    bus.emit("factory.probe.run.completed", {
      factoryName: this.config.name,
      healthy,
      checked: checks.length,
      failed: checks.filter((c) => !c.healthy).length,
      openedIssueIds,
    });

    return {
      factoryName: this.config.name,
      healthy,
      checks,
      openedIssueIds,
      events: bus.all(),
    };
  }

  /**
   * Proactive read-only discovery loop (`ffimpl scout` / `ffimpl watch --scout-on-idle`).
   * Inspects north-star sources (`ROADMAP.md`, `README.md`, telemetry traces) and the codebase
   * via an existing worker in `readOnly: true` mode, deduplicates against open/completed/prior
   * titles, and files bounded `factory:proposed` (or `factory:ready` in `auto` mode) issues.
   */
  async runScout(options: ScoutRunOptions = {}): Promise<ScoutRunReport> {
    const scoutCfg = this.config.scout;
    if (!scoutCfg) {
      throw new Error("No `scout:` configuration found in factory.yml. Add a `scout: { worker: ... }` block first.");
    }
    const workerCfg = this.config.workers[scoutCfg.worker];
    if (!workerCfg) {
      throw new Error(`Scout references unknown worker "${scoutCfg.worker}".`);
    }

    const baseDir = options.baseDir ?? ".";
    const mode = options.mode ?? scoutCfg.mode;
    const dryRun = Boolean(options.dryRun);
    const traceCtx = createTraceContext(options.traceparent, `${this.config.name}:scout`, options.tracestate);
    const bus = new EventBus(`ffimpl://${this.config.name}`, traceCtx);
    if (options.onEvent) bus.subscribe(options.onEvent);

    const budgets = this.config.budgets ?? {
      max_tokens_per_run: 100_000,
      max_issues_per_run: 10,
      max_stage_executions: 50,
    };

    const skip = (reason: string, emitBudgetHalt = false): ScoutRunReport => {
      if (emitBudgetHalt) {
        bus.emit("factory.budget.halted", { factoryName: this.config.name, kind: "scout_guard", reason });
      } else {
        bus.emit("factory.scout.skipped", { factoryName: this.config.name, mode, reason });
      }
      return {
        factoryName: this.config.name,
        mode,
        dryRun,
        skipped: true,
        skipReason: reason,
        proposals: [],
        createdIssues: [],
        tokensUsed: 0,
        costUsd: 0,
        events: bus.all(),
      };
    };

    // 1. Enforce persistent spend & failure circuit breakers + cooldown before invoking any LLM
    let persistedState: Awaited<ReturnType<StateStore["load"]>> | undefined;
    if (options.stateStore) {
      persistedState = await options.stateStore.load(this.config.name);
      if (budgets.max_cost_usd_per_day !== undefined) {
        const dailySpent = computeRollingSpendUsd(persistedState);
        if (dailySpent >= budgets.max_cost_usd_per_day) {
          return skip(
            `Rolling 24h USD budget cap reached ($${dailySpent.toFixed(4)} >= $${budgets.max_cost_usd_per_day.toFixed(2)})`,
            true
          );
        }
      }
      if (budgets.max_consecutive_failures !== undefined) {
        const streak = countRecentConsecutiveFailures(persistedState);
        if (streak >= budgets.max_consecutive_failures) {
          return skip(
            `Circuit breaker tripped after ${streak} consecutive failed/blocked issue(s)`,
            true
          );
        }
      }
      if (!options.force && scoutCfg.cooldown_minutes > 0 && persistedState.lastScoutAt) {
        const elapsedMs = Date.now() - Date.parse(persistedState.lastScoutAt);
        const cooldownMs = scoutCfg.cooldown_minutes * 60_000;
        if (!Number.isNaN(elapsedMs) && elapsedMs < cooldownMs) {
          const remainMin = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 60_000));
          return skip(`Scout cooldown active (${remainMin}m remaining; pass --force to override)`);
        }
      }
    }

    const ctx: PluginContext = {
      baseDir,
      factoryName: this.config.name,
      trust: this.config.trust,
      sandbox: this.config.sandbox,
      stateStore: options.stateStore,
    };

    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const repoPlugin = this.registry.getRepo(this.config.repo.plugin);
    const workerPlugin = this.registry.getWorker(workerCfg.plugin);

    const effectiveLabels =
      mode === "auto"
        ? (scoutCfg.auto_labels && scoutCfg.auto_labels.length > 0
            ? scoutCfg.auto_labels
            : this.config.backlog.labels && this.config.backlog.labels.length > 0
              ? this.config.backlog.labels
              : ["factory:ready"])
        : scoutCfg.proposal_labels;

    // 2. Inspect existing open backlog & open proposals to enforce `max_open_proposals` + anti-churn dedup
    const readyIssues = await backlogPlugin.list(this.config.backlog, ctx);
    const sameLabelFilter =
      JSON.stringify([...(this.config.backlog.labels ?? [])].sort()) ===
      JSON.stringify([...effectiveLabels].sort());
    const proposalIssues = sameLabelFilter
      ? readyIssues
      : await backlogPlugin
          .list({ ...this.config.backlog, labels: effectiveLabels }, ctx)
          .catch(() => [] as Issue[]);

    const openProposalCount = proposalIssues.filter(
      (i) =>
        i.status !== "done" &&
        effectiveLabels.every((lbl) => (i.labels ?? []).includes(lbl))
    ).length;

    if (openProposalCount >= scoutCfg.max_open_proposals) {
      return skip(
        `Open proposal cap reached (${openProposalCount}/${scoutCfg.max_open_proposals} open issue(s) with [${effectiveLabels.join(", ")}])`
      );
    }

    const remainingSlots = Math.min(
      scoutCfg.max_proposals_per_run,
      scoutCfg.max_open_proposals - openProposalCount
    );

    const knownOpenById = new Map<string, Issue>();
    for (const i of [...readyIssues, ...proposalIssues]) {
      if (i.status !== "done") knownOpenById.set(i.id, i);
    }
    const knownOpen = [...knownOpenById.values()];
    const recentHistoryTitles = (persistedState?.history ?? []).slice(-30).map((h) => h.title);
    const priorScoutedTitles = persistedState?.scoutedTitles ?? [];

    const seenTitles = new Set<string>([
      ...knownOpen.map((i) => i.title.trim().toLowerCase()),
      ...recentHistoryTitles.map((t) => t.trim().toLowerCase()),
      ...priorScoutedTitles.map((t) => t.trim().toLowerCase()),
    ]);

    bus.emit("factory.scout.started", {
      factoryName: this.config.name,
      workerId: scoutCfg.worker,
      mode,
      dryRun,
      sources: scoutCfg.sources,
      maxProposals: remainingSlots,
    });

    const maxDiffLimit = Object.values(this.config.gates ?? {})
      .map((g) => (typeof g.max_diff_lines === "number" ? g.max_diff_lines : undefined))
      .find((n) => n !== undefined);

    const sourceSections: string[] = [];
    for (const src of scoutCfg.sources) {
      const content = options.sourceContents?.[src];
      if (content && content.trim()) {
        sourceSections.push(`### ${src}\n\`\`\`\n${content.slice(0, 6000)}\n\`\`\``);
      }
    }

    const scoutPrompt = [
      `You are the read-only Backlog Scout for software factory "${this.config.name}".`,
      `Your job is to answer: "What are the highest-leverage next issues we should work on?"`,
      "",
      `## Rules`,
      `- DO NOT modify, create, or delete any files and DO NOT run shell commands.`,
      `- Propose between 0 and ${remainingSlots} tightly scoped, high-value issues grounded in the repository, its docs/roadmap, and real codebase gaps.`,
      maxDiffLimit
        ? `- Keep every proposed issue comfortably under ${maxDiffLimit} diff lines with clear deterministic test requirements.`
        : `- Keep every proposed issue tightly scoped with clear deterministic test requirements.`,
      `- Never propose changes to protected files (${(this.config.trust?.deny_paths ?? []).join(", ") || "factory.yml, AGENTS.md, .github/workflows/**"}).`,
      `- Never duplicate any open, recently completed, or previously proposed issue listed below.`,
      `- If the roadmap/codebase has no high-leverage work right now, return {"proposals": []}.`,
      scoutCfg.instructions ? `- Additional guidance: ${scoutCfg.instructions}` : "",
      "",
      `## Declared Sources to Inspect (${scoutCfg.sources.join(", ")})`,
      sourceSections.length > 0
        ? sourceSections.join("\n\n")
        : `Inspect these files in the workspace if present: ${scoutCfg.sources.join(", ")}.`,
      "",
      `## Currently Open Issues (${knownOpen.length})`,
      knownOpen.length > 0
        ? knownOpen.map((i) => `- [${i.id}] (${i.status}) ${i.title}`).join("\n")
        : "- (none)",
      "",
      `## Recently Completed / Previously Proposed Titles (do not duplicate)`,
      recentHistoryTitles.length + priorScoutedTitles.length > 0
        ? [...new Set([...recentHistoryTitles, ...priorScoutedTitles])].slice(-40).map((t) => `- ${t}`).join("\n")
        : "- (none)",
      "",
      `## Required Output Format`,
      `Return ONLY valid JSON matching this schema (no markdown commentary outside the JSON):`,
      `{`,
      `  "proposals": [`,
      `    {`,
      `      "title": "Concise imperative issue title",`,
      `      "description": "Actionable spec with target files, behavior, and deterministic test expectations.",`,
      `      "priority": "low | medium | high | critical",`,
      `      "dependsOn": ["optional existing issue ID or earlier proposal title in this list"],`,
      `      "rationale": "1-sentence explanation of why this is the highest-leverage next step"`,
      `    }`,
      `  ]`,
      `}`,
    ]
      .filter((line) => line !== "")
      .join("\n");

    const syntheticIssue: Issue = {
      id: `SCOUT-${Date.now().toString(36)}`,
      title: `Scout next backlog work for ${this.config.name}`,
      description: scoutPrompt,
      status: "in_progress",
    };

    let workspace: WorkspaceHandle | undefined;
    let tokensUsed = 0;
    let costUsd = 0;
    let proposals: ScoutProposal[] = [];
    const createdIssues: ScoutCreatedIssue[] = [];

    try {
      workspace = await repoPlugin.createWorkspace(
        this.config.repo,
        this.config.sandbox,
        ctx,
        syntheticIssue
      );
      if (!workspace.sandbox && this.config.sandbox) {
        workspace = { ...workspace, sandbox: this.config.sandbox };
      }

      bus.emit("factory.worker.invoked", {
        stage: "scout",
        workerId: scoutCfg.worker,
        plugin: workerCfg.plugin,
        attempt: 1,
        readOnly: true,
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": scoutCfg.worker,
        "gen_ai.request.model": workerCfg.model ?? workerCfg.plugin,
      });

      const workerRes = await workerPlugin.execute(
        {
          issue: syntheticIssue,
          workspace,
          attempt: 1,
          feedback: [],
          skills: [],
          workerId: scoutCfg.worker,
          config: workerCfg,
          readOnly: true,
        },
        ctx
      );

      tokensUsed = Math.max(0, workerRes.tokensUsed.input) + Math.max(0, workerRes.tokensUsed.output);
      costUsd =
        typeof workerRes.costUsd === "number" && Number.isFinite(workerRes.costUsd) && workerRes.costUsd >= 0
          ? workerRes.costUsd
          : Math.max(
              0,
              estimateCostUsd(
                workerRes.model ?? workerCfg.model,
                Math.max(0, workerRes.tokensUsed.input),
                Math.max(0, workerRes.tokensUsed.output)
              )
            );

      bus.emit("factory.worker.completed", {
        stage: "scout",
        workerId: scoutCfg.worker,
        summary: workerRes.summary.slice(0, 240),
        filesChanged: 0,
        "gen_ai.usage.input_tokens": workerRes.tokensUsed.input,
        "gen_ai.usage.output_tokens": workerRes.tokensUsed.output,
        "gen_ai.usage.cost_usd": costUsd,
      });

      const parsed = parseScoutProposals(workerRes.rawOutput ?? workerRes.summary, remainingSlots * 2);
      const deduped: ScoutProposal[] = [];
      for (const p of parsed) {
        const norm = p.title.trim().toLowerCase();
        if (seenTitles.has(norm)) continue;
        seenTitles.add(norm);
        deduped.push(p);
        if (deduped.length >= remainingSlots) break;
      }
      proposals = deduped;

      if (!dryRun && proposals.length > 0) {
        const createdIdByTitle = new Map<string, string>();
        for (const p of proposals) {
          const depLines: string[] = [];
          for (const rawDep of p.dependsOn ?? []) {
            const matchedId = createdIdByTitle.get(rawDep.trim().toLowerCase()) ?? rawDep.trim();
            const ghNum = /^GH-(\d+)$/i.exec(matchedId)?.[1];
            const formatted = ghNum ? `#${ghNum}` : matchedId;
            if (!new RegExp(`depends\\s+on\\s+${formatted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(p.description)) {
              depLines.push(`Depends on ${formatted}`);
            }
          }

          const fullDescription = [
            ...depLines,
            depLines.length > 0 ? "" : "",
            p.description,
            p.rationale ? `\n---\n*Scout rationale:* ${p.rationale}` : "",
          ]
            .filter((line, idx, arr) => !(line === "" && (idx === 0 || arr[idx - 1] === "")))
            .join("\n");

          // Security (F-29): never merge untrusted LLM-emitted labels into created issues
          const labels = [...new Set(effectiveLabels)];
          const priority = p.priority ?? "medium";
          const created = await backlogPlugin.create(this.config.backlog, ctx, {
            title: p.title,
            description: fullDescription,
            labels,
            priority,
          });
          createdIdByTitle.set(p.title.trim().toLowerCase(), created.id);
          createdIssues.push({
            id: created.id,
            title: created.title,
            priority,
            labels,
            rationale: p.rationale,
          });
          bus.emit(
            "factory.issue.opened",
            {
              issueId: created.id,
              title: created.title,
              sourceStage: "scout",
              labels,
            },
            created.id
          );
        }
      }

      if (!dryRun && options.stateStore?.recordScoutRun) {
        await options.stateStore.recordScoutRun(
          this.config.name,
          createdIssues.map((c) => c.title)
        );
      }
    } finally {
      if (workspace && this.config.sandbox?.cleanup !== false) {
        await repoPlugin.cleanupWorkspace(this.config.repo, this.config.sandbox, ctx, workspace).catch(() => undefined);
        bus.emit(
          "factory.sandbox.cleaned",
          { workspaceId: workspace.id, branch: workspace.branch },
          syntheticIssue.id
        );
      }
    }

    bus.emit("factory.scout.completed", {
      factoryName: this.config.name,
      mode,
      dryRun,
      proposedCount: proposals.length,
      createdIds: createdIssues.map((c) => c.id),
      tokensUsed,
      costUsd,
    });

    return {
      factoryName: this.config.name,
      mode,
      dryRun,
      skipped: false,
      proposals,
      createdIssues,
      tokensUsed,
      costUsd,
      events: bus.all(),
    };
  }

  private resolveTarget(targetName: string): TargetConfig {
    if (targetName === "default") {
      if (this.config.target) return this.config.target;
      if (this.config.targets.default) return this.config.targets.default;
    }
    const cfg = this.config.targets[targetName];
    if (!cfg) {
      throw new Error(`Unknown target "${targetName}"`);
    }
    return cfg;
  }
}
