import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  FileChange,
  PluginContext,
  SandboxConfig,
  scrubHostEnv,
  WorkerInput,
  WorkerPlugin,
  WorkerResult,
  wrapUntrustedIssueInput,
} from "@ffimpl/core";
import { isContainerSandbox, runInWorkspaceSandbox } from "./docker-sandbox.js";
import {
  buildUnixSocketBridgeArgv,
  LlmProxyHandle,
  ProxyProvider,
  startHostLlmProxy,
} from "./llm-proxy.js";
import { AcpPresetName, AcpWorkerPlugin } from "./acp-worker.js";
import { collectAuthoritativeGitChanges } from "./workspace-security.js";

const execFileAsync = promisify(execFile);

export type CliAgentPreset = "claude-code" | "codex" | "gemini-cli" | "pi" | "command-agent";

export function buildAgentPrompt(input: WorkerInput): string {
  if (input.readOnly) {
    const roSections: string[] = [
      `You are operating in READ-ONLY analysis mode inside a software factory workspace (${input.workspace.branch}).`,
      input.issue.description,
    ];
    if (input.workspace.agentsMd) {
      roSections.push(`Repository AGENTS.md:\n${input.workspace.agentsMd}`);
    }
    if (input.workspace.catalogInfo) {
      roSections.push(`Service catalog-info.yaml:\n${input.workspace.catalogInfo}`);
    }
    roSections.push("Do NOT edit, write, or delete any files. Do NOT run shell commands. Return ONLY the requested JSON output.");
    return roSections.join("\n\n");
  }

  const isUntrusted = Boolean(input.issue.metadata?.untrustedAuthor);
  const taskBlock = isUntrusted
    ? `Task ${input.issue.id}:\n${wrapUntrustedIssueInput(`Title: ${input.issue.title}\n${input.issue.description}`)}`
    : `Task ${input.issue.id}: ${input.issue.title}\n\n${input.issue.description}`;

  const sections: string[] = [
    `You are operating inside a software factory workspace (${input.workspace.branch}).`,
    taskBlock,
  ];

  if (input.workspace.agentsMd) {
    sections.push(`Repository AGENTS.md:\n${input.workspace.agentsMd}`);
  }
  if (input.workspace.catalogInfo) {
    sections.push(`Service catalog-info.yaml:\n${input.workspace.catalogInfo}`);
  }
  if (input.skills.length > 0) {
    sections.push(
      `Attached Skills:\n${input.skills.map((s) => `## ${s.name}\n${s.body}`).join("\n\n")}`
    );
  }
  if (input.feedback.length > 0) {
    sections.push(
      `Previous Verification Feedback (Attempt ${input.attempt}):\n${input.feedback
        .map((f) => `- [${f.gateId}] ${f.reason}\n  ${f.details}`)
        .join("\n")}`
    );
  }
  sections.push(
    "Edit files directly in this working directory to satisfy the task. Do not modify files outside this repo."
  );

  return sections.join("\n\n");
}

const MAX_CLI_OUTPUT_BYTES = 16 * 1024 * 1024;

