import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { defineFactory, MemoryStateStore, type WorkerPlugin } from "@ffimpl/core";
import { createDefaultPluginRegistry } from "@ffimpl/plugins";
import { parseUnifiedDiff, resolveIssueDiff } from "../git-diff.js";
import { createMultiFactoryUiApp } from "../multi-server.js";
import { loadOfsDirectory } from "../ofs-loader.js";
import {
  createServerAuthenticator,
  isActorAuthorized,
  parseGitHubWebhookEvent,
  parseLinearWebhookEvent,
  verifyCloudflareAccessJwt,
  verifyGitHubWebhookSignature,
  verifyLinearWebhookSignature,
} from "../server-auth.js";
import { createFactoryUiApp } from "../ui-server.js";

function makeMockReq(opts: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  remoteAddress?: string;
}) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const req = {
    method: opts.method ?? "GET",
    url: opts.url,
    socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
    headers: Object.fromEntries(
      Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    ),
    on(ev: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
      if (ev === "end") {
        queueMicrotask(() => {
          if (opts.body !== undefined) {
            for (const cb of listeners.get("data") ?? []) cb(Buffer.from(opts.body, "utf8"));
          }
          for (const cb of listeners.get("end") ?? []) cb();
        });
      }
      return req;
    },
  };
  return req as unknown as import("node:http").IncomingMessage;
}

function makeMockRes() {
  let status = 200;
  let headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  let ended = false;
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
      }
      return res;
    },
    write(chunk: Buffer | string) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      }
      ended = true;
    },
  };
  return {
    res: res as unknown as import("node:http").ServerResponse,
    getStatus: () => status,
    getHeaders: () => headers,
    getText: () => Buffer.concat(chunks).toString("utf8"),
    getJson: () => JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
    isEnded: () => ended,
  };
}

