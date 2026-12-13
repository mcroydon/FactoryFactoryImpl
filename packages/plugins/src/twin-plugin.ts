import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  PluginContext,
  sanitizeInjectedEnv,
  scrubHostEnv,
  TwinConfig,
  TwinHandle,
  TwinPlugin,
} from "@ffimpl/core";

const execFileAsync = promisify(execFile);

async function waitForReadyUrl(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
    } catch {
      // still starting up
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Digital Twin readiness probe timed out after ${timeoutMs}ms waiting for ${url}`);
}

export function normalizeTwinPortMapping(port: string): string {
  const trimmed = port.trim();
  // Prefix unprefixed `hostPort:containerPort` mappings with `127.0.0.1:` so twins never expose on 0.0.0.0 by default
  if (/^\d+(?:-\d+)?:\d+(?:-\d+)?(?:\/(?:tcp|udp))?$/i.test(trimmed)) {
    return `127.0.0.1:${trimmed}`;
  }
  return trimmed;
}

/**
 * Local Process Digital Twin Plugin (`twins.<name>.plugin: process`)
 *
 * Inspired by StrongDM's Digital Twin Universe (DTU): spins up local behavioral
 * mock servers (e.g. fake Stripe/Okta/Postgres twin) before gates/holdouts run,
 * waits for `ready_url`, exports `TWIN_<NAME>_URL` + `env`, and tears down cleanly.
 */
export class ProcessTwinPlugin implements TwinPlugin {
  readonly name = "process";

  async start(name: string, config: TwinConfig, ctx: PluginContext): Promise<TwinHandle> {
    if (!config.command) {
      throw new Error(`Process twin "${name}" requires a \`command\` property`);
    }

    const exportedEnv: Record<string, string> = sanitizeInjectedEnv({ ...(config.env ?? {}) });
    if (config.ready_url) {
      exportedEnv[`TWIN_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_URL`] = config.ready_url;
    }

    const baseEnv =
      ctx.trust?.scrub_host_env === false ? { ...process.env } : scrubHostEnv(process.env);
    const child = spawn(config.command, {
      cwd: ctx.baseDir,
      shell: true,
      env: { ...baseEnv, ...exportedEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    const stop = async () => {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // already dead
            }
            resolve();
          }, 1500);
          child.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    };

    try {
      if (config.ready_url) {
        await waitForReadyUrl(config.ready_url, config.startup_timeout_ms ?? 15_000);
      } else {
        // Brief settle window so immediate spawn errors surface cleanly
        await new Promise((r) => setTimeout(r, 150));
        if (child.exitCode !== null && child.exitCode !== 0) {
          throw new Error(`Process twin "${name}" exited early (${child.exitCode}): ${stderr.trim()}`);
        }
      }
    } catch (err) {
      await stop();
      throw err;
    }

    return {
      name,
      plugin: this.name,
      url: config.ready_url,
      env: exportedEnv,
      stop,
    };
  }
}

/**
 * Containerized Docker Digital Twin Plugin (`twins.<name>.plugin: docker`)
 *
 * Launches an ephemeral detached container (`docker run -d --rm ...`) and stops
 * it cleanly when the factory run completes.
 */
export class DockerTwinPlugin implements TwinPlugin {
  readonly name = "docker";

  async start(name: string, config: TwinConfig): Promise<TwinHandle> {
    if (!config.image) {
      throw new Error(`Docker twin "${name}" requires an \`image\` property`);
    }
    const dockerBin = typeof config.docker_bin === "string" ? config.docker_bin : "docker";
    const containerName = `ff-twin-${name.replace(/[^a-z0-9-]/gi, "")}-${Date.now().toString(36)}`;
    const args: string[] = [
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "512m",
    ];

    for (const port of config.ports ?? []) {
      args.push("-p", normalizeTwinPortMapping(port));
    }
    const safeEnv = sanitizeInjectedEnv(config.env ?? {});
    for (const k of Object.keys(safeEnv)) {
      args.push("-e", k);
    }
    args.push(config.image);
    if (config.command) {
      args.push("sh", "-c", config.command);
    }

    await execFileAsync(dockerBin, args, { env: { ...process.env, ...safeEnv } });

    const exportedEnv: Record<string, string> = { ...safeEnv };
    if (config.ready_url) {
      exportedEnv[`TWIN_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_URL`] = config.ready_url;
    }

    const stop = async () => {
      await execFileAsync(dockerBin, ["stop", containerName]).catch(() => undefined);
    };

    try {
      if (config.ready_url) {
        await waitForReadyUrl(config.ready_url, config.startup_timeout_ms ?? 20_000);
      }
    } catch (err) {
      await stop();
      throw err;
    }

    return {
      name,
      plugin: this.name,
      url: config.ready_url,
      env: exportedEnv,
      stop,
    };
  }
}

/**
 * Lightweight Mock Twin Plugin (`twins.<name>.plugin: mock`) for tests/demos.
 */
export class MockTwinPlugin implements TwinPlugin {
  readonly name = "mock";

  async start(name: string, config: TwinConfig): Promise<TwinHandle> {
    const url = config.ready_url ?? `http://mock-twin.${name}.local`;
    return {
      name,
      plugin: this.name,
      url,
      env: {
        [`TWIN_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_URL`]: url,
        ...(config.env ?? {}),
      },
      stop: async () => undefined,
    };
  }
}
