import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  BacklogConfig,
  BacklogPlugin,
  FileChange,
  findDeniedPathViolation,
  GateInput,
  GatePlugin,
  GateResult,
  isActorAuthorized,
  Issue,
  IssueStatus,
  parseIssueDependencies,
  PluginContext,
  redactSecrets,
  ReleaseArtifact,
  RepoConfig,
  RepoPlugin,
  SandboxConfig,
  SkillDocument,
  TargetConfig,
  TargetMergeInput,
  TargetMergeReadinessInput,
  TargetMergeReadinessResult,
  TargetMergeResult,
  TargetPlugin,
  WorkspaceHandle,
} from "@ffimpl/core";
import { LocalGitRepoPlugin } from "./local-git.js";
import { resolveGitHubAppInstallationToken } from "./github-app-auth.js";
import {
  collectAuthoritativeGitChanges,
  runSafeGit,
  verifyWorkspaceGitIntegrity,
} from "./workspace-security.js";

const execFileAsync = promisify(execFile);

let cachedGhCliToken: string | null | undefined;

/**
 * Resolves a GitHub token from:
 *   1. Short-lived GitHub App installation token (GITHUB_APP_ID + GITHUB_APP_INSTALLATION_ID + GITHUB_APP_PRIVATE_KEY[_PATH])
 *   2. GITHUB_TOKEN / GH_TOKEN environment variables
 *   3. `gh auth token` CLI fallback
 */
export async function resolveGitHubToken(): Promise<string | undefined> {
  const appToken = await resolveGitHubAppInstallationToken();
  if (appToken) return appToken;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (cachedGhCliToken !== undefined) return cachedGhCliToken ?? undefined;

  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 3000 });
    const token = stdout.trim();
    cachedGhCliToken = token || null;
    return cachedGhCliToken ?? undefined;
  } catch {
    cachedGhCliToken = null;
    return undefined;
  }
}

