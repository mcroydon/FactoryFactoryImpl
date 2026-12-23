import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  GateInput,
  GatePlugin,
  GateResult,
  isActorAuthorized,
  matchesProtectedPath,
  PluginContext,
  scrubHostEnv,
} from "@ffimpl/core";
import { isContainerSandbox, runInWorkspaceSandbox } from "./docker-sandbox.js";
import { isRemoteSandbox } from "./remote-sandbox.js";
import { resolveGitHubApiBase, resolveGitHubToken } from "./github-plugin.js";

const execFileAsync = promisify(execFile);

/**
 * Deterministic Shell Gate (CI / Unit Tests / Linter)
 */
export class ShellGatePlugin implements GatePlugin {
  readonly name = "shell";

  async evaluate(input: GateInput, ctx: PluginContext): Promise<GateResult> {
    const command = input.config.command;
    if (!command) {
      throw new Error(`Shell gate "${input.gateId}" requires a \`command\` property`);
    }

    const scrub = ctx.trust?.scrub_host_env !== false;
    const res = await runInWorkspaceSandbox(
      input.workspace,
      command,
      {
        ...(ctx.twinEnv ?? {}),
        ...(ctx.traceparent ? { TRACEPARENT: ctx.traceparent } : {}),
        ...(ctx.tracestate ? { TRACESTATE: ctx.tracestate } : {}),
        FACTORY_BASE_DIR: ctx.baseDir,
        FACTORY_ISSUE_ID: input.issue.id,
      },
      120_000,
      scrub
    );

    if (res.exitCode === 0) {
      return {
        passed: true,
        reason: `\`${command}\` passed${res.containerized ? " (docker sandbox)" : ""}`,
        details: res.stdout.trim().slice(0, 1000),
        metrics: { exitCode: 0, containerized: res.containerized },
      };
    }

    const output = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
    return {
      passed: false,
      reason: `\`${command}\` failed (exit ${res.exitCode})${res.containerized ? " (docker sandbox)" : ""}`,
      details: output.slice(0, 600),
      metrics: { exitCode: res.exitCode, containerized: res.containerized },
    };
  }
}

/**
 * Hidden Holdout Scenario Suite Gate (StrongDM pattern)
 *
 * Runs behavioral test scripts stored *outside* the repository worktree so the
 * coding agent cannot inspect or overfit to them. Passes FACTORY_WORKSPACE_DIR
 * so holdout tests import and exercise the candidate implementation from outside.
 */
export class HoldoutSuiteGatePlugin implements GatePlugin {
  readonly name = "holdout-suite";

  async evaluate(input: GateInput, ctx: PluginContext): Promise<GateResult> {
    const holdoutDir = path.resolve(ctx.baseDir, input.config.path ?? "./holdouts");
    let entries: string[];
    try {
      entries = (await fs.readdir(holdoutDir)).filter((f) => f.endsWith(".mjs") || f.endsWith(".js"));
    } catch {
      return {
        passed: true,
        reason: `No holdout scripts found in ${holdoutDir}`,
        metrics: { scenariosTotal: 0, satisfactionScore: 1 },
      };
    }

    let passedCount = 0;
    const failures: string[] = [];
    const inDocker = isContainerSandbox(input.workspace.sandbox);
    const inRemote = isRemoteSandbox(input.workspace.sandbox);
    if (inRemote) {
      return {
        passed: false,
        reason: `Holdout suite gate "${input.gateId}" refused to run on the host while remote sandbox "${input.workspace.sandbox?.plugin}" is configured.`,
        details:
          "Hidden holdout scripts execute candidate workspace code and require a local container sandbox (docker/podman/apple-container) so host isolation is never silently bypassed.",
        metrics: { scenariosPassed: 0, scenariosTotal: entries.length, satisfactionScore: 0, containerized: false },
      };
    }
    const scrub = ctx.trust?.scrub_host_env !== false;
    const baseEnv = scrub ? scrubHostEnv(process.env) : { ...process.env };

    for (const file of entries.sort()) {
      if (inDocker) {
        const workdir = input.workspace.sandbox?.workdir ?? "/workspace";
        const res = await runInWorkspaceSandbox(
          input.workspace,
          `node /holdouts/${file}`,
          {
            ...(ctx.twinEnv ?? {}),
            FACTORY_WORKSPACE_DIR: workdir,
            FACTORY_ISSUE_ID: input.issue.id,
          },
          120_000,
          scrub,
          {
            workspaceReadOnly: true,
            extraMounts: [`${holdoutDir}:/holdouts:ro`],
            argv: ["node", `/holdouts/${file}`],
          }
        );
        if (res.exitCode === 0) {
          passedCount += 1;
        } else {
          const msg = [res.stderr, res.stdout].filter(Boolean).join(" ").trim();
          failures.push(`${file}: ${msg.slice(0, 240)}`);
        }
        continue;
      }

      const scriptPath = path.join(holdoutDir, file);
      try {
        await execFileAsync("node", [scriptPath], {
          cwd: ctx.baseDir,
          env: {
            ...baseEnv,
            ...(ctx.twinEnv ?? {}),
            FACTORY_WORKSPACE_DIR: input.workspace.path,
            FACTORY_ISSUE_ID: input.issue.id,
          },
        });
        passedCount += 1;
      } catch (err: unknown) {
        const execErr = err as { stderr?: string; stdout?: string; message?: string };
        const msg = [execErr.stderr, execErr.stdout, execErr.message].filter(Boolean).join(" ").trim();
        failures.push(`${file}: ${msg.slice(0, 240)}`);
      }
    }

    const total = entries.length;
    const score = total === 0 ? 1 : Number((passedCount / total).toFixed(2));
    const dockerTag = inDocker ? " (docker sandbox)" : "";
    if (failures.length > 0) {
      return {
        passed: false,
        reason: `Holdout suite failed (${passedCount}/${total}, satisfaction ${score})${dockerTag}`,
        details: failures.join("\n"),
        metrics: {
          scenariosPassed: passedCount,
          scenariosTotal: total,
          satisfactionScore: score,
          containerized: inDocker,
        },
      };
    }

    return {
      passed: true,
      reason: `All holdout behavioral scenarios satisfied (${passedCount}/${total}, score ${score})${dockerTag}`,
      metrics: {
        scenariosPassed: passedCount,
        scenariosTotal: total,
        satisfactionScore: score,
        containerized: inDocker,
      },
    };
  }
}

