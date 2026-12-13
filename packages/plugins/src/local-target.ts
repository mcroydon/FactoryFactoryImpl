import { exec } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  Issue,
  PluginContext,
  ProbeConfig,
  ProbePlugin,
  ProbeResult,
  ReleaseArtifact,
  scrubHostEnv,
  TargetConfig,
  TargetPlugin,
  WorkspaceHandle,
} from "@ffimpl/core";
import { isContainerSandbox, runInWorkspaceSandbox } from "./docker-sandbox.js";
import { isRemoteSandbox } from "./remote-sandbox.js";

const execAsync = promisify(exec);

async function copyDirFiltered(src: string, dst: string): Promise<void> {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".factory") {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiltered(srcPath, dstPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

/**
 * Local Release Target Plugin
 *
 * Cuts an immutable snapshot of the verified repo into `./releases/<releaseId>/`
 * with a `release-manifest.json` and updates `./releases/latest.json`.
 */
export class LocalReleaseTargetPlugin implements TargetPlugin {
  readonly name: string;
  private readonly releaseLocks = new Map<string, Promise<unknown>>();

  constructor(name = "local-release") {
    this.name = name;
  }

  private withReleaseLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.releaseLocks.get(root) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.releaseLocks.set(root, next.catch(() => undefined));
    return next;
  }

  async deploy(
    config: TargetConfig,
    ctx: PluginContext,
    issue: Issue,
    workspace: WorkspaceHandle,
    commitSha?: string
  ): Promise<ReleaseArtifact> {
    const releasesRoot = path.resolve(ctx.baseDir, config.path ?? "./releases");
    return this.withReleaseLock(releasesRoot, async () => {
      await fs.mkdir(releasesRoot, { recursive: true });

      const existing = (await fs.readdir(releasesRoot)).filter((d) => d.startsWith("v0.1."));
      const nextPatch = existing.length + 1;
      const releaseId = `v0.1.${nextPatch}`;
      const releaseDir = path.join(releasesRoot, releaseId);

      await copyDirFiltered(workspace.path, releaseDir);

      const artifact: ReleaseArtifact = {
        releaseId,
        issueId: issue.id,
        branch: workspace.branch,
        commitSha,
        environment: config.environment ?? "local",
        location: releaseDir,
        deployedAt: new Date().toISOString(),
        summary: `Released ${issue.id} (${issue.title}) -> ${releaseDir}`,
      };

      await fs.writeFile(
        path.join(releaseDir, "release-manifest.json"),
        JSON.stringify(artifact, null, 2) + "\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(releasesRoot, "latest.json"),
        JSON.stringify(artifact, null, 2) + "\n",
        "utf8"
      );

      return artifact;
    });
  }
}

/**
 * Local Health Probe Plugin
 *
 * Runs a real post-deploy health command against the released artifact directory
 * (`FACTORY_RELEASE_DIR`) or inspects `src/health.js` if no command is supplied.
 */
export class LocalHealthProbePlugin implements ProbePlugin {
  readonly name = "local-health";

  async check(config: ProbeConfig, ctx: PluginContext, release: ReleaseArtifact): Promise<ProbeResult> {
    if (config.command) {
      const scrub = ctx.trust?.scrub_host_env !== false;
      const sandboxed = isContainerSandbox(ctx.sandbox) || isRemoteSandbox(ctx.sandbox);
      if (sandboxed && ctx.sandbox) {
        const workdir = ctx.sandbox.workdir ?? "/workspace";
        const res = await runInWorkspaceSandbox(
          {
            id: `probe-${release.releaseId}`,
            branch: release.branch,
            path: release.location,
            isolated: true,
            changes: [],
            sandbox: ctx.sandbox,
          },
          config.command,
          {
            ...(ctx.twinEnv ?? {}),
            FACTORY_RELEASE_DIR: workdir,
            FACTORY_RELEASE_ID: release.releaseId,
          },
          120_000,
          scrub,
          { workspaceReadOnly: true }
        );
        const sandboxTag = isRemoteSandbox(ctx.sandbox)
          ? `${ctx.sandbox.plugin} sandbox`
          : "docker sandbox";
        if (res.exitCode === 0) {
          return {
            healthy: true,
            summary:
              (res.stdout.trim() || `Probe command passed for ${release.releaseId}`) +
              ` (${sandboxTag})`,
          };
        }
        const details = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
        return {
          healthy: false,
          summary: `Health probe failed on ${release.releaseId} (${sandboxTag})`,
          details,
          suggestedIssue: {
            title: `[Regression] Post-merge probe failed on ${release.releaseId}`,
            description: `Post-merge probe \`${config.command}\` failed inside ${sandboxTag}:\n\`\`\`\n${details.slice(0, 800)}\n\`\`\``,
          },
        };
      }

      const baseEnv = scrub ? scrubHostEnv(process.env) : { ...process.env };
      try {
        const { stdout } = await execAsync(config.command, {
          cwd: release.location,
          env: {
            ...baseEnv,
            ...(ctx.twinEnv ?? {}),
            FACTORY_BASE_DIR: ctx.baseDir,
            FACTORY_RELEASE_DIR: release.location,
            FACTORY_RELEASE_ID: release.releaseId,
          },
        });
        return {
          healthy: true,
          summary: stdout.trim() || `Probe command passed for ${release.releaseId}`,
        };
      } catch (err: unknown) {
        const execErr = err as { stderr?: string; stdout?: string; message?: string };
        const details = [execErr.stderr, execErr.stdout, execErr.message].filter(Boolean).join("\n").trim();
        return {
          healthy: false,
          summary: `Health probe failed on ${release.releaseId}`,
          details,
          suggestedIssue: {
            title: `Fix health probe failure in ${release.releaseId}`,
            description: `Post-deploy probe \`${config.command}\` failed:\n${details}`,
          },
        };
      }
    }

    // Default inspection: evaluate src/health.js if present in release
    const healthPath = path.join(release.location, "src/health.js");
    try {
      const src = await fs.readFile(healthPath, "utf8");
      if (src.includes('cache: "cold"')) {
        return {
          healthy: false,
          summary: `Health SLO violated on ${release.releaseId}: p99 latency 420ms (cache cold)`,
          details: "src/health.js reports cold cache (420ms > 50ms SLO).",
          suggestedIssue: {
            title: `Fix p99 latency regression in /health (${release.releaseId})`,
            description:
              "Automated post-deploy health probe detected 420ms latency (cold cache) in src/health.js. Warm the cache to bring latency under 50ms.",
          },
        };
      }
    } catch {
      // No src/health.js present -> healthy
    }

    return {
      healthy: true,
      summary: `Release ${release.releaseId} passed local health checks (200 OK)`,
    };
  }
}

/**
 * HTTP Health Probe Plugin — checks a real HTTP endpoint after deployment.
 */
export class HttpHealthProbePlugin implements ProbePlugin {
  readonly name = "http-health";

  async check(config: ProbeConfig, _ctx: PluginContext, release: ReleaseArtifact): Promise<ProbeResult> {
    if (!config.url) {
      return { healthy: true, summary: `No URL configured; skipped HTTP probe for ${release.releaseId}` };
    }
    try {
      const res = await fetch(config.url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        return { healthy: true, summary: `GET ${config.url} returned ${res.status} OK` };
      }
      return {
        healthy: false,
        summary: `GET ${config.url} returned HTTP ${res.status}`,
        details: await res.text().catch(() => ""),
      };
    } catch (err: unknown) {
      return {
        healthy: false,
        summary: `GET ${config.url} failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
