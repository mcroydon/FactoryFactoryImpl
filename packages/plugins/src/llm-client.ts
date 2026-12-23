import { promises as fs } from "node:fs";
import path from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".factory",
  ".next",
  "coverage",
  "__pycache__",
  ".venv",
]);

const IGNORED_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
]);

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".wasm",
  ".exe",
  ".bin",
]);

export interface WorkspaceSnapshot {
  tree: string[];
  files: Array<{ path: string; content: string }>;
  truncated: boolean;
}

/**
 * Collects a bounded, repo-aware snapshot of files inside a workspace sandbox
 * so live LLM workers see real code, tests, and config instead of coding blind.
 */
export async function collectWorkspaceContext(
  workspaceDir: string,
  options: {
    maxFiles?: number;
    maxBytes?: number;
    hintText?: string;
    excludePrefixes?: string[];
  } = {}
): Promise<WorkspaceSnapshot> {
  const maxFiles = options.maxFiles ?? 20;
  const maxBytes = options.maxBytes ?? 48_000;
  const excludePrefixes = options.excludePrefixes ?? [];
  const hint = (options.hintText ?? "").toLowerCase();

  const allPaths: string[] = [];

const SENSITIVE_CONTEXT_FILE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|keystore))$/i;

  async function walk(dir: string, relBase: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (excludePrefixes.some((p) => rel === p || rel.startsWith(p + "/"))) continue;
      if (SENSITIVE_CONTEXT_FILE_RE.test(rel)) continue;

      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        if (IGNORED_FILES.has(entry.name)) continue;
        if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
        allPaths.push(rel);
      }
    }
  }

  await walk(workspaceDir, "");
  allPaths.sort();

  // Prioritize files mentioned in the issue description, then src/ and tests/
  const scored = [...allPaths].sort((a, b) => {
    const score = (p: string) => {
      let s = 0;
      if (hint && hint.includes(p.toLowerCase())) s += 100;
      if (hint && hint.includes(path.basename(p).toLowerCase())) s += 50;
      if (p.startsWith("src/")) s += 20;
      if (p.startsWith("test") || p.includes(".test.") || p.includes(".spec.")) s += 15;
      if (p === "package.json" || p === "tsconfig.json") s += 10;
      return s;
    };
    return score(b) - score(a) || a.localeCompare(b);
  });

  const files: Array<{ path: string; content: string }> = [];
  let bytes = 0;
  let truncated = false;

  for (const rel of scored) {
    if (files.length >= maxFiles || bytes >= maxBytes) {
      truncated = true;
      break;
    }
    const content = await fs.readFile(path.join(workspaceDir, rel), "utf8").catch(() => null);
    if (content === null) continue;
    if (bytes + content.length > maxBytes) {
      const remaining = maxBytes - bytes;
      if (remaining > 512) {
        files.push({ path: rel, content: content.slice(0, remaining) + "\n/* ...truncated... */" });
        bytes = maxBytes;
      }
      truncated = true;
      break;
    }
    files.push({ path: rel, content });
    bytes += content.length;
  }

  return { tree: allPaths, files, truncated };
}

export type ReasoningEffortLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export function resolveReasoningEffort(config: {
  thinking_level?: unknown;
  reasoning_effort?: unknown;
}): ReasoningEffortLevel | undefined {
  const raw = config.thinking_level ?? config.reasoning_effort;
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (
    norm === "none" ||
    norm === "low" ||
    norm === "medium" ||
    norm === "high" ||
    norm === "xhigh" ||
    norm === "max"
  ) {
    return norm;
  }
  return undefined;
}

