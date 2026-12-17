import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineFactory, FactoryEngine } from "@ffimpl/core";
import {
  buildDockerRunArgs,
  computeBufferDiffRatio,
  createLinearAgentEventBridge,
  LinearAgentSessionClient,
  mapFactoryEventToLinearActivity,
  McpStdioClient,
  resolveDefaultContainerUser,
  sanitizeVisualRoute,
  validateBrowserVerifyUrl,
} from "../index.js";
import { createDefaultPluginRegistry } from "../registry.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("@ffimpl/plugins (Linear + Docker sandbox + real stdio MCP multi-turn tool loop)", () => {
  it("lists, updates, and creates issues through the Linear GraphQL backlog plugin", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-linear-"));
    const graphqlOps: string[] = [];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables?: Record<string, unknown> };
      graphqlOps.push(body.query.trim().split("\n")[0]);

      if (body.query.includes("ListFactoryIssues")) {
        return jsonResponse({
          data: {
            issues: {
              nodes: [
                {
                  id: "lin-uuid-1",
                  identifier: "ENG-101",
                  title: "Add health helper",
                  description: "Export ping() in src/ping.js",
                  priority: 2,
                  state: { id: "st-todo", name: "Todo", type: "unstarted" },
                  labels: { nodes: [{ name: "factory-ready" }] },
                },
              ],
            },
          },
        });
      }

      if (body.query.includes("TeamStates")) {
        return jsonResponse({
          data: {
            teams: {
              nodes: [
                {
                  id: "team-eng",
                  key: "ENG",
                  states: {
                    nodes: [
                      { id: "st-todo", name: "Todo", type: "unstarted" },
                      { id: "st-prog", name: "In Progress", type: "started" },
                      { id: "st-done", name: "Done", type: "completed" },
                    ],
                  },
                },
              ],
            },
          },
        });
      }

      if (body.query.includes("UpdateIssueState")) {
        return jsonResponse({ data: { issueUpdate: { success: true } } });
      }
      if (body.query.includes("AddComment")) {
        return jsonResponse({ data: { commentCreate: { success: true } } });
      }
      if (body.query.includes("CreateIssue")) {
        return jsonResponse({
          data: {
            issueCreate: {
              success: true,
              issue: {
                id: "lin-uuid-2",
                identifier: "ENG-102",
                title: "Sub-task",
                description: "Created via Linear GraphQL",
              },
            },
          },
        });
      }

      return jsonResponse({ errors: [{ message: "Unhandled GraphQL query" }] }, 400);
    };

    const prevKey = process.env.LINEAR_API_KEY;
    try {
      process.env.LINEAR_API_KEY = "lin_api_test";
      const registry = createDefaultPluginRegistry();
      const linear = registry.getBacklog("linear");
      const cfg = { plugin: "linear", team: "ENG", labels: ["factory-ready"] };
      const ctx = { baseDir: tmpDir, factoryName: "linear-test" };

      const issues = await linear.list(cfg, ctx);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].id, "ENG-101");
      assert.equal(issues[0].status, "todo");

      await linear.updateStatus(cfg, ctx, "ENG-101", "done", "Shipped cleanly");
      const created = await linear.create(cfg, ctx, {
        title: "Sub-task",
        description: "Created via Linear GraphQL",
        parentId: "ENG-101",
      });
      assert.equal(created.id, "ENG-102");
      assert.ok(graphqlOps.some((q) => q.includes("UpdateIssueState")));
      assert.ok(graphqlOps.some((q) => q.includes("AddComment")));
      assert.ok(graphqlOps.some((q) => q.includes("CreateIssue")));
    } finally {
      globalThis.fetch = originalFetch;
      process.env.LINEAR_API_KEY = prevKey;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("connects to a real stdio MCP server and runs a multi-turn Anthropic tool-calling coding loop", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-mcp-"));
    const mcpScript = path.resolve(process.cwd(), "../../examples/09-linear-docker-mcp/mcp/conventions-server.mjs");

    // 1. Direct stdio MCP handshake verification
    const directClient = new McpStdioClient("conventions", { command: "node", args: [mcpScript] }, tmpDir);
    await directClient.connect();
    const discovered = await directClient.listTools();
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].name, "lookup_convention");
    const mcpReply = await directClient.callTool("lookup_convention", { topic: "testing" });
    assert.ok(mcpReply.includes("node:test"));
    await directClient.close();

    // 2. Full multi-turn tool-calling coding loop via FactoryEngine!
    const repoDir = path.join(tmpDir, "repo");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "tests"), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "mcp-demo", type: "module" }),
      "utf8"
    );
    await fs.writeFile(
      path.join(repoDir, "tests/multiply.test.js"),
      `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { multiply } from "../src/multiply.js";\ntest("multiplies", () => assert.equal(multiply(6, 7), 42));\n`,
      "utf8"
    );
    await fs.writeFile(
      path.join(tmpDir, "backlog.jsonl"),
      JSON.stringify({
        id: "ISS-7",
        title: "Implement multiply(a, b)",
        description: "Check conventions MCP tool, implement src/multiply.js, and verify tests pass.",
        status: "todo",
      }) + "\n",
      "utf8"
    );

    let turnCount = 0;
    let sawMcpToolInTurn1 = false;
    let sawMcpResultInTurn2 = false;
    let sawTestPassInTurn3 = false;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      turnCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        tools?: Array<{ name: string }>;
        messages?: Array<{ role: string; content: unknown }>;
      };

      if (turnCount === 1) {
        sawMcpToolInTurn1 = Boolean(
          body.tools?.some((t) => t.name === "mcp__conventions__lookup_convention")
        );
        return jsonResponse({
          content: [
            {
              type: "tool_use",
              id: "call_1",
              name: "mcp__conventions__lookup_convention",
              input: { topic: "testing" },
            },
          ],
          usage: { input_tokens: 500, output_tokens: 80 },
        });
      }

      if (turnCount === 2) {
        const serialized = JSON.stringify(body.messages ?? []);
        sawMcpResultInTurn2 = serialized.includes("[convention:testing]");
        return jsonResponse({
          content: [
            {
              type: "tool_use",
              id: "call_2",
              name: "write_file",
              input: {
                path: "src/multiply.js",
                content: "export function multiply(a, b) {\n  return a * b;\n}\n",
              },
            },
            {
              type: "tool_use",
              id: "call_3",
              name: "run_command",
              input: { command: "node --test" },
            },
          ],
          usage: { input_tokens: 720, output_tokens: 130 },
        });
      }

      const serialized = JSON.stringify(body.messages ?? []);
      sawTestPassInTurn3 = serialized.includes("exit=0");
      return jsonResponse({
        content: [{ type: "text", text: "Checked conventions via MCP, wrote src/multiply.js, and verified node --test passed." }],
        usage: { input_tokens: 810, output_tokens: 60 },
      });
    };

    const prevKey = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
      const config = defineFactory({
        name: "mcp-tool-loop-factory",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        mcp_servers: {
          conventions: { command: "node", args: [mcpScript] },
        },
        workers: {
          coder: {
            plugin: "coding-agent",
            model: "anthropic/claude-sonnet-4-20250514",
            agent_loop: "tool-loop",
            mcp_servers: ["conventions"],
          },
        },
        gates: {
          tests: { plugin: "shell", command: "node --test" },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "verify", gate: "tests" },
          { stage: "release", target: "default" },
        ],
      });

      const engine = new FactoryEngine(config, createDefaultPluginRegistry());
      const report = await engine.run({ baseDir: tmpDir });

      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(turnCount, 3);
      assert.equal(sawMcpToolInTurn1, true);
      assert.equal(sawMcpResultInTurn2, true);
      assert.equal(sawTestPassInTurn3, true);
      const written = await fs.readFile(path.join(repoDir, "src/multiply.js"), "utf8");
      assert.ok(written.includes("a * b"));
    } finally {
      globalThis.fetch = originalFetch;
      process.env.ANTHROPIC_API_KEY = prevKey;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("constructs network-isolated Docker sandbox args and executes shell gates through docker_bin", async () => {
    const args = buildDockerRunArgs(
      "/tmp/worktree-1",
      "npm test",
      { plugin: "docker", image: "node:26-alpine", network: "none", workdir: "/workspace", read_only: true, cleanup: true },
      { FACTORY_ISSUE_ID: "ISS-1" }
    );
    assert.deepEqual(args, [
      "run",
      "--rm",
      "--user",
      resolveDefaultContainerUser(),
      "--network",
      "none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "1g",
      "--cpus",
      "2",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,size=256m",
      "-v",
      "/tmp/worktree-1:/workspace",
      "-w",
      "/workspace",
      "-e",
      "HOME",
      "-e",
      "FACTORY_ISSUE_ID",
      "node:26-alpine",
      "sh",
      "-c",
      "npm test",
    ]);

    // Verify ShellGatePlugin delegates to docker_bin when sandbox.plugin === "docker"
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-docker-"));
    try {
      const fakeDocker = path.join(tmpDir, "fake-docker.sh");
      await fs.writeFile(
        fakeDocker,
        `#!/bin/sh\necho "DOCKER_ARGS:$*"\nexit 0\n`,
        { mode: 0o755 }
      );
      const registry = createDefaultPluginRegistry();
      const gate = registry.getGate("shell");
      const res = await gate.evaluate(
        {
          gateId: "unit-tests",
          config: { plugin: "shell", command: "node --test", hidden_from_workers: false },
          issue: { id: "ISS-1", title: "Test", description: "", status: "in_progress" },
          workspace: {
            id: "ws-1",
            branch: "factory/iss-1",
            path: tmpDir,
            isolated: true,
            changes: [],
            sandbox: {
              plugin: "docker",
              image: "node:26-alpine",
              network: "none",
              workdir: "/workspace",
              read_only: true,
              cleanup: true,
              docker_bin: fakeDocker,
            },
          },
          attempt: 1,
          tokensSpentOnIssue: 0,
        },
        { baseDir: tmpDir, factoryName: "docker-test" }
      );

      assert.equal(res.passed, true);
      assert.equal(res.metrics?.containerized, true);
      assert.ok(res.details?.includes("--network none"));
      assert.ok(res.details?.includes("node:26-alpine"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("streams redacted CloudEvents via LinearAgentSessionClient & createLinearAgentEventBridge", async () => {
    const requests: Array<{ auth: string; query: string; variables: Record<string, unknown> }> = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };
      requests.push({ auth: headers.authorization ?? "", query: body.query, variables: body.variables });
      if (body.query.includes("AgentActivityCreate")) {
        return jsonResponse({ data: { agentActivityCreate: { success: true, agentActivity: { id: "act-1" } } } });
      }
      if (body.query.includes("AgentSessionUpdate")) {
        return jsonResponse({ data: { agentSessionUpdate: { success: true } } });
      }
      return jsonResponse({ data: { agentSessionCreateOnIssue: { success: true, agentSession: { id: "sess-1" } } } });
    };

    const client = new LinearAgentSessionClient({
      token: "lin_oauth_app_token_123",
      apiUrl: "https://api.linear.app/graphql",
      fetchImpl: fakeFetch,
    });

    // Verify Bearer header for OAuth actor=app tokens + secret redaction in activity body
    const act = await client.createActivity("sess-42", {
      type: "thought",
      body: "Checking token ghp_1234567890abcdefghijklmnopqrstuvwxyz before run",
    });
    assert.equal(act.success, true);
    assert.equal(requests[0].auth, "Bearer lin_oauth_app_token_123");
    const sentBody = ((requests[0].variables.input as Record<string, unknown>).content as { body: string }).body;
    assert.doesNotMatch(sentBody, /ghp_1234567890/);
    assert.match(sentBody, /REDACTED/);

    // Verify session update & raw lin_api_ key formatting
    await client.updateSession("sess-42", {
      externalUrls: [{ label: "Control Plane", url: "https://factory.example.com" }],
    });
    assert.ok(requests[1].query.includes("AgentSessionUpdate"));

    const apiKeyClient = new LinearAgentSessionClient({
      token: "lin_api_personal_key",
      fetchImpl: fakeFetch,
    });
    await apiKeyClient.createSessionOnIssue("issue-uuid-1");
    assert.equal(requests[2].auth, "lin_api_personal_key");

    // Verify CloudEvents -> Linear AgentActivity mapping & bridge throttling
    const humanGateMapped = mapFactoryEventToLinearActivity({
      specversion: "1.0",
      datacontenttype: "application/json",
      id: "ev-h",
      source: "factory://demo",
      type: "factory.gate.evaluated",
      time: new Date().toISOString(),
      data: { gateId: "approval", passed: false, needsHuman: true, reason: "Awaiting maintainer" },
    });
    assert.equal(humanGateMapped?.content.type, "elicitation");

    const bridge = createLinearAgentEventBridge(client, "sess-42", { progressThrottleMs: 60_000 });
    const baseEv = {
      specversion: "1.0" as const,
      datacontenttype: "application/json" as const,
      source: "factory://demo",
      time: new Date().toISOString(),
    };
    bridge.onEvent({ ...baseEv, id: "e1", type: "factory.issue.claimed", data: { issueId: "ENG-9", title: "Fix auth" } });
    bridge.onEvent({ ...baseEv, id: "e2", type: "factory.worker.progress", data: { tool: "edit", path: "src/a.ts" } });
    bridge.onEvent({ ...baseEv, id: "e3", type: "factory.worker.progress", data: { tool: "edit", path: "src/b.ts" } });
    bridge.onEvent({ ...baseEv, id: "e4", type: "factory.issue.completed", data: { issueId: "ENG-9", attempts: 1 } });
    await bridge.flush();

    assert.equal(bridge.stats.sent, 3);
    assert.equal(bridge.stats.droppedProgress, 1);
    assert.equal(bridge.stats.failed, 0);
  });

  it("v0.5.0: enforces SSRF/path safety and captures visual artifacts in BrowserVerifyGatePlugin", async () => {
    // 1. SSRF & route safety guards
    assert.throws(() => validateBrowserVerifyUrl("http://169.254.169.254/latest/meta-data"), /SSRF protection/i);
    assert.throws(() => validateBrowserVerifyUrl("file:///etc/passwd"), /http:\/\/ or https:\/\//i);
    assert.throws(() => validateBrowserVerifyUrl("http://user:pass@127.0.0.1:4173"), /credentials/i);
    assert.equal(validateBrowserVerifyUrl("http://127.0.0.1:4173").hostname, "127.0.0.1");
    assert.equal(validateBrowserVerifyUrl("https://staging.example.com", true).hostname, "staging.example.com");
    assert.throws(() => sanitizeVisualRoute("https://evil.example/"), /relative path/i);
    assert.equal(sanitizeVisualRoute("pricing"), "/pricing");

    assert.equal(computeBufferDiffRatio(Buffer.from("abcd"), Buffer.from("abcd")), 0);
    assert.equal(computeBufferDiffRatio(Buffer.from("abcd"), Buffer.from("abXX")), 0.5);

    // 2. End-to-end capture_command run producing PNG screenshot + manifest.json + failure threshold checks
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-browser-verify-"));
    try {
      const captureScript = path.join(tmpDir, "capture.mjs");
      await fs.writeFile(
        captureScript,
        `import fs from "node:fs";
import path from "node:path";
const outDir = process.env.FFIMPL_ARTIFACTS_DIR;
// Minimal valid 1x1 PNG header bytes
const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
fs.writeFileSync(path.join(outDir, "home.png"), png);
const failConsole = process.env.SIM_CONSOLE_ERR === "1" ? 2 : 0;
console.log(JSON.stringify({
  captures: [{
    route: "/",
    file: "home.png",
    httpStatus: 200,
    consoleErrors: failConsole,
    errorMessages: failConsole ? ["TypeError: undefined is not a function"] : [],
    pixelDiffRatio: 0.02
  }]
}));
`,
        "utf8"
      );

      const registry = createDefaultPluginRegistry();
      const gate = registry.getGate("browser-verify");
      const baseInput = {
        gateId: "visual",
        issue: { id: "GH-55", title: "Polish header", description: "", status: "in_progress" as const },
        workspace: { id: "ws-v", branch: "factory/gh-55", path: tmpDir, isolated: true, changes: [] },
        attempt: 1,
        tokensSpentOnIssue: 0,
      };

      const passRes = await gate.evaluate(
        {
          ...baseInput,
          config: {
            plugin: "browser-verify",
            hidden_from_workers: false,
            url: "http://127.0.0.1:4173",
            routes: ["/"],
            capture_command: `node ${JSON.stringify(captureScript)}`,
            max_pixel_diff_ratio: 0.05,
          },
        },
        { baseDir: tmpDir, factoryName: "visual-demo" }
      );
      assert.equal(passRes.passed, true);
      assert.equal(passRes.artifacts?.length, 1);
      assert.equal(passRes.artifacts?.[0].kind, "screenshot");
      assert.equal(passRes.artifacts?.[0].path, "home.png");
      const manifestRaw = await fs.readFile(
        path.join(tmpDir, ".factory", "artifacts", "GH-55", "browser-verify", "manifest.json"),
        "utf8"
      );
      assert.match(manifestRaw, /"engine": "capture-command"/);

      // Exceeding max_pixel_diff_ratio fails gate cleanly
      const failDiffRes = await gate.evaluate(
        {
          ...baseInput,
          config: {
            plugin: "browser-verify",
            hidden_from_workers: false,
            url: "http://127.0.0.1:4173",
            routes: ["/"],
            capture_command: `node ${JSON.stringify(captureScript)}`,
            max_pixel_diff_ratio: 0.01,
          },
        },
        { baseDir: tmpDir, factoryName: "visual-demo" }
      );
      assert.equal(failDiffRes.passed, false);
      assert.match(failDiffRes.reason, /visual diff 2\.0% exceeded max 1\.0%/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
