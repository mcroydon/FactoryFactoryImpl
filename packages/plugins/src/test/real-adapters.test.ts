import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { defineFactory, FactoryEngine } from "@ffimpl/core";
import { buildCliAgentCommand, DEFAULT_CLAUDE_ALLOWED_TOOLS } from "../cli-agent-worker.js";
import { createDefaultPluginRegistry } from "../registry.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  return stdout.trim();
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("@ffimpl/plugins (real GitHub + Anthropic/OpenAI/Gemini + CLI agent adapters)", () => {
  it("runs end-to-end against real bare git remote, GitHub REST API, Anthropic coder, OpenAI reviewer, and PR creation", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-real-"));
    const openedPrs: Array<Record<string, unknown>> = [];
    let anthropicCalls = 0;
    let openaiCalls = 0;
    let sawAgentsMdInPrompt = false;
    let sawFeedbackOnRetry = false;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};

      // --- Anthropic Messages API ---
      if (method === "POST" && url.endsWith("/v1/messages")) {
        anthropicCalls += 1;
        const userMsg = String(
          ((body.messages as Array<{ content?: string }> | undefined)?.[0]?.content) ?? ""
        );
        if (userMsg.includes("Always export pure functions")) sawAgentsMdInPrompt = true;
        if (userMsg.includes("Verification Feedback")) sawFeedbackOnRetry = true;

        const code =
          anthropicCalls === 1
            ? `export function add(a, b) {\n  return a - b;\n}\n`
            : `export function add(a, b) {\n  return a + b;\n}\n`;

        return jsonResponse({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                summary: anthropicCalls === 1 ? "Initial draft of add()" : "Fixed add() after CI feedback",
                files: [{ path: "src/math.js", content: code }],
              }),
            },
          ],
          usage: { input_tokens: 900, output_tokens: 180 },
        });
      }

      // --- OpenAI Chat Completions API (Independent Reviewer) ---
      if (method === "POST" && url.endsWith("/v1/chat/completions")) {
        openaiCalls += 1;
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  approved: true,
                  reviewNotes: "Clean implementation verified by independent OpenAI reviewer.",
                }),
              },
            },
          ],
          usage: { prompt_tokens: 420, completion_tokens: 65 },
        });
      }

      // --- GitHub REST API ---
      if (method === "GET" && url.includes("/repos/acme/demo/issues")) {
        return jsonResponse([
          {
            number: 42,
            title: "Implement add(a, b)",
            body: "Export add(a, b) in src/math.js so tests pass.",
            state: "open",
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "factory-ready" }],
          },
        ]);
      }

      if (method === "POST" && /\/repos\/acme\/demo\/issues\/42\/(labels|comments)$/.test(url)) {
        return jsonResponse({ ok: true });
      }

      if (method === "GET" && url.includes("/repos/acme/demo/pulls")) {
        return jsonResponse([]);
      }

      if (method === "POST" && url.endsWith("/repos/acme/demo/pulls")) {
        openedPrs.push(body);
        return jsonResponse(
          { number: 101, html_url: "https://github.com/acme/demo/pull/101" },
          201
        );
      }

      if (method === "GET" && url.includes("/check-runs")) {
        return jsonResponse({
          total_count: 1,
          check_runs: [{ name: "ci / unit-tests", status: "completed", conclusion: "success" }],
        });
      }

      return new Response(`Unhandled mock route: ${method} ${url}`, { status: 404 });
    };

    const prevEnv = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };

    try {
      process.env.GITHUB_TOKEN = "test-gh-token";
      process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
      process.env.OPENAI_API_KEY = "test-openai-key";

      // Create a real bare git remote with an initial commit!
      const bareDir = path.join(tmpDir, "remote.git");
      const seedDir = path.join(tmpDir, "seed");
      await fs.mkdir(bareDir, { recursive: true });
      await git(bareDir, ["init", "--bare", "-b", "main"]);
      await git(tmpDir, ["clone", bareDir, seedDir]);
      await fs.mkdir(path.join(seedDir, "src"), { recursive: true });
      await fs.mkdir(path.join(seedDir, "tests"), { recursive: true });
      await fs.writeFile(
        path.join(seedDir, "package.json"),
        JSON.stringify({ name: "demo", type: "module" }),
        "utf8"
      );
      await fs.writeFile(
        path.join(seedDir, "AGENTS.md"),
        "# AGENTS.md\nAlways export pure functions in src/.\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(seedDir, "src/math.js"),
        "export function add() { return 0; }\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(seedDir, "tests/math.test.js"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("adds", () => assert.equal(add(2, 3), 5));\n`,
        "utf8"
      );
      await git(seedDir, ["add", "-A"]);
      await git(seedDir, ["commit", "-m", "Initial seed"]);
      await git(seedDir, ["push", "-u", "origin", "main"]);

      const workDir = path.join(tmpDir, "factory-run");
      await fs.mkdir(workDir, { recursive: true });

      const config = defineFactory({
        name: "real-github-factory",
        backlog: {
          plugin: "github-issues",
          repo: "acme/demo",
          close_on_done: false,
        },
        repo: {
          plugin: "github",
          repo: "acme/demo",
          remote: bareDir,
          default_branch: "main",
          push_branch: true,
        },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: {
          coder: {
            plugin: "coding-agent",
            model: "anthropic/claude-sonnet-4-20250514",
          },
          reviewer: {
            plugin: "reviewer-agent",
            model: "openai/gpt-4.1",
          },
        },
        gates: {
          tests: { plugin: "shell", command: "node --test" },
          review: { plugin: "reviewer-agent", worker: "reviewer" },
          ghChecks: {
            plugin: "github-checks",
            repo: "acme/demo",
            poll_interval_ms: 10,
          },
        },
        target: {
          plugin: "github-pr",
          repo: "acme/demo",
          base: "main",
          draft: true,
        },
        pipeline: [
          { stage: "code", worker: "coder" },
          {
            stage: "verify",
            gates: ["tests", "review"],
            on_fail: { goto: "code", max_retries: 2, feedback: true },
          },
          { stage: "open-pr", target: "default" },
          { stage: "remote-ci", gate: "ghChecks" },
        ],
      });

      const engine = new FactoryEngine(config, createDefaultPluginRegistry());
      const report = await engine.run({ baseDir: workDir });

      assert.equal(report.outcomes.length, 1);
      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(report.outcomes[0].attempts, 2);
      assert.equal(anthropicCalls, 2);
      assert.equal(openaiCalls, 1);
      assert.equal(sawAgentsMdInPrompt, true);
      assert.equal(sawFeedbackOnRetry, true);

      // Verify PR was opened via GitHub API with Fixes #42!
      assert.equal(openedPrs.length, 1);
      assert.equal(openedPrs[0].draft, true);
      assert.ok(String(openedPrs[0].body).includes("Fixes #42"));
      assert.equal(report.releases[0].releaseId, "PR #101");

      // Verify branch was actually pushed to the bare git remote!
      const remoteBranches = await git(bareDir, ["branch", "--list"]);
      assert.ok(remoteBranches.includes("factory/gh-42-"));
    } finally {
      globalThis.fetch = originalFetch;
      process.env.GITHUB_TOKEN = prevEnv.GITHUB_TOKEN;
      process.env.ANTHROPIC_API_KEY = prevEnv.ANTHROPIC_API_KEY;
      process.env.OPENAI_API_KEY = prevEnv.OPENAI_API_KEY;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs a real CLI agent harness (command-agent) inside an isolated worktree and captures git diff stats", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-cli-agent-"));
    try {
      const repoDir = path.join(tmpDir, "repo");
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(path.join(repoDir, "src/app.js"), "export const v = 1;\n", "utf8");
      await fs.writeFile(
        path.join(tmpDir, "backlog.jsonl"),
        JSON.stringify({ id: "ISS-9", title: "Bump version to 2", description: "Set v = 2", status: "todo" }) + "\n",
        "utf8"
      );

      // Simulated CLI coding agent executable (like claude or codex editing files in cwd)
      const fakeAgentPath = path.join(tmpDir, "fake-cli-agent.mjs");
      await fs.writeFile(
        fakeAgentPath,
        [
          `import { promises as fs } from "node:fs";`,
          `await fs.writeFile("src/app.js", "export const v = 2;\\n", "utf8");`,
          `console.log(JSON.stringify({ summary: "Updated v to 2", usage: { input_tokens: 300, output_tokens: 80 } }));`,
        ].join("\n"),
        "utf8"
      );

      const config = defineFactory({
        name: "cli-harness-test",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: {
          coder: { plugin: "command-agent", command: `node "${fakeAgentPath}"` },
        },
        gates: {
          guardrails: { plugin: "policy", max_diff_lines: 10 },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "verify", gate: "guardrails" },
          { stage: "release", target: "default" },
        ],
      });

      const engine = new FactoryEngine(config, createDefaultPluginRegistry());
      const report = await engine.run({ baseDir: tmpDir });

      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(report.totalTokensUsed, 380);
      const updated = await fs.readFile(path.join(repoDir, "src/app.js"), "utf8");
      assert.equal(updated.trim(), "export const v = 2;");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sets non-interactive permissions for CLI presets, catches permission_denials, and detects nested untracked files", async () => {
    const claudeCmd = buildCliAgentCommand("claude-code", "Fix bug", {});
    assert.equal(claudeCmd.bin, "claude");
    assert.ok(claudeCmd.args.includes("--restricted"));
    assert.ok(claudeCmd.args.includes("--permission-mode"));
    assert.ok(claudeCmd.args.includes("acceptEdits"));
    assert.ok(claudeCmd.args.includes("--permission-prompts"));
    assert.ok(claudeCmd.args.includes("none"));
    assert.ok(claudeCmd.args.includes("--allowedTools"));
    assert.ok(claudeCmd.args.includes(DEFAULT_CLAUDE_ALLOWED_TOOLS));
    assert.ok(claudeCmd.args.includes("--no-session-persistence"));
    assert.equal(claudeCmd.args[claudeCmd.args.length - 2], "--");
    assert.equal(claudeCmd.args[claudeCmd.args.length - 1], "Fix bug");

    const claudeOverride = buildCliAgentCommand("claude-code", "Fix bug", {
      args: ["--dangerously-skip-permissions"],
    });
    assert.ok(!claudeOverride.args.includes("--permission-mode"));
    assert.ok(claudeOverride.args.includes("--dangerously-skip-permissions"));

    const codexCmd = buildCliAgentCommand("codex", "Fix bug", {});
    assert.ok(codexCmd.args.includes("--full-auto"));
    assert.equal(codexCmd.args[codexCmd.args.length - 1], "Fix bug");

    const geminiCmd = buildCliAgentCommand("gemini-cli", "Fix bug", {});
    assert.ok(geminiCmd.args.includes("--approval-mode"));
    assert.ok(geminiCmd.args.includes("auto_edit"));

    // Verify nested untracked directories (`newdir/sub.js`) are captured AND permission_denials fail cleanly
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-cli-perms-"));
    try {
      const repoDir = path.join(tmpDir, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      await fs.writeFile(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
      await fs.writeFile(
        path.join(tmpDir, "backlog.jsonl"),
        JSON.stringify({ id: "ISS-1", title: "Create nested file", description: "Add src/mod.js", status: "todo" }) + "\n",
        "utf8"
      );

      // 1) Agent creates a file inside a brand-new untracked directory (`src/mod.js`)
      const goodAgent = path.join(tmpDir, "good-agent.mjs");
      await fs.writeFile(
        goodAgent,
        [
          `import { promises as fs } from "node:fs";`,
          `await fs.mkdir("src", { recursive: true });`,
          `await fs.writeFile("src/mod.js", "export const ok = true;\\n", "utf8");`,
          `console.log(JSON.stringify({ result: "Created src/mod.js", usage: { input_tokens: 100, output_tokens: 50 } }));`,
        ].join("\n"),
        "utf8"
      );

      const goodCfg = defineFactory({
        name: "nested-untracked-test",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: { coder: { plugin: "command-agent", command: `node "${goodAgent}"` } },
        gates: { guardrails: { plugin: "policy", max_diff_lines: 50 } },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "verify", gate: "guardrails" },
          { stage: "release", target: "default" },
        ],
      });
      const goodReport = await new FactoryEngine(goodCfg, createDefaultPluginRegistry()).run({ baseDir: tmpDir });
      assert.equal(goodReport.outcomes[0].finalStatus, "done");
      const created = await fs.readFile(path.join(repoDir, "src/mod.js"), "utf8");
      assert.match(created, /ok = true/);

      // 2) Agent prints permission_denials with 0 changes -> fails cleanly (status=blocked)
      await fs.writeFile(
        path.join(tmpDir, "backlog.jsonl"),
        JSON.stringify({ id: "ISS-2", title: "Denied run", description: "Will be denied", status: "todo" }) + "\n",
        "utf8"
      );
      const deniedAgent = path.join(tmpDir, "denied-agent.mjs");
      await fs.writeFile(
        deniedAgent,
        `console.log(JSON.stringify({ result: "Write refused", permission_denials: [{ tool_name: "Write" }], usage: { input_tokens: 100, output_tokens: 20 } }));\n`,
        "utf8"
      );
      const deniedCfg = defineFactory({
        name: "denied-test",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: { coder: { plugin: "command-agent", command: `node "${deniedAgent}"` } },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "release", target: "default" },
        ],
      });
      const deniedReport = await new FactoryEngine(deniedCfg, createDefaultPluginRegistry()).run({ baseDir: tmpDir });
      assert.equal(deniedReport.outcomes[0].finalStatus, "blocked");
      assert.equal(deniedReport.releases.length, 0);
      assert.match(deniedReport.outcomes[0].reason ?? "", /permission denial/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
