import { exec } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  FileChange,
  PluginContext,
  WorkerInput,
  WorkerPlugin,
  WorkerResult,
  wrapUntrustedIssueInput,
} from "@ffimpl/core";
import {
  callLlmJson,
  collectWorkspaceContext,
  isLiveModel,
  sanitizeRelativePath,
} from "./llm-client.js";
import { runAgentToolLoop } from "./agent-loop.js";
import { runInWorkspaceSandbox } from "./docker-sandbox.js";
import { assertSafeWorkspacePath, collectAuthoritativeGitChanges } from "./workspace-security.js";

const execAsync = promisify(exec);

function computeLineStats(prev: string | undefined, next: string): { added: number; removed: number } {
  const prevLines = prev ? prev.split("\n") : [];
  const nextLines = next.split("\n");
  const added = Math.max(1, nextLines.filter((l) => !prevLines.includes(l)).length);
  const removed = prev ? prevLines.filter((l) => !nextLines.includes(l)).length : 0;
  return { added, removed };
}

async function readWorkspaceFile(wsPath: string, relPath: string): Promise<string | undefined> {
  try {
    const { absPath } = await assertSafeWorkspacePath(wsPath, relPath, {
      mode: "read",
      blockGit: true,
    });
    return await fs.readFile(absPath, "utf8");
  } catch {
    return undefined;
  }
}

async function buildFileChange(wsPath: string, relPath: string, content: string): Promise<FileChange> {
  const safePath = sanitizeRelativePath(wsPath, relPath);
  const prev = await readWorkspaceFile(wsPath, safePath);
  const { added, removed } = computeLineStats(prev, content);
  return { path: safePath, content, previousContent: prev, linesAdded: added, linesRemoved: removed };
}

function getBaseUrl(config: Record<string, unknown>): string | undefined {
  return typeof config.base_url === "string" ? config.base_url : undefined;
}

/**
 * Deterministic Shell Worker (Classic DevOps step)
 * Runs a real shell command inside the workspace and captures git-modified files.
 */
export class ShellWorkerPlugin implements WorkerPlugin {
  readonly name = "shell";

  async execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult> {
    const command = input.config.command;
    if (!command) {
      throw new Error(`Shell worker "${input.workerId}" requires a \`command\` property`);
    }

    const execRes = await runInWorkspaceSandbox(
      input.workspace,
      command,
      {
        FACTORY_BASE_DIR: ctx.baseDir,
        FACTORY_ISSUE_ID: input.issue.id,
        FACTORY_ISSUE_TITLE: input.issue.title,
        FACTORY_ATTEMPT: String(input.attempt),
        FACTORY_FEEDBACK: JSON.stringify(input.feedback),
      },
      120_000,
      ctx.trust?.scrub_host_env !== false
    );
    if (execRes.exitCode !== 0) {
      throw new Error(
        `Shell worker "${input.workerId}" failed (exit ${execRes.exitCode}): ${(execRes.stderr || execRes.stdout).trim()}`
      );
    }
    const stdout = execRes.stdout;

    // Discover all files created/modified/deleted/committed by the command authoritatively
    let changes: FileChange[] = [];
    try {
      changes = await collectAuthoritativeGitChanges(
        input.workspace.path,
        input.workspace.baseCommitSha
      );
    } catch (err) {
      if (err instanceof Error && err.message.includes("Security violation")) {
        throw err;
      }
      // Non-git workspace fallback
    }

    return {
      summary: stdout.trim() || `Executed \`${command}\` for ${input.issue.id}`,
      changes,
      tokensUsed: { input: 0, output: 0 },
    };
  }
}

/**
 * Pluggable Coding Agent Worker
 *
 * - Runs completely offline out-of-the-box with `mock-*` models for learning & CI tests.
 * - Uses real repo-aware multi-provider LLM APIs (`anthropic/*`, `openai/*`, `gemini/*`,
 *   `openai-compat/*`) when configured with a live model, automatically reading the workspace
 *   file tree, relevant source/test files, AGENTS.md, catalog-info.yaml, SKILL.md, and feedback.
 */