export function buildProviderReasoningFields(
  provider: "anthropic" | "openai" | "gemini",
  effort?: ReasoningEffortLevel
): {
  anthropicBody?: Record<string, unknown>;
  geminiGenerationConfig?: Record<string, unknown>;
  openaiBody?: Record<string, unknown>;
} {
  if (!effort || effort === "none") return {};
  if (provider === "gemini") {
    const thinkingLevel = effort === "max" ? "xhigh" : effort;
    return {
      geminiGenerationConfig: {
        thinkingConfig: { thinkingLevel },
      },
    };
  }
  if (provider === "anthropic") {
    const mapped = effort === "xhigh" ? "max" : effort;
    return {
      anthropicBody: {
        output_config: { effort: mapped },
      },
    };
  }
  const openaiEffort = effort === "xhigh" || effort === "max" ? "high" : effort;
  return {
    openaiBody: {
      reasoning_effort: openaiEffort,
    },
  };
}

export interface LlmCallOptions {
  model: string;
  system: string;
  prompt: string;
  maxTokens?: number;
  baseUrl?: string;
  apiKey?: string;
  reasoningEffort?: ReasoningEffortLevel;
}

export interface LlmJsonResponse<T> {
  data: T;
  model: string;
  tokensUsed: { input: number; output: number };
}

export function isLiveModel(model: string | undefined, baseUrl?: string): boolean {
  if (!model) return false;
  if (model.startsWith("mock-")) return false;
  if (baseUrl) return true;
  if (model.startsWith("anthropic/")) return true;
  if (model.startsWith("openai/")) return true;
  if (model.startsWith("gemini/")) return true;
  if (model.startsWith("openai-compat/")) return true;
  return false;
}

const OFFICIAL_PROVIDER_HOSTS: Record<"anthropic" | "openai" | "gemini", Set<string>> = {
  anthropic: new Set(["api.anthropic.com"]),
  openai: new Set(["api.openai.com"]),
  gemini: new Set(["generativelanguage.googleapis.com"]),
};

function canForwardDefaultKeyToBaseUrl(
  provider: "anthropic" | "openai" | "gemini",
  baseUrl: string | undefined
): boolean {
  if (!baseUrl) return true;
  if (process.env.FFIMPL_ALLOW_CUSTOM_BASE_URL_KEYS === "true") return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "host.docker.internal"
    ) {
      return true;
    }
    return OFFICIAL_PROVIDER_HOSTS[provider].has(host);
  } catch {
    return false;
  }
}

export function resolveProviderCredentials(model: string, baseUrl?: string): {
  provider: "anthropic" | "openai" | "gemini";
  apiModel: string;
  endpoint: string;
  apiKey?: string;
  envVar: string;
} {
  if (model.startsWith("anthropic/")) {
    const base = (baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/$/, "");
    const allowKey = canForwardDefaultKeyToBaseUrl("anthropic", baseUrl);
    return {
      provider: "anthropic",
      apiModel: model.slice("anthropic/".length),
      endpoint: `${base}/v1/messages`,
      apiKey: allowKey ? process.env.ANTHROPIC_API_KEY : undefined,
      envVar: "ANTHROPIC_API_KEY",
    };
  }

  if (model.startsWith("gemini/")) {
    const apiModel = model.slice("gemini/".length);
    const base = (
      baseUrl ??
      process.env.GEMINI_BASE_URL ??
      "https://generativelanguage.googleapis.com"
    ).replace(/\/$/, "");
    const allowKey = canForwardDefaultKeyToBaseUrl("gemini", baseUrl);
    return {
      provider: "gemini",
      apiModel,
      endpoint: `${base}/v1beta/models/${encodeURIComponent(apiModel)}:generateContent`,
      apiKey: allowKey ? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY : undefined,
      envVar: "GEMINI_API_KEY",
    };
  }

  // `openai/<model>` or `openai-compat/<model>` (OpenRouter, Ollama, LiteLLM, vLLM)
  const apiModel = model.startsWith("openai/")
    ? model.slice("openai/".length)
    : model.startsWith("openai-compat/")
      ? model.slice("openai-compat/".length)
      : model;
  const base = (baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const allowKey = canForwardDefaultKeyToBaseUrl("openai", baseUrl);
  return {
    provider: "openai",
    apiModel,
    endpoint: base.endsWith("/chat/completions") ? base : `${base}/chat/completions`,
    apiKey: allowKey ? process.env.OPENAI_API_KEY : undefined,
    envVar: "OPENAI_API_KEY",
  };
}

/**
 * Extracts a JSON object even if an LLM wraps it in markdown code fences or prose.
 * Prefers the LAST valid fenced JSON block (preventing prompt-injected code quotes from hijacking verdicts).
 */
export function extractJsonObject<T>(rawText: string): T {
  const trimmed = rawText.trim();
  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const block = (fencedMatches[i]?.[1] ?? "").trim();
    if (!block) continue;
    try {
      return JSON.parse(block) as T;
    } catch {
      // try earlier fenced block
    }
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error(`Model did not return valid JSON. Raw output: ${trimmed.slice(0, 300)}`);
  }
}

