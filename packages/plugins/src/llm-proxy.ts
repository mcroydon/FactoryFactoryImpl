import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import { Readable } from "node:stream";

export type ProxyProvider = "anthropic" | "openai" | "gemini";

export interface LlmProxyOptions {
  /** Override real API keys (defaults to host process.env). */
  apiKeys?: Partial<Record<ProxyProvider, string | undefined>>;
  /** Restrict proxy routes & loaded keys to a single/subset of providers. */
  allowedProviders?: ProxyProvider[];
  /** Override upstream base URLs (useful for testing or custom gateways). */
  upstreams?: Partial<Record<ProxyProvider, string>>;
  /** Bind address (defaults to 127.0.0.1 on macOS/Windows, or Docker/Podman bridge IP on Linux). */
  bindHost?: string;
  /** Hostname used by containers to reach the host (default: host.docker.internal). */
  containerHost?: string;
  /** Maximum request body size in bytes (default: 16 MB). */
  maxBodyBytes?: number;
}

export interface LlmProxyHandle {
  port: number;
  proxyToken: string;
  containerHost: string;
  /** Returns safe env vars to inject into a containerized CLI agent (never contains real API keys). */
  getContainerEnv: (provider?: ProxyProvider) => Record<string, string>;
  stop: () => Promise<void>;
}

const DEFAULT_UPSTREAMS: Record<ProxyProvider, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
};

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

function resolveDefaultBindHost(): string {
  if (process.platform !== "linux") return "127.0.0.1";
  const ifaces = os.networkInterfaces();
  for (const name of ["docker0", "podman0", "cni-podman0"]) {
    const entries = ifaces[name];
    const ipv4 = entries?.find((e) => e.family === "IPv4" && !e.internal);
    if (ipv4?.address) return ipv4.address;
  }
  return "127.0.0.1";
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractCallerToken(req: http.IncomingMessage, url: URL): string | undefined {
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey) return xApiKey.trim();

  const xGoogKey = req.headers["x-goog-api-key"];
  if (typeof xGoogKey === "string" && xGoogKey) return xGoogKey.trim();

  const auth = req.headers["authorization"];
  if (typeof auth === "string") {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }

  const queryKey = url.searchParams.get("key");
  if (queryKey) return queryKey.trim();

  return undefined;
}

function isAllowedInferenceRoute(
  provider: ProxyProvider,
  method: string,
  upstreamPath: string
): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod !== "POST") return false;
  // Reject path traversal segments
  if (upstreamPath.includes("..") || upstreamPath.includes("//")) return false;

  if (provider === "anthropic") {
    return upstreamPath === "/v1/messages" || upstreamPath === "/v1/messages/count_tokens";
  }
  if (provider === "openai") {
    return (
      upstreamPath === "/v1/chat/completions" ||
      upstreamPath === "/v1/responses" ||
      upstreamPath === "/v1/completions"
    );
  }
  if (provider === "gemini") {
    return /^\/v1(?:beta)?\/models\/[A-Za-z0-9._-]+:(?:generateContent|streamGenerateContent|countTokens)$/.test(
      upstreamPath
    );
  }
  return false;
}

function resolveRoute(
  pathname: string
): { provider: ProxyProvider; upstreamPath: string } | null {
  if (pathname.startsWith("/anthropic/")) {
    return { provider: "anthropic", upstreamPath: pathname.slice("/anthropic".length) };
  }
  if (pathname.startsWith("/openai/")) {
    return { provider: "openai", upstreamPath: pathname.slice("/openai".length) };
  }
  if (pathname.startsWith("/gemini/")) {
    return { provider: "gemini", upstreamPath: pathname.slice("/gemini".length) };
  }
  return null;
}

