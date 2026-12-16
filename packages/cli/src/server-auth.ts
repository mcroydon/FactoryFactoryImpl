import { createHmac, createPublicKey, createVerify, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  publicUrl?: string;
}

export interface CloudflareAccessConfig {
  /** Cloudflare Access team domain, e.g. `myteam.cloudflareaccess.com` */
  teamDomain: string;
  /** Cloudflare Access application Audience (AUD) tag */
  aud: string;
  /** Optional JWKS fetcher override (used by tests) */
  jwksFetcher?: (url: string) => Promise<{ keys: Array<Record<string, unknown>> }>;
}

export interface ServerAuthOptions {
  host: string;
  authToken?: string;
  /**
   * Pinned reverse-proxy identity provider/header:
   * `"cloudflare"` | `"tailscale"` | `"oauth2-proxy"` | `"x-forwarded-user"` | `"x-webauth-user"` | `"header:<name>"`.
   * Bare boolean `true` is rejected unless `trustProxyHeader` is explicitly provided.
   */
  trustProxy?: boolean | string;
  /** Explicit header name when pinning a custom reverse proxy header */
  trustProxyHeader?: string;
  /** Allowed proxy peer IPs or IPv4 CIDRs (defaults to loopback `["127.0.0.1", "::1"]`) */
  trustedProxies?: string[];
  /** Optional Cloudflare Access JWT verification (`Cf-Access-Jwt-Assertion` RS256 JWKS check) */
  cloudflareAccess?: CloudflareAccessConfig;
  githubOAuth?: GitHubOAuthConfig;
  authorizedActors?: string[];
  /** Optional read-only actors granted Control Plane read access without mutation rights */
  readonlyActors?: string[];
  webhookSecret?: string;
  /** Explicitly permit unauthenticated read-only access on non-loopback hosts (default: false) */
  allowAnonymousRead?: boolean;
  /** Session cookie lifetime in seconds (default: 86400 = 24h) */
  sessionTtlSeconds?: number;
  /** Optional deterministic secret for signing session cookies; defaults to derived/random secret */
  sessionSecret?: string;
  /** Optional shared persistent revocation store (e.g. StateStore) for multi-replica / post-restart logout enforcement */
  revocationStore?: {
    revoke: (jti: string, expiresAtEpochSec: number) => Promise<void>;
    isRevoked: (jti: string) => Promise<boolean>;
  };
}

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
  maxKeys?: number;
}

export interface SlidingWindowRateLimiter {
  allow: (key: string) => { allowed: boolean; retryAfterSec: number; remaining: number };
}

/**
 * Bounded in-memory per-key sliding-window rate limiter for login and webhook endpoints.
 */
export function createSlidingWindowRateLimiter(
  config: RateLimitConfig
): SlidingWindowRateLimiter {
  const maxRequests = Math.max(1, Math.floor(config.maxRequests));
  const windowMs = Math.max(1000, Math.floor(config.windowMs));
  const maxKeys = Math.max(16, config.maxKeys ?? 2000);
  const buckets = new Map<string, number[]>();

  return {
    allow(rawKey: string) {
      const key = rawKey || "unknown";
      const now = Date.now();
      const cutoff = now - windowMs;

      // Prune stale keys if approaching cap
      if (buckets.size >= maxKeys && !buckets.has(key)) {
        for (const [k, hits] of buckets.entries()) {
          if (hits.length === 0 || hits[hits.length - 1] <= cutoff) {
            buckets.delete(k);
          }
        }
        if (buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest) buckets.delete(oldest);
        }
      }

      const existing = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
      if (existing.length >= maxRequests) {
        buckets.set(key, existing);
        const retryAfterMs = Math.max(1000, existing[0] + windowMs - now);
        return {
          allowed: false,
          retryAfterSec: Math.ceil(retryAfterMs / 1000),
          remaining: 0,
        };
      }
      existing.push(now);
      buckets.set(key, existing);
      return {
        allowed: true,
        retryAfterSec: 0,
        remaining: Math.max(0, maxRequests - existing.length),
      };
    },
  };
}