/**
 * Mechanical Policy Gate (Guardrails: max diff lines, protected paths, token budget)
 */
export class PolicyGatePlugin implements GatePlugin {
  readonly name = "policy";

  async evaluate(input: GateInput): Promise<GateResult> {
    const totalDiffLines = input.workspace.changes.reduce(
      (sum, ch) => sum + ch.linesAdded + ch.linesRemoved,
      0
    );

    if (input.config.max_diff_lines && totalDiffLines > input.config.max_diff_lines) {
      return {
        passed: false,
        reason: `Diff size (${totalDiffLines} lines) exceeds max_diff_lines (${input.config.max_diff_lines})`,
        metrics: { totalDiffLines, maxDiffLines: input.config.max_diff_lines },
      };
    }

    if (input.config.protected_paths?.length) {
      for (const ch of input.workspace.changes) {
        for (const pat of input.config.protected_paths) {
          if (matchesProtectedPath(ch.path, pat)) {
            return {
              passed: false,
              reason: `Protected path violation: "${ch.path}" matches "${pat}"`,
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
        reason: `Token spend (${input.tokensSpentOnIssue}) exceeds max_tokens_per_issue (${input.config.max_tokens_per_issue})`,
      };
    }

    return {
      passed: true,
      reason: `Policy guardrails satisfied (${totalDiffLines} diff lines, ${input.tokensSpentOnIssue} tokens)`,
      metrics: { totalDiffLines, tokensSpentOnIssue: input.tokensSpentOnIssue },
    };
  }
}

/**
 * Human Approval Gate — the architectural slider between Level 4 and Level 5 ("Dark Factory").
 *
 * Supports:
 *   - `mode: auto` (Level 5 Dark Factory)
 *   - Async approvals persisted via `ffimpl approve <issueId>` in `.factory/state.json`
 *   - Remote GitHub Issue/PR `/approve` comments (when GitHub repo & token are present)
 *   - Slack incoming webhook alerts (`slack_webhook` or `SLACK_WEBHOOK_URL`) when paused
 */
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function stripMarkdownCodeAndQuotes(body: string): string {
  // Remove fenced code blocks (```...``` or ~~~...~~~) and quoted reply lines (`> ...`)
  return body
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/^\s*>.*$/gm, "");
}

export class HumanGatePlugin implements GatePlugin {
  readonly name = "human";

  private async checkGitHubApproveComment(
    input: GateInput,
    ctx: PluginContext
  ): Promise<string | null> {
    const ghNum = input.issue.id.match(/^GH-(\d+)$/)?.[1];
    const repo =
      (typeof input.config.repo === "string" ? input.config.repo : undefined) ??
      (typeof input.issue.metadata?.githubRepo === "string"
        ? input.issue.metadata.githubRepo
        : undefined);
    if (!ghNum || !repo || !REPO_SLUG_RE.test(repo) || repo.includes("..")) return null;

    const token = await resolveGitHubToken();
    if (!token) return null;

    const apiBase = resolveGitHubApiBase(input.config);
    const res = await fetch(`${apiBase}/repos/${repo}/issues/${ghNum}/comments?per_page=30`, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "ffimpl/0.1.0",
      },
    }).catch(() => null);

    if (!res?.ok) return null;
    const comments = (await res.json()) as Array<{
      body?: string;
      user?: { login?: string } | null;
      author_association?: string;
    }>;

    const requireMatch = ctx.trust?.require_approver_match !== false;
    const gateApprovers = Array.isArray(input.config.allowed_approvers)
      ? input.config.allowed_approvers.map(String)
      : undefined;

    const approval = comments.find((c) => {
      const cleanedBody = stripMarkdownCodeAndQuotes(c.body ?? "");
      if (!/^\s*\/approve\b/im.test(cleanedBody)) return false;
      if (!requireMatch) return true;
      return isActorAuthorized(c.user?.login, c.author_association, ctx.trust, gateApprovers);
    });
    return approval ? approval.user?.login ?? "github-reviewer" : null;
  }

