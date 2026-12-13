import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildOtlpTracePayload,
  defineFactory,
  estimateCostUsd,
  exportOtlpTraces,
  FactoryEngine,
} from "@ffimpl/core";
import { FileStateStore } from "../file-state.js";
import { createDefaultPluginRegistry } from "../registry.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("@ffimpl/plugins (leases, llm-judge, digital twins, async Slack/PR approvals, OTLP & USD cost)", () => {
  it("enforces crash-safe FileStateStore leases, pauses at human gate with Slack alert, and resumes after async approval", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-state-"));
    const slackMessages: string[] = [];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("hooks.slack.com")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        slackMessages.push(body.text ?? "");
        return new Response("ok", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    try {
      const repoDir = path.join(tmpDir, "repo");
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(path.join(repoDir, "src/index.js"), "export const ok = true;\n", "utf8");
      await fs.writeFile(
        path.join(tmpDir, "backlog.jsonl"),
        JSON.stringify({
          id: "ISS-50",
          title: "Add billing helper",
          description: "Export charge()",
          status: "todo",
          spec: { targetFile: "src/billing.js", fixedCode: "export function charge(n) { return n; }\n" },
        }) + "\n",
        "utf8"
      );

      const stateStore = new FileStateStore(path.join(tmpDir, ".factory/state.json"));

      // 1. Verify another worker holding a live lease prevents double-claiming!
      const leased = await stateStore.acquireLease("approval-factory", "ISS-50", "other-daemon", 60_000);
      assert.equal(leased, true);

      const config = defineFactory({
        name: "approval-factory",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: {
          coder: { plugin: "coding-agent", model: "mock-sonnet" },
        },
        gates: {
          approval: {
            plugin: "human",
            mode: "required",
            slack_webhook: "https://hooks.slack.com/services/T00/B00/XXX",
          },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "approve", gate: "approval" },
          { stage: "release", target: "default" },
        ],
      });

      const engine = new FactoryEngine(config, createDefaultPluginRegistry());
      const skippedRun = await engine.run({ baseDir: tmpDir, stateStore, ownerId: "worker-2" });
      assert.equal(skippedRun.outcomes.length, 0);
      assert.ok(skippedRun.events.some((e) => e.type === "factory.lease.skipped"));

      // Release lease -> run pauses at human gate & sends Slack webhook!
      await stateStore.releaseLease("approval-factory", "ISS-50", "other-daemon");
      const pausedRun = await engine.run({ baseDir: tmpDir, stateStore, ownerId: "worker-2" });
      assert.equal(pausedRun.outcomes.length, 1);
      assert.equal(pausedRun.outcomes[0].finalStatus, "in_review");
      assert.ok(pausedRun.totalCostUsd > 0);
      assert.equal(slackMessages.length, 1);
      assert.ok(slackMessages[0].includes("ISS-50"));

      // 2. Record async approval (same as `ffimpl approve ISS-50`) -> next run resumes on the EXACT preserved worktree
      //    without re-running the coding agent (F-31) & ships the reviewed code!
      await stateStore.recordApproval("approval-factory", {
        issueId: "ISS-50",
        gateId: "*",
        approvedBy: "operator",
        approvedAt: new Date().toISOString(),
      });

      const resumedRun = await engine.run({ baseDir: tmpDir, stateStore, ownerId: "worker-2" });
      assert.equal(resumedRun.outcomes.length, 1);
      assert.equal(resumedRun.outcomes[0].finalStatus, "done");
      assert.equal(resumedRun.releases.length, 1);
      assert.equal(resumedRun.totalCostUsd, 0, "resumed human-approved run must not re-run coding agent");
      assert.equal(
        resumedRun.events.some((e) => e.type === "factory.worker.completed"),
        false,
        "resumed run must ship reviewed worktree directly without re-invoking coder"
      );
    } finally {
      globalThis.fetch = originalFetch;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("evaluates probabilistic satisfaction with llm-judge, boots Digital Twins, and exports OTLP traces + USD cost", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-dtu-judge-"));
    let judgeCalls = 0;
    let otlpPosts = 0;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith("/v1/messages")) {
        judgeCalls += 1;
        // Attempt 1 fails rubric (0.60 < 0.85), Attempt 2 passes (0.95 >= 0.85)
        return jsonResponse({
          content: [
            {
              type: "text",
              text: JSON.stringify(
                judgeCalls === 1
                  ? {
                      score: 0.6,
                      summary: "Missing input validation",
                      criteriaResults: [{ criterion: "Validates inputs", met: false, note: "Add guard" }],
                    }
                  : {
                      score: 0.95,
                      summary: "All behavioral criteria satisfied",
                      criteriaResults: [{ criterion: "Validates inputs", met: true, note: "Clean guard" }],
                    }
              ),
            },
          ],
          usage: { input_tokens: 600, output_tokens: 120 },
        });
      }

      if (url.endsWith("/v1/traces")) {
        otlpPosts += 1;
        const payload = JSON.parse(String(init?.body ?? "{}")) as { resourceSpans?: unknown[] };
        assert.ok(Array.isArray(payload.resourceSpans) && payload.resourceSpans.length === 1);
        return new Response("{}", { status: 200 });
      }

      return new Response("not found", { status: 404 });
    };

    const prevKey = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
      const repoDir = path.join(tmpDir, "repo");
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(path.join(repoDir, "src/empty.js"), "export {};\n", "utf8");
      await fs.writeFile(
        path.join(tmpDir, "backlog.jsonl"),
        JSON.stringify({
          id: "ISS-77",
          title: "Implement payment client against Digital Twin",
          description: "Validate amount > 0",
          status: "todo",
          spec: {
            targetFile: "src/pay.js",
            attempt1Code: "export function pay(n) { return n; }\n",
            fixedCode: "export function pay(n) { if (n <= 0) throw new Error('invalid'); return n; }\n",
          },
        }) + "\n",
        "utf8"
      );

      const config = defineFactory({
        name: "dtu-judge-factory",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        twins: {
          payments: {
            plugin: "mock",
            ready_url: "http://twin.payments.local/health",
            env: { PAYMENTS_MODE: "twin" },
          },
        },
        workers: {
          coder: { plugin: "coding-agent", model: "mock-sonnet" },
        },
        gates: {
          twinCheck: {
            plugin: "shell",
            command: `node -e 'if (process.env.PAYMENTS_MODE !== "twin" || !process.env.TWIN_PAYMENTS_URL) process.exit(1);'`,
          },
          satisfaction: {
            plugin: "llm-judge",
            model: "anthropic/claude-sonnet-4-20250514",
            min_score: 0.85,
            criteria: ["Validates inputs", "Exports pay()"],
          },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          {
            stage: "verify",
            gates: ["twinCheck", "satisfaction"],
            on_fail: { goto: "code", max_retries: 2, feedback: true },
          },
          { stage: "release", target: "default" },
        ],
      });

      const engine = new FactoryEngine(config, createDefaultPluginRegistry());
      const report = await engine.run({ baseDir: tmpDir });

      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(report.outcomes[0].attempts, 2);
      assert.equal(judgeCalls, 2);
      assert.ok(report.events.some((e) => e.type === "factory.twin.started"));
      assert.ok(report.events.some((e) => e.type === "factory.twin.stopped"));
      assert.ok(report.totalCostUsd > 0);
      assert.equal(report.costPerDoneIssueUsd, report.totalCostUsd);
      assert.ok(estimateCostUsd("anthropic/claude-sonnet-4-20250514", 1_000_000, 0) === 3);

      // Verify OTLP payload + live HTTP export!
      const otlp = buildOtlpTracePayload(report.events, config.name);
      assert.ok(Array.isArray(otlp.resourceSpans));
      const exp = await exportOtlpTraces(report.events, config.name, "http://otel.local:4318");
      assert.equal(exp.ok, true);
      assert.equal(otlpPosts, 1);
    } finally {
      globalThis.fetch = originalFetch;
      process.env.ANTHROPIC_API_KEY = prevKey;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
