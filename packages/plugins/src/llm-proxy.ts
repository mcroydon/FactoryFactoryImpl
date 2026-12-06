import crypto from "node:crypto";
import http from "node:http";
import { Readable } from "node:stream";

export type ProxyProvider = "anthropic" | "openai" | "gemini";

export interface LlmProxyOptions {
  /** Override real API keys (defaults to host process.env). */
  apiKeys?: Partial<Record<ProxyProvider, string | undefined>>;
  /** Override upstream base URLs (useful for testing or custom gateways). */
  upstreams?: Partial<Record<ProxyProvider, string>>;
  /** Bind address (defaults to 127.0.0.1 on macOS/Windows, 0.0.0.0 on Linux for docker0 bridge). */
  bindHost?: string;
  /** Hostname used by containers to reach the host (default: host.docker.internal). */
  containerHost?: string;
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

/**
 * Ephemeral Host-Side Narrow LLM Egress Proxy
 *
 * Allows a containerized coding agent (`claude`, `codex`, `gemini`) to call
 * Anthropic, OpenAI, or Gemini APIs WITHOUT ever receiving raw API keys inside
 * the container. Enforces:
 *   1. Single-run 256-bit ephemeral bearer token verified in constant time.
 *   2. Strict upstream allowlist (`/anthropic/*`, `/openai/*`, `/gemini/*` only).
 *   3. Streaming pass-through (SSE-compatible) with automatic teardown on exit.
 */
export async function startHostLlmProxy(options: LlmProxyOptions = {}): Promise<LlmProxyHandle> {
  const proxyToken = `ffimpl-proxy-${crypto.randomBytes(24).toString("hex")}`;
  const containerHost = options.containerHost ?? "host.docker.internal";
  const bindHost = options.bindHost ?? (process.platform === "linux" ? "0.0.0.0" : "127.0.0.1");

  const apiKeys: Record<ProxyProvider, string | undefined> = {
    anthropic: options.apiKeys?.anthropic ?? process.env.ANTHROPIC_API_KEY,
    openai: options.apiKeys?.openai ?? process.env.OPENAI_API_KEY,
    gemini: options.apiKeys?.gemini ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
  };

  const upstreams: Record<ProxyProvider, string> = {
    anthropic: (options.upstreams?.anthropic ?? DEFAULT_UPSTREAMS.anthropic).replace(/\/$/, ""),
    openai: (options.upstreams?.openai ?? DEFAULT_UPSTREAMS.openai).replace(/\/$/, ""),
    gemini: (options.upstreams?.gemini ?? DEFAULT_UPSTREAMS.gemini).replace(/\/$/, ""),
  };

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const callerToken = extractCallerToken(req, parsedUrl);
      if (!callerToken || !constantTimeEqual(callerToken, proxyToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized proxy token" }));
        return;
      }

      const route = resolveRoute(parsedUrl.pathname);
      if (!route) {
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
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const upstreamRes = await fetch(targetUrl, {
        method: req.method ?? "POST",
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuf,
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
        nodeStream.pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(
        JSON.stringify({
          error: `ffimpl LLM proxy error: ${err instanceof Error ? err.message : String(err)}`,
        })
      );
    }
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
      if (!provider || provider === "anthropic") {
        env.ANTHROPIC_BASE_URL = `${base}/anthropic`;
        env.ANTHROPIC_API_KEY = proxyToken;
      }
      if (!provider || provider === "openai") {
        env.OPENAI_BASE_URL = `${base}/openai/v1`;
        env.OPENAI_API_KEY = proxyToken;
      }
      if (!provider || provider === "gemini") {
        env.GOOGLE_GEMINI_BASE_URL = `${base}/gemini`;
        env.GEMINI_API_KEY = proxyToken;
        env.GOOGLE_API_KEY = proxyToken;
      }
      return env;
    },
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
