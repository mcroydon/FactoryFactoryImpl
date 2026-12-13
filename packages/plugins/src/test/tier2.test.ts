import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { WorkspaceHandle } from "@ffimpl/core";
import {
  clearGitHubAppTokenCache,
  createGitHubAppJwt,
  resolveGitHubAppInstallationToken,
} from "../github-app-auth.js";
import { isRemoteSandbox, runInRemoteSandbox } from "../remote-sandbox.js";
import { HttpStateStore, type PgQueryable, PostgresStateStore } from "../remote-state.js";

describe("@ffimpl/plugins (Tier 2: Postgres/HTTP StateStore, Remote MicroVM Sandbox, GitHub App Auth)", () => {
  it("persists state and enforces atomic leases in PostgresStateStore", async () => {
    // Lightweight in-memory SQL emulator for PostgresStateStore queries
    const stateRows = new Map<string, string>();
    const leaseRows = new Map<string, { owner_id: string; acquired_at: string; expires_at: string }>();
    const revokedRows = new Map<string, number>();
    const deliveryRows = new Map<string, number>();

    const seenSql: string[] = [];
    const mockPg: PgQueryable = {
      async query(text: string, params: unknown[] = []) {
        const sql = text.replace(/\s+/g, " ").trim();
        seenSql.push(sql);
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
          return { rows: [] };
        }
        if (sql.startsWith("CREATE TABLE")) {
          return { rows: [] };
        }
        if (sql.startsWith("SELECT state_json FROM")) {
          const raw = stateRows.get(String(params[0]));
          return { rows: raw ? [{ state_json: JSON.parse(raw) }] : [] } as never;
        }
        if (sql.startsWith("SELECT issue_id, owner_id")) {
          const factory = String(params[0]);
          const now = Date.now();
          const rows = [];
          for (const [k, v] of leaseRows.entries()) {
            const [f, issueId] = k.split("::");
            if (f === factory && Date.parse(v.expires_at) > now) {
              rows.push({ issue_id: issueId, ...v });
            }
          }
          return { rows } as never;
        }
        if (sql.startsWith("INSERT INTO") && sql.includes("_leases")) {
          const factory = String(params[0]);
          const issueId = String(params[1]);
          const ownerId = String(params[2]);
          const ttlMs = Number(params[3]);
          const nowMs = Date.now();
          const acquiredAt = new Date(nowMs).toISOString();
          const expiresAt = new Date(nowMs + ttlMs).toISOString();
          const key = `${factory}::${issueId}`;
          const existing = leaseRows.get(key);
          if (
            !existing ||
            Date.parse(existing.expires_at) <= nowMs ||
            existing.owner_id === ownerId
          ) {
            leaseRows.set(key, { owner_id: ownerId, acquired_at: acquiredAt, expires_at: expiresAt });
            return { rows: [{ owner_id: ownerId }] } as never;
          }
          return { rows: [] } as never;
        }
        if (sql.startsWith("DELETE FROM") && sql.includes("_leases")) {
          const [factory, issueId, ownerId] = params.map(String);
          const key = `${factory}::${issueId}`;
          if (leaseRows.get(key)?.owner_id === ownerId) {
            leaseRows.delete(key);
          }
          return { rows: [] };
        }
        if (sql.startsWith("INSERT INTO") && sql.includes("state_json")) {
          stateRows.set(String(params[0]), String(params[1]));
          return { rows: [] };
        }
        if (sql.includes("_revoked_sessions")) {
          const factory = String(params[0]);
          const nowSec = Math.floor(Date.now() / 1000);
          if (sql.startsWith("DELETE FROM")) {
            for (const [k, exp] of revokedRows.entries()) {
              if (k.startsWith(`${factory}::`) && exp <= nowSec) revokedRows.delete(k);
            }
            return { rows: [] };
          }
          if (sql.startsWith("INSERT INTO")) {
            revokedRows.set(`${factory}::${String(params[1])}`, Number(params[2]));
            return { rows: [] };
          }
          if (sql.startsWith("SELECT 1 AS ok")) {
            const exp = revokedRows.get(`${factory}::${String(params[1])}`);
            return { rows: exp && exp > nowSec ? [{ ok: 1 }] : [] } as never;
          }
        }
        if (sql.includes("_webhook_deliveries")) {
          const factory = String(params[0]);
          const nowMs = Date.now();
          if (sql.startsWith("DELETE FROM")) {
            for (const [k, exp] of deliveryRows.entries()) {
              if (k.startsWith(`${factory}::`) && exp <= nowMs) deliveryRows.delete(k);
            }
            return { rows: [] };
          }
          if (sql.startsWith("INSERT INTO")) {
            const key = `${factory}::${String(params[1])}`;
            if (deliveryRows.has(key)) return { rows: [] };
            deliveryRows.set(key, nowMs + Number(params[2]));
            return { rows: [{ delivery_id: String(params[1]) }] } as never;
          }
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const store = new PostgresStateStore({
      connectionString: "postgres://localhost/test",
      tableName: "ffimpl_test_state",
      client: mockPg,
    });

    assert.equal(await store.acquireLease("demo", "GH-1", "worker-a", 60_000), true);
    assert.equal(await store.acquireLease("demo", "GH-1", "worker-b", 60_000), false);
    assert.equal(await store.acquireLease("demo", "GH-1", "worker-a", 60_000), true);
    // F-22: Lease SQL uses DB-side NOW() (not client clocks)
    assert.ok(
      seenSql.some((s) => s.includes("_leases") && s.includes("NOW()") && s.includes("INTERVAL '1 millisecond'")),
      "PostgresStateStore.acquireLease must use DB-side NOW()"
    );

    await store.recordApproval("demo", {
      issueId: "GH-1",
      gateId: "human",
      approvedBy: "alice",
      approvedAt: new Date().toISOString(),
    });
    assert.equal(await store.hasApproval("demo", "GH-1", "human"), true);
    // F-22: JSONB state mutations use BEGIN + SELECT ... FOR UPDATE + COMMIT
    assert.ok(seenSql.includes("BEGIN") && seenSql.includes("COMMIT"));
    assert.ok(seenSql.some((s) => s.includes("FOR UPDATE")));

    await store.recordOutcome("demo", {
      issueId: "GH-1",
      title: "Fix bug",
      finalStatus: "done",
      attempts: 1,
      tokensUsed: 1200,
      costUsd: 0.03,
      completedAt: new Date().toISOString(),
    });
    await store.recordScoutRun("demo", ["Add docs"]);

    const loaded = await store.load("demo");
    assert.equal(loaded.totals.issuesSucceeded, 1);
    assert.equal(loaded.totals.costUsd, 0.03);
    assert.ok(loaded.leases["GH-1"]);

    // Shared multi-replica session revocation & webhook replay deduplication
    assert.equal(await store.isSessionRevoked("demo", "jti-1"), false);
    await store.revokeSession("demo", "jti-1", Math.floor(Date.now() / 1000) + 600);
    assert.equal(await store.isSessionRevoked("demo", "jti-1"), true);

    assert.equal(await store.recordWebhookDelivery("demo", "gh-deliv-1", 60_000), true);
    assert.equal(await store.recordWebhookDelivery("demo", "gh-deliv-1", 60_000), false);
    assert.deepEqual(loaded.scoutedTitles, ["add docs"]);

    await store.releaseLease("demo", "GH-1", "worker-a");
    assert.equal(await store.acquireLease("demo", "GH-1", "worker-b", 60_000), true);
  });

  it("calls REST endpoints with Bearer auth in HttpStateStore", async () => {
    const calls: Array<{ method: string; url: string; auth?: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ method: init?.method ?? "GET", url, auth: hdrs.authorization });
      if (url.endsWith("/leases")) {
        return new Response(JSON.stringify({ acquired: true }), { status: 200 });
      }
      if (url.endsWith("/state/my-factory")) {
        return new Response(
          JSON.stringify({
            version: 1,
            factoryName: "my-factory",
            approvals: [{ issueId: "ISS-1", gateId: "*", approvedBy: "bob", approvedAt: "2026-01-01T00:00:00Z" }],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const httpStore = new HttpStateStore({ baseUrl: "https://state.example.workers.dev/", token: "tok-99" });
      assert.equal(await httpStore.acquireLease("my-factory", "ISS-1", "w1", 30_000), true);
      assert.equal(await httpStore.hasApproval("my-factory", "ISS-1"), true);
      await httpStore.releaseLease("my-factory", "ISS-1", "w1");
      assert.equal(calls.every((c) => c.auth === "Bearer tok-99"), true);
      assert.equal(calls[0].url, "https://state.example.workers.dev/state/my-factory/leases");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("ships workspace snapshot to remote microVM sandbox and blocks path traversal on returned files", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-remote-sb-"));
    const origFetch = globalThis.fetch;
    try {
      await fs.writeFile(path.join(tmp, "index.ts"), "export const x = 1;\n", "utf8");
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });
      await fs.writeFile(path.join(tmp, ".git", "config"), "secret", "utf8");

      let receivedBody: Record<string, unknown> | null = null;
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        receivedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            exitCode: 0,
            stdout: "remote ok",
            stderr: "",
            changedFiles: {
              "index.ts": "export const x = 2;\n",
              "../escape.txt": "pwned",
              ".git/config": "tampered",
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const ws: WorkspaceHandle = {
        id: "ws-1",
        branch: "factory/iss-1",
        path: tmp,
        isolated: true,
        changes: [],
        sandbox: {
          plugin: "cloudflare-sandbox",
          endpoint: "https://sandbox.example.workers.dev/exec",
          template: "node-22",
          network: "none",
          workdir: "/workspace",
          read_only: true,
          cleanup: true,
        },
      };

      assert.equal(isRemoteSandbox(ws.sandbox), true);
      const res = await runInRemoteSandbox(ws, "npm test", { NODE_ENV: "test" }, 10_000, false);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout, "remote ok");
      assert.equal(res.containerized, true);

      const sentFiles = (receivedBody as { files?: Record<string, string> } | null)?.files ?? {};
      assert.equal(sentFiles["index.ts"], "export const x = 1;\n");
      assert.equal(sentFiles[".git/config"], undefined);

      // Safe file applied, traversal & .git writes blocked
      assert.equal(await fs.readFile(path.join(tmp, "index.ts"), "utf8"), "export const x = 2;\n");
      assert.equal(await fs.readFile(path.join(tmp, ".git", "config"), "utf8"), "secret");
      await assert.rejects(() => fs.stat(path.resolve(tmp, "../escape.txt")));
    } finally {
      globalThis.fetch = origFetch;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("signs valid RS256 GitHub App JWTs and caches short-lived installation tokens", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const jwt = createGitHubAppJwt("123456", privateKey, 1_700_000_000);
    const parts = jwt.split(".");
    assert.equal(parts.length, 3);
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], "base64url")), true);

    clearGitHubAppTokenCache();
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      fetchCount += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.match(url, /\/app\/installations\/98765\/access_tokens$/);
      return new Response(
        JSON.stringify({
          token: "ghs_ephemeral_installation_token",
          expires_at: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
        }),
        { status: 201 }
      );
    }) as typeof fetch;

    try {
      const t1 = await resolveGitHubAppInstallationToken({
        appId: "123456",
        installationId: "98765",
        privateKeyPem: privateKey,
        apiBase: "https://api.github.com",
      });
      const t2 = await resolveGitHubAppInstallationToken({
        appId: "123456",
        installationId: "98765",
        privateKeyPem: privateKey,
        apiBase: "https://api.github.com",
      });
      assert.equal(t1, "ghs_ephemeral_installation_token");
      assert.equal(t2, "ghs_ephemeral_installation_token");
      assert.equal(fetchCount, 1, "expected second call to hit in-memory cache");
    } finally {
      clearGitHubAppTokenCache();
      globalThis.fetch = origFetch;
    }
  });
});
