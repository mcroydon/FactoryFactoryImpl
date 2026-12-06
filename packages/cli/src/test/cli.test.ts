import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseFactoryYaml } from "@ffimpl/core";
import { scaffoldFactory } from "../init.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli.js");

async function runCli(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
}

describe("@ffimpl/cli (init, graceful doctor, and schema)", () => {
  it("scaffolds a valid local factory without overwriting existing files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-init-local-"));
    try {
      const res = await scaffoldFactory({
        dir: tmpDir,
        template: "local",
        worker: "coding-agent",
      });
      assert.equal(res.template, "local");
      assert.equal(res.worker, "coding-agent");
      assert.deepEqual(res.created.sort(), [".gitignore", "AGENTS.md", "backlog.jsonl", "factory.yml"]);

      const yamlText = await fs.readFile(path.join(tmpDir, "factory.yml"), "utf8");
      const { config } = parseFactoryYaml(yamlText);
      assert.equal(config.backlog.plugin, "local-jsonl");
      assert.equal(config.repo.plugin, "local-git");
      assert.equal(config.sandbox?.plugin, "git-worktree");
      assert.equal(config.budgets?.max_cost_usd_per_run, 5);

      const ignoreText = await fs.readFile(path.join(tmpDir, ".gitignore"), "utf8");
      assert.match(ignoreText, /^\.factory\/$/m);

      // Re-running without --force skips all existing files
      const second = await scaffoldFactory({ dir: tmpDir, template: "local", worker: "coding-agent" });
      assert.equal(second.created.length, 0);
      assert.equal(second.updated.length, 0);
      assert.equal(second.skipped.length, 4);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scaffolds a public-safe GitHub factory and appends .factory/ to existing .gitignore", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-init-gh-"));
    try {
      await fs.writeFile(path.join(tmpDir, ".gitignore"), "custom-cache/\n", "utf8");
      const res = await scaffoldFactory({
        dir: tmpDir,
        template: "github",
        repo: "acme/linkrot-patrol",
        actor: "alice",
        worker: "claude-code",
      });
      assert.equal(res.template, "github");
      assert.ok(res.created.includes("factory.yml"));
      assert.ok(res.updated.includes(".gitignore"));

      const yamlText = await fs.readFile(path.join(tmpDir, "factory.yml"), "utf8");
      const { config } = parseFactoryYaml(yamlText);
      assert.equal(config.backlog.plugin, "github-issues");
      assert.equal(config.repo.plugin, "github");
      assert.equal(config.target?.plugin, "github-pr");
      assert.equal(config.target?.draft, true);
      assert.equal(config.target?.auto_merge, false);
      assert.deepEqual(config.trust?.authorized_actors, ["alice"]);
      assert.equal(config.trust?.issue_policy, "authorized-only");
      assert.equal(config.trust?.require_approver_match, true);

      const ignoreText = await fs.readFile(path.join(tmpDir, ".gitignore"), "utf8");
      assert.match(ignoreText, /custom-cache\//);
      assert.match(ignoreText, /\.factory\//);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs graceful environment doctor without factory.yml, then init -> doctor -> plan -> schema --out", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-cli-e2e-"));
    try {
      // 1) doctor in empty folder does not crash and suggests `ffimpl init`
      const envDoc = await runCli(["doctor", tmpDir]);
      assert.match(envDoc.stdout, /Environment Check/);
      assert.match(envDoc.stdout, /ffimpl init/);

      // 2) init -> doctor -> plan end-to-end
      const initRes = await runCli(["init", tmpDir, "--template", "local", "--worker", "coding-agent"]);
      assert.match(initRes.stdout, /Initialized FactoryFactoryImpl/);

      const docRes = await runCli(["doctor", tmpDir]);
      assert.match(docRes.stdout, /Factory Doctor:/);

      const planRes = await runCli(["plan", tmpDir]);
      assert.match(planRes.stdout, /Planned Actions \(1 claimable issue/);

      // 3) post-merge and probe commands run cleanly on local repo (0 stages/probes -> healthy)
      const pmRes = await runCli(["post-merge", tmpDir]);
      assert.match(pmRes.stdout, /Post-Merge Healthy/);
      assert.match(pmRes.stdout, /healthy=true/);

      const probeRes = await runCli(["probe", tmpDir]);
      assert.match(probeRes.stdout, /Probes Healthy/);
      assert.match(probeRes.stdout, /healthy=true/);

      // 3b) scout command runs cleanly in dry-run mode when scout: is configured
      const factoryYmlPath = path.join(tmpDir, "factory.yml");
      const origYml = await fs.readFile(factoryYmlPath, "utf8");
      await fs.writeFile(
        factoryYmlPath,
        `${origYml}\nscout:\n  worker: coder\n  mode: propose\n  sources: [AGENTS.md]\n`,
        "utf8"
      );
      const scoutRes = await runCli(["scout", tmpDir, "--dry-run"]);
      assert.match(scoutRes.stdout, /Scout Summary:/);
      assert.match(scoutRes.stdout, /proposed=1 created=0/);

      // 4) merge command on local-release target fails with a clear unsupported-target message
      await assert.rejects(
        () => runCli(["merge", "9", tmpDir]),
        /does not support `merge`/
      );

      // 5) schema --out writes valid Draft 2020-12 JSON Schema
      const schemaOut = path.join(tmpDir, "schema.json");
      await runCli(["schema", "--out", schemaOut]);
      const parsed = JSON.parse(await fs.readFile(schemaOut, "utf8")) as { $schema?: string };
      assert.equal(parsed.$schema, "https://json-schema.org/draft/2020-12/schema");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
