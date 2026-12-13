import { exec, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { SandboxConfig, scrubHostEnv, WorkspaceHandle } from "@ffimpl/core";
import { isRemoteSandbox, runInRemoteSandbox } from "./remote-sandbox.js";

const execAsync = promisify(exec);
const MAX_CONTAINER_OUTPUT_BYTES = 16 * 1024 * 1024;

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
  /** Optional deterministic/generated container name for reliable timeout cleanup (`docker rm -f`). */
  containerName?: string;
}

export type ContainerSandboxPlugin = "docker" | "podman" | "apple-container";

export function isContainerSandbox(sandbox?: SandboxConfig): boolean {
  return (
    sandbox?.plugin === "docker" ||
    sandbox?.plugin === "podman" ||
    sandbox?.plugin === "apple-container"
  );
}

export function resolveContainerBin(sandbox: SandboxConfig): string {
  if (typeof sandbox.runtime_bin === "string" && sandbox.runtime_bin.trim()) {
    return sandbox.runtime_bin.trim();
  }
  if (typeof sandbox.docker_bin === "string" && sandbox.docker_bin.trim()) {
    return sandbox.docker_bin.trim();
  }
  if (sandbox.plugin === "podman") return "podman";
  if (sandbox.plugin === "apple-container") return "container";
  return "docker";
}

/**
 * Resolves the non-root UID:GID used for OCI container runs.
 * - Honors explicit `sandbox.user` when set.
 * - On Linux hosts running as a non-root user, matches host `uid:gid` so bind-mounted
 *   workspaces (e.g. GitHub Actions `runner` UID 1001) remain writable without EACCES.
 * - On macOS/Windows/root hosts, defaults to `"1000:1000"`.
 */
export function resolveDefaultContainerUser(sandbox?: SandboxConfig): string {
  if (typeof sandbox?.user === "string" && sandbox.user.trim()) {
    return sandbox.user.trim();
  }
  if (
    process.platform === "linux" &&
    typeof process.getuid === "function" &&
    typeof process.getgid === "function"
  ) {
    const uid = process.getuid();
    const gid = process.getgid();
    if (uid > 0 && gid > 0) {
      return `${uid}:${gid}`;
    }
  }
  return "1000:1000";
}

