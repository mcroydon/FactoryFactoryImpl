import type { FileChange } from "./plugins.js";
import type { TrustConfig } from "./schema.js";

export const DEFAULT_DENY_PATHS = [
  ".github/workflows/**",
  "factory.yml",
  "AGENTS.md",
  ".git/**",
];

export const DEFAULT_ALLOWED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

const SENSITIVE_EXACT_ENV_KEYS = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "LINEAR_API_KEY",
  "SLACK_WEBHOOK_URL",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "SSH_AUTH_SOCK",
  "DOCKER_AUTH_CONFIG",
]);

const SENSITIVE_ENV_SUFFIXES = [
  "_TOKEN",
  "_SECRET",
  "_API_KEY",
  "_PASSWORD",
  "_PRIVATE_KEY",
  "_WEBHOOK_URL",
  "_ACCESS_KEY",
];

/**
 * Normalizes a workspace-relative path to POSIX form without leading `./`.
 * Returns `null` if the path attempts directory traversal (`..`), is absolute (`/`),
 * uses a Windows drive prefix (`C:` or `C:/`), or contains null bytes.
 */
export function normalizeRelativePath(filePath: string): string | null {
  if (!filePath || filePath.includes("\0")) return null;
  const posix = filePath.replace(/\\/g, "/").trim();
  if (!posix || posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) {
    return null;
  }
  const parts: string[] = [];
  for (const seg of posix.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

function globToRegExp(pattern: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // Handle `/**` or `**/` or standalone `**`
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

/**
 * Hardened protected-path matcher (case-insensitive for macOS/Windows safety).
 * - Rejects absolute paths, Windows drive-relative paths, and `..` traversal unconditionally (returns true = violation).
 * - Matches exact paths, `dir/**` prefixes, `dir/*`, `*.ext`, `.env*`, and `**\/*.key` globs cleanly.
 */
export function matchesProtectedPath(filePath: string, pattern: string): boolean {
  const norm = normalizeRelativePath(filePath);
  if (norm === null) return true; // Traversal or absolute path is always a protected-path violation

  const normLower = norm.toLowerCase();
  const normPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "").trim().toLowerCase();
  if (!normPat) return false;

  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (!prefix) return true;
    return normLower === prefix || normLower.startsWith(`${prefix}/`);
  }
  if (normPat.includes("*") || normPat.includes("?")) {
    return globToRegExp(normPat).test(normLower);
  }
  return normLower === normPat;
}

/**
 * Checks whether a normalized workspace path touches any `.git` segment (case-insensitive).
 */
export function isGitMetadataPath(filePath: string): boolean {
  const norm = normalizeRelativePath(filePath);
  if (norm === null) return true;
  return norm
    .toLowerCase()
    .split("/")
    .some((seg) => seg === ".git");
}

/**
 * Checks a set of candidate FileChanges against path-traversal, `.git` metadata,
 * and `trust.deny_paths` (defaults to `DEFAULT_DENY_PATHS` when omitted).
 */
export function findDeniedPathViolation(
  changes: FileChange[],
  denyPaths?: string[]
): { path: string; pattern: string } | null {
  const effectiveDeny = denyPaths ?? DEFAULT_DENY_PATHS;
  for (const ch of changes) {
    const norm = normalizeRelativePath(ch.path);
    if (norm === null) {
      return { path: ch.path, pattern: "<path-traversal-or-absolute>" };
    }
    if (isGitMetadataPath(norm)) {
      return { path: ch.path, pattern: ".git/**" };
    }
    for (const pat of effectiveDeny) {
      if (matchesProtectedPath(norm, pat)) {
        return { path: ch.path, pattern: pat };
      }
    }
  }
  return null;
}

/**
 * Redacts credentials, git HTTP auth headers, bearer tokens, and common provider API keys
 * from error messages before logging, emitting telemetry, or posting public issue comments.
 */
export function redactSecrets(text: string, extraSecrets: string[] = []): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("***REDACTED***");
    }
  }
  out = out.replace(/AUTHORIZATION:\s*(?:basic|bearer)\s+[^\s'"]+/gi, "AUTHORIZATION: ***REDACTED***");
  out = out.replace(/(http\.[^\s=]*extraheader=)[^\s'"]+/gi, "$1***REDACTED***");
  out = out.replace(/x-access-token:[^\s@'"]+/gi, "x-access-token:***REDACTED***");
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, "$1***REDACTED***$2");
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{16,}|lin_api_[A-Za-z0-9_-]{10,})\b/g, "***REDACTED***");
  return out;
}

/**
 * Determines whether a GitHub (or external tracker) actor is authorized to trigger
 * factory work or issue `/approve` commands under the declared `trust` policy.
 *
 * Secure by default:
 *  - If `trust.authorized_actors` is non-empty, the actor's login MUST be in that list
 *    (case-insensitive).
 *  - Otherwise, the actor's `author_association` MUST be in `trust.allowed_associations`
 *    (defaults to `["OWNER", "MEMBER", "COLLABORATOR"]`).
 */
export function isActorAuthorized(
  login: string | undefined,
  authorAssociation: string | undefined,
  trust?: TrustConfig,
  extraAllowedLogins?: string[]
): boolean {
  const allowLogins = [
    ...(trust?.authorized_actors ?? []),
    ...(extraAllowedLogins ?? []),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (allowLogins.length > 0) {
    return Boolean(login && allowLogins.includes(login.trim().toLowerCase()));
  }

  const allowedAssocs = new Set(
    (trust?.allowed_associations ?? DEFAULT_ALLOWED_ASSOCIATIONS).map((a) => a.toUpperCase())
  );
  return Boolean(authorAssociation && allowedAssocs.has(authorAssociation.toUpperCase()));
}

/**
 * Returns a copy of `env` with sensitive host credentials stripped (tokens, API keys,
 * secrets, webhooks, SSH agent socket), optionally preserving an explicit allowlist
 * (e.g. only the single LLM provider key needed by a CLI coding harness).
 */
export function scrubHostEnv(
  env: Record<string, string | undefined>,
  preserveKeys: string[] = []
): Record<string, string> {
  const keep = new Set(preserveKeys.map((k) => k.toUpperCase()));
  const out: Record<string, string> = {};

  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (keep.has(upper)) {
      out[k] = v;
      continue;
    }
    if (SENSITIVE_EXACT_ENV_KEYS.has(upper)) continue;
    if (SENSITIVE_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix))) continue;
    out[k] = v;
  }

  return out;
}