export interface AuthSession {
  authenticated: boolean;
  canMutate: boolean;
  actor: string;
  method: "loopback" | "token" | "cookie" | "proxy" | "none";
  authRequired: boolean;
  reason?: string;
  /** Unix epoch seconds when a cookie session expires */
  exp?: number;
  /** Unique session identifier for cookie-backed sessions (used for per-session CSRF derivation) */
  jti?: string;
}

export interface LinearAgentSessionWebhookInfo {
  id: string;
  action: "created" | "prompted";
  promptBody?: string;
  promptContext?: string;
  actorEmail?: string;
  actorName?: string;
  teamKey?: string;
}

export interface WebhookTriggerResult {
  accepted: boolean;
  trigger: "tick" | "probe" | "approve" | "none";
  summary: string;
  issueId?: string;
  agentSession?: LinearAgentSessionWebhookInfo;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

export function normalizeRemoteIp(addr: string | undefined): string {
  if (!addr) return "";
  const trimmed = addr.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice("::ffff:".length);
  }
  return trimmed;
}

export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  const ip = normalizeRemoteIp(addr);
  return ip === "127.0.0.1" || ip === "::1";
}

export function isValidLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(hostHeader.trim());
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

export function isTrustedProxyIp(remoteAddress: string | undefined, trustedProxies: string[]): boolean {
  const ip = normalizeRemoteIp(remoteAddress);
  if (!ip) return false;
  const ipInt = ipv4ToInt(ip);

  for (const rawEntry of trustedProxies) {
    const entry = normalizeRemoteIp(rawEntry);
    if (!entry) continue;
    if (entry === ip) return true;
    if (entry.includes("/") && ipInt !== null) {
      const [base, prefixStr] = entry.split("/");
      const baseInt = ipv4ToInt(base);
      const prefix = Number(prefixStr);
      if (baseInt !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
        if ((ipInt & mask) === (baseInt & mask)) return true;
      }
    }
  }
  return false;
}

export interface ResolvedProxyConfig {
  provider: string;
  headerName: string;
}

export function resolveTrustProxyConfig(
  trustProxy?: boolean | string,
  explicitHeader?: string
): ResolvedProxyConfig | null {
  if (!trustProxy && !explicitHeader) return null;
  if (explicitHeader) {
    const clean = explicitHeader.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(clean)) {
      throw new Error(`Invalid trustProxyHeader "${explicitHeader}".`);
    }
    return {
      provider: typeof trustProxy === "string" ? trustProxy.trim().toLowerCase() : "custom",
      headerName: clean,
    };
  }
  if (trustProxy === true) {
    throw new Error(
      `--trust-proxy requires an explicit provider or header (e.g. --trust-proxy cloudflare, --trust-proxy tailscale, --trust-proxy oauth2-proxy, or --trust-proxy header:x-forwarded-user).`
    );
  }
  const mode = String(trustProxy).trim().toLowerCase();
  if (mode === "cloudflare" || mode === "cf" || mode === "cf-access") {
    return { provider: "cloudflare", headerName: "cf-access-authenticated-user-email" };
  }
  if (mode === "tailscale") {
    return { provider: "tailscale", headerName: "tailscale-user-login" };
  }
  if (mode === "oauth2-proxy" || mode === "x-forwarded-user") {
    return { provider: "oauth2-proxy", headerName: "x-forwarded-user" };
  }
  if (mode === "x-webauth-user") {
    return { provider: "webauth", headerName: "x-webauth-user" };
  }
  if (mode.startsWith("header:")) {
    const hdr = mode.slice("header:".length).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(hdr)) {
      throw new Error(`Invalid custom proxy header "${hdr}" in --trust-proxy.`);
    }
    return { provider: "custom", headerName: hdr };
  }
  throw new Error(
    `Unsupported --trust-proxy mode "${trustProxy}". Use cloudflare | tailscale | oauth2-proxy | x-webauth-user | header:<name>.`
  );
}