export function resolveGitHubApiBase(config: Record<string, unknown>): string {
  const custom = typeof config.api_url === "string" ? config.api_url : process.env.GITHUB_API_URL;
  return (custom ?? "https://api.github.com").replace(/\/$/, "");
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function resolveRepoSlug(config: Record<string, unknown>): string {
  const repo = typeof config.repo === "string" ? config.repo.trim() : undefined;
  if (repo) {
    if (!REPO_SLUG_RE.test(repo) || repo.includes("..")) {
      throw new Error(`Invalid GitHub repo slug "${repo}" (expected "owner/name").`);
    }
    return repo;
  }
  const remote = typeof config.remote === "string" ? config.remote : undefined;
  if (remote) {
    const m = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    if (m && REPO_SLUG_RE.test(m[1]) && !m[1].includes("..")) return m[1];
  }
  throw new Error("GitHub plugin requires `repo: owner/name` in factory.yml");
}

async function fetchAllGitHubPages<T>(
  apiBase: string,
  token: string,
  baseEndpoint: string,
  maxPages = 10
): Promise<T[]> {
  const all: T[] = [];
  const sep = baseEndpoint.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    const items = await githubFetch<T[]>(
      apiBase,
      token,
      `${baseEndpoint}${sep}per_page=100&page=${page}`
    );
    if (!Array.isArray(items) || items.length === 0) break;
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

function isSameRepoPull(
  pr: { head?: { repo?: { full_name?: string } | null } },
  repo: string
): boolean {
  const headFull = pr.head?.repo?.full_name;
  return Boolean(headFull && headFull.toLowerCase() === repo.toLowerCase());
}

async function githubFetch<T>(
  apiBase: string,
  token: string,
  endpointPath: string,
  init: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${apiBase}${endpointPath}`, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "ffimpl/0.1.0",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${init.method ?? "GET"} ${endpointPath} failed (${res.status}): ${await res.text()}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string | undefined>,
  redactValues: string[] = []
): Promise<string> {
  const env: Record<string, string | undefined> = {
    GIT_TERMINAL_PROMPT: "0",
    ...(extraEnv ?? {}),
  };

  if (args[0] === "commit" || args[0] === "merge") {
    const hasName =
      Boolean(process.env.GIT_AUTHOR_NAME || env.GIT_AUTHOR_NAME) ||
      Boolean(
        await runSafeGit(cwd, ["config", "user.name"])
          .then((r) => r.trim())
          .catch(() => "")
      );
    const hasEmail =
      Boolean(process.env.GIT_AUTHOR_EMAIL || env.GIT_AUTHOR_EMAIL) ||
      Boolean(
        await runSafeGit(cwd, ["config", "user.email"])
          .then((r) => r.trim())
          .catch(() => "")
      );
    if (!hasName) {
      env.GIT_AUTHOR_NAME = "Software Factory";
      env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME ?? "Software Factory";
    }
    if (!hasEmail) {
      env.GIT_AUTHOR_EMAIL = "ffimpl@example.invalid";
      env.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL ?? "ffimpl@example.invalid";
    }
  }

  const stdout = await runSafeGit(cwd, args, { extraEnv: env, redactValues });
  return stdout.trim();
}

/**
 * GitHub Issues Backlog Plugin (`plugin: github-issues`)
 *
 * Uses GITHUB_TOKEN, GH_TOKEN, or `gh auth token`.
 * Swap `backlog.plugin: local-jsonl` -> `github-issues` with zero engine changes.
 */
export class GitHubIssuesBacklogPlugin implements BacklogPlugin {
  readonly name = "github-issues";

  private async getAuth(config: BacklogConfig): Promise<{ token: string; repo: string; apiBase: string }> {
    const token = await resolveGitHubToken();
    if (!token) {
      throw new Error(
        "github-issues plugin requires GITHUB_TOKEN / GH_TOKEN or an authenticated `gh` CLI (`gh auth login`)."
      );
    }
    return {
      token,
      repo: resolveRepoSlug(config),
      apiBase: resolveGitHubApiBase(config),
    };
  }

  async list(config: BacklogConfig, ctx: PluginContext): Promise<Issue[]> {
    const { token, repo, apiBase } = await this.getAuth(config);
    const labelQuery = config.labels?.length
      ? `&labels=${encodeURIComponent(config.labels.join(","))}`
      : "";
    const items = await githubFetch<
      Array<{
        number: number;
        title: string;
        body: string | null;
        state: string;
        locked?: boolean;
        updated_at?: string;
        pull_request?: unknown;
        user?: { login?: string } | null;
        author_association?: string;
        labels: Array<{ name?: string }>;
      }>
    >(apiBase, token, `/repos/${repo}/issues?state=open&per_page=30${labelQuery}`);

    const issuePolicy = ctx.trust?.issue_policy ?? "authorized-only";
    const extraActors = Array.isArray(config.authorized_actors)
      ? config.authorized_actors.map(String)
      : undefined;

    const openStateCache = new Map<string, boolean>();
    for (const item of items) {
      if (!item.pull_request) {
        openStateCache.set(`GH-${item.number}`, item.state === "open");
      }
    }

    const isDependencyOpen = async (depId: string): Promise<boolean> => {
      const m = depId.match(/^GH-(\d+)$/i);
      if (!m) return false;
      const key = `GH-${m[1]}`;
      if (openStateCache.has(key)) return openStateCache.get(key)!;
      try {
        const depIssue = await githubFetch<{ state?: string }>(
          apiBase,
          token,
          `/repos/${repo}/issues/${m[1]}`
        );
        const isOpen = depIssue.state === "open";
        openStateCache.set(key, isOpen);
        return isOpen;
      } catch {
        // If dependency issue lookup fails (e.g. 404 or mock API), don't falsely block
        openStateCache.set(key, false);
        return false;
      }
    };

    const authorizedIssues: Issue[] = [];
    for (const i of items) {
      if (i.pull_request) continue;
      const labels = i.labels.map((l) => l.name ?? "").filter(Boolean);
      const authorLogin = i.user?.login;
      const authorAssociation = i.author_association;
      const authorTrusted = isActorAuthorized(
        authorLogin,
        authorAssociation,
        ctx.trust,
        extraActors
      );

      let allowed = false;
      if (issuePolicy === "any") {
        allowed = true;
      } else if (issuePolicy === "authorized-only") {
        allowed = authorTrusted;
      } else if (issuePolicy === "locked-only") {
        allowed = authorTrusted || Boolean(i.locked);
      } else if (issuePolicy === "labeled-by-authorized") {
        // Verify required labels were applied by an authorized actor AND no post-label body edit occurred
        const hasRequiredLabels =
          Boolean(config.labels?.length) &&
          config.labels!.every((req) => labels.includes(req));
        if (authorTrusted) {
          allowed = true;
        } else if (hasRequiredLabels) {
          const events = await githubFetch<
            Array<{
              event?: string;
              created_at?: string;
              actor?: { login?: string } | null;
              label?: { name?: string } | null;
            }>
          >(apiBase, token, `/repos/${repo}/issues/${i.number}/events?per_page=100`).catch(() => []);

          const explicitActors = [
            ...(ctx.trust?.authorized_actors ?? []),
            ...(extraActors ?? []),
          ]
            .map((a) => a.trim().toLowerCase())
            .filter(Boolean);

          const requiredSet = new Set(config.labels ?? []);
          const verifiedLabels = new Set<string>();
          let latestLabelMs = 0;

          for (const ev of events) {
            if (ev.event !== "labeled") continue;
            const lblName = ev.label?.name ?? "";
            if (!requiredSet.has(lblName)) continue;
            const actorLogin = ev.actor?.login?.trim().toLowerCase();
            if (!actorLogin) continue;
            // If explicit authorized_actors are configured, labeler must be in that allowlist.
            // Otherwise, on GitHub only triage/write users can apply labels, and labeler must not be the untrusted author.
            const labelerAllowed =
              explicitActors.length > 0
                ? explicitActors.includes(actorLogin)
                : actorLogin !== (authorLogin ?? "").trim().toLowerCase();
            if (!labelerAllowed) continue;
            verifiedLabels.add(lblName);
            const evMs = ev.created_at ? Date.parse(ev.created_at) : 0;
            if (!Number.isNaN(evMs) && evMs > latestLabelMs) {
              latestLabelMs = evMs;
            }
          }

          const allLabelsVerified = [...requiredSet].every((req) => verifiedLabels.has(req));
          const updatedMs = i.updated_at ? Date.parse(i.updated_at) : 0;
          // Allow 2s slack for GitHub setting updated_at alongside the label event; locked issues cannot be edited by outsiders
          const notEditedAfterLabel =
            Boolean(i.locked) || !i.updated_at || Number.isNaN(updatedMs) || updatedMs <= latestLabelMs + 2000;
          allowed = allLabelsVerified && notEditedAfterLabel;
        }
      }

      if (!allowed) continue;

      let status: IssueStatus = "todo";
      if (labels.includes("factory:done")) status = "done";
      else if (labels.includes("factory:pr-open")) status = "in_review";
      else if (labels.includes("factory:blocked")) status = "blocked";
      else if (labels.includes("factory:in-review")) status = "in_review";
      else if (labels.includes("factory:in-progress")) status = "in_progress";

      const dependsOn = parseIssueDependencies(i.body ?? "", "GH-").filter(
        (d) => d !== `GH-${i.number}`
      );
      const unmetDependencies: string[] = [];
      for (const dep of dependsOn) {
        if (await isDependencyOpen(dep)) {
          unmetDependencies.push(dep);
        }
      }

      authorizedIssues.push({
        id: `GH-${i.number}`,
        title: i.title,
        description: i.body ?? "",
        status,
        labels,
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        ...(unmetDependencies.length > 0 ? { unmetDependencies } : {}),
        metadata: {
          githubNumber: i.number,
          githubRepo: repo,
          githubAuthor: authorLogin,
          githubAuthorAssociation: authorAssociation,
          githubLocked: Boolean(i.locked),
          untrustedAuthor: !authorTrusted,
        },
      });
    }

    return authorizedIssues;
  }

  async updateStatus(
    config: BacklogConfig,
    _ctx: PluginContext,
    issueId: string,
    status: IssueStatus,
    note?: string
  ): Promise<Issue> {
    const { token, repo, apiBase } = await this.getAuth(config);
    const num = issueId.replace(/^GH-/, "");
    const closeOnDone = config.close_on_done !== false;

    const statusLabels = [
      "factory:in-progress",
      "factory:in-review",
      "factory:pr-open",
      "factory:blocked",
      "factory:done",
    ];
    // When close_on_done is false, PR merge closes the issue via `Fixes #N`;
    // label it `factory:pr-open` while the PR awaits review so `tick`/`watch` won't re-claim it.
    const targetLabel =
      status === "todo" || (status === "done" && closeOnDone)
        ? null
        : status === "done"
          ? "factory:pr-open"
          : `factory:${status.replace("_", "-")}`;

    // Remove stale factory:* status labels so transitions (e.g. in-progress -> blocked/done) stay clean
    for (const stale of statusLabels) {
      if (stale === targetLabel) continue;
      await githubFetch(
        apiBase,
        token,
        `/repos/${repo}/issues/${num}/labels/${encodeURIComponent(stale)}`,
        { method: "DELETE" }
      ).catch(() => undefined);
    }

    if (status === "done" && closeOnDone) {
      await githubFetch(apiBase, token, `/repos/${repo}/issues/${num}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed" }),
      });
    } else if (targetLabel) {
      await githubFetch(apiBase, token, `/repos/${repo}/issues/${num}/labels`, {
        method: "POST",
        body: JSON.stringify({ labels: [targetLabel] }),
      });
    }

    if (note) {
      const safeNote = redactSecrets(note);
      await githubFetch(apiBase, token, `/repos/${repo}/issues/${num}/comments`, {
        method: "POST",
        body: JSON.stringify({ body: `[ffimpl] Status → \`${status}\`: ${safeNote}` }),
      });
    }

    return { id: issueId, title: issueId, description: note ?? "", status };
  }

  async create(
    config: BacklogConfig,
    _ctx: PluginContext,
    input: Omit<Issue, "id" | "status"> & { id?: string; status?: IssueStatus }
  ): Promise<Issue> {
    const { token, repo, apiBase } = await this.getAuth(config);
    const created = await githubFetch<{ number: number; title: string; body: string | null }>(
      apiBase,
      token,
      `/repos/${repo}/issues`,
      {
        method: "POST",
        body: JSON.stringify({
          title: input.title,
          body: input.description,
          labels: input.labels ?? [],
        }),
      }
    );
    return {
      id: `GH-${created.number}`,
      title: created.title,
      description: created.body ?? "",
      status: "todo",
      labels: input.labels ?? [],
      metadata: { githubNumber: created.number, githubRepo: repo },
    };
  }
}