export function createHostLlmProxyHandler(options: LlmProxyOptions = {}): {
  proxyToken: string;
  allowedSet: Set<ProxyProvider>;
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
} {
  const proxyToken = `ffimpl-proxy-${crypto.randomBytes(24).toString("hex")}`;
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024 * 1024;
  const allowedSet = new Set<ProxyProvider>(
    options.allowedProviders && options.allowedProviders.length > 0
      ? options.allowedProviders
      : ["anthropic", "openai", "gemini"]
  );

  const apiKeys: Partial<Record<ProxyProvider, string | undefined>> = {};
  if (allowedSet.has("anthropic")) {
    apiKeys.anthropic = options.apiKeys?.anthropic ?? process.env.ANTHROPIC_API_KEY;
  }
  if (allowedSet.has("openai")) {
    apiKeys.openai = options.apiKeys?.openai ?? process.env.OPENAI_API_KEY;
  }
  if (allowedSet.has("gemini")) {
    apiKeys.gemini = options.apiKeys?.gemini ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  }

  const upstreams: Record<ProxyProvider, string> = {
    anthropic: (options.upstreams?.anthropic ?? DEFAULT_UPSTREAMS.anthropic).replace(/\/$/, ""),
    openai: (options.upstreams?.openai ?? DEFAULT_UPSTREAMS.openai).replace(/\/$/, ""),
    gemini: (options.upstreams?.gemini ?? DEFAULT_UPSTREAMS.gemini).replace(/\/$/, ""),
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const callerToken = extractCallerToken(req, parsedUrl);
      if (!callerToken || !constantTimeEqual(callerToken, proxyToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized proxy token" }));
        return;
      }

      const route = resolveRoute(parsedUrl.pathname);
      const method = (req.method ?? "POST").toUpperCase();
      if (
        !route ||
        !allowedSet.has(route.provider) ||
        !isAllowedInferenceRoute(route.provider, method, route.upstreamPath)
      ) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Blocked by ffimpl LLM egress allowlist" }));
        return;
      }

      const realKey = apiKeys[route.provider];
      if (!realKey) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: `Host proxy is missing API key for provider "${route.provider}"`,
          })
        );
        return;
      }

      // Forward query params except dummy `key` param (which we replace via header)
      const forwardParams = new URLSearchParams(parsedUrl.searchParams);
      forwardParams.delete("key");
      const qs = forwardParams.toString();
      const targetUrl = `${upstreams[route.provider]}${route.upstreamPath}${qs ? `?${qs}` : ""}`;

      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") {
          continue;
        }
        if (typeof v === "string") headers[k] = v;
        else if (Array.isArray(v)) headers[k] = v.join(", ");
      }

      if (route.provider === "anthropic") {
        headers["x-api-key"] = realKey;
      } else if (route.provider === "openai") {
        headers["authorization"] = `Bearer ${realKey}`;
      } else if (route.provider === "gemini") {
        headers["x-goog-api-key"] = realKey;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBodyBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Request body exceeds LLM proxy limit" }));
          req.destroy?.();
          return;
        }
        chunks.push(buf);
      }
      const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const upstreamRes = await fetch(targetUrl, {
        method,
        headers,
        body: bodyBuf,
        redirect: "error",
      });

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((v, k) => {
        if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
          outHeaders[k] = v;
        }
      });

      res.writeHead(upstreamRes.status, outHeaders);
      if (upstreamRes.body) {
        const nodeStream = Readable.fromWeb(
          upstreamRes.body as unknown as import("node:stream/web").ReadableStream
        );
        nodeStream.on("error", () => {
          try {
            res.destroy?.();
          } catch {
            // ignore
          }
        });
        res.on?.("close", () => {
          if (!nodeStream.destroyed) nodeStream.destroy();
        });
        nodeStream.pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            error: `ffimpl LLM proxy error: ${err instanceof Error ? err.message : String(err)}`,
          })
        );
      }
    }
  };

  return { proxyToken, allowedSet, handleRequest };
}

/**
 * Ephemeral Host-Side Narrow LLM Egress Proxy
 *
 * Allows a containerized coding agent (`claude`, `codex`, `gemini`) to call
 * Anthropic, OpenAI, or Gemini inference endpoints WITHOUT ever receiving raw
 * API keys inside the container. Enforces:
 *   1. Single-run 192-bit ephemeral bearer token verified in constant time.
 *   2. Per-provider key & route scoping (`allowedProviders`).
 *   3. Strict inference-only POST route allowlist (no `/v1/files`, `DELETE`, etc.).
 *   4. `redirect: "error"`, bounded request body cap, and clean stream/socket teardown.
 */
export async function startHostLlmProxy(options: LlmProxyOptions = {}): Promise<LlmProxyHandle> {
  const containerHost = options.containerHost ?? "host.docker.internal";
  const bindHost = options.bindHost ?? resolveDefaultBindHost();
  const { proxyToken, allowedSet, handleRequest } = createHostLlmProxyHandler(options);

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to resolve listening port for host LLM egress proxy");
  }

  const port = addr.port;

  return {
    port,
    proxyToken,
    containerHost,
    getContainerEnv(provider?: ProxyProvider): Record<string, string> {
      const base = `http://${containerHost}:${port}`;
      const env: Record<string, string> = {};
      if ((!provider && allowedSet.has("anthropic")) || provider === "anthropic") {
        env.ANTHROPIC_BASE_URL = `${base}/anthropic`;
        env.ANTHROPIC_API_KEY = proxyToken;
      }
      if ((!provider && allowedSet.has("openai")) || provider === "openai") {
        env.OPENAI_BASE_URL = `${base}/openai/v1`;
        env.OPENAI_API_KEY = proxyToken;
      }
      if ((!provider && allowedSet.has("gemini")) || provider === "gemini") {
        env.GOOGLE_GEMINI_BASE_URL = `${base}/gemini`;
        env.GEMINI_API_KEY = proxyToken;
        env.GOOGLE_API_KEY = proxyToken;
      }
      return env;
    },
    stop: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
