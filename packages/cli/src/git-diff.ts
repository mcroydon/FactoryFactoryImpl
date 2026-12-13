import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FactoryConfig } from "@ffimpl/core";
import { SAFE_GIT_CONFIG_ARGS } from "@ffimpl/plugins";

const execFileAsync = promisify(execFile);

export interface ParsedDiffFile {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  patch: string;
}

export interface IssueDiffResult {
  issueId: string;
  source: "worktree" | "branch" | "commit" | "none";
  ref?: string;
  baseBranch?: string;
  files: ParsedDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated?: boolean;
}

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
      cwd,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 8000,
    });
    return stdout;
  } catch {
    return null;
  }
}

export function parseUnifiedDiff(rawDiff: string, maxChars = 160_000): {
  files: ParsedDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
} {
  const truncated = rawDiff.length > maxChars;
  const text = truncated ? rawDiff.slice(0, maxChars) : rawDiff;
  const chunks = text.split(/(?=^diff --git )/m).filter((c) => c.trim().startsWith("diff --git "));
  const files: ParsedDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    const header = lines[0] ?? "";
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
    const oldPath = match?.[1];
    const newPath = match?.[2] ?? oldPath ?? "unknown";

    let status: ParsedDiffFile["status"] = "modified";
    if (chunk.includes("\nnew file mode ")) status = "added";
    else if (chunk.includes("\ndeleted file mode ")) status = "deleted";
    else if (chunk.includes("\nrename from ")) status = "renamed";

    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }

    totalAdditions += additions;
    totalDeletions += deletions;

    files.push({
      path: newPath,
      ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
      status,
      additions,
      deletions,
      patch: chunk.trimEnd(),
    });
  }

  return { files, totalAdditions, totalDeletions, truncated };
}

function sanitizeBranchSlug(issueId: string): string {
  return issueId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

async function resolveRepoDir(config: FactoryConfig, baseDir: string, dataDir: string): Promise<string | null> {
  const candidates: string[] = [];
  if (typeof config.repo.path === "string" && config.repo.path.trim()) {
    candidates.push(path.resolve(baseDir, config.repo.path));
  }
  candidates.push(path.join(dataDir, "remote-repo"));
  candidates.push(baseDir);

  for (const dir of candidates) {
    const ok = await runGit(dir, ["rev-parse", "--git-dir"]);
    if (ok !== null) return dir;
  }
  return null;
}

export async function resolveIssueDiff(options: {
  config: FactoryConfig;
  baseDir: string;
  dataDir: string;
  issueId: string;
  commitSha?: string;
}): Promise<IssueDiffResult> {
  const { config, baseDir, dataDir, issueId, commitSha } = options;
  const repoDir = await resolveRepoDir(config, baseDir, dataDir);
  if (!repoDir) {
    return { issueId, source: "none", files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  const rawDefaultBranch = (config.repo.default_branch ?? "main").trim();
  const defaultBranch =
    rawDefaultBranch && !rawDefaultBranch.startsWith("-") && !/\s/.test(rawDefaultBranch)
      ? rawDefaultBranch
      : "main";
  const slug = sanitizeBranchSlug(issueId);
  if (!slug) {
    return { issueId, source: "none", files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  // 1. Check active worktrees / clone sandboxes matching this issue
  const wsRoots = [
    path.join(dataDir, "worktrees"),
    path.join(dataDir, "clones"),
    path.join(baseDir, ".factory", "worktrees"),
    path.join(baseDir, ".factory", "clones"),
    path.join(repoDir, ".worktrees"),
  ];
  for (const root of wsRoots) {
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      const hit = entries.find(
        (e) => e.isDirectory() && e.name.toLowerCase().includes(slug)
      );
      if (hit) {
        const wsPath = path.join(root, hit.name);
        const diff = await runGit(wsPath, ["diff", "HEAD"]);
        if (diff && diff.trim()) {
          const parsed = parseUnifiedDiff(diff);
          return {
            issueId,
            source: "worktree",
            ref: hit.name,
            baseBranch: defaultBranch,
            ...parsed,
          };
        }
      }
    } catch {
      // directory doesn't exist
    }
  }

  // 2. Check local/remote branches matching issue slug (e.g. factory/gh-42 or ffimpl/iss-1)
  const branchesOut = await runGit(repoDir, ["branch", "--all", "--format=%(refname:short)"]);
  if (branchesOut) {
    const branchList = branchesOut
      .split("\n")
      .map((b) => b.trim())
      .filter(Boolean);
    const matchingBranch = branchList.find((b) => {
      const lower = b.toLowerCase();
      return (
        lower === `factory/${slug}` ||
        lower === `ffimpl/${slug}` ||
        lower.endsWith(`/${slug}`) ||
        lower.includes(`factory/${slug}-`) ||
        lower.includes(`ffimpl/${slug}-`)
      );
    });
    if (matchingBranch) {
      const diff =
        (await runGit(repoDir, ["diff", `${defaultBranch}...${matchingBranch}`])) ??
        (await runGit(repoDir, ["diff", `origin/${defaultBranch}...${matchingBranch}`]));
      if (diff && diff.trim()) {
        const parsed = parseUnifiedDiff(diff);
        return {
          issueId,
          source: "branch",
          ref: matchingBranch,
          baseBranch: defaultBranch,
          ...parsed,
        };
      }
    }
  }

  // 3. Fallback to saved commitSha (for merged/done issues)
  if (commitSha && /^[a-f0-9]{7,40}$/i.test(commitSha)) {
    const showDiff = await runGit(repoDir, ["show", "--format=", "--patch", "-m", "--first-parent", commitSha]);
    if (showDiff && showDiff.trim()) {
      const parsed = parseUnifiedDiff(showDiff);
      return {
        issueId,
        source: "commit",
        ref: commitSha,
        baseBranch: defaultBranch,
        ...parsed,
      };
    }
  }

  // 4. Check git log commit message mentioning the issue ID (e.g. "GH-42" or "ISS-1")
  const logSha = await runGit(repoDir, [
    "log",
    "-n",
    "1",
    "--format=%H",
    "--fixed-strings",
    `--grep=${issueId}`,
    "--",
  ]);
  const foundSha = logSha?.trim();
  if (foundSha && /^[a-f0-9]{7,40}$/i.test(foundSha)) {
    const showDiff = await runGit(repoDir, ["show", "--format=", "--patch", "-m", "--first-parent", foundSha]);
    if (showDiff && showDiff.trim()) {
      const parsed = parseUnifiedDiff(showDiff);
      return {
        issueId,
        source: "commit",
        ref: foundSha,
        baseBranch: defaultBranch,
        ...parsed,
      };
    }
  }

  return { issueId, source: "none", files: [], totalAdditions: 0, totalDeletions: 0 };
}
