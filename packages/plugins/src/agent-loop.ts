import { promises as fs } from "node:fs";
import path from "node:path";
import {
  FileChange,
  PluginContext,
  WorkerInput,
  WorkerResult,
  wrapUntrustedIssueInput,
} from "@ffimpl/core";
import { runInWorkspaceSandbox } from "./docker-sandbox.js";
import {
  buildProviderReasoningFields,
  collectWorkspaceContext,
  ReasoningEffortLevel,
  resolveProviderCredentials,
  resolveReasoningEffort,
} from "./llm-client.js";
import { McpStdioClient } from "./mcp-client.js";
import { assertSafeWorkspacePath } from "./workspace-security.js";

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface TurnResult {
  text: string;
  toolCalls: NormalizedToolCall[];
  inputTokens: number;
  outputTokens: number;
  rawAssistantMessage: unknown;
}

function lineDiffStats(prev: string | undefined, next: string): { added: number; removed: number } {
  const prevLines = prev ? prev.split("\n") : [];
  const nextLines = next.split("\n");
  return {
    added: Math.max(1, nextLines.filter((l) => !prevLines.includes(l)).length),
    removed: prev ? prevLines.filter((l) => !nextLines.includes(l)).length : 0,
  };
}

/**
 * Multi-turn Plan-Act-Observe Coding Agent Loop (StrongDM coding-agent-loop + Stripe Toolshed)
 *
 * Equips live LLM workers (`anthropic/*`, `openai/*`, `gemini/*`, `openai-compat/*`) with:
 *   - Sandboxed workspace tools: `list_files`, `read_file`, `write_file`, `run_command`
 *     (automatically delegating `run_command` into Docker when `sandbox: docker` is configured!)
 *   - Dynamically discovered tools from any stdio MCP servers attached via `worker.mcp_servers`
 */
