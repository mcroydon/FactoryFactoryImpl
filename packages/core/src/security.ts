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
 * Returns `null` if the path attempts directory traversal (`..`) or is absolute (`/`).
 */
export function normalizeRelativePath(filePath: string): string | null {
  const posix = filePath.replace(/\\/g, "/").trim();
  if (!posix || posix.startsWith("/") || /^[A-Za-z]:\//.test(posix)) {
    return null;
  }
  const parts: string[] = [];
  for (const seg of posix.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Hardened protected-path matcher.
 * - Rejects absolute paths and `..` traversal unconditionally (returns true = violation).
 * - Matches exact paths, `dir/**` prefixes, and `*.ext` / prefix wildcards cleanly.
 */
export function matchesProtectedPath(filePath: string, pattern: string): boolean {
  const norm = normalizeRelativePath(filePath);
  if (norm === null) return true; // Traversal or absolute path is always a protected-path violation

  const normPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!normPat) return false;

  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    return norm === prefix || norm.startsWith(`${prefix}/`);
  }
  if (normPat.endsWith("/*")) {
    const prefix = normPat.slice(0, -2);
    return norm.startsWith(`${prefix}/`) && !norm.slice(prefix.length + 1).includes("/");
  }
  return norm === normPat;
}

/**
 * Checks a set of candidate FileChanges against path-traversal and trust deny_paths.
 */
export function findDeniedPathViolation(
  changes: FileChange[],
  denyPaths?: string[]
): { path: string; pattern: string } | null {
  const effectiveDeny = denyPaths ?? [];
  for (const ch of changes) {
    const norm = normalizeRelativePath(ch.path);
    if (norm === null) {
      return { path: ch.path, pattern: "<path-traversal-or-absolute>" };
    }
    if (norm === ".git" || norm.startsWith(".git/")) {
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