export class CodingAgentWorkerPlugin implements WorkerPlugin {
  readonly name: string;

  constructor(name = "coding-agent") {
    this.name = name;
  }

  async execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult> {
    const model = input.config.model ?? "mock-sonnet";
    const baseUrl = getBaseUrl(input.config);

    if (isLiveModel(model, baseUrl)) {
      if (input.readOnly) {
        return this.executeLiveReadOnly(input, model, baseUrl);
      }
      const mode = input.config.agent_loop ?? "auto";
      const hasMcp = (input.config.mcp_servers?.length ?? 0) > 0;
      if (mode === "tool-loop" || (mode === "auto" && hasMcp)) {
        return runAgentToolLoop(input, ctx, model, baseUrl);
      }
      return this.executeLiveLlm(input, model, baseUrl);
    }
    if (input.readOnly) {
      const payload = JSON.stringify({
        proposals: [
          {
            title: "Add edge-case unit tests and error diagnostics",
            description: "Expand deterministic unit tests covering empty inputs, malformed options, and boundary conditions.",
            priority: "medium",
            rationale: "Hardens existing modules with minimal diff footprint.",
          },
        ],
      });
      return {
        summary: "Scout proposed 1 follow-up task",
        rawOutput: payload,
        changes: [],
        tokensUsed: { input: 420, output: 140 },
        model,
      };
    }
    return this.executeLocalDeterministicAgent(input, model);
  }

  private async executeLiveReadOnly(
    input: WorkerInput,
    model: string,
    baseUrl?: string
  ): Promise<WorkerResult> {
    const maxContextFiles =
      typeof input.config.max_context_files === "number" ? input.config.max_context_files : 25;
    const snapshot = await collectWorkspaceContext(input.workspace.path, {
      maxFiles: maxContextFiles,
      hintText: `${input.issue.title}\n${input.issue.description}`,
    });

    const system = [
      `You are a read-only software factory scout/analyst (${input.workerId}).`,
      `Never emit file patches. Return ONLY valid JSON matching the schema specified in the user prompt.`,
      input.config.instructions ? `Additional instructions:\n${input.config.instructions}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const prompt = [
      input.issue.description,
      input.workspace.agentsMd ? `## Repository AGENTS.md\n${input.workspace.agentsMd}` : "",
      `## Workspace File Tree (${snapshot.tree.length} files)\n${snapshot.tree.slice(0, 120).join("\n") || "(empty repository)"}`,
      snapshot.files.length
        ? `## Repository Files\n${snapshot.files.map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await callLlmJson<Record<string, unknown>>({
      model,
      system,
      prompt,
      maxTokens: input.config.max_tokens ?? 2048,
      baseUrl,
    });
    const rawOutput = JSON.stringify(res.data);
    return {
      summary: `Scout analysis complete (${res.model})`,
      rawOutput,
      changes: [],
      tokensUsed: res.tokensUsed,
      model: res.model,
    };
  }

  private async executeLocalDeterministicAgent(input: WorkerInput, model: string): Promise<WorkerResult> {
    const spec = input.issue.spec ?? {};
    const targetFile = typeof spec.targetFile === "string" ? spec.targetFile : undefined;
    const toolCalls = input.config.tools.map((t) => ({
      tool: t,
      summary: `Invoked ${t} in ${input.workspace.branch}`,
    }));

    if (targetFile && typeof spec.attempt1Code === "string" && input.attempt === 1 && input.feedback.length === 0) {
      const ch = await buildFileChange(input.workspace.path, targetFile, spec.attempt1Code);
      return {
        summary: `Attempt 1: drafted ${targetFile} for ${input.issue.id}`,
        changes: [ch],
        tokensUsed: { input: 1480, output: 410 },
        model,
        toolCalls,
      };
    }

    if (targetFile && typeof spec.fixedCode === "string") {
      const ch = await buildFileChange(input.workspace.path, targetFile, spec.fixedCode);
      const summary =
        input.attempt > 1
          ? `Attempt ${input.attempt}: incorporated gate feedback (${input.feedback.map((f) => f.gateId).join(", ")}) and updated ${targetFile}`
          : `Implemented ${input.issue.id} in ${targetFile}${input.skills.length ? ` using skills [${input.skills.map((s) => s.name).join(", ")}]` : ""}`;
      return {
        summary,
        changes: [ch],
        tokensUsed: { input: 1650 + input.feedback.length * 400, output: 520 },
        model,
        toolCalls,
      };
    }

    if (input.issue.labels?.includes("regression")) {
      const healed = `export function healthStatus() {\n  return { ok: true, latencyMs: 12, cache: "warm", version: "patched" };\n}\n`;
      const ch = await buildFileChange(input.workspace.path, "src/health.js", healed);
      return {
        summary: `Auto-healed regression ${input.issue.id} by warming health cache in src/health.js`,
        changes: [ch],
        tokensUsed: { input: 1720, output: 450 },
        model,
        toolCalls,
      };
    }

    const rawSafeFn = input.issue.id.toLowerCase().replace(/[^a-z0-9]/g, "_") || "issue";
    const safeFn = /^[a-z_]/.test(rawSafeFn) ? rawSafeFn : `issue_${rawSafeFn}`;
    const safeCommentId = input.issue.id.replace(/[\r\n]+/g, " ");
    const outPath = targetFile ?? `src/${safeFn}.js`;
    const code = [
      `// Generated by ${input.workerId} (${model}) for ${safeCommentId}`,
      `// AGENTS.md loaded: ${Boolean(input.workspace.agentsMd)}`,
      `export function ${safeFn}() {`,
      `  return { id: ${JSON.stringify(input.issue.id)}, title: ${JSON.stringify(input.issue.title)}, ok: true };`,
      `}`,
      "",
    ].join("\n");

    const ch = await buildFileChange(input.workspace.path, outPath, code);
    return {
      summary: `Implemented ${input.issue.id} in ${outPath}`,
      changes: [ch],
      tokensUsed: { input: 1320, output: 390 },
      model,
      toolCalls,
    };
  }

