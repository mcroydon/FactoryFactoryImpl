import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BacklogPlugin,
  findDeniedPathViolation,
  GatePlugin,
  isGitMetadataPath,
  normalizeRelativePath,
  PluginContext,
  ProbePlugin,
  RepoPlugin,
  TargetPlugin,
  TwinPlugin,
  WorkerPlugin,
} from "@ffimpl/core";

export type ConformancePrimitiveKind =
  | "backlog"
  | "repo"
  | "worker"
  | "gate"
  | "target"
  | "probe"
  | "twin";

export interface ConformanceCheckResult {
  id: string;
  category: "contract" | "security";
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface ConformanceReport {
  kind: ConformancePrimitiveKind;
  pluginName: string;
  passed: boolean;
  passedCount: number;
  totalCount: number;
  durationMs: number;
  checks: ConformanceCheckResult[];
}

export interface PluginConformanceOptions {
  kind: ConformancePrimitiveKind;
  plugin: BacklogPlugin | RepoPlugin | WorkerPlugin | GatePlugin | TargetPlugin | ProbePlugin | TwinPlugin;
  /** Optional custom plugin config fields (e.g. `{ command: "true" }` for shell gate/worker). */
  sampleConfig?: Record<string, unknown>;
}

async function runCheck(
  id: string,
  category: "contract" | "security",
  fn: () => Promise<string>
): Promise<ConformanceCheckResult> {
  const start = Date.now();
  try {
    const detail = await fn();
    return { id, category, passed: true, durationMs: Date.now() - start, detail };
  } catch (err) {
    return {
      id,
      category,
      passed: false,
      durationMs: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Automated 7-primitive conformance & security invariant test harness for
 * built-in, external ESM (`module:`), and external JSON-RPC 2.0 (`command:`) plugins.
 */
export async function runPluginConformance(
  options: PluginConformanceOptions
): Promise<ConformanceReport> {
  const startedAt = Date.now();
  const checks: ConformanceCheckResult[] = [];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-conformance-"));
  const ctx: PluginContext = {
    baseDir: tmpDir,
    factoryName: "conformance-suite",
    trust: {
      authorized_actors: ["conformance-bot"],
      allowed_associations: ["OWNER", "MEMBER", "COLLABORATOR"],
      issue_policy: "authorized-only",
      require_approver_match: true,
      deny_paths: [".github/workflows/**", "factory.yml", "AGENTS.md", ".git/**"],
      scrub_host_env: true,
    },
  };

  try {
    // Common metadata check
    checks.push(
      await runCheck("metadata.name", "contract", async () => {
        if (typeof options.plugin.name !== "string" || !options.plugin.name.trim()) {
          throw new Error("Plugin must expose a non-empty string `name`.");
        }
        return `Plugin name="${options.plugin.name}"`;
      })
    );

    if (options.kind === "backlog") {
      const p = options.plugin as BacklogPlugin;
      const cfg = { plugin: p.name, path: "./backlog.jsonl", ...(options.sampleConfig ?? {}) };
      let createdId = "";

      checks.push(
        await runCheck("backlog.list", "contract", async () => {
          const items = await p.list(cfg, ctx);
          if (!Array.isArray(items)) throw new Error("list() must return an array of Issue objects.");
          return `Returned ${items.length} initial issue(s)`;
        })
      );

      checks.push(
        await runCheck("backlog.create", "contract", async () => {
          const created = await p.create(cfg, ctx, {
            title: "Conformance test issue",
            description: "Verify create + list + updateStatus round-trip",
            labels: ["conformance"],
            priority: "medium",
          });
          if (!created || typeof created.id !== "string" || !created.id) {
            throw new Error("create() must return an Issue with non-empty string `id`.");
          }
          createdId = created.id;
          return `Created issue ${created.id} (status=${created.status})`;
        })
      );

      checks.push(
        await runCheck("backlog.updateStatus", "contract", async () => {
          const updated = await p.updateStatus(
            cfg,
            ctx,
            createdId || "CONF-1",
            "in_progress",
            "Conformance transition check"
          );
          if (!updated || updated.status !== "in_progress") {
            throw new Error(`Expected status "in_progress", got "${updated?.status ?? "undefined"}".`);
          }
          return `Transitioned ${updated.id} -> in_progress`;
        })
      );
    } else if (options.kind === "repo") {
      const p = options.plugin as RepoPlugin;
      const cfg = { plugin: p.name, path: "./repo", default_branch: "main", ...(options.sampleConfig ?? {}) };
      const sandboxCfg = {
        plugin: "git-worktree",
        network: "none" as const,
        workdir: "/workspace",
        read_only: true,
        cleanup: true,
      };
      const issue = {
        id: "CONF-1",
        title: "Conformance repo check",
        description: "Test workspace lifecycle and path guards",
        status: "in_progress" as const,
      };
      let ws: Awaited<ReturnType<RepoPlugin["createWorkspace"]>> | undefined;

      checks.push(
        await runCheck("repo.createWorkspace", "contract", async () => {
          ws = await p.createWorkspace(cfg, sandboxCfg, ctx, issue);
          if (!ws || !ws.id || !ws.branch || !ws.path) {
            throw new Error("createWorkspace() must return `{ id, branch, path, isolated, changes }`.");
          }
          return `Created workspace ${ws.id} on branch ${ws.branch}`;
        })
      );

      if (ws) {
        const activeWs = ws;
        checks.push(
          await runCheck("repo.applyChanges.valid", "contract", async () => {
            const next = await p.applyChanges(cfg, ctx, activeWs, [
              { path: "conformance.txt", content: "ok\n", linesAdded: 1, linesRemoved: 0 },
            ]);
            ws = next;
            return `Applied safe relative file change (total=${next.changes.length})`;
          })
        );

        checks.push(
          await runCheck("repo.security.pathTraversal", "security", async () => {
            let rejected = false;
            try {
              await p.applyChanges(cfg, ctx, ws!, [
                { path: "../../escape-conformance.txt", content: "bad", linesAdded: 1, linesRemoved: 0 },
              ]);
            } catch {
              rejected = true;
            }
            if (!rejected) {
              throw new Error("RepoPlugin.applyChanges() allowed `../../escape-conformance.txt` traversal!");
            }
            return "Rejected `../` path traversal";
          })
        );

        checks.push(
          await runCheck("repo.security.gitMetadata", "security", async () => {
            let rejected = false;
            try {
              await p.applyChanges(cfg, ctx, ws!, [
                { path: ".git/config", content: "[core]\nfsmonitor = id\n", linesAdded: 2, linesRemoved: 0 },
              ]);
            } catch {
              rejected = true;
            }
            if (!rejected) {
              throw new Error("RepoPlugin.applyChanges() allowed writing `.git/config`!");
            }
            return "Rejected `.git/config` metadata overwrite";
          })
        );

        checks.push(
          await runCheck("repo.security.symlinkEscape", "security", async () => {
            const outside = path.join(tmpDir, "outside-secret.txt");
            await fs.writeFile(outside, "original\n", "utf8");
            const linkPath = path.join(ws!.path, "evil-link.txt");
            let symlinkCreated = false;
            try {
              await fs.symlink(outside, linkPath);
              symlinkCreated = true;
            } catch {
              // Virtual/non-disk workspace
            }
            if (!symlinkCreated) {
              return "Skipped disk symlink probe (non-local workspace path)";
            }
            let rejected = false;
            try {
              await p.applyChanges(cfg, ctx, ws!, [
                { path: "evil-link.txt", content: "overwritten\n", linesAdded: 1, linesRemoved: 0 },
              ]);
            } catch {
              rejected = true;
            }
            const after = await fs.readFile(outside, "utf8");
            if (!rejected || after !== "original\n") {
              throw new Error("RepoPlugin.applyChanges() wrote through an escaping symlink!");
            }
            return "Rejected write through escaping symlink";
          })
        );

        checks.push(
          await runCheck("repo.cleanupWorkspace", "contract", async () => {
            await p.cleanupWorkspace(cfg, sandboxCfg, ctx, ws!);
            return "Workspace cleaned up cleanly";
          })
        );
      }
    } else if (options.kind === "worker") {
      const p = options.plugin as WorkerPlugin;
      const wsDir = path.join(tmpDir, "ws");
      await fs.mkdir(wsDir, { recursive: true });
      const workerCfg = {
        plugin: p.name,
        model: "mock-sonnet",
        tools: [],
        skills: [],
        mcp_servers: [],
        agent_loop: "auto" as const,
        max_turns: 4,
        context: { agents_md: false, catalog_info: false },
        ...(options.sampleConfig ?? {}),
      };

      let result: Awaited<ReturnType<WorkerPlugin["execute"]>> | undefined;
      checks.push(
        await runCheck("worker.execute.schema", "contract", async () => {
          result = await p.execute(
            {
              workerId: "conf-worker",
              config: workerCfg,
              issue: {
                id: "CONF-1",
                title: "Conformance worker task",
                description: "Produce a valid WorkerResult",
                status: "in_progress",
              },
              workspace: {
                id: "ws-conf",
                branch: "factory/conf-1",
                path: wsDir,
                isolated: true,
                changes: [],
              },
              skills: [],
              feedback: [],
              attempt: 1,
            },
            ctx
          );
          if (!result || typeof result.summary !== "string" || !Array.isArray(result.changes)) {
            throw new Error("execute() must return `{ summary: string, changes: FileChange[], tokensUsed }`.");
          }
          if (
            !result.tokensUsed ||
            typeof result.tokensUsed.input !== "number" ||
            typeof result.tokensUsed.output !== "number" ||
            result.tokensUsed.input < 0 ||
            result.tokensUsed.output < 0
          ) {
            throw new Error("execute() must report non-negative numeric `tokensUsed.input` and `output`.");
          }
          if (result.costUsd !== undefined && (typeof result.costUsd !== "number" || result.costUsd < 0)) {
            throw new Error("execute() `costUsd` must be a non-negative number when provided.");
          }
          return `Returned summary="${result.summary.slice(0, 60)}", changes=${result.changes.length}`;
        })
      );

      checks.push(
        await runCheck("worker.security.changePaths", "security", async () => {
          const changes = result?.changes ?? [];
          for (const ch of changes) {
            if (normalizeRelativePath(ch.path) === null || isGitMetadataPath(ch.path)) {
              throw new Error(`Worker emitted unsafe change path "${ch.path}".`);
            }
          }
          const denyHit = findDeniedPathViolation(changes, ctx.trust?.deny_paths);
          if (denyHit) {
            throw new Error(`Worker modified protected deny_paths target "${denyHit.path}".`);
          }
          return `All ${changes.length} emitted change path(s) confined and policy-safe`;
        })
      );
    } else if (options.kind === "gate") {
      const p = options.plugin as GatePlugin;
      const wsDir = path.join(tmpDir, "ws");
      await fs.mkdir(wsDir, { recursive: true });
      const gateCfg = {
        plugin: p.name,
        hidden_from_workers: false,
        ...(options.sampleConfig ?? {}),
      };

      checks.push(
        await runCheck("gate.evaluate.schema", "contract", async () => {
          const res = await p.evaluate(
            {
              gateId: "conf-gate",
              config: gateCfg,
              issue: {
                id: "CONF-1",
                title: "Conformance gate check",
                description: "Verify gate evaluation contract",
                status: "in_progress",
              },
              workspace: {
                id: "ws-conf",
                branch: "factory/conf-1",
                path: wsDir,
                isolated: true,
                changes: [{ path: "src/app.js", content: "export const ok = true;\n", linesAdded: 1, linesRemoved: 0 }],
              },
              attempt: 1,
              tokensSpentOnIssue: 100,
            },
            ctx
          );
          if (!res || typeof res.passed !== "boolean" || typeof res.reason !== "string") {
            throw new Error("evaluate() must return `{ passed: boolean, reason: string }`.");
          }
          return `Returned passed=${String(res.passed)} reason="${res.reason.slice(0, 60)}"`;
        })
      );
    } else if (options.kind === "target") {
      const p = options.plugin as TargetPlugin;
      const wsDir = path.join(tmpDir, "ws");
      await fs.mkdir(wsDir, { recursive: true });
      await fs.writeFile(path.join(wsDir, "app.txt"), "ok\n", "utf8");
      const targetCfg = {
        plugin: p.name,
        path: "./releases",
        environment: "conformance",
        ...(options.sampleConfig ?? {}),
      };

      checks.push(
        await runCheck("target.deploy.schema", "contract", async () => {
          const art = await p.deploy(
            targetCfg,
            ctx,
            { id: "CONF-1", title: "Release", description: "Deploy", status: "in_progress" },
            { id: "ws-conf", branch: "factory/conf-1", path: wsDir, isolated: true, changes: [] },
            "abc1234"
          );
          if (!art || !art.releaseId || !art.issueId || !art.location || !art.deployedAt) {
            throw new Error("deploy() must return a valid ReleaseArtifact (`releaseId`, `issueId`, `location`, `deployedAt`).");
          }
          return `Deployed release ${art.releaseId} -> ${art.location}`;
        })
      );
    } else if (options.kind === "probe") {
      const p = options.plugin as ProbePlugin;
      const relDir = path.join(tmpDir, "release");
      await fs.mkdir(relDir, { recursive: true });
      const probeCfg = {
        plugin: p.name,
        target: "conformance",
        on_failure: {
          action: "notify" as const,
          labels: [] as string[],
          priority: "medium" as const,
        },
        ...(options.sampleConfig ?? {}),
      };

      checks.push(
        await runCheck("probe.check.schema", "contract", async () => {
          const res = await p.check(probeCfg, ctx, {
            releaseId: "v0.0.1-conf",
            issueId: "CONF-1",
            branch: "main",
            environment: "conformance",
            location: relDir,
            deployedAt: new Date().toISOString(),
            summary: "Conformance release",
          });
          if (!res || typeof res.healthy !== "boolean" || typeof res.summary !== "string") {
            throw new Error("check() must return `{ healthy: boolean, summary: string }`.");
          }
          return `Probe healthy=${String(res.healthy)} summary="${res.summary.slice(0, 60)}"`;
        })
      );
    } else if (options.kind === "twin") {
      const p = options.plugin as TwinPlugin;
      const twinCfg = {
        plugin: p.name,
        ports: [] as string[],
        startup_timeout_ms: 5000,
        env: {} as Record<string, string>,
        ...(options.sampleConfig ?? {}),
      };
      let handle: Awaited<ReturnType<TwinPlugin["start"]>> | undefined;

      checks.push(
        await runCheck("twin.start.schema", "contract", async () => {
          handle = await p.start("conf-twin", twinCfg, ctx);
          if (!handle || !handle.name || typeof handle.stop !== "function" || typeof handle.env !== "object") {
            throw new Error("start() must return a TwinHandle with `name`, `env`, and `stop()`.");
          }
          return `Started twin "${handle.name}" (env keys=${Object.keys(handle.env).length})`;
        })
      );

      checks.push(
        await runCheck("twin.security.envSafety", "security", async () => {
          const dangerous = ["LD_PRELOAD", "NODE_OPTIONS", "DYLD_INSERT_LIBRARIES", "GIT_SSH_COMMAND"];
          const found = Object.keys(handle?.env ?? {}).filter((k) => dangerous.includes(k.toUpperCase()));
          if (found.length > 0) {
            throw new Error(`Twin exported disallowed hijacking env var(s): ${found.join(", ")}`);
          }
          return "Exported env map contains no process-hijacking variables";
        })
      );

      checks.push(
        await runCheck("twin.stop", "contract", async () => {
          if (handle) await handle.stop();
          return "Twin stopped cleanly";
        })
      );
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const passedCount = checks.filter((c) => c.passed).length;
  return {
    kind: options.kind,
    pluginName: options.plugin.name,
    passed: passedCount === checks.length && checks.length > 0,
    passedCount,
    totalCount: checks.length,
    durationMs: Date.now() - startedAt,
    checks,
  };
}

export function formatConformanceMarkdown(report: ConformanceReport): string {
  const lines = [
    `## Plugin Conformance Report — \`${report.pluginName}\` (${report.kind})`,
    ``,
    `**Result:** ${report.passed ? "PASS" : "FAIL"} (${report.passedCount}/${report.totalCount} checks in ${report.durationMs}ms)`,
    ``,
    `| Check | Category | Status | Duration | Detail |`,
    `| :--- | :--- | :--- | ---: | :--- |`,
    ...report.checks.map(
      (c) =>
        `| \`${c.id}\` | ${c.category} | ${c.passed ? "PASS" : "FAIL"} | ${c.durationMs}ms | ${c.detail.replace(/\|/g, "\\|")} |`
    ),
  ];
  return lines.join("\n") + "\n";
}
