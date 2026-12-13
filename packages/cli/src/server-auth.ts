import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  publicUrl?: string;
}

export interface ServerAuthOptions {
  host: string;
  authToken?: string;
  trustProxy?: boolean;
  githubOAuth?: GitHubOAuthConfig;
  authorizedActors?: string[];
  webhookSecret?: string;
  /** Optional deterministic secret for signing session cookies; defaults to derived/random secret */
  sessionSecret?: string;
}

export interface AuthSession {
  authenticated: boolean;
  canMutate: boolean;
  actor: string;
  method: "loopback" | "token" | "cookie" | "proxy" | "none";
  authRequired: boolean;
  reason?: string;
}

export interface WebhookTriggerResult {
  accepted: boolean;
  trigger: "tick" | "probe" | "none";
  summary: string;
  issueId?: string;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function headerValue(req: http.IncomingMessage, name: string): string | undefined {
  const raw = req.headers?.[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0]?.trim();
  return typeof raw === "string" ? raw.trim() : undefined;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function isActorAuthorized(actor: string, authorizedActors?: string[]): boolean {
  if (!authorizedActors || authorizedActors.length === 0) return true;
  const normalized = actor.trim().toLowerCase();
  const localPart = normalized.includes("@") ? normalized.split("@")[0] : normalized;
  return authorizedActors.some((allowed) => {
    const a = allowed.trim().toLowerCase();
    return a === normalized || a === localPart;
  });
}

export function createServerAuthenticator(options: ServerAuthOptions) {
  const loopback = isLoopbackHost(options.host);
  const hasExplicitAuth = Boolean(
    options.authToken || options.trustProxy || options.githubOAuth
  );
  const sessionSecret =
    options.sessionSecret ??
    (options.authToken
      ? createHmac("sha256", "ffimpl-session-v1").update(options.authToken).digest("hex")
      : options.githubOAuth?.clientSecret
        ? createHmac("sha256", "ffimpl-session-v1")
            .update(options.githubOAuth.clientSecret)
            .digest("hex")
        : randomBytes(32).toString("hex"));

  const oauthStates = new Map<string, number>();

  const signSessionCookie = (actor: string, method: "token" | "github-oauth", ttlSeconds = 60 * 60 * 24 * 7): string => {
    const payload = Buffer.from(
      JSON.stringify({ actor, method, exp: Math.floor(Date.now() / 1000) + ttlSeconds }),
      "utf8"
    ).toString("base64url");
    const sig = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  };

  const verifySessionCookie = (token: string | undefined): { actor: string; method: "token" | "github-oauth" } | null => {
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    if (!safeEqualString(sig, expected)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        actor?: string;
        method?: "token" | "github-oauth";
        exp?: number;
      };
      if (!parsed.actor || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      return { actor: parsed.actor, method: parsed.method === "github-oauth" ? "github-oauth" : "token" };
    } catch {
      return null;
    }
  };

  const buildCookieHeader = (req: http.IncomingMessage, value: string, maxAgeSeconds: number): string => {
    const proto = headerValue(req, "x-forwarded-proto") ?? "";
    const secure =
      proto.toLowerCase() === "https" ||
      Boolean(options.githubOAuth?.publicUrl?.startsWith("https://"));
    return [
      `ffimpl_session=${encodeURIComponent(value)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      ...(secure ? ["Secure"] : []),
    ].join("; ");
  };

  const authenticate = (req: http.IncomingMessage): AuthSession => {
    // 1. Bearer token auth
    if (options.authToken) {
      const authHeader = headerValue(req, "authorization") ?? "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      if (match && safeEqualString(match[1].trim(), options.authToken)) {
        return {
          authenticated: true,
          canMutate: true,
          actor: "token-operator",
          method: "token",
          authRequired: true,
        };
      }
    }

    // 2. Signed session cookie (from token login or GitHub OAuth)
    const cookies = parseCookies(headerValue(req, "cookie"));
    const session = verifySessionCookie(cookies.ffimpl_session);
    if (session) {
      const allowed =
        session.method === "token" || isActorAuthorized(session.actor, options.authorizedActors);
      return {
        authenticated: true,
        canMutate: allowed,
        actor: session.actor,
        method: "cookie",
        authRequired: hasExplicitAuth,
        ...(!allowed
          ? { reason: `User "${session.actor}" is not listed in trust.authorized_actors.` }
          : {}),
      };
    }

    // 3. Trusted reverse-proxy headers (Cloudflare Access / Tailscale / OAuth2 Proxy)
    if (options.trustProxy) {
      const proxyActor =
        headerValue(req, "cf-access-authenticated-user-email") ||
        headerValue(req, "tailscale-user-login") ||
        headerValue(req, "x-forwarded-user") ||
        headerValue(req, "x-webauth-user");
      if (proxyActor) {
        const allowed = isActorAuthorized(proxyActor, options.authorizedActors);
        return {
          authenticated: true,
          canMutate: allowed,
          actor: proxyActor,
          method: "proxy",
          authRequired: true,
          ...(!allowed
            ? { reason: `Proxy identity "${proxyActor}" is not in trust.authorized_actors.` }
            : {}),
        };
      }
    }

    // 4. Local loopback convenience mode (only when no explicit auth is configured)
    if (!hasExplicitAuth && loopback) {
      return {
        authenticated: true,
        canMutate: true,
        actor: process.env.USER ?? "local-operator",
        method: "loopback",
        authRequired: false,
      };
    }

    // 5. Explicit auth configured, but request is unauthenticated
    if (hasExplicitAuth) {
      return {
        authenticated: false,
        canMutate: false,
        actor: "anonymous",
        method: "none",
        authRequired: true,
        reason: "Authentication required.",
      };
    }

    // 6. Non-loopback host without auth configured -> read-only mode
    return {
      authenticated: true,
      canMutate: false,
      actor: "readonly-viewer",
      method: "none",
      authRequired: false,
      reason:
        "Interactive operator actions are disabled on non-loopback hosts without --auth-token, --trust-proxy, or GitHub OAuth.",
    };
  };

  const verifyOperatorToken = (candidate: string): boolean => {
    if (!options.authToken) return false;
    return safeEqualString(candidate.trim(), options.authToken);
  };

  const createOAuthState = (): string => {
    const now = Date.now();
    for (const [k, exp] of oauthStates.entries()) {
      if (exp < now) oauthStates.delete(k);
    }
    const state = randomBytes(16).toString("hex");
    oauthStates.set(state, now + 10 * 60 * 1000);
    return state;
  };

  const consumeOAuthState = (state: string): boolean => {
    const exp = oauthStates.get(state);
    oauthStates.delete(state);
    return typeof exp === "number" && exp >= Date.now();
  };

  const getPublicOrigin = (req: http.IncomingMessage): string => {
    if (options.githubOAuth?.publicUrl) {
      return options.githubOAuth.publicUrl.replace(/\/+$/, "");
    }
    const proto = headerValue(req, "x-forwarded-proto") || "http";
    const hostHeader = headerValue(req, "x-forwarded-host") || headerValue(req, "host") || `${options.host}:4310`;
    return `${proto}://${hostHeader}`;
  };

  return {
    loopback,
    hasExplicitAuth,
    hasTokenAuth: Boolean(options.authToken),
    hasTrustProxy: Boolean(options.trustProxy),
    hasGitHubOAuth: Boolean(options.githubOAuth),
    hasWebhookSecret: Boolean(options.webhookSecret),
    authenticate,
    verifyOperatorToken,
    signSessionCookie,
    buildCookieHeader,
    createOAuthState,
    consumeOAuthState,
    getPublicOrigin,
  };
}

export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !secret) return false;
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return safeEqualString(trimmed, expected);
}

export function verifyLinearWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !secret) return false;
  const trimmed = signatureHeader.trim().replace(/^sha256=/, "");
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqualString(trimmed, expected);
}

