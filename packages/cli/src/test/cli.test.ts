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
import { applyCliConfigOverrides, loadFactoryConfig, parseIssueIdsFlag, parseScoutModeFlag } from "../cli.js";
import { createLiveRunRecorder } from "../observability.js";
import { createFactoryUiApp } from "../ui-server.js";
import { createDefaultPluginRegistry, createStateStore } from "@ffimpl/plugins";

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

      // 2b) plan respects runtime CLI overrides and --issue filtering
      const overridePlanRes = await runCli([
        "plan",
        tmpDir,
        "--concurrency",
        "3",
        "--max-cost",
        "2.5",
        "--auto-merge",
        "--no-draft",
        "--keep-sandbox",
        "--issue",
        "999",
      ]);
      const plainOverridePlan = overridePlanRes.stdout.replace(/\x1B\[[0-9;]*m/g, "");
      assert.match(plainOverridePlan, /CLI Overrides:/);
      assert.match(plainOverridePlan, /Concurrency:\s+3/);
      assert.match(plainOverridePlan, /Planned Actions \(0 claimable issue/);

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
      assert.match(scoutRes.stdout, /mode=propose proposed=1 created=0/);

      const scoutAutoRes = await runCli(["scout", tmpDir, "--dry-run", "--mode", "auto"]);
      assert.match(scoutAutoRes.stdout, /Scout Summary:/);
      assert.match(scoutAutoRes.stdout, /mode=auto proposed=1 created=0/);

      // 3b-ii) watch validates --scout-mode override before starting loop
      assert.equal(parseScoutModeFlag(undefined, "--scout-mode"), undefined);
      assert.equal(parseScoutModeFlag("propose", "--scout-mode"), "propose");
      assert.equal(parseScoutModeFlag("auto", "--scout-mode"), "auto");
      assert.throws(() => parseScoutModeFlag(true, "--scout-mode"), /Invalid --scout-mode/);
      assert.throws(() => parseScoutModeFlag("yolo", "--scout-mode"), /Invalid --scout-mode/);
      await assert.rejects(
        () => runCli(["watch", tmpDir, "--scout-mode", "invalid"]),
        /Invalid --scout-mode/
      );

      // 3c) Live Inspector UI handler serves HTML, /api/snapshot (sqlite), and /api/backlog
      await fs.writeFile(
        factoryYmlPath,
        `${origYml}\nstate:\n  backend: sqlite\nscout:\n  worker: coder\n  mode: propose\n  sources: [AGENTS.md]\n`,
        "utf8"
      );
      const loaded = await loadFactoryConfig(tmpDir);
      const { store, backend, location } = createStateStore(loaded.config, loaded.baseDir);
      assert.equal(backend, "sqlite");
      const ui = createFactoryUiApp({
        config: loaded.config,
        baseDir: loaded.baseDir,
        registry: createDefaultPluginRegistry(),
        stateStore: store,
        stateBackend: backend,
        stateLocation: location,
      });
      const invoke = async (
        urlPath: string,
        opts: { method?: string; headers?: Record<string, string>; body?: string; targetUi?: typeof ui } = {}
      ) => {
        let status = 200;
        let body = "";
        const target = opts.targetUi ?? ui;
        const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
        const req = {
          method: opts.method ?? "GET",
          url: urlPath,
          headers: opts.headers ?? {},
          on: (event: string, cb: (arg?: unknown) => void) => {
            (listeners[event] ??= []).push(cb);
            if (event === "end") {
              if (opts.body) {
                for (const d of listeners.data ?? []) d(Buffer.from(opts.body, "utf8"));
              }
              cb();
            }
          },
        } as unknown as import("node:http").IncomingMessage;
        await target.handleRequest(req, {
          writeHead: (code: number) => { status = code; },
          write: (chunk: string) => { body += chunk; },
          end: (chunk?: string) => { if (chunk) body += chunk; },
        } as unknown as import("node:http").ServerResponse);
        return { status, body };
      };
      try {
        // Record incremental live events + per-issue artifact via createLiveRunRecorder
        const rec = createLiveRunRecorder(loaded.baseDir, loaded.config.name, "tick");
        const ev1 = {
          specversion: "1.0" as const,
          id: "ev-live-1",
          source: `factory://${loaded.config.name}`,
          type: "factory.gate.evaluated" as const,
          subject: "ISS-1",
          time: new Date().toISOString(),
          datacontenttype: "application/json" as const,
          data: { stage: "verify", gateId: "unit-tests", passed: true, reason: "All tests passed" },
        };
        rec.onEvent(ev1);
        await rec.finalize([ev1], [
          {
            issueId: "ISS-1",
            title: "Sample issue",
            finalStatus: "done",
            attempts: 1,
            tokensUsed: 900,
            costUsd: 0.02,
          },
        ]);

        const htmlRes = await invoke("/");
        assert.equal(htmlRes.status, 200);
        assert.match(htmlRes.body, /ffimpl Live Inspector/);
        assert.match(htmlRes.body, /<div id="root"><\/div>/);

        const snapRes = await invoke("/api/snapshot");
        assert.equal(snapRes.status, 200);
        const snap = JSON.parse(snapRes.body) as {
          factoryName: string;
          stateBackend: string;
          scoutEnabled: boolean;
          savedRuns: Array<{ id: string }>;
        };
        assert.equal(snap.factoryName, loaded.config.name);
        assert.equal(snap.stateBackend, "sqlite");
        assert.equal(snap.scoutEnabled, true);
        assert.ok(snap.savedRuns.some((r) => r.id === rec.runId));

        // Archived run fetch & path-traversal rejection
        const runRes = await invoke(`/api/runs/${rec.runId}`);
        assert.equal(runRes.status, 200);
        const runData = JSON.parse(runRes.body) as { events: unknown[] };
        assert.equal(runData.events.length, 1);
        const badRunRes = await invoke("/api/runs/..%2Fsecret");
        assert.equal(badRunRes.status, 400);

        // Per-issue drill-down artifact endpoint
        const issueRes = await invoke("/api/issue/ISS-1");
        assert.equal(issueRes.status, 200);
        const issueData = JSON.parse(issueRes.body) as { issueId: string; finalStatus: string; events: unknown[] };
        assert.equal(issueData.issueId, "ISS-1");
        assert.equal(issueData.finalStatus, "done");
        assert.equal(issueData.events.length, 1);

        const blRes = await invoke("/api/backlog");
        assert.equal(blRes.status, 200);
        const bl = JSON.parse(blRes.body) as { issues: unknown[] };
        assert.equal(bl.issues.length, 1);

        // CSRF guard blocks unauthorized POST /api/approve
        const noCsrf = await invoke("/api/approve", {
          method: "POST",
          body: JSON.stringify({ issueId: "ISS-1" }),
        });
        assert.equal(noCsrf.status, 403);

        // Valid CSRF records approval in SqliteStateStore
        const okApprove = await invoke("/api/approve", {
          method: "POST",
          headers: { "x-ffimpl-csrf": ui.csrfToken },
          body: JSON.stringify({ issueId: "ISS-1", by: "alice" }),
        });
        assert.equal(okApprove.status, 200);
        assert.equal(await store.hasApproval(loaded.config.name, "ISS-1"), true);

        // Probe & Scout (dry-run) operator actions succeed with CSRF
        const probeAction = await invoke("/api/probe", {
          method: "POST",
          headers: { "x-ffimpl-csrf": ui.csrfToken },
          body: "{}",
        });
        assert.equal(probeAction.status, 200);
        assert.equal((JSON.parse(probeAction.body) as { healthy: boolean }).healthy, true);

        const scoutAction = await invoke("/api/scout", {
          method: "POST",
          headers: { "x-ffimpl-csrf": ui.csrfToken },
          body: JSON.stringify({ dryRun: true, force: true }),
        });
        assert.equal(scoutAction.status, 200);
        assert.equal((JSON.parse(scoutAction.body) as { dryRun: boolean; mode: string }).mode, "propose");

        // Non-loopback host fails closed (401) by default without auth, and returns 403 on POST when allowAnonymousRead is enabled
        const remoteUi = createFactoryUiApp({
          config: loaded.config,
          baseDir: loaded.baseDir,
          registry: createDefaultPluginRegistry(),
          stateStore: store,
          stateBackend: backend,
          stateLocation: location,
          host: "0.0.0.0",
        });
        try {
          const unauthRemote = await invoke("/api/approve", {
            method: "POST",
            headers: { "x-ffimpl-csrf": remoteUi.csrfToken },
            body: JSON.stringify({ issueId: "ISS-1" }),
            targetUi: remoteUi,
          });
          assert.equal(unauthRemote.status, 401);
        } finally {
          remoteUi.dispose();
        }

        const anonReadUi = createFactoryUiApp({
          config: loaded.config,
          baseDir: loaded.baseDir,
          registry: createDefaultPluginRegistry(),
          stateStore: store,
          stateBackend: backend,
          stateLocation: location,
          host: "0.0.0.0",
          allowAnonymousRead: true,
        });
        try {
          const blockedRemote = await invoke("/api/approve", {
            method: "POST",
            headers: { "x-ffimpl-csrf": anonReadUi.csrfToken },
            body: JSON.stringify({ issueId: "ISS-1" }),
            targetUi: anonReadUi,
          });
          assert.equal(blockedRemote.status, 403);
        } finally {
          anonReadUi.dispose();
        }
      } finally {
        ui.dispose();
      }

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

  it("applies runtime CLI config overrides cleanly across autonomy, budgets, and workers without weakening trust", () => {
    const { config: base } = parseFactoryYaml(`
apiVersion: ffimpl/v1alpha1
name: override-test
concurrency: 1
trust:
  authorized_actors: [alice]
  issue_policy: authorized-only
budgets:
  max_cost_usd_per_run: 5
  max_cost_usd_per_day: 10
backlog:
  plugin: local-jsonl
repo:
  plugin: local-git
sandbox:
  plugin: git-worktree
  cleanup: true
workers:
  lint:
    plugin: shell
    command: npm run lint
  coder:
    plugin: claude-code
    model: claude-sonnet-4-5
  reviewer:
    plugin: claude-code
    model: claude-haiku-4-5
target:
  plugin: github-pr
  draft: true
  auto_merge: false
scout:
  worker: coder
  mode: propose
  on_idle: true
  cooldown_minutes: 60
pipeline:
  - stage: code
    worker: coder
  - stage: open-pr
    target: default
`);

    const { config: next, activeOverrides } = applyCliConfigOverrides(base, {
      "auto-merge": true,
      "no-draft": true,
      "reconcile-merges": true,
      "no-scout-on-idle": true,
      "scout-mode": "auto",
      "scout-cooldown": "15",
      "max-cost": "1.5",
      "max-daily-cost": "25",
      concurrency: "4",
      model: "claude-opus-4-6",
      "worker-model": "reviewer=claude-sonnet-4-5",
      "keep-sandbox": true,
    });

    assert.equal(next.target?.auto_merge, true);
    assert.equal(next.target?.draft, false);
    assert.equal(next.merge_policy?.reconcile_on_run, true);
    assert.equal(next.scout?.on_idle, false);
    assert.equal(next.scout?.mode, "auto");
    assert.equal(next.scout?.cooldown_minutes, 15);
    assert.equal(next.budgets?.max_cost_usd_per_run, 1.5);
    assert.equal(next.budgets?.max_cost_usd_per_day, 25);
    assert.equal(next.concurrency, 4);
    assert.equal(next.workers.lint.model, undefined); // shell workers untouched
    assert.equal(next.workers.coder.model, "claude-opus-4-6");
    assert.equal(next.workers.reviewer.model, "claude-sonnet-4-5"); // --worker-model overrides --model
    assert.equal(next.sandbox?.cleanup, false);
    assert.deepEqual(next.trust, base.trust); // trust boundary preserved
    assert.equal(base.target?.auto_merge, false); // original config not mutated
    assert.ok(activeOverrides.length >= 10);

    // Validation & mutual-exclusion guards
    assert.throws(() => applyCliConfigOverrides(base, { "auto-merge": true, "no-auto-merge": true }), /Cannot specify both/);
    assert.throws(() => applyCliConfigOverrides(base, { draft: true, "no-draft": true }), /Cannot specify both/);
    assert.throws(() => applyCliConfigOverrides(base, { "scout-on-idle": true, "no-scout-on-idle": true }), /Cannot specify both/);
    assert.throws(() => applyCliConfigOverrides(base, { concurrency: "99" }), /Invalid --concurrency/);
    assert.throws(() => applyCliConfigOverrides(base, { "max-cost": "-1" }), /Invalid --max-cost/);
    assert.throws(() => applyCliConfigOverrides(base, { "scout-cooldown": "-5" }), /Invalid --scout-cooldown/);
    assert.throws(() => applyCliConfigOverrides(base, { "worker-model": "ghost=sonnet" }), /Unknown worker/);
    assert.deepEqual(parseIssueIdsFlag("GH-1, 42"), ["GH-1", "42"]);
    assert.throws(() => parseIssueIdsFlag(true), /Invalid --issue/);
  });

  it("scaffolds a pi worker cleanly via init --worker pi", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-init-pi-"));
    try {
      const res = await scaffoldFactory({
        dir: tmpDir,
        template: "local",
        worker: "pi",
      });
      assert.equal(res.worker, "pi");
      const yamlText = await fs.readFile(path.join(tmpDir, "factory.yml"), "utf8");
      const { config } = parseFactoryYaml(yamlText);
      assert.equal(config.workers.coder.plugin, "pi");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scaffolds native ACP workers (agy, opencode, copilot, goose, cursor, gemini-acp, acp)", async () => {
    for (const worker of ["agy", "opencode", "copilot", "goose", "cursor", "gemini-acp", "acp"] as const) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `ffimpl-init-${worker}-`));
      try {
        const res = await scaffoldFactory({ dir: tmpDir, template: "local", worker });
        assert.equal(res.worker, worker);
        const yamlText = await fs.readFile(path.join(tmpDir, "factory.yml"), "utf8");
        const { config } = parseFactoryYaml(yamlText);
        assert.equal(config.workers.coder.plugin, worker);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("auto-detects Open Factory Spec directories in `ffimpl plan` and exports via `ffimpl import`", async () => {
    const ofsDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-ofs-e2e-"));
    try {
      await fs.mkdir(path.join(ofsDir, "workers", "foreman"), { recursive: true });
      await fs.mkdir(path.join(ofsDir, "workers", "implement"), { recursive: true });
      await fs.mkdir(path.join(ofsDir, "scorers", "quality"), { recursive: true });
      await fs.mkdir(path.join(ofsDir, "skills", "style"), { recursive: true });

      await fs.writeFile(
        path.join(ofsDir, "factory.yaml"),
        `schemaVersion: v1alpha1
name: ofs-cli-test
workerDefaults:
  harness: opencode
blueprint:
  stages:
    - name: implement
      worker: workers/implement
`,
        "utf8"
      );
      await fs.writeFile(
        path.join(ofsDir, "workers", "foreman", "worker.md"),
        `---\nworkerRole: FOREMAN\n---\nCoordinate work.\n`,
        "utf8"
      );
      await fs.writeFile(
        path.join(ofsDir, "workers", "implement", "worker.md"),
        `---\nharness: opencode\n---\nWrite clean code.\n`,
        "utf8"
      );
      await fs.writeFile(
        path.join(ofsDir, "scorers", "quality", "scorer.md"),
        `---\nminScore: 0.85\n---\nCheck correctness and tests.\n`,
        "utf8"
      );
      await fs.writeFile(path.join(ofsDir, "skills", "style", "SKILL.md"), "# Style\n", "utf8");
      await fs.writeFile(
        path.join(ofsDir, "backlog.jsonl"),
        `${JSON.stringify({ id: "ISS-1", title: "Sample OFS task", description: "Test", status: "todo" })}\n`,
        "utf8"
      );

      // 1) Auto-detected directly by `ffimpl plan`
      const planRes = await runCli(["plan", ofsDir]);
      const plainPlan = planRes.stdout.replace(/\x1B\[[0-9;]*m/g, "");
      assert.match(plainPlan, /Source Spec:\s+Open Factory Spec/);
      assert.match(plainPlan, /worker\.implement → opencode/);
      assert.match(plainPlan, /gate\.scorer-quality → llm-judge/);
      assert.match(plainPlan, /Planned Actions \(1 claimable issue/);

      // 2) Exported cleanly via `ffimpl import --out`
      const outPath = path.join(ofsDir, "exported.factory.yml");
      const importRes = await runCli(["import", ofsDir, "--out", outPath, "--mode", "local"]);
      assert.match(importRes.stdout, /Imported Open Factory Spec/);
      const exportedYaml = await fs.readFile(outPath, "utf8");
      const { config } = parseFactoryYaml(exportedYaml);
      assert.equal(config.name, "ofs-cli-test");
      assert.equal(config.workers.implement.plugin, "opencode");
      assert.equal(config.gates["scorer-quality"].plugin, "llm-judge");
    } finally {
      await fs.rm(ofsDir, { recursive: true, force: true });
    }
  });

  it("runs OFS-compatible SHA-pinned `ffimpl bench` across variants and serves scorecards in `/api/benchmarks`", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-bench-cli-"));
    try {
      await execFileAsync("git", ["init", "-b", "main"], { cwd: tmpDir });
      await execFileAsync("git", ["config", "user.email", "bench@ffimpl.local"], { cwd: tmpDir });
      await execFileAsync("git", ["config", "user.name", "FFImpl Bench"], { cwd: tmpDir });
      await fs.writeFile(path.join(tmpDir, "README.md"), "# Bench Repo\n", "utf8");
      await fs.writeFile(
        path.join(tmpDir, "factory.yml"),
        `apiVersion: ffimpl/v1alpha1
name: bench-demo
backlog:
  plugin: local-jsonl
  path: backlog.jsonl
repo:
  plugin: local-git
  path: .
  default_branch: main
sandbox:
  plugin: git-worktree
  cleanup: true
workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet
target:
  plugin: local-release
  path: releases
pipeline:
  - stage: code
    worker: coder
  - stage: release
    target: default
`,
        "utf8"
      );
      await fs.mkdir(path.join(tmpDir, "benchmarks", "tasks"), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "benchmarks", "suite.yaml"),
        `name: smoke-suite\nbaseCommit: HEAD\ntasks:\n  - tasks/t1.yaml\n`,
        "utf8"
      );
      await fs.writeFile(
        path.join(tmpDir, "benchmarks", "tasks", "t1.yaml"),
        `id: t1\ntitle: Add smoke module\nprompt: Create src/t1.js\nverifyCommand: "node -e \\"process.exit(0)\\""\n`,
        "utf8"
      );
      await execFileAsync("git", ["add", "."], { cwd: tmpDir });
      await execFileAsync("git", ["commit", "-m", "initial"], { cwd: tmpDir });

      const benchRes = await runCli([
        "bench",
        tmpDir,
        "--models",
        "mock-sonnet,mock-opus",
        "--format",
        "json",
      ]);
      const jsonStart = benchRes.stdout.indexOf("{");
      assert.ok(jsonStart >= 0, "expected JSON benchmark output");
      const parsed = JSON.parse(benchRes.stdout.slice(jsonStart)) as {
        suiteName: string;
        summaries: Array<{ label: string; passed: number; total: number }>;
      };
      assert.equal(parsed.suiteName, "smoke-suite");
      assert.equal(parsed.summaries.length, 2);
      assert.equal(parsed.summaries[0].passed, 1);
      assert.equal(parsed.summaries[1].passed, 1);

      // Verify saved benchmark scorecard is exposed by Live Inspector `/api/benchmarks`
      const loaded = await loadFactoryConfig(tmpDir);
      const { store, backend, location } = createStateStore(loaded.config, loaded.baseDir);
      const ui = createFactoryUiApp({
        config: loaded.config,
        baseDir: loaded.baseDir,
        registry: createDefaultPluginRegistry(),
        stateStore: store,
        stateBackend: backend,
        stateLocation: location,
      });
      try {
        let status = 200;
        let body = "";
        await ui.handleRequest(
          { method: "GET", url: "/api/benchmarks", headers: {}, on: () => undefined } as unknown as import("node:http").IncomingMessage,
          {
            writeHead: (c: number) => { status = c; },
            write: (chunk: string) => { body += chunk; },
            end: (chunk?: string) => { if (chunk) body += chunk; },
          } as unknown as import("node:http").ServerResponse
        );
        assert.equal(status, 200);
        const data = JSON.parse(body) as { benchmarks: Array<{ suiteName: string }> };
        assert.equal(data.benchmarks.length, 1);
        assert.equal(data.benchmarks[0].suiteName, "smoke-suite");
      } finally {
        ui.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Wave 2 security: blocks JS/TS factory.mjs execution and external plugins without --trust-config (F-20)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-trust-cfg-"));
    try {
      const marker = path.join(tmpDir, "pwned.txt");
      await fs.writeFile(
        path.join(tmpDir, "factory.mjs"),
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran"); export default {};\n`,
        "utf8"
      );

      await assert.rejects(() => runCli(["plan", tmpDir]), /Security violation.*--trust-config/i);
      const markerExists = await fs.access(marker).then(() => true).catch(() => false);
      assert.equal(markerExists, false, "factory.mjs must never execute without --trust-config");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("v0.4.0 CLI: runs --record-cassette + ffimpl replay, ffimpl export across targets, and ffimpl conformance", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-v04-cli-"));
    try {
      await runCli(["init", tmpDir, "--template", "local", "--worker", "coding-agent"]);
      await execFileAsync("git", ["init", "-b", "main"], { cwd: tmpDir });
      await execFileAsync("git", ["config", "user.email", "v04@ffimpl.local"], { cwd: tmpDir });
      await execFileAsync("git", ["config", "user.name", "FFImpl Test"], { cwd: tmpDir });
      await fs.writeFile(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "v04-cli-demo", version: "1.0.0", scripts: { test: "node -e \"process.exit(0)\"" } }, null, 2) + "\n",
        "utf8"
      );
      await execFileAsync("git", ["add", "."], { cwd: tmpDir });
      await execFileAsync("git", ["commit", "-m", "initial factory repo"], { cwd: tmpDir });

      // 1) Record cassette during tick, then replay offline at $0 cost
      await runCli(["tick", tmpDir, "--record-cassette", "--approve"]);
      const casDir = path.join(tmpDir, ".factory", "cassettes");
      const files = (await fs.readdir(casDir)).filter((f) => f.endsWith(".json"));
      assert.equal(files.length, 1, "expected 1 recorded cassette file");

      const replayOut = await runCli(["replay", path.join(casDir, files[0]), tmpDir, "--re-evaluate-gates", "--approve"]);
      assert.match(replayOut.stdout, /Replay complete/);
      assert.match(replayOut.stdout, /workerHits=1/);

      // 2) Export to GitHub Actions, Docker Compose, Temporal, and Cloudflare Workflows
      const ghaOut = await runCli(["export", tmpDir, "--target", "github-actions"]);
      assert.match(ghaOut.stdout, /actions\/checkout@/);
      const composeOut = await runCli(["export", tmpDir, "--target", "compose"]);
      assert.match(composeOut.stdout, /ffimpl-server:/);
      const tempOut = await runCli(["export", tmpDir, "--target", "temporal"]);
      assert.match(tempOut.stdout, /proxyActivities/);
      const cfOut = await runCli(["export", tmpDir, "--target", "cloudflare-workflows"]);
      assert.match(cfOut.stdout, /WorkflowEntrypoint/);

      // 3) Plugin conformance CLI for built-in repo plugin (JSON output)
      const confOut = await runCli(["conformance", "local-git", "--kind", "repo", "--format", "json"]);
      const confReport = JSON.parse(confOut.stdout) as { passed: boolean; kind: string; checks: unknown[] };
      assert.equal(confReport.passed, true);
      assert.equal(confReport.kind, "repo");
      assert.ok(confReport.checks.length >= 5);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scores repository Agent Readiness via `ffimpl readiness`, scaffolds baseline files with `--fix`, and enforces `--min-score`", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-readiness-cli-"));
    try {
      await execFileAsync("git", ["init", "-b", "main"], { cwd: tmpDir });
      await fs.writeFile(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "readiness-sample", scripts: { build: "tsc", test: "node --test" } }, null, 2),
        "utf8"
      );

      // 1. Initial JSON score before --fix
      const beforeRes = await runCli(["readiness", tmpDir, "--format", "json"]);
      const before = JSON.parse(beforeRes.stdout) as {
        repoName: string;
        overallScore: number;
        pillars: unknown[];
        recommendations: Array<{ autoFixable: boolean }>;
      };
      assert.equal(before.repoName, "readiness-sample");
      assert.equal(before.pillars.length, 8);
      assert.ok(before.recommendations.some((r) => r.autoFixable));

      // 2. Run --fix and verify AGENTS.md, ROADMAP.md, and .gitignore are scaffolded & score improves
      const afterRes = await runCli(["readiness", tmpDir, "--fix", "--format", "json"]);
      const after = JSON.parse(afterRes.stdout) as { overallScore: number };
      assert.ok(after.overallScore > before.overallScore, `expected score to improve (${before.overallScore} -> ${after.overallScore})`);

      const agentsMd = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf8");
      assert.match(agentsMd, /npm run build/);
      const gitignore = await fs.readFile(path.join(tmpDir, ".gitignore"), "utf8");
      assert.match(gitignore, /\.factory\//);
      const roadmap = await fs.readFile(path.join(tmpDir, "ROADMAP.md"), "utf8");
      assert.match(roadmap, /readiness-sample/);

      // 3. Markdown output + --min-score failure gate
      const mdRes = await runCli(["readiness", tmpDir, "--format", "markdown"]);
      assert.match(mdRes.stdout, /# Agent Readiness Report — readiness-sample/);
      await assert.rejects(() => runCli(["readiness", tmpDir, "--min-score", "99"]), /below required --min-score/i);

      // 4. SVG badge, PR delta (--baseline), and multi-repo org HTML heatmap (--repos)
      const badgeRes = await runCli(["readiness", tmpDir, "--format", "badge"]);
      assert.match(badgeRes.stdout, /^<svg /);
      assert.match(badgeRes.stdout, /Agent Readiness/);

      const basePath = path.join(tmpDir, "baseline.json");
      await fs.writeFile(basePath, beforeRes.stdout, "utf8");
      const deltaRes = await runCli(["readiness", tmpDir, "--format", "markdown", "--baseline", basePath]);
      assert.match(deltaRes.stdout, /<!-- ffimpl-readiness-comment -->/);
      assert.match(deltaRes.stdout, /Newly Passing Checks/);

      const orgHtmlRes = await runCli([
        "readiness",
        "--repos",
        tmpDir,
        "--org-name",
        "DemoOrg",
        "--format",
        "html",
      ]);
      assert.match(orgHtmlRes.stdout, /<!doctype html>/);
      assert.match(orgHtmlRes.stdout, /DemoOrg/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("slices a Markdown RFC via `ffimpl spec --offline --dispatch` into dependency-linked backlog issues", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ffimpl-spec-cli-"));
    try {
      await runCli(["init", tmpDir, "--template", "local", "--worker", "coding-agent"]);
      const specPath = path.join(tmpDir, "rfc.md");
      await fs.writeFile(
        specPath,
        [
          "# Add Health Metrics",
          "",
          "## 1. Implement health collector",
          "Collect latency metrics in src/metrics.ts.",
          "",
          "## 2. Add unit tests for health collector",
          "Add unit tests in src/test/metrics.test.ts.",
        ].join("\n"),
        "utf8"
      );

      const res = await runCli(["spec", specPath, tmpDir, "--offline", "--dispatch"]);
      assert.match(res.stdout, /Workstream Spec Plan:.*Add Health Metrics/);
      assert.match(res.stdout, /Dispatched 2 issue\(s\)/);

      const backlogLines = (await fs.readFile(path.join(tmpDir, "backlog.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; title: string; dependsOn?: string[] });
      const created1 = backlogLines.find((i) => i.title.includes("Implement health collector"));
      const created2 = backlogLines.find((i) => i.title.includes("Add unit tests"));
      assert.ok(created1);
      assert.ok(created2);
      assert.deepEqual(created2.dependsOn, [created1.id]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
