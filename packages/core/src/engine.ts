import { EventBus, EventSink, FactoryCloudEvent } from "./events.js";
import { buildFactoryGraph, FactoryGraph } from "./graph.js";
import {
  FeedbackItem,
  Issue,
  PluginContext,
  PluginRegistry,
  ReleaseArtifact,
  SkillDocument,
  TwinHandle,
  WorkspaceHandle,
} from "./plugins.js";
import { FactoryConfig, PipelineStageConfig, TargetConfig } from "./schema.js";
import { findDeniedPathViolation } from "./security.js";
import { StateStore } from "./state.js";
import { estimateCostUsd } from "./telemetry.js";

export interface PlannedAction {
  issueId: string;
  issueTitle: string;
  stages: string[];
  isolated: boolean;
}

export interface FactoryPlan {
  factoryName: string;
  graph: FactoryGraph;
  pluginsResolved: Array<{ primitive: string; id: string; plugin: string; available: boolean }>;
  pendingIssues: Issue[];
  plannedActions: PlannedAction[];
  warnings: string[];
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
  totalTokensUsed: number;
  totalCostUsd: number;
  costPerDoneIssueUsd: number;
  totalStageExecutions: number;
  events: readonly FactoryCloudEvent[];
}

export interface RunOptions {
  baseDir?: string;
  maxIssues?: number;
  onEvent?: EventSink;
  stateStore?: StateStore;
  ownerId?: string;
  leaseTtlMs?: number;
  humanApproval?: PluginContext["humanApproval"];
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

  async plan(options: Pick<RunOptions, "baseDir"> = {}): Promise<FactoryPlan> {
    const graph = buildFactoryGraph(this.config);
    const ctx: PluginContext = {
      baseDir: options.baseDir ?? ".",
      factoryName: this.config.name,
      mcpServers: this.config.mcp_servers,
      trust: this.config.trust,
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
    const pendingIssues = allIssues.filter((i) => i.status === "todo");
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
      warnings: graph.warnings,
    };
  }

