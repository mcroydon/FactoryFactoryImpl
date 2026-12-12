import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { isContainerSandbox } from "./docker-sandbox.js";
import {
  FileChange,
  Issue,
  PluginContext,
  RepoConfig,
  RepoPlugin,
  SandboxConfig,
  SkillDocument,
  WorkspaceHandle,
} from "@ffimpl/core";

const execFileAsync = promisify(execFile);

async function resolveGitIdentityEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const hasName =
    Boolean(env.GIT_AUTHOR_NAME) ||
    Boolean(
      await execFileAsync("git", ["config", "user.name"], { cwd })
        .then((r) => r.stdout.trim())
        .catch(() => "")
    );
  const hasEmail =
    Boolean(env.GIT_AUTHOR_EMAIL) ||
    Boolean(
      await execFileAsync("git", ["config", "user.email"], { cwd })
        .then((r) => r.stdout.trim())
        .catch(() => "")
    );

  if (!hasName) {
    env.GIT_AUTHOR_NAME = "Software Factory";
    env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "Software Factory";
  }
  if (!hasEmail) {
    env.GIT_AUTHOR_EMAIL = "ffimpl@example.invalid";
    env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "ffimpl@example.invalid";
  }
  return env;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const env =
    args[0] === "commit" || args[0] === "merge" ? await resolveGitIdentityEnv(cwd) : { ...process.env };
  const { stdout } = await execFileAsync("git", args, { cwd, env });
  return stdout.trim();
}

