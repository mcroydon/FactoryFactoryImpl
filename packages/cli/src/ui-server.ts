import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildDeterministicSpecPlan,
  buildFactoryGraph,
  buildSpecPlannerPrompt,
  CassettePlayer,
  compareCassetteReplayGates,
  computeRollingSpendUsd,
  countRecentConsecutiveFailures,
  createCassettePluginRegistry,
  FactoryCloudEvent,
  FactoryConfig,
  FactoryEngine,
  finalizeSpecPlan,
  MemoryStateStore,
  parseBenchmarkVariants,
  parseCassetteJson,
  parseSpecPlanJson,
  PluginRegistry,
  redactFactoryConfigYaml,
  resolveUnmetDependencies,
  SpecTaskNode,
  StateStore,
} from "@ffimpl/core";
import {
  createLinearAgentEventBridge,
  isContainerSandbox,
  LinearAgentSessionClient,
  resolveContainerBin,
} from "@ffimpl/plugins";
import { runBenchmarkSuite } from "./bench-runner.js";
import { resolveIssueDiff } from "./git-diff.js";
import { createLiveRunRecorder, sanitizeArtifactId, SavedIssueArtifact } from "./observability.js";
import { inspectRepoReadiness } from "./readiness.js";
import {
  CloudflareAccessConfig,
  createServerAuthenticator,
  createSlidingWindowRateLimiter,
  GitHubOAuthConfig,
  isActorAuthorized,
  parseGitHubWebhookEvent,
  parseLinearWebhookEvent,
  RateLimitConfig,
  safeDecodeUriComponent,
  safeEqualString,
  safeParseRequestUrl,
  verifyGitHubWebhookSignature,
  verifyLinearWebhookSignature,
} from "./server-auth.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface SchedulerOptions {
  enabled?: boolean;
  intervalSec?: number;
  probeIntervalSec?: number;
  scoutOnIdle?: boolean;
  paused?: boolean;
}

export interface FactoryUiServerOptions {
  config: FactoryConfig;
  baseDir: string;
  registry: PluginRegistry;
  stateStore: StateStore;
  stateBackend: "file" | "sqlite" | "postgres" | "http";
  stateLocation: string;
  host?: string;
  port?: number;
  /** Persistent data directory for events, runs, artifacts, and benchmarks (defaults to `<baseDir>/.factory`) */
  dataDir?: string;
  /** Path to factory.yml / factory.yaml for redacted Config & Doctor display */
  configPath?: string;
  /** Optional bearer/login token (`--auth-token` or `FFIMPL_UI_TOKEN`) */
  authToken?: string;
  /** Pinned reverse-proxy identity provider/header (`cloudflare` | `tailscale` | `oauth2-proxy` | `header:<name>`) */
  trustProxy?: boolean | string;
  /** Explicit header name when pinning a custom reverse proxy header */
  trustProxyHeader?: string;
  /** Allowed reverse-proxy peer IPs or IPv4 CIDRs (defaults to loopback `["127.0.0.1", "::1"]`) */
  trustedProxies?: string[];
  /** Optional Cloudflare Access JWT verification (`Cf-Access-Jwt-Assertion`) */
  cloudflareAccess?: CloudflareAccessConfig;
  /** Optional GitHub OAuth credentials (mapped onto `trust.authorized_actors`) */
  githubOAuth?: GitHubOAuthConfig;
  /** Explicitly allow unauthenticated read-only access on non-loopback hosts (default: false) */
  allowAnonymousRead?: boolean;
  /** Explicitly allow running benchmark `verifyCommand` on the host over HTTP without a container/remote sandbox */
  allowHostBench?: boolean;
  /** Explicitly allow HTTP `/api/tick` requests to weaken autonomy settings (`draft: false`, `autoMerge: true`) */
  allowAutonomyOverride?: boolean;
  /** Optional HMAC-SHA256 secret for `/webhooks/github` and `/webhooks/linear` */
  webhookSecret?: string;
  /** Optional embedded background scheduler (`ffimpl serve` / `ffimpl ui --watch`) */
  scheduler?: SchedulerOptions;
  /** Optional custom directory for compiled React/Vite UI assets */
  uiAssetsDir?: string;
  /** Optional shared CSRF token (used by multi-factory server so one session spans all factories) */
  csrfToken?: string;
  /** Optional shared session secret (used by multi-factory server for cross-factory cookies & CSRF) */
  sessionSecret?: string;
  /** Optional union of OAuth-eligible actors across mounted factories (used by multi-factory callback) */
  oauthAllowedActors?: string[];
  /** Optional per-IP sliding-window rate limit for `POST /api/auth/login` (default: 15 req / 60s) */
  loginRateLimit?: RateLimitConfig;
  /** Optional per-IP sliding-window rate limit for `POST /webhooks/*` (default: 60 req / 60s) */
  webhookRateLimit?: RateLimitConfig;
  /** Optional custom Linear AgentSession client (defaults to LINEAR_APP_TOKEN / LINEAR_API_KEY) */
  linearAgentClient?: Pick<LinearAgentSessionClient, "createActivity" | "updateSession">;
}

export interface FactoryUiServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

async function readEventsJsonl(eventsPath: string, limit = 400): Promise<FactoryCloudEvent[]> {
  try {
    const raw = await fs.readFile(eventsPath, "utf8");
    const lines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const tail = lines.slice(-limit);
    const events: FactoryCloudEvent[] = [];
    for (const line of tail) {
      try {
        events.push(JSON.parse(line) as FactoryCloudEvent);
      } catch {
        // skip incomplete trailing line during concurrent write
      }
    }
    return events;
  } catch {
    return [];
  }
}

