import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  FileChange,
  findDeniedPathViolation,
  isGitMetadataPath,
  normalizeRelativePath,
  redactSecrets,
  scrubHostEnv,
} from "@ffimpl/core";

const execFileAsync = promisify(execFile);

/**
 * Hardened git `-c` flags prepended to every host `git` invocation against
 * untrusted or container-mounted workspaces so tampered git configs/hooks
 * cannot execute host commands.
 */
export const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "uploadpack.packObjectsHook=",
] as const;

export interface SafeGitOptions {
  extraEnv?: Record<string, string | undefined>;
  preserveHostEnv?: string[];
  redactValues?: string[];
  maxBuffer?: number;
}

/**
 * Executes `git` on the host with command-execution config overrides disabled,
 * scrubbed host environment, and redacted error messages.
 */
export async function runSafeGit(
  cwd: string,
  args: string[],
  options: SafeGitOptions = {}
): Promise<string> {
  const baseEnv = scrubHostEnv(process.env, [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    ...(options.preserveHostEnv ?? []),
  ]);
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [k, v] of Object.entries(options.extraEnv ?? {})) {
    if (v !== undefined) env[k] = v;
  }

  try {
    const { stdout } = await execFileAsync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
      cwd,
      env,
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    });
    return stdout;
  } catch (err: unknown) {
    const e = err as { message?: string; stderr?: string; stdout?: string; code?: unknown };
    const safeMsg = redactSecrets(e.message ?? String(err), options.redactValues);
    const safeErr = new Error(safeMsg);
    if (e.stderr) (safeErr as { stderr?: string }).stderr = redactSecrets(e.stderr, options.redactValues);
    if (e.stdout) (safeErr as { stdout?: string }).stdout = redactSecrets(e.stdout, options.redactValues);
    if (e.code !== undefined) (safeErr as { code?: unknown }).code = e.code;
    throw safeErr;
  }
}

export interface SafeWorkspacePathOptions {
  mode?: "read" | "write" | "delete";
  /** Block any `.git` segment case-insensitively (defaults to true). */
  blockGit?: boolean;
  /** Enforce `trust.deny_paths` (defaults to `DEFAULT_DENY_PATHS` when `denyPaths` is undefined). */
  enforceDenyPaths?: boolean;
  denyPaths?: string[];
}

/**
 * Canonical workspace containment & symlink guard shared across host-side
 * workers, `agent-loop`, `local-git`, and `remote-sandbox`.
 *
 * - Rejects traversal (`..`), absolute paths, Windows drive prefixes, and null bytes.
 * - Resolves `realpath(workspaceRoot)` and walks existing ancestors to block directory symlink escapes.
 * - Calls `lstat(fullPath)` to unconditionally reject symbolic links (including dangling symlinks).
 * - Checks `.git` metadata and `deny_paths` against BOTH lexical and canonical relative paths.
 */
export async function assertSafeWorkspacePath(
  workspaceRoot: string,
  rawRelPath: string,
  options: SafeWorkspacePathOptions = {}
): Promise<{ absPath: string; relPath: string }> {
  const mode = options.mode ?? "write";
  const blockGit = options.blockGit ?? true;
  const norm = normalizeRelativePath(rawRelPath);
  if (norm === null) {
    throw new Error(`Security violation: "${rawRelPath}" escapes workspace root`);
  }
  if (blockGit && isGitMetadataPath(norm)) {
    throw new Error(`Security violation: refusing to ${mode} protected git metadata "${rawRelPath}"`);
  }

  const realRoot = await fs.realpath(workspaceRoot);
  const fullPath = path.resolve(realRoot, norm);
  const relCheck = path.relative(realRoot, fullPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new Error(`Security violation: "${rawRelPath}" escapes workspace root`);
  }

  // Walk existing parent components to verify no symlink escapes the workspace root
  let cursor = path.dirname(fullPath);
  let canonicalParentRel = "";
  while (cursor.length >= realRoot.length) {
    const realCursor = await fs.realpath(cursor).catch(() => null);
    if (realCursor) {
      const parentRel = path.relative(realRoot, realCursor);
      if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
        throw new Error(`Security violation: symlink in "${rawRelPath}" escapes workspace root`);
      }
      const tail = path.relative(cursor, fullPath);
      canonicalParentRel = parentRel ? path.posix.join(parentRel.replace(/\\/g, "/"), tail.replace(/\\/g, "/")) : tail.replace(/\\/g, "/");
      break;
    }
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }

  // Reject symbolic links directly (catches both live and dangling symlinks!)
  const targetLstat = await fs.lstat(fullPath).catch(() => null);
  if (targetLstat?.isSymbolicLink()) {
    throw new Error(`Security violation: refusing to ${mode} through symlink "${rawRelPath}"`);
  }

  const canonicalRel = normalizeRelativePath(canonicalParentRel || norm);
  if (canonicalRel === null) {
    throw new Error(`Security violation: canonical path for "${rawRelPath}" escapes workspace root`);
  }
  if (blockGit && isGitMetadataPath(canonicalRel)) {
    throw new Error(`Security violation: canonical target "${canonicalRel}" touches protected git metadata`);
  }

  if (options.enforceDenyPaths) {
    const candidateChanges: FileChange[] = [
      { path: norm, content: "", linesAdded: 0, linesRemoved: 0 },
      ...(canonicalRel !== norm
        ? [{ path: canonicalRel, content: "", linesAdded: 0, linesRemoved: 0 }]
        : []),
    ];
    const hit = findDeniedPathViolation(candidateChanges, options.denyPaths);
    if (hit) {
      throw new Error(
        `Security violation: "${rawRelPath}" matches protected deny_paths pattern "${hit.pattern}"`
      );
    }
  }

  return { absPath: fullPath, relPath: norm };
}

