import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  matchesProtectedPath,
  PluginContext,
  scrubHostEnv,
  WorkerInput,
  WorkerPlugin,
  WorkerResult,
} from "@ffimpl/core";
import { buildAgentPrompt, collectGitChanges } from "./cli-agent-worker.js";

export type AcpPresetName =
  | "acp"
  | "opencode"
  | "goose"
  | "copilot"
  | "cursor"
  | "gemini-acp"
  | "claude-acp"
  | "codex-acp";

export interface AcpPresetSpec {
  bin: string;
  args: string[];
  description: string;
  /** Optional CLI flag for passing `config.model` at startup (in addition to `session/set_model`) */
  modelFlag?: string;
  /** Env vars preserved when `trust.scrub_host_env !== false` */
  preserveEnvKeys?: string[];
}

export const ACP_PRESETS: Record<Exclude<AcpPresetName, "acp">, AcpPresetSpec> = {
  opencode: {
    bin: "opencode",
    args: ["acp"],
    description: "OpenCode native ACP agent (cloud & local Ollama/OpenRouter models)",
  },
  goose: {
    bin: "goose",
    args: ["acp"],
    description: "Goose native ACP agent (Linux Foundation AAIF / Block)",
  },
  copilot: {
    bin: "copilot",
    args: ["--acp", "--stdio"],
    description: "GitHub Copilot CLI native ACP agent",
    preserveEnvKeys: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
  },
  cursor: {
    bin: "cursor-agent",
    args: ["acp"],
    description: "Cursor CLI native ACP agent",
    preserveEnvKeys: ["CURSOR_API_KEY"],
  },
  "gemini-acp": {
    bin: "gemini",
    args: ["--acp"],
    modelFlag: "-m",
    description: "Gemini CLI native ACP agent",
    preserveEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  "claude-acp": {
    bin: "claude-agent-acp",
    args: [],
    description: "Claude Code ACP adapter (`claude-agent-acp`)",
    preserveEnvKeys: ["ANTHROPIC_API_KEY"],
  },
  "codex-acp": {
    bin: "codex-acp",
    args: [],
    description: "OpenAI Codex ACP adapter (`codex-acp`)",
    preserveEnvKeys: ["OPENAI_API_KEY"],
  },
};

const DEFAULT_MULTI_PROVIDER_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "OLLAMA_HOST",
  "OLLAMA_API_KEY",
  "OPENAI_BASE_URL",
];

export function resolveAcpCommand(
  preset: AcpPresetName,
  config: { command?: string; args?: unknown; model?: string }
): { bin: string; args: string[]; preserveEnvKeys: string[] } {
  const extraArgs = Array.isArray(config.args) ? config.args.map(String) : [];

  if (preset === "acp") {
    const command = typeof config.command === "string" ? config.command.trim() : "";
    if (!command) {
      throw new Error(
        `Worker (acp) requires \`command\` in factory.yml (e.g. \`command: opencode\`, \`args: [acp]\`)`
      );
    }
    const parts = command.split(/\s+/);
    return {
      bin: parts[0]!,
      args: [...parts.slice(1), ...extraArgs],
      preserveEnvKeys: DEFAULT_MULTI_PROVIDER_ENV_KEYS,
    };
  }

  const spec = ACP_PRESETS[preset];
  const bin = typeof config.command === "string" && config.command.trim() ? config.command.trim() : spec.bin;
  const args = [...spec.args];
  if (
    spec.modelFlag &&
    config.model &&
    !extraArgs.some((a) => a === spec.modelFlag || a.startsWith(`${spec.modelFlag}=`) || a === "--model")
  ) {
    args.push(spec.modelFlag, config.model);
  }
  args.push(...extraArgs);

  return {
    bin,
    args,
    preserveEnvKeys: spec.preserveEnvKeys ?? DEFAULT_MULTI_PROVIDER_ENV_KEYS,
  };
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpPermissionParams {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    locations?: Array<{ path?: string }>;
    rawInput?: Record<string, unknown>;
  };
  options?: AcpPermissionOption[];
}

export interface AcpPermissionDecision {
  allowed: boolean;
  reason?: string;
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
}