async function runProcess(
  cmd: string,
  args: string[],
  cwd: string,
  options: { stdin?: string; env?: NodeJS.ProcessEnv; shell?: boolean; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: options.env ?? process.env,
      shell: Boolean(options.shell),
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.on("error", () => {
      // Prevent unhandled EPIPE if child exits before stdin write finishes
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const killChild = () => {
      try {
        child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (!child.killed && child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, 1500);
        killTimer.unref?.();
      } catch {
        // ignore
      }
    };

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChild();
        const tail = (stderr || stdout).trim().slice(-400);
        reject(
          new Error(
            `CLI agent timed out after ${options.timeoutMs}ms${tail ? ` — last output: ${tail}` : ""}`
          )
        );
      }, options.timeoutMs);
    }

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_CLI_OUTPUT_BYTES) {
        stdout += d.toString("utf8").slice(0, MAX_CLI_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CLI_OUTPUT_BYTES) {
        stderr += d.toString("utf8").slice(0, MAX_CLI_OUTPUT_BYTES - stderr.length);
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

export async function collectGitChanges(
  workspaceDir: string,
  baseCommitSha?: string
): Promise<FileChange[]> {
  return collectAuthoritativeGitChanges(workspaceDir, baseCommitSha);
}

export const DEFAULT_CLAUDE_ALLOWED_TOOLS = "Read,Edit,Write,MultiEdit,Glob,Grep";
export const DEFAULT_CLAUDE_READONLY_TOOLS = "Read,Glob,Grep";
export const DEFAULT_PI_ALLOWED_TOOLS = "read,edit,write,grep,find,ls";
export const DEFAULT_PI_READONLY_TOOLS = "read,grep,find,ls";

export interface PiJsonlParseResult {
  text?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  error?: string;
  parsedAny: boolean;
}

/**
 * Parses `pi --mode json` strict LF-delimited JSONL output, extracting the final assistant
 * text (from `message_end` or `agent_end`), token usage, and exact reported USD cost (`usage.cost.total`).
 */
export function parsePiJsonlOutput(stdout: string): PiJsonlParseResult {
  let lastAssistantText: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let costTotal = 0;
  let sawCost = false;
  let error: string | undefined;
  let parsedAny = false;
  let sawMessageEndAssistant = false;
  let agentEndFallbackText: string | undefined;

  const extractText = (content: unknown): string | undefined => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return undefined;
    const parts = content
      .filter((c): c is { type?: string; text?: string } => Boolean(c && typeof c === "object"))
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text!);
    return parts.length > 0 ? parts.join("\n") : undefined;
  };

  const extractUsage = (usage: unknown): { input: number; output: number; cost?: number } => {
    if (!usage || typeof usage !== "object") return { input: 0, output: 0 };
    const u = usage as Record<string, unknown>;
    const inp = Math.max(0, Number(u.input ?? u.input_tokens ?? 0) || 0);
    const out = Math.max(0, Number(u.output ?? u.output_tokens ?? 0) || 0);
    let cost: number | undefined;
    if (u.cost && typeof u.cost === "object" && typeof (u.cost as Record<string, unknown>).total === "number") {
      cost = Math.max(0, Number((u.cost as Record<string, unknown>).total));
    } else if (typeof u.cost_usd === "number") {
      cost = Math.max(0, u.cost_usd);
    } else if (typeof u.total_cost_usd === "number") {
      cost = Math.max(0, u.total_cost_usd);
    }
    return { input: inp, output: out, cost };
  };

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    parsedAny = true;

    if (ev.type === "message_end" && ev.message && typeof ev.message === "object") {
      const msg = ev.message as Record<string, unknown>;
      if (msg.role === "assistant") {
        sawMessageEndAssistant = true;
        const txt = extractText(msg.content);
        if (txt !== undefined) lastAssistantText = txt;
        const u = extractUsage(msg.usage);
        inputTokens += u.input;
        outputTokens += u.output;
        if (u.cost !== undefined && Number.isFinite(u.cost)) {
          costTotal += u.cost;
          sawCost = true;
        }
        if (msg.stopReason === "error" || typeof msg.errorMessage === "string") {
          error = String(msg.errorMessage ?? txt ?? "pi assistant turn ended with stopReason=error").slice(0, 400);
        }
      }
    } else if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
      for (const m of ev.messages) {
        if (!m || typeof m !== "object") continue;
        const msg = m as Record<string, unknown>;
        if (msg.role !== "assistant") continue;
        const txt = extractText(msg.content);
        if (txt !== undefined) agentEndFallbackText = txt;
        if (!sawMessageEndAssistant) {
          const u = extractUsage(msg.usage);
          inputTokens += u.input;
          outputTokens += u.output;
          if (u.cost !== undefined && Number.isFinite(u.cost)) {
            costTotal += u.cost;
            sawCost = true;
          }
        }
        if (!error && (msg.stopReason === "error" || typeof msg.errorMessage === "string")) {
          error = String(msg.errorMessage ?? txt ?? "pi agent ended with stopReason=error").slice(0, 400);
        }
      }
    } else if (ev.type === "error") {
      error = String(ev.error ?? ev.message ?? "pi emitted error event").slice(0, 400);
    }
  }

  return {
    text: lastAssistantText ?? agentEndFallbackText,
    inputTokens,
    outputTokens,
    ...(sawCost ? { costUsd: Number(costTotal.toFixed(6)) } : {}),
    error,
    parsedAny,
  };
}