const DANGEROUS_GIT_CONFIG_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "core.fsmonitor", re: /^\s*fsmonitor\s*=/im },
  { name: "core.hooksPath", re: /^\s*hookspath\s*=/im },
  { name: "core.sshCommand", re: /^\s*sshcommand\s*=/im },
  { name: "core.askPass", re: /^\s*askpass\s*=/im },
  { name: "core.pager", re: /^\s*pager\s*=/im },
  { name: "core.editor", re: /^\s*editor\s*=/im },
  { name: "uploadpack.packObjectsHook", re: /^\s*packobjectshook\s*=/im },
  { name: "credential.helper", re: /^\s*\[credential\b/im },
  { name: "filter.*", re: /^\s*\[filter\s+"/im },
  { name: "diff.*", re: /^\s*\[diff\s+"/im },
  { name: "alias.*", re: /^\s*\[alias\]/im },
];

async function inspectGitConfigFile(configPath: string): Promise<void> {
  const raw = await fs.readFile(configPath, "utf8").catch(() => null);
  if (raw === null) return;
  for (const { name, re } of DANGEROUS_GIT_CONFIG_PATTERNS) {
    if (re.test(raw)) {
      throw new Error(
        `Security violation: untrusted workspace git config "${configPath}" contains disallowed directive "${name}"`
      );
    }
  }
}

async function inspectGitHooksDir(hooksDir: string): Promise<void> {
  const entries = await fs.readdir(hooksDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.endsWith(".sample")) continue;
    throw new Error(
      `Security violation: unexpected git hook "${entry.name}" found in untrusted workspace "${hooksDir}"`
    );
  }
}

/**
 * Verifies that `.git` metadata inside a workspace has not been tampered with
 * by an untrusted or containerized worker before the host invokes `git`.
 */
export async function verifyWorkspaceGitIntegrity(
  workspacePath: string,
  expectedMode?: "worktree" | "clone"
): Promise<void> {
  const gitEntryPath = path.join(workspacePath, ".git");
  const st = await fs.lstat(gitEntryPath).catch(() => null);
  if (!st) return;

  if (st.isSymbolicLink()) {
    throw new Error(`Security violation: workspace ".git" at "${workspacePath}" is a symbolic link`);
  }

  if (st.isFile()) {
    const raw = await fs.readFile(gitEntryPath, "utf8");
    const match = /^gitdir:\s*(.+)$/im.exec(raw.trim());
    if (!match) {
      throw new Error(`Security violation: malformed ".git" pointer file in "${workspacePath}"`);
    }
    const targetGitDir = path.resolve(workspacePath, match[1].trim());
    const realWs = await fs.realpath(workspacePath).catch(() => path.resolve(workspacePath));
    const realTarget = await fs.realpath(targetGitDir).catch(() => targetGitDir);
    const relToWs = path.relative(realWs, realTarget);
    if (!relToWs.startsWith("..") && !path.isAbsolute(relToWs)) {
      throw new Error(
        `Security violation: workspace ".git" pointer resolves inside writable workspace ("${targetGitDir}")`
      );
    }
    await inspectGitConfigFile(path.join(realTarget, "config"));
    await inspectGitHooksDir(path.join(realTarget, "hooks"));
    return;
  }

  if (st.isDirectory()) {
    if (expectedMode === "worktree") {
      throw new Error(
        `Security violation: worktree ".git" pointer was replaced with a directory in "${workspacePath}"`
      );
    }
    await inspectGitConfigFile(path.join(gitEntryPath, "config"));
    await inspectGitHooksDir(path.join(gitEntryPath, "hooks"));
  }
}

/**
 * Authoritatively collects all workspace file changes relative to `baseCommitSha`
 * (covering committed worktree commits, uncommitted modifications, untracked files,
 * deletions, and renames) using `SAFE_GIT_CONFIG_ARGS` and `lstat` symlink checks.
 */
export async function collectAuthoritativeGitChanges(
  workspaceDir: string,
  baseCommitSha?: string,
  maxBytesPerFile = 512_000
): Promise<FileChange[]> {
  await verifyWorkspaceGitIntegrity(workspaceDir);

  const realRoot = await fs.realpath(workspaceDir);
  const changedPaths = new Map<string, { deleted: boolean }>();

  // 1. Committed + staged + unstaged diff against immutable base commit SHA (catches worker `git commit`!)
  if (baseCommitSha && /^[0-9a-f]{7,40}$/i.test(baseCommitSha)) {
    const diffOut = await runSafeGit(workspaceDir, [
      "diff",
      "--name-status",
      "-z",
      baseCommitSha,
    ]).catch(() => "");

    const tokens = diffOut.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const status = tokens[i];
      if (!status) {
        i += 1;
        continue;
      }
      if (status.startsWith("R") || status.startsWith("C")) {
        const oldPath = tokens[i + 1];
        const newPath = tokens[i + 2];
        if (oldPath) changedPaths.set(oldPath, { deleted: status.startsWith("R") });
        if (newPath) changedPaths.set(newPath, { deleted: false });
        i += 3;
      } else {
        const filePath = tokens[i + 1];
        if (filePath) changedPaths.set(filePath, { deleted: status.startsWith("D") });
        i += 2;
      }
    }
  }

  // 2. Uncommitted + untracked files via porcelain -z
  const statusOut = await runSafeGit(workspaceDir, [
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
  ]).catch(() => "");

  const statusTokens = statusOut.split("\0");
  let idx = 0;
  while (idx < statusTokens.length) {
    const entry = statusTokens[idx];
    if (!entry || entry.length < 4) {
      idx += 1;
      continue;
    }
    const xy = entry.slice(0, 2);
    const firstPath = entry.slice(3);
    if (xy.includes("R") || xy.includes("C")) {
      const secondPath = statusTokens[idx + 1];
      // In `git status --porcelain=v1 -z`, format for R/C is: `XY newPath\0oldPath\0`
      if (firstPath) changedPaths.set(firstPath, { deleted: false });
      if (secondPath) changedPaths.set(secondPath, { deleted: xy.includes("R") });
      idx += 2;
    } else {
      const isDel = xy[0] === "D" || xy[1] === "D";
      if (firstPath) changedPaths.set(firstPath, { deleted: isDel });
      idx += 1;
    }
  }

  // 3. Collect numstat for line counts (best-effort)
  const numstatMap = new Map<string, { added: number; removed: number }>();
  const diffStatArgs =
    baseCommitSha && /^[0-9a-f]{7,40}$/i.test(baseCommitSha)
      ? ["diff", "--numstat", baseCommitSha]
      : ["diff", "--numstat"];
  const diffStat = await runSafeGit(workspaceDir, diffStatArgs).catch(() => "");
  for (const line of diffStat.split("\n")) {
    const parts = line.trim().split(/\t/);
    if (parts.length >= 3) {
      numstatMap.set(parts[2], {
        added: Number(parts[0]) || 0,
        removed: Number(parts[1]) || 0,
      });
    }
  }

  // 4. Materialize FileChange entries safely using lstat (never following symlinks!)
  const changes: FileChange[] = [];
  for (const [rel, meta] of changedPaths.entries()) {
    const norm = normalizeRelativePath(rel);
    if (norm === null) {
      changes.push({ path: rel, content: "", linesAdded: 0, linesRemoved: 0 });
      continue;
    }

    const full = path.resolve(realRoot, norm);
    const lstat = await fs.lstat(full).catch(() => null);

    if (!lstat) {
      // File was deleted (or renamed away)
      const diff = numstatMap.get(norm);
      changes.push({
        path: norm,
        content: "",
        deleted: true,
        linesAdded: diff?.added ?? 0,
        linesRemoved: diff?.removed ?? 1,
      });
      continue;
    }

    if (lstat.isSymbolicLink()) {
      // Check whether the symlink escapes the workspace root; never read symlink target contents!
      const linkTarget = await fs.readlink(full).catch(() => "");
      const resolvedLink = path.resolve(path.dirname(full), linkTarget);
      const realLink = await fs.realpath(full).catch(() => resolvedLink);
      const relToRoot = path.relative(realRoot, realLink);
      if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
        throw new Error(
          `Security violation: workspace contains escaping symlink "${norm}" -> "${linkTarget}"`
        );
      }
      changes.push({
        path: norm,
        content: "",
        linesAdded: 0,
        linesRemoved: 0,
      });
      continue;
    }

    if (!lstat.isFile()) continue;

    let content = "";
    if (lstat.size <= maxBytesPerFile) {
      const buf = await fs.readFile(full);
      content = buf.includes(0) ? "" : buf.toString("utf8");
    }
    const diff = numstatMap.get(norm);
    changes.push({
      path: norm,
      content,
      deleted: meta.deleted && !lstat.isFile() ? true : undefined,
      linesAdded: diff ? diff.added : content ? content.split("\n").length : 0,
      linesRemoved: diff ? diff.removed : 0,
    });
  }

  return changes;
}
