import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { McpServerConfig, SandboxConfig, sanitizeInjectedEnv, scrubHostEnv } from "@ffimpl/core";
import { buildDockerRunArgs, isContainerSandbox, resolveContainerBin } from "./docker-sandbox.js";

/**
 * Builds hardened `--network none` container run args for executing a stdio MCP server
 * inside an isolated container instead of directly on the host.
 */
export function buildContainerizedMcpArgs(
  workspaceDir: string,
  config: McpServerConfig,
  sandbox: SandboxConfig,
  containerName?: string
): { bin: string; args: string[]; safeEnv: Record<string, string> } {
  const bin = resolveContainerBin(sandbox);
  const safeEnv = sanitizeInjectedEnv(config.env ?? {});
  const args = buildDockerRunArgs(workspaceDir, "", sandbox, safeEnv, {
    image: sandbox.agent_image ?? sandbox.image,
    network: "none",
    interactiveStdin: true,
    containerName,
    argv: [config.command, ...(config.args ?? [])],
  });
  return { bin, args, safeEnv };
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_STDIO_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 8 * 1024;

/**
 * Lightweight, zero-dependency Model Context Protocol (MCP) Stdio Client.
 *
 * Speaks JSON-RPC 2.0 over newline-delimited stdio:
 *   1. `initialize` + `notifications/initialized`
 *   2. `tools/list` (dynamic tool discovery)
 *   3. `tools/call` (executing external tools inside the coding agent loop)
 */
export class McpStdioClient {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderrTail = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly scrubEnv: boolean;
  private readonly sandbox?: SandboxConfig;
  private containerName?: string;

  constructor(
    public readonly serverName: string,
    private readonly config: McpServerConfig,
    private readonly cwd: string,
    options: { scrubEnv?: boolean; sandbox?: SandboxConfig } = {}
  ) {
    this.scrubEnv = options.scrubEnv !== false;
    this.sandbox = options.sandbox;
  }

  private shouldContainerize(): boolean {
    if (!this.sandbox || !isContainerSandbox(this.sandbox)) return false;
    const cfgRec = this.config as Record<string, unknown>;
    if (cfgRec.containerized === false) return false;
    return cfgRec.containerized === true || Boolean(this.sandbox.agent_image);
  }

  async connect(timeoutMs = 15_000): Promise<void> {
    if (this.shouldContainerize() && this.sandbox) {
      this.containerName = `ffimpl-mcp-${randomBytes(5).toString("hex")}`;
      const { bin, args, safeEnv } = buildContainerizedMcpArgs(
        this.cwd,
        this.config,
        this.sandbox,
        this.containerName
      );
      this.child = spawn(bin, args, {
        cwd: this.cwd,
        env: { ...process.env, HOME: "/tmp", ...safeEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else {
      const baseEnv = this.scrubEnv ? scrubHostEnv(process.env) : { ...process.env };
      this.child = spawn(this.config.command, this.config.args ?? [], {
        cwd: this.cwd,
        env: { ...baseEnv, ...sanitizeInjectedEnv(this.config.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    }

    this.child.stdin.on("error", () => {
      // Prevent unhandled EPIPE if MCP server exits before write completes
    });

    // Always drain stderr (bounded tail) so verbose MCP servers cannot deadlock the pipe buffer
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_TAIL_BYTES);
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      if (this.buffer.length > MAX_STDIO_BUFFER_BYTES) {
        this.buffer = "";
        this.rejectAll(
          new Error(`MCP server "${this.serverName}" exceeded maximum stdout buffer size`)
        );
        try {
          this.child?.kill("SIGKILL");
        } catch {
          // ignore
        }
        return;
      }
      let newlineIdx: number;
      while ((newlineIdx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (!line) continue;
        this.handleLine(line);
      }
    });

    this.child.on("error", (err) => {
      this.rejectAll(new Error(`MCP server "${this.serverName}" spawn error: ${err.message}`));
    });

    this.child.on("close", (code) => {
      if (this.pending.size > 0) {
        const tail = this.stderrTail.trim().slice(-300);
        this.rejectAll(
          new Error(
            `MCP server "${this.serverName}" exited unexpectedly (code ${code ?? "null"})${tail ? ` — ${tail}` : ""}`
          )
        );
      }
    });

    await this.request(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ffimpl", version: "0.3.4" },
      },
      timeoutMs
    );

    this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const result = (await this.request("tools/list", {})) as { tools?: McpToolDefinition[] };
    return result.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await this.request("tools/call", { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };

    const text = (result.content ?? [])
      .map((c) => (typeof c.text === "string" ? c.text : JSON.stringify(c)))
      .join("\n");

    if (result.isError) {
      throw new Error(`MCP tool "${this.serverName}/${name}" returned error: ${text.slice(0, 2000)}`);
    }
    return text || JSON.stringify(result);
  }

  async close(): Promise<void> {
    this.rejectAll(new Error(`MCP server "${this.serverName}" closed`));
    const child = this.child;
    if (child) {
      this.child = undefined;
      try {
        child.stdin.end();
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
        // already exited
      }
    }
    if (this.containerName && this.sandbox && isContainerSandbox(this.sandbox)) {
      const bin = resolveContainerBin(this.sandbox);
      const name = this.containerName;
      this.containerName = undefined;
      try {
        const rm = spawn(bin, ["rm", "-f", name], { stdio: "ignore" });
        rm.on("error", () => undefined);
      } catch {
        // ignore
      }
    }
  }

  private handleLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    clearTimeout(req.timer);

    if (msg.error) {
      req.reject(new Error(`MCP error (${msg.error.code ?? -1}): ${msg.error.message ?? "unknown"}`));
    } else {
      req.resolve(msg.result);
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (!this.child) {
      return Promise.reject(new Error(`MCP server "${this.serverName}" is not connected`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" to "${this.serverName}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      this.child!.stdin.write(payload + "\n");
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.child.stdin.write(payload + "\n");
  }

  private rejectAll(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }
}