export function parseGitHubWebhookEvent(
  eventName: string | undefined,
  payload: Record<string, unknown>
): WebhookTriggerResult {
  const ev = (eventName ?? "").toLowerCase();
  const action = typeof payload.action === "string" ? payload.action : "";

  if (ev === "ping") {
    return { accepted: true, trigger: "none", summary: "GitHub webhook ping acknowledged" };
  }

  if (ev === "issues" && ["opened", "labeled", "reopened", "edited"].includes(action)) {
    const issue = payload.issue as Record<string, unknown> | undefined;
    const num = issue?.number;
    const issueId = typeof num === "number" ? `GH-${num}` : undefined;
    return {
      accepted: true,
      trigger: "tick",
      issueId,
      summary: `GitHub issue ${action}${issueId ? ` (${issueId})` : ""}`,
    };
  }

  if (ev === "issue_comment" && action === "created") {
    const comment = payload.comment as Record<string, unknown> | undefined;
    const body = typeof comment?.body === "string" ? comment.body : "";
    const issue = payload.issue as Record<string, unknown> | undefined;
    const num = issue?.number;
    const issueId = typeof num === "number" ? `GH-${num}` : undefined;
    if (/\/approve\b/i.test(body)) {
      return {
        accepted: true,
        trigger: "tick",
        issueId,
        summary: `GitHub /approve comment${issueId ? ` on ${issueId}` : ""}`,
      };
    }
    return { accepted: true, trigger: "none", summary: "Ignored non-triggering issue_comment" };
  }

  if (ev === "pull_request_review" && action === "submitted") {
    const review = payload.review as Record<string, unknown> | undefined;
    const state = typeof review?.state === "string" ? review.state.toLowerCase() : "";
    if (state === "approved") {
      return {
        accepted: true,
        trigger: "tick",
        summary: "GitHub PR review approved — triggering reconciliation tick",
      };
    }
    return { accepted: true, trigger: "none", summary: `Ignored PR review state (${state})` };
  }

  if (ev === "check_suite" && action === "completed") {
    const suite = payload.check_suite as Record<string, unknown> | undefined;
    if (suite?.conclusion === "success") {
      return {
        accepted: true,
        trigger: "tick",
        summary: "GitHub check_suite succeeded — triggering reconciliation tick",
      };
    }
  }

  if (ev === "push") {
    return {
      accepted: true,
      trigger: "probe",
      summary: "GitHub push received — triggering post-merge probe",
    };
  }

  return { accepted: true, trigger: "none", summary: `Ignored GitHub event ${ev || "unknown"}:${action}` };
}

export function parseLinearWebhookEvent(payload: Record<string, unknown>): WebhookTriggerResult {
  const type = typeof payload.type === "string" ? payload.type : "";
  const action = typeof payload.action === "string" ? payload.action : "";
  const data = payload.data as Record<string, unknown> | undefined;
  const identifier = typeof data?.identifier === "string" ? data.identifier : undefined;
  if (type === "Issue" && ["create", "update"].includes(action)) {
    return {
      accepted: true,
      trigger: "tick",
      issueId: identifier,
      summary: `Linear Issue ${action}${identifier ? ` (${identifier})` : ""}`,
    };
  }
  return { accepted: true, trigger: "none", summary: `Ignored Linear event ${type}:${action}` };
}