/**
 * Unified multi-provider JSON completion client supporting Anthropic (Claude),
 * OpenAI (GPT / Codex), Google Gemini, and OpenAI-compatible endpoints (Ollama/OpenRouter/LiteLLM).
 */
export async function callLlmJson<T>(options: LlmCallOptions): Promise<LlmJsonResponse<T>> {
  const creds = resolveProviderCredentials(options.model, options.baseUrl);
  const apiKey = options.apiKey ?? creds.apiKey;

  if (!apiKey && !options.baseUrl && !process.env.OPENAI_BASE_URL) {
    throw new Error(
      `Live model "${options.model}" requires ${creds.envVar} in environment (or set a local base_url / use a mock-* model).`
    );
  }

  let rawText = "";
  let inputTokens = 0;
  let outputTokens = 0;

  if (creds.provider === "anthropic") {
    const reasoning = buildProviderReasoningFields("anthropic", options.reasoningEffort);
    const res = await fetch(creds.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: creds.apiModel,
        max_tokens: options.maxTokens ?? 4096,
        system: options.system,
        ...(reasoning.anthropicBody ?? {}),
        messages: [{ role: "user", content: options.prompt }],
      }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    rawText = json.content?.find((b) => b.type === "text")?.text ?? json.content?.[0]?.text ?? "{}";
    inputTokens = json.usage?.input_tokens ?? 0;
    outputTokens = json.usage?.output_tokens ?? 0;
  } else if (creds.provider === "gemini") {
    const reasoning = buildProviderReasoningFields("gemini", options.reasoningEffort);
    const geminiHeaders: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) geminiHeaders["x-goog-api-key"] = apiKey;
    const res = await fetch(creds.endpoint, {
      method: "POST",
      headers: geminiHeaders,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: options.system }] },
        contents: [{ role: "user", parts: [{ text: options.prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
          ...(reasoning.geminiGenerationConfig ?? {}),
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Gemini API error (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    rawText = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
    inputTokens = json.usageMetadata?.promptTokenCount ?? 0;
    outputTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
  } else {
    const reasoning = buildProviderReasoningFields("openai", options.reasoningEffort);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(creds.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: creds.apiModel,
        response_format: { type: "json_object" },
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
        ...(reasoning.openaiBody ?? {}),
        messages: [
          { role: "system", content: options.system },
          { role: "user", content: options.prompt },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    rawText = json.choices?.[0]?.message?.content ?? "{}";
    inputTokens = json.usage?.prompt_tokens ?? 0;
    outputTokens = json.usage?.completion_tokens ?? 0;
  }

  return {
    data: extractJsonObject<T>(rawText),
    model: options.model,
    tokensUsed: { input: inputTokens, output: outputTokens },
  };
}

/**
 * Ensures relative file paths returned by an LLM cannot escape the workspace sandbox.
 */
export function sanitizeRelativePath(workspaceDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(workspaceDir, normalized);
  const root = path.resolve(workspaceDir);
  if (!resolved.startsWith(root + path.sep) && resolved !== root) {
    throw new Error(`Refused unsafe file path outside workspace sandbox: "${relPath}"`);
  }
  return path.relative(root, resolved).replace(/\\/g, "/");
}