/**
 * GitHub Repository Plugin (`plugin: github`)
 *
 * Clones/fetches a real GitHub repo into a local cache dir, isolates every issue
 * in a `git worktree` branch, commits changes, and pushes the feature branch to
 * `origin` so `target: github-pr` can open a real Pull Request.
 */
export class GitHubRepoPlugin implements RepoPlugin {
  readonly name = "github";
  private readonly local = new LocalGitRepoPlugin();
  private readonly locks = new Map<string, Promise<unknown>>();

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(key, next.catch(() => undefined));
    return next;
  }

  private resolveCacheDir(config: RepoConfig, ctx: PluginContext): string {
    if (config.path) return path.resolve(ctx.baseDir, config.path);
    const slug = resolveRepoSlug(config).replace("/", "__");
    return path.resolve(ctx.baseDir, ".factory/repos", slug);
  }

  private resolveCleanRemoteUrl(config: RepoConfig): string {
    if (config.remote) return config.remote;
    const slug = resolveRepoSlug(config);
    return `https://github.com/${slug}.git`;
  }

  /**
   * Passes GitHub HTTPS auth transiently via `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` /
   * `GIT_CONFIG_VALUE_0` environment variables on clone/fetch/push only — never placing
   * credentials in CLI argv (invisible to `ps` and Node `execFile` error messages) and
   * never persisting tokens inside `.git/config`.
   */
  private async buildGitAuthEnv(
    remoteUrl: string
  ): Promise<{ env: Record<string, string>; redactValues: string[] }> {
    if (!/^https?:\/\//i.test(remoteUrl)) return { env: {}, redactValues: [] };
    const token = await resolveGitHubToken();
    if (!token) return { env: {}, redactValues: [] };
    try {
      const origin = new URL(remoteUrl).origin;
      const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
      return {
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
        },
        redactValues: [token, basic],
      };
    } catch {
      return { env: {}, redactValues: [] };
    }
  }

  private async ensureClonedAndFresh(config: RepoConfig, ctx: PluginContext): Promise<string> {
    const repoDir = this.resolveCacheDir(config, ctx);
    const defaultBranch = config.default_branch ?? "main";

    return this.withLock(repoDir, async () => {
      const gitDir = path.join(repoDir, ".git");
      const remoteUrl = this.resolveCleanRemoteUrl(config);
      const auth = await this.buildGitAuthEnv(remoteUrl);
      const exists = await fs
        .access(gitDir)
        .then(() => true)
        .catch(() => false);

      if (!exists) {
        await fs.mkdir(path.dirname(repoDir), { recursive: true });
        await runGit(path.dirname(repoDir), ["clone", remoteUrl, repoDir], auth.env, auth.redactValues);
      } else {
        await runGit(repoDir, ["remote", "set-url", "origin", remoteUrl]).catch(() => undefined);
        await runGit(repoDir, ["fetch", "origin", defaultBranch], auth.env, auth.redactValues);
        await runGit(repoDir, ["checkout", defaultBranch]).catch(() => undefined);
        await runGit(repoDir, ["reset", "--hard", `origin/${defaultBranch}`]).catch(() => undefined);
      }

      return repoDir;
    });
  }

  private toLocalRepoConfig(config: RepoConfig, repoDir: string): RepoConfig {
    return { ...config, plugin: "local-git", path: repoDir };
  }

  async readContext(config: RepoConfig, ctx: PluginContext): Promise<{ agentsMd?: string; catalogInfo?: string }> {
    const repoDir = await this.ensureClonedAndFresh(config, ctx);
    return this.local.readContext(this.toLocalRepoConfig(config, repoDir), ctx);
  }

  async createWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    issue: Issue
  ): Promise<WorkspaceHandle> {
    const repoDir = await this.ensureClonedAndFresh(repoConfig, ctx);
    // Always default to isolated worktree for remote GitHub repos unless explicitly disabled
    const effectiveSandbox: SandboxConfig = sandboxConfig ?? {
      plugin: "git-worktree",
      network: "none",
      workdir: "/workspace",
      read_only: true,
      cleanup: true,
    };
    return this.local.createWorkspace(this.toLocalRepoConfig(repoConfig, repoDir), effectiveSandbox, ctx, issue);
  }

  async applyChanges(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    changes: FileChange[]
  ): Promise<WorkspaceHandle> {
    const repoDir = this.resolveCacheDir(repoConfig, ctx);
    return this.local.applyChanges(this.toLocalRepoConfig(repoConfig, repoDir), ctx, workspace, changes);
  }

  async inspectWorkspaceChanges(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<FileChange[]> {
    const repoDir = this.resolveCacheDir(repoConfig, ctx);
    return this.local.inspectWorkspaceChanges(this.toLocalRepoConfig(repoConfig, repoDir), ctx, workspace);
  }

  async mergeWorkspace(
    repoConfig: RepoConfig,
    ctx: PluginContext,
    workspace: WorkspaceHandle,
    issue: Issue
  ): Promise<{ commitSha: string }> {
    const repoDir = this.resolveCacheDir(repoConfig, ctx);

    return this.withLock(repoDir, async () => {
      await verifyWorkspaceGitIntegrity(workspace.path, workspace.workspaceMode);
      const authoritativeChanges = await collectAuthoritativeGitChanges(
        workspace.path,
        workspace.baseCommitSha
      );
      const denyHit = findDeniedPathViolation(authoritativeChanges, ctx.trust?.deny_paths);
      if (denyHit) {
        throw new Error(
          `Security violation: refusing to push workspace because "${denyHit.path}" matches protected pattern "${denyHit.pattern}"`
        );
      }

      await runGit(workspace.path, ["add", "-A"]);
      const status = await runGit(workspace.path, ["status", "--porcelain"]);
      if (status.length > 0) {
        await runGit(workspace.path, ["commit", "-m", `${issue.id}: ${issue.title}`]);
      }

      let sha = await runGit(workspace.path, ["rev-parse", "--short", "HEAD"]);
      const defaultBranch = repoConfig.default_branch ?? "main";
      const aheadCountStr = await runGit(workspace.path, [
        "rev-list",
        "--count",
        `origin/${defaultBranch}..HEAD`,
      ]).catch(() =>
        runGit(workspace.path, ["rev-list", "--count", `${defaultBranch}..HEAD`]).catch(() => "1")
      );
      if (Number(aheadCountStr) === 0) {
        throw new Error(
          `No commits ahead of "${defaultBranch}" for ${issue.id} — worker made 0 file changes; refusing to push an empty branch or open an empty PR.`
        );
      }

      const shouldPush = repoConfig.push_branch !== false;
      const autoRebase = repoConfig.auto_rebase !== false;

      if (shouldPush) {
        const remoteUrl = this.resolveCleanRemoteUrl(repoConfig);
        const auth = await this.buildGitAuthEnv(remoteUrl);
        if (workspace.workspaceMode === "clone") {
          // Point clone's origin at the clean GitHub remote URL instead of the local file:// cache
          await runGit(workspace.path, ["remote", "set-url", "origin", remoteUrl]).catch(() => undefined);
        }

        // Speculative auto-rebase: if origin/<defaultBranch> advanced while this worker ran,
        // rebase cleanly onto origin/<defaultBranch> before pushing to avoid stale-branch 409s.
        if (autoRebase) {
          await runGit(
            workspace.path,
            ["fetch", "origin", defaultBranch],
            auth.env,
            auth.redactValues
          ).catch(() => undefined);
          const isUpToDate = await runGit(workspace.path, [
            "merge-base",
            "--is-ancestor",
            `origin/${defaultBranch}`,
            "HEAD",
          ])
            .then(() => true)
            .catch(() => false);

          if (!isUpToDate) {
            try {
              await runGit(workspace.path, ["rebase", `origin/${defaultBranch}`]);
              sha = await runGit(workspace.path, ["rev-parse", "--short", "HEAD"]);
            } catch (rebaseErr) {
              const conflictFiles = await runGit(workspace.path, [
                "diff",
                "--name-only",
                "--diff-filter=U",
              ]).catch(() => "");
              await runGit(workspace.path, ["rebase", "--abort"]).catch(() => undefined);
              const detail = conflictFiles
                ? `conflicting file(s): ${conflictFiles.split("\n").filter(Boolean).join(", ")}`
                : rebaseErr instanceof Error
                  ? rebaseErr.message
                  : String(rebaseErr);
              throw new Error(
                `Auto-rebase of ${workspace.branch} onto origin/${defaultBranch} failed (${detail})`
              );
            }
          }
        }

        await runGit(
          workspace.path,
          ["push", "-u", "origin", workspace.branch],
          auth.env,
          auth.redactValues
        );
      }

      return { commitSha: sha };
    });
  }

  async cleanupWorkspace(
    repoConfig: RepoConfig,
    sandboxConfig: SandboxConfig | undefined,
    ctx: PluginContext,
    workspace: WorkspaceHandle
  ): Promise<void> {
    const repoDir = this.resolveCacheDir(repoConfig, ctx);
    await this.local.cleanupWorkspace(this.toLocalRepoConfig(repoConfig, repoDir), sandboxConfig, ctx, workspace);
  }

  async readSkill(ctx: PluginContext, skillPath: string): Promise<SkillDocument | undefined> {
    return this.local.readSkill(ctx, skillPath);
  }
}

