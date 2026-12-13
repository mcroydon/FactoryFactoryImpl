import { randomBytes } from "node:crypto";
import http from "node:http";
import { safeDecodeUriComponent, safeParseRequestUrl } from "./server-auth.js";
import {
  createFactoryUiApp,
  type FactoryUiServerHandle,
  type FactoryUiServerOptions,
} from "./ui-server.js";

export interface MountedFactorySpec {
  id: string;
  options: FactoryUiServerOptions;
}

export interface MultiFactoryServerOptions {
  host?: string;
  port?: number;
  factories: MountedFactorySpec[];
}

export function sanitizeFactoryRouteId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

/**
 * Mounts multiple independent `FactoryUiApp` instances behind one HTTP/SSE server
 * with a shared auth session and `/api/f/:factoryId/*` + `/api/factories` routing.
 */
export function createMultiFactoryUiApp(options: MultiFactoryServerOptions): {
  defaultId: string;
  factoryIds: string[];
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  dispose: () => Promise<void>;
} {
  if (options.factories.length === 0) {
    throw new Error("createMultiFactoryUiApp requires at least one factory.");
  }

  const host = options.host ?? "127.0.0.1";
  const sharedCsrf = randomBytes(16).toString("hex");
  const apps = new Map<
    string,
    {
      id: string;
      spec: MountedFactorySpec;
      app: ReturnType<typeof createFactoryUiApp>;
    }
  >();

  for (const spec of options.factories) {
    const id = sanitizeFactoryRouteId(spec.id);
    const app = createFactoryUiApp({
      ...spec.options,
      host,
      csrfToken: sharedCsrf,
    });
    apps.set(id, { id, spec, app });
  }

  const ordered = [...apps.values()];
  const defaultEntry = ordered[0];

  const json = (res: http.ServerResponse, status: number, payload: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(payload));
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const reqUrl = safeParseRequestUrl(req.url, host);
    if (!reqUrl) {
      json(res, 400, { error: "Malformed request URL." });
      return;
    }
    const pathname = reqUrl.pathname;

    // Aggregated /healthz & /readyz across all mounted factories
    if (method === "GET" && (pathname === "/healthz" || pathname === "/readyz")) {
      json(res, 200, {
        ok: true,
        multiFactory: true,
        factoryCount: ordered.length,
      });
      return;
    }

    // List all mounted factories for the UI switcher (requires read auth)
    if (method === "GET" && pathname === "/api/factories") {
      const session = await defaultEntry.app.authenticateRequest(req);
      if (!session.authenticated) {
        json(res, 401, { error: session.reason ?? "Authentication required", authRequired: true });
        return;
      }
      const summaries = await Promise.all(
        ordered.map(async (e) => {
          const snap = await e.app.buildSnapshot().catch((): Record<string, unknown> => ({}));
          return {
            id: e.id,
            name: e.spec.options.config.name,
            repo: e.spec.options.config.repo.repo ?? e.spec.options.config.repo.path ?? "",
            stateBackend: e.spec.options.stateBackend,
            spend24h: typeof snap.spend24h === "number" ? snap.spend24h : 0,
            activeOperation: (snap.scheduler as { activeOperation?: unknown } | undefined)?.activeOperation ?? null,
          };
        })
      );
      json(res, 200, { defaultId: defaultEntry.id, factories: summaries });
      return;
    }

    // Scoped factory API route: /api/f/:factoryId/<rest>
    const scopedMatch = /^\/api\/f\/([^/]+)(\/.*)$/.exec(pathname);
    if (scopedMatch) {
      const targetId = safeDecodeUriComponent(scopedMatch[1]);
      if (!targetId) {
        json(res, 400, { error: "Malformed factory ID." });
        return;
      }
      const restPath = scopedMatch[2];
      const entry = apps.get(targetId);
      if (!entry) {
        json(res, 404, { error: `Unknown factory "${targetId}"` });
        return;
      }
      const prevUrl = req.url;
      req.url = `/api${restPath}${reqUrl.search}`;
      try {
        await entry.app.handleRequest(req, res);
      } finally {
        req.url = prevUrl;
      }
      return;
    }

    // Webhook routing: /webhooks/github?factory=<id> or /webhooks/linear?factory=<id>
    if (method === "POST" && pathname.startsWith("/webhooks/")) {
      const requestedId = reqUrl.searchParams.get("factory");
      const target = requestedId ? apps.get(sanitizeFactoryRouteId(requestedId)) : defaultEntry;
      if (!target) {
        json(res, 404, { error: `Unknown factory "${requestedId}"` });
        return;
      }
      await target.app.handleRequest(req, res);
      return;
    }

    // Everything else (UI assets, /api/auth/*, default factory /api/*) delegates to default factory
    await defaultEntry.app.handleRequest(req, res);
  };

  return {
    defaultId: defaultEntry.id,
    factoryIds: ordered.map((e) => e.id),
    handleRequest,
    dispose: async () => {
      await Promise.all(ordered.map((e) => e.app.dispose()));
    },
  };
}

export async function startMultiFactoryUiServer(
  options: MultiFactoryServerOptions
): Promise<FactoryUiServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;
  const app = createMultiFactoryUiApp(options);
  const server = http.createServer((req, res) => {
    void app.handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Internal server error" }));
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    url,
    port: actualPort,
    close: async () => {
      await app.dispose();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