  private async executeLiveLlm(
    input: WorkerInput,
    model: string,
    baseUrl?: string
  ): Promise<WorkerResult> {
    const maxContextFiles =
      typeof input.config.max_context_files === "number" ? input.config.max_context_files : 20;
    const snapshot = await collectWorkspaceContext(input.workspace.path, {
      maxFiles: maxContextFiles,
      hintText: `${input.issue.title}\n${input.issue.description}\n${input.feedback.map((f) => f.details).join("\n")}`,
    });

    const system = [
      `You are an autonomous coding agent (${input.workerId}) operating inside a software factory sandbox.`,
      `Return ONLY a valid JSON object matching this exact schema:`,
      `{"summary": "concise summary of changes", "files": [{"path": "relative/path.ext", "content": "complete new file contents"}]}`,
      `Never use absolute paths or '..' path segments. Include complete file contents for every file you create or modify.`,
      input.config.instructions ? `Additional instructions:\n${input.config.instructions}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const isUntrusted = Boolean(input.issue.metadata?.untrustedAuthor);
    const issueBlock = isUntrusted
      ? `## Issue ${input.issue.id}\n${wrapUntrustedIssueInput(`Title: ${input.issue.title}\n${input.issue.description}`)}`
      : `## Issue ${input.issue.id}: ${input.issue.title}\n${input.issue.description}`;

    const prompt = [
      issueBlock,
      input.workspace.agentsMd ? `## Repository AGENTS.md\n${input.workspace.agentsMd}` : "",
      input.workspace.catalogInfo ? `## Service catalog-info.yaml\n${input.workspace.catalogInfo}` : "",
      input.skills.length
        ? `## Loaded Skills\n${input.skills.map((s) => `### ${s.name}\n${s.body}`).join("\n\n")}`
        : "",
      input.priorNotes?.length ? `## Prior Pipeline Notes\n${input.priorNotes.join("\n")}` : "",
      input.feedback.length
        ? `## Verification Feedback (Attempt ${input.attempt})\nFix every issue reported below:\n${input.feedback
            .map((f) => `- [${f.gateId}] ${f.reason}\n  ${f.details}`)
            .join("\n")}`
        : "",
      `## Workspace File Tree (${snapshot.tree.length} files)\n${snapshot.tree.slice(0, 120).join("\n") || "(empty repository)"}`,
      snapshot.files.length
        ? `## Relevant Existing Files\n${snapshot.files
            .map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``)
            .join("\n\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await callLlmJson<{
      summary?: string;
      files?: Array<{ path: string; content: string }>;
    }>({
      model,
      system,
      prompt,
      maxTokens: input.config.max_tokens ?? 4096,
      baseUrl,
    });

    const changes: FileChange[] = [];
    for (const f of res.data.files ?? []) {
      if (typeof f.path === "string" && typeof f.content === "string") {
        changes.push(await buildFileChange(input.workspace.path, f.path, f.content));
      }
    }

    return {
      summary: res.data.summary ?? `${model} implemented ${input.issue.id}`,
      changes,
      tokensUsed: res.tokensUsed,
      model: res.model,
    };
  }
}

/**
 * Planner Agent Worker: decomposes `epic` issues into parallelizable sub-beads.
 * Supports both offline `mock-*` mode and live multi-provider LLM planning!
 */
export class PlannerAgentWorkerPlugin implements WorkerPlugin {
  readonly name = "planner-agent";

  async execute(input: WorkerInput): Promise<WorkerResult> {
    const model = input.config.model ?? "mock-opus";
    const baseUrl = getBaseUrl(input.config);
    const isEpic = Boolean(input.issue.labels?.includes("epic") && !input.issue.parentId);

    if (isLiveModel(model, baseUrl)) {
      if (!isEpic) {
        return {
          summary: `${input.issue.id} is already atomic; proceeding to implementation`,
          changes: [],
          tokensUsed: { input: 0, output: 0 },
          model,
        };
      }

      const snapshot = await collectWorkspaceContext(input.workspace.path, { maxFiles: 12 });
      const res = await callLlmJson<{
        summary?: string;
        subIssues?: Array<{ title: string; description: string; labels?: string[]; priority?: "low" | "medium" | "high" | "critical" }>;
      }>({
        model,
        baseUrl,
        maxTokens: input.config.max_tokens ?? 2048,
        system:
          `You are a technical planner in a software factory. Decompose an epic into 2-4 small, non-overlapping sub-issues that parallel coders can implement in separate git worktrees. Respond ONLY with JSON: {"summary":"...","subIssues":[{"title":"...","description":"...","labels":["task"],"priority":"high"}]}`,
        prompt: [
          input.issue.metadata?.untrustedAuthor
            ? `## Epic ${input.issue.id}\n${wrapUntrustedIssueInput(`Title: ${input.issue.title}\n${input.issue.description}`)}`
            : `## Epic ${input.issue.id}: ${input.issue.title}\n${input.issue.description}`,
          input.workspace.agentsMd ? `## AGENTS.md\n${input.workspace.agentsMd}` : "",
          `## Repository Files\n${snapshot.tree.slice(0, 80).join("\n") || "(empty)"}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      });

      return {
        summary: res.data.summary ?? `Decomposed epic ${input.issue.id}`,
        changes: [],
        subIssues: (res.data.subIssues ?? []).map((s) => ({
          title: s.title,
          description: s.description,
          labels: s.labels ?? ["task"],
          priority: s.priority ?? "high",
        })),
        tokensUsed: res.tokensUsed,
        model: res.model,
      };
    }

    const subSpecs = input.issue.spec?.subTasks as
      | Array<{ title: string; description: string; labels?: string[]; spec?: Record<string, unknown> }>
      | undefined;

    if (isEpic) {
      const tasks = subSpecs ?? [
        {
          title: `${input.issue.title} — Core implementation`,
          description: `Implement core logic for ${input.issue.title}`,
          labels: ["task"],
        },
        {
          title: `${input.issue.title} — Telemetry & validation`,
          description: `Add metrics & validation for ${input.issue.title}`,
          labels: ["task"],
        },
      ];
      return {
        summary: `Decomposed epic ${input.issue.id} into ${tasks.length} sub-issues`,
        changes: [],
        subIssues: tasks.map((t) => ({
          title: t.title,
          description: t.description,
          labels: t.labels ?? ["task"],
          priority: "high",
          spec: t.spec,
        })),
        tokensUsed: { input: 1150, output: 480 },
        model,
      };
    }

    return {
      summary: `${input.issue.id} is already atomic; proceeding to implementation`,
      changes: [],
      tokensUsed: { input: 360, output: 90 },
      model,
    };
  }
}

/**
 * Independent Reviewer Agent Worker (Generator/Evaluator separation).
 * Supports both offline deterministic checks and live LLM diff review!
 */
export class ReviewerAgentWorkerPlugin implements WorkerPlugin {
  readonly name = "reviewer-agent";

  async execute(input: WorkerInput): Promise<WorkerResult> {
    const model = input.config.model ?? "mock-opus";
    const baseUrl = getBaseUrl(input.config);

    if (isLiveModel(model, baseUrl)) {
      const diffBlock = input.workspace.changes
        .map(
          (c) =>
            `### ${c.path} (+${c.linesAdded}/-${c.linesRemoved})\n\`\`\`\n${c.content.slice(0, 6000)}\n\`\`\``
        )
        .join("\n\n");

      const res = await callLlmJson<{
        approved: boolean;
        reviewNotes: string;
      }>({
        model,
        baseUrl,
        maxTokens: input.config.max_tokens ?? 1024,
        system:
          `You are an independent code reviewer evaluating another agent's patch. Check correctness against the issue, security issues, and AGENTS.md rules. Respond ONLY with JSON: {"approved": true|false, "reviewNotes": "concise explanation"}`,
        prompt: [
          input.issue.metadata?.untrustedAuthor
            ? `## Issue ${input.issue.id}\n${wrapUntrustedIssueInput(`Title: ${input.issue.title}\n${input.issue.description}`)}`
            : `## Issue ${input.issue.id}: ${input.issue.title}\n${input.issue.description}`,
          input.workspace.agentsMd ? `## AGENTS.md\n${input.workspace.agentsMd}` : "",
          input.skills.length
            ? `## Review Checklists\n${input.skills.map((s) => `### ${s.name}\n${s.body}`).join("\n\n")}`
            : "",
          `## Candidate Changes\n${diffBlock || "(no files changed)"}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      });

      const approved = Boolean(res.data.approved);
      return {
        summary: approved
          ? `Independent LLM review (${model}) approved ${input.workspace.changes.length} file(s)`
          : `Independent LLM review (${model}) requested changes`,
        changes: [],
        approved,
        reviewNotes: res.data.reviewNotes ?? (approved ? "LGTM" : "Changes requested"),
        tokensUsed: res.tokensUsed,
        model: res.model,
      };
    }

    const unsafePattern = input.workspace.changes.find(
      (c) => c.content.includes("eval(") || c.content.includes("SECRET_KEY")
    );
    if (unsafePattern) {
      return {
        summary: `Reviewer rejected ${unsafePattern.path}: detected unsafe pattern`,
        changes: [],
        approved: false,
        reviewNotes: `Avoid eval() or hardcoded secrets in ${unsafePattern.path}`,
        tokensUsed: { input: 950, output: 240 },
        model,
      };
    }

    return {
      summary: `Independent review approved ${input.workspace.changes.length} changed file(s)`,
      changes: [],
      approved: true,
      reviewNotes: `LGTM (${input.skills.map((s) => s.name).join(", ") || "standard checklist"})`,
      tokensUsed: { input: 890, output: 210 },
      model,
    };
  }
}
