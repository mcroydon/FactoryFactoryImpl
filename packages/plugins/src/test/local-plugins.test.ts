import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineFactory, FactoryEngine } from "@ffimpl/core";
import { createDefaultPluginRegistry } from "../registry.js";

describe("@ffimpl/plugins (real local git + worktree + shell CI + holdouts + releases)", () => {
  it("runs a real self-healing loop inside an isolated git worktree and cuts a local release", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-test-"));
    try {
      const repoDir = path.join(tmpDir, "repo");
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.mkdir(path.join(repoDir, "tests"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "holdouts"), { recursive: true });

      await fs.writeFile(
        path.join(repoDir, "AGENTS.md"),
        "# AGENTS.md\nAlways clamp discount percentages to [0, 100]. Run `node --test`.\n",
        "utf8"
      );
      await fs.writeFile(
        path.join(repoDir, "package.json"),
        JSON.stringify({ name: "demo-app", type: "module" }, null, 2),
        "utf8"
      );
      await fs.writeFile(
        path.join(repoDir, "tests/pricing.test.js"),
        [
          `import test from "node:test";`,
          `import assert from "node:assert/strict";`,
          `import { calculateDiscount } from "../src/pricing.js";`,
          `test("applies 20% discount to 100", () => {`,
          `  assert.equal(calculateDiscount(100, 20), 80);`,
          `});`,
          "",
        ].join("\n"),
        "utf8"
      );

      // Hidden holdout scenario outside the repo!
      await fs.writeFile(
        path.join(tmpDir, "holdouts/clamping.mjs"),
        [
          `import assert from "node:assert/strict";`,
          `import path from "node:path";`,
          `import { pathToFileURL } from "node:url";`,
          `const mod = await import(pathToFileURL(path.join(process.env.FACTORY_WORKSPACE_DIR, "src/pricing.js")).href);`,
          `assert.equal(mod.calculateDiscount(100, 150), 0);`,
          `assert.equal(mod.calculateDiscount(100, -10), 100);`,
          "",
        ].join("\n"),
        "utf8"
      );

      const backlogIssue = {
        id: "ISS-1",
        title: "Implement calculateDiscount",
        description: "Discount price by percentage clamped to 0..100",
        status: "todo",
        spec: {
          targetFile: "src/pricing.js",
          attempt1Code: `export function calculateDiscount(price, pct) {\n  return price - price * pct;\n}\n`,
          fixedCode: `export function calculateDiscount(price, pct) {\n  const clamped = Math.min(Math.max(pct, 0), 100);\n  return Number((price * (1 - clamped / 100)).toFixed(2));\n}\n`,
        },
      };
      await fs.writeFile(path.join(tmpDir, "backlog.jsonl"), JSON.stringify(backlogIssue) + "\n", "utf8");

      const config = defineFactory({
        name: "real-local-factory",
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo", default_branch: "main" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: {
          coder: { plugin: "coding-agent", model: "mock-sonnet" },
        },
        gates: {
          unit: { plugin: "shell", command: "node --test" },
          holdouts: { plugin: "holdout-suite", path: "./holdouts", hidden_from_workers: true },
          policy: { plugin: "policy", max_diff_lines: 50, protected_paths: ["holdouts/**"] },
        },
        target: { plugin: "local-release", path: "./releases" },
        pipeline: [
          { stage: "code", worker: "coder" },
          {
            stage: "verify",
            gates: ["unit", "holdouts", "policy"],
            on_fail: { goto: "code", max_retries: 2, feedback: true },
          },
          { stage: "release", target: "default" },
        ],
      });

      const engine = new FactoryEngine(config, createDefaultPluginRegistry());
      const report = await engine.run({ baseDir: tmpDir });

      assert.equal(report.outcomes.length, 1);
      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(report.outcomes[0].attempts, 2);
      assert.ok(report.outcomes[0].commitSha);
      assert.equal(report.releases.length, 1);

      // Verify release manifest was actually written to disk!
      const manifestRaw = await fs.readFile(path.join(tmpDir, "releases/latest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw);
      assert.equal(manifest.issueId, "ISS-1");
      assert.equal(manifest.releaseId, "v0.1.1");

      // Verify backlog.jsonl was updated to done!
      const updatedBacklog = await fs.readFile(path.join(tmpDir, "backlog.jsonl"), "utf8");
      assert.equal(JSON.parse(updatedBacklog.trim()).status, "done");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
