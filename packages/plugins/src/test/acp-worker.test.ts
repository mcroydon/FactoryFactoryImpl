import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { estimateCostUsd } from "@ffimpl/core";
import {
  AcpWorkerPlugin,
  buildAcpPrompt,
  buildAgentPrompt,
  buildProviderReasoningFields,
  callLlmJson,
  CliAgentWorkerPlugin,
  createDefaultPluginRegistry,
  evaluateAcpPermission,
  resolveAcpCommand,
  resolveReasoningEffort,
} from "../index.js";

const execFileAsync = promisify(execFile);

/**
 * Tiny deterministic ACP JSON-RPC 2.0 mock agent spawned over stdio.
 * Exercises initialize, session/new (mcpServers), session/set_model, session/prompt,
 * fs/read_text_file, fs/write_text_file (including deny_paths & traversal probes),
 * session/request_permission, and session/update streaming.
 */
const MOCK_ACP_AGENT_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let nextReqId = 100;
const pending = new Map();
let sawInitCaps = null;
let sawMcpServers = [];
let sawModel = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function callClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function handleAgentRequest(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    sawInitCaps = params.clientCapabilities;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp-agent", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "session/new") {
    sawMcpServers = params.mcpServers || [];
    send({ jsonrpc: "2.0", id, result: { sessionId: "sess-mock-1" } });
    return;
  }

  if (method === "session/set_model") {
    sawModel = params.modelId;
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const readOnlyRun = !sawInitCaps?.fs?.writeTextFile;

    // 1. Read an existing file inside the workspace
    const existing = await callClient("fs/read_text_file", { path: "README.md" });

    // 2. Attempt path traversal read -> must be rejected by client
    let traversalBlocked = false;
    try {
      await callClient("fs/read_text_file", { path: "../outside-secret.txt" });
    } catch {
      traversalBlocked = true;
    }

    // 3. Attempt deny_paths write -> must be rejected in-flight before touching disk
    let denyPathBlocked = false;
    try {
      await callClient("fs/write_text_file", {
        path: ".github/workflows/ci.yml",
        content: "name: pwned\\n",
      });
    } catch {
      denyPathBlocked = true;
    }

    // 4. Ask permission for terminal execute -> must be rejected by default
    const execPerm = await callClient("session/request_permission", {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "tc-exec", title: "Run bash command", kind: "execute" },
      options: [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });

    if (readOnlyRun) {
      // Attempt write in readOnly mode -> must be denied
      let roWriteBlocked = false;
      try {
        await callClient("fs/write_text_file", { path: "src/hello.js", content: "bad\\n" });
      } catch {
        roWriteBlocked = true;
      }
      const scoutJson = JSON.stringify({
        proposals: [
          {
            title: "Add ACP telemetry span",
            description: "Wire ACP session/update events into live inspector.",
            priority: "medium",
          },
        ],
        meta: { roWriteBlocked, traversalBlocked, execOutcome: execPerm.outcome.optionId },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: scoutJson } },
        },
      });
      send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 45 } },
      });
      return;
    }

    // 5. Ask permission for allowed workspace edit -> must be approved
    const editPerm = await callClient("session/request_permission", {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: "tc-edit",
        title: "Write src/hello.js",
        kind: "edit",
        locations: [{ path: "src/hello.js" }],
      },
      options: [
        { optionId: "allow", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ],
    });

    if (editPerm.outcome.optionId === "allow") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-edit",
            kind: "edit",
            title: "Write src/hello.js",
            locations: [{ path: "src/hello.js" }],
          },
        },
      });
      await callClient("fs/write_text_file", {
        path: "src/hello.js",
        content: \`export const greeting = "hello from acp (\${sawModel})";\\n\`,
      });
    }

    const summary = JSON.stringify({
      readmeLen: existing.content.length,
      traversalBlocked,
      denyPathBlocked,
      execOption: execPerm.outcome.optionId,
      editOption: editPerm.outcome.optionId,
      mcpCount: sawMcpServers.length,
      model: sawModel,
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 90 } },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  const msg = JSON.parse(trimmed);
  if (msg.method && msg.id !== undefined) {
    handleAgentRequest(msg).catch((err) => {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err.message || err) } });
    });
  } else if (msg.id !== undefined && pending.has(msg.id)) {
    const waiter = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message));
    else waiter.resolve(msg.result);
  }
});
`;

async function initTempGitRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@ffimpl.local"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "FFImpl Test"], { cwd: dir });
  await fs.writeFile(path.join(dir, "README.md"), "# Demo Repo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: dir });
  return dir;
}

describe("@ffimpl/plugins (ACP — Agent Client Protocol worker & presets)", () => {
  it("resolves built-in ACP presets (agy, opencode, goose, copilot, cursor, gemini-acp, claude-acp, codex-acp) and generic acp", () => {
    assert.equal(resolveAcpCommand("agy", { model: "gemini-4-neon-high" }).bin, "agy");
    assert.deepEqual(resolveAcpCommand("agy", { model: "gemini-4-neon-high" }).args, ["acp"]);
    assert.equal(createDefaultPluginRegistry().getWorker("agy").name, "agy");

    assert.deepEqual(resolveAcpCommand("opencode", {}), {
      bin: "opencode",
      args: ["acp"],
      preserveEnvKeys: resolveAcpCommand("opencode", {}).preserveEnvKeys,
    });
    assert.equal(resolveAcpCommand("goose", {}).bin, "goose");
    assert.deepEqual(resolveAcpCommand("goose", {}).args, ["acp"]);
    assert.equal(resolveAcpCommand("copilot", {}).bin, "copilot");
    assert.deepEqual(resolveAcpCommand("copilot", {}).args, ["--acp", "--stdio"]);
    assert.equal(resolveAcpCommand("cursor", {}).bin, "cursor-agent");
    assert.deepEqual(resolveAcpCommand("cursor", {}).args, ["acp"]);
    assert.equal(resolveAcpCommand("gemini-acp", { model: "gemini-2.5-pro" }).bin, "gemini");
    assert.deepEqual(resolveAcpCommand("gemini-acp", { model: "gemini-2.5-pro" }).args, [
      "--acp",
      "-m",
      "gemini-2.5-pro",
    ]);
    assert.equal(resolveAcpCommand("claude-acp", {}).bin, "claude-agent-acp");
    assert.equal(resolveAcpCommand("codex-acp", {}).bin, "codex-acp");

    const custom = resolveAcpCommand("acp", { command: "kimi acp", args: ["--verbose"] });
    assert.equal(custom.bin, "kimi");
    assert.deepEqual(custom.args, ["acp", "--verbose"]);

    assert.throws(() => resolveAcpCommand("acp", {}), /requires `command`/);
  });

  it("maps reasoning_effort / thinking_level across Gemini, Anthropic, and OpenAI payloads and estimates Gemini 4 / Opus 5.6 costs", async () => {
    assert.equal(resolveReasoningEffort({ thinking_level: "high" }), "high");
    assert.equal(resolveReasoningEffort({ reasoning_effort: "xhigh" }), "xhigh");
    assert.equal(resolveReasoningEffort({}), undefined);

    assert.deepEqual(buildProviderReasoningFields("gemini", "high"), {
      geminiGenerationConfig: { thinkingConfig: { thinkingLevel: "high" } },
    });
    assert.deepEqual(buildProviderReasoningFields("gemini", "max"), {
      geminiGenerationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } },
    });
    assert.deepEqual(buildProviderReasoningFields("anthropic", "high"), {
      anthropicBody: { output_config: { effort: "high" } },
    });
    assert.deepEqual(buildProviderReasoningFields("anthropic", "xhigh"), {
      anthropicBody: { output_config: { effort: "max" } },
    });
    assert.deepEqual(buildProviderReasoningFields("openai", "xhigh"), {
      openaiBody: { reasoning_effort: "high" },
    });
    assert.deepEqual(buildProviderReasoningFields("gemini", "none"), {});

    // Verify Gemini 4 Neon/Carbon & Claude Opus 5.6 cost estimation
    assert.equal(estimateCostUsd("anthropic/claude-opus-5-6", 1_000_000, 0), 15);
    assert.equal(estimateCostUsd("gemini/gemini-4-neon", 1_000_000, 0), 1.5);
    assert.equal(estimateCostUsd("gemini/gemini-4-carbon", 1_000_000, 0), 3);

    // Verify callLlmJson sends thinkingConfig.thinkingLevel for Gemini and output_config.effort for Anthropic
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push({ url, body });
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: '{"ok":true}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      await callLlmJson({
        model: "gemini/gemini-4-neon",
        apiKey: "test-gemini-key",
        system: "Return JSON",
        prompt: "hi",
        reasoningEffort: "high",
      });
      await callLlmJson({
        model: "anthropic/claude-opus-5-6",
        apiKey: "test-anthropic-key",
        system: "Return JSON",
        prompt: "hi",
        reasoningEffort: "high",
      });

      assert.equal(capturedBodies.length, 2);
      assert.ok(capturedBodies[0].url.includes("/models/gemini-4-neon:generateContent"));
      assert.deepEqual(
        (capturedBodies[0].body.generationConfig as Record<string, unknown>).thinkingConfig,
        { thinkingLevel: "high" }
      );
      assert.equal(capturedBodies[1].body.model, "claude-opus-5-6");
      assert.deepEqual(capturedBodies[1].body.output_config, { effort: "high" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces readOnly, deny_paths, path confinement, and terminal policy in evaluateAcpPermission", () => {
    const opts = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "reject", kind: "reject_once" },
    ];
    const basePolicy = {
      workspaceRoot: "/tmp/ws",
      readOnly: false,
      denyPaths: [".github/workflows/**", "factory.yml"],
      allowTerminal: false,
    };

    // Allowed workspace edit
    const okEdit = evaluateAcpPermission(
      { toolCall: { kind: "edit", title: "Edit src/a.ts", locations: [{ path: "src/a.ts" }] }, options: opts },
      basePolicy
    );
    assert.equal(okEdit.allowed, true);
    assert.deepEqual(okEdit.outcome, { outcome: "selected", optionId: "allow" });

    // Blocked deny_paths edit
    const badDeny = evaluateAcpPermission(
      {
        toolCall: { kind: "edit", title: "Edit CI", locations: [{ path: ".github/workflows/ci.yml" }] },
        options: opts,
      },
      basePolicy
    );
    assert.equal(badDeny.allowed, false);
    assert.match(badDeny.reason ?? "", /deny_paths/);
    assert.deepEqual(badDeny.outcome, { outcome: "selected", optionId: "reject" });

    // Blocked workspace escape
    const badEscape = evaluateAcpPermission(
      { toolCall: { kind: "read", title: "Read /etc/passwd", rawInput: { path: "../../etc/passwd" } }, options: opts },
      basePolicy
    );
    assert.equal(badEscape.allowed, false);
    assert.match(badEscape.reason ?? "", /escapes isolated workspace/);

    // Blocked terminal by default, allowed when allowTerminal=true
    const badExec = evaluateAcpPermission(
      { toolCall: { kind: "execute", title: "Run shell" }, options: opts },
      basePolicy
    );
    assert.equal(badExec.allowed, false);
    const okExec = evaluateAcpPermission(
      { toolCall: { kind: "execute", title: "Run shell" }, options: opts },
      { ...basePolicy, allowTerminal: true }
    );
    assert.equal(okExec.allowed, true);

    // Blocked edit in readOnly scout mode
    const badRo = evaluateAcpPermission(
      { toolCall: { kind: "edit", title: "Edit src/a.ts", locations: [{ path: "src/a.ts" }] }, options: opts },
      { ...basePolicy, readOnly: true }
    );
    assert.equal(badRo.allowed, false);
    assert.match(badRo.reason ?? "", /read-only/);

    // Verify worker.instructions forwarding & automatic no-terminal ACP guidance
    const sampleInput = {
      workerId: "coder",
      issue: { id: "GH-5", title: "Add tests", description: "Add boundary tests", status: "in_progress" as const },
      workspace: { id: "ws-1", branch: "factory/gh-5", path: "/tmp/ws", isolated: true, changes: [] },
      config: {
        plugin: "agy",
        model: "gemini-4-neon-high",
        instructions: "Prefer minimal focused unit tests.",
        skills: [],
        tools: [],
        mcp_servers: [],
        agent_loop: "auto" as const,
        max_turns: 8,
      },
      attempt: 1,
      feedback: [],
      skills: [],
      priorNotes: [],
    };
    const cliPrompt = buildAgentPrompt(sampleInput);
    assert.match(cliPrompt, /Worker Instructions:\nPrefer minimal focused unit tests\./);

    const acpNoTerm = buildAcpPrompt(sampleInput, false);
    assert.match(acpNoTerm, /Terminal\/shell command execution is disabled by factory policy/);
    assert.match(acpNoTerm, /Prefer minimal focused unit tests\./);

    const acpWithTerm = buildAcpPrompt(sampleInput, true);
    assert.doesNotMatch(acpWithTerm, /Terminal\/shell command execution is disabled/);

    const acpReadOnly = buildAcpPrompt({ ...sampleInput, readOnly: true }, false);
    assert.doesNotMatch(acpReadOnly, /automatically runs build, lint, and test verification gates/);
  });

  it("executes a full stdio JSON-RPC ACP lifecycle (edit mode, readOnly scout mode, and transport: acp delegation)", async () => {
    const repoDir = await initTempGitRepo("ffimpl-acp-e2e-");
    const agentScriptPath = path.join(os.tmpdir(), `ffimpl-mock-acp-${Date.now()}.cjs`);
    await fs.writeFile(agentScriptPath, MOCK_ACP_AGENT_SCRIPT, "utf8");

    try {
      const acpWorker = new AcpWorkerPlugin("acp");
      const baseCtx = {
        baseDir: repoDir,
        factoryName: "acp-demo",
        mcpServers: {
          docs: { command: "node", args: ["mcp-docs.js"], env: { DOCS_ENV: "1" } },
        },
        trust: {
          authorized_actors: ["alice"],
          allowed_associations: ["OWNER" as const],
          issue_policy: "authorized-only" as const,
          require_approver_match: true,
          deny_paths: [".github/workflows/**", "factory.yml"],
          scrub_host_env: true,
        },
      };

      // 1) Normal edit run via AcpWorkerPlugin (including live progress callback)
      const progressEvents: Array<{ kind: string; tool?: string; path?: string; message: string }> = [];
      const res = await acpWorker.execute(
        {
          workerId: "coder",
          issue: { id: "GH-1", title: "Add greeting", description: "Create src/hello.js", status: "in_progress" },
          workspace: { id: "ws-1", branch: "factory/gh-1", path: repoDir, isolated: true, changes: [] },
          config: {
            plugin: "acp",
            command: process.execPath,
            args: [agentScriptPath],
            model: "ollama/qwen2.5-coder:32b",
            skills: [],
            tools: [],
            mcp_servers: ["docs"],
            agent_loop: "auto",
            max_turns: 8,
          },
          attempt: 1,
          feedback: [],
          skills: [],
          priorNotes: [],
        },
        { ...baseCtx, onProgress: (p) => progressEvents.push(p) }
      );
      assert.ok(progressEvents.some((p) => p.kind === "tool_call" && p.path === "src/hello.js"));

      assert.equal(res.tokensUsed.input, 250);
      assert.equal(res.tokensUsed.output, 90);
      assert.equal(res.model, "ollama/qwen2.5-coder:32b");
      assert.equal(res.changes.length, 1);
      assert.equal(res.changes[0].path, "src/hello.js");
      assert.match(res.changes[0].content, /hello from acp \(ollama\/qwen2\.5-coder:32b\)/);

      // Verify deny_paths file was blocked in-flight and NEVER touched disk
      const workflowExists = await fs
        .access(path.join(repoDir, ".github/workflows/ci.yml"))
        .then(() => true)
        .catch(() => false);
      assert.equal(workflowExists, false);

      const agentReport = JSON.parse(res.rawOutput ?? "{}") as {
        traversalBlocked: boolean;
        denyPathBlocked: boolean;
        execOption: string;
        editOption: string;
        mcpCount: number;
        model: string;
      };
      assert.equal(agentReport.traversalBlocked, true);
      assert.equal(agentReport.denyPathBlocked, true);
      assert.equal(agentReport.execOption, "reject");
      assert.equal(agentReport.editOption, "allow");
      assert.equal(agentReport.mcpCount, 1);
      assert.equal(agentReport.model, "ollama/qwen2.5-coder:32b");

      // 2) Read-only scout run via CliAgentWorkerPlugin delegating with `transport: "acp"`
      const cliWorker = new CliAgentWorkerPlugin("claude-code");
      const scoutRes = await cliWorker.execute(
        {
          workerId: "coder",
          issue: { id: "SCOUT-1", title: "Scout backlog", description: "Propose next tasks", status: "in_progress" },
          workspace: { id: "ws-2", branch: "factory/scout", path: repoDir, isolated: true, changes: [] },
          config: {
            plugin: "claude-code",
            transport: "acp",
            command: process.execPath,
            args: [agentScriptPath],
            skills: [],
            tools: [],
            mcp_servers: [],
            agent_loop: "auto",
            max_turns: 8,
          },
          attempt: 1,
          feedback: [],
          skills: [],
          priorNotes: [],
          readOnly: true,
        },
        baseCtx
      );

      assert.equal(scoutRes.changes.length, 0);
      assert.equal(scoutRes.tokensUsed.input, 120);
      assert.equal(scoutRes.tokensUsed.output, 45);
      const scoutParsed = JSON.parse(scoutRes.rawOutput ?? "{}") as {
        proposals: Array<{ title: string }>;
        meta: { roWriteBlocked: boolean; traversalBlocked: boolean; execOutcome: string };
      };
      assert.equal(scoutParsed.proposals[0].title, "Add ACP telemetry span");
      assert.equal(scoutParsed.meta.roWriteBlocked, true);
      assert.equal(scoutParsed.meta.traversalBlocked, true);
      assert.equal(scoutParsed.meta.execOutcome, "reject");
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
      await fs.rm(agentScriptPath, { force: true });
    }
  });
});
