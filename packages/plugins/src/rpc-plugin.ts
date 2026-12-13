import { spawn } from "node:child_process";
import {
  BacklogConfig,
  BacklogPlugin,
  FileChange,
  GateInput,
  GatePlugin,
  GateResult,
  Issue,
  IssueStatus,
  PluginContext,
  ProbeConfig,
  ProbePlugin,
  ProbeResult,
  ReleaseArtifact,
  RepoConfig,
  RepoPlugin,
  SandboxConfig,
  scrubHostEnv,
  SkillDocument,
  TargetConfig,
  TargetPlugin,
  TwinConfig,
  TwinHandle,
  TwinPlugin,
  WorkerInput,
  WorkerPlugin,
  WorkerResult,
  WorkspaceHandle,
} from "@ffimpl/core";

export interface RpcPluginOptions {
  name?: string;
  command?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface RpcPluginDescriptor {
  name?: string;
  version?: string;
  kind?: string;
  description?: string;
}

/**
 * Out-of-Process JSON-RPC 2.0 Stdio Plugin Bridge (all 7 primitives!)
 *
 * Allows writing factory plugins in ANY language (Go, Python, Rust, Bash, Node).
 * The engine sends one newline-delimited JSON-RPC 2.0 request over stdin and reads
 * one JSON-RPC 2.0 response line from stdout:
 *
 *   -> {"jsonrpc":"2.0","id":1,"method":"gate.evaluate","params":{...}}\n
 *   <- {"jsonrpc":"2.0","id":1,"result":{"passed":true,"reason":"ok"}}\n
 */
function splitCommandArgs(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

const MAX_RPC_STDIO_BYTES = 16 * 1024 * 1024;

export async function callStdioRpc<TResult>(
  command: string,
  method: string,
  params: unknown,
  cwd: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 30_000
): Promise<TResult> {
  const argv = splitCommandArgs(command.trim());
  if (argv.length === 0) {
    throw new Error(`RPC plugin command is empty for method "${method}"`);
  }
  const [bin, ...args] = argv;
  return new Promise<TResult>((resolve, reject) => {
    const baseEnv = scrubHostEnv(process.env);
    const child = spawn(bin!, args, {
      cwd,
      shell: false,
      env: { ...baseEnv, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdin.on("error", () => {
      // Prevent unhandled EPIPE on early child exit
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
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
      reject(new Error(`RPC plugin \`${command}\` (${method}) timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_RPC_STDIO_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_RPC_STDIO_BYTES - stdout.length);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_RPC_STDIO_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_RPC_STDIO_BYTES - stderr.length);
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`RPC plugin \`${command}\` (${method}) exited ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        const lines = stdout
          .trim()
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const lastLine = lines.pop() ?? "";
        const payload = JSON.parse(lastLine) as { result?: TResult; error?: { message: string } };
        if (payload.error) {
          reject(new Error(`RPC plugin error (${method}): ${payload.error.message}`));
        } else if (payload.result !== undefined) {
          resolve(payload.result);
        } else {
          reject(new Error(`RPC plugin (${method}) returned empty response: ${stdout}`));
        }
      } catch (err) {
        reject(
          new Error(
            `Failed to parse RPC plugin JSON response (${method}): ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });

    const req = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    child.stdin.write(req + "\n");
    child.stdin.end();
  });
}

/**
 * Optional preflight handshake used by `ffimpl doctor` to verify an external JSON-RPC plugin.
 */
export async function describeRpcPlugin(
  command: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 5_000
): Promise<RpcPluginDescriptor | null> {
  try {
    return await callStdioRpc<RpcPluginDescriptor>(command, "plugin.describe", {}, cwd, extraEnv, timeoutMs);
  } catch {
    return null;
  }
}

export class RpcBacklogPlugin implements BacklogPlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  private cmd(config: BacklogConfig): string {
    const c = this.opts.command ?? (typeof config.command === "string" ? config.command : undefined);
    if (!c) throw new Error(`RPC backlog plugin "${this.name}" requires \`command\``);
    return c;
  }

  async list(config: BacklogConfig, ctx: PluginContext): Promise<Issue[]> {
    return callStdioRpc<Issue[]>(
      this.cmd(config),
      "backlog.list",
      { config, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async updateStatus(
    config: BacklogConfig,
    ctx: PluginContext,
    issueId: string,
    status: IssueStatus,
    note?: string
  ): Promise<Issue> {
    return callStdioRpc<Issue>(
      this.cmd(config),
      "backlog.updateStatus",
      { config, issueId, status, note, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async create(
    config: BacklogConfig,
    ctx: PluginContext,
    issue: Omit<Issue, "id" | "status"> & { id?: string; status?: IssueStatus }
  ): Promise<Issue> {
    return callStdioRpc<Issue>(
      this.cmd(config),
      "backlog.create",
      { config, issue, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }
}

export class RpcRepoPlugin implements RepoPlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  private cmd(config: RepoConfig): string {
    const c = this.opts.command ?? (typeof config.command === "string" ? config.command : undefined);
    if (!c) throw new Error(`RPC repo plugin "${this.name}" requires \`command\``);
    return c;
  }

  async readContext(config: RepoConfig, ctx: PluginContext): Promise<{ agentsMd?: string; catalogInfo?: string }> {
    return callStdioRpc(
      this.cmd(config),
      "repo.readContext",
      { config, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async createWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    issue: Issue
  ): Promise<WorkspaceHandle> {
    return callStdioRpc(
      this.cmd(repoConfig),
      "repo.createWorkspace",
      { repoConfig, sandboxConfig, issue, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async applyChanges(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    changes: FileChange[]
  ): Promise<WorkspaceHandle> {
    return callStdioRpc(
      this.cmd(repoConfig),
      "repo.applyChanges",
      { repoConfig, workspace, changes, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async mergeWorkspace(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    issue: Issue
  ): Promise<{ commitSha: string }> {
    return callStdioRpc(
      this.cmd(repoConfig),
      "repo.mergeWorkspace",
      { repoConfig, workspace, issue, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async cleanupWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<void> {
    await callStdioRpc(
      this.cmd(repoConfig),
      "repo.cleanupWorkspace",
      { repoConfig, sandboxConfig, workspace, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }

  async readSkill(ctx: PluginContext, skillPath: string): Promise<SkillDocument | undefined> {
    if (!this.opts.command) return undefined;
    try {
      return await callStdioRpc<SkillDocument | undefined>(
        this.opts.command,
        "repo.readSkill",
        { skillPath, factoryName: ctx.factoryName },
        ctx.baseDir,
        this.opts.env,
        this.opts.timeoutMs
      );
    } catch {
      return undefined;
    }
  }
}

export class RpcWorkerPlugin implements WorkerPlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  async execute(input: WorkerInput, ctx: PluginContext): Promise<WorkerResult> {
    const command = this.opts.command ?? input.config.command;
    if (!command) {
      throw new Error(`RPC worker "${input.workerId}" requires \`command\` pointing to an executable`);
    }
    return callStdioRpc<WorkerResult>(
      command,
      "worker.execute",
      input,
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }
}

export class RpcGatePlugin implements GatePlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  async evaluate(input: GateInput, ctx: PluginContext): Promise<GateResult> {
    const command = this.opts.command ?? input.config.command;
    if (!command) {
      throw new Error(`RPC gate "${input.gateId}" requires \`command\` pointing to an executable`);
    }
    return callStdioRpc<GateResult>(
      command,
      "gate.evaluate",
      {
        gateId: input.gateId,
        config: input.config,
        issue: input.issue,
        workspace: input.workspace,
        attempt: input.attempt,
        tokensSpentOnIssue: input.tokensSpentOnIssue,
        twinEnv: ctx.twinEnv,
      },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }
}

export class RpcTargetPlugin implements TargetPlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  async deploy(
    config: TargetConfig,
    ctx: PluginContext,
    issue: Issue,
    workspace: WorkspaceHandle,
    commitSha?: string
  ): Promise<ReleaseArtifact> {
    const command = this.opts.command ?? (typeof config.command === "string" ? config.command : undefined);
    if (!command) throw new Error(`RPC target "${this.name}" requires \`command\``);
    return callStdioRpc<ReleaseArtifact>(
      command,
      "target.deploy",
      { config, issue, workspace, commitSha, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }
}

export class RpcProbePlugin implements ProbePlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  async check(config: ProbeConfig, ctx: PluginContext, release: ReleaseArtifact): Promise<ProbeResult> {
    const command = this.opts.command ?? config.command;
    if (!command) throw new Error(`RPC probe "${this.name}" requires \`command\``);
    return callStdioRpc<ProbeResult>(
      command,
      "probe.check",
      { config, release, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
  }
}

export class RpcTwinPlugin implements TwinPlugin {
  readonly name: string;

  constructor(private readonly opts: RpcPluginOptions = {}) {
    this.name = opts.name ?? "rpc";
  }

  async start(name: string, config: TwinConfig, ctx: PluginContext): Promise<TwinHandle> {
    const command = this.opts.command ?? config.command;
    if (!command) throw new Error(`RPC twin "${this.name}" requires \`command\``);
    const started = await callStdioRpc<{ handleId?: string; url?: string; env?: Record<string, string> }>(
      command,
      "twin.start",
      { name, config, factoryName: ctx.factoryName },
      ctx.baseDir,
      this.opts.env,
      this.opts.timeoutMs
    );
    return {
      name,
      plugin: this.name,
      url: started.url,
      env: started.env ?? {},
      stop: async () => {
        await callStdioRpc(
          command,
          "twin.stop",
          { name, handleId: started.handleId, factoryName: ctx.factoryName },
          ctx.baseDir,
          this.opts.env,
          this.opts.timeoutMs
        ).catch(() => undefined);
      },
    };
  }
}