async function listSavedRuns(runsDir: string): Promise<Array<{ id: string; size: number; updatedAt: string }>> {
  try {
    const entries = await fs.readdir(runsDir, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e) => e.name)
      .sort()
      .reverse()
      .slice(0, 30);
    const out: Array<{ id: string; size: number; updatedAt: string }> = [];
    for (const f of files) {
      const st = await fs.stat(path.join(runsDir, f)).catch(() => null);
      if (st) {
        out.push({
          id: f.replace(/\.jsonl$/, ""),
          size: st.size,
          updatedAt: st.mtime.toISOString(),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
};

async function readRawBody(req: http.IncomingMessage, maxBytes = 256_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        try {
          req.destroy?.();
        } catch {
          // ignore
        }
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readRawBody(req);
  const raw = buf.toString("utf8");
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new Error("Invalid JSON request body");
  }
}

async function readScoutSourcesForUi(baseDir: string, sources: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const realBase = await fs.realpath(baseDir).catch(() => path.resolve(baseDir));
  for (const rel of sources) {
    try {
      const full = path.resolve(realBase, rel);
      const r = path.relative(realBase, full);
      if (r.startsWith("..") || path.isAbsolute(r)) continue;
      const lst = await fs.lstat(full);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const realFull = await fs.realpath(full);
      const realRel = path.relative(realBase, realFull);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) continue;
      out[rel] = (await fs.readFile(realFull, "utf8")).slice(0, 6000);
    } catch {
      // optional source file may not exist yet
    }
  }
  return out;
}

async function fileFingerprint(filePath: string): Promise<string> {
  try {
    const st = await fs.stat(filePath);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

async function checkBinary(bin: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 4000 });
    return (stdout || stderr || "installed").trim().split("\n")[0] ?? "installed";
  } catch {
    return null;
  }
}

function redactConfigYaml(raw: string): string {
  return redactFactoryConfigYaml(raw);
}

function buildFallbackHtml(factoryName: string): string {
  const safeName = factoryName.replace(/[<>&"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c] ?? c
  );
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${safeName} — ffimpl Live Inspector</title></head>
<body style="margin:0;padding:32px;background:#0b1120;color:#e2e8f0;font-family:system-ui,sans-serif">
  <h1 style="margin-top:0">${safeName} — ffimpl Live Inspector</h1>
  <p>UI assets were not found in <code>dist/ui-assets</code>. Run <code>npm run build</code> to compile the React UI bundle.</p>
  <p>REST API is live at <a style="color:#38bdf8" href="/api/snapshot">/api/snapshot</a> and <a style="color:#38bdf8" href="/healthz">/healthz</a>.</p>
</body>
</html>`;
}

export function createFactoryUiApp(options: FactoryUiServerOptions): {
  csrfToken: string;
  authenticateRequest: (req: http.IncomingMessage) => Promise<import("./server-auth.js").AuthSession>;
  buildSnapshot: () => Promise<Record<string, unknown>>;
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  dispose: () => Promise<void>;
} {
  const host = options.host ?? "127.0.0.1";
  const csrfToken = options.csrfToken ?? randomBytes(16).toString("hex");
  const startedAtMs = Date.now();
  const factoryDir = options.dataDir ? path.resolve(options.dataDir) : path.join(options.baseDir, ".factory");
  const eventsPath = path.join(factoryDir, "events.jsonl");
  const runsDir = path.join(factoryDir, "runs");
  const artifactsDir = path.join(factoryDir, "artifacts");
  const benchDir = path.join(factoryDir, "bench");
  const cassettesDir = path.join(factoryDir, "cassettes");
  const uiAssetsDir = options.uiAssetsDir ?? path.resolve(__dirname, "ui-assets");
  const graph = buildFactoryGraph(options.config);

  const auth = createServerAuthenticator({
    host,
    authToken: options.authToken,
    trustProxy: options.trustProxy,
    trustProxyHeader: options.trustProxyHeader,
    trustedProxies: options.trustedProxies,
    cloudflareAccess: options.cloudflareAccess,
    githubOAuth: options.githubOAuth,
    authorizedActors: options.config.trust?.authorized_actors,
    readonlyActors: options.config.trust?.readonly_actors,
    allowAnonymousRead: options.allowAnonymousRead,
    webhookSecret: options.webhookSecret,
    sessionSecret: options.sessionSecret,
    revocationStore:
      options.stateStore.revokeSession && options.stateStore.isSessionRevoked
        ? {
            revoke: (jti, expSec) => options.stateStore.revokeSession!(options.config.name, jti, expSec),
            isRevoked: (jti) => options.stateStore.isSessionRevoked!(options.config.name, jti),
          }
        : undefined,
  });

  const loginLimiter = createSlidingWindowRateLimiter(
    options.loginRateLimit ?? { maxRequests: 15, windowMs: 60_000 }
  );
  const webhookLimiter = createSlidingWindowRateLimiter(
    options.webhookRateLimit ?? { maxRequests: 60, windowMs: 60_000 }
  );

  const getCsrfTokenForSession = (session: import("./server-auth.js").AuthSession): string => {
    if (session.method === "cookie" && session.jti) {
      return auth.deriveCsrfToken(session.jti);
    }
    if (session.method === "proxy") {
      return auth.deriveCsrfToken(`proxy:${session.actor}`);
    }
    return csrfToken;
  };

  // In-process run serialization, webhook deduplication & scheduler state
  let activeOperation: { kind: string; issueId?: string; startedAt: string } | null = null;
  let activePromise: Promise<void> | null = null;
  let probeInFlight = false;
  const seenWebhookDeliveries = new Map<string, number>();
  const WEBHOOK_DELIVERY_TTL_MS = 15 * 60 * 1000;
  const WEBHOOK_DELIVERY_MAX = 1000;
  let schedulerEnabled = Boolean(options.scheduler?.enabled);
  let schedulerPaused = Boolean(options.scheduler?.paused);
  const schedulerIntervalSec = Math.max(5, options.scheduler?.intervalSec ?? 60);
  const probeIntervalSec = options.scheduler?.probeIntervalSec ?? 0;
  const scoutOnIdle = Boolean(options.scheduler?.scoutOnIdle);
  let lastSchedulerRunAt: string | null = null;
  let lastSchedulerNote: string | null = null;
  let lastProbeMs = 0;
  let webhookHits = 0;
  let lastWebhookSummary: string | null = null;

  const listBenchmarks = async (): Promise<Array<Record<string, unknown>>> => {
    try {
      const files = (await fs.readdir(benchDir))
        .filter((f) => f.endsWith(".json"))
        .sort()
        .reverse()
        .slice(0, 10);
      const reports: Array<Record<string, unknown>> = [];
      for (const f of files) {
        try {
          const raw = await fs.readFile(path.join(benchDir, f), "utf8");
          reports.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          // skip unreadable report
        }
      }
      return reports;
    } catch {
      return [];
    }
  };

  const getSchedulerStatus = () => ({
    enabled: schedulerEnabled,
    paused: schedulerPaused,
    intervalSec: schedulerIntervalSec,
    probeIntervalSec,
    scoutOnIdle,
    activeOperation,
    lastRunAt: lastSchedulerRunAt,
    lastNote: lastSchedulerNote,
    webhookHits,
    lastWebhookSummary,
  });

  const buildSnapshot = async () => {
    const state = await options.stateStore.load(options.config.name);
    const events = await readEventsJsonl(eventsPath);
    const savedRuns = await listSavedRuns(runsDir);
    const benchmarks = await listBenchmarks();
    const workersSummary = Object.entries(options.config.workers).map(([id, w]) => ({
      id,
      plugin: w.plugin,
      model: w.model,
      transport: w.transport,
    }));
    const gatesSummary = Object.entries(options.config.gates).map(([id, g]) => ({
      id,
      plugin: g.plugin,
      command: g.command,
      hiddenFromWorkers: Boolean(g.hidden_from_workers),
      mode: g.mode,
    }));
    return {
      factoryName: options.config.name,
      stateBackend: options.stateBackend,
      stateLocation: options.stateLocation,
      dataDir: factoryDir,
      actionsEnabled: auth.loopback || auth.hasExplicitAuth,
      authMode: auth.hasExplicitAuth
        ? [
            ...(auth.hasTokenAuth ? ["token"] : []),
            ...(auth.hasTrustProxy ? ["proxy"] : []),
            ...(auth.hasGitHubOAuth ? ["github-oauth"] : []),
          ].join("+")
        : auth.loopback
          ? "loopback"
          : "readonly",
      graph,
      pipeline: options.config.pipeline,
      workers: workersSummary,
      gates: gatesSummary,
      target: options.config.target
        ? {
            plugin: options.config.target.plugin,
            draft: options.config.target.draft,
            autoMerge: options.config.target.auto_merge,
            repo: options.config.target.repo,
          }
        : null,
      sandbox: options.config.sandbox ?? null,
      trust: options.config.trust ?? null,
      postMergeStages: (options.config.post_merge ?? []).map((s) => s.stage),
      scoutEnabled: Boolean(options.config.scout),
      scoutConfig: options.config.scout ?? null,
      budgets: options.config.budgets ?? null,
      state,
      spend24h: computeRollingSpendUsd(state),
      failStreak: countRecentConsecutiveFailures(state),
      events,
      savedRuns,
      benchmarks,
      scheduler: getSchedulerStatus(),
    };
  };

  const MAX_SSE_CLIENTS = 64;
  const sseClients = new Map<http.ServerResponse, { exp?: number }>();
  let lastFingerprint = "";

  const evictExpiredSseClients = () => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [client, meta] of sseClients.entries()) {
      if (meta.exp && meta.exp <= nowSec) {
        sseClients.delete(client);
        try {
          client.end();
        } catch {
          // ignore
        }
      }
    }
  };

  const pushSseSnapshot = async () => {
    evictExpiredSseClients();
    if (sseClients.size === 0) return;
    try {
      const snap = await buildSnapshot();
      const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
      for (const client of sseClients.keys()) {
        client.write(payload);
      }
    } catch {
      // ignore transient read errors while state/events are being written
    }
  };

  const pollTimer = setInterval(async () => {
    evictExpiredSseClients();
    if (sseClients.size === 0) return;
    const fp = `${await fileFingerprint(eventsPath)}|${await fileFingerprint(options.stateLocation)}|${await fileFingerprint(runsDir)}|${await fileFingerprint(benchDir)}|${activeOperation?.startedAt ?? "idle"}`;
    if (fp === lastFingerprint) return;
    lastFingerprint = fp;
    await pushSseSnapshot();
  }, 750);
  pollTimer.unref?.();

  const buildOverriddenConfig = (overrides: {
    model?: string;
    draft?: boolean;
    autoMerge?: boolean;
    keepSandbox?: boolean;
  }): FactoryConfig => {
    const next: FactoryConfig = structuredClone(options.config);
    if (typeof overrides.model === "string" && overrides.model.trim()) {
      for (const w of Object.values(next.workers)) {
        if (w.plugin === "shell") continue;
        w.model = overrides.model.trim();
      }
    }
    if (typeof overrides.draft === "boolean" && next.target) {
      next.target.draft = overrides.draft;
    }
    if (typeof overrides.autoMerge === "boolean" && next.target) {
      next.target.auto_merge = overrides.autoMerge;
    }
    if (overrides.keepSandbox === true && next.sandbox) {
      next.sandbox.cleanup = false;
    }
    return next;
  };

  const runTickOperation = async (opts: {
    issueId?: string;
    maxIssues?: number;
    model?: string;
    draft?: boolean;
    autoMerge?: boolean;
    keepSandbox?: boolean;
    feedback?: string;
    reopen?: boolean;
    sourceLabel?: string;
    traceparent?: string;
    tracestate?: string;
    onExtraEvent?: (ev: FactoryCloudEvent) => void;
  }) => {
    if (activeOperation) {
      throw new Error(`Another operation is already running (${activeOperation.kind}).`);
    }
    const op = {
      kind: opts.sourceLabel ?? "tick",
      issueId: opts.issueId,
      startedAt: new Date().toISOString(),
    };
    activeOperation = op;
    void pushSseSnapshot();

    const run = (async () => {
      try {
        const effectiveConfig = buildOverriddenConfig(opts);
        if (opts.reopen && opts.issueId) {
          const backlogPlugin = options.registry.getBacklog(effectiveConfig.backlog.plugin);
          await backlogPlugin.updateStatus(
            effectiveConfig.backlog,
            {
              baseDir: options.baseDir,
              factoryName: effectiveConfig.name,
              trust: effectiveConfig.trust,
            },
            opts.issueId,
            "todo",
            opts.feedback ? `Operator requested changes: ${opts.feedback}` : "Reopened via ffimpl Control Plane"
          );
        }
        const engine = new FactoryEngine(effectiveConfig, options.registry);
        const recorder = createLiveRunRecorder(options.baseDir, effectiveConfig.name, opts.sourceLabel ?? "ui-tick", {
          dataDir: factoryDir,
        });
        const initialFeedback =
          typeof opts.feedback === "string" && opts.feedback.trim()
            ? [
                {
                  gateId: "human-review",
                  reason: "Operator requested changes",
                  details: opts.feedback.trim(),
                },
              ]
            : undefined;
        const report = await engine.run({
          baseDir: options.baseDir,
          maxIssues: opts.maxIssues ?? 1,
          issueIds: opts.issueId ? [opts.issueId] : undefined,
          stateStore: options.stateStore,
          initialFeedback,
          traceparent: opts.traceparent,
          tracestate: opts.tracestate,
          onEvent: (ev) => {
            recorder.onEvent(ev);
            opts.onExtraEvent?.(ev);
            void pushSseSnapshot();
          },
        });
        await recorder.finalize(report.events, report.outcomes);
        lastSchedulerRunAt = new Date().toISOString();
        lastSchedulerNote =
          report.outcomes.length > 0
            ? report.outcomes.map((o) => `${o.issueId}: ${o.finalStatus}`).join(", ")
            : report.haltedReason ?? "Idle (no claimable issues)";
        return report;
      } finally {
        activeOperation = null;
        activePromise = null;
        await pushSseSnapshot();
      }
    })();

    activePromise = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const runSchedulerCycle = async (trigger: "interval" | "webhook" | "manual", issueId?: string) => {
    if (activeOperation) return;
    if (trigger === "interval" && (!schedulerEnabled || schedulerPaused)) return;
    try {
      const report = await runTickOperation({
        issueId,
        maxIssues: 1,
        sourceLabel: trigger === "webhook" ? "webhook-tick" : "serve-tick",
      });

      const now = Date.now();
      if (probeIntervalSec > 0 && now - lastProbeMs >= probeIntervalSec * 1000 && Object.keys(options.config.probes ?? {}).length > 0) {
        lastProbeMs = now;
        const engine = new FactoryEngine(options.config, options.registry);
        const rec = createLiveRunRecorder(options.baseDir, options.config.name, "serve-probe", {
          dataDir: factoryDir,
        });
        const probeReport = await engine.runProbes({
          baseDir: options.baseDir,
          openIssueOnFailure: true,
          onEvent: rec.onEvent,
        });
        await rec.finalize(probeReport.events);
      }

      if (scoutOnIdle && report.outcomes.length === 0 && options.config.scout) {
        const engine = new FactoryEngine(options.config, options.registry);
        const sourceContents = await readScoutSourcesForUi(options.baseDir, options.config.scout.sources ?? []);
        const rec = createLiveRunRecorder(options.baseDir, options.config.name, "serve-scout", {
          dataDir: factoryDir,
          persistLive: false,
        });
        const scoutReport = await engine.runScout({
          baseDir: options.baseDir,
          dryRun: false,
          sourceContents,
          stateStore: options.stateStore,
        });
        if (!scoutReport.skipped) {
          await rec.finalize(scoutReport.events);
        }
      }
    } catch (err) {
      lastSchedulerRunAt = new Date().toISOString();
      lastSchedulerNote = `Error: ${err instanceof Error ? err.message : String(err)}`;
      await pushSseSnapshot();
    }
  };

  const schedulerTimer = schedulerEnabled
    ? setInterval(() => {
        void runSchedulerCycle("interval");
      }, schedulerIntervalSec * 1000)
    : null;
  schedulerTimer?.unref?.();

  const json = (
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string | string[]> = {}
  ) => {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  };

  const requireReadAuth = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const session = await auth.authenticateRequest(req);
    if (!session.authenticated) {
      json(res, 401, {
        error: session.reason ?? "Authentication required",
        authRequired: true,
        hasTokenAuth: auth.hasTokenAuth,
        hasGitHubOAuth: auth.hasGitHubOAuth,
        hasTrustProxy: auth.hasTrustProxy,
      });
      return null;
    }
    return session;
  };

  const requireMutateAuth = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const session = await requireReadAuth(req, res);
    if (!session) return null;
    if (!session.canMutate) {
      json(res, 403, {
        error:
          session.reason ??
          "Interactive UI actions are disabled when bound to a non-loopback host without authentication.",
      });
      return null;
    }
    if (session.method === "loopback" && !auth.isLoopbackOriginAllowed(req)) {
      json(res, 403, { error: "Rejected cross-origin request in loopback mode." });
      return null;
    }
    // Bearer token requests are inherently CSRF-immune; cookie/loopback/proxy browser POSTs require x-ffimpl-csrf
    if (session.method !== "token") {
      const header = req.headers?.["x-ffimpl-csrf"];
      const provided = Array.isArray(header) ? header[0] : header;
      const expectedCsrf = getCsrfTokenForSession(session);
      if (!provided || !safeEqualString(provided, expectedCsrf)) {
        json(res, 403, { error: "Missing or invalid x-ffimpl-csrf token." });
        return null;
      }
    }
    return session;
  };

  const serveStaticFile = async (pathname: string, res: http.ServerResponse): Promise<boolean> => {
    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const realAssets = await fs.realpath(uiAssetsDir).catch(() => path.resolve(uiAssetsDir));
    const candidate = path.resolve(realAssets, `.${cleanPath}`);
    const rel = path.relative(realAssets, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return false;
    }
    try {
      const lst = await fs.lstat(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) return false;
      const realCandidate = await fs.realpath(candidate);
      const realRel = path.relative(realAssets, realCandidate);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) return false;
      const ext = path.extname(realCandidate).toLowerCase();
      const body = await fs.readFile(realCandidate);
      const cacheControl = cleanPath.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-store";
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        "cache-control": cacheControl,
      });
      res.end(body);
      return true;
    } catch {
      return false;
    }
  };

  const runDoctorChecks = async (includeConfigYaml = true) => {
    const checks: DoctorCheck[] = [];
    const gitVer = await checkBinary("git", ["--version"]);
    checks.push({
      name: "Git CLI",
      status: gitVer ? "ok" : "fail",
      detail: gitVer ?? "git not found on PATH",
    });

    if (options.config.sandbox && isContainerSandbox(options.config.sandbox)) {
      const bin = resolveContainerBin(options.config.sandbox);
      const ver = await checkBinary(bin, ["--version"]);
      checks.push({
        name: `Container Sandbox (${options.config.sandbox?.plugin})`,
        status: ver ? "ok" : "warn",
        detail: ver
          ? `${bin}: ${ver} (mode=${options.config.sandbox?.workspace_mode ?? "worktree"})`
          : `${bin} not found on PATH`,
      });
    } else {
      checks.push({
        name: "Sandbox",
        status: "ok",
        detail: `${options.config.sandbox?.plugin ?? "none"} (mode=${options.config.sandbox?.workspace_mode ?? "worktree"})`,
      });
    }

    checks.push({
      name: "State Store",
      status: "ok",
      detail: `${options.stateBackend} (${options.stateLocation})`,
    });

    const ghToken = Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN);
    if (
      options.config.backlog.plugin === "github-issues" ||
      options.config.repo.plugin === "github" ||
      options.config.target?.plugin === "github-pr"
    ) {
      checks.push({
        name: "GitHub Credentials",
        status: ghToken ? "ok" : "warn",
        detail: ghToken ? "GITHUB_TOKEN / GH_TOKEN present" : "No GITHUB_TOKEN set in server environment",
      });
    }

    for (const [id, w] of Object.entries(options.config.workers)) {
      if (["claude-code", "codex", "gemini-cli", "pi", "opencode", "goose"].includes(w.plugin)) {
        const binMap: Record<string, string> = {
          "claude-code": "claude",
          codex: "codex",
          "gemini-cli": "gemini",
          pi: "pi",
          opencode: "opencode",
          goose: "goose",
        };
        const bin = w.command ?? binMap[w.plugin] ?? w.plugin;
        const ver = await checkBinary(bin, ["--version"]);
        checks.push({
          name: `Worker "${id}" (${w.plugin})`,
          status: ver ? "ok" : "warn",
          detail: ver ? `${bin}: ${ver}` : `${bin} binary not found on PATH`,
        });
      }
    }

    checks.push({
      name: "Server Auth & Webhooks",
      status: auth.loopback || auth.hasExplicitAuth ? "ok" : "warn",
      detail: auth.hasExplicitAuth
        ? `Auth active (token=${auth.hasTokenAuth}, proxy=${auth.hasTrustProxy}, githubOAuth=${auth.hasGitHubOAuth}, webhooks=${auth.hasWebhookSecret})`
        : auth.loopback
          ? "Local loopback mode (127.0.0.1)"
          : "Non-loopback without auth — read-only mode",
    });

    let configYaml: string | null = null;
    if (includeConfigYaml) {
      const candidatePaths = [
        options.configPath,
        path.join(options.baseDir, "factory.yml"),
        path.join(options.baseDir, "factory.yaml"),
      ].filter((p): p is string => Boolean(p));
      for (const p of candidatePaths) {
        try {
          configYaml = redactConfigYaml(await fs.readFile(p, "utf8"));
          break;
        } catch {
          // try next
        }
      }
    }

    return {
      checks,
      trust: options.config.trust ?? null,
      budgets: options.config.budgets ?? null,
      sandbox: options.config.sandbox ?? null,
      scheduler: getSchedulerStatus(),
      webhooks: {
        configured: auth.hasWebhookSecret,
        githubPath: "/webhooks/github",
        linearPath: "/webhooks/linear",
      },
      configYaml,
    };
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const reqUrl = safeParseRequestUrl(req.url, host);
    if (!reqUrl) {
      json(res, 400, { error: "Malformed request URL." });
      return;
    }
    const pathname = reqUrl.pathname;

    // ─── Unauthenticated Health & Readiness Endpoints ───────────────────────────
    if (method === "GET" && (pathname === "/healthz" || pathname === "/readyz")) {
      json(res, 200, {
        ok: true,
        factoryName: options.config.name,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        stateBackend: options.stateBackend,
        scheduler: {
          enabled: schedulerEnabled,
          paused: schedulerPaused,
        },
      });
      return;
    }

    // ─── Auth Discovery, Token Login/Logout & GitHub OAuth ──────────────────────
    if (method === "GET" && pathname === "/api/auth/me") {
      const session = await auth.authenticateRequest(req);
      json(res, 200, {
        ...session,
        factoryName: options.config.name,
        csrfToken: session.canMutate ? getCsrfTokenForSession(session) : null,
        hasTokenAuth: auth.hasTokenAuth,
        hasGitHubOAuth: auth.hasGitHubOAuth,
        hasTrustProxy: auth.hasTrustProxy,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      try {
        const limit = loginLimiter.allow(auth.getClientIpKey(req));
        if (!limit.allowed) {
          json(
            res,
            429,
            { error: "Too many login attempts. Please retry shortly." },
            { "retry-after": String(limit.retryAfterSec) }
          );
          return;
        }
        if (auth.isDisallowedFormContentType(req) || !auth.isSameOriginAllowed(req)) {
          json(res, 403, { error: "Rejected cross-origin or form-encoded login request." });
          return;
        }
        if (!auth.hasTokenAuth) {
          json(res, 400, { error: "Token login is not enabled on this server." });
          return;
        }
        const body = await readJsonBody(req);
        const token = typeof body.token === "string" ? body.token : "";
        if (!auth.verifyOperatorToken(token)) {
          json(res, 401, { error: "Invalid operator token." });
          return;
        }
        const created = auth.createSessionCookie("operator", "token");
        const sessionCsrf = auth.deriveCsrfToken(created.jti);
        json(
          res,
          200,
          { authenticated: true, canMutate: true, actor: "operator", csrfToken: sessionCsrf },
          { "set-cookie": auth.buildCookieHeader(req, created.value, auth.sessionTtlSeconds) }
        );
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      if (auth.isDisallowedFormContentType(req) || !auth.isSameOriginAllowed(req)) {
        json(res, 403, { error: "Rejected cross-origin or form-encoded logout request." });
        return;
      }
      const session = await auth.authenticateRequest(req);
      if (session.authenticated && session.method === "cookie") {
        const header = req.headers?.["x-ffimpl-csrf"];
        const provided = Array.isArray(header) ? header[0] : header;
        if (!provided || !safeEqualString(provided, getCsrfTokenForSession(session))) {
          json(res, 403, { error: "Missing or invalid x-ffimpl-csrf token." });
          return;
        }
      }
      await auth.revokeSessionCookieAsync(req);
      json(
        res,
        200,
        { ok: true },
        { "set-cookie": auth.buildCookieHeader(req, "", 0) }
      );
      return;
    }

    if (method === "GET" && pathname === "/auth/github") {
      if (!options.githubOAuth) {
        json(res, 404, { error: "GitHub OAuth is not configured on this server." });
        return;
      }
      const state = auth.createOAuthState();
      const redirectUri = `${auth.getPublicOrigin(req)}/auth/github/callback`;
      const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
      authorizeUrl.searchParams.set("client_id", options.githubOAuth.clientId);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      authorizeUrl.searchParams.set("scope", "read:user");
      authorizeUrl.searchParams.set("state", state);
      res.writeHead(302, {
        ...SECURITY_HEADERS,
        location: authorizeUrl.toString(),
        "set-cookie": auth.buildOAuthStateCookieHeader(req, state, 600),
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/auth/github/callback") {
      if (!options.githubOAuth) {
        json(res, 404, { error: "GitHub OAuth is not configured on this server." });
        return;
      }
      const code = reqUrl.searchParams.get("code") ?? "";
      const state = reqUrl.searchParams.get("state") ?? "";
      if (!code || !auth.verifyAndConsumeOAuthState(req, state)) {
        json(
          res,
          400,
          { error: "Invalid or expired GitHub OAuth state." },
          { "set-cookie": auth.buildOAuthStateCookieHeader(req, "", 0) }
        );
        return;
      }
      try {
        const redirectUri = `${auth.getPublicOrigin(req)}/auth/github/callback`;
        const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({
            client_id: options.githubOAuth.clientId,
            client_secret: options.githubOAuth.clientSecret,
            code,
            redirect_uri: redirectUri,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const tokenData = (await tokenResp.json()) as { access_token?: string; error?: string };
        if (!tokenData.access_token) {
          json(res, 401, { error: `GitHub OAuth token exchange failed: ${tokenData.error ?? "unknown"}` });
          return;
        }
        const userResp = await fetch("https://api.github.com/user", {
          headers: {
            authorization: `Bearer ${tokenData.access_token}`,
            accept: "application/vnd.github+json",
            "user-agent": "ffimpl-server",
          },
          signal: AbortSignal.timeout(10_000),
        });
        const userData = (await userResp.json()) as { login?: string };
        if (!userData.login) {
          json(res, 401, { error: "Failed to resolve GitHub username." });
          return;
        }
        const allowedForOAuth = options.oauthAllowedActors ?? [
          ...(options.config.trust?.authorized_actors ?? []),
          ...(options.config.trust?.readonly_actors ?? []),
        ];
        if (!isActorAuthorized(userData.login, allowedForOAuth)) {
          json(
            res,
            403,
            { error: `GitHub user "${userData.login}" is not in trust.authorized_actors.` },
            { "set-cookie": auth.buildOAuthStateCookieHeader(req, "", 0) }
          );
          return;
        }
        const cookieVal = auth.signSessionCookie(userData.login, "github-oauth");
        res.writeHead(302, {
          ...SECURITY_HEADERS,
          location: "/",
          "set-cookie": [
            auth.buildCookieHeader(req, cookieVal, auth.sessionTtlSeconds),
            auth.buildOAuthStateCookieHeader(req, "", 0),
          ],
        });
        res.end();
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // ─── HMAC-Verified Inbound Webhooks ─────────────────────────────────────────
    if (method === "POST" && (pathname === "/webhooks/github" || pathname === "/webhooks/linear")) {
      const whLimit = webhookLimiter.allow(auth.getClientIpKey(req));
      if (!whLimit.allowed) {
        json(
          res,
          429,
          { error: "Too many webhook requests. Please retry shortly." },
          { "retry-after": String(whLimit.retryAfterSec) }
        );
        return;
      }
      if (!options.webhookSecret) {
        json(res, 503, { error: "Inbound webhooks are disabled (set --webhook-secret or FFIMPL_WEBHOOK_SECRET)." });
        return;
      }
      try {
        const rawBody = await readRawBody(req);
        const isGithub = pathname === "/webhooks/github";
        const sigHeader = isGithub
          ? req.headers["x-hub-signature-256"]
          : req.headers["linear-signature"];
        const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
        const valid = isGithub
          ? verifyGitHubWebhookSignature(rawBody, sig, options.webhookSecret)
          : verifyLinearWebhookSignature(rawBody, sig, options.webhookSecret);
        if (!valid) {
          json(res, 401, { error: "Invalid webhook HMAC signature." });
          return;
        }

        // Delivery ID deduplication (persisted in StateStore when supported, with bounded in-memory fallback)
        const deliveryHdr = isGithub ? req.headers["x-github-delivery"] : req.headers["linear-delivery"];
        const deliveryId = Array.isArray(deliveryHdr) ? deliveryHdr[0]?.trim() : deliveryHdr?.trim();
        if (deliveryId) {
          let isNewDelivery = true;
          if (options.stateStore.recordWebhookDelivery) {
            isNewDelivery = await options.stateStore
              .recordWebhookDelivery(options.config.name, deliveryId, WEBHOOK_DELIVERY_TTL_MS)
              .catch(() => true);
          } else {
            const nowMs = Date.now();
            for (const [k, exp] of seenWebhookDeliveries.entries()) {
              if (exp <= nowMs) seenWebhookDeliveries.delete(k);
            }
            if (seenWebhookDeliveries.has(deliveryId)) {
              isNewDelivery = false;
            } else {
              if (seenWebhookDeliveries.size >= WEBHOOK_DELIVERY_MAX) {
                const oldest = seenWebhookDeliveries.keys().next().value;
                if (oldest) seenWebhookDeliveries.delete(oldest);
              }
              seenWebhookDeliveries.set(deliveryId, nowMs + WEBHOOK_DELIVERY_TTL_MS);
            }
          }
          if (!isNewDelivery) {
            json(res, 200, { ok: true, duplicate: true, summary: `Duplicate delivery ${deliveryId} ignored` });
            return;
          }
        }

        const payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;

        // Verify target repository / team binding when present in payload & factory config
        if (isGithub) {
          const repoSlug = typeof options.config.repo.repo === "string" ? options.config.repo.repo : "";
          const targetRepo = typeof options.config.target?.repo === "string" ? options.config.target.repo : "";
          const backlogRepo =
            typeof options.config.backlog.repo === "string" ? options.config.backlog.repo : "";
          const expectedRepo = (repoSlug || targetRepo || backlogRepo).trim().toLowerCase();
          const payloadRepo =
            typeof (payload.repository as Record<string, unknown> | undefined)?.full_name === "string"
              ? ((payload.repository as Record<string, unknown>).full_name as string).trim().toLowerCase()
              : "";
          if (expectedRepo && payloadRepo && payloadRepo !== expectedRepo) {
            json(res, 403, {
              error: `Webhook repository "${payloadRepo}" does not match factory repo "${expectedRepo}".`,
            });
            return;
          }
        } else {
          const expectedTeam = (
            typeof options.config.backlog.team === "string" ? options.config.backlog.team : ""
          )
            .trim()
            .toLowerCase();
          const dataObj = payload.data as Record<string, unknown> | undefined;
          const sessionObj = payload.agentSession as Record<string, unknown> | undefined;
          const sessionIssueObj = sessionObj?.issue as Record<string, unknown> | undefined;
          const teamObj = (dataObj?.team ?? sessionIssueObj?.team) as Record<string, unknown> | undefined;
          const payloadTeam = typeof teamObj?.key === "string" ? teamObj.key.trim().toLowerCase() : "";
          if (expectedTeam && payloadTeam && payloadTeam !== expectedTeam) {
            json(res, 403, {
              error: `Webhook team "${payloadTeam}" does not match factory team "${expectedTeam}".`,
            });
            return;
          }
        }

        const eventHeader = req.headers["x-github-event"];
        const ghEvent = Array.isArray(eventHeader) ? eventHeader[0] : eventHeader;
        const parsed = isGithub
          ? parseGitHubWebhookEvent(ghEvent, payload)
          : parseLinearWebhookEvent(payload);

        // Fail-closed actor verification on Linear AgentSessionEvent when trust.authorized_actors is configured
        if (!isGithub && parsed.agentSession) {
          const authorizedActors = options.config.trust?.authorized_actors ?? [];
          if (authorizedActors.length > 0) {
            const candidates = [parsed.agentSession.actorEmail, parsed.agentSession.actorName].filter(
              (v): v is string => typeof v === "string" && v.trim().length > 0
            );
            const actorAllowed = candidates.some((c) => isActorAuthorized(c, authorizedActors));
            if (!actorAllowed) {
              json(res, 403, {
                error: "Linear AgentSession actor is not in trust.authorized_actors.",
              });
              return;
            }
          }
        }

        webhookHits += 1;
        lastWebhookSummary = `${new Date().toISOString()} — ${parsed.summary}`;

        if (!isGithub && parsed.agentSession && (parsed.trigger === "tick" || parsed.trigger === "approve")) {
          const session = parsed.agentSession;
          let linearClient = options.linearAgentClient;
          if (!linearClient && (process.env.LINEAR_APP_TOKEN || process.env.LINEAR_API_KEY)) {
            try {
              linearClient = new LinearAgentSessionClient({
                apiUrl:
                  typeof options.config.backlog.api_url === "string"
                    ? options.config.backlog.api_url
                    : undefined,
              });
            } catch {
              linearClient = undefined;
            }
          }

          if (parsed.trigger === "approve" && parsed.issueId) {
            const approver = session.actorEmail || session.actorName || "linear-agent-actor";
            await options.stateStore.recordApproval(options.config.name, {
              issueId: parsed.issueId,
              gateId: "*",
              approvedBy: approver,
              approvedAt: new Date().toISOString(),
              note: "Approved via Linear AgentSession /approve",
            });
          }

          if (!schedulerPaused) {
            void (async () => {
              const bridge = linearClient
                ? createLinearAgentEventBridge(linearClient, session.id)
                : undefined;
              try {
                if (linearClient) {
                  await linearClient
                    .createActivity(
                      session.id,
                      {
                        type: "thought",
                        body:
                          parsed.trigger === "approve"
                            ? `Approval recorded for **${parsed.issueId ?? "issue"}** — resuming factory pipeline...`
                            : session.action === "prompted"
                              ? `Received follow-up prompt for **${parsed.issueId ?? "issue"}** — re-running factory...`
                              : `Accepted by \`ffimpl\` factory **${options.config.name}**${parsed.issueId ? ` for **${parsed.issueId}**` : ""}...`,
                      },
                      { ephemeral: true }
                    )
                    .catch(() => undefined);
                  const pubOrigin = auth.getPublicOrigin(req);
                  if (pubOrigin) {
                    await linearClient
                      .updateSession(session.id, {
                        externalUrls: [{ label: `ffimpl (${options.config.name})`, url: pubOrigin }],
                      })
                      .catch(() => undefined);
                  }
                }
                const report = await runTickOperation({
                  issueId: parsed.issueId,
                  maxIssues: 1,
                  feedback: parsed.trigger === "tick" && session.action === "prompted" ? session.promptBody : undefined,
                  reopen: parsed.trigger === "tick" && session.action === "prompted" && Boolean(parsed.issueId),
                  sourceLabel: "linear-agent-session",
                  traceparent: typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
                  tracestate: typeof req.headers.tracestate === "string" ? req.headers.tracestate : undefined,
                  onExtraEvent: bridge?.onEvent,
                });
                await bridge?.flush();
                if (linearClient && report.outcomes.length === 0) {
                  await linearClient
                    .createActivity(session.id, {
                      type: "response",
                      body:
                        report.haltedReason ??
                        `No claimable work found${parsed.issueId ? ` for **${parsed.issueId}**` : ""} in factory **${options.config.name}**.`,
                    })
                    .catch(() => undefined);
                }
              } catch (err) {
                await bridge?.flush();
                if (linearClient) {
                  await linearClient
                    .createActivity(session.id, {
                      type: "error",
                      body: `Factory run failed: ${err instanceof Error ? err.message : String(err)}`,
                    })
                    .catch(() => undefined);
                }
              }
            })();
          }
        } else if (parsed.trigger === "tick" && !schedulerPaused) {
          void runSchedulerCycle("webhook", parsed.issueId);
        } else if (
          parsed.trigger === "probe" &&
          !schedulerPaused &&
          !probeInFlight &&
          Object.keys(options.config.probes ?? {}).length > 0
        ) {
          probeInFlight = true;
          void (async () => {
            try {
              const engine = new FactoryEngine(options.config, options.registry);
              const rec = createLiveRunRecorder(options.baseDir, options.config.name, "webhook-probe", {
                dataDir: factoryDir,
              });
              const probeReport = await engine.runProbes({
                baseDir: options.baseDir,
                openIssueOnFailure: true,
                onEvent: rec.onEvent,
              });
              await rec.finalize(probeReport.events);
              await pushSseSnapshot();
            } finally {
              probeInFlight = false;
            }
          })();
        }

        void pushSseSnapshot();
        json(res, 202, { ok: true, ...parsed });
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // ─── Authenticated Read API Endpoints ───────────────────────────────────────
    if (method === "GET" && pathname === "/api/factories") {
      if (!(await requireReadAuth(req, res))) return;
      const snap = await buildSnapshot().catch(() => ({ spend24h: 0 }));
      json(res, 200, {
        defaultId: options.config.name,
        factories: [
          {
            id: options.config.name,
            name: options.config.name,
            repo: options.config.repo.repo ?? options.config.repo.path ?? "",
            stateBackend: options.stateBackend,
            spend24h: typeof snap.spend24h === "number" ? snap.spend24h : 0,
            activeOperation,
          },
        ],
      });
      return;
    }

    if (method === "GET" && pathname === "/api/snapshot") {
      if (!(await requireReadAuth(req, res))) return;
      try {
        json(res, 200, await buildSnapshot());
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/runs") {
      if (!(await requireReadAuth(req, res))) return;
      try {
        json(res, 200, { runs: await listSavedRuns(runsDir) });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/benchmarks") {
      if (!(await requireReadAuth(req, res))) return;
      try {
        json(res, 200, { benchmarks: await listBenchmarks() });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/cassettes") {
      if (!(await requireReadAuth(req, res))) return;
      try {
        const files = (await fs.readdir(cassettesDir).catch(() => []))
          .filter((f) => f.endsWith(".json") && !f.endsWith(".replay.json"))
          .sort()
          .reverse()
          .slice(0, 30);
        const cassettes: Array<Record<string, unknown>> = [];
        for (const f of files) {
          const full = path.join(cassettesDir, f);
          const st = await fs.stat(full).catch(() => null);
          if (!st?.isFile()) continue;
          const id = f.replace(/\.json$/, "");
          let summary: Record<string, unknown> = {
            id,
            size: st.size,
            updatedAt: st.mtime.toISOString(),
          };
          try {
            const parsed = parseCassetteJson(await fs.readFile(full, "utf8"));
            let workerEntries = 0;
            let gateEntries = 0;
            let totalTokens = 0;
            let totalCostUsd = 0;
            for (const entry of parsed.entries) {
              if (entry.kind === "worker") {
                workerEntries += 1;
                totalTokens += (entry.result.tokensUsed?.input ?? 0) + (entry.result.tokensUsed?.output ?? 0);
                totalCostUsd += entry.result.costUsd ?? 0;
              } else if (entry.kind === "gate") {
                gateEntries += 1;
              }
            }
            const replayRaw = await fs
              .readFile(path.join(cassettesDir, `${id}.replay.json`), "utf8")
              .catch(() => null);
            const lastReplay = replayRaw ? JSON.parse(replayRaw) : null;
            summary = {
              id,
              factoryName: parsed.factoryName,
              recordedAt: parsed.recordedAt,
              issueIds: parsed.issues.map((i) => i.id),
              issueCount: parsed.issues.length,
              workerEntries,
              gateEntries,
              totalTokens,
              totalCostUsd: Number(totalCostUsd.toFixed(4)),
              size: st.size,
              updatedAt: st.mtime.toISOString(),
              lastReplay,
            };
          } catch {
            // keep basic metadata if unreadable
          }
          cassettes.push(summary);
        }
        json(res, 200, { cassettes });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/cassettes/")) {
      if (!(await requireReadAuth(req, res))) return;
      const cassetteId = safeDecodeUriComponent(pathname.slice("/api/cassettes/".length));
      if (!cassetteId || !/^[a-zA-Z0-9._-]+$/.test(cassetteId)) {
        json(res, 400, { error: "Invalid cassette ID" });
        return;
      }
      try {
        const full = path.join(cassettesDir, `${cassetteId}.json`);
        const raw = await fs.readFile(full, "utf8");
        const cassette = parseCassetteJson(raw);
        const replayRaw = await fs
          .readFile(path.join(cassettesDir, `${cassetteId}.replay.json`), "utf8")
          .catch(() => null);
        const lastReplay = replayRaw ? JSON.parse(replayRaw) : null;
        json(res, 200, { id: cassetteId, cassette, lastReplay });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        json(res, code === "ENOENT" ? 404 : 500, {
          error: code === "ENOENT" ? `Cassette "${cassetteId}" not found` : err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/cassettes/") && pathname.endsWith("/replay")) {
      if (!(await requireMutateAuth(req, res))) return;
      const cassetteId = safeDecodeUriComponent(
        pathname.slice("/api/cassettes/".length, pathname.length - "/replay".length)
      );
      if (!cassetteId || !/^[a-zA-Z0-9._-]+$/.test(cassetteId)) {
        json(res, 400, { error: "Invalid cassette ID" });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const reEvaluateGates = body.reEvaluateGates !== false;
        const autoApprove = body.approve !== false;
        const issueId = typeof body.issueId === "string" && body.issueId.trim() ? body.issueId.trim() : undefined;

        const full = path.join(cassettesDir, `${cassetteId}.json`);
        const cassette = parseCassetteJson(await fs.readFile(full, "utf8"));
        const player = new CassettePlayer(cassette);
        const replayRegistry = createCassettePluginRegistry(options.registry, {
          mode: "replay",
          player,
          reEvaluateGates,
          offlineBacklogAndTarget: true,
        });
        const replayStore = new MemoryStateStore();
        const engine = new FactoryEngine(options.config, replayRegistry);
        const report = await engine.run({
          baseDir: options.baseDir,
          stateStore: replayStore,
          humanApproval: autoApprove ? async () => true : undefined,
          issueIds: issueId ? [issueId] : undefined,
        });
        const comparison = compareCassetteReplayGates(cassette, report.events);
        const replayRecord = {
          cassetteId,
          replayedAt: new Date().toISOString(),
          reEvaluateGates,
          liveCostUsd: 0,
          stats: { ...player.stats },
          outcomes: report.outcomes.map((o) => ({
            issueId: o.issueId,
            finalStatus: o.finalStatus,
            attempts: o.attempts,
            reason: o.reason,
          })),
          comparison,
        };
        await fs.mkdir(cassettesDir, { recursive: true });
        await fs.writeFile(
          path.join(cassettesDir, `${cassetteId}.replay.json`),
          JSON.stringify(replayRecord, null, 2) + "\n",
          "utf8"
        );
        json(res, 200, { ok: true, replay: replayRecord });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        json(res, code === "ENOENT" ? 404 : 500, {
          error: code === "ENOENT" ? `Cassette "${cassetteId}" not found` : err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/doctor") {
      const session = await requireReadAuth(req, res);
      if (!session) return;
      try {
        json(res, 200, await runDoctorChecks(session.canMutate));
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/readiness") {
      if (!(await requireReadAuth(req, res))) return;
      try {
        const { report } = await inspectRepoReadiness(options.baseDir, {
          factoryConfig: options.config,
          dataDir: factoryDir,
        });
        json(res, 200, { readiness: report });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/scheduler") {
      if (!(await requireReadAuth(req, res))) return;
      json(res, 200, getSchedulerStatus());
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/runs/")) {
      if (!(await requireReadAuth(req, res))) return;
      const runId = safeDecodeUriComponent(pathname.slice("/api/runs/".length));
      if (!runId || !/^[a-zA-Z0-9._-]+$/.test(runId)) {
        json(res, 400, { error: "Invalid run ID" });
        return;
      }
      const target = path.join(runsDir, `${runId}.jsonl`);
      const events = await readEventsJsonl(target, 1000);
      json(res, 200, { runId, events });
      return;
    }

    // Issue visual verification manifest: GET /api/issue/:id/visuals
    if (method === "GET" && pathname.startsWith("/api/issue/") && pathname.endsWith("/visuals")) {
      if (!(await requireReadAuth(req, res))) return;
      const issueId = safeDecodeUriComponent(
        pathname.slice("/api/issue/".length, pathname.length - "/visuals".length)
      );
      if (!issueId) {
        json(res, 400, { error: "Missing or malformed issue ID" });
        return;
      }
      try {
        const slug = sanitizeArtifactId(issueId);
        const manifestPath = path.join(artifactsDir, slug, "browser-verify", "manifest.json");
        const rawManifest = await fs.readFile(manifestPath, "utf8").catch(() => null);
        if (rawManifest) {
          const manifest = JSON.parse(rawManifest) as {
            artifacts?: Array<{ path: string; [k: string]: unknown }>;
            [k: string]: unknown;
          };
          const artifacts = (manifest.artifacts ?? []).map((a) => ({
            ...a,
            url: `/api/artifacts/${encodeURIComponent(issueId)}/${encodeURIComponent(a.path)}`,
          }));
          json(res, 200, { issueId, manifest: { ...manifest, artifacts }, artifacts });
          return;
        }
        // Fallback: check saved issue artifact events for gate artifacts
        const artPath = path.join(artifactsDir, `${slug}.json`);
        const rawArt = await fs.readFile(artPath, "utf8").catch(() => null);
        const saved = rawArt ? (JSON.parse(rawArt) as SavedIssueArtifact) : null;
        const fromEvents: Array<Record<string, unknown>> = [];
        for (const ev of saved?.events ?? []) {
          if (ev.type === "factory.gate.evaluated") {
            const arts = (ev.data as { artifacts?: Array<{ path: string; [k: string]: unknown }> })?.artifacts;
            if (Array.isArray(arts)) {
              for (const a of arts) {
                fromEvents.push({
                  ...a,
                  url: `/api/artifacts/${encodeURIComponent(issueId)}/${encodeURIComponent(a.path)}`,
                });
              }
            }
          }
        }
        json(res, 200, { issueId, manifest: null, artifacts: fromEvents });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // Serve strictly confined visual artifact files: GET /api/artifacts/:issueId/:file
    if (method === "GET" && pathname.startsWith("/api/artifacts/")) {
      if (!(await requireReadAuth(req, res))) return;
      const rest = pathname.slice("/api/artifacts/".length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx <= 0) {
        json(res, 400, { error: "Expected /api/artifacts/:issueId/:file" });
        return;
      }
      const issueId = safeDecodeUriComponent(rest.slice(0, slashIdx));
      const relFile = safeDecodeUriComponent(rest.slice(slashIdx + 1));
      if (!issueId || !relFile || relFile.includes("..") || relFile.includes("\\")) {
        json(res, 400, { error: "Invalid artifact path" });
        return;
      }
      const ext = path.extname(relFile).toLowerCase();
      const allowedMime: Record<string, string> = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".svg": "image/svg+xml",
        ".json": "application/json; charset=utf-8",
      };
      const mime = allowedMime[ext];
      if (!mime) {
        json(res, 403, { error: "Disallowed artifact file type" });
        return;
      }
      try {
        const slug = sanitizeArtifactId(issueId);
        const visualDir = path.join(artifactsDir, slug, "browser-verify");
        const rootReal = await fs.realpath(visualDir);
        const targetPath = path.resolve(visualDir, relFile);
        const st = await fs.lstat(targetPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          json(res, 403, { error: "Forbidden artifact target" });
          return;
        }
        const targetReal = await fs.realpath(targetPath);
        const rel = path.relative(rootReal, targetReal);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          json(res, 403, { error: "Artifact path escapes directory" });
          return;
        }
        const data = await fs.readFile(targetReal);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": mime,
          "content-security-policy": "sandbox; default-src 'none'",
          "cache-control": "private, max-age=60",
        });
        res.end(data);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        json(res, code === "ENOENT" ? 404 : 500, {
          error: code === "ENOENT" ? "Artifact not found" : err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Issue git diff endpoint: GET /api/issue/:id/diff
    if (method === "GET" && pathname.startsWith("/api/issue/") && pathname.endsWith("/diff")) {
      if (!(await requireReadAuth(req, res))) return;
      const issueId = safeDecodeUriComponent(
        pathname.slice("/api/issue/".length, pathname.length - "/diff".length)
      );
      if (!issueId) {
        json(res, 400, { error: "Missing or malformed issue ID" });
        return;
      }
      try {
        const artPath = path.join(artifactsDir, `${sanitizeArtifactId(issueId)}.json`);
        const rawArt = await fs.readFile(artPath, "utf8").catch(() => null);
        const saved = rawArt ? (JSON.parse(rawArt) as SavedIssueArtifact) : null;
        const diff = await resolveIssueDiff({
          config: options.config,
          baseDir: options.baseDir,
          dataDir: factoryDir,
          issueId,
          commitSha: saved?.commitSha,
        });
        json(res, 200, diff);
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/issue/")) {
      if (!(await requireReadAuth(req, res))) return;
      const issueId = safeDecodeUriComponent(pathname.slice("/api/issue/".length));
      if (!issueId) {
        json(res, 400, { error: "Missing or malformed issue ID" });
        return;
      }
      try {
        const artPath = path.join(artifactsDir, `${sanitizeArtifactId(issueId)}.json`);
        const rawArt = await fs.readFile(artPath, "utf8").catch(() => null);
        if (rawArt) {
          json(res, 200, JSON.parse(rawArt) as SavedIssueArtifact);
          return;
        }
        const [allEvents, state] = await Promise.all([
          readEventsJsonl(eventsPath, 1000),
          options.stateStore.load(options.config.name),
        ]);
        const filtered = allEvents.filter(
          (ev) => ev.subject === issueId || (ev.data as Record<string, unknown>)?.issueId === issueId
        );
        const hist = [...(state.history ?? [])].reverse().find((h) => h.issueId === issueId);
        json(res, 200, {
          issueId,
          title: hist?.title,
          finalStatus: hist?.finalStatus,
          attempts: hist?.attempts,
          tokensUsed: hist?.tokensUsed,
          costUsd: hist?.costUsd,
          events: filtered,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/backlog") {
      if (!(await requireReadAuth(req, res))) return;
      try {
        const backlogPlugin = options.registry.getBacklog(options.config.backlog.plugin);
        const rawIssues = await backlogPlugin.list(options.config.backlog, {
          baseDir: options.baseDir,
          factoryName: options.config.name,
          trust: options.config.trust,
        });
        const issues = rawIssues.map((i) => ({
          ...i,
          waitingOn: i.status === "todo" ? resolveUnmetDependencies(i, rawIssues) : [],
        }));
        json(res, 200, { issues });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && pathname === "/api/stream") {
      const session = await requireReadAuth(req, res);
      if (!session) return;
      evictExpiredSseClients();
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        json(res, 503, { error: "Too many concurrent SSE connections." });
        return;
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      sseClients.set(res, { exp: session.exp });
      req.on("close", () => {
        sseClients.delete(res);
      });
      try {
        lastFingerprint = `${await fileFingerprint(eventsPath)}|${await fileFingerprint(options.stateLocation)}|${await fileFingerprint(runsDir)}|${await fileFingerprint(benchDir)}|${activeOperation?.startedAt ?? "idle"}`;
        const snap = await buildSnapshot();
        res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      } catch {
        // client will receive next update
      }
      return;
    }

    // ─── Authenticated + CSRF-Protected Operator Mutations ──────────────────────
    if (method === "POST" && pathname === "/api/issues") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) {
          json(res, 400, { error: "Missing `title`" });
          return;
        }
        const description = typeof body.description === "string" ? body.description.trim() : title;
        const labels = Array.isArray(body.labels)
          ? body.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
          : options.config.backlog.labels ?? [];
        const priority =
          body.priority === "high" || body.priority === "medium" || body.priority === "low"
            ? body.priority
            : "medium";
        const dependsOn = Array.isArray(body.dependsOn)
          ? body.dependsOn.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
          : undefined;
        const backlogPlugin = options.registry.getBacklog(options.config.backlog.plugin);
        const created = await backlogPlugin.create(
          options.config.backlog,
          {
            baseDir: options.baseDir,
            factoryName: options.config.name,
            trust: options.config.trust,
          },
          {
            title,
            description,
            labels,
            priority,
            ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
          }
        );
        await pushSseSnapshot();
        json(res, 201, { issue: created });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/tick") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const wantsNonDraft = body.draft === false && options.config.target?.draft !== false;
        const wantsAutoMerge = body.autoMerge === true && options.config.target?.auto_merge !== true;
        if ((wantsNonDraft || wantsAutoMerge) && !options.allowAutonomyOverride) {
          json(res, 403, {
            error:
              "Security violation: autonomy-weakening overrides (draft=false, autoMerge=true) are disabled over HTTP unless --allow-autonomy-override is enabled.",
          });
          return;
        }
        const issueId = typeof body.issueId === "string" && body.issueId.trim() ? body.issueId.trim() : undefined;
        const report = await runTickOperation({
          issueId,
          maxIssues: 1,
          model: typeof body.model === "string" ? body.model : undefined,
          draft: typeof body.draft === "boolean" ? body.draft : undefined,
          autoMerge: typeof body.autoMerge === "boolean" ? body.autoMerge : undefined,
          keepSandbox: typeof body.keepSandbox === "boolean" ? body.keepSandbox : undefined,
          feedback: typeof body.feedback === "string" ? body.feedback : undefined,
          reopen: Boolean(body.reopen),
          sourceLabel: typeof body.feedback === "string" && body.feedback.trim() ? "ui-rerun" : "ui-tick",
          traceparent: typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
          tracestate: typeof req.headers.tracestate === "string" ? req.headers.tracestate : undefined,
        });
        json(res, 200, {
          outcomes: report.outcomes,
          totalTokensUsed: report.totalTokensUsed,
          totalCostUsd: report.totalCostUsd,
          haltedReason: report.haltedReason,
          traceparent: report.traceparent,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        json(res, msg.includes("already running") ? 409 : 500, { error: msg });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/spec/plan") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const specMarkdown = typeof body.specMarkdown === "string" ? body.specMarkdown.trim() : "";
        if (!specMarkdown) {
          json(res, 400, { error: "Missing `specMarkdown`" });
          return;
        }
        const maxTasks =
          typeof body.maxTasks === "number" && Number.isFinite(body.maxTasks)
            ? Math.max(1, Math.min(20, Math.floor(body.maxTasks)))
            : 8;
        const useWorker = body.useWorker === true;
        let plan = buildDeterministicSpecPlan(specMarkdown, maxTasks);

        if (useWorker) {
          const workerEntry =
            Object.entries(options.config.workers).find(([, w]) => w.role === "planner") ??
            Object.entries(options.config.workers).find(([, w]) => w.plugin !== "shell");
          if (workerEntry && !(workerEntry[1].model ?? "").startsWith("mock-")) {
            const [workerId, workerCfg] = workerEntry;
            const workerPlugin = options.registry.getWorker(workerCfg.plugin);
            const prompt = buildSpecPlannerPrompt(specMarkdown, {
              maxTasks,
              repoName: options.config.name,
            });
            const wres = await workerPlugin.execute(
              {
                workerId,
                issue: {
                  id: "SPEC-PLAN",
                  title: "Slice specification into workstream DAG",
                  description: prompt,
                  status: "in_progress",
                },
                workspace: {
                  id: "ws-spec",
                  branch: options.config.repo.default_branch ?? "main",
                  path: options.baseDir,
                  isolated: false,
                  changes: [],
                },
                config: workerCfg,
                attempt: 1,
                feedback: [],
                skills: [],
                priorNotes: [],
                readOnly: true,
              },
              {
                baseDir: options.baseDir,
                factoryName: options.config.name,
                trust: options.config.trust,
              }
            );
            plan = parseSpecPlanJson(wres.rawOutput ?? wres.summary, plan.title);
          }
        }
        json(res, 200, { plan });
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/spec/dispatch") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const rawPlan = body.plan as { title?: string; summary?: string; tasks?: SpecTaskNode[] } | undefined;
        if (!rawPlan || !Array.isArray(rawPlan.tasks)) {
          json(res, 400, { error: "Missing `plan.tasks` array" });
          return;
        }
        const plan = finalizeSpecPlan({
          title: typeof rawPlan.title === "string" ? rawPlan.title : "Workstream Plan",
          summary: typeof rawPlan.summary === "string" ? rawPlan.summary : undefined,
          tasks: rawPlan.tasks,
        });
        const backlog = options.registry.getBacklog(options.config.backlog.plugin);
        const idMap = new Map<string, string>();
        const byId = new Map(plan.tasks.map((t) => [t.id, t]));
        const created: Array<{ localId: string; issueId: string; title: string; dependsOn: string[] }> = [];
        for (const wave of plan.waveOrder) {
          for (const localId of wave) {
            const task = byId.get(localId);
            if (!task) continue;
            const resolvedDeps = task.dependsOn
              .map((d) => idMap.get(d))
              .filter((x): x is string => Boolean(x));
            const depLine =
              resolvedDeps.length > 0 ? `\n\nDepends on ${resolvedDeps.join(", ")}` : "";
            const issue = await backlog.create(
              options.config.backlog,
              {
                baseDir: options.baseDir,
                factoryName: options.config.name,
                trust: options.config.trust,
              },
              {
                title: task.title,
                description: `${task.description}${depLine}`,
                labels: [...new Set([...(options.config.backlog.labels ?? []), ...task.labels])],
                priority: task.priority,
                dependsOn: resolvedDeps,
              }
            );
            idMap.set(localId, issue.id);
            created.push({ localId, issueId: issue.id, title: issue.title, dependsOn: resolvedDeps });
          }
        }
        await pushSseSnapshot();
        json(res, 201, { plan, created });
      } catch (err) {
        json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/merge") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const ref = typeof body.ref === "string" ? body.ref.trim() : "";
        if (!ref) {
          json(res, 400, { error: "Missing `ref` (PR number or issue ID)" });
          return;
        }
        const engine = new FactoryEngine(options.config, options.registry);
        const recorder = createLiveRunRecorder(options.baseDir, options.config.name, "ui-merge", {
          dataDir: factoryDir,
        });
        const result = await engine.merge({
          ref,
          baseDir: options.baseDir,
          stateStore: options.stateStore,
          dryRun: Boolean(body.dryRun),
          mergeMethod:
            body.mergeMethod === "squash" || body.mergeMethod === "merge" || body.mergeMethod === "rebase"
              ? body.mergeMethod
              : undefined,
          onEvent: recorder.onEvent,
        });
        await recorder.finalize(result.events);
        await pushSseSnapshot();
        json(res, 200, {
          merge: result.result,
          postMerge: result.postMerge,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/approve") {
      const session = await requireMutateAuth(req, res);
      if (!session) return;
      try {
        const body = await readJsonBody(req);
        const issueId = typeof body.issueId === "string" ? body.issueId.trim() : "";
        if (!issueId) {
          json(res, 400, { error: "Missing `issueId`" });
          return;
        }
        const gateId = typeof body.gateId === "string" && body.gateId.trim() ? body.gateId.trim() : "*";
        const approvedBy = session.actor;
        const record = {
          issueId,
          gateId,
          approvedBy,
          approvedAt: new Date().toISOString(),
          note: typeof body.note === "string" ? body.note : "Approved via ffimpl Control Plane",
        };
        await options.stateStore.recordApproval(options.config.name, record);
        await pushSseSnapshot();
        json(res, 200, { approved: true, record });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/probe") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const engine = new FactoryEngine(options.config, options.registry);
        const recorder = createLiveRunRecorder(options.baseDir, options.config.name, "ui-probe", {
          dataDir: factoryDir,
        });
        const report = await engine.runProbes({
          baseDir: options.baseDir,
          openIssueOnFailure: false,
          onEvent: recorder.onEvent,
        });
        await recorder.finalize(report.events);
        await pushSseSnapshot();
        json(res, 200, {
          healthy: report.healthy,
          checks: report.checks,
          openedIssueIds: report.openedIssueIds,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/scout") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        if (!options.config.scout) {
          json(res, 400, { error: "No `scout:` section configured in factory.yml." });
          return;
        }
        const body = await readJsonBody(req);
        const dryRun = body.dryRun !== false;
        const force = Boolean(body.force);
        const engine = new FactoryEngine(options.config, options.registry);
        const sourceContents = await readScoutSourcesForUi(
          options.baseDir,
          options.config.scout.sources ?? []
        );
        const recorder = createLiveRunRecorder(options.baseDir, options.config.name, "ui-scout", {
          persistLive: false,
          dataDir: factoryDir,
        });
        const report = await engine.runScout({
          baseDir: options.baseDir,
          dryRun,
          force,
          mode: "propose",
          sourceContents,
          stateStore: options.stateStore,
        });
        if (!dryRun && !report.skipped) {
          await recorder.finalize(report.events);
        }
        await pushSseSnapshot();
        json(res, 200, {
          mode: report.mode,
          dryRun: report.dryRun,
          skipped: report.skipped,
          skipReason: report.skipReason,
          proposals: report.proposals,
          createdIssues: report.createdIssues,
          tokensUsed: report.tokensUsed,
          costUsd: report.costUsd,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/scout/promote") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const issueId = typeof body.issueId === "string" ? body.issueId.trim() : "";
        if (!issueId) {
          json(res, 400, { error: "Missing `issueId`" });
          return;
        }
        const backlogPlugin = options.registry.getBacklog(options.config.backlog.plugin);
        const updated = await backlogPlugin.updateStatus(
          options.config.backlog,
          {
            baseDir: options.baseDir,
            factoryName: options.config.name,
            trust: options.config.trust,
          },
          issueId,
          "todo",
          "Promoted from scout proposal via ffimpl Control Plane"
        );
        await pushSseSnapshot();
        json(res, 200, { promoted: true, issue: updated });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/bench") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        if (activeOperation) {
          json(res, 409, { error: `Another operation is already running (${activeOperation.kind}).` });
          return;
        }
        const body = await readJsonBody(req);
        activeOperation = { kind: "bench", startedAt: new Date().toISOString() };
        void pushSseSnapshot();
        try {
          const primaryWorker = Object.values(options.config.workers)[0];
          const variants = parseBenchmarkVariants({
            compare: typeof body.compare === "string" ? body.compare : undefined,
            models: typeof body.models === "string" ? body.models : undefined,
            defaultWorkerPlugin: primaryWorker?.plugin,
            defaultModel: primaryWorker?.model,
          });
          const { report } = await runBenchmarkSuite({
            config: options.config,
            baseDir: options.baseDir,
            registry: options.registry,
            suitePath: typeof body.suite === "string" ? body.suite : undefined,
            confineToBenchmarksDir: true,
            allowHostVerifyCommand: Boolean(options.allowHostBench),
            variants,
            taskFilter:
              typeof body.task === "string" && body.task.trim()
                ? body.task.split(",").map((s) => s.trim()).filter(Boolean)
                : undefined,
          });
          json(res, 200, { report });
        } finally {
          activeOperation = null;
          await pushSseSnapshot();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        json(res, msg.includes("Security violation") ? 403 : 500, { error: msg });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/scheduler") {
      if (!(await requireMutateAuth(req, res))) return;
      try {
        const body = await readJsonBody(req);
        const action = typeof body.action === "string" ? body.action : "";
        if (action === "pause") {
          schedulerPaused = true;
        } else if (action === "resume") {
          schedulerEnabled = true;
          schedulerPaused = false;
        } else if (action === "trigger") {
          void runSchedulerCycle("manual", typeof body.issueId === "string" ? body.issueId : undefined);
        } else {
          json(res, 400, { error: "Invalid scheduler action (expected pause | resume | trigger)." });
          return;
        }
        await pushSseSnapshot();
        json(res, 200, { scheduler: getSchedulerStatus() });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // ─── Static React/Vite UI Assets & SPA Fallback ─────────────────────────────
    if (method === "GET" && !pathname.startsWith("/api/") && !pathname.startsWith("/webhooks/")) {
      if (await serveStaticFile(pathname, res)) return;
      if (await serveStaticFile("/index.html", res)) return;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(buildFallbackHtml(options.config.name));
      return;
    }

    json(res, 404, { error: "Not found" });
  };

  return {
    csrfToken,
    authenticateRequest: auth.authenticateRequest,
    buildSnapshot,
    handleRequest,
    dispose: async () => {
      clearInterval(pollTimer);
      if (schedulerTimer) clearInterval(schedulerTimer);
      schedulerPaused = true;
      for (const client of sseClients.keys()) {
        client.end();
      }
      sseClients.clear();
      if (activePromise) {
        await Promise.race([activePromise, new Promise((r) => setTimeout(r, 15_000))]);
      }
    },
  };
}

export async function startFactoryUiServer(
  options: FactoryUiServerOptions
): Promise<FactoryUiServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;
  const app = createFactoryUiApp(options);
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
