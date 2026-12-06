import { exec, spawn } from "node:child_process";
import { promisify } from "node:util";
import { SandboxConfig, scrubHostEnv, WorkspaceHandle } from "@ffimpl/core";

const execAsync = promisify(exec);

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  containerized: boolean;
}

export interface DockerRunOptions {
  /** Override container image (e.g. sandbox.agent_image for CLI agents). */
  image?: string;
  /** Override container network mode (default: sandbox.network ?? "none"). */
  network?: string;
  /** Mount workspace directory read-only (used for hidden holdout suites). */
  workspaceReadOnly?: boolean;
  /** Additional bind mounts (`hostPath:containerPath[:ro]`). */
  extraMounts?: string[];
  /** Add `--add-host=host.docker.internal:host-gateway` for host LLM egress proxy access. */
  allowHostGateway?: boolean;
  /** Keep stdin open (`-i`) to pipe data into the container command. */
  interactiveStdin?: boolean;
  /** Direct argv to execute inside the container instead of `sh -c <command>`. */
  argv?: string[];
  /** Optional stdin payload piped when running inside Docker. */
  stdin?: string;
}

/**
 * Builds the exact `docker run` argument vector for executing a command inside an
 * ephemeral, hardened container mounting only the isolated git worktree.
 *
 * Enforces:
 *   - `--rm` (ephemeral container teardown)
 *   - `--network none` by default (zero outbound network)
 *   - `--cap-drop=ALL` & `--security-opt=no-new-privileges`
 *   - `--pids-limit 128`, `--memory 1g`, `--cpus 2`
 *   - `--read-only` rootfs + writable `/tmp` tmpfs + `HOME=/tmp` (unless `read_only: false`)
 */
export function buildDockerRunArgs(
  workspaceDir: string,
  command: string,
  sandbox: SandboxConfig,
  passEnv: Record<string, string> = {},
  options: DockerRunOptions = {}
): string[] {
  const image = options.image ?? sandbox.image ?? "node:26-alpine";
  const network = options.network ?? sandbox.network ?? "none";
  const workdir = sandbox.workdir ?? "/workspace";
  const memory = typeof sandbox.memory === "string" ? sandbox.memory : "1g";
  const cpus =
    typeof sandbox.cpus === "number" || typeof sandbox.cpus === "string"
      ? String(sandbox.cpus)
      : "2";
  const pidsLimit =
    typeof sandbox.pids_limit === "number" || typeof sandbox.pids_limit === "string"
      ? String(sandbox.pids_limit)
      : "128";
  const readOnly = sandbox.read_only !== false;

  const args: string[] = ["run", "--rm"];
  if (options.interactiveStdin) {
    args.push("-i");
  }

  args.push(
    "--network",
    network,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit",
    pidsLimit,
    "--memory",
    memory,
    "--cpus",
    cpus
  );

  if (options.allowHostGateway) {
    args.push("--add-host=host.docker.internal:host-gateway");
  }

  if (readOnly) {
    args.push("--read-only", "--tmpfs", "/tmp:rw,nosuid,size=256m");
  }

  const wsMount = options.workspaceReadOnly
    ? `${workspaceDir}:${workdir}:ro`
    : `${workspaceDir}:${workdir}`;
  args.push("-v", wsMount);

  for (const mount of options.extraMounts ?? []) {
    args.push("-v", mount);
  }

  args.push("-w", workdir);

  const effectiveEnv: Record<string, string> = {
    ...(readOnly ? { HOME: "/tmp" } : {}),
    ...passEnv,
  };
  for (const [k, v] of Object.entries(effectiveEnv)) {
    args.push("-e", `${k}=${v}`);
  }

  args.push(image);
  if (options.argv && options.argv.length > 0) {
    args.push(...options.argv);
  } else {
    args.push("sh", "-c", command);
  }
  return args;
}

function spawnBuffered(
  bin: string,
  args: string[],
  timeoutMs: number,
  stdinPayload?: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        resolve({ stdout, stderr: `${stderr}\nContainer command timed out after ${timeoutMs}ms`.trim(), exitCode: 124 });
      }
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr: err.message, exitCode: 1 });
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code ?? 1 });
      }
    });

    if (stdinPayload !== undefined) {
      child.stdin.write(stdinPayload);
    }
    child.stdin.end();
  });
}

/**
 * Executes a command inside an ephemeral Docker container when
 * `workspace.sandbox?.plugin === "docker"`, or directly in the isolated worktree
 * with host credentials scrubbed.
 */
export async function runInWorkspaceSandbox(
  workspace: WorkspaceHandle,
  command: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 120_000,
  scrubEnv = true,
  dockerOptions: DockerRunOptions = {}
): Promise<SandboxExecResult> {
  if (workspace.sandbox?.plugin === "docker") {
    const dockerBin =
      typeof workspace.sandbox.docker_bin === "string" ? workspace.sandbox.docker_bin : "docker";
    const args = buildDockerRunArgs(workspace.path, command, workspace.sandbox, extraEnv, {
      ...dockerOptions,
      interactiveStdin: dockerOptions.interactiveStdin ?? dockerOptions.stdin !== undefined,
    });
    const res = await spawnBuffered(dockerBin, args, timeoutMs, dockerOptions.stdin);
    return { ...res, containerized: true };
  }

  const baseEnv: NodeJS.ProcessEnv = scrubEnv ? scrubHostEnv(process.env) : { ...process.env };
  const cleanEnv: NodeJS.ProcessEnv = { ...baseEnv, ...extraEnv };
  // Prevent nested `node --test` invocations from inheriting a parent test runner context
  delete cleanEnv.NODE_TEST_CONTEXT;

  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd: workspace.path,
      env: cleanEnv,
      timeout: timeoutMs,
    });
    return { stdout, stderr, exitCode: 0, containerized: false };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
      containerized: false,
    };
  }
}