async function readFileOptional(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Local Git Repository + Worktree Sandbox Plugin
 *
 * Uses real `git` and `git worktree` commands so parallel workers operate on
 * isolated branches without polluting `main`, while automatically loading
 * repo-level `AGENTS.md`, `catalog-info.yaml`, and AAIF `SKILL.md` files.
 */
export class LocalGitRepoPlugin implements RepoPlugin {
  readonly name = "local-git";
  private readonly repoLocks = new Map<string, Promise<unknown>>();

  /**
   * Merge Queue / Repo Mutex:
   * Parallel workers code & test simultaneously in isolated git worktrees,
   * while mutations against the shared `.git` object store (worktree add/merge/remove)
   * are serialized cleanly to prevent `.git/index.lock` races!
   */
  private withRepoLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoDir) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.repoLocks.set(repoDir, next.catch(() => undefined));
    return next;
  }

  private resolveRepoDir(config: RepoConfig, ctx: PluginContext): string {
    return path.resolve(ctx.baseDir, config.path ?? "./repo");
  }

  private async ensureGitRepo(repoDir: string, defaultBranch: string): Promise<void> {
    const gitDir = path.join(repoDir, ".git");
    try {
      await fs.access(gitDir);
    } catch {
      await fs.mkdir(repoDir, { recursive: true });
      await runGit(repoDir, ["init", "-b", defaultBranch]);
      const entries = await fs.readdir(repoDir);
      const nonGit = entries.filter((e) => e !== ".git");
      if (nonGit.length === 0) {
        await fs.writeFile(path.join(repoDir, "README.md"), "# Factory Repo\n", "utf8");
      }
      await runGit(repoDir, ["add", "-A"]);
      await runGit(repoDir, ["commit", "-m", "Initial commit"]);
    }
  }

  async readContext(config: RepoConfig, ctx: PluginContext): Promise<{ agentsMd?: string; catalogInfo?: string }> {
    const repoDir = this.resolveRepoDir(config, ctx);
    const [agentsMd, catalogInfo] = await Promise.all([
      readFileOptional(path.join(repoDir, "AGENTS.md")),
      readFileOptional(path.join(repoDir, "catalog-info.yaml")),
    ]);
    return { agentsMd, catalogInfo };
  }

  async createWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    issue: Issue
  ): Promise<WorkspaceHandle> {
    const repoDir = this.resolveRepoDir(repoConfig, ctx);
    return this.withRepoLock(repoDir, async () => {
      const defaultBranch = repoConfig.default_branch ?? "main";
      await this.ensureGitRepo(repoDir, defaultBranch);
      const { agentsMd, catalogInfo } = await this.readContext(repoConfig, ctx);

      const isolated = Boolean(
        sandboxConfig && (sandboxConfig.plugin === "git-worktree" || isContainerSandbox(sandboxConfig))
      );
      const slug = issue.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-");

      if (!isolated) {
        return {
          id: `ws-${slug}`,
          branch: defaultBranch,
          path: repoDir,
          isolated: false,
          changes: [],
          agentsMd,
          catalogInfo,
          sandbox: sandboxConfig,
        };
      }

      const workspaceMode: "worktree" | "clone" = sandboxConfig?.workspace_mode ?? "worktree";
      const sandboxRoot = path.resolve(
        ctx.baseDir,
        sandboxConfig?.root ?? (workspaceMode === "clone" ? "./.factory/clones" : "./.factory/worktrees")
      );
      await fs.mkdir(sandboxRoot, { recursive: true });

      const uniqueSuffix = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
      const branch = `factory/${slug}-${uniqueSuffix}`;
      const worktreeDir = path.join(sandboxRoot, `${slug}-${uniqueSuffix}`);

      if (workspaceMode === "clone") {
        // Container-native self-contained shallow clone (real `.git/` directory inside `/workspace`,
        // zero dependency on host `.git/worktrees/*` pointers)
        await runGit(sandboxRoot, [
          "clone",
          "--no-hardlinks",
          "--depth",
          "1",
          "--branch",
          defaultBranch,
          `file://${repoDir}`,
          worktreeDir,
        ]);
        await runGit(worktreeDir, ["checkout", "-b", branch]);
      } else {
        await runGit(repoDir, ["worktree", "add", "-b", branch, worktreeDir, defaultBranch]);
      }

      return {
        id: `ws-${slug}-${uniqueSuffix}`,
        branch,
        path: worktreeDir,
        isolated: true,
        workspaceMode,
        changes: [],
        agentsMd,
        catalogInfo,
        sandbox: sandboxConfig,
      };
    });
  }

  private async assertSafeWorkspaceTarget(workspaceRoot: string, relPath: string): Promise<string> {
  const realRoot = await fs.realpath(workspaceRoot);
  const fullPath = path.resolve(realRoot, relPath);
  const relCheck = path.relative(realRoot, fullPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new Error(`Security violation: "${relPath}" escapes workspace root`);
  }

  // Walk existing parent components to verify no symlink escapes the workspace root
  let cursor = path.dirname(fullPath);
  while (cursor.length >= realRoot.length) {
    const realCursor = await fs.realpath(cursor).catch(() => null);
    if (realCursor) {
      const parentRel = path.relative(realRoot, realCursor);
      if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
        throw new Error(`Security violation: symlink in "${relPath}" escapes workspace root`);
      }
      break;
    }
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }

  // Also reject overwriting an existing symlink directly
  const targetLstat = await fs.lstat(fullPath).catch(() => null);
  if (targetLstat?.isSymbolicLink()) {
    throw new Error(`Security violation: refusing to write through symlink "${relPath}"`);
  }

  return fullPath;
}

  async applyChanges(
    _repoConfig: RepoConfig,
    _ctx: PluginContext,
    workspace: WorkspaceHandle,
    changes: FileChange[]
  ): Promise<WorkspaceHandle> {
    const merged = [...workspace.changes];

    for (const ch of changes) {
      const fullPath = await this.assertSafeWorkspaceTarget(workspace.path, ch.path);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, ch.content, "utf8");

      const idx = merged.findIndex((c) => c.path === ch.path);
      if (idx >= 0) merged[idx] = ch;
      else merged.push(ch);
    }

    return { ...workspace, changes: merged };
  }

  async mergeWorkspace(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    issue: Issue
  ): Promise<{ commitSha: string }> {
    const repoDir = this.resolveRepoDir(repoConfig, ctx);
    return this.withRepoLock(repoDir, async () => {
      const defaultBranch = repoConfig.default_branch ?? "main";

      // Stage and commit inside workspace (works for both isolated worktree and direct repo)
      await runGit(workspace.path, ["add", "-A"]);
      const status = await runGit(workspace.path, ["status", "--porcelain"]);
      if (status.length > 0) {
        await runGit(workspace.path, ["commit", "-m", `${issue.id}: ${issue.title}`]);
      }

      if (workspace.isolated) {
        // For container-native clones, fetch the isolated branch back into the parent repo first
        if (workspace.workspaceMode === "clone") {
          await runGit(repoDir, ["fetch", workspace.path, `${workspace.branch}:${workspace.branch}`]);
        }
        // Ensure main repo is on defaultBranch, then merge the isolated branch
        await runGit(repoDir, ["checkout", defaultBranch]);
        await runGit(repoDir, ["merge", "--no-ff", workspace.branch, "-m", `Merge ${workspace.branch} (${issue.id})`]);
      }

      const sha = await runGit(repoDir, ["rev-parse", "--short", "HEAD"]);
      return { commitSha: sha };
    });
  }

  async cleanupWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<void> {
    if (!workspace.isolated || sandboxConfig?.cleanup === false) {
      return;
    }
    const repoDir = this.resolveRepoDir(repoConfig, ctx);
    await this.withRepoLock(repoDir, async () => {
      if (workspace.workspaceMode === "clone") {
        await fs.rm(workspace.path, { recursive: true, force: true });
      } else {
        try {
          await runGit(repoDir, ["worktree", "remove", "--force", workspace.path]);
        } catch {
          await fs.rm(workspace.path, { recursive: true, force: true });
        }
      }
      try {
        await runGit(repoDir, ["branch", "-D", workspace.branch]);
      } catch {
        // Branch may already be gone or unmerged
      }
    });
  }

  async readSkill(ctx: PluginContext, skillPath: string): Promise<SkillDocument | undefined> {
    const full = path.resolve(ctx.baseDir, skillPath);
    const raw = await readFileOptional(full);
    if (!raw) return undefined;

    // Parse AAIF SKILL.md YAML frontmatter if present
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (fmMatch) {
      const meta = (parseYaml(fmMatch[1]) ?? {}) as Record<string, unknown>;
      return {
        path: skillPath,
        name: String(meta.name ?? path.basename(path.dirname(full))),
        description: meta.description ? String(meta.description) : undefined,
        body: fmMatch[2].trim(),
      };
    }

    return {
      path: skillPath,
      name: path.basename(path.dirname(full)),
      body: raw.trim(),
    };
  }
}
