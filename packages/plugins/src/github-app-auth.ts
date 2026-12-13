import { createSign } from "node:crypto";
import { promises as fs } from "node:fs";

export interface GitHubAppAuthConfig {
  appId: string;
  installationId: string;
  privateKeyPem: string;
  apiBase?: string;
}

interface CachedInstallationToken {
  cacheKey: string;
  token: string;
  expiresAtMs: number;
}

let cachedToken: CachedInstallationToken | null = null;

export function clearGitHubAppTokenCache(): void {
  cachedToken = null;
}

/**
 * Signs a short-lived RS256 GitHub App JWT (valid up to 10 minutes per GitHub spec)
 * using Node's built-in `node:crypto` with zero external JWT libraries.
 */
export function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: appId,
    }),
    "utf8"
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString("base64url");
  return `${signingInput}.${signature}`;
}

/**
 * Exchanges a GitHub App RS256 JWT for a short-lived (~1h) installation access token
 * and caches it in memory until 5 minutes before expiration.
 */
export async function resolveGitHubAppInstallationToken(
  explicit?: GitHubAppAuthConfig
): Promise<string | undefined> {
  const appId = explicit?.appId ?? process.env.GITHUB_APP_ID;
  const installationId = explicit?.installationId ?? process.env.GITHUB_APP_INSTALLATION_ID;
  if (!appId || !installationId) return undefined;

  let privateKeyPem = explicit?.privateKeyPem ?? process.env.GITHUB_APP_PRIVATE_KEY;
  if (!privateKeyPem && process.env.GITHUB_APP_PRIVATE_KEY_PATH) {
    privateKeyPem = await fs.readFile(process.env.GITHUB_APP_PRIVATE_KEY_PATH, "utf8");
  }
  if (!privateKeyPem) return undefined;
  // Support escaped `\n` in single-line env vars (common in Fly/Railway/Docker secrets)
  const normalizedPem = privateKeyPem.includes("\\n")
    ? privateKeyPem.replace(/\\n/g, "\n")
    : privateKeyPem;

  const apiBase = (explicit?.apiBase ?? process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const cacheKey = `${apiBase}:${appId}:${installationId}`;

  if (cachedToken && cachedToken.cacheKey === cacheKey && cachedToken.expiresAtMs - Date.now() > 5 * 60 * 1000) {
    return cachedToken.token;
  }

  const jwt = createGitHubAppJwt(appId, normalizedPem);
  const res = await fetch(`${apiBase}/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: "application/vnd.github+json",
      "user-agent": "ffimpl-github-app",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub App installation token exchange failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { token?: string; expires_at?: string };
  if (!data.token) {
    throw new Error("GitHub App installation token response did not include `token`.");
  }
  const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 55 * 60 * 1000;
  cachedToken = {
    cacheKey,
    token: data.token,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 55 * 60 * 1000,
  };
  return cachedToken.token;
}
