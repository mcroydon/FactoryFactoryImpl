import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compileOpenFactorySpec,
  isOpenFactorySpecObject,
  isOpenFactorySpecYaml,
  parseFactoryYaml,
  parseMarkdownFrontmatter,
  renderCompiledFactoryYaml,
} from "../index.js";

describe("@ffimpl/core (Open Factory Spec compatibility compiler)", () => {
  it("distinguishes OFS factory.yaml from native ffimpl/v1alpha1 configs", () => {
    assert.equal(isOpenFactorySpecObject({ schemaVersion: "v1alpha1", name: "x" }), true);
    assert.equal(isOpenFactorySpecObject({ apiVersion: "ffimpl/v1alpha1", name: "x" }), false);
    assert.equal(isOpenFactorySpecYaml("schemaVersion: v1alpha2\nname: warp-demo\n"), true);
    assert.equal(isOpenFactorySpecYaml("apiVersion: ffimpl/v1alpha1\nname: native-demo\n"), false);
  });

  it("parses Markdown frontmatter and compiles a full OFS bundle into valid ffimpl Canonical IR", () => {
    const fm = parseMarkdownFrontmatter(`---
workerRole: FOREMAN
model: auto
---
You coordinate tasks across the factory.
`);
    assert.equal(fm.frontmatter.workerRole, "FOREMAN");
    assert.equal(fm.body, "You coordinate tasks across the factory.");

    const compiled = compileOpenFactorySpec({
      factoryYaml: `
schemaVersion: v1alpha1
name: acme-ofs-factory
description: Example Open Factory Spec repo
repositories:
  - acme/widget-service
workerDefaults:
  model: auto
  environmentId: ENV_WARP_123
blueprint:
  stages:
    - name: spec
      worker: workers/spec
      gate: true
    - name: implement
      worker: workers/implement
    - name: review
      worker: workers/review
      transitions:
        onChangesRequested: implement
`,
      workers: {
        foreman: {
          markdown: `---\nworkerRole: FOREMAN\n---\nCoordinate incoming GitHub issues.\n`,
        },
        spec: {
          markdown: `---\nharness: opencode\nmodel: ollama/qwen2.5-coder:32b\n---\nWrite concise specs.\n`,
        },
        implement: {
          markdown: `---\nharness: claude-code\n---\nImplement changes with tests.\n`,
          skillPaths: ["workers/implement/skills/ts/SKILL.md"],
        },
        review: {
          markdown: `---\nharness: codex\n---\nReview diffs carefully.\n`,
        },
      },
      stages: {
        implement: "Keep diffs small and run unit tests.",
      },
      scorers: {
        "code-quality": `---
minScore: 0.9
model: anthropic/claude-sonnet-4-5
criteria:
  - Zero regressions
  - Idiomatic error handling
---
Grade the pull request diff for clarity and correctness.
`,
      },
      runners: {
        linux: `image: node:26-alpine\n`,
      },
      sharedSkillPaths: ["skills/repo-conventions/SKILL.md"],
      automationNames: ["github-issues"],
      hasBenchmarks: true,
    });

    assert.equal(compiled.sourceSchemaVersion, "v1alpha1");
    assert.equal(compiled.foremanWorker, "foreman");
    assert.equal(compiled.config.apiVersion, "ffimpl/v1alpha1");
    assert.equal(compiled.config.name, "acme-ofs-factory");
    assert.equal(compiled.config.backlog.plugin, "github-issues");
    assert.equal(compiled.config.backlog.repo, "acme/widget-service");
    assert.equal(compiled.config.target?.plugin, "github-pr");
    assert.equal(compiled.config.target?.draft, true);
    assert.equal(compiled.config.target?.auto_merge, false);
    assert.equal(compiled.config.sandbox?.plugin, "docker");
    assert.equal(compiled.config.sandbox?.image, "node:26-alpine");
    assert.equal(compiled.config.trust?.issue_policy, "authorized-only");

    // Workers mapped accurately with shared + worker-scoped skills & stage prompt
    assert.equal(compiled.config.workers.spec.plugin, "opencode");
    assert.equal(compiled.config.workers.spec.model, "ollama/qwen2.5-coder:32b");
    assert.equal(compiled.config.workers.implement.plugin, "claude-code");
    assert.match(compiled.config.workers.implement.instructions ?? "", /Keep diffs small/);
    assert.deepEqual(compiled.config.workers.implement.skills, [
      "skills/repo-conventions/SKILL.md",
      "workers/implement/skills/ts/SKILL.md",
    ]);
    assert.equal(compiled.config.workers.review.plugin, "codex");

    // Scorer compiled into hidden llm-judge gate & human approval stage emitted after `spec`
    assert.equal(compiled.config.gates["scorer-code-quality"]?.plugin, "llm-judge");
    assert.equal(compiled.config.gates["scorer-code-quality"]?.min_score, 0.9);
    assert.equal(compiled.config.gates["gate-spec"]?.plugin, "human");
    assert.deepEqual(
      compiled.config.pipeline.map((s) => s.stage),
      ["spec", "spec-approval", "implement", "review", "verify", "open-pr"]
    );
    assert.equal(compiled.config.pipeline[4].on_fail?.goto, "implement");

    // Compatibility warnings surfaced clearly
    assert.ok(compiled.warnings.some((w) => w.includes("foreman")));
    assert.ok(compiled.warnings.some((w) => w.includes("environmentId")));
    assert.ok(compiled.warnings.some((w) => w.includes("transitions")));
    assert.ok(compiled.warnings.some((w) => w.includes("automations")));
    assert.ok(compiled.warnings.some((w) => w.includes("benchmarks")));

    // Rendered YAML round-trips cleanly through native parseFactoryYaml
    const yamlOut = renderCompiledFactoryYaml(compiled.config, ["Imported from OFS"]);
    const reparsed = parseFactoryYaml(yamlOut);
    assert.equal(reparsed.config.name, "acme-ofs-factory");
    assert.equal(reparsed.config.workers.implement.plugin, "claude-code");
  });

  it("supports OFS object-map blueprint.stages shape in local mode", () => {
    const compiled = compileOpenFactorySpec(
      {
        factoryYaml: `
schemaVersion: v1alpha2
name: map-stages-demo
workerDefaults:
  harness: pi
blueprint:
  stages:
    triage:
      worker: triage
    implement:
      worker: coder
`,
      },
      { mode: "local" }
    );

    assert.equal(compiled.config.backlog.plugin, "local-jsonl");
    assert.equal(compiled.config.repo.plugin, "local-git");
    assert.equal(compiled.config.target?.plugin, "local-release");
    assert.equal(compiled.config.workers.triage.plugin, "pi");
    assert.equal(compiled.config.workers.coder.plugin, "pi");
    assert.deepEqual(
      compiled.config.pipeline.map((s) => s.stage),
      ["triage", "implement", "verify", "release"]
    );
  });
});