/**
 * GitHub Pull Request Target Plugin (`plugin: github-pr`)
 *
 * Opens a real GitHub Pull Request from the worker's pushed branch into `base`
 * (default `main`), links `Fixes #<issue>` when applicable, and optionally
 * auto-merges via squash when `auto_merge: true`.
 */
export class GitHubPullRequestTargetPlugin implements TargetPlugin {
  readonly name = "github-pr";

  async deploy(
    config: TargetConfig,
    ctx: PluginContext,
    issue: Issue,
    workspace: WorkspaceHandle,
    commitSha?: string
  ): Promise<ReleaseArtifact> {
    const token = await resolveGitHubToken();
    if (!token) {
      throw new Error("github-pr target requires GITHUB_TOKEN / GH_TOKEN or `gh auth login`.");
    }

    const repo = resolveRepoSlug(config);
    const apiBase = resolveGitHubApiBase(config);
    const baseBranch = typeof config.base === "string" ? config.base : "main";
    const draft = Boolean(config.draft);
    const autoMerge = Boolean(config.auto_merge);

    const ghNum = issue.id.match(/^GH-(\d+)$/)?.[1];
    const filesSummary =
      workspace.changes.length > 0
        ? workspace.changes.map((c) => `- \`${c.path}\` (+${c.linesAdded}/-${c.linesRemoved})`).join("\n")
        : "- (changes committed on branch)";

    const visualsSection =
      workspace.visualArtifacts && workspace.visualArtifacts.length > 0
        ? [
            "",
            "### Visual Verification (`browser-verify`)",
            "| Route | Viewport | HTTP | Console Errors | Diff | Artifact |",
            "| :--- | :--- | ---: | ---: | ---: | :--- |",
            ...workspace.visualArtifacts.map((a) => {
              const diffStr =
                typeof a.pixelDiffRatio === "number" ? `${(a.pixelDiffRatio * 100).toFixed(1)}%` : "—";
              return `| \`${a.route ?? a.label}\` | ${a.viewport ?? "—"} | ${a.httpStatus ?? "—"} | ${
                a.consoleErrors ?? 0
              } | ${diffStr} | \`${a.path}\` |`;
            }),
          ].join("\n")
        : "";

    const body = [
      `Automated Pull Request created by **${ctx.factoryName}** (\`FactoryFactoryImpl\`).`,
      "",
      ghNum ? `Fixes #${ghNum}` : `Issue: \`${issue.id}\``,
      "",
      "### Changed Files",
      filesSummary,
      visualsSection,
      "",
      commitSha ? `Commit: \`${commitSha}\`` : "",
    ]
      .filter((l) => l !== "")
      .join("\n");

    // Check if an open PR already exists for this head branch
    const owner = repo.split("/")[0];
    const existing = await githubFetch<Array<{ number: number; html_url: string }>>(
      apiBase,
      token,
      `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${workspace.branch}`)}`
    );

    let prNumber: number;
    let htmlUrl: string;

    if (existing.length > 0) {
      prNumber = existing[0].number;
      htmlUrl = existing[0].html_url;
    } else {
      const created = await githubFetch<{ number: number; html_url: string }>(
        apiBase,
        token,
        `/repos/${repo}/pulls`,
        {
          method: "POST",
          body: JSON.stringify({
            title: `${issue.id}: ${issue.title}`,
            head: workspace.branch,
            base: baseBranch,
            body,
            draft,
          }),
        }
      );
      prNumber = created.number;
      htmlUrl = created.html_url;
    }

    const didMerge = Boolean(autoMerge && !draft);
    if (didMerge) {
      await githubFetch(apiBase, token, `/repos/${repo}/pulls/${prNumber}/merge`, {
        method: "PUT",
        body: JSON.stringify({
          merge_method: typeof config.merge_method === "string" ? config.merge_method : "squash",
        }),
      });
    }

    const envLabel =
      config.environment && config.environment !== "local"
        ? config.environment
        : didMerge
          ? "merged"
          : draft
            ? "draft-pr"
            : "pull-request";

    return {
      releaseId: `PR #${prNumber}`,
      issueId: issue.id,
      branch: workspace.branch,
      commitSha,
      environment: envLabel,
      location: htmlUrl,
      deployedAt: new Date().toISOString(),
      merged: didMerge,
      summary: `${didMerge ? "Merged" : draft ? "Opened draft" : "Opened"} PR #${prNumber} (${htmlUrl})`,
    };
  }

  async checkMergeReady(input: TargetMergeReadinessInput): Promise<TargetMergeReadinessResult> {
    const token = await resolveGitHubToken();
    if (!token) {
      throw new Error("github-pr checkMergeReady requires GITHUB_TOKEN / GH_TOKEN or `gh auth login`.");
    }

    const repo = resolveRepoSlug(input.config);
    const apiBase = resolveGitHubApiBase(input.config);
    const requireApproval = input.requireApproval !== false;
    const requireChecks = input.requireChecks !== false;
    const allowDraftWhenApproved = input.allowDraftWhenApproved !== false;
    const trust = input.ctx.trust;

    interface GitHubPullSummary {
      number: number;
      title: string;
      body?: string | null;
      state: string;
      draft?: boolean;
      merged?: boolean;
      merged_at?: string | null;
      mergeable?: boolean | null;
      head: { ref: string; sha: string; repo?: { full_name?: string } | null };
    }

    const openPrs = await githubFetch<GitHubPullSummary[]>(
      apiBase,
      token,
      `/repos/${repo}/pulls?state=open&per_page=100`
    );

    const rawRef = input.issue.id.trim();
    const upperRef = rawRef.toUpperCase();
    const lowerRef = rawRef.toLowerCase();
    const ghNum = /^GH-(\d+)$/i.exec(rawRef)?.[1];
    const fixesRe = ghNum ? new RegExp(`(?:fixes|closes|resolves)\\s+#${ghNum}\\b`, "i") : null;

    // Strictly restrict PR matching to same-repository branches (never external fork PRs!)
    // and prioritize exact factory branch provenance over title/body heuristics.
    const sameRepoPrs = openPrs.filter((cand) => isSameRepoPull(cand, repo));
    const pr =
      sameRepoPrs.find((cand) => cand.head.ref.toLowerCase().startsWith(`factory/${lowerRef}-`)) ??
      sameRepoPrs.find(
        (cand) =>
          cand.title.toUpperCase().startsWith(`${upperRef}:`) ||
          (fixesRe ? fixesRe.test(cand.body ?? "") : false)
      );

    if (!pr) {
      return { ready: false, reason: `No open same-repo PR found for ${input.issue.id}` };
    }

    if (pr.merged || pr.merged_at) {
      return {
        ready: true,
        alreadyMerged: true,
        ref: String(pr.number),
        prNumber: pr.number,
        headSha: pr.head.sha,
        reason: `PR #${pr.number} is already merged`,
      };
    }

    if (pr.mergeable === false) {
      return {
        ready: false,
        prNumber: pr.number,
        headSha: pr.head.sha,
        reason: `PR #${pr.number} has merge conflicts`,
      };
    }

    let approvedBy: string | undefined = input.localApproved ? "local-approval" : undefined;

    if (requireApproval) {
      // 1. Check formal GitHub PR reviews (paginated across all pages, SHA-bound for APPROVED)
      const reviews = await fetchAllGitHubPages<{
        state?: string;
        commit_id?: string;
        user?: { login?: string };
        author_association?: string;
      }>(apiBase, token, `/repos/${repo}/pulls/${pr.number}/reviews`);

      const latestByReviewer = new Map<string, { state: string; commitId?: string }>();
      for (const rev of reviews) {
        const state = (rev.state ?? "").toUpperCase();
        if (state !== "APPROVED" && state !== "CHANGES_REQUESTED" && state !== "DISMISSED") continue;
        const login = rev.user?.login;
        if (!login) continue;
        if (!isActorAuthorized(login, rev.author_association, trust)) continue;
        latestByReviewer.set(login, { state, commitId: rev.commit_id });
      }

      for (const [login, rev] of latestByReviewer) {
        if (rev.state === "CHANGES_REQUESTED") {
          return {
            ready: false,
            prNumber: pr.number,
            headSha: pr.head.sha,
            reason: `Changes requested on PR #${pr.number} by @${login}`,
          };
        }
        if (
          rev.state === "APPROVED" &&
          !approvedBy &&
          (!rev.commitId || rev.commitId === pr.head.sha)
        ) {
          approvedBy = `@${login}`;
        }
      }

      // 2. Also accept `/approve` comments on the PR from authorized actors (paginated)
      if (!approvedBy) {
        const comments = await fetchAllGitHubPages<{
          body?: string;
          user?: { login?: string };
          author_association?: string;
        }>(apiBase, token, `/repos/${repo}/issues/${pr.number}/comments`);
        for (const c of comments) {
          if (!/^\s*\/approve\b/i.test(c.body ?? "")) continue;
          const login = c.user?.login;
          if (!isActorAuthorized(login, c.author_association, trust)) continue;
          approvedBy = login ? `@${login} (/approve)` : "/approve";
          break;
        }
      }

      if (!approvedBy) {
        return {
          ready: false,
          prNumber: pr.number,
          headSha: pr.head.sha,
          reason: `PR #${pr.number} awaiting authorized approval on head ${pr.head.sha.slice(0, 7)} (PR review, /approve comment, or \`ffimpl approve ${input.issue.id}\`)`,
        };
      }
    }

    if (pr.draft && !(approvedBy && allowDraftWhenApproved)) {
      return {
        ready: false,
        prNumber: pr.number,
        headSha: pr.head.sha,
        reason: `PR #${pr.number} is still a draft`,
      };
    }

    if (requireChecks) {
      const checkOutcome = await this.verifyCommitChecks(apiBase, token, repo, pr.number, pr.head.sha);
      if (!checkOutcome.ok) {
        return {
          ready: false,
          prNumber: pr.number,
          headSha: pr.head.sha,
          reason: checkOutcome.reason,
        };
      }
    }

    return {
      ready: true,
      ref: String(pr.number),
      prNumber: pr.number,
      headSha: pr.head.sha,
      approvedBy,
      reason: approvedBy
        ? `PR #${pr.number} approved by ${approvedBy} and ready to merge`
        : `PR #${pr.number} is ready to merge`,
    };
  }

  private async verifyCommitChecks(
    apiBase: string,
    token: string,
    repo: string,
    prNumber: number,
    headSha: string
  ): Promise<{ ok: boolean; reason: string }> {
    const checksData = await githubFetch<{
      check_runs?: Array<{ name: string; status: string; conclusion: string | null }>;
    }>(apiBase, token, `/repos/${repo}/commits/${encodeURIComponent(headSha)}/check-runs`);
    const runs = checksData.check_runs ?? [];

    if (runs.length > 0) {
      const pending = runs.filter((r) => r.status !== "completed");
      if (pending.length > 0) {
        return {
          ok: false,
          reason: `PR #${prNumber} waiting on ${pending.length} pending check(s)`,
        };
      }
      const failed = runs.filter(
        (r) => r.conclusion !== "success" && r.conclusion !== "neutral" && r.conclusion !== "skipped"
      );
      if (failed.length > 0) {
        return {
          ok: false,
          reason: `PR #${prNumber} has failing check(s): ${failed.map((f) => f.name).join(", ")}`,
        };
      }
      return { ok: true, reason: `${runs.length} check(s) passed` };
    }

    // Fallback to legacy Commit Statuses API when GitHub Checks API has 0 runs
    const statusData = await githubFetch<{
      state?: string;
      total_count?: number;
    }>(apiBase, token, `/repos/${repo}/commits/${encodeURIComponent(headSha)}/status`).catch(() => ({
      state: undefined,
      total_count: 0,
    }));

    if (statusData.total_count && statusData.total_count > 0) {
      if (statusData.state === "success") {
        return { ok: true, reason: `${statusData.total_count} commit status(es) passed` };
      }
      return {
        ok: false,
        reason: `PR #${prNumber} commit statuses are "${statusData.state ?? "unknown"}"`,
      };
    }

    // Fail closed when require_checks is enabled and 0 checks/statuses exist on the head commit
    return {
      ok: false,
      reason: `PR #${prNumber} has 0 completed CI check runs or commit statuses on ${headSha.slice(0, 7)} (fail-closed; set merge_policy.require_checks: false if this repo has no CI)`,
    };
  }

  async merge(input: TargetMergeInput): Promise<TargetMergeResult> {
    const token = await resolveGitHubToken();
    if (!token) {
      throw new Error("github-pr merge requires GITHUB_TOKEN / GH_TOKEN or `gh auth login`.");
    }

    const repo = resolveRepoSlug(input.config);
    const apiBase = resolveGitHubApiBase(input.config);
    const rawRef = input.ref.trim();
    const configuredMethod =
      input.config.merge_method === "merge" ||
      input.config.merge_method === "rebase" ||
      input.config.merge_method === "squash"
        ? input.config.merge_method
        : "squash";
    const mergeMethod = input.mergeMethod ?? configuredMethod;

    interface GitHubPullRecord {
      number: number;
      node_id?: string;
      title: string;
      body?: string | null;
      state: string;
      draft?: boolean;
      merged?: boolean;
      merged_at?: string | null;
      merge_commit_sha?: string | null;
      html_url: string;
      head: { ref: string; sha: string; repo?: { full_name?: string } | null };
      base: { ref: string };
    }

    let pr: GitHubPullRecord | undefined;
    const prNumMatch = /^(?:PR\s*)?#?(\d+)$/i.exec(rawRef);

    if (prNumMatch) {
      pr = await githubFetch<GitHubPullRecord>(apiBase, token, `/repos/${repo}/pulls/${prNumMatch[1]}`);
    } else {
      const openPrs = await githubFetch<GitHubPullRecord[]>(
        apiBase,
        token,
        `/repos/${repo}/pulls?state=open&per_page=100`
      );
      const upperRef = rawRef.toUpperCase();
      const lowerRef = rawRef.toLowerCase();
      const ghNum = /^GH-(\d+)$/i.exec(rawRef)?.[1];
      const fixesRe = ghNum ? new RegExp(`(?:fixes|closes|resolves)\\s+#${ghNum}\\b`, "i") : null;

      const sameRepoPrs = openPrs.filter((cand) => isSameRepoPull(cand, repo));
      pr =
        sameRepoPrs.find((cand) => cand.head.ref.toLowerCase() === lowerRef) ??
        sameRepoPrs.find((cand) => cand.head.ref.toLowerCase().startsWith(`factory/${lowerRef}-`)) ??
        sameRepoPrs.find(
          (cand) =>
            cand.title.toUpperCase().startsWith(`${upperRef}:`) ||
            (fixesRe ? fixesRe.test(cand.body ?? "") : false)
        );

      if (!pr) {
        const available =
          sameRepoPrs.length > 0
            ? ` Open same-repo PRs: ${sameRepoPrs.map((p) => `#${p.number} (${p.title})`).join(", ")}`
            : " No open same-repo PRs found.";
        throw new Error(`No open same-repo GitHub PR matched "${rawRef}" in ${repo}.${available}`);
      }
    }

    if (!isSameRepoPull(pr, repo)) {
      throw new Error(
        `Security violation: refusing to merge external fork PR #${pr.number} (head repo "${pr.head.repo?.full_name ?? "unknown"}" !== "${repo}").`
      );
    }

    if (input.expectedHeadSha && pr.head.sha !== input.expectedHeadSha) {
      throw new Error(
        `Security violation: PR #${pr.number} head SHA changed (${input.expectedHeadSha.slice(0, 7)} → ${pr.head.sha.slice(0, 7)}) since readiness verification; refusing to merge unverified commits.`
      );
    }

    const issueId =
      /^([A-Z]{2,10}-\d+):/.exec(pr.title)?.[1] ??
      (/(?:fixes|closes|resolves)\s+#(\d+)\b/i.exec(pr.body ?? "")?.[1]
        ? `GH-${/(?:fixes|closes|resolves)\s+#(\d+)\b/i.exec(pr.body ?? "")![1]}`
        : undefined);

    if (pr.merged || pr.merged_at) {
      return {
        merged: true,
        alreadyMerged: true,
        ref: `PR #${pr.number}`,
        prNumber: pr.number,
        issueId,
        branch: pr.head.ref,
        baseBranch: pr.base.ref,
        commitSha: pr.merge_commit_sha ?? pr.head.sha,
        url: pr.html_url,
        summary: `PR #${pr.number} was already merged into ${pr.base.ref} (${pr.html_url})`,
      };
    }

    if (pr.state !== "open") {
      throw new Error(`PR #${pr.number} is ${pr.state} (not merged) and cannot be merged.`);
    }

    if (input.dryRun) {
      const draftNote = pr.draft ? "mark ready for review and " : "";
      return {
        merged: false,
        dryRun: true,
        ref: `PR #${pr.number}`,
        prNumber: pr.number,
        issueId,
        branch: pr.head.ref,
        baseBranch: pr.base.ref,
        commitSha: pr.head.sha,
        url: pr.html_url,
        summary: `[dry-run] Would ${draftNote}${mergeMethod}-merge PR #${pr.number} (${pr.head.ref} → ${pr.base.ref})`,
      };
    }

    if (pr.draft) {
      if (!pr.node_id) {
        throw new Error(`PR #${pr.number} is a draft and missing node_id required to mark ready for review.`);
      }
      const graphqlUrl = `${apiBase.replace(/\/$/, "")}/graphql`;
      const gqlRes = await fetch(graphqlUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "FactoryFactoryImpl",
        },
        body: JSON.stringify({
          query: `mutation MarkPullRequestReadyForReview($id: ID!) {
            markPullRequestReadyForReview(input: { pullRequestId: $id }) {
              pullRequest { id isDraft }
            }
          }`,
          variables: { id: pr.node_id },
        }),
      });
      if (!gqlRes.ok) {
        const text = await gqlRes.text();
        throw new Error(`GitHub GraphQL markPullRequestReadyForReview failed (HTTP ${gqlRes.status}): ${text}`);
      }
      const gqlJson = (await gqlRes.json()) as { errors?: Array<{ message: string }> };
      if (gqlJson.errors?.length) {
        throw new Error(
          `GitHub refused to mark PR #${pr.number} ready for review: ${gqlJson.errors.map((e) => e.message).join("; ")}`
        );
      }
    }

    const attemptMerge = (headSha: string) =>
      githubFetch<{ sha?: string; merged?: boolean; message?: string }>(
        apiBase,
        token,
        `/repos/${repo}/pulls/${pr.number}/merge`,
        {
          method: "PUT",
          body: JSON.stringify({ merge_method: mergeMethod, sha: headSha }),
        }
      );

    let activeHeadSha = pr.head.sha;
    let mergeRes: { sha?: string; merged?: boolean; message?: string };
    try {
      mergeRes = await attemptMerge(activeHeadSha);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isOutOfDate = /(?:HTTP\s+|\()(?:405|409)(?:\)|\b)/.test(msg);
      if (isOutOfDate && input.config.auto_rebase !== false) {
        await githubFetch(apiBase, token, `/repos/${repo}/pulls/${pr.number}/update-branch`, {
          method: "PUT",
          body: JSON.stringify({ expected_head_sha: activeHeadSha }),
        });
        if (apiBase === "https://api.github.com") {
          await new Promise((r) => setTimeout(r, 1500));
        }
        const refreshed = await githubFetch<GitHubPullRecord>(
          apiBase,
          token,
          `/repos/${repo}/pulls/${pr.number}`
        ).catch(() => pr);
        activeHeadSha = refreshed.head.sha;

        if (input.requireChecks) {
          const checkOutcome = await this.verifyCommitChecks(
            apiBase,
            token,
            repo,
            pr.number,
            activeHeadSha
          );
          if (!checkOutcome.ok) {
            return {
              merged: false,
              ref: `PR #${pr.number}`,
              prNumber: pr.number,
              issueId,
              branch: pr.head.ref,
              baseBranch: pr.base.ref,
              commitSha: activeHeadSha,
              url: pr.html_url,
              summary: `Updated PR #${pr.number} branch to ${activeHeadSha.slice(0, 7)}; deferring merge until checks pass (${checkOutcome.reason})`,
            };
          }
        }
        mergeRes = await attemptMerge(activeHeadSha);
      } else {
        throw err;
      }
    }

    if (mergeRes.merged === false) {
      throw new Error(`GitHub refused to merge PR #${pr.number}: ${mergeRes.message ?? "unknown reason"}`);
    }

    const shouldDeleteBranch =
      input.deleteBranch !== false &&
      pr.head.ref !== pr.base.ref &&
      (!pr.head.repo?.full_name || pr.head.repo.full_name.toLowerCase() === repo.toLowerCase());

    if (shouldDeleteBranch) {
      const encodedRef = pr.head.ref
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      await githubFetch(apiBase, token, `/repos/${repo}/git/refs/heads/${encodedRef}`, {
        method: "DELETE",
      }).catch(() => undefined);
    }

    const commitSha = mergeRes.sha ? mergeRes.sha.slice(0, 7) : undefined;
    return {
      merged: true,
      ref: `PR #${pr.number}`,
      prNumber: pr.number,
      issueId,
      branch: pr.head.ref,
      baseBranch: pr.base.ref,
      commitSha: mergeRes.sha,
      url: pr.html_url,
      summary: `Merged PR #${pr.number} (${mergeMethod}) ${pr.head.ref} → ${pr.base.ref}${commitSha ? ` (${commitSha})` : ""} (${pr.html_url})`,
    };
  }
}