export interface ClaudeJsonParseResult {
  text?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  model?: string;
  error?: string;
  permissionDenials: string[];
  parsedAny: boolean;
}

/**
 * Parses single-object JSON output from Claude Code (`--output-format json`) or compatible CLI agents,
 * extracting exact reported `total_cost_usd` / `modelUsage`, token usage, and `permission_denials`.
 */
export function parseClaudeJsonOutput(stdout: string): ClaudeJsonParseResult {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      is_error?: boolean;
      result?: string;
      summary?: string;
      total_cost_usd?: number;
      cost_usd?: number;
      permission_denials?: Array<{ tool_name?: string }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      modelUsage?: Record<
        string,
        {
          inputTokens?: number;
          outputTokens?: number;
          cacheReadInputTokens?: number;
          cacheCreationInputTokens?: number;
          costUSD?: number;
        }
      >;
    };

    const text = parsed.result ?? parsed.summary;
    let inputTokens =
      (parsed.usage?.input_tokens ?? 0) +
      (parsed.usage?.cache_read_input_tokens ?? 0) +
      (parsed.usage?.cache_creation_input_tokens ?? 0);
    let outputTokens = parsed.usage?.output_tokens ?? 0;
    let costUsd: number | undefined =
      typeof parsed.total_cost_usd === "number" && Number.isFinite(parsed.total_cost_usd)
        ? parsed.total_cost_usd
        : typeof parsed.cost_usd === "number" && Number.isFinite(parsed.cost_usd)
          ? parsed.cost_usd
          : undefined;
    let model: string | undefined;

    if (parsed.modelUsage && typeof parsed.modelUsage === "object") {
      const entries = Object.entries(parsed.modelUsage);
      if (entries.length > 0) {
        model = entries[0][0];
        let muCost = 0;
        let sawMuCost = false;
        let muIn = 0;
        let muOut = 0;
        for (const [, m] of entries) {
          muIn += (m.inputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0);
          muOut += m.outputTokens ?? 0;
          if (typeof m.costUSD === "number" && Number.isFinite(m.costUSD)) {
            muCost += m.costUSD;
            sawMuCost = true;
          }
        }
        if (inputTokens === 0 && muIn > 0) inputTokens = muIn;
        if (outputTokens === 0 && muOut > 0) outputTokens = muOut;
        if (costUsd === undefined && sawMuCost) costUsd = Number(muCost.toFixed(6));
      }
    }

    const permissionDenials = Array.isArray(parsed.permission_denials)
      ? parsed.permission_denials.map((d) => d.tool_name ?? "unknown")
      : [];

    return {
      text,
      inputTokens: Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0),
      outputTokens: Math.max(0, Number.isFinite(outputTokens) ? outputTokens : 0),
      ...(costUsd !== undefined ? { costUsd: Math.max(0, Number(costUsd.toFixed(6))) } : {}),
      model,
      error: parsed.is_error
        ? (text ?? "CLI agent reported is_error=true").slice(0, 400)
        : undefined,
      permissionDenials,
      parsedAny: true,
    };
  } catch {
    return { inputTokens: 0, outputTokens: 0, permissionDenials: [], parsedAny: false };
  }
}

