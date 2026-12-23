import { spawn } from "node:child_process";
import { lstatSync, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_DENY_PATHS,
  isGitMetadataPath,
  matchesProtectedPath,
  PluginContext,
  scrubHostEnv,
  WorkerInput,
  WorkerPlugin,
  WorkerResult,
} from "@ffimpl/core";
import { buildAgentPrompt, collectGitChanges } from "./cli-agent-worker.js";
import { isContainerSandbox } from "./docker-sandbox.js";
import { isRemoteSandbox } from "./remote-sandbox.js";
import { assertSafeWorkspacePath } from "./workspace-security.js";

export type AcpPresetName =
  | "acp"
  | "agy"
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
  agy: {
    bin: "agy",
    args: ["acp"],
    description: "Google Antigravity CLI native ACP agent (Gemini 4 Neon/Carbon/Hydrogen & Claude)",
    preserveEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY"],
  },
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
    preserveEnvKeys: ["COPILOT_GITHUB_TOKEN"],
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

function inferMultiProviderEnvKeys(config: {
  model?: string;
  provider?: unknown;
  preserve_env?: unknown;
}): string[] {
  if (Array.isArray(config.preserve_env)) {
    return config.preserve_env.filter((k): k is string => typeof k === "string" && k.trim().length > 0);
  }
  const hint = `${typeof config.provider === "string" ? config.provider : ""} ${config.model ?? ""}`.toLowerCase();
  if (hint.includes("anthropic") || hint.includes("claude")) return ["ANTHROPIC_API_KEY"];
  if (hint.includes("openai") || hint.includes("gpt") || hint.includes("codex") || hint.includes("o3") || hint.includes("o4")) {
    return ["OPENAI_API_KEY", "OPENAI_BASE_URL"];
  }
  if (hint.includes("google") || hint.includes("gemini")) return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
  if (hint.includes("openrouter")) return ["OPENROUTER_API_KEY"];
  if (hint.includes("xai") || hint.includes("grok")) return ["XAI_API_KEY"];
  if (hint.includes("groq")) return ["GROQ_API_KEY"];
  if (hint.includes("mistral")) return ["MISTRAL_API_KEY"];
  if (hint.includes("deepseek")) return ["DEEPSEEK_API_KEY"];
  if (hint.includes("ollama")) return ["OLLAMA_HOST", "OLLAMA_API_KEY"];
  return [];
}