/**
 * GitHub Actions Check Runs Gate (`plugin: github-checks`)
 *
 * Waits for remote GitHub Actions check-runs on a pushed branch/SHA and reports
 * pass/fail diagnostics back to the factory loop.
 */
export class GitHubChecksGatePlugin implements GatePlugin {
  readonly name = "github-checks";

  async evaluate(input: GateInput): Promise<GateResult> {
    const token = await resolveGitHubToken();
    if (!token) {
      throw new Error("github-checks gate requires GITHUB_TOKEN / GH_TOKEN or `gh auth login`.");
    }

    const repo = resolveRepoSlug(input.config);
    const apiBase = resolveGitHubApiBase(input.config);
    const pollIntervalMs =
      typeof input.config.poll_interval_ms === "number" ? input.config.poll_interval_ms : 5000;
    const timeoutMs =
      typeof input.config.timeout_ms === "number" ? input.config.timeout_ms : 300_000;
    const ref = input.workspace.branch;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const data = await githubFetch<{
        total_count: number;
        check_runs: Array<{ name: string; status: string; conclusion: string | null; html_url?: string }>;
      }>(apiBase, token, `/repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs`);

      const runs = data.check_runs ?? [];
      const pending = runs.filter((r) => r.status !== "completed");

      if (runs.length > 0 && pending.length === 0) {
        const failed = runs.filter(
          (r) => r.conclusion !== "success" && r.conclusion !== "neutral" && r.conclusion !== "skipped"
        );
        if (failed.length > 0) {
          return {
            passed: false,
            reason: `GitHub Checks failed (${failed.length}/${runs.length}): ${failed.map((f) => `${f.name}=${f.conclusion}`).join(", ")}`,
            details: failed.map((f) => `- ${f.name}: ${f.conclusion} ${f.html_url ?? ""}`).join("\n"),
            metrics: { totalChecks: runs.length, failedChecks: failed.length },
          };
        }
        return {
          passed: true,
          reason: `All ${runs.length} GitHub Check(s) passed on ${ref}`,
          metrics: { totalChecks: runs.length, failedChecks: 0 },
        };
      }

      if (Date.now() >= deadline) {
        return {
          passed: false,
          reason:
            runs.length === 0
              ? `Timed out waiting for GitHub Checks to start on ${ref}`
              : `Timed out waiting for ${pending.length} pending GitHub Check(s) on ${ref}`,
        };
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }
}