function normalizeWorkspaceRelPath(
  workspaceRoot: string,
  targetPath: string
): { absPath: string; relPath: string } | { escapeError: string } {
  const resolvedRoot = path.resolve(workspaceRoot);
  const absPath = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);
  const rel = path.relative(resolvedRoot, absPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { escapeError: `Path "${targetPath}" escapes isolated workspace "${resolvedRoot}"` };
  }
  return { absPath, relPath: rel.replace(/\\/g, "/") };
}

async function verifyNoSymlinkEscape(workspaceRoot: string, absPath: string): Promise<string | null> {
  const realRoot = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
  // Walk up to the deepest existing ancestor so we can verify realpath even for newly created files
  let probe = absPath;
  while (true) {
    try {
      const realProbe = await fs.realpath(probe);
      const rel = path.relative(realRoot, realProbe);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return `Symlink escape detected: "${absPath}" resolves outside workspace "${realRoot}"`;
      }
      return null;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }
}

/**
 * Deterministic ACP permission policy evaluated in-flight by the factory client.
 * Enforces `readOnly` scout mode, workspace confinement, `trust.deny_paths`, and `allow_terminal`.
 */
export function evaluateAcpPermission(
  params: AcpPermissionParams,
  policy: {
    workspaceRoot: string;
    readOnly: boolean;
    denyPaths?: string[];
    allowTerminal: boolean;
  }
): AcpPermissionDecision {
  const options = Array.isArray(params.options) ? params.options : [];
  const pickOption = (preferredKinds: string[]): AcpPermissionDecision["outcome"] => {
    for (const kind of preferredKinds) {
      const hit = options.find((o) => o.kind === kind && typeof o.optionId === "string");
      if (hit) return { outcome: "selected", optionId: hit.optionId };
    }
    return { outcome: "cancelled" };
  };

  const reject = (reason: string): AcpPermissionDecision => ({
    allowed: false,
    reason,
    outcome: pickOption(["reject_once", "reject_always"]),
  });

  const allow = (): AcpPermissionDecision => {
    const outcome = pickOption(["allow_once", "allow_always"]);
    if (outcome.outcome === "cancelled" && options[0]?.optionId) {
      return { allowed: true, outcome: { outcome: "selected", optionId: options[0].optionId } };
    }
    return { allowed: outcome.outcome === "selected", outcome };
  };

  const tc = params.toolCall;
  const kind = (tc?.kind ?? "").toLowerCase();
  const title = (tc?.title ?? "").toLowerCase();

  // 1. Collect any candidate file paths referenced by this tool call
  const candidatePaths: string[] = [];
  for (const loc of tc?.locations ?? []) {
    if (typeof loc?.path === "string" && loc.path.trim()) {
      candidatePaths.push(loc.path.trim());
    }
  }
  const rawInput = tc?.rawInput;
  if (rawInput && typeof rawInput === "object") {
    for (const key of ["path", "filePath", "file_path", "targetPath", "destination"]) {
      const val = rawInput[key];
      if (typeof val === "string" && val.trim()) candidatePaths.push(val.trim());
    }
  }

  const isMutatingKind =
    kind === "edit" ||
    kind === "delete" ||
    kind === "move" ||
    kind === "write" ||
    title.includes("write") ||
    title.includes("edit") ||
    title.includes("delete");
  const isExecuteKind =
    kind === "execute" ||
    kind === "terminal" ||
    title.includes("bash") ||
    title.includes("shell") ||
    title.includes("terminal") ||
    title.includes("exec");

  // 2. Enforce read-only scout mode
  if (policy.readOnly && (isMutatingKind || isExecuteKind)) {
    return reject(`Tool call "${tc?.title ?? kind}" denied in read-only mode`);
  }

  // 3. Enforce terminal execution policy
  if (isExecuteKind && !policy.allowTerminal) {
    return reject(
      `Terminal/execute tool call "${tc?.title ?? kind}" denied (set \`allow_terminal: true\` on worker to enable)`
    );
  }

  // 4. Enforce workspace confinement & trust.deny_paths on referenced file paths
  for (const p of candidatePaths) {
    const norm = normalizeWorkspaceRelPath(policy.workspaceRoot, p);
    if ("escapeError" in norm) {
      return reject(norm.escapeError);
    }
    if (isMutatingKind && policy.denyPaths && policy.denyPaths.length > 0) {
      const matched = policy.denyPaths.find((pat) => matchesProtectedPath(norm.relPath, pat));
      if (matched) {
        return reject(`Trust deny_paths violation: "${norm.relPath}" matches "${matched}"`);
      }
    }
  }

  return allow();
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Agent Client Protocol (ACP) Worker Plugin
 *
 * Implements the open ACP stdio JSON-RPC 2.0 client lifecycle (`initialize` -> `session/new` ->
 * `session/prompt`) so `ffimpl` can drive any ACP-compliant coding agent (OpenCode, Goose,
 * GitHub Copilot CLI, Cursor CLI, Gemini CLI `--acp`, Claude/Codex ACP adapters, or any custom
 * ACP server) while mechanically enforcing workspace confinement, `trust.deny_paths`, and
 * `readOnly` scout boundaries in flight.
 */
export class AcpWorkerPlugin implements WorkerPlugin {
  readonly name: AcpPresetName;

  constructor(name: AcpPresetName) {
    this.name = name;
  }

  async execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult> {
    const prompt = buildAgentPrompt(input);
    const timeoutMs =
      typeof input.config.timeout_ms === "number" ? input.config.timeout_ms : 10 * 60 * 1000;
    const readOnly = Boolean(input.readOnly);
    const allowTerminal = input.config.allow_terminal === true && !readOnly;
    const cmdSpec = resolveAcpCommand(this.name, input.config);

    const baseEnv: NodeJS.ProcessEnv =
      ctx.trust?.scrub_host_env !== false
        ? scrubHostEnv(process.env, cmdSpec.preserveEnvKeys)
        : { ...process.env };

    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      FACTORY_BASE_DIR: ctx.baseDir,
      FACTORY_ISSUE_ID: input.issue.id,
      FACTORY_ISSUE_TITLE: input.issue.title,
      FACTORY_ATTEMPT: String(input.attempt),
    };

    const child = spawn(cmdSpec.bin, cmdSpec.args, {
      cwd: input.workspace.path,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (val: unknown) => void; reject: (err: Error) => void }
    >();
    const assistantChunks: string[] = [];
    const permissionDenials: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let sessionId: string | undefined;
    let timedOut = false;

    const sendJson = (payload: Record<string, unknown>) => {
      if (child.stdin.writable && !child.killed) {
        child.stdin.write(JSON.stringify(payload) + "\n");
      }
    };

    const sendRequest = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        sendJson({ jsonrpc: "2.0", id, method, params: params ?? {} });
      });
    };

    const sendResponse = (id: string | number, result: unknown) => {
      sendJson({ jsonrpc: "2.0", id, result });
    };

    const sendError = (id: string | number, code: number, message: string) => {
      sendJson({ jsonrpc: "2.0", id, error: { code, message } });
    };

    const recordUsage = (usage: unknown) => {
      if (!usage || typeof usage !== "object") return;
      const u = usage as Record<string, unknown>;
      const inp = Number(u.inputTokens ?? u.input_tokens ?? u.input ?? 0) || 0;
      const out = Number(u.outputTokens ?? u.output_tokens ?? u.output ?? 0) || 0;
      inputTokens += inp;
      outputTokens += out;
    };

    const handleIncomingRequest = async (msg: JsonRpcRequest) => {
      const id = msg.id!;
      const method = msg.method!;
      const params = (msg.params ?? {}) as Record<string, unknown>;

      try {
        if (method === "session/request_permission") {
          const decision = evaluateAcpPermission(params as AcpPermissionParams, {
            workspaceRoot: input.workspace.path,
            readOnly,
            denyPaths: ctx.trust?.deny_paths,
            allowTerminal,
          });
          if (!decision.allowed && decision.reason) {
            permissionDenials.push(decision.reason);
          }
          sendResponse(id, { outcome: decision.outcome });
          return;
        }

        if (method === "fs/read_text_file") {
          const rawPath = String(params.path ?? "");
          const norm = normalizeWorkspaceRelPath(input.workspace.path, rawPath);
          if ("escapeError" in norm) {
            sendError(id, -32001, norm.escapeError);
            return;
          }
          const symErr = await verifyNoSymlinkEscape(input.workspace.path, norm.absPath);
          if (symErr) {
            sendError(id, -32001, symErr);
            return;
          }
          const fullText = await fs.readFile(norm.absPath, "utf8");
          const startLine = typeof params.line === "number" && params.line > 0 ? Math.floor(params.line) : undefined;
          const limit = typeof params.limit === "number" && params.limit > 0 ? Math.floor(params.limit) : undefined;
          let content = fullText;
          if (startLine !== undefined || limit !== undefined) {
            const lines = fullText.split("\n");
            const startIdx = Math.max(0, (startLine ?? 1) - 1);
            content = lines.slice(startIdx, limit !== undefined ? startIdx + limit : undefined).join("\n");
          }
          sendResponse(id, { content });
          return;
        }

        if (method === "fs/write_text_file") {
          if (readOnly) {
            const msgText = "fs/write_text_file denied in read-only mode";
            permissionDenials.push(msgText);
            sendError(id, -32001, msgText);
            return;
          }
          const rawPath = String(params.path ?? "");
          const norm = normalizeWorkspaceRelPath(input.workspace.path, rawPath);
          if ("escapeError" in norm) {
            permissionDenials.push(norm.escapeError);
            sendError(id, -32001, norm.escapeError);
            return;
          }
          const symErr = await verifyNoSymlinkEscape(input.workspace.path, norm.absPath);
          if (symErr) {
            permissionDenials.push(symErr);
            sendError(id, -32001, symErr);
            return;
          }
          const denyMatch = (ctx.trust?.deny_paths ?? []).find((pat) =>
            matchesProtectedPath(norm.relPath, pat)
          );
          if (denyMatch) {
            const reason = `Trust deny_paths violation: "${norm.relPath}" matches "${denyMatch}"`;
            permissionDenials.push(reason);
            sendError(id, -32001, reason);
            return;
          }
          await fs.mkdir(path.dirname(norm.absPath), { recursive: true });
          await fs.writeFile(norm.absPath, String(params.content ?? ""), "utf8");
          sendResponse(id, {});
          return;
        }

        if (method.startsWith("terminal/")) {
          const reason = `ACP method "${method}" is disabled by factory sandbox policy`;
          permissionDenials.push(reason);
          sendError(id, -32001, reason);
          return;
        }

        sendError(id, -32601, `Unsupported ACP client method: ${method}`);
      } catch (err) {
        sendError(id, -32000, err instanceof Error ? err.message : String(err));
      }
    };

    const handleNotification = (msg: JsonRpcRequest) => {
      if (msg.method !== "session/update") return;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      const update = (params.update ?? params) as Record<string, unknown>;
      const updateType = String(update.sessionUpdate ?? update.type ?? "");

      if (updateType === "agent_message_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          assistantChunks.push(content.text);
        }
      } else if (updateType === "tool_call" || updateType === "tool_call_update") {
        const title = String(update.title ?? update.toolCallId ?? "tool");
        const kind = String(update.kind ?? updateType);
        const status = typeof update.status === "string" ? ` (${update.status})` : "";
        const firstLoc = Array.isArray(update.locations)
          ? (update.locations[0] as { path?: string } | undefined)?.path
          : undefined;
        ctx.onProgress?.({
          kind: updateType,
          tool: kind,
          path: firstLoc,
          message: `${title}${status}`,
        });
      } else if (updateType === "plan") {
        const entries = Array.isArray(update.entries) ? update.entries.length : 0;
        ctx.onProgress?.({
          kind: "plan",
          message: `Updated execution plan (${entries} step${entries === 1 ? "" : "s"})`,
        });
      } else if (updateType === "usage" || update.usage) {
        recordUsage(update.usage ?? update);
      }
    };

    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line.startsWith("{")) continue;
        let msg: JsonRpcRequest;
        try {
          msg = JSON.parse(line) as JsonRpcRequest;
        } catch {
          continue;
        }

        if (msg.method && msg.id !== undefined && msg.id !== null) {
          void handleIncomingRequest(msg);
        } else if (msg.method) {
          handleNotification(msg);
        } else if (msg.id !== undefined && msg.id !== null) {
          const idNum = Number(msg.id);
          const waiter = pending.get(idNum);
          if (waiter) {
            pending.delete(idNum);
            if (msg.error) {
              waiter.reject(new Error(`ACP error (${msg.error.code}): ${msg.error.message}`));
            } else {
              waiter.resolve(msg.result);
            }
          }
        }
      }
    });

    const rejectAllPending = (err: Error) => {
      for (const [, waiter] of pending) {
        waiter.reject(err);
      }
      pending.clear();
    };

    child.on("error", (err) => {
      rejectAllPending(new Error(`Failed to start ACP agent "${cmdSpec.bin}": ${err.message}`));
    });
    child.on("close", (code) => {
      if (pending.size > 0) {
        const tail = stderr.trim().slice(-400);
        rejectAllPending(
          new Error(
            `ACP agent "${this.name}" (${cmdSpec.bin}) exited with code ${code ?? 1}${tail ? ` — ${tail}` : ""}`
          )
        );
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      if (sessionId) {
        sendJson({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      }
      setTimeout(() => {
        if (!child.killed) child.kill("SIGTERM");
      }, 300);
      rejectAllPending(
        new Error(`ACP agent "${this.name}" timed out after ${timeoutMs}ms`)
      );
    }, timeoutMs);

    try {
      // 1. Handshake
      await sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: !readOnly,
          },
          terminal: false,
        },
        clientInfo: {
          name: "ffimpl",
          title: "FactoryFactoryImpl",
          version: "0.3.2",
        },
      });

      // 2. Forward declared MCP servers into session/new
      const attachedServerNames = input.config.mcp_servers ?? [];
      const mcpServers = attachedServerNames
        .map((serverName) => {
          const srv = ctx.mcpServers?.[serverName];
          if (!srv) return null;
          return {
            name: serverName,
            command: srv.command,
            args: srv.args ?? [],
            env: Object.entries(srv.env ?? {}).map(([name, value]) => ({ name, value })),
          };
        })
        .filter(Boolean);

      const sessionRes = (await sendRequest("session/new", {
        cwd: input.workspace.path,
        mcpServers,
      })) as { sessionId?: string } | undefined;

      sessionId = sessionRes?.sessionId;
      if (!sessionId) {
        throw new Error(`ACP agent "${this.name}" did not return a sessionId from session/new`);
      }

      // 3. Best-effort model selection when configured via factory.yml or --model
      if (input.config.model) {
        try {
          await sendRequest("session/set_model", {
            sessionId,
            modelId: input.config.model,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Ignore -32601 Method not found (not all ACP agents implement session/set_model)
          if (!msg.includes("-32601") && !/method not found/i.test(msg)) {
            throw err;
          }
        }
      }

      // 4. Execute prompt turn
      const promptRes = (await sendRequest("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      })) as { stopReason?: string; usage?: unknown; output?: string } | undefined;

      if (promptRes?.usage) {
        recordUsage(promptRes.usage);
      }
      if (promptRes?.stopReason === "error" && !timedOut) {
        throw new Error(`ACP agent "${this.name}" stopped with stopReason=error`);
      }

      const rawOutput = (assistantChunks.join("").trim() || promptRes?.output || "").trim();
      const summary = rawOutput ? rawOutput.slice(0, 240) : `${this.name} (ACP) completed ${input.issue.id}`;
      const changes = readOnly ? [] : await collectGitChanges(input.workspace.path);

      if (!readOnly && changes.length === 0 && permissionDenials.length > 0) {
        throw new Error(
          `ACP agent "${this.name}" made 0 file changes after factory policy denial(s): ${permissionDenials.join("; ")}`
        );
      }

      return {
        summary,
        rawOutput,
        changes,
        tokensUsed: { input: inputTokens, output: outputTokens },
        model: input.config.model ?? this.name,
      };
    } finally {
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  }
}