export function resolveAcpCommand(
  preset: AcpPresetName,
  config: { command?: string; args?: unknown; model?: string; provider?: unknown; preserve_env?: unknown }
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
      preserveEnvKeys: inferMultiProviderEnvKeys(config),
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

  const explicitPreserve = Array.isArray(config.preserve_env)
    ? config.preserve_env.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    : undefined;

  return {
    bin,
    args,
    preserveEnvKeys: explicitPreserve ?? spec.preserveEnvKeys ?? inferMultiProviderEnvKeys(config),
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

const ACP_PATH_KEYS = new Set([
  "path",
  "filepath",
  "file_path",
  "targetpath",
  "target_path",
  "destination",
  "dest",
  "file",
  "filename",
  "oldpath",
  "old_path",
  "newpath",
  "new_path",
  "source",
  "src",
  "target",
  "cwd",
  "dir",
  "directory",
  "uri",
  "paths",
  "files",
]);

function collectCandidatePaths(value: unknown, out: string[], depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
      else collectCandidatePaths(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (ACP_PATH_KEYS.has(lower)) {
        if (typeof v === "string" && v.trim()) {
          out.push(v.trim().replace(/^file:\/\//i, ""));
        } else if (Array.isArray(v)) {
          collectCandidatePaths(v, out, depth + 1);
        }
      } else if (v && typeof v === "object") {
        collectCandidatePaths(v, out, depth + 1);
      }
    }
  }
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

function checkSyncSymlinkEscape(
  workspaceRoot: string,
  absPath: string
): { canonicalRel: string } | { escapeError: string } {
  let realRoot: string;
  try {
    realRoot = realpathSync(workspaceRoot);
  } catch {
    realRoot = path.resolve(workspaceRoot);
  }

  // Reject direct symlink targets (live or dangling)
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink()) {
      return { escapeError: `Symlink violation: refusing access through symlink "${absPath}"` };
    }
  } catch {
    // target may not exist yet
  }

  // Walk up to deepest existing ancestor to catch directory symlinks
  let cursor = absPath;
  while (cursor.length >= realRoot.length) {
    try {
      const realCursor = realpathSync(cursor);
      const rel = path.relative(realRoot, realCursor);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return { escapeError: `Symlink escape detected: "${absPath}" resolves outside workspace "${realRoot}"` };
      }
      const tail = path.relative(cursor, absPath);
      const combined = rel ? path.posix.join(rel.replace(/\\/g, "/"), tail.replace(/\\/g, "/")) : tail.replace(/\\/g, "/");
      return { canonicalRel: combined };
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  return { canonicalRel: path.relative(path.resolve(workspaceRoot), absPath).replace(/\\/g, "/") };
}

const SAFE_READ_KINDS = new Set(["read", "search", "glob", "grep", "list", "think"]);
const MUTATING_KINDS = new Set(["edit", "write", "delete", "move"]);
const EXECUTE_KINDS = new Set(["execute", "terminal"]);

/**
 * Deterministic, default-deny ACP permission policy evaluated in-flight by the factory client.
 * Enforces `readOnly` scout mode, workspace & symlink confinement, `trust.deny_paths`
 * (defaulting to `DEFAULT_DENY_PATHS` + `.git`), and `allow_terminal`.
 * Never selects `allow_always` or falls back blindly to `options[0]`.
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
    // Strictly select `allow_once` only — never permanently escalate via `allow_always` or blind `options[0]`
    const outcome = pickOption(["allow_once"]);
    return {
      allowed: outcome.outcome === "selected",
      ...(outcome.outcome === "cancelled"
        ? { reason: "No allow_once permission option provided by ACP agent" }
        : {}),
      outcome,
    };
  };

  const tc = params.toolCall;
  const kind = (tc?.kind ?? "").trim().toLowerCase();
  const title = (tc?.title ?? "").trim().toLowerCase();

  // 1. Collect all candidate file paths referenced by this tool call (recursively across rawInput)
  const candidatePaths: string[] = [];
  for (const loc of tc?.locations ?? []) {
    if (typeof loc?.path === "string" && loc.path.trim()) {
      candidatePaths.push(loc.path.trim());
    }
  }
  if (tc?.rawInput && typeof tc.rawInput === "object") {
    collectCandidatePaths(tc.rawInput, candidatePaths);
  }

  const titleLooksExecute =
    /\b(?:bash|shell|terminal|exec|run_command|command)\b/.test(title);
  const titleLooksMutating =
    /\b(?:write|edit|delete|remove|move|rename|patch|apply_diff|mkdir|touch)\b/.test(title);

  const isExecuteKind = EXECUTE_KINDS.has(kind) || titleLooksExecute;
  const isMutatingKind = !isExecuteKind && (MUTATING_KINDS.has(kind) || titleLooksMutating);
  const isSafeReadKind = !isExecuteKind && !isMutatingKind && SAFE_READ_KINDS.has(kind);

  // 2. Default-deny unrecognized or network-fetch tool kinds (`other`, `fetch`, `""`, unknown MCP tools)
  if (!isExecuteKind && !isMutatingKind && !isSafeReadKind) {
    return reject(
      `Unrecognized or disallowed ACP tool kind "${kind || "(empty)"}" ("${tc?.title ?? "unknown"}") denied by default-deny policy`
    );
  }

  // 3. Enforce read-only scout mode
  if (policy.readOnly && (isMutatingKind || isExecuteKind)) {
    return reject(`Tool call "${tc?.title ?? kind}" denied in read-only mode`);
  }

  // 4. Enforce terminal execution policy
  if (isExecuteKind && !policy.allowTerminal) {
    return reject(
      `Terminal/execute tool call "${tc?.title ?? kind}" denied (set \`allow_terminal: true\` on worker to enable)`
    );
  }

  // 5. Enforce workspace confinement, symlink safety, `.git` block & `trust.deny_paths`
  const effectiveDeny = policy.denyPaths ?? DEFAULT_DENY_PATHS;
  for (const p of candidatePaths) {
    const norm = normalizeWorkspaceRelPath(policy.workspaceRoot, p);
    if ("escapeError" in norm) {
      return reject(norm.escapeError);
    }
    const symCheck = checkSyncSymlinkEscape(policy.workspaceRoot, norm.absPath);
    if ("escapeError" in symCheck) {
      return reject(symCheck.escapeError);
    }
    const pathsToCheck = [norm.relPath, symCheck.canonicalRel].filter(Boolean);
    for (const rel of pathsToCheck) {
      if (isGitMetadataPath(rel)) {
        return reject(`Protected git metadata violation: "${rel}" touches ".git"`);
      }
      if (isMutatingKind) {
        const matched = effectiveDeny.find((pat) => matchesProtectedPath(rel, pat));
        if (matched) {
          return reject(`Trust deny_paths violation: "${rel}" matches "${matched}"`);
        }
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
export function buildAcpPrompt(input: WorkerInput, allowTerminal: boolean): string {
  const basePrompt = buildAgentPrompt(input);
  const readOnly = Boolean(input.readOnly);
  if (!readOnly && !allowTerminal) {
    return `${basePrompt}\n\nNote: Terminal/shell command execution is disabled by factory policy; do not call terminal/execute tools. Use only file read, search, and edit/write tools — the factory automatically runs build, lint, and test verification gates after your edits.`;
  }
  return basePrompt;
}

export class AcpWorkerPlugin implements WorkerPlugin {
  readonly name: AcpPresetName;

  constructor(name: AcpPresetName) {
    this.name = name;
  }

  async execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult> {
    if (
      input.workspace.sandbox &&
      (isContainerSandbox(input.workspace.sandbox) || isRemoteSandbox(input.workspace.sandbox)) &&
      input.workspace.sandbox.containerize_workers !== false
    ) {
      throw new Error(
        `Security violation: ACP worker "${this.name}" runs on the host and cannot execute when "${input.workspace.sandbox.plugin}" container/remote sandbox is active. Set \`sandbox.containerize_workers: false\` explicitly if host ACP execution is intended.`
      );
    }

    const timeoutMs =
      typeof input.config.timeout_ms === "number" ? input.config.timeout_ms : 10 * 60 * 1000;
    const readOnly = Boolean(input.readOnly);
    const allowTerminal = input.config.allow_terminal === true && !readOnly;
    const prompt = buildAcpPrompt(input, allowTerminal);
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

    child.stdin.on("error", () => {
      // Prevent unhandled EPIPE if ACP child exits early
    });

    const MAX_STDERR_BYTES = 16 * 1024;
    const MAX_STDOUT_BUF_BYTES = 16 * 1024 * 1024;
    const MAX_ACP_READ_FILE_BYTES = 512 * 1024;

    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-MAX_STDERR_BYTES);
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
      const inp = Math.max(0, Number(u.inputTokens ?? u.input_tokens ?? u.input ?? 0) || 0);
      const out = Math.max(0, Number(u.outputTokens ?? u.output_tokens ?? u.output ?? 0) || 0);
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
          const { absPath } = await assertSafeWorkspacePath(input.workspace.path, norm.relPath, {
            mode: "read",
            blockGit: true,
          });
          const st = await fs.lstat(absPath);
          if (!st.isFile()) {
            sendError(id, -32001, `Refusing to read non-regular file "${rawPath}"`);
            return;
          }
          if (st.size > MAX_ACP_READ_FILE_BYTES) {
            sendError(id, -32001, `File "${rawPath}" exceeds max ACP read size (${MAX_ACP_READ_FILE_BYTES} bytes)`);
            return;
          }
          const fullText = await fs.readFile(absPath, "utf8");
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
          let safeTarget: { absPath: string; relPath: string };
          try {
            safeTarget = await assertSafeWorkspacePath(input.workspace.path, norm.relPath, {
              mode: "write",
              blockGit: true,
              enforceDenyPaths: true,
              denyPaths: ctx.trust?.deny_paths,
            });
          } catch (secErr) {
            const reason = secErr instanceof Error ? secErr.message : String(secErr);
            permissionDenials.push(reason);
            sendError(id, -32001, reason);
            return;
          }
          await fs.mkdir(path.dirname(safeTarget.absPath), { recursive: true });
          await fs.writeFile(safeTarget.absPath, String(params.content ?? ""), "utf8");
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
      if (buffer.length > MAX_STDOUT_BUF_BYTES) {
        buffer = "";
        rejectAllPending(new Error(`ACP agent "${this.name}" exceeded maximum stdout buffer size`));
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        return;
      }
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
      const changes = readOnly
        ? []
        : await collectGitChanges(input.workspace.path, input.workspace.baseCommitSha);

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
      if (!child.killed && child.exitCode === null) {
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
      }
    }
  }
}
