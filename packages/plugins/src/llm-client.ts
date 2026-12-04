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

  async function walk(dir: string, relBase: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (excludePrefixes.some((p) => rel === p || rel.startsWith(p + "/"))) continue;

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

export interface LlmCallOptions {
  model: string;
  system: string;
  prompt: string;
  maxTokens?: number;
  baseUrl?: string;
  apiKey?: string;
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

export function resolveProviderCredentials(model: string, baseUrl?: string): {
  provider: "anthropic" | "openai" | "gemini";
  apiModel: string;
  endpoint: string;
  apiKey?: string;
  envVar: string;
} {
  if (model.startsWith("anthropic/")) {
    const base = (baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/$/, "");
    return {
      provider: "anthropic",
      apiModel: model.slice("anthropic/".length),
      endpoint: `${base}/v1/messages`,
      apiKey: process.env.ANTHROPIC_API_KEY,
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
    return {
      provider: "gemini",
      apiModel,
      endpoint: `${base}/v1beta/models/${apiModel}:generateContent`,
      apiKey: process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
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
  return {
    provider: "openai",
    apiModel,
    endpoint: base.endsWith("/chat/completions") ? base : `${base}/chat/completions`,
    apiKey: process.env.OPENAI_API_KEY,
    envVar: "OPENAI_API_KEY",
  };
}

/**
 * Extracts a JSON object even if an LLM wraps it in markdown code fences or prose.
 */
export function extractJsonObject<T>(rawText: string): T {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed).trim();

  try {
    return JSON.parse(candidate) as T;
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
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
    const url = apiKey ? `${creds.endpoint}?key=${encodeURIComponent(apiKey)}` : creds.endpoint;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: options.system }] },
        contents: [{ role: "user", parts: [{ text: options.prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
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
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(creds.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: creds.apiModel,
        response_format: { type: "json_object" },
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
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
