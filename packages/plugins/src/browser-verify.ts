import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  GateArtifact,
  GateInput,
  GatePlugin,
  GateResult,
  PluginContext,
  redactSecrets,
  scrubHostEnv,
} from "@ffimpl/core";

const execFileAsync = promisify(execFile);

export interface BrowserVerifyManifest {
  issueId: string;
  gateId: string;
  attempt: number;
  baseUrl: string;
  viewport: string;
  engine: "capture-command" | "playwright" | "chromium" | "http-fallback";
  passed: boolean;
  summary: string;
  capturedAt: string;
  artifacts: GateArtifact[];
}

interface RawCaptureRecord {
  route: string;
  file?: string;
  label?: string;
  mimeType?: string;
  httpStatus?: number;
  consoleErrors?: number;
  errorMessages?: string[];
  pixelDiffRatio?: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_ARTIFACT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".json"]);

export function sanitizeVisualIssueId(issueId: string): string {
  return issueId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "unknown";
}

export function validateBrowserVerifyUrl(rawUrl: string, allowExternalUrl = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid browser-verify URL "${rawUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Security violation: browser-verify URL must use http:// or https:// (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Security violation: browser-verify URL must not embed credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowExternalUrl && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Security violation: browser-verify refuses non-loopback host "${host}" by default (SSRF protection). Set \`allow_external_url: true\` to override explicitly.`
    );
  }
  return parsed;
}