export function safeParseRequestUrl(reqUrl: string | undefined, host: string): URL | null {
  const safeHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  try {
    return new URL(reqUrl ?? "/", `http://${safeHost}`);
  } catch {
    return null;
  }
}

export function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function safeEqualString(a: string, b: string): boolean {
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
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Malformed percent-encoding must never crash the server
      out[k] = v;
    }
  }
  return out;
}

/**
 * Checks whether an actor identity is explicitly authorized.
 *
 * Fails CLOSED when `authorizedActors` is missing or empty, and requires an
 * exact case-insensitive match (no email local-part stripping).
 */
export function isActorAuthorized(actor: string, authorizedActors?: string[]): boolean {
  if (!authorizedActors || authorizedActors.length === 0) return false;
  const normalized = actor.trim().toLowerCase();
  if (!normalized) return false;
  return authorizedActors.some((allowed) => allowed.trim().toLowerCase() === normalized);
}

const jwksCache = new Map<string, { expiresAt: number; keys: Array<Record<string, unknown>> }>();

/**
 * Verifies a Cloudflare Access `Cf-Access-Jwt-Assertion` JWT against the team's JWKS.
 */
export async function verifyCloudflareAccessJwt(
  token: string,
  config: CloudflareAccessConfig
): Promise<{ email: string } | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [hdrB64, payB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(hdrB64, "base64url").toString("utf8")) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256" || !header.kid) return null;

    const payload = JSON.parse(Buffer.from(payB64, "base64url").toString("utf8")) as {
      email?: string;
      sub?: string;
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
    };
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (typeof payload.nbf === "number" && payload.nbf > now + 60) return null;

    const cleanDomain = config.teamDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const expectedIss = `https://${cleanDomain}`;
    if (payload.iss !== expectedIss) return null;

    const audList = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === "string"
        ? [payload.aud]
        : [];
    if (!audList.includes(config.aud)) return null;

    const certsUrl = `${expectedIss}/cdn-cgi/access/certs`;
    let cached = jwksCache.get(certsUrl);
    if (!cached || cached.expiresAt <= Date.now()) {
      const data = config.jwksFetcher
        ? await config.jwksFetcher(certsUrl)
        : ((await (await fetch(certsUrl, { signal: AbortSignal.timeout(5000) })).json()) as {
            keys?: Array<Record<string, unknown>>;
          });
      const keys = Array.isArray(data?.keys) ? data.keys : [];
      cached = { expiresAt: Date.now() + 5 * 60 * 1000, keys };
      jwksCache.set(certsUrl, cached);
    }

    const jwk = cached.keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;

    const pubKey = createPublicKey({
      key: jwk,
      format: "jwk",
    } as Parameters<typeof createPublicKey>[0]);
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${hdrB64}.${payB64}`);
    verifier.end();
    if (!verifier.verify(pubKey, Buffer.from(sigB64, "base64url"))) return null;

    const email = typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : null;
    return email ? { email } : null;
  } catch {
    return null;
  }
}

export function createServerAuthenticator(options: ServerAuthOptions) {
  const loopback = isLoopbackHost(options.host);
  const proxyConfig = resolveTrustProxyConfig(options.trustProxy, options.trustProxyHeader);
  const trustedProxies =
    options.trustedProxies && options.trustedProxies.length > 0
      ? options.trustedProxies
      : ["127.0.0.1", "::1"];
  const hasExplicitAuth = Boolean(
    options.authToken || proxyConfig || options.githubOAuth
  );
  const defaultSessionTtl = options.sessionTtlSeconds ?? 60 * 60 * 24; // 24 hours
  const sessionSecret =
    options.sessionSecret ??
    (options.authToken
      ? createHmac("sha256", options.authToken).update("ffimpl-session-v1").digest("hex")
      : options.githubOAuth?.clientSecret
        ? createHmac("sha256", options.githubOAuth.clientSecret)
            .update("ffimpl-session-v1")
            .digest("hex")
        : randomBytes(32).toString("hex"));

  const oauthStates = new Map<string, number>();
  const revokedJtis = new Map<string, number>();

  const pruneRevoked = () => {
    const now = Math.floor(Date.now() / 1000);
    for (const [jti, exp] of revokedJtis.entries()) {
      if (exp < now) revokedJtis.delete(jti);
    }
  };

  const createSessionCookie = (
    actor: string,
    method: "token" | "github-oauth",
    ttlSeconds = defaultSessionTtl
  ): { value: string; jti: string; exp: number } => {
    const jti = randomBytes(12).toString("hex");
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const payload = Buffer.from(
      JSON.stringify({ actor, method, exp, jti }),
      "utf8"
    ).toString("base64url");
    const sig = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    return { value: `${payload}.${sig}`, jti, exp };
  };

  const signSessionCookie = (
    actor: string,
    method: "token" | "github-oauth",
    ttlSeconds = defaultSessionTtl
  ): string => createSessionCookie(actor, method, ttlSeconds).value;

  const deriveCsrfToken = (sessionKey: string): string =>
    createHmac("sha256", sessionSecret).update(`ffimpl-csrf:${sessionKey}`).digest("hex").slice(0, 32);

  const verifySessionCookie = (
    token: string | undefined
  ): { actor: string; method: "token" | "github-oauth"; exp: number; jti?: string } | null => {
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
        jti?: string;
      };
      if (!parsed.actor || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      if (parsed.jti && revokedJtis.has(parsed.jti)) {
        return null;
      }
      return {
        actor: parsed.actor,
        method: parsed.method === "github-oauth" ? "github-oauth" : "token",
        exp: parsed.exp,
        jti: parsed.jti,
      };
    } catch {
      return null;
    }
  };

  const revokeSessionCookie = (req: http.IncomingMessage): void => {
    pruneRevoked();
    const cookies = parseCookies(headerValue(req, "cookie"));
    const session = verifySessionCookie(cookies.ffimpl_session);
    if (session?.jti) {
      revokedJtis.set(session.jti, session.exp);
    }
  };

  const revokeSessionCookieAsync = async (req: http.IncomingMessage): Promise<void> => {
    pruneRevoked();
    const cookies = parseCookies(headerValue(req, "cookie"));
    const session = verifySessionCookie(cookies.ffimpl_session);
    if (session?.jti) {
      revokedJtis.set(session.jti, session.exp);
      if (options.revocationStore) {
        await options.revocationStore.revoke(session.jti, session.exp).catch(() => undefined);
      }
    }
  };

  const fromTrustedProxy = (req: http.IncomingMessage): boolean =>
    Boolean(proxyConfig && isTrustedProxyIp(req.socket?.remoteAddress, trustedProxies));

  const getClientIpKey = (req: http.IncomingMessage): string => {
    if (fromTrustedProxy(req)) {
      const xff = headerValue(req, "x-forwarded-for");
      if (xff) {
        const first = normalizeRemoteIp(xff.split(",")[0]);
        if (first) return first;
      }
    }
    return normalizeRemoteIp(req.socket?.remoteAddress) || "unknown";
  };

  const isSecureRequest = (req: http.IncomingMessage): boolean => {
    const proto = fromTrustedProxy(req) ? headerValue(req, "x-forwarded-proto") ?? "" : "";
    return (
      proto.toLowerCase() === "https" ||
      Boolean(options.githubOAuth?.publicUrl?.startsWith("https://"))
    );
  };

  const buildCookieHeader = (req: http.IncomingMessage, value: string, maxAgeSeconds: number): string => {
    const secure = isSecureRequest(req);
    return [
      `ffimpl_session=${encodeURIComponent(value)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      ...(secure ? ["Secure"] : []),
    ].join("; ");
  };

  const buildOAuthStateCookieHeader = (
    req: http.IncomingMessage,
    value: string,
    maxAgeSeconds = 600
  ): string => {
    const secure = isSecureRequest(req);
    return [
      `ffimpl_oauth_state=${encodeURIComponent(value)}`,
      "Path=/auth/github",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      ...(secure ? ["Secure"] : []),
    ].join("; ");
  };

  const isLoopbackOriginAllowed = (req: http.IncomingMessage): boolean => {
    const origin = headerValue(req, "origin");
    if (!origin) return true;
    try {
      const parsed = new URL(origin);
      return isLoopbackHost(parsed.hostname);
    } catch {
      return false;
    }
  };

  const isSameOriginAllowed = (req: http.IncomingMessage): boolean => {
    const origin = headerValue(req, "origin");
    if (!origin) return true;
    try {
      const parsedOrigin = new URL(origin);
      const expected = new URL(getPublicOrigin(req));
      if (parsedOrigin.origin === expected.origin) return true;
      const hostHeader = headerValue(req, "host");
      if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const isDisallowedFormContentType = (req: http.IncomingMessage): boolean => {
    const ct = (headerValue(req, "content-type") ?? "").toLowerCase();
    if (!ct) return false;
    return (
      ct.startsWith("application/x-www-form-urlencoded") ||
      ct.startsWith("text/plain") ||
      ct.startsWith("multipart/form-data")
    );
  };

  const buildProxySession = (proxyActor: string): AuthSession => {
    const canMutate = isActorAuthorized(proxyActor, options.authorizedActors);
    const canRead = canMutate || isActorAuthorized(proxyActor, options.readonlyActors);
    if (!canRead) {
      return {
        authenticated: false,
        canMutate: false,
        actor: proxyActor,
        method: "proxy",
        authRequired: true,
        reason: `Proxy identity "${proxyActor}" is not in trust.authorized_actors or trust.readonly_actors.`,
      };
    }
    return {
      authenticated: true,
      canMutate,
      actor: proxyActor,
      method: "proxy",
      authRequired: true,
      ...(!canMutate
        ? { reason: `Proxy identity "${proxyActor}" has read-only access (not in trust.authorized_actors).` }
        : {}),
    };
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
      if (session.method === "token") {
        return {
          authenticated: true,
          canMutate: true,
          actor: session.actor,
          method: "cookie",
          authRequired: hasExplicitAuth,
          exp: session.exp,
          jti: session.jti,
        };
      }
      const canMutate = isActorAuthorized(session.actor, options.authorizedActors);
      const canRead = canMutate || isActorAuthorized(session.actor, options.readonlyActors);
      if (!canRead) {
        return {
          authenticated: false,
          canMutate: false,
          actor: session.actor,
          method: "cookie",
          authRequired: true,
          reason: `User "${session.actor}" is not listed in trust.authorized_actors or trust.readonly_actors.`,
        };
      }
      return {
        authenticated: true,
        canMutate,
        actor: session.actor,
        method: "cookie",
        authRequired: hasExplicitAuth,
        exp: session.exp,
        jti: session.jti,
        ...(!canMutate
          ? { reason: `User "${session.actor}" has read-only access (not in trust.authorized_actors).` }
          : {}),
      };
    }

    // 3. Trusted reverse-proxy header (pinned single provider + trusted proxy peer IP check)
    // Note: When `cloudflareAccess` JWT verification is configured, require async `authenticateRequest()`.
    if (proxyConfig && !(proxyConfig.provider === "cloudflare" && options.cloudflareAccess)) {
      if (isTrustedProxyIp(req.socket?.remoteAddress, trustedProxies)) {
        const proxyActor = headerValue(req, proxyConfig.headerName);
        if (proxyActor) {
          return buildProxySession(proxyActor);
        }
      }
    }

    // 4. Local loopback convenience mode (only when no explicit auth is configured)
    // Guard against DNS rebinding via Host header & peer socket IP checks.
    if (!hasExplicitAuth && loopback) {
      const hostHeader = headerValue(req, "host");
      if (!isValidLoopbackHostHeader(hostHeader)) {
        return {
          authenticated: false,
          canMutate: false,
          actor: "anonymous",
          method: "none",
          authRequired: true,
          reason: `Rejected non-loopback Host header "${hostHeader ?? ""}" (DNS rebinding protection).`,
        };
      }
      if (req.socket?.remoteAddress && !isLoopbackRemoteAddress(req.socket.remoteAddress)) {
        return {
          authenticated: false,
          canMutate: false,
          actor: "anonymous",
          method: "none",
          authRequired: true,
          reason: `Rejected non-loopback client address "${req.socket.remoteAddress}".`,
        };
      }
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

    // 6. Non-loopback host without auth configured -> fail closed unless explicitly opted in
    if (options.allowAnonymousRead) {
      return {
        authenticated: true,
        canMutate: false,
        actor: "readonly-viewer",
        method: "none",
        authRequired: false,
        reason:
          "Interactive operator actions are disabled on non-loopback hosts without --auth-token, --trust-proxy, or GitHub OAuth.",
      };
    }

    return {
      authenticated: false,
      canMutate: false,
      actor: "anonymous",
      method: "none",
      authRequired: true,
      reason:
        "Authentication required on non-loopback host. Configure --auth-token, --trust-proxy, or GitHub OAuth (or pass --allow-anonymous-read for read-only access).",
    };
  };

  /**
   * Async authentication entrypoint supporting cryptographic Cloudflare Access JWT verification
   * (`Cf-Access-Jwt-Assertion`) in addition to all synchronous auth methods.
   */
  const authenticateRequest = async (req: http.IncomingMessage): Promise<AuthSession> => {
    const syncSession = authenticate(req);
    if (syncSession.authenticated) {
      if (syncSession.method === "cookie" && syncSession.jti && options.revocationStore) {
        const revoked = await options.revocationStore.isRevoked(syncSession.jti).catch(() => false);
        if (revoked) {
          revokedJtis.set(syncSession.jti, syncSession.exp ?? Math.floor(Date.now() / 1000) + 3600);
          return {
            authenticated: false,
            canMutate: false,
            actor: "anonymous",
            method: "none",
            authRequired: true,
            reason: "Session has been revoked.",
          };
        }
      }
      return syncSession;
    }

    if (
      proxyConfig?.provider === "cloudflare" &&
      options.cloudflareAccess &&
      isTrustedProxyIp(req.socket?.remoteAddress, trustedProxies)
    ) {
      const jwt = headerValue(req, "cf-access-jwt-assertion");
      if (jwt) {
        const verified = await verifyCloudflareAccessJwt(jwt, options.cloudflareAccess);
        if (verified?.email) {
          return buildProxySession(verified.email);
        }
      }
    }

    return syncSession;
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
    if (oauthStates.size >= 1000) {
      const oldestKey = oauthStates.keys().next().value;
      if (oldestKey) oauthStates.delete(oldestKey);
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

  const verifyAndConsumeOAuthState = (req: http.IncomingMessage, state: string): boolean => {
    if (!state) return false;
    const cookies = parseCookies(headerValue(req, "cookie"));
    const cookieState = cookies.ffimpl_oauth_state;
    if (!cookieState || !safeEqualString(state, cookieState)) {
      oauthStates.delete(state);
      return false;
    }
    return consumeOAuthState(state);
  };

  const getPublicOrigin = (req: http.IncomingMessage): string => {
    if (options.githubOAuth?.publicUrl) {
      return options.githubOAuth.publicUrl.replace(/\/+$/, "");
    }
    const trusted = fromTrustedProxy(req);
    const proto = (trusted ? headerValue(req, "x-forwarded-proto") : undefined) || "http";
    const hostHeader =
      (trusted ? headerValue(req, "x-forwarded-host") : undefined) ||
      headerValue(req, "host") ||
      `${options.host}:4310`;
    return `${proto}://${hostHeader}`;
  };

  return {
    loopback,
    hasExplicitAuth,
    hasTokenAuth: Boolean(options.authToken),
    hasTrustProxy: Boolean(proxyConfig),
    trustProxyProvider: proxyConfig?.provider ?? null,
    hasGitHubOAuth: Boolean(options.githubOAuth),
    hasWebhookSecret: Boolean(options.webhookSecret),
    sessionTtlSeconds: defaultSessionTtl,
    authenticate,
    authenticateRequest,
    isLoopbackOriginAllowed,
    isSameOriginAllowed,
    isDisallowedFormContentType,
    verifyOperatorToken,
    createSessionCookie,
    signSessionCookie,
    deriveCsrfToken,
    revokeSessionCookie,
    revokeSessionCookieAsync,
    getClientIpKey,
    buildCookieHeader,
    buildOAuthStateCookieHeader,
    createOAuthState,
    consumeOAuthState,
    verifyAndConsumeOAuthState,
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

function hasStandaloneApproveCommand(text: string): boolean {
  // Strip fenced code blocks, inline code, and Markdown blockquotes before matching `/approve`
  const stripped = text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`]*`/g, "")
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(">"))
    .join("\n");
  return /(?:^|\s)\/approve(?:\s|$)/i.test(stripped);
}

export function parseLinearWebhookEvent(payload: Record<string, unknown>): WebhookTriggerResult {
  const type = typeof payload.type === "string" ? payload.type : "";
  const action = typeof payload.action === "string" ? payload.action : "";

  if (type === "AgentSessionEvent" && (action === "created" || action === "prompted")) {
    const session = (payload.agentSession ?? payload.data) as Record<string, unknown> | undefined;
    const sessionId = typeof session?.id === "string" ? session.id.trim() : "";
    const issueObj = session?.issue as Record<string, unknown> | undefined;
    const identifier = typeof issueObj?.identifier === "string" ? issueObj.identifier.trim() : undefined;
    const teamObj = issueObj?.team as Record<string, unknown> | undefined;
    const teamKey = typeof teamObj?.key === "string" ? teamObj.key.trim() : undefined;
    const activity = payload.agentActivity as Record<string, unknown> | undefined;
    const activityContent = activity?.content as Record<string, unknown> | undefined;
    const rawBody =
      typeof activity?.body === "string"
        ? activity.body
        : typeof activityContent?.body === "string"
          ? activityContent.body
          : undefined;
    const promptBody = rawBody?.trim() || undefined;
    const promptContext = typeof payload.promptContext === "string" ? payload.promptContext : undefined;

    const actorObj = (activity?.user ?? session?.creator) as Record<string, unknown> | undefined;
    const actorEmail = typeof actorObj?.email === "string" ? actorObj.email.trim() : undefined;
    const actorName =
      typeof actorObj?.displayName === "string"
        ? actorObj.displayName.trim()
        : typeof actorObj?.name === "string"
          ? actorObj.name.trim()
          : undefined;

    if (!sessionId) {
      return { accepted: true, trigger: "none", summary: "Ignored AgentSessionEvent without session id" };
    }

    const agentSession: LinearAgentSessionWebhookInfo = {
      id: sessionId,
      action,
      ...(promptBody ? { promptBody } : {}),
      ...(promptContext ? { promptContext } : {}),
      ...(actorEmail ? { actorEmail } : {}),
      ...(actorName ? { actorName } : {}),
      ...(teamKey ? { teamKey } : {}),
    };

    if (action === "prompted" && promptBody && hasStandaloneApproveCommand(promptBody)) {
      return {
        accepted: true,
        trigger: "approve",
        issueId: identifier,
        agentSession,
        summary: `Linear AgentSession /approve${identifier ? ` (${identifier})` : ""}`,
      };
    }

    return {
      accepted: true,
      trigger: "tick",
      issueId: identifier,
      agentSession,
      summary: `Linear AgentSession ${action}${identifier ? ` (${identifier})` : ""}`,
    };
  }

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
