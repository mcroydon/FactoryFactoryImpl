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
import {
  createServerAuthenticator,
  isActorAuthorized,
  parseGitHubWebhookEvent,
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
    assert.equal(cfDenied.authenticated, true);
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
        const beforeLogout = makeMockRes();
        await app.handleRequest(
          makeMockReq({ url: "/api/snapshot", headers: { cookie: cookieHdr } }),
          beforeLogout.res
        );
        assert.equal(beforeLogout.getStatus(), 200);

        const logoutRes = makeMockRes();
        await app.handleRequest(
          makeMockReq({ method: "POST", url: "/api/auth/logout", headers: { cookie: cookieHdr } }),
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
});
