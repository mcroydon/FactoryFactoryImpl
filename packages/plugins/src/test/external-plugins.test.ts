import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineFactory, FactoryEngine } from "@ffimpl/core";
import { describeRpcPlugin, loadExternalPlugins } from "../index.js";
import { createDefaultPluginRegistry } from "../registry.js";

describe("@ffimpl/plugins (external ESM/npm + 7-primitive JSON-RPC 2.0 plugins)", () => {
  it("loads an external ESM plugin + external Python JSON-RPC gate and runs a full self-healing pipeline", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-ext-"));
    try {
      const srcExample = path.resolve(process.cwd(), "../../examples/11-external-plugins");
      await fs.cp(srcExample, tmpDir, { recursive: true });

      const pyGateCmd = "python3 ./plugins/license_gate.py";
      const desc = await describeRpcPlugin(pyGateCmd, tmpDir);
      assert.equal(desc?.name, "license-check");
      assert.equal(desc?.kind, "gate");

      const config = defineFactory({
        name: "external-plugins-test",
        plugins: [
          { name: "changelog-release", module: "./plugins/changelog-target.mjs" },
          { name: "license-check", kind: "gate", command: pyGateCmd },
        ],
        backlog: { plugin: "local-jsonl", path: "./backlog.jsonl" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        workers: {
          coder: { plugin: "coding-agent", model: "mock-sonnet" },
        },
        gates: {
          tests: { plugin: "shell", command: "node --test" },
          mit: { plugin: "license-check", forbidden: ["GPL-3.0"] },
        },
        target: { plugin: "changelog-release", path: "./CHANGELOG.md", environment: "production" },
        pipeline: [
          { stage: "code", worker: "coder" },
          {
            stage: "verify",
            gates: ["tests", "mit"],
            on_fail: { goto: "code", max_retries: 2, feedback: true },
          },
          { stage: "release", target: "default" },
        ],
      });

      const registry = createDefaultPluginRegistry();
      const loaded = await loadExternalPlugins(config, registry, tmpDir);
      assert.equal(loaded.length, 2);
      assert.equal(loaded[0].transport, "esm");
      assert.equal(loaded[1].transport, "json-rpc");

      const engine = new FactoryEngine(config, registry);
      const report = await engine.run({ baseDir: tmpDir });

      // Attempt 1 had GPL-3.0 -> rejected by external Python gate -> healed to MIT on Attempt 2 -> deployed by external ESM target!
      assert.equal(report.outcomes.length, 1);
      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(report.outcomes[0].attempts, 2);
      assert.equal(report.releases[0].releaseId, "changelog-iss-1");

      const changelog = await fs.readFile(path.join(tmpDir, "CHANGELOG.md"), "utf8");
      assert.ok(changelog.includes("ISS-1"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports external JSON-RPC backlog, target, probe, and twin plugins", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-rpc-all-"));
    try {
      // Single Node script acting as an out-of-process JSON-RPC plugin for backlog, target, probe, and twin
      const rpcScript = path.join(tmpDir, "multi_rpc.mjs");
      await fs.writeFile(
        rpcScript,
        `
import fs from "node:fs";
const raw = fs.readFileSync(0, "utf8").trim();
const req = JSON.parse(raw);
let result;
switch (req.method) {
  case "backlog.list":
    result = [{ id: "RPC-1", title: "RPC task", description: "Run via JSON-RPC", status: "todo" }];
    break;
  case "backlog.updateStatus":
    result = { id: req.params.issueId, title: "RPC task", description: "", status: req.params.status };
    break;
  case "backlog.create":
    result = { id: "RPC-2", ...req.params.issue, status: "todo" };
    break;
  case "target.deploy":
    result = {
      releaseId: "rpc-v1",
      issueId: req.params.issue.id,
      branch: req.params.workspace.branch,
      environment: "rpc-prod",
      location: "rpc://deploy/rpc-v1",
      deployedAt: new Date().toISOString(),
      summary: "Deployed over JSON-RPC"
    };
    break;
  case "probe.check":
    result = { healthy: true, summary: "RPC probe healthy" };
    break;
  case "twin.start":
    result = { handleId: "t-1", url: "http://rpc-twin.local", env: { RPC_TWIN: "on" } };
    break;
  case "twin.stop":
    result = { stopped: true };
    break;
  default:
    throw new Error("unknown " + req.method);
}
process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
`,
        "utf8"
      );

      const repoDir = path.join(tmpDir, "repo");
      await fs.mkdir(repoDir, { recursive: true });
      await fs.writeFile(path.join(repoDir, "README.md"), "# rpc repo\n", "utf8");

      const cmd = `node "${rpcScript}"`;
      const config = defineFactory({
        name: "rpc-all-primitives",
        plugins: [
          { name: "rpc-backlog", kind: "backlog", command: cmd },
          { name: "rpc-target", kind: "target", command: cmd },
          { name: "rpc-probe", kind: "probe", command: cmd },
          { name: "rpc-twin", kind: "twin", command: cmd },
        ],
        backlog: { plugin: "rpc-backlog" },
        repo: { plugin: "local-git", path: "./repo" },
        sandbox: { plugin: "git-worktree", cleanup: true },
        twins: {
          ext: { plugin: "rpc-twin" },
        },
        workers: {
          coder: { plugin: "coding-agent", model: "mock-sonnet" },
        },
        target: { plugin: "rpc-target" },
        probes: {
          extProbe: { plugin: "rpc-probe", target: "default" },
        },
        pipeline: [
          { stage: "code", worker: "coder" },
          { stage: "release", target: "default" },
          { stage: "observe", probe: "extProbe" },
        ],
      });

      const registry = createDefaultPluginRegistry();
      await loadExternalPlugins(config, registry, tmpDir);
      const engine = new FactoryEngine(config, registry);
      const report = await engine.run({ baseDir: tmpDir });

      assert.equal(report.outcomes.length, 1);
      assert.equal(report.outcomes[0].finalStatus, "done");
      assert.equal(report.releases[0].releaseId, "rpc-v1");
      assert.ok(report.events.some((e) => e.type === "factory.twin.started"));
      assert.ok(report.events.some((e) => e.type === "factory.probe.evaluated" && e.data.healthy === true));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
