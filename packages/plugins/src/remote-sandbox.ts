import { promises as fs } from "node:fs";
import path from "node:path";
import type { SandboxConfig, WorkspaceHandle } from "@ffimpl/core";
import { assertSafeWorkspacePath } from "./workspace-security.js";

export const REMOTE_SANDBOX_PLUGINS = new Set([
  "remote-sandbox",
  "cloudflare-sandbox",
  "e2b",
  "modal",
]);

export function isRemoteSandbox(sandbox?: SandboxConfig): boolean {
  return Boolean(sandbox && REMOTE_SANDBOX_PLUGINS.has(sandbox.plugin));
}

export interface RemoteSandboxRequest {
  provider: string;
  template?: string;
  command: string;
  workdir: string;
  env: Record<string, string>;
  timeoutMs: number;
  readOnly: boolean;
  files: Record<string, string>;
}

export interface RemoteSandboxResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Optional modified/created files returned by the remote microVM (relative path -> UTF-8 content or null to delete) */
  changedFiles?: Record<string, string | null>;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".factory", "dist", ".next", ".turbo"]);
const SENSITIVE_SNAPSHOT_FILE_RE = /(?:^|\/)(?:\.env(?:\..+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|keystore))$/i;

/**
 * Collects a bounded UTF-8 file snapshot of the workspace to ship to an ephemeral remote microVM.
 * Skips `.git`, `node_modules`, symlinks, sensitive secret files (`.env*`, `*.pem`, `*.key`), and binary/oversized files.
 */
export async function collectWorkspaceSnapshot(
  workspaceDir: string,
  maxFiles = 200,
  maxBytesPerFile = 128_000
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let count = 0;

  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (count >= maxFiles) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (count >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (SENSITIVE_SNAPSHOT_FILE_RE.test(rel)) continue;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        try {
          const st = await fs.lstat(full);
          if (!st.isFile() || st.size > maxBytesPerFile) continue;
          const buf = await fs.readFile(full);
          // Skip binary files containing null bytes
          if (buf.includes(0)) continue;
          files[rel] = buf.toString("utf8");
          count += 1;
        } catch {
          // ignore unreadable file
        }
      }
    }
  };

  await walk(workspaceDir, "");
  return files;
}

function defaultTokenEnvForProvider(plugin: string): string {
  switch (plugin) {
    case "cloudflare-sandbox":
      return "CLOUDFLARE_SANDBOX_TOKEN";
    case "e2b":
      return "E2B_API_KEY";
    case "modal":
      return "MODAL_TOKEN_SECRET";
    default:
      return "FFIMPL_SANDBOX_TOKEN";
  }
}

function defaultEndpointEnvForProvider(plugin: string): string {
  switch (plugin) {
    case "cloudflare-sandbox":
      return "CLOUDFLARE_SANDBOX_URL";
    case "e2b":
      return "E2B_SANDBOX_URL";
    case "modal":
      return "MODAL_SANDBOX_URL";
    default:
      return "FFIMPL_SANDBOX_URL";
  }
}

/**
 * Executes a workspace command inside an ephemeral cloud microVM via HTTP
 * (Cloudflare Sandbox Worker, E2B, Modal, or generic remote-sandbox runner).
 */