  async run(options: RunOptions = {}): Promise<FactoryRunReport> {
    const bus = new EventBus(`factory://${this.config.name}`);
    if (options.onEvent) {
      bus.subscribe(options.onEvent);
    }

    const plan = await this.plan({ baseDir: options.baseDir });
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
      humanApproval: options.humanApproval,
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
    const state = {
      totalTokensUsed: 0,
      totalCostUsd: 0,
      totalStageExecutions: 0,
    };

    const processedIds = new Set<string>();

    try {
      // Spin up any declared Digital Twins before processing issues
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

      while (outcomes.length < issueLimit) {
        if (state.totalTokensUsed >= budgets.max_tokens_per_run) {
          break;
        }
        if (
          budgets.max_cost_usd_per_run !== undefined &&
          state.totalCostUsd >= budgets.max_cost_usd_per_run
        ) {
          break;
        }
        if (state.totalStageExecutions >= budgets.max_stage_executions) {
          break;
        }

        const currentIssues = await backlogPlugin.list(this.config.backlog, ctx);
        const candidates: Issue[] = [];

        for (const issue of currentIssues) {
          if (processedIds.has(issue.id)) continue;
          if (issue.status === "todo") {
            candidates.push(issue);
          } else if (
            issue.status === "in_review" &&
            options.stateStore &&
            (await options.stateStore.hasApproval(this.config.name, issue.id))
          ) {
            // Resume issues that received an async human approval!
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
              const out = await this.processIssue(issue, ctx, bus, state, budgets, releases);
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
      blocked: outcomes.filter((o) => o.finalStatus === "blocked" || o.finalStatus === "in_review").length,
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
      totalTokensUsed: state.totalTokensUsed,
      totalCostUsd,
      costPerDoneIssueUsd,
      totalStageExecutions: state.totalStageExecutions,
      events: bus.all(),
    };
  }

  private async processIssue(
    issue: Issue,
    ctx: PluginContext,
    bus: EventBus,
    state: { totalTokensUsed: number; totalCostUsd: number; totalStageExecutions: number },
    budgets: {
      max_tokens_per_run: number;
      max_issues_per_run: number;
      max_stage_executions: number;
      max_cost_usd_per_run?: number;
    },
    releases: ReleaseArtifact[]
  ): Promise<IssueRunOutcome> {
    const backlogPlugin = this.registry.getBacklog(this.config.backlog.plugin);
    const repoPlugin = this.registry.getRepo(this.config.repo.plugin);

    await backlogPlugin.updateStatus(this.config.backlog, ctx, issue.id, "in_progress");
    bus.emit(
      "factory.issue.claimed",
      { issueId: issue.id, title: issue.title, labels: issue.labels ?? [] },
      issue.id
    );

    let workspace = await repoPlugin.createWorkspace(this.config.repo, this.config.sandbox, ctx, issue);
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

    const stageIndexByName = new Map<string, number>();
    this.config.pipeline.forEach((s, i) => stageIndexByName.set(s.stage, i));

    const retryCounts = new Map<string, number>();
    const feedback: FeedbackItem[] = [];
    const priorNotes: string[] = [];

    let stageIdx = 0;
    let attempts = 1;
    let tokensSpentOnIssue = 0;
    let costSpentOnIssue = 0;
    let commitSha: string | undefined;
    let latestRelease: ReleaseArtifact | undefined;
    let openedFollowUpIssueId: string | undefined;
    let finalStatus: Issue["status"] = "done";
    let finalReason: string | undefined;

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
          const tok = workerResult.tokensUsed.input + workerResult.tokensUsed.output;
          const cost = estimateCostUsd(
            workerResult.model ?? this.config.workers[stage.worker]?.model,
            workerResult.tokensUsed.input,
            workerResult.tokensUsed.output
          );
          tokensSpentOnIssue += tok;
          costSpentOnIssue += cost;
          state.totalTokensUsed += tok;
          state.totalCostUsd += cost;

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
            const tok = res.tokensUsed.input + res.tokensUsed.output;
            const cost = estimateCostUsd(
              res.model ?? this.config.workers[memberId]?.model,
              res.tokensUsed.input,
              res.tokensUsed.output
            );
            tokensSpentOnIssue += tok;
            costSpentOnIssue += cost;
            state.totalTokensUsed += tok;
            state.totalCostUsd += cost;

            if (res.changes.length > 0) {
              const denyHit = findDeniedPathViolation(res.changes, this.config.trust?.deny_paths);
              if (denyHit) {
                teamFailedReason = `Trust deny_paths violation: worker "${memberId}" attempted to modify "${denyHit.path}" (matched "${denyHit.pattern}")`;
                break;
              }
              workspace = await repoPlugin.applyChanges(this.config.repo, ctx, workspace, res.changes);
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
                      const cost = estimateCostUsd(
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

          bus.emit("factory.stage.completed", { stage: stage.stage, passed: true }, issue.id);
          stageIdx += 1;
          continue;
        }

        // --- TARGET / DEPLOY STAGE ---
        if (stage.target) {
          const denyHit = findDeniedPathViolation(workspace.changes, this.config.trust?.deny_paths);
          if (denyHit) {
            const reason = `Trust deny_paths violation before merge: "${denyHit.path}" matched "${denyHit.pattern}"`;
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
      const message = err instanceof Error ? err.message : String(err);
      bus.emit("factory.stage.completed", { stage: stageName, passed: false, reason: message }, issue.id);
      finalStatus = "blocked";
      finalReason = message;
    } finally {
      if (this.config.sandbox?.cleanup !== false) {
        await repoPlugin.cleanupWorkspace(this.config.repo, this.config.sandbox, ctx, workspace);
        bus.emit("factory.sandbox.cleaned", { workspaceId: workspace.id, branch: workspace.branch }, issue.id);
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
      ctx
    );

    const costUsd = estimateCostUsd(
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