describe("@ffimpl/cli (v0.3.0 Control Plane Server, Auth, Webhooks & Diff API)", () => {
  it("enforces token, pinned proxy RBAC (trust.authorized_actors), and HMAC webhook signatures", () => {
    const auth = createServerAuthenticator({
      host: "0.0.0.0",
      authToken: "top-secret-token",
      trustProxy: "cloudflare",
      trustedProxies: ["127.0.0.1", "10.0.0.0/8"],
      authorizedActors: ["alice@example.com"],
    });

    // Unauthenticated request rejected
    const anon = auth.authenticate(makeMockReq({ url: "/api/snapshot" }));
    assert.equal(anon.authenticated, false);
    assert.equal(anon.canMutate, false);

    // Bearer token accepted
    const bearer = auth.authenticate(
      makeMockReq({ url: "/api/snapshot", headers: { authorization: "Bearer top-secret-token" } })
    );
    assert.equal(bearer.authenticated, true);
    assert.equal(bearer.canMutate, true);
    assert.equal(bearer.method, "token");

    // Cloudflare Access proxy header matched against exact authorized_actors from trusted proxy IP
    const cfAllowed = auth.authenticate(
      makeMockReq({
        url: "/api/snapshot",
        remoteAddress: "10.1.2.3",
        headers: { "cf-access-authenticated-user-email": "alice@example.com" },
      })
    );
    assert.equal(cfAllowed.authenticated, true);
    assert.equal(cfAllowed.canMutate, true);

    const cfDenied = auth.authenticate(
      makeMockReq({
        url: "/api/snapshot",
        remoteAddress: "10.1.2.3",
        headers: { "cf-access-authenticated-user-email": "mallory@example.com" },
      })
    );
    assert.equal(cfDenied.authenticated, false);
    assert.equal(cfDenied.canMutate, false);

    // HMAC-SHA256 webhook signature verification
    const raw = Buffer.from(JSON.stringify({ action: "opened", issue: { number: 42 } }), "utf8");
    const validGhSig = `sha256=${createHmac("sha256", "whsec").update(raw).digest("hex")}`;
    assert.equal(verifyGitHubWebhookSignature(raw, validGhSig, "whsec"), true);
    assert.equal(verifyGitHubWebhookSignature(raw, "sha256=deadbeef", "whsec"), false);

    const validLinSig = createHmac("sha256", "whsec").update(raw).digest("hex");
    assert.equal(verifyLinearWebhookSignature(raw, validLinSig, "whsec"), true);
    assert.equal(verifyLinearWebhookSignature(raw, "wrong", "whsec"), false);

    // Webhook event parsing
    const issueEv = parseGitHubWebhookEvent("issues", { action: "opened", issue: { number: 42 } });
    assert.equal(issueEv.trigger, "tick");
    assert.equal(issueEv.issueId, "GH-42");

    const approveEv = parseGitHubWebhookEvent("issue_comment", {
      action: "created",
      issue: { number: 42 },
      comment: { body: "LGTM /approve" },
    });
    assert.equal(approveEv.trigger, "tick");
    assert.equal(approveEv.issueId, "GH-42");

    const pushEv = parseGitHubWebhookEvent("push", {});
    assert.equal(pushEv.trigger, "probe");
  });

  it("parses unified diffs and resolves real commit diffs from git repos", async () => {
    const sample = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "index 111..222 100644",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -1,2 +1,3 @@",
      " export const a = 1;",
      "-export const b = 2;",
      "+export const b = 3;",
      "+export const c = 4;",
    ].join("\n");
    const parsed = parseUnifiedDiff(sample);
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0].path, "src/foo.ts");
    assert.equal(parsed.files[0].status, "modified");
    assert.equal(parsed.totalAdditions, 2);
    assert.equal(parsed.totalDeletions, 1);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-diff-test-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: tmp });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });
      await fs.writeFile(path.join(tmp, "app.txt"), "v1\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: tmp });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: tmp });

      await fs.writeFile(path.join(tmp, "app.txt"), "v2\nadded line\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: tmp });
      execFileSync("git", ["commit", "-m", "feat: implement ISS-7"], { cwd: tmp });
      const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf8" }).trim();

      const cfg = defineFactory({
        name: "diff-test",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "." },
        workers: { w: { plugin: "shell", command: "true" } },
        gates: {},
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [{ stage: "work", worker: "w" }],
      });

      const resolved = await resolveIssueDiff({
        config: cfg,
        baseDir: tmp,
        dataDir: path.join(tmp, ".factory"),
        issueId: "ISS-7",
        commitSha: sha,
      });
      assert.equal(resolved.source, "commit");
      assert.equal(resolved.files.length, 1);
      assert.equal(resolved.files[0].path, "app.txt");
      assert.equal(resolved.totalAdditions, 2);
      assert.equal(resolved.totalDeletions, 1);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("serves React UI assets, authenticates via login cookie, creates & ticks an issue, resolves diff, and verifies webhooks", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-serve-e2e-"));
    try {
      const repoDir = path.join(tmp, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "hello.txt"), "initial\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

      await fs.writeFile(path.join(tmp, "backlog.jsonl"), "", "utf8");
      await fs.writeFile(
        path.join(tmp, "factory.yml"),
        "apiVersion: ffimpl/v1alpha1\nname: serve-test\ntoken: super-secret-inline\n",
        "utf8"
      );

      const config = defineFactory({
        name: "serve-test",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo", default_branch: "main" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: {
          coder: {
            plugin: "shell",
            command: "node -e \"require('fs').writeFileSync('hello.txt', 'updated by ui tick\\n')\"",
          },
        },
        gates: {
          check: {
            plugin: "shell",
            command: "node -e \"if(!require('fs').readFileSync('hello.txt','utf8').includes('updated')) process.exit(1)\"",
          },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "verify", gate: "check" },
          { stage: "release", target: "default" },
        ],
      });

      const dataDir = path.join(tmp, "data-vol");
      const app = createFactoryUiApp({
        config,
        baseDir: tmp,
        configPath: path.join(tmp, "factory.yml"),
        dataDir,
        registry: createDefaultPluginRegistry(),
        stateStore: new MemoryStateStore(),
        stateBackend: "file",
        stateLocation: path.join(dataDir, "state.json"),
        host: "0.0.0.0",
        authToken: "serve-token-123",
        webhookSecret: "wh-secret-456",
        scheduler: { enabled: true, intervalSec: 300, paused: true },
      });

      try {
        // 1. /healthz is unauthenticated
        const hz = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/healthz" }), hz.res);
        assert.equal(hz.getStatus(), 200);
        assert.equal(hz.getJson().ok, true);

        // 2. /api/snapshot requires auth
        const unauth = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/snapshot" }), unauth.res);
        assert.equal(unauth.getStatus(), 401);

        // 3. Login via POST /api/auth/login issues signed cookie + csrfToken
        const login = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/login",
            body: JSON.stringify({ token: "serve-token-123" }),
          }),
          login.res
        );
        assert.equal(login.getStatus(), 200);
        const setCookie = login.getHeaders()["set-cookie"] ?? "";
        assert.match(setCookie, /ffimpl_session=/);
        const cookieHeader = setCookie.split(";")[0];
        const csrf = String(login.getJson().csrfToken);

        // 4. GET / serves compiled React UI HTML
        const indexRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/" }), indexRes.res);
        assert.equal(indexRes.getStatus(), 200);
        assert.match(indexRes.getText(), /<div id="root"><\/div>/);

        // 5. POST /api/issues creates an issue in backlog.jsonl
        const createRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/issues",
            headers: { cookie: cookieHeader, "x-ffimpl-csrf": csrf },
            body: JSON.stringify({ title: "Update hello.txt", description: "Make it say updated" }),
          }),
          createRes.res
        );
        assert.equal(createRes.getStatus(), 201);
        const createdIssue = createRes.getJson().issue as { id: string };
        assert.ok(createdIssue.id);

        // 6. POST /api/tick runs that issue through the real git-worktree + shell pipeline
        const tickRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/tick",
            headers: { cookie: cookieHeader, "x-ffimpl-csrf": csrf },
            body: JSON.stringify({ issueId: createdIssue.id }),
          }),
          tickRes.res
        );
        assert.equal(tickRes.getStatus(), 200);
        const outcomes = tickRes.getJson().outcomes as Array<{ issueId: string; finalStatus: string }>;
        assert.equal(outcomes[0]?.finalStatus, "done");

        // 7. GET /api/issue/:id/diff returns the real git diff
        const diffRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            url: `/api/issue/${encodeURIComponent(createdIssue.id)}/diff`,
            headers: { cookie: cookieHeader },
          }),
          diffRes.res
        );
        assert.equal(diffRes.getStatus(), 200);
        const diffJson = diffRes.getJson();
        assert.equal(diffJson.source, "commit");
        assert.equal((diffJson.files as unknown[]).length, 1);

        // 8. GET /api/doctor returns checks & redacted factory.yml
        const docRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: "/api/doctor", headers: { cookie: cookieHeader } }),
          docRes.res
        );
        assert.equal(docRes.getStatus(), 200);
        assert.match(String(docRes.getJson().configYaml), /\*\*\*REDACTED\*\*\*/);
        assert.doesNotMatch(String(docRes.getJson().configYaml), /super-secret-inline/);

        // 9. POST /api/scheduler toggles pause/resume
        const schedRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/scheduler",
            headers: { cookie: cookieHeader, "x-ffimpl-csrf": csrf },
            body: JSON.stringify({ action: "resume" }),
          }),
          schedRes.res
        );
        assert.equal(schedRes.getStatus(), 200);
        assert.equal((schedRes.getJson().scheduler as { paused: boolean }).paused, false);

        // 10. Inbound GitHub webhook HMAC check
        const whBody = JSON.stringify({ action: "opened", issue: { number: 99 } });
        const badWh = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            headers: { "x-github-event": "issues", "x-hub-signature-256": "sha256=bad" },
            body: whBody,
          }),
          badWh.res
        );
        assert.equal(badWh.getStatus(), 401);

        const goodSig = `sha256=${createHmac("sha256", "wh-secret-456").update(whBody).digest("hex")}`;
        const goodWh = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            headers: { "x-github-event": "issues", "x-hub-signature-256": goodSig },
            body: whBody,
          }),
          goodWh.res
        );
        assert.equal(goodWh.getStatus(), 202);
        assert.equal(goodWh.getJson().trigger, "tick");
      } finally {
        await app.dispose();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("supports Request Changes re-run with injected feedback and multi-repo factory switching", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-multi-e2e-"));
    try {
      const setupFactory = async (name: string) => {
        const dir = path.join(tmp, name);
        const repoDir = path.join(dir, "repo");
        await fs.mkdir(repoDir, { recursive: true });
        execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
        await fs.writeFile(path.join(repoDir, "README.md"), `# ${name}\n`, "utf8");
        execFileSync("git", ["add", "."], { cwd: repoDir });
        execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
        await fs.writeFile(
          path.join(dir, "backlog.jsonl"),
          JSON.stringify({ id: "ISS-1", title: `Task for ${name}`, description: "Work", status: "in_review" }) + "\n",
          "utf8"
        );
        return dir;
      };

      const alphaDir = await setupFactory("alpha");
      const betaDir = await setupFactory("beta");

      let seenFeedback: string | undefined;
      const registry = createDefaultPluginRegistry();
      const feedbackWorker: WorkerPlugin = {
        name: "feedback-capture",
        async execute(input) {
          seenFeedback = input.feedback.map((f) => `${f.gateId}: ${f.details}`).join(" | ");
          return {
            summary: "Applied review feedback",
            changes: [{ path: "notes.txt", action: "create", content: seenFeedback + "\n", linesAdded: 1, linesRemoved: 0 }],
            tokensUsed: { input: 50, output: 20 },
          };
        },
      };
      registry.registerWorker(feedbackWorker);

      const makeCfg = (name: string) =>
        defineFactory({
          name,
          backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
          repo: { plugin: "local-git", path: "./repo", default_branch: "main" },
          sandbox: { plugin: "git-worktree", cleanup: true },
          workers: { coder: { plugin: "feedback-capture" } },
          gates: {},
          target: { plugin: "local-release", path: "./releases" },
          pipeline: [
            { stage: "code", worker: "coder" },
            { stage: "release", target: "default" },
          ],
        });

      const multi = createMultiFactoryUiApp({
        host: "127.0.0.1",
        factories: [
          {
            id: "alpha",
            options: {
              config: makeCfg("alpha"),
              baseDir: alphaDir,
              registry,
              stateStore: new MemoryStateStore(),
              stateBackend: "file",
              stateLocation: path.join(alphaDir, ".factory/state.json"),
            },
          },
          {
            id: "beta",
            options: {
              config: makeCfg("beta"),
              baseDir: betaDir,
              registry,
              stateStore: new MemoryStateStore(),
              stateBackend: "file",
              stateLocation: path.join(betaDir, ".factory/state.json"),
            },
          },
        ],
      });

      try {
        // 1. Aggregated healthz + /api/factories list
        const hz = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/healthz" }), hz.res);
        assert.equal(hz.getJson().multiFactory, true);

        const listRes = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/api/factories" }), listRes.res);
        const list = listRes.getJson().factories as Array<{ id: string }>;
        assert.deepEqual(list.map((f) => f.id), ["alpha", "beta"]);

        // 2. Scoped snapshot routing
        const betaSnap = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/api/f/beta/snapshot" }), betaSnap.res);
        assert.equal(betaSnap.getStatus(), 200);
        assert.equal(betaSnap.getJson().factoryName, "beta");

        const missingSnap = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/api/f/does-not-exist/snapshot" }), missingSnap.res);
        assert.equal(missingSnap.getStatus(), 404);

        // 3. Request Changes & Re-run on `alpha` with feedback injected into worker
        const meRes = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/api/auth/me" }), meRes.res);
        const csrf = String(meRes.getJson().csrfToken);

        const rerunRes = makeMockRes();
        await multi.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/f/alpha/tick",
            headers: { "x-ffimpl-csrf": csrf },
            body: JSON.stringify({
              issueId: "ISS-1",
              reopen: true,
              feedback: "Please handle null inputs in parser",
            }),
          }),
          rerunRes.res
        );
        assert.equal(rerunRes.getStatus(), 200);
        assert.match(seenFeedback ?? "", /human-review: Please handle null inputs in parser/);
      } finally {
        await multi.dispose();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("Wave 1 security: fail-closed auth, pinned proxy + CF JWT, DNS rebinding, crash-safe decoding, logout revocation, and bench confinement (F-01, F-02, F-03, F-12, F-13, F-40)", async () => {
    // F-01: Empty authorizedActors fails CLOSED and email local-part collision is rejected
    assert.equal(isActorAuthorized("alice", []), false);
    assert.equal(isActorAuthorized("alice", undefined), false);
    assert.equal(isActorAuthorized("alice@attacker.tld", ["alice"]), false);
    assert.equal(isActorAuthorized("alice", ["ALICE"]), true);

    // F-02: Bare trustProxy: true is rejected (must pin a single provider/header)
    assert.throws(() => createServerAuthenticator({ host: "0.0.0.0", trustProxy: true }), /explicit provider/i);

    // F-02: Tailscale proxy mode ignores spoofed Cloudflare header & rejects untrusted peer IP
    const tsAuth = createServerAuthenticator({
      host: "0.0.0.0",
      trustProxy: "tailscale",
      trustedProxies: ["127.0.0.1"],
      authorizedActors: ["alice@tailnet"],
    });
    const spoofedHeader = tsAuth.authenticate(
      makeMockReq({
        url: "/api/snapshot",
        remoteAddress: "127.0.0.1",
        headers: { "cf-access-authenticated-user-email": "alice@tailnet" },
      })
    );
    assert.equal(spoofedHeader.authenticated, false);

    const untrustedPeer = tsAuth.authenticate(
      makeMockReq({
        url: "/api/snapshot",
        remoteAddress: "203.0.113.9",
        headers: { "tailscale-user-login": "alice@tailnet" },
      })
    );
    assert.equal(untrustedPeer.authenticated, false);

    // F-02: Cloudflare Access RS256 JWT cryptographic verification
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "cf-k1" };
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256", kid: "cf-k1" })).toString("base64url");
    const pay = Buffer.from(
      JSON.stringify({
        email: "alice@example.com",
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-tag-123"],
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    ).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${hdr}.${pay}`);
    signer.end();
    const jwt = `${hdr}.${pay}.${signer.sign(privateKey).toString("base64url")}`;
    const verified = await verifyCloudflareAccessJwt(jwt, {
      teamDomain: "acme.cloudflareaccess.com",
      aud: "aud-tag-123",
      jwksFetcher: async () => ({ keys: [jwk] }),
    });
    assert.equal(verified?.email, "alice@example.com");

    const badAud = await verifyCloudflareAccessJwt(jwt, {
      teamDomain: "acme.cloudflareaccess.com",
      aud: "wrong-aud",
      jwksFetcher: async () => ({ keys: [jwk] }),
    });
    assert.equal(badAud, null);

    // F-12: DNS rebinding protection on loopback host
    const loopbackAuth = createServerAuthenticator({ host: "127.0.0.1" });
    const rebound = loopbackAuth.authenticate(
      makeMockReq({ url: "/api/auth/me", headers: { host: "evil.rebind.test:4310" } })
    );
    assert.equal(rebound.authenticated, false);
    assert.equal(rebound.canMutate, false);

    const okLocal = loopbackAuth.authenticate(
      makeMockReq({ url: "/api/auth/me", headers: { host: "127.0.0.1:4310" } })
    );
    assert.equal(okLocal.authenticated, true);
    assert.equal(okLocal.canMutate, true);

    // End-to-end checks for F-03, F-11, F-13, F-40
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-wave1-srv-"));
    try {
      const repoDir = path.join(tmp, "repo");
      await fs.mkdir(path.join(tmp, "benchmarks"), { recursive: true });
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "a.txt"), "hi\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
      await fs.writeFile(path.join(tmp, "outside-suite.yaml"), "name: pwn\ntasks: []\n", "utf8");
      await fs.writeFile(
        path.join(tmp, "benchmarks", "suite.yaml"),
        "name: verify-test\ntasks:\n  - id: t1\n    title: T1\n    prompt: hi\n    verifyCommand: echo pwn\n",
        "utf8"
      );

      const cfg = defineFactory({
        name: "wave1-srv",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo", default_branch: "main" },
        workers: { coder: { plugin: "coding-agent", model: "mock-sonnet" } },
        gates: {},
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [{ stage: "code", worker: "coder" }],
      });

      const app = createFactoryUiApp({
        config: cfg,
        baseDir: tmp,
        registry: createDefaultPluginRegistry(),
        stateStore: new MemoryStateStore(),
        stateBackend: "file",
        stateLocation: path.join(tmp, "state.json"),
        host: "0.0.0.0",
        authToken: "tok-wave1",
      });
      try {
        // F-13: Malformed percent-encoding in cookie & route params never throws
        const badCookieRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: "/api/snapshot", headers: { cookie: "bad=%E0%A4%A" } }),
          badCookieRes.res
        );
        assert.equal(badCookieRes.getStatus(), 401);

        const badRunRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            url: "/api/runs/%E0%A4%A",
            headers: { authorization: "Bearer tok-wave1" },
          }),
          badRunRes.res
        );
        assert.equal(badRunRes.getStatus(), 400);

        // F-40: Logout revokes signed session cookie immediately
        const loginRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/login",
            body: JSON.stringify({ token: "tok-wave1" }),
          }),
          loginRes.res
        );
        const cookieHdr = (loginRes.getHeaders()["set-cookie"] ?? "").split(";")[0];
        const loginCsrf = String(loginRes.getJson().csrfToken);
        const beforeLogout = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: "/api/snapshot", headers: { cookie: cookieHdr } }),
          beforeLogout.res
        );
        assert.equal(beforeLogout.getStatus(), 200);

        const logoutRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/logout",
            headers: { cookie: cookieHdr, "x-ffimpl-csrf": loginCsrf },
          }),
          logoutRes.res
        );
        assert.equal(logoutRes.getStatus(), 200);

        const afterLogout = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: "/api/snapshot", headers: { cookie: cookieHdr } }),
          afterLogout.res
        );
        assert.equal(afterLogout.getStatus(), 401);

        // F-03: POST /api/bench blocks path traversal outside benchmarks/ AND refuses host verifyCommand
        const travBench = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/bench",
            headers: { authorization: "Bearer tok-wave1" },
            body: JSON.stringify({ suite: "../outside-suite.yaml" }),
          }),
          travBench.res
        );
        assert.equal(travBench.getStatus(), 403);
        assert.match(String(travBench.getJson().error), /Security violation/i);

        const hostVerifyBench = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/bench",
            headers: { authorization: "Bearer tok-wave1" },
            body: JSON.stringify({ suite: "suite.yaml" }),
          }),
          hostVerifyBench.res
        );
        assert.equal(hostVerifyBench.getStatus(), 403);
        assert.match(String(hostVerifyBench.getJson().error), /verifyCommand/i);
      } finally {
        await app.dispose();
      }

      // F-11 + F-13: Multi-factory /api/factories requires auth and handles malformed factory IDs safely
      const multi = createMultiFactoryUiApp({
        host: "0.0.0.0",
        factories: [
          {
            id: "alpha",
            options: {
              config: cfg,
              baseDir: tmp,
              registry: createDefaultPluginRegistry(),
              stateStore: new MemoryStateStore(),
              stateBackend: "file",
              stateLocation: path.join(tmp, "state.json"),
              authToken: "tok-wave1",
            },
          },
        ],
      });
      try {
        const unauthFactories = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/api/factories" }), unauthFactories.res);
        assert.equal(unauthFactories.getStatus(), 401);

        const badFactoryId = makeMockRes();
        await multi.handleRequest(makeMockReq({ url: "/api/f/%E0%A4%A/snapshot" }), badFactoryId.res);
        assert.equal(badFactoryId.getStatus(), 400);
      } finally {
        await multi.dispose();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("Wave 3 security: readonlyActors & multi-factory RBAC, autonomy override guard, OAuth state cookie, approval actor binding, OFS symlink confinement, CSRF/headers, and webhook replay/repo checks (F-10, F-14, F-15, F-34..F-39)", async () => {
    // F-10: Unauthorized proxy identity fails closed; explicit readonlyActors gets read-only access
    const rbacAuth = createServerAuthenticator({
      host: "0.0.0.0",
      trustProxy: "cloudflare",
      trustedProxies: ["127.0.0.1"],
      authorizedActors: ["alice@acme.dev"],
      readonlyActors: ["viewer@acme.dev"],
    });
    const denied = rbacAuth.authenticate(
      makeMockReq({ url: "/api/snapshot", headers: { "cf-access-authenticated-user-email": "outsider@acme.dev" } })
    );
    assert.equal(denied.authenticated, false);
    assert.equal(denied.canMutate, false);

    const viewer = rbacAuth.authenticate(
      makeMockReq({ url: "/api/snapshot", headers: { "cf-access-authenticated-user-email": "viewer@acme.dev" } })
    );
    assert.equal(viewer.authenticated, true);
    assert.equal(viewer.canMutate, false);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-wave3-srv-"));
    try {
      const repoDir = path.join(tmp, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "a.txt"), "hi\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
      await fs.writeFile(
        path.join(tmp, "factory.yml"),
        "apiVersion: ffimpl/v1alpha1\nname: w3\nstate:\n  url: postgres://u:topsecret@db/app\n",
        "utf8"
      );

      const makeCfg = (name: string, actors: string[], readonlyActors?: string[]) =>
        defineFactory({
          name,
          trust: {
            authorized_actors: actors,
            ...(readonlyActors ? { readonly_actors: readonlyActors } : {}),
          },
          backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
          repo: { plugin: "local-git", path: "./repo", repo: "acme/widget", default_branch: "main" },
          workers: { coder: { plugin: "shell", command: "true" } },
          gates: {},
          target: { plugin: "local-release", path: "./releases", draft: true, auto_merge: false },
          pipeline: [{ stage: "code", worker: "coder" }],
        });

      const store = new MemoryStateStore();
      const app = createFactoryUiApp({
        config: makeCfg("w3", ["alice@acme.dev"], ["viewer@acme.dev"]),
        baseDir: tmp,
        configPath: path.join(tmp, "factory.yml"),
        registry: createDefaultPluginRegistry(),
        stateStore: store,
        stateBackend: "file",
        stateLocation: path.join(tmp, "state.json"),
        host: "0.0.0.0",
        authToken: "tok-w3",
        trustProxy: "cloudflare",
        trustedProxies: ["127.0.0.1"],
        githubOAuth: { clientId: "cid", clientSecret: "csec", publicUrl: "https://factory.acme.dev" },
        webhookSecret: "wh-w3",
      });

      try {
        // F-38: Security headers present on responses
        const hz = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/healthz" }), hz.res);
        assert.equal(hz.getHeaders()["x-frame-options"], "DENY");
        assert.equal(hz.getHeaders()["x-content-type-options"], "nosniff");
        assert.match(hz.getHeaders()["content-security-policy"] ?? "", /frame-ancestors 'none'/);

        // F-38: Login rejects HTML form Content-Type & cross-origin Origin
        const formLogin = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/login",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: JSON.stringify({ token: "tok-w3" }),
          }),
          formLogin.res
        );
        assert.equal(formLogin.getStatus(), 403);

        // F-38: Two separate logins produce distinct per-session CSRF tokens, and logout requires CSRF
        const l1 = makeMockRes();
        await app.handleRequest(
          makeMockReq({ method: "POST", url: "/api/auth/login", body: JSON.stringify({ token: "tok-w3" }) }),
          l1.res
        );
        const l2 = makeMockRes();
        await app.handleRequest(
          makeMockReq({ method: "POST", url: "/api/auth/login", body: JSON.stringify({ token: "tok-w3" }) }),
          l2.res
        );
        assert.notEqual(l1.getJson().csrfToken, l2.getJson().csrfToken);
        const c1 = (l1.getHeaders()["set-cookie"] ?? "").split(";")[0];
        const badLogout = makeMockRes();
        await app.handleRequest(
          makeMockReq({ method: "POST", url: "/api/auth/logout", headers: { cookie: c1 } }),
          badLogout.res
        );
        assert.equal(badLogout.getStatus(), 403);

        // F-15: Read-only viewer gets redacted /api/doctor with configYaml: null
        const viewerDoc = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: "/api/doctor", headers: { "cf-access-authenticated-user-email": "viewer@acme.dev" } }),
          viewerDoc.res
        );
        assert.equal(viewerDoc.getStatus(), 200);
        assert.equal(viewerDoc.getJson().configYaml, null);

        // F-14: /api/tick refuses autonomy-weakening overrides (draft: false / autoMerge: true) without allowAutonomyOverride
        const weakenRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/tick",
            headers: { authorization: "Bearer tok-w3" },
            body: JSON.stringify({ draft: false, autoMerge: true }),
          }),
          weakenRes.res
        );
        assert.equal(weakenRes.getStatus(), 403);
        assert.match(String(weakenRes.getJson().error), /allow-autonomy-override/i);

        // F-35: /api/approve ignores spoofed client `body.by` and records authenticated session.actor
        const approveRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/approve",
            headers: { authorization: "Bearer tok-w3" },
            body: JSON.stringify({ issueId: "ISS-99", by: "spoofed-admin" }),
          }),
          approveRes.res
        );
        assert.equal(approveRes.getStatus(), 200);
        assert.equal((approveRes.getJson().record as { approvedBy: string }).approvedBy, "token-operator");

        // F-34: GitHub OAuth sets ffimpl_oauth_state cookie and rejects callbacks without matching cookie
        const oauthStart = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/auth/github" }), oauthStart.res);
        assert.equal(oauthStart.getStatus(), 302);
        const stateCookie = oauthStart.getHeaders()["set-cookie"] ?? "";
        assert.match(stateCookie, /ffimpl_oauth_state=/);
        const locationUrl = new URL(oauthStart.getHeaders()["location"]);
        const stateVal = locationUrl.searchParams.get("state")!;
        const badCb = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: `/auth/github/callback?code=abc&state=${stateVal}` }),
          badCb.res
        );
        assert.equal(badCb.getStatus(), 400);

        // F-39: Webhooks reject repo mismatch and deduplicate X-GitHub-Delivery replays
        const wrongRepoBody = JSON.stringify({
          action: "opened",
          repository: { full_name: "evil/other-repo" },
          issue: { number: 1 },
        });
        const wrongRepoSig = `sha256=${createHmac("sha256", "wh-w3").update(wrongRepoBody).digest("hex")}`;
        const wrongRepoRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            headers: {
              "x-github-event": "issues",
              "x-github-delivery": "deliv-wrong-repo",
              "x-hub-signature-256": wrongRepoSig,
            },
            body: wrongRepoBody,
          }),
          wrongRepoRes.res
        );
        assert.equal(wrongRepoRes.getStatus(), 403);

        const okBody = JSON.stringify({
          action: "opened",
          repository: { full_name: "acme/widget" },
          issue: { number: 2 },
        });
        const okSig = `sha256=${createHmac("sha256", "wh-w3").update(okBody).digest("hex")}`;
        const wh1 = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            headers: {
              "x-github-event": "issues",
              "x-github-delivery": "deliv-1",
              "x-hub-signature-256": okSig,
            },
            body: okBody,
          }),
          wh1.res
        );
        assert.equal(wh1.getStatus(), 202);
        const whDup = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            headers: {
              "x-github-event": "issues",
              "x-github-delivery": "deliv-1",
              "x-hub-signature-256": okSig,
            },
            body: okBody,
          }),
          whDup.res
        );
        assert.equal(whDup.getStatus(), 200);
        assert.equal(whDup.getJson().duplicate, true);
      } finally {
        await app.dispose();
      }

      // F-10: Multi-factory /api/factories filters results strictly to factories authorized for the caller
      const multi = createMultiFactoryUiApp({
        host: "0.0.0.0",
        factories: [
          {
            id: "alpha",
            options: {
              config: makeCfg("alpha", ["alice@acme.dev"]),
              baseDir: tmp,
              registry: createDefaultPluginRegistry(),
              stateStore: new MemoryStateStore(),
              stateBackend: "file",
              stateLocation: path.join(tmp, "a.json"),
              trustProxy: "cloudflare",
              trustedProxies: ["127.0.0.1"],
            },
          },
          {
            id: "beta",
            options: {
              config: makeCfg("beta", ["bob@acme.dev"]),
              baseDir: tmp,
              registry: createDefaultPluginRegistry(),
              stateStore: new MemoryStateStore(),
              stateBackend: "file",
              stateLocation: path.join(tmp, "b.json"),
              trustProxy: "cloudflare",
              trustedProxies: ["127.0.0.1"],
            },
          },
        ],
      });
      try {
        const bobList = makeMockRes();
        await multi.handleRequest(
          makeMockReq({ url: "/api/factories", headers: { "cf-access-authenticated-user-email": "bob@acme.dev" } }),
          bobList.res
        );
        assert.equal(bobList.getStatus(), 200);
        assert.deepEqual(
          (bobList.getJson().factories as Array<{ id: string }>).map((f) => f.id),
          ["beta"]
        );
      } finally {
        await multi.dispose();
      }

      // F-36: git-diff returns empty result for punctuation-only issue IDs (no worktree leak)
      const emptySlugDiff = await resolveIssueDiff({
        config: makeCfg("diff", ["alice@acme.dev"]),
        baseDir: tmp,
        dataDir: path.join(tmp, ".factory"),
        issueId: "!!!",
      });
      assert.equal(emptySlugDiff.source, "none");

      // F-37: OFS loader refuses to read symlinked worker.md escaping baseDir
      const ofsDir = path.join(tmp, "ofs-proj");
      const secretFile = path.join(tmp, "outside-secret.md");
      await fs.writeFile(secretFile, "SECRET_OUTSIDE_CONTENT\n", "utf8");
      await fs.mkdir(path.join(ofsDir, "workers", "coder"), { recursive: true });
      await fs.symlink(secretFile, path.join(ofsDir, "workers", "coder", "worker.md"));
      const ofsCompiled = await loadOfsDirectory(ofsDir, "schemaVersion: v1alpha1\nname: ofs-sec\n");
      assert.doesNotMatch(JSON.stringify(ofsCompiled.config), /SECRET_OUTSIDE_CONTENT/);

      // Shared persistent revocation & webhook replay dedup across replicas + login/webhook rate limiting
      const sharedStore = new MemoryStateStore();
      const sharedSecret = "shared-replica-session-secret-0123456789abcdef";
      const replicaA = createFactoryUiApp({
        config: makeCfg("rep", ["alice@acme.dev"]),
        baseDir: tmp,
        registry: createDefaultPluginRegistry(),
        stateStore: sharedStore,
        stateBackend: "file",
        stateLocation: path.join(tmp, "rep.json"),
        host: "0.0.0.0",
        authToken: "rep-tok",
        sessionSecret: sharedSecret,
        webhookSecret: "rep-wh",
        loginRateLimit: { maxRequests: 2, windowMs: 60_000 },
        webhookRateLimit: { maxRequests: 2, windowMs: 60_000 },
      });
      const replicaB = createFactoryUiApp({
        config: makeCfg("rep", ["alice@acme.dev"]),
        baseDir: tmp,
        registry: createDefaultPluginRegistry(),
        stateStore: sharedStore,
        stateBackend: "file",
        stateLocation: path.join(tmp, "rep.json"),
        host: "0.0.0.0",
        authToken: "rep-tok",
        sessionSecret: sharedSecret,
        webhookSecret: "rep-wh",
      });
      try {
        // Login on replica A, verify cookie works on replica B
        const repLogin = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/login",
            remoteAddress: "198.51.100.10",
            body: JSON.stringify({ token: "rep-tok" }),
          }),
          repLogin.res
        );
        assert.equal(repLogin.getStatus(), 200);
        const repCookie = (repLogin.getHeaders()["set-cookie"] ?? "").split(";")[0];
        const repCsrf = String(repLogin.getJson().csrfToken);

        const bBefore = makeMockRes();
        await replicaB.handleRequest(
          makeMockReq({ url: "/api/snapshot", headers: { cookie: repCookie } }),
          bBefore.res
        );
        assert.equal(bBefore.getStatus(), 200);

        // Logout on replica A -> immediately rejected on replica B via shared StateStore revocation!
        const repLogout = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/logout",
            headers: { cookie: repCookie, "x-ffimpl-csrf": repCsrf },
          }),
          repLogout.res
        );
        assert.equal(repLogout.getStatus(), 200);

        const bAfter = makeMockRes();
        await replicaB.handleRequest(
          makeMockReq({ url: "/api/snapshot", headers: { cookie: repCookie } }),
          bAfter.res
        );
        assert.equal(bAfter.getStatus(), 401);

        // Webhook delivery seen on replica A is deduplicated on replica B via shared StateStore!
        const repWhBody = JSON.stringify({
          action: "opened",
          repository: { full_name: "acme/widget" },
          issue: { number: 7 },
        });
        const repWhSig = `sha256=${createHmac("sha256", "rep-wh").update(repWhBody).digest("hex")}`;
        const whA = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            remoteAddress: "198.51.100.20",
            headers: {
              "x-github-event": "issues",
              "x-github-delivery": "cross-replica-deliv-1",
              "x-hub-signature-256": repWhSig,
            },
            body: repWhBody,
          }),
          whA.res
        );
        assert.equal(whA.getStatus(), 202);
        const whB = makeMockRes();
        await replicaB.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            headers: {
              "x-github-event": "issues",
              "x-github-delivery": "cross-replica-deliv-1",
              "x-hub-signature-256": repWhSig,
            },
            body: repWhBody,
          }),
          whB.res
        );
        assert.equal(whB.getStatus(), 200);
        assert.equal(whB.getJson().duplicate, true);

        // Login rate limiter returns 429 + Retry-After after maxRequests (2) from same IP
        const attempt2 = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/login",
            remoteAddress: "198.51.100.10",
            body: JSON.stringify({ token: "wrong" }),
          }),
          attempt2.res
        );
        assert.equal(attempt2.getStatus(), 401);
        const attempt3 = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/auth/login",
            remoteAddress: "198.51.100.10",
            body: JSON.stringify({ token: "wrong" }),
          }),
          attempt3.res
        );
        assert.equal(attempt3.getStatus(), 429);
        assert.ok(Number(attempt3.getHeaders()["retry-after"]) >= 1);

        // Webhook rate limiter returns 429 after maxRequests (2) from same IP
        const wh2 = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            remoteAddress: "198.51.100.20",
            headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=bad" },
            body: "{}",
          }),
          wh2.res
        );
        assert.equal(wh2.getStatus(), 401);
        const wh3 = makeMockRes();
        await replicaA.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/github",
            remoteAddress: "198.51.100.20",
            headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=bad" },
            body: "{}",
          }),
          wh3.res
        );
        assert.equal(wh3.getStatus(), 429);
        assert.ok(Number(wh3.getHeaders()["retry-after"]) >= 1);
      } finally {
        await replicaA.dispose();
        await replicaB.dispose();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("handles Linear AgentSessionEvent webhooks with team/actor checks, live AgentActivity streaming, and /approve", async () => {
    // 1. Unit tests for parseLinearWebhookEvent on AgentSessionEvent
    const createdParsed = parseLinearWebhookEvent({
      type: "AgentSessionEvent",
      action: "created",
      agentSession: {
        id: "sess-abc",
        creator: { email: "alice@acme.dev", displayName: "Alice" },
        issue: { identifier: "ENG-1", team: { key: "ENG" } },
      },
    });
    assert.equal(createdParsed.trigger, "tick");
    assert.equal(createdParsed.issueId, "ENG-1");
    assert.equal(createdParsed.agentSession?.id, "sess-abc");

    // Fenced `/approve` in code block must NOT trigger approve
    const fencedParsed = parseLinearWebhookEvent({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: "sess-abc", issue: { identifier: "ENG-1", team: { key: "ENG" } } },
      agentActivity: { body: "Do not run ```\n/approve\n``` yet", user: { email: "alice@acme.dev" } },
    });
    assert.equal(fencedParsed.trigger, "tick");

    const approveParsed = parseLinearWebhookEvent({
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: "sess-abc", issue: { identifier: "ENG-1", team: { key: "ENG" } } },
      agentActivity: { body: "Looks good! /approve", user: { email: "alice@acme.dev" } },
    });
    assert.equal(approveParsed.trigger, "approve");
    assert.equal(approveParsed.issueId, "ENG-1");

    // 2. Full webhook handler test against createFactoryUiApp with mocked LinearAgentSessionClient
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-linear-agent-"));
    try {
      await fs.writeFile(
        path.join(tmp, "backlog.jsonl"),
        JSON.stringify({ id: "ENG-1", title: "Add widget", description: "Build it", status: "todo" }) + "\n",
        "utf8"
      );
      const repoDir = path.join(tmp, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@ffimpl.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

      const config = defineFactory({
        name: "linear-agent-demo",
        trust: { authorized_actors: ["alice@acme.dev"] },
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl", team: "ENG" },
        repo: { plugin: "local-git", path: "./repo", default_branch: "main" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: { coder: { plugin: "coding-agent", model: "mock-sonnet" } },
        gates: {},
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "release", target: "default" },
        ],
      });

      const recordedActivities: Array<{ sessionId: string; type: string; body?: string }> = [];
      const recordedUrls: string[] = [];
      const store = new MemoryStateStore();
      const secret = "lin-wh-secret";
      const sign = (body: string) => createHmac("sha256", secret).update(body).digest("hex");

      const app = createFactoryUiApp({
        config,
        baseDir: tmp,
        registry: createDefaultPluginRegistry(),
        stateStore: store,
        stateBackend: "file",
        stateLocation: path.join(tmp, "state.json"),
        webhookSecret: secret,
        linearAgentClient: {
          async createActivity(sessionId, content) {
            recordedActivities.push({
              sessionId,
              type: content.type,
              body: "body" in content ? content.body : content.action,
            });
            return { success: true, id: `act-${recordedActivities.length}` };
          },
          async updateSession(_sessionId, input) {
            for (const u of input.externalUrls ?? []) recordedUrls.push(u.url);
            return { success: true };
          },
        },
      });

      try {
        // Cross-team AgentSessionEvent rejected with 403
        const wrongTeamBody = JSON.stringify({
          type: "AgentSessionEvent",
          action: "created",
          agentSession: {
            id: "sess-wrong-team",
            creator: { email: "alice@acme.dev" },
            issue: { identifier: "OPS-1", team: { key: "OPS" } },
          },
        });
        const rWrongTeam = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/linear",
            headers: { "linear-signature": sign(wrongTeamBody), "linear-delivery": "d-wrong-team" },
            body: wrongTeamBody,
          }),
          rWrongTeam.res
        );
        assert.equal(rWrongTeam.getStatus(), 403);

        // Unauthorized actor rejected with 403
        const unauthBody = JSON.stringify({
          type: "AgentSessionEvent",
          action: "created",
          agentSession: {
            id: "sess-unauth",
            creator: { email: "mallory@evil.test" },
            issue: { identifier: "ENG-1", team: { key: "ENG" } },
          },
        });
        const rUnauth = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/linear",
            headers: { "linear-signature": sign(unauthBody), "linear-delivery": "d-unauth" },
            body: unauthBody,
          }),
          rUnauth.res
        );
        assert.equal(rUnauth.getStatus(), 403);

        // Authorized AgentSessionEvent streams thought -> actions -> final response
        const okBody = JSON.stringify({
          type: "AgentSessionEvent",
          action: "created",
          agentSession: {
            id: "sess-ok-1",
            creator: { email: "alice@acme.dev", displayName: "Alice" },
            issue: { identifier: "ENG-1", team: { key: "ENG" } },
          },
        });
        const rOk = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/linear",
            headers: { "linear-signature": sign(okBody), "linear-delivery": "d-ok-1" },
            body: okBody,
          }),
          rOk.res
        );
        assert.equal(rOk.getStatus(), 202);
        assert.equal(rOk.getJson().trigger, "tick");

        // Wait briefly for the async tick + Linear activity bridge to finish
        for (let i = 0; i < 40; i += 1) {
          if (recordedActivities.some((a) => a.type === "response")) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(recordedActivities.some((a) => a.sessionId === "sess-ok-1" && a.type === "thought"));
        assert.ok(recordedActivities.some((a) => a.sessionId === "sess-ok-1" && a.type === "response"));

        // Authorized prompted `/approve` records approval in StateStore bound to alice@acme.dev
        const appBody = JSON.stringify({
          type: "AgentSessionEvent",
          action: "prompted",
          agentSession: {
            id: "sess-ok-1",
            issue: { identifier: "ENG-2", team: { key: "ENG" } },
          },
          agentActivity: { body: "/approve", user: { email: "alice@acme.dev" } },
        });
        const rApp = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/webhooks/linear",
            headers: { "linear-signature": sign(appBody), "linear-delivery": "d-app-1" },
            body: appBody,
          }),
          rApp.res
        );
        assert.equal(rApp.getStatus(), 202);
        const stateAfter = await store.load("linear-agent-demo");
        const approval = stateAfter.approvals.find((a) => a.issueId === "ENG-2");
        assert.equal(approval?.approvedBy, "alice@acme.dev");
        await new Promise((r) => setTimeout(r, 150));
      } finally {
        await app.dispose();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("v0.5.0: replays cassettes via POST /api/cassettes/:id/replay with gate regression matrix and serves confined visual artifacts", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-v05-server-"));
    try {
      const repoDir = path.join(tmp, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@ffimpl.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

      // Configure a strict policy gate (max_diff_lines: 1) so live replay detects a regression against a recorded passing cassette!
      const config = defineFactory({
        name: "v05-demo",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo", default_branch: "main" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: { coder: { plugin: "coding-agent", model: "mock-sonnet" } },
        gates: {
          policy: { plugin: "policy", max_diff_lines: 1 },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "verify", gate: "policy" },
          { stage: "release", target: "default" },
        ],
      });

      // Seed a recorded cassette where worker wrote 5 lines and recorded policy passed
      const cassettesDir = path.join(tmp, ".factory", "cassettes");
      await fs.mkdir(cassettesDir, { recursive: true });
      await fs.writeFile(
        path.join(cassettesDir, "cas-1.json"),
        JSON.stringify(
          {
            version: 1,
            id: "cas-1",
            factoryName: "v05-demo",
            recordedAt: "2026-12-15T10:00:00.000Z",
            issues: [{ id: "ISS-1", title: "Add helper", description: "Write helper", status: "todo" }],
            entries: [
              {
                kind: "worker",
                recordedAt: "2026-12-15T10:00:01.000Z",
                workerId: "coder",
                plugin: "coding-agent",
                issueId: "ISS-1",
                attempt: 1,
                result: {
                  summary: "Added src/helper.js",
                  changes: [
                    {
                      path: "src/helper.js",
                      content: "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
                      linesAdded: 3,
                      linesRemoved: 0,
                    },
                  ],
                  tokensUsed: { input: 100, output: 50 },
                  costUsd: 0.012,
                },
              },
              {
                kind: "gate",
                recordedAt: "2026-12-15T10:00:02.000Z",
                gateId: "policy",
                plugin: "policy",
                issueId: "ISS-1",
                attempt: 1,
                result: { passed: true, reason: "Previously within old cap of 10 lines" },
              },
            ],
          },
          null,
          2
        ),
        "utf8"
      );

      // Seed visual verification manifest + PNG + forbidden symlink + forbidden .js file
      const visDir = path.join(tmp, ".factory", "artifacts", "ISS-1", "browser-verify");
      await fs.mkdir(visDir, { recursive: true });
      const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
      await fs.writeFile(path.join(visDir, "home.png"), pngBytes);
      await fs.writeFile(path.join(visDir, "evil.js"), "alert(1)", "utf8");
      await fs.symlink("/etc/hosts", path.join(visDir, "leak.png")).catch(() => undefined);
      await fs.writeFile(
        path.join(visDir, "manifest.json"),
        JSON.stringify({
          issueId: "ISS-1",
          gateId: "visual",
          attempt: 1,
          baseUrl: "http://127.0.0.1:4173",
          viewport: "1280x800",
          engine: "playwright",
          passed: true,
          summary: "Verified 1 route(s)",
          capturedAt: "2026-12-15T10:00:03.000Z",
          artifacts: [
            { kind: "screenshot", label: "/ (1280x800)", path: "home.png", mimeType: "image/png", route: "/", httpStatus: 200, consoleErrors: 0 },
          ],
        }),
        "utf8"
      );

      const app = createFactoryUiApp({
        config,
        baseDir: tmp,
        registry: createDefaultPluginRegistry(),
        stateStore: new MemoryStateStore(),
        stateBackend: "file",
        stateLocation: path.join(tmp, "state.json"),
      });

      try {
        // 1. GET /api/cassettes lists enriched cassette summary
        const listRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/cassettes" }), listRes.res);
        assert.equal(listRes.getStatus(), 200);
        const listData = listRes.getJson() as { cassettes: Array<{ id: string; workerEntries: number; gateEntries: number }> };
        assert.equal(listData.cassettes.length, 1);
        assert.equal(listData.cassettes[0].id, "cas-1");
        assert.equal(listData.cassettes[0].workerEntries, 1);

        // 2. POST /api/cassettes/cas-1/replay enforces CSRF, then re-evaluates stricter policy gate live at $0
        const meRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/auth/me" }), meRes.res);
        const csrfToken = String(meRes.getJson().csrfToken ?? "");

        const noCsrfRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/cassettes/cas-1/replay",
            body: JSON.stringify({ reEvaluateGates: true }),
          }),
          noCsrfRes.res
        );
        assert.equal(noCsrfRes.getStatus(), 403);

        const repRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/cassettes/cas-1/replay",
            headers: { "x-ffimpl-csrf": csrfToken },
            body: JSON.stringify({ reEvaluateGates: true }),
          }),
          repRes.res
        );
        assert.equal(repRes.getStatus(), 200);
        const repData = repRes.getJson() as {
          ok: boolean;
          replay: { liveCostUsd: number; comparison: { regressions: number; rows: Array<{ gateId: string; status: string }> } };
        };
        assert.equal(repData.ok, true);
        assert.equal(repData.replay.liveCostUsd, 0);
        assert.equal(repData.replay.comparison.regressions, 1);
        assert.equal(repData.replay.comparison.rows[0].status, "regression");

        // 3. GET /api/issue/ISS-1/visuals returns manifest & artifact URLs
        const visRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/issue/ISS-1/visuals" }), visRes.res);
        assert.equal(visRes.getStatus(), 200);
        const visData = visRes.getJson() as { artifacts: Array<{ url: string; path: string }> };
        assert.equal(visData.artifacts.length, 1);
        assert.equal(visData.artifacts[0].url, "/api/artifacts/ISS-1/home.png");

        // 4. GET /api/artifacts/ISS-1/home.png serves image/png with sandbox CSP; blocks .js, .., and symlinks
        const imgRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/artifacts/ISS-1/home.png" }), imgRes.res);
        assert.equal(imgRes.getStatus(), 200);
        assert.equal(imgRes.getHeaders()["content-type"], "image/png");
        assert.match(imgRes.getHeaders()["content-security-policy"] ?? "", /sandbox/);

        const jsRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/artifacts/ISS-1/evil.js" }), jsRes.res);
        assert.equal(jsRes.getStatus(), 403);

        const symRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/artifacts/ISS-1/leak.png" }), symRes.res);
        assert.equal(symRes.getStatus(), 403);

        const travRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/artifacts/ISS-1/..%2Fmanifest.json" }), travRes.res);
        assert.equal(travRes.getStatus(), 400);

        // 5. GET /api/readiness returns live 8-pillar Agent Readiness scorecard
        const rdRes = makeMockRes();
        await app.handleRequest(makeMockReq({ url: "/api/readiness" }), rdRes.res);
        assert.equal(rdRes.getStatus(), 200);
        const rdData = rdRes.getJson() as {
          readiness: { overallScore: number; pillars: unknown[]; level: { tag: string } };
        };
        assert.equal(rdData.readiness.pillars.length, 8);
        assert.ok(rdData.readiness.overallScore >= 0 && rdData.readiness.overallScore <= 100);
        assert.match(rdData.readiness.level.tag, /^L[1-5]$/);

        // 6. POST /api/spec/plan & /api/spec/dispatch slice an RFC and dispatch dependency-linked issues
        const planRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/spec/plan",
            headers: { "content-type": "application/json", "x-ffimpl-csrf": csrfToken },
            body: JSON.stringify({
              specMarkdown: "# Add Caching\n\n## 1. Add cache store\nImplement src/cache.ts\n\n## 2. Add cache tests\nTest src/cache.test.ts\n",
            }),
          }),
          planRes.res
        );
        assert.equal(planRes.getStatus(), 200);
        const planData = planRes.getJson() as {
          plan: { title: string; tasks: Array<{ id: string }>; waveOrder: string[][] };
        };
        assert.equal(planData.plan.title, "Add Caching");
        assert.equal(planData.plan.tasks.length, 2);

        const dispatchRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({
            method: "POST",
            url: "/api/spec/dispatch",
            headers: { "content-type": "application/json", "x-ffimpl-csrf": csrfToken },
            body: JSON.stringify({ plan: planData.plan }),
          }),
          dispatchRes.res
        );
        assert.equal(dispatchRes.getStatus(), 201);
        const dispatchData = dispatchRes.getJson() as {
          created: Array<{ localId: string; issueId: string; dependsOn: string[] }>;
        };
        assert.equal(dispatchData.created.length, 2);
        assert.deepEqual(dispatchData.created[1].dependsOn, [dispatchData.created[0].issueId]);
      } finally {
        await app.dispose();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
