import { promises as fs } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { isContainerSandbox } from "./docker-sandbox.js";
import { isRemoteSandbox } from "./remote-sandbox.js";
import {
  assertSafeWorkspacePath,
  collectAuthoritativeGitChanges,
  runSafeGit,
  verifyWorkspaceGitIntegrity,
} from "./workspace-security.js";
import {
  FileChange,
  findDeniedPathViolation,
  Issue,
  PluginContext,
  RepoConfig,
  RepoPlugin,
  SandboxConfig,
  SkillDocument,
  WorkspaceHandle,
} from "@ffimpl/core";

async function resolveGitIdentityEnv(cwd: string): Promise<Record<string, string | undefined>> {
  const extra: Record<string, string | undefined> = {};
  const hasName =
    Boolean(process.env.GIT_AUTHOR_NAME) ||
    Boolean(
      await runSafeGit(cwd, ["config", "user.name"])
        .then((r) => r.trim())
        .catch(() => "")
    );
  const hasEmail =
    Boolean(process.env.GIT_AUTHOR_EMAIL) ||
    Boolean(
      await runSafeGit(cwd, ["config", "user.email"])
        .then((r) => r.trim())
        .catch(() => "")
    );

  if (!hasName) {
    extra.GIT_AUTHOR_NAME = "Software Factory";
    extra.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME ?? "Software Factory";
  }
  if (!hasEmail) {
    extra.GIT_AUTHOR_EMAIL = "ffimpl@example.invalid";
    extra.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL ?? "ffimpl@example.invalid";
  }
  return extra;
}

function validateBranchName(branch: string | undefined): string {
  const clean = (branch ?? "main").trim();
  if (!clean || clean.startsWith("-") || /\s/.test(clean) || clean.includes("..")) {
    throw new Error(`Security violation: invalid git default_branch "${branch ?? ""}"`);
  }
  return clean;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const needsIdentity =
    args[0] === "commit" ||
    args[0] === "merge" ||
    args[0] === "worktree" ||
    args[0] === "checkout" ||
    args[0] === "clone";
  const extraEnv = needsIdentity ? await resolveGitIdentityEnv(cwd) : undefined;
  const stdout = await runSafeGit(cwd, args, { extraEnv });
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
      const defaultBranch = validateBranchName(repoConfig.default_branch);
      await this.ensureGitRepo(repoDir, defaultBranch);
      const { agentsMd, catalogInfo } = await this.readContext(repoConfig, ctx);

      const isolated = Boolean(
        sandboxConfig &&
          (sandboxConfig.plugin === "git-worktree" ||
            isContainerSandbox(sandboxConfig) ||
            isRemoteSandbox(sandboxConfig))
      );
      const slug = issue.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-");

      if (!isolated) {
        const baseCommitSha = await runGit(repoDir, ["rev-parse", "HEAD"]).catch(() => undefined);
        return {
          id: `ws-${slug}`,
          branch: defaultBranch,
          path: repoDir,
          isolated: false,
          changes: [],
          agentsMd,
          catalogInfo,
          sandbox: sandboxConfig,
          baseCommitSha,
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

      let separateGitDir: string | undefined;
      if (workspaceMode === "clone") {
        // Isolated shallow clone with `--separate-git-dir` stored OUTSIDE the container workspace mount:
        // the workspace receives only a `.git` pointer file (which container sandboxes mask read-only),
        // so containerized workers cannot tamper with `.git/config`, hooks, or object history.
        const gitDirsRoot = path.join(sandboxRoot, ".git-dirs");
        await fs.mkdir(gitDirsRoot, { recursive: true });
        separateGitDir = path.join(gitDirsRoot, `${slug}-${uniqueSuffix}.git`);
        await runGit(sandboxRoot, [
          "clone",
          "--no-hardlinks",
          "--depth",
          "1",
          "--separate-git-dir",
          separateGitDir,
          "--branch",
          defaultBranch,
          `file://${repoDir}`,
          worktreeDir,
        ]);
        await runGit(worktreeDir, ["checkout", "-b", branch]);
      } else {
        await runGit(repoDir, ["worktree", "add", "-b", branch, worktreeDir, defaultBranch]);
      }

      const baseCommitSha = await runGit(worktreeDir, ["rev-parse", "HEAD"]).catch(() => undefined);

      return {
        id: `ws-${slug}-${uniqueSuffix}`,
        branch,
        path: worktreeDir,
        isolated: true,
        workspaceMode,
        ...(separateGitDir ? { gitDir: separateGitDir } : {}),
        changes: [],
        agentsMd,
        catalogInfo,
        sandbox: sandboxConfig,
        baseCommitSha,
      };
    });
  }

  async inspectWorkspaceChanges(
    _repoConfig: RepoConfig,
    _ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<FileChange[]> {
    return collectAuthoritativeGitChanges(workspace.path, workspace.baseCommitSha);
  }

  async applyChanges(
    _repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    changes: FileChange[]
  ): Promise<WorkspaceHandle> {
    const merged = [...workspace.changes];

    for (const ch of changes) {
      if (ch.deleted) {
        const { absPath } = await assertSafeWorkspacePath(workspace.path, ch.path, {
          mode: "delete",
          blockGit: true,
          enforceDenyPaths: true,
          denyPaths: ctx.trust?.deny_paths,
        });
        await fs.rm(absPath, { force: true });
      } else {
        const { absPath } = await assertSafeWorkspacePath(workspace.path, ch.path, {
          mode: "write",
          blockGit: true,
          enforceDenyPaths: true,
          denyPaths: ctx.trust?.deny_paths,
        });
        await fs.mkdir(path.dirname(absPath), { recursive: true });
        await fs.writeFile(absPath, ch.content, "utf8");
      }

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
      await verifyWorkspaceGitIntegrity(workspace.path, workspace.workspaceMode);
      const authoritativeChanges = await collectAuthoritativeGitChanges(
        workspace.path,
        workspace.baseCommitSha
      );
      const denyHit = findDeniedPathViolation(authoritativeChanges, ctx.trust?.deny_paths);
      if (denyHit) {
        throw new Error(
          `Security violation: refusing to merge workspace because "${denyHit.path}" matches protected pattern "${denyHit.pattern}"`
        );
      }

      const defaultBranch = validateBranchName(repoConfig.default_branch);

      // Stage and commit inside workspace (works for both isolated worktree and direct repo)
      await runGit(workspace.path, ["add", "-A"]);
      const status = await runGit(workspace.path, ["status", "--porcelain"]);
      if (status.length > 0) {
        await runGit(workspace.path, ["commit", "-m", `${issue.id}: ${issue.title}`]);
      }

      if (workspace.isolated) {
        // For isolated clones, fetch the isolated branch back into the parent repo first
        if (workspace.workspaceMode === "clone") {
          await runGit(repoDir, [
            "fetch",
            workspace.gitDir ?? workspace.path,
            `${workspace.branch}:${workspace.branch}`,
          ]);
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
        if (workspace.gitDir) {
          await fs.rm(workspace.gitDir, { recursive: true, force: true });
        }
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
    let full: string;
    try {
      const safe = await assertSafeWorkspacePath(ctx.baseDir, skillPath, {
        mode: "read",
        blockGit: true,
      });
      full = safe.absPath;
    } catch {
      return undefined;
    }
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