export async function runAgentToolLoop(
  input: WorkerInput,
  ctx: PluginContext,
  model: string,
  baseUrl?: string
): Promise<WorkerResult> {
  const creds = resolveProviderCredentials(model, baseUrl);
  const apiKey = creds.apiKey;
  if (!apiKey && !baseUrl && !process.env.OPENAI_BASE_URL) {
    throw new Error(
      `Live tool-loop model "${model}" requires ${creds.envVar} in environment (or set base_url).`
    );
  }

  const maxTurns = typeof input.config.max_turns === "number" ? input.config.max_turns : 8;
  const trackedChanges = new Map<string, FileChange>();
  const toolCallLog: Array<{ tool: string; summary: string }> = [];
  const mcpClients: McpStdioClient[] = [];

  try {
    // 1. Built-in sandboxed workspace tools
    const tools: ToolSpec[] = [
      {
        name: "list_files",
        description: "List relative file paths in the isolated workspace repository.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => {
          const snap = await collectWorkspaceContext(input.workspace.path, { maxFiles: 0 });
          return snap.tree.slice(0, 200).join("\n") || "(empty workspace)";
        },
      },
      {
        name: "read_file",
        description: "Read the UTF-8 contents of a file inside the workspace.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "Relative path inside the workspace" } },
          required: ["path"],
        },
        execute: async (args) => {
          const { absPath } = await assertSafeWorkspacePath(
            input.workspace.path,
            String(args.path ?? ""),
            { mode: "read", blockGit: true }
          );
          const content = await fs.readFile(absPath, "utf8");
          return content.slice(0, 24_000);
        },
      },
      {
        name: "write_file",
        description: "Create or overwrite a file inside the workspace with complete file contents.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative path inside the workspace" },
            content: { type: "string", description: "Full UTF-8 file contents" },
          },
          required: ["path", "content"],
        },
        execute: async (args) => {
          const { absPath, relPath: safe } = await assertSafeWorkspacePath(
            input.workspace.path,
            String(args.path ?? ""),
            {
              mode: "write",
              blockGit: true,
              enforceDenyPaths: true,
              denyPaths: ctx.trust?.deny_paths,
            }
          );
          const content = String(args.content ?? "");
          const prev = await fs.readFile(absPath, "utf8").catch(() => undefined);
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, content, "utf8");
          const stats = lineDiffStats(prev, content);
          trackedChanges.set(safe, {
            path: safe,
            content,
            previousContent: prev,
            linesAdded: stats.added,
            linesRemoved: stats.removed,
          });
          return `Wrote ${safe} (+${stats.added}/-${stats.removed} lines)`;
        },
      },
      {
        name: "run_command",
        description:
          "Run a shell command (such as tests or linters) inside the workspace sandbox and inspect stdout/stderr.",
        inputSchema: {
          type: "object",
          properties: { command: { type: "string", description: "Shell command to execute" } },
          required: ["command"],
        },
        execute: async (args) => {
          const command = String(args.command ?? "");
          const res = await runInWorkspaceSandbox(input.workspace, command, {
            FACTORY_ISSUE_ID: input.issue.id,
          });
          const out = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
          return `exit=${res.exitCode}${res.containerized ? " (docker)" : ""}\n${out.slice(0, 6000)}`;
        },
      },
    ];

    // 2. Connect configured stdio MCP servers and dynamically register their tools!
    const attachedServerNames = input.config.mcp_servers ?? [];
    for (const serverName of attachedServerNames) {
      const serverCfg = ctx.mcpServers?.[serverName];
      if (!serverCfg) {
        throw new Error(
          `Worker "${input.workerId}" references unknown MCP server "${serverName}". Define it under top-level \`mcp_servers:\`.`
        );
      }
      const client = new McpStdioClient(serverName, serverCfg, input.workspace.path, {
        scrubEnv: ctx.trust?.scrub_host_env !== false,
        sandbox: input.workspace.sandbox,
      });
      await client.connect();
      mcpClients.push(client);

      const discovered = await client.listTools();
      for (const tool of discovered) {
        const namespaced = `mcp__${serverName}__${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
        tools.push({
          name: namespaced,
          description: `[MCP:${serverName}] ${tool.description ?? tool.name}`,
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
          execute: async (args) => (await client.callTool(tool.name, args)).slice(0, 24_000),
        });
      }
    }

    const toolByName = new Map(tools.map((t) => [t.name, t]));

    const system = [
      `You are an autonomous coding agent (${input.workerId}) working inside an isolated software factory sandbox.`,
      `Use the available tools (read_file, write_file, list_files, run_command, and any MCP tools) to inspect the repo, make minimal clean edits, and verify your changes.`,
      `When finished, reply with a short plain-text summary of what you changed (without calling more tools).`,
      input.config.instructions ? `Additional instructions:\n${input.config.instructions}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const issueSection = input.issue.metadata?.untrustedAuthor
      ? `## Issue ${input.issue.id}\n${wrapUntrustedIssueInput(`Title: ${input.issue.title}\n${input.issue.description}`)}`
      : `## Issue ${input.issue.id}: ${input.issue.title}\n${input.issue.description}`;

    const initialUserPrompt = [
      issueSection,
      input.workspace.agentsMd ? `## Repository AGENTS.md\n${input.workspace.agentsMd}` : "",
      input.workspace.catalogInfo ? `## Service catalog-info.yaml\n${input.workspace.catalogInfo}` : "",
      input.skills.length
        ? `## Loaded Skills\n${input.skills.map((s) => `### ${s.name}\n${s.body}`).join("\n\n")}`
        : "",
      input.feedback.length
        ? `## Verification Feedback (Attempt ${input.attempt})\n${input.feedback
            .map((f) => `- [${f.gateId}] ${f.reason}\n  ${f.details}`)
            .join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    // Provider-specific conversation history
    const messages: unknown[] =
      creds.provider === "gemini"
        ? [{ role: "user", parts: [{ text: initialUserPrompt }] }]
        : [{ role: "user", content: initialUserPrompt }];

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let finalSummary = "";

    const reasoningEffort = resolveReasoningEffort(input.config);

    for (let turn = 1; turn <= maxTurns; turn++) {
      const turnRes = await callProviderTurn(
        creds.provider,
        creds.endpoint,
        creds.apiModel,
        apiKey,
        system,
        messages,
        tools,
        input.config.max_tokens ?? 4096,
        reasoningEffort
      );

      totalInputTokens += turnRes.inputTokens;
      totalOutputTokens += turnRes.outputTokens;
      if (turnRes.text) finalSummary = turnRes.text;

      messages.push(turnRes.rawAssistantMessage);

      if (turnRes.toolCalls.length === 0) {
        break;
      }

      // Execute each requested tool and append results
      const results: Array<{ call: NormalizedToolCall; output: string; isError: boolean }> = [];
      for (const call of turnRes.toolCalls) {
        const spec = toolByName.get(call.name);
        if (!spec) {
          results.push({ call, output: `Unknown tool "${call.name}"`, isError: true });
          continue;
        }
        try {
          const output = await spec.execute(call.args);
          toolCallLog.push({ tool: call.name, summary: output.split("\n")[0].slice(0, 120) });
          results.push({ call, output, isError: false });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          toolCallLog.push({ tool: call.name, summary: `error: ${msg.slice(0, 100)}` });
          results.push({ call, output: `Error: ${msg}`, isError: true });
        }
      }

      if (creds.provider === "anthropic") {
        messages.push({
          role: "user",
          content: results.map((r) => ({
            type: "tool_result",
            tool_use_id: r.call.id,
            content: r.output,
            ...(r.isError ? { is_error: true } : {}),
          })),
        });
      } else if (creds.provider === "gemini") {
        messages.push({
          role: "user",
          parts: results.map((r) => ({
            functionResponse: {
              name: r.call.name,
              response: { result: r.output, isError: r.isError },
            },
          })),
        });
      } else {
        for (const r of results) {
          messages.push({
            role: "tool",
            tool_call_id: r.call.id,
            content: r.output,
          });
        }
      }
    }

    return {
      summary:
        finalSummary.trim().slice(0, 280) ||
        `Tool-loop (${model}) completed ${input.issue.id} with ${toolCallLog.length} tool call(s)`,
      changes: [...trackedChanges.values()],
      tokensUsed: { input: totalInputTokens, output: totalOutputTokens },
      model,
      toolCalls: toolCallLog,
    };
  } finally {
    await Promise.all(mcpClients.map((c) => c.close()));
  }
}

async function callProviderTurn(
  provider: "anthropic" | "openai" | "gemini",
  endpoint: string,
  apiModel: string,
  apiKey: string | undefined,
  system: string,
  messages: unknown[],
  tools: ToolSpec[],
  maxTokens: number,
  reasoningEffort?: ReasoningEffortLevel
): Promise<TurnResult> {
  if (provider === "anthropic") {
    const reasoning = buildProviderReasoningFields("anthropic", reasoningEffort);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey ?? "",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: apiModel,
        max_tokens: maxTokens,
        system,
        ...(reasoning.anthropicBody ?? {}),
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        })),
        messages,
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const blocks = json.content ?? [];
    const text = blocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text!)
      .join("\n");
    const toolCalls: NormalizedToolCall[] = blocks
      .filter((b) => b.type === "tool_use" && b.name)
      .map((b) => ({
        id: b.id ?? `call_${Math.random().toString(36).slice(2, 8)}`,
        name: b.name!,
        args: b.input ?? {},
      }));
    return {
      text,
      toolCalls,
      inputTokens: json.usage?.input_tokens ?? 0,
      outputTokens: json.usage?.output_tokens ?? 0,
      rawAssistantMessage: { role: "assistant", content: blocks },
    };
  }

  if (provider === "gemini") {
    const reasoning = buildProviderReasoningFields("gemini", reasoningEffort);
    const geminiHeaders: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) geminiHeaders["x-goog-api-key"] = apiKey;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: geminiHeaders,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages,
        ...(reasoning.geminiGenerationConfig
          ? { generationConfig: reasoning.geminiGenerationConfig }
          : {}),
        tools: [
          {
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            })),
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Gemini API error (${res.status}): ${await res.text()}`);
    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          role?: string;
          parts?: Array<{ text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }>;
        };
      }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const content = json.candidates?.[0]?.content ?? { role: "model", parts: [] };
    const parts = content.parts ?? [];
    const text = parts
      .filter((p) => typeof p.text === "string")
      .map((p) => p.text!)
      .join("\n");
    const toolCalls: NormalizedToolCall[] = parts
      .filter((p) => Boolean(p.functionCall))
      .map((p, idx) => ({
        id: `gemini_call_${idx}`,
        name: p.functionCall!.name,
        args: p.functionCall!.args ?? {},
      }));
    return {
      text,
      toolCalls,
      inputTokens: json.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: json.usageMetadata?.candidatesTokenCount ?? 0,
      rawAssistantMessage: content,
    };
  }

  // OpenAI / OpenAI-compatible
  const reasoning = buildProviderReasoningFields("openai", reasoningEffort);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: apiModel,
      max_tokens: maxTokens,
      ...(reasoning.openaiBody ?? {}),
      tools: tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      })),
      messages: [{ role: "system", content: system }, ...messages],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`);
  const json = (await res.json()) as {
    choices?: Array<{
      message?: {
        role: string;
        content: string | null;
        tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
      };
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const msg = json.choices?.[0]?.message ?? { role: "assistant", content: "" };
  const toolCalls: NormalizedToolCall[] = (msg.tool_calls ?? []).map((tc) => {
    let parsedArgs: Record<string, unknown> = {};
    if (tc.function.arguments) {
      try {
        const parsed = JSON.parse(tc.function.arguments) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedArgs = parsed as Record<string, unknown>;
        }
      } catch {
        parsedArgs = { __parseError: "Invalid JSON tool arguments" };
      }
    }
    return {
      id: tc.id,
      name: tc.function.name,
      args: parsedArgs,
    };
  });
  return {
    text: msg.content ?? "",
    toolCalls,
    inputTokens: json.usage?.prompt_tokens ?? 0,
    outputTokens: json.usage?.completion_tokens ?? 0,
    rawAssistantMessage: msg,
  };
}
