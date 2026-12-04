import { defineFactory } from "../../packages/core/dist/index.js";

/**
 * CDK-Style Factory Definition (`factory.ts`)
 *
 * When a factory grows beyond clean static YAML — e.g. loops, org-wide shared
 * blueprints, or conditional environment gates — you can author `factory.ts`
 * in TypeScript. It compiles to the EXACT same Canonical Factory IR as `factory.yml`!
 */
const environment = process.env.FACTORY_ENV ?? "local";
const isDarkFactory = environment === "sandbox";

const standardGates = ["unit-tests", "guardrails"];

export default defineFactory({
  name: `cdk-factory-${environment}`,
  description: "Authored in TypeScript using defineFactory() — compiles to the same Canonical IR as factory.yml.",
  concurrency: environment === "production" ? 4 : 2,
  backlog: {
    plugin: environment === "production" ? "github-issues" : "local-jsonl",
    path: "../03-verification-loop/backlog.jsonl",
    repo: environment === "production" ? "acme/payments-service" : undefined,
  },
  repo: {
    plugin: "local-git",
    path: "../03-verification-loop/repo",
  },
  sandbox: {
    plugin: "git-worktree",
    cleanup: true,
  },
  workers: {
    coder: {
      plugin: "coding-agent",
      model: process.env.ANTHROPIC_API_KEY ? "anthropic/claude-sonnet-4" : "mock-sonnet",
      context: { agents_md: true, catalog_info: false },
    },
  },
  gates: {
    "unit-tests": { plugin: "shell", command: "node --test" },
    guardrails: {
      plugin: "policy",
      max_diff_lines: 150,
      protected_paths: ["factory.ts", "holdouts/**"],
    },
    approval: {
      plugin: "human",
      mode: isDarkFactory ? "auto" : "required",
    },
  },
  target: {
    plugin: "local-release",
    path: "./releases",
    environment,
  },
  pipeline: [
    { stage: "code", worker: "coder" },
    {
      stage: "verify",
      gates: standardGates,
      on_fail: { goto: "code", max_retries: 3, feedback: true },
    },
    { stage: "approve", gate: "approval" },
    { stage: "release", target: "default" },
  ],
});