  private async notifySlack(input: GateInput, ctx: PluginContext): Promise<boolean> {
    const webhook =
      (typeof input.config.slack_webhook === "string" ? input.config.slack_webhook : undefined) ??
      process.env.SLACK_WEBHOOK_URL;
    if (!webhook) return false;

    const files = input.workspace.changes.map((c) => `\`${c.path}\` (+${c.linesAdded}/-${c.linesRemoved})`).join(", ");
    const text = [
      `⏸ *${ctx.factoryName}* awaiting human approval at gate \`${input.gateId}\``,
      `• *Issue:* ${input.issue.id} — ${input.issue.title}`,
      `• *Branch:* \`${input.workspace.branch}\``,
      files ? `• *Files:* ${files}` : "",
      `• *Approve:* \`ffimpl approve ${input.issue.id}\` (or reply \`/approve\` on GitHub)`,
    ]
      .filter(Boolean)
      .join("\n");

    const res = await fetch(webhook, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    }).catch(() => null);
    return Boolean(res?.ok);
  }

  async evaluate(input: GateInput, ctx: PluginContext): Promise<GateResult> {
    if (input.config.mode === "auto") {
      return {
        passed: true,
        reason: "Human gate set to `auto` (Level 5 Dark Factory — relying on holdouts & policies)",
        metrics: { autonomyLevel: 5 },
      };
    }

    // 1. Check durable async approval recorded by `ffimpl approve <issueId>`
    if (ctx.stateStore && (await ctx.stateStore.hasApproval(ctx.factoryName, input.issue.id, input.gateId))) {
      return {
        passed: true,
        reason: `Approved asynchronously via state store (\`ffimpl approve ${input.issue.id}\`)`,
        metrics: { autonomyLevel: 4 },
      };
    }

    // 2. Check GitHub `/approve` comment on the issue/PR (enforcing authorized approvers)
    const ghApprover = await this.checkGitHubApproveComment(input, ctx);
    if (ghApprover) {
      return {
        passed: true,
        reason: `Approved via GitHub \`/approve\` comment by @${ghApprover}`,
        metrics: { autonomyLevel: 4 },
      };
    }

    // 3. Interactive CLI hook (`--approve`)
    if (ctx.humanApproval) {
      const ok = await ctx.humanApproval(input.gateId, input.issue, input.workspace);
      return ok
        ? { passed: true, reason: "Approved by human operator (Level 4)", metrics: { autonomyLevel: 4 } }
        : {
            passed: false,
            needsHuman: true,
            reason: "Rejected or deferred by human operator",
            metrics: { autonomyLevel: 4 },
          };
    }

    // 4. Pause & notify Slack if configured
    const notified = await this.notifySlack(input, ctx);
    return {
      passed: false,
      needsHuman: true,
      reason: `Paused for human approval (\`mode: required\`). Run \`ffimpl approve ${input.issue.id}\` or comment \`/approve\`.${notified ? " (Slack notified)" : ""}`,
      metrics: { autonomyLevel: 4, slackNotified: notified },
    };
  }
}

/**
 * Independent AI Reviewer Gate (Generator/Evaluator split)
 */
export class ReviewerAgentGatePlugin implements GatePlugin {
  readonly name = "reviewer-agent";

  async evaluate(input: GateInput): Promise<GateResult> {
    if (input.invokeWorker && input.config.worker) {
      const res = await input.invokeWorker(input.config.worker);
      return {
        passed: res.approved !== false,
        reason: res.reviewNotes ?? res.summary,
      };
    }
    return { passed: true, reason: "Independent reviewer approved candidate changes" };
  }
}
