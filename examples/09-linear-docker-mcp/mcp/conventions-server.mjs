#!/usr/bin/env node
import readline from "node:readline";

/**
 * Minimal zero-dependency stdio MCP server (JSON-RPC 2.0).
 *
 * Exposes an internal "engineering conventions / runbook" lookup tool that
 * coding agents can discover via `tools/list` and invoke via `tools/call`
 * (the Stripe Toolshed / AAIF MCP pattern).
 */
const CONVENTIONS = {
  logging: "Use structured JSON logs with correlationId; never log tokens or PII.",
  errors: "Return typed error objects with stable machine-readable error codes.",
  testing: "Prefer pure functions in src/ with deterministic node:test specs in tests/.",
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Notifications have no id and expect no reply
  if (msg.id === undefined) return;

  if (msg.method === "initialize") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "conventions-mcp", version: "0.1.0" },
        },
      }) + "\n"
    );
    return;
  }

  if (msg.method === "tools/list") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "lookup_convention",
              description: "Look up internal engineering conventions for a topic (logging, errors, testing).",
              inputSchema: {
                type: "object",
                properties: {
                  topic: { type: "string", enum: ["logging", "errors", "testing"] },
                },
                required: ["topic"],
              },
            },
          ],
        },
      }) + "\n"
    );
    return;
  }

  if (msg.method === "tools/call") {
    const topic = String(msg.params?.arguments?.topic ?? "testing");
    const guidance = CONVENTIONS[topic] ?? "No specific rule found; keep changes minimal and tested.";
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: `[convention:${topic}] ${guidance}` }],
        },
      }) + "\n"
    );
    return;
  }

  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    }) + "\n"
  );
});