function hasAnyFlag(args: string[], names: string[]): boolean {
  return args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
}

function stripFlags(args: string[], valueFlags: string[], boolFlags: string[] = []): string[] {
  const valSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (boolSet.has(a)) continue;
    if (valSet.has(a)) {
      i += 1; // skip flag value
      continue;
    }
    if ([...valSet, ...boolSet].some((f) => a.startsWith(`${f}=`))) {
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Builds the headless command & argument vector for CLI coding agent presets,
 * supplying non-interactive edit permissions by default unless overridden via `config.args`.
 * When `options.readOnly` is true (e.g. `ffimpl scout`), mutating/bypass flags in `config.args`
 * are stripped and read-only tool/sandbox flags are placed AFTER `extraArgs`.
 */
export function buildCliAgentCommand(
  preset: CliAgentPreset,
  prompt: string,
  config: { command?: string; model?: string; provider?: unknown; args?: unknown },
  options: { readOnly?: boolean } = {}
): { bin: string; args: string[]; shell?: boolean; stdin?: string } {
  const extraArgs = Array.isArray(config.args) ? config.args.map(String) : [];
  const readOnly = Boolean(options.readOnly);

  if (preset === "claude-code") {
    const bin = typeof config.command === "string" ? config.command : "claude";
    const args = ["-p", "--output-format", "json"];
    if (readOnly) {
      const safeExtra = stripFlags(
        extraArgs,
        ["--allowedTools", "--allowed-tools", "--tools", "--permission-mode", "--permission-prompts"],
        ["--dangerously-skip-permissions"]
      );
      if (!hasAnyFlag(safeExtra, ["--no-session-persistence", "--resume", "-r", "--continue", "-c"])) {
        args.push("--no-session-persistence");
      }
      if (config.model) args.push("--model", config.model);
      args.push(
        ...safeExtra,
        "--restricted",
        "--permission-prompts",
        "none",
        "--allowedTools",
        DEFAULT_CLAUDE_READONLY_TOOLS,
        "--",
        prompt
      );
      return { bin, args };
    }

    const skipPerms = hasAnyFlag(extraArgs, ["--dangerously-skip-permissions"]);
    const hasCustomTools = hasAnyFlag(extraArgs, ["--allowedTools", "--allowed-tools", "--tools"]);
    if (!skipPerms && !hasCustomTools && !hasAnyFlag(extraArgs, ["--restricted"])) {
      // Confines file tools strictly to the isolated worktree and disables Bash/WebFetch natively
      args.push("--restricted");
    }
    if (!skipPerms && !hasAnyFlag(extraArgs, ["--permission-mode"])) {
      args.push("--permission-mode", "acceptEdits");
    }
    if (!skipPerms && !hasAnyFlag(extraArgs, ["--permission-prompts"])) {
      // Never hang waiting for an interactive permission prompt in headless mode
      args.push("--permission-prompts", "none");
    }
    if (!skipPerms && !hasCustomTools) {
      args.push("--allowedTools", DEFAULT_CLAUDE_ALLOWED_TOOLS);
    }
    if (!hasAnyFlag(extraArgs, ["--no-session-persistence", "--resume", "-r", "--continue", "-c"])) {
      args.push("--no-session-persistence");
    }
    if (config.model) args.push("--model", config.model);
    args.push(...extraArgs, "--", prompt);
    return { bin, args };
  }

  if (preset === "codex") {
    const bin = typeof config.command === "string" ? config.command : "codex";
    const args = ["exec"];
    if (readOnly) {
      const safeExtra = stripFlags(
        extraArgs,
        ["--sandbox", "-s"],
        ["--full-auto", "--dangerously-bypass-approvals-and-sandbox"]
      );
      if (config.model) args.push("-m", config.model);
      args.push(...safeExtra, "--sandbox", "read-only", prompt);
      return { bin, args };
    }
    if (
      !hasAnyFlag(extraArgs, [
        "--full-auto",
        "--sandbox",
        "-s",
        "--dangerously-bypass-approvals-and-sandbox",
      ])
    ) {
      args.push("--full-auto");
    }
    if (config.model) args.push("-m", config.model);
    args.push(...extraArgs, prompt);
    return { bin, args };
  }

  if (preset === "gemini-cli") {
    const bin = typeof config.command === "string" ? config.command : "gemini";
    const args = ["-p", prompt];
    if (readOnly) {
      const safeExtra = stripFlags(extraArgs, ["--approval-mode"], ["-y", "--yolo"]);
      if (config.model) args.push("-m", config.model);
      args.push(...safeExtra, "--approval-mode", "plan");
      return { bin, args };
    }
    if (!hasAnyFlag(extraArgs, ["--approval-mode", "-y", "--yolo"])) {
      args.push("--approval-mode", "auto_edit");
    }
    if (config.model) args.push("-m", config.model);
    args.push(...extraArgs);
    return { bin, args };
  }

  if (preset === "pi") {
    const bin = typeof config.command === "string" ? config.command : "pi";
    const args: string[] = [];
    if (readOnly) {
      const safeExtra = stripFlags(extraArgs, ["--tools"], ["--no-tools"]);
      if (!hasAnyFlag(safeExtra, ["--mode"])) {
        args.push("--mode", "json");
      }
      if (!hasAnyFlag(safeExtra, ["--no-session", "--session", "--continue", "-c", "--resume", "-r"])) {
        args.push("--no-session");
      }
      if (typeof config.provider === "string" && config.provider.trim() && !hasAnyFlag(safeExtra, ["--provider"])) {
        args.push("--provider", config.provider.trim());
      }
      if (config.model && !hasAnyFlag(safeExtra, ["--model"])) {
        args.push("--model", config.model);
      }
      args.push(...safeExtra, "--tools", DEFAULT_PI_READONLY_TOOLS, "-p", prompt);
      return { bin, args };
    }
    if (!hasAnyFlag(extraArgs, ["--mode"])) {
      args.push("--mode", "json");
    }
    if (!hasAnyFlag(extraArgs, ["--no-session", "--session", "--continue", "-c", "--resume", "-r"])) {
      args.push("--no-session");
    }
    if (!hasAnyFlag(extraArgs, ["--tools", "--no-tools"])) {
      // Omit `bash` by default on host (mirrors claude-code); override via `args: ["--tools", "read,edit,write,bash"]`
      args.push("--tools", DEFAULT_PI_ALLOWED_TOOLS);
    }
    if (typeof config.provider === "string" && config.provider.trim() && !hasAnyFlag(extraArgs, ["--provider"])) {
      args.push("--provider", config.provider.trim());
    }
    if (config.model && !hasAnyFlag(extraArgs, ["--model"])) {
      args.push("--model", config.model);
    }
    args.push(...extraArgs, "-p", prompt);
    return { bin, args };
  }

  const command = config.command;
  if (!command) {
    throw new Error(`Worker (command-agent) requires \`command\``);
  }
  return { bin: command, args: [], shell: true, stdin: prompt };
}

/**
 * Determines whether a CLI coding worker should execute inside the Docker sandbox.
 *  - Always false if `sandbox.plugin !== "docker"` or `sandbox.containerize_workers === false`.
 *  - True for `command-agent` (uses `sandbox.agent_image ?? sandbox.image`, `--network none`).
 *  - True for `claude-code`, `codex`, `gemini-cli` when `sandbox.agent_image` is set or
 *    `sandbox.containerize_workers === true` (routed through the host-side LLM egress proxy).
 */
export function shouldContainerizeCliWorker(
  preset: CliAgentPreset,
  sandbox?: SandboxConfig
): boolean {
  if (!sandbox || !isContainerSandbox(sandbox)) return false;
  if (sandbox.containerize_workers === false) return false;
  if (preset === "command-agent") return true;
  return Boolean(sandbox.agent_image) || sandbox.containerize_workers === true;
}

function presetToProxyProvider(
  preset: CliAgentPreset,
  config?: { model?: string; provider?: unknown }
): ProxyProvider | undefined {
  if (preset === "claude-code") return "anthropic";
  if (preset === "codex") return "openai";
  if (preset === "gemini-cli") return "gemini";
  if (preset === "pi") {
    const hint = `${typeof config?.provider === "string" ? config.provider : ""} ${config?.model ?? ""}`.toLowerCase();
    if (hint.includes("anthropic") || hint.includes("claude")) return "anthropic";
    if (hint.includes("openai") || hint.includes("gpt") || hint.includes("codex") || hint.includes("o3") || hint.includes("o4")) {
      return "openai";
    }
    if (hint.includes("google") || hint.includes("gemini")) return "gemini";
    if (process.env.ANTHROPIC_API_KEY) return "anthropic";
    if (process.env.OPENAI_API_KEY) return "openai";
    if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return "gemini";
  }
  return undefined;
}

function resolvePiPreserveEnvKeys(config: {
  model?: string;
  provider?: unknown;
  preserve_env?: unknown;
}): string[] {
  if (Array.isArray(config.preserve_env)) {
    return config.preserve_env.filter((k): k is string => typeof k === "string" && k.trim().length > 0);
  }
  const hint = `${typeof config.provider === "string" ? config.provider : ""} ${config.model ?? ""}`.toLowerCase();
  if (hint.includes("anthropic") || hint.includes("claude")) return ["ANTHROPIC_API_KEY"];
  if (hint.includes("openai") || hint.includes("gpt") || hint.includes("codex")) return ["OPENAI_API_KEY"];
  if (hint.includes("google") || hint.includes("gemini")) return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
  if (hint.includes("openrouter")) return ["OPENROUTER_API_KEY"];
  if (hint.includes("xai") || hint.includes("grok")) return ["XAI_API_KEY"];
  if (hint.includes("groq")) return ["GROQ_API_KEY"];
  if (hint.includes("mistral")) return ["MISTRAL_API_KEY"];
  return [];
}

/**
 * CLI Coding Agent Harness Plugin (`claude-code`, `codex`, `gemini-cli`, `command-agent`)
 *
 * Orchestrates real installed coding agent CLIs directly inside the isolated
 * `git worktree` sandbox — or inside a hardened Docker container with a host-side
 * narrow LLM egress proxy when `sandbox.plugin === "docker"` + `agent_image` is configured.
 */
export class CliAgentWorkerPlugin implements WorkerPlugin {
  readonly name: CliAgentPreset;

  constructor(name: CliAgentPreset) {
    this.name = name;
  }

  async execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult> {
    if (input.config.transport === "acp") {
      const acpPreset: AcpPresetName | undefined =
        this.name === "gemini-cli"
          ? "gemini-acp"
          : this.name === "claude-code"
            ? "claude-acp"
            : this.name === "codex"
              ? "codex-acp"
              : this.name === "command-agent"
                ? "acp"
                : undefined;
      if (!acpPreset) {
        throw new Error(
          `Worker "${this.name}" does not have a built-in ACP transport. Use \`plugin: acp\` with a custom adapter command instead.`
        );
      }
      return new AcpWorkerPlugin(acpPreset).execute(input, ctx);
    }

    const prompt = buildAgentPrompt(input);
    const timeoutMs =
      typeof input.config.timeout_ms === "number" ? input.config.timeout_ms : 10 * 60 * 1000;
    const cmdSpec = buildCliAgentCommand(this.name, prompt, input.config, { readOnly: input.readOnly });
    const containerize = shouldContainerizeCliWorker(this.name, input.workspace.sandbox);

    let res: { stdout: string; stderr: string; exitCode: number };

    if (containerize && input.workspace.sandbox) {
      const provider = presetToProxyProvider(this.name, input.config);
      const image = input.workspace.sandbox.agent_image ?? input.workspace.sandbox.image;
      let proxy: LlmProxyHandle | undefined;

      try {
        const containerEnv: Record<string, string> = {
          FACTORY_ISSUE_ID: input.issue.id,
          FACTORY_ISSUE_TITLE: input.issue.title,
          FACTORY_ATTEMPT: String(input.attempt),
        };

        const sandboxRec = input.workspace.sandbox as Record<string, unknown>;
        const requestedNetwork = input.workspace.sandbox.network ?? "none";
        const isOci = input.workspace.sandbox.plugin !== "apple-container";
        const requestedTransport =
          sandboxRec.proxy_transport === "tcp" || sandboxRec.proxy_transport === "unix"
            ? (sandboxRec.proxy_transport as "tcp" | "unix")
            : isOci && requestedNetwork === "none"
              ? "unix"
              : "tcp";
        const useUnixProxy = Boolean(provider && isOci && requestedTransport === "unix");

        if (provider) {
          proxy = await startHostLlmProxy({
            allowedProviders: [provider],
            transport: useUnixProxy ? "unix" : "tcp",
          });
          Object.assign(containerEnv, proxy.getContainerEnv(provider));
        }

        if (
          provider &&
          !useUnixProxy &&
          requestedNetwork === "none" &&
          sandboxRec.allow_egress_proxy_bridge !== true
        ) {
          throw new Error(
            `Security violation: containerized LLM worker "${this.name}" cannot reach TCP host LLM egress proxy while sandbox.network is "none". Use default Unix-socket egress (OCI docker/podman) or explicitly set \`sandbox.network: bridge\` (or \`sandbox.allow_egress_proxy_bridge: true\`).`
          );
        }

        const network = useUnixProxy
          ? "none"
          : provider
            ? requestedNetwork === "host"
              ? "host"
              : "bridge"
            : requestedNetwork;

        const baseArgv = cmdSpec.shell ? ["sh", "-c", cmdSpec.bin] : [cmdSpec.bin, ...cmdSpec.args];
        const finalArgv =
          useUnixProxy && proxy?.containerSocketPath && proxy?.containerLoopbackPort
            ? buildUnixSocketBridgeArgv(
                proxy.containerSocketPath,
                proxy.containerLoopbackPort,
                baseArgv
              )
            : cmdSpec.shell
              ? undefined
              : baseArgv;
        const extraMounts =
          useUnixProxy && proxy?.socketPath && proxy?.containerSocketPath
            ? [`${proxy.socketPath}:${proxy.containerSocketPath}`]
            : undefined;

        const dockerRes = await runInWorkspaceSandbox(
          input.workspace,
          cmdSpec.shell && !useUnixProxy ? cmdSpec.bin : "",
          containerEnv,
          timeoutMs,
          true,
          {
            image,
            network,
            workspaceReadOnly: Boolean(input.readOnly),
            allowHostGateway: Boolean(provider && !useUnixProxy),
            extraMounts,
            argv: finalArgv,
            stdin: cmdSpec.stdin,
            interactiveStdin: cmdSpec.stdin !== undefined,
          }
        );
        res = dockerRes;
      } finally {
        if (proxy) {
          await proxy.stop().catch(() => undefined);
        }
      }
    } else {
      const preserveKeys: string[] =
        this.name === "claude-code"
          ? ["ANTHROPIC_API_KEY"]
          : this.name === "codex"
            ? ["OPENAI_API_KEY"]
            : this.name === "gemini-cli"
              ? ["GEMINI_API_KEY", "GOOGLE_API_KEY"]
              : this.name === "pi"
                ? resolvePiPreserveEnvKeys(input.config)
                : [];
      const baseEnv: NodeJS.ProcessEnv =
        ctx.trust?.scrub_host_env !== false
          ? scrubHostEnv(process.env, preserveKeys)
          : { ...process.env };

      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        FACTORY_BASE_DIR: ctx.baseDir,
        FACTORY_ISSUE_ID: input.issue.id,
        FACTORY_ISSUE_TITLE: input.issue.title,
        FACTORY_ATTEMPT: String(input.attempt),
        ...(this.name === "command-agent" ? { FACTORY_PROMPT: prompt.slice(0, 32_768) } : {}),
      };

      res = await runProcess(cmdSpec.bin, cmdSpec.args, input.workspace.path, {
        env,
        shell: cmdSpec.shell,
        stdin: cmdSpec.stdin,
        timeoutMs,
      });
    }

    if (res.exitCode !== 0) {
      throw new Error(
        `CLI agent "${this.name}" exited ${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(0, 500)}`
      );
    }

    let summary = `${this.name} completed ${input.issue.id}`;
    let rawOutput = res.stdout.trim();
    let inputTokens = 0;
    let outputTokens = 0;
    let reportedCostUsd: number | undefined;
    let reportedModel: string | undefined;
    let reportedError: string | undefined;
    let permissionDenials: string[] = [];

    // Parse structured JSONL output for Pi (`--mode json`), or single-object JSON for Claude Code / custom agents
    let parsedStructured = false;
    if (this.name === "pi") {
      const piRes = parsePiJsonlOutput(res.stdout);
      if (piRes.parsedAny) {
        parsedStructured = true;
        if (piRes.text !== undefined) {
          rawOutput = piRes.text;
          summary = piRes.text.slice(0, 240);
        }
        inputTokens = Math.max(0, piRes.inputTokens);
        outputTokens = Math.max(0, piRes.outputTokens);
        reportedCostUsd = piRes.costUsd !== undefined ? Math.max(0, piRes.costUsd) : undefined;
        if (piRes.error) {
          reportedError = piRes.error;
        }
      }
    }

    if (!parsedStructured && (this.name === "claude-code" || this.name === "command-agent")) {
      const claudeRes = parseClaudeJsonOutput(res.stdout);
      if (claudeRes.parsedAny) {
        parsedStructured = true;
        if (claudeRes.text !== undefined) {
          rawOutput = claudeRes.text;
          summary = claudeRes.text.slice(0, 240);
        }
        inputTokens = Math.max(0, claudeRes.inputTokens);
        outputTokens = Math.max(0, claudeRes.outputTokens);
        reportedCostUsd = claudeRes.costUsd !== undefined ? Math.max(0, claudeRes.costUsd) : undefined;
        reportedModel = claudeRes.model;
        if (claudeRes.error) reportedError = claudeRes.error;
        permissionDenials = claudeRes.permissionDenials;
      }
    }

    if (!parsedStructured) {
      const firstLine = res.stdout.trim().split("\n").pop();
      if (firstLine) summary = firstLine.slice(0, 240);
    }

    if (reportedError) {
      throw new Error(`CLI agent "${this.name}" reported error: ${reportedError}`);
    }

    const changes = input.readOnly
      ? []
      : await collectGitChanges(input.workspace.path, input.workspace.baseCommitSha);

    if (!input.readOnly && changes.length === 0 && permissionDenials.length > 0) {
      throw new Error(
        `CLI agent "${this.name}" made 0 file changes due to permission denial(s) (${[...new Set(permissionDenials)].join(", ")}). Override \`args\` in factory.yml if custom permissions are needed.`
      );
    }

    return {
      summary,
      rawOutput,
      changes,
      tokensUsed: { input: inputTokens, output: outputTokens },
      ...(reportedCostUsd !== undefined ? { costUsd: reportedCostUsd } : {}),
      model: input.config.model ?? reportedModel ?? this.name,
    };
  }
}