export function sanitizeVisualRoute(route: string): string {
  const trimmed = route.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid browser-verify route: "${route}"`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    throw new Error(`Security violation: browser-verify route must be a relative path, not an absolute URL ("${route}").`);
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function routeToSlug(route: string): string {
  const clean = route.replace(/^\/+|\/+$/g, "");
  if (!clean) return "home";
  return clean
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 64) || "route";
}

export function computeBufferDiffRatio(a: Buffer, b: Buffer): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.equals(b)) return 0;
  const maxLen = Math.max(a.length, b.length);
  const minLen = Math.min(a.length, b.length);
  let diff = maxLen - minLen;
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] !== b[i]) diff += 1;
  }
  return Number((diff / maxLen).toFixed(4));
}

async function waitForReadyUrl(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.status < 500) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`browser-verify server did not become ready at ${url} within ${timeoutMs}ms (${lastErr})`);
}

async function detectChromiumBin(): Promise<string | null> {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "chromium",
    "chromium-browser",
    "google-chrome",
  ].filter((c): c is string => Boolean(c));

  for (const bin of candidates) {
    if (bin.startsWith("/")) {
      if (existsSync(bin)) return bin;
      continue;
    }
    try {
      await execFileAsync("which", [bin], { timeout: 2_000 });
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  return "application/json";
}

async function resolveConfinedArtifactFile(artifactsDir: string, fileRef: string): Promise<string> {
  const rootReal = await fs.realpath(artifactsDir);
  const candidate = path.isAbsolute(fileRef) ? path.resolve(fileRef) : path.resolve(artifactsDir, fileRef);
  const ext = path.extname(candidate).toLowerCase();
  if (!ALLOWED_ARTIFACT_EXTS.has(ext)) {
    throw new Error(`Security violation: disallowed visual artifact extension "${ext}"`);
  }
  const st = await fs.lstat(candidate);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Security violation: visual artifact "${fileRef}" must be a regular non-symlink file.`);
  }
  const candReal = await fs.realpath(candidate);
  const rel = path.relative(rootReal, candReal);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Security violation: visual artifact "${fileRef}" escapes artifacts directory.`);
  }
  return rel.split(path.sep).join("/");
}

/**
 * Visual / Browser-Preview Verification Gate (`plugin: "browser-verify"`).
 *
 * Inspired by Linear Code's live preview visual checks: optionally starts the repo's
 * dev server, visits configured routes in headless Chromium/Playwright (or a custom
 * `capture_command`), checks HTTP statuses & console errors, saves PNG screenshots
 * and a manifest under `.factory/artifacts/<issueId>/browser-verify/`, and returns
 * structured `GateArtifact[]` for `ffimpl ui` and GitHub PR summaries.
 */
export class BrowserVerifyGatePlugin implements GatePlugin {
  readonly name = "browser-verify";

  async evaluate(input: GateInput, ctx: PluginContext): Promise<GateResult> {
    const cfg = input.config as Record<string, unknown>;
    const allowExternal = cfg.allow_external_url === true;
    const rawBaseUrl =
      (typeof cfg.url === "string" && cfg.url.trim()) ||
      (typeof cfg.ready_url === "string" && cfg.ready_url.trim()) ||
      ctx.twinEnv?.PREVIEW_URL ||
      ctx.twinEnv?.APP_URL ||
      "http://127.0.0.1:4173";

    const baseUrl = validateBrowserVerifyUrl(rawBaseUrl, allowExternal);
    const readyUrl =
      typeof cfg.ready_url === "string" && cfg.ready_url.trim()
        ? validateBrowserVerifyUrl(cfg.ready_url.trim(), allowExternal).toString()
        : baseUrl.toString();

    const rawRoutes = Array.isArray(cfg.routes) && cfg.routes.length > 0
      ? cfg.routes.map((r) => sanitizeVisualRoute(String(r)))
      : ["/"];

    const vpObj = (cfg.viewport && typeof cfg.viewport === "object" ? cfg.viewport : {}) as {
      width?: number;
      height?: number;
    };
    const width = typeof vpObj.width === "number" && vpObj.width >= 320 ? Math.floor(vpObj.width) : 1280;
    const height = typeof vpObj.height === "number" && vpObj.height >= 240 ? Math.floor(vpObj.height) : 800;
    const viewportLabel = `${width}x${height}`;

    const failOnConsoleError = cfg.fail_on_console_error !== false;
    const failOnHttpError = cfg.fail_on_http_error !== false;
    const maxPixelDiffRatio =
      typeof cfg.max_pixel_diff_ratio === "number" && Number.isFinite(cfg.max_pixel_diff_ratio)
        ? cfg.max_pixel_diff_ratio
        : undefined;
    const requireBrowser = cfg.require_browser === true;
    const startupTimeoutMs =
      typeof cfg.startup_timeout_ms === "number" && cfg.startup_timeout_ms > 0
        ? cfg.startup_timeout_ms
        : 15_000;

    const issueSlug = sanitizeVisualIssueId(input.issue.id);
    const artifactsDir = path.join(ctx.baseDir, ".factory", "artifacts", issueSlug, "browser-verify");
    await fs.mkdir(artifactsDir, { recursive: true });
    const baselinesDir = path.join(ctx.baseDir, ".factory", "baselines");

    const baseEnv = {
      ...scrubHostEnv(process.env),
      ...(ctx.twinEnv ?? {}),
      FACTORY_ISSUE_ID: input.issue.id,
      FACTORY_BRANCH: input.workspace.branch,
      FFIMPL_VERIFY_URL: baseUrl.toString(),
      FFIMPL_VERIFY_ROUTES: JSON.stringify(rawRoutes),
      FFIMPL_ARTIFACTS_DIR: artifactsDir,
      FFIMPL_VIEWPORT: viewportLabel,
      FFIMPL_ISSUE_ID: input.issue.id,
    };

    let devServer: ChildProcess | null = null;
    try {
      if (typeof cfg.start_command === "string" && cfg.start_command.trim()) {
        devServer = spawn("sh", ["-c", cfg.start_command.trim()], {
          cwd: input.workspace.path,
          env: baseEnv,
          stdio: "ignore",
          detached: true,
        });
        await waitForReadyUrl(readyUrl, startupTimeoutMs);
      }

      let engine: BrowserVerifyManifest["engine"] = "http-fallback";
      let captures: RawCaptureRecord[] = [];

      if (typeof cfg.capture_command === "string" && cfg.capture_command.trim()) {
        engine = "capture-command";
        const { stdout } = await execFileAsync("sh", ["-c", cfg.capture_command.trim()], {
          cwd: input.workspace.path,
          env: baseEnv,
          timeout: 60_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        const trimmed = stdout.trim();
        const jsonStart = trimmed.indexOf("{");
        if (jsonStart < 0) {
          throw new Error("browser-verify capture_command did not output JSON `{ captures: [...] }`.");
        }
        const parsed = JSON.parse(trimmed.slice(jsonStart)) as { captures?: RawCaptureRecord[] };
        captures = Array.isArray(parsed.captures) ? parsed.captures : [];
      } else {
        // Attempt dynamic Playwright import (no hard npm dependency required)
        type PlaywrightLike = {
          chromium?: { launch: (opts: { headless: boolean }) => Promise<unknown> };
        };
        let pw: PlaywrightLike | null = null;
        for (const modName of ["playwright", "playwright-core"]) {
          try {
            const loaded = (await import(modName)) as PlaywrightLike;
            if (loaded?.chromium) {
              pw = loaded;
              break;
            }
          } catch {
            // optional dependency not installed
          }
        }

        if (pw && pw.chromium) {
          engine = "playwright";
          const browser = (await pw.chromium.launch({ headless: true })) as {
            newPage: (opts: { viewport: { width: number; height: number } }) => Promise<{
              on: (ev: string, cb: (arg: unknown) => void) => void;
              goto: (url: string, opts: { waitUntil: string; timeout: number }) => Promise<{ status: () => number } | null>;
              screenshot: (opts: { path: string; fullPage: boolean }) => Promise<void>;
              close: () => Promise<void>;
            }>;
            close: () => Promise<void>;
          };
          try {
            for (const route of rawRoutes) {
              const routeUrl = new URL(route, baseUrl).toString();
              const page = await browser.newPage({ viewport: { width, height } });
              const errorMessages: string[] = [];
              page.on("console", (msg: unknown) => {
                const m = msg as { type?: () => string; text?: () => string };
                if (m.type?.() === "error") {
                  errorMessages.push(redactSecrets(m.text?.() ?? "console.error"));
                }
              });
              page.on("pageerror", (err: unknown) => {
                errorMessages.push(redactSecrets(err instanceof Error ? err.message : String(err)));
              });
              const resp = await page.goto(routeUrl, { waitUntil: "networkidle", timeout: 20_000 });
              const slug = routeToSlug(route);
              const fileName = `${slug}-a${input.attempt}.png`;
              const fullFile = path.join(artifactsDir, fileName);
              await page.screenshot({ path: fullFile, fullPage: true });
              await page.close();

              let pixelDiffRatio: number | undefined;
              const baselineFile = path.join(baselinesDir, `${slug}.png`);
              if (existsSync(baselineFile)) {
                const [curBuf, baseBuf] = await Promise.all([fs.readFile(fullFile), fs.readFile(baselineFile)]);
                pixelDiffRatio = computeBufferDiffRatio(curBuf, baseBuf);
              }
              captures.push({
                route,
                file: fileName,
                mimeType: "image/png",
                httpStatus: resp?.status() ?? 200,
                consoleErrors: errorMessages.length,
                errorMessages,
                pixelDiffRatio,
              });
            }
          } finally {
            await browser.close();
          }
        } else {
          const chromeBin = await detectChromiumBin();
          if (chromeBin) {
            engine = "chromium";
            for (const route of rawRoutes) {
              const routeUrl = new URL(route, baseUrl).toString();
              const slug = routeToSlug(route);
              const fileName = `${slug}-a${input.attempt}.png`;
              const fullFile = path.join(artifactsDir, fileName);
              let httpStatus = 0;
              try {
                const res = await fetch(routeUrl, { signal: AbortSignal.timeout(10_000) });
                httpStatus = res.status;
              } catch {
                httpStatus = 599;
              }
              await execFileAsync(
                chromeBin,
                [
                  "--headless",
                  "--disable-gpu",
                  "--no-first-run",
                  `--window-size=${width},${height}`,
                  `--screenshot=${fullFile}`,
                  routeUrl,
                ],
                { env: baseEnv, timeout: 25_000 }
              );
              let pixelDiffRatio: number | undefined;
              const baselineFile = path.join(baselinesDir, `${slug}.png`);
              if (existsSync(baselineFile) && existsSync(fullFile)) {
                const [curBuf, baseBuf] = await Promise.all([fs.readFile(fullFile), fs.readFile(baselineFile)]);
                pixelDiffRatio = computeBufferDiffRatio(curBuf, baseBuf);
              }
              captures.push({
                route,
                file: fileName,
                mimeType: "image/png",
                httpStatus,
                consoleErrors: 0,
                pixelDiffRatio,
              });
            }
          } else if (requireBrowser) {
            return {
              passed: false,
              reason: "browser-verify requires Playwright or headless Chromium (neither detected; install `playwright` or set `capture_command`).",
              metrics: { engine: "none", routesChecked: 0 },
            };
          } else {
            engine = "http-fallback";
            for (const route of rawRoutes) {
              const routeUrl = new URL(route, baseUrl).toString();
              const slug = routeToSlug(route);
              let httpStatus = 0;
              const errorMessages: string[] = [];
              try {
                const res = await fetch(routeUrl, { signal: AbortSignal.timeout(10_000) });
                httpStatus = res.status;
              } catch (err) {
                httpStatus = 599;
                errorMessages.push(err instanceof Error ? err.message : String(err));
              }
              const reportFile = `${slug}-a${input.attempt}.json`;
              await fs.writeFile(
                path.join(artifactsDir, reportFile),
                JSON.stringify({ route, url: routeUrl, httpStatus, viewport: viewportLabel, errors: errorMessages }, null, 2) + "\n",
                "utf8"
              );
              captures.push({
                route,
                file: reportFile,
                mimeType: "application/json",
                httpStatus,
                consoleErrors: errorMessages.length,
                errorMessages,
              });
            }
          }
        }
      }

      // Normalize & validate all captured artifacts, compute failures
      const capturedAt = new Date().toISOString();
      const artifacts: GateArtifact[] = [];
      const failures: string[] = [];
      let totalConsoleErrors = 0;

      for (const cap of captures) {
        const route = sanitizeVisualRoute(cap.route || "/");
        const status = typeof cap.httpStatus === "number" ? cap.httpStatus : 200;
        const consoleErrors = typeof cap.consoleErrors === "number" ? Math.max(0, cap.consoleErrors) : 0;
        totalConsoleErrors += consoleErrors;

        if (failOnHttpError && (status < 200 || status >= 400)) {
          failures.push(`Route ${route} returned HTTP ${status}`);
        }
        if (failOnConsoleError && consoleErrors > 0) {
          const sample = cap.errorMessages?.slice(0, 2).join("; ");
          failures.push(`Route ${route} emitted ${consoleErrors} console/page error(s)${sample ? `: ${sample}` : ""}`);
        }
        if (
          maxPixelDiffRatio !== undefined &&
          typeof cap.pixelDiffRatio === "number" &&
          cap.pixelDiffRatio > maxPixelDiffRatio
        ) {
          failures.push(
            `Route ${route} visual diff ${(cap.pixelDiffRatio * 100).toFixed(1)}% exceeded max ${(maxPixelDiffRatio * 100).toFixed(1)}%`
          );
        }

        if (cap.file) {
          const safeRel = await resolveConfinedArtifactFile(artifactsDir, cap.file);
          const mimeType = cap.mimeType ?? guessMimeType(safeRel);
          artifacts.push({
            kind: mimeType.startsWith("image/") ? "screenshot" : "report",
            label: cap.label ?? `${route} (${viewportLabel})`,
            path: safeRel,
            mimeType,
            route,
            viewport: viewportLabel,
            httpStatus: status,
            consoleErrors,
            ...(typeof cap.pixelDiffRatio === "number" ? { pixelDiffRatio: cap.pixelDiffRatio } : {}),
            capturedAt,
          });
        }
      }

      const passed = failures.length === 0;
      const summary = passed
        ? `Verified ${captures.length} route(s) via ${engine} (${viewportLabel}, ${artifacts.filter((a) => a.kind === "screenshot").length} screenshot(s), 0 errors)`
        : `Visual verification failed: ${failures.join("; ")}`;

      const manifest: BrowserVerifyManifest = {
        issueId: input.issue.id,
        gateId: input.gateId,
        attempt: input.attempt,
        baseUrl: baseUrl.toString(),
        viewport: viewportLabel,
        engine,
        passed,
        summary,
        capturedAt,
        artifacts,
      };
      await fs.writeFile(
        path.join(artifactsDir, "manifest.json"),
        JSON.stringify(manifest, null, 2) + "\n",
        "utf8"
      );

      return {
        passed,
        reason: summary,
        details: failures.length > 0 ? failures.join("\n") : `Manifest saved under .factory/artifacts/${issueSlug}/browser-verify/manifest.json`,
        metrics: {
          engine,
          routesChecked: captures.length,
          screenshots: artifacts.filter((a) => a.kind === "screenshot").length,
          consoleErrors: totalConsoleErrors,
          viewport: viewportLabel,
        },
        artifacts,
      };
    } finally {
      if (devServer?.pid) {
        try {
          process.kill(-devServer.pid, "SIGTERM");
        } catch {
          try {
            devServer.kill("SIGTERM");
          } catch {
            // already exited
          }
        }
      }
    }
  }
}