/**
 * Builds the exact container `run` argument vector for executing a command inside an
 * ephemeral, hardened container (`docker`, rootless `podman`, or macOS `apple-container`)
 * mounting only the isolated workspace.
 *
 * Enforces:
 *   - `--rm` (ephemeral container teardown)
 *   - `--network none` by default (zero outbound network)
 *   - For OCI (`docker` / `podman`): `--cap-drop=ALL`, `--security-opt=no-new-privileges`,
 *     `--pids-limit 128`, `--memory 1g`, `--cpus 2`, `--read-only` + `/tmp` tmpfs
 *   - For macOS `apple-container` (Virtualization.framework microVM): `--network`, `--memory`,
 *     `--cpus`, `--volume`, `--workdir`, `--env`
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

  if (sandbox.plugin === "apple-container") {
    const args: string[] = ["run", "--rm"];
    if (options.interactiveStdin) {
      args.push("-i");
    }
    args.push("--network", network, "--memory", memory, "--cpus", cpus);
    const wsMount = options.workspaceReadOnly
      ? `${workspaceDir}:${workdir}:ro`
      : `${workspaceDir}:${workdir}`;
    args.push("--volume", wsMount);
    if (!options.workspaceReadOnly) {
      try {
        const gitPath = path.join(workspaceDir, ".git");
        if (lstatSync(gitPath).isFile()) {
          args.push("--volume", `${gitPath}:${workdir}/.git:ro`);
        }
      } catch {
        // No .git pointer file present
      }
    }
    for (const mount of options.extraMounts ?? []) {
      args.push("--volume", mount);
    }
    args.push("--workdir", workdir);
    for (const [k, v] of Object.entries(passEnv)) {
      args.push("--env", `${k}=${v}`);
    }
    args.push(image);
    if (options.argv && options.argv.length > 0) {
      args.push(...options.argv);
    } else {
      args.push("sh", "-c", command);
    }
    return args;
  }

  const args: string[] = ["run", "--rm"];
  if (options.containerName) {
    args.push("--name", options.containerName);
  }
  if (options.interactiveStdin) {
    args.push("-i");
  }

  const containerUser = resolveDefaultContainerUser(sandbox);

  args.push(
    "--user",
    containerUser,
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
    args.push(
      sandbox.plugin === "podman"
        ? "--add-host=host.docker.internal:host-gateway"
        : "--add-host=host.docker.internal:host-gateway"
    );
  }

  if (readOnly) {
    args.push("--read-only", "--tmpfs", "/tmp:rw,nosuid,size=256m");
  }

  const wsMount = options.workspaceReadOnly
    ? `${workspaceDir}:${workdir}:ro`
    : `${workspaceDir}:${workdir}`;
  args.push("-v", wsMount);
  if (!options.workspaceReadOnly) {
    try {
      const gitPath = path.join(workspaceDir, ".git");
      if (lstatSync(gitPath).isFile()) {
        args.push("-v", `${gitPath}:${workdir}/.git:ro`);
      }
    } catch {
      // No .git pointer file present
    }
  }

  for (const mount of options.extraMounts ?? []) {
    args.push("-v", mount);
  }

  args.push("-w", workdir);

  const effectiveEnv: Record<string, string> = {
    ...(readOnly ? { HOME: "/tmp" } : {}),
    ...passEnv,
  };
  for (const k of Object.keys(effectiveEnv)) {
    // Pass key name only so secret values are inherited from child process env and never exposed in `ps` argv
    args.push("-e", k);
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
  stdinPayload?: string,
  childEnv?: NodeJS.ProcessEnv,
  containerName?: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(childEnv ? { env: childEnv } : {}),
    });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        if (containerName) {
          try {
            const rm = spawn(bin, ["rm", "-f", containerName], { stdio: "ignore" });
            rm.on("error", () => undefined);
          } catch {
            // ignore cleanup errors
          }
        }
        resolve({ stdout, stderr: `${stderr}\nContainer command timed out after ${timeoutMs}ms`.trim(), exitCode: 124 });
      }
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (stdoutBytes < MAX_CONTAINER_OUTPUT_BYTES) {
        const remaining = MAX_CONTAINER_OUTPUT_BYTES - stdoutBytes;
        const slice = d.length > remaining ? d.subarray(0, remaining) : d;
        stdout += slice.toString("utf8");
        stdoutBytes += slice.length;
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderrBytes < MAX_CONTAINER_OUTPUT_BYTES) {
        const remaining = MAX_CONTAINER_OUTPUT_BYTES - stderrBytes;
        const slice = d.length > remaining ? d.subarray(0, remaining) : d;
        stderr += slice.toString("utf8");
        stderrBytes += slice.length;
      }
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when container exits before stdin finishes writing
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
  if (workspace.sandbox && isRemoteSandbox(workspace.sandbox)) {
    return runInRemoteSandbox(
      workspace,
      command,
      extraEnv,
      timeoutMs,
      Boolean(dockerOptions.workspaceReadOnly)
    );
  }

  if (workspace.sandbox && isContainerSandbox(workspace.sandbox)) {
    const bin = resolveContainerBin(workspace.sandbox);
    const isOci = workspace.sandbox.plugin !== "apple-container";
    const containerName = isOci
      ? dockerOptions.containerName ?? `ffimpl-${randomBytes(6).toString("hex")}`
      : undefined;
    const args = buildDockerRunArgs(workspace.path, command, workspace.sandbox, extraEnv, {
      ...dockerOptions,
      containerName,
      interactiveStdin: dockerOptions.interactiveStdin ?? dockerOptions.stdin !== undefined,
    });
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(workspace.sandbox.read_only !== false ? { HOME: "/tmp" } : {}),
      ...extraEnv,
    };
    const res = await spawnBuffered(bin, args, timeoutMs, dockerOptions.stdin, childEnv, containerName);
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
