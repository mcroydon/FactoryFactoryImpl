import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { SandboxConfig, scrubHostEnv, WorkspaceHandle } from "@ffimpl/core";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  containerized: boolean;
}

/**
 * Builds the exact `docker run` argument vector for executing a command inside an
 * ephemeral, network-isolated container mounting only the isolated git worktree.
 *
 * Stripe Minions / devbox pattern: isolates processes, filesystem, and network
 * so untrusted agent-generated code or tests cannot touch host credentials.
 */
export function buildDockerRunArgs(
  workspaceDir: string,
  command: string,
  sandbox: SandboxConfig,
  passEnv: Record<string, string> = {}
): string[] {
  const image = sandbox.image ?? "node:26-alpine";
  const network = sandbox.network ?? "none";
  const workdir = sandbox.workdir ?? "/workspace";
  const memory = typeof sandbox.memory === "string" ? sandbox.memory : "1g";
  const pidsLimit =
    typeof sandbox.pids_limit === "number" || typeof sandbox.pids_limit === "string"
      ? String(sandbox.pids_limit)
      : "128";

  const args: string[] = [
    "run",
    "--rm",
    "--network",
    network,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit",
    pidsLimit,
    "--memory",
    memory,
    "-v",
    `${workspaceDir}:${workdir}`,
    "-w",
    workdir,
  ];

  for (const [k, v] of Object.entries(passEnv)) {
    args.push("-e", `${k}=${v}`);
  }

  args.push(image, "sh", "-c", command);
  return args;
}

/**
 * Executes a shell command either inside an ephemeral Docker container (when
 * `workspace.sandbox?.plugin === "docker"`) or directly in the isolated worktree.
 */
export async function runInWorkspaceSandbox(
  workspace: WorkspaceHandle,
  command: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 120_000,
  scrubEnv = true
): Promise<SandboxExecResult> {
  if (workspace.sandbox?.plugin === "docker") {
    const dockerBin =
      typeof workspace.sandbox.docker_bin === "string" ? workspace.sandbox.docker_bin : "docker";
    const args = buildDockerRunArgs(workspace.path, command, workspace.sandbox, extraEnv);
    try {
      const { stdout, stderr } = await execFileAsync(dockerBin, args, { timeout: timeoutMs });
      return { stdout, stderr, exitCode: 0, containerized: true };
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? e.message ?? "",
        exitCode: typeof e.code === "number" ? e.code : 1,
        containerized: true,
      };
    }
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