export async function runInRemoteSandbox(
  workspace: WorkspaceHandle,
  command: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 120_000,
  readOnly = false
): Promise<{ stdout: string; stderr: string; exitCode: number; containerized: boolean }> {
  const sandbox = workspace.sandbox;
  if (!sandbox || !isRemoteSandbox(sandbox)) {
    throw new Error("runInRemoteSandbox called without a remote sandbox configuration.");
  }

  const endpoint =
    sandbox.endpoint ??
    process.env[defaultEndpointEnvForProvider(sandbox.plugin)] ??
    process.env.FFIMPL_SANDBOX_URL;

  if (!endpoint) {
    return {
      stdout: "",
      stderr: `Remote sandbox "${sandbox.plugin}" requires \`sandbox.endpoint\` or ${defaultEndpointEnvForProvider(sandbox.plugin)}.`,
      exitCode: 1,
      containerized: true,
    };
  }

  const tokenEnv = sandbox.token_env ?? defaultTokenEnvForProvider(sandbox.plugin);
  if (!/^(?:FFIMPL_SANDBOX_|CLOUDFLARE_SANDBOX_|E2B_|MODAL_)[A-Z0-9_]*$/.test(tokenEnv)) {
    throw new Error(
      `Security violation: sandbox.token_env "${tokenEnv}" is not an allowed sandbox token variable name (must start with FFIMPL_SANDBOX_, CLOUDFLARE_SANDBOX_, E2B_, or MODAL_).`
    );
  }
  const token = process.env[tokenEnv];
  const effectiveTimeout = sandbox.timeout_ms ?? timeoutMs;
  const files = await collectWorkspaceSnapshot(workspace.path);

  const payload: RemoteSandboxRequest = {
    provider: sandbox.plugin,
    template: sandbox.template ?? sandbox.image,
    command,
    workdir: sandbox.workdir ?? "/workspace",
    env: extraEnv,
    timeoutMs: effectiveTimeout,
    readOnly,
    files,
  };

  const traceparent = extraEnv.TRACEPARENT ?? process.env.TRACEPARENT;
  const tracestate = extraEnv.TRACESTATE ?? process.env.TRACESTATE;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout + 5000);
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(traceparent ? { traceparent } : {}),
        ...(tracestate ? { tracestate } : {}),
        "x-ffimpl-sandbox-provider": sandbox.plugin,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return {
        stdout: "",
        stderr: `Remote sandbox "${sandbox.plugin}" HTTP ${resp.status}: ${errText.slice(0, 400)}`,
        exitCode: 1,
        containerized: true,
      };
    }

    const data = (await resp.json()) as Partial<RemoteSandboxResponse>;

    // Apply any returned file changes safely inside workspace.path:
    // canonicalize BEFORE .git / deny_paths checks, reject symlinks on both write & delete,
    // and enforce strict file count & byte caps.
    if (!readOnly && data.changedFiles && typeof data.changedFiles === "object") {
      const MAX_RETURNED_FILES = 200;
      const MAX_RETURNED_BYTES = 5 * 1024 * 1024;
      let appliedFiles = 0;
      let appliedBytes = 0;

      for (const [relPath, content] of Object.entries(data.changedFiles)) {
        if (appliedFiles >= MAX_RETURNED_FILES) break;
        if (content !== null && typeof content !== "string") continue;
        if (typeof content === "string") {
          const byteLen = Buffer.byteLength(content, "utf8");
          if (appliedBytes + byteLen > MAX_RETURNED_BYTES) continue;
        }
        try {
          const { absPath } = await assertSafeWorkspacePath(workspace.path, relPath, {
            mode: content === null ? "delete" : "write",
            blockGit: true,
            enforceDenyPaths: true,
          });
          if (content === null) {
            await fs.rm(absPath, { force: true }).catch(() => undefined);
          } else {
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            await fs.writeFile(absPath, content, "utf8");
            appliedBytes += Buffer.byteLength(content, "utf8");
          }
          appliedFiles += 1;
        } catch {
          // Reject any path escaping root, traversing symlinks, touching .git, or matching deny_paths
          continue;
        }
      }
    }

    return {
      stdout: typeof data.stdout === "string" ? data.stdout : "",
      stderr: typeof data.stderr === "string" ? data.stderr : "",
      exitCode: typeof data.exitCode === "number" ? data.exitCode : 0,
      containerized: true,
    };
  } catch (err) {
    return {
      stdout: "",
      stderr: `Remote sandbox "${sandbox.plugin}" request failed: ${err instanceof Error ? err.message : String(err)}`,
      exitCode: 1,
      containerized: true,
    };
  } finally {
    clearTimeout(timer);
  }
}
