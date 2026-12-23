import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type InitTemplate = "local" | "github";
export type InitWorker =
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "pi"
  | "agy"
  | "opencode"
  | "goose"
  | "copilot"
  | "cursor"
  | "gemini-acp"
  | "acp"
  | "coding-agent";

export interface InitOptions {
  dir: string;
  name?: string;
  template?: InitTemplate;
  repo?: string;
  worker?: InitWorker;
  actor?: string;
  testCommand?: string;
  force?: boolean;
  /** Optional binary detector override (useful for deterministic unit tests) */
  detectBinary?: (bin: string) => Promise<boolean>;
}

export interface InitResult {
  dir: string;
  template: InitTemplate;
  worker: InitWorker;
  repo?: string;
  created: string[];
  updated: string[];
  skipped: string[];
}

async function defaultHasBinary(bin: string): Promise<boolean> {
  try {
    await execFileAsync("which", [bin]);
    return true;
  } catch {
    return false;
  }
}

async function detectGitHubRemote(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], { cwd: dir });
    const match = stdout.trim().match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    return match?.[1];
  } catch {
    return undefined;
  }
}

async function detectTestCommand(dir: string): Promise<string> {
  const exists = async (name: string) =>
    fs
      .access(path.join(dir, name))
      .then(() => true)
      .catch(() => false);

  if (await exists("package.json")) return "npm test";
  if ((await exists("pyproject.toml")) || (await exists("pytest.ini"))) return "pytest";
  if (await exists("go.mod")) return "go test ./...";
  if (await exists("Cargo.toml")) return "cargo test";
  return "npm test";
}

function sanitizeFactoryName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "my-software-factory";
}

function renderWorkerBlock(worker: InitWorker): string {
  if (worker === "coding-agent") {
    return `workers:
  coder:
    plugin: coding-agent
    model: mock-sonnet # Replace with anthropic/claude-opus-5-6, openai/gpt-4.1, or gemini/gemini-4-neon
    context:
      agents_md: true`;
  }
  if (worker === "agy") {
    return `workers:
  coder:
    plugin: agy
    model: gemini-4-neon-high # Run \`agy models\` for available models
    context:
      agents_md: true`;
  }
  if (worker === "acp") {
    return `workers:
  coder:
    plugin: acp
    command: opencode # Or any ACP-compliant agent (goose, copilot, cursor-agent, gemini, etc.)
    args: [acp]
    context:
      agents_md: true`;
  }
  return `workers:
  coder:
    plugin: ${worker}
    context:
      agents_md: true`;
}

function renderFactoryYaml(params: {
  name: string;
  template: InitTemplate;
  repoSlug: string;
  worker: InitWorker;
  actor: string;
  testCommand: string;
}): string {
  const { name, template, repoSlug, worker, actor, testCommand } = params;
  const workerBlock = renderWorkerBlock(worker);

  if (template === "github") {
    return `apiVersion: ffimpl/v1alpha1
name: ${name}

trust:
  authorized_actors: [${actor}]
  allowed_associations: [OWNER, MEMBER, COLLABORATOR]
  issue_policy: authorized-only   # authorized-only | locked-only | labeled-by-authorized
  require_approver_match: true
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true

budgets:
  max_tokens_per_run: 80000
  max_issues_per_run: 3
  max_stage_executions: 25
  max_cost_usd_per_run: 5.00

backlog:
  plugin: github-issues
  repo: ${repoSlug}
  labels: [factory:ready]
  close_on_done: false   # Let merged PRs close issues via \`Fixes #N\`

repo:
  plugin: github
  repo: ${repoSlug}
  default_branch: main
  push_branch: true

sandbox:
  plugin: git-worktree
  cleanup: true

${workerBlock}

gates:
  unit-tests:
    plugin: shell
    command: ${testCommand}
  guardrails:
    plugin: policy
    max_diff_lines: 400
    protected_paths: [.github/workflows/**, factory.yml, AGENTS.md]

target:
  plugin: github-pr
  repo: ${repoSlug}
  base: main
  draft: true
  auto_merge: false

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: open-pr
    target: default

post_merge:
  - stage: smoke-test
    gate: unit-tests

post_merge_on_failure:
  action: open-issue
  labels: [regression, factory:ready]
  priority: high
`;
  }

  return `apiVersion: ffimpl/v1alpha1
name: ${name}

trust:
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
  scrub_host_env: true

budgets:
  max_tokens_per_run: 80000
  max_issues_per_run: 3
  max_stage_executions: 25
  max_cost_usd_per_run: 5.00

backlog:
  plugin: local-jsonl
  path: ./backlog.jsonl

repo:
  plugin: local-git
  path: .
  default_branch: main

sandbox:
  plugin: git-worktree
  cleanup: true

${workerBlock}

gates:
  unit-tests:
    plugin: shell
    command: ${testCommand}
  guardrails:
    plugin: policy
    max_diff_lines: 400
    protected_paths: [.github/workflows/**, factory.yml, AGENTS.md]

target:
  plugin: local-release
  path: ./.factory/releases

pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, guardrails]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: release
    target: default
`;
}

function renderAgentsMd(name: string, testCommand: string): string {
  return `# AGENTS.md — ${name}

Repository instructions automatically loaded by \`ffimpl\` workers before editing code.

## Working Agreements
- Keep changes tightly scoped to the claimed issue.
- Write or update deterministic tests covering edge cases (the factory verification gate runs \`${testCommand}\` automatically after your edits).
- Do not modify \`.github/workflows/**\`, \`factory.yml\`, or \`AGENTS.md\`.
- Avoid adding unnecessary third-party dependencies when standard library APIs suffice.
`;
}

const DEFAULT_GITIGNORE = `# FactoryFactoryImpl runtime state (worktrees, repo cache, leases, traces)
.factory/

# Secrets & local env
.env
.env.*
!.env.example

# Dependencies & build output
node_modules/
dist/
coverage/
*.tsbuildinfo

# OS
.DS_Store
`;

export async function scaffoldFactory(options: InitOptions): Promise<InitResult> {
  const dir = path.resolve(options.dir);
  await fs.mkdir(dir, { recursive: true });

  const hasBin = options.detectBinary ?? defaultHasBinary;
  const detectedRemote = await detectGitHubRemote(dir);
  const template: InitTemplate =
    options.template ?? (options.repo || detectedRemote ? "github" : "local");
  const repoSlug = options.repo ?? detectedRemote ?? "YOUR_ORG/YOUR_REPO";

  let worker: InitWorker;
  if (options.worker) {
    worker = options.worker;
  } else if (await hasBin("claude")) {
    worker = "claude-code";
  } else if (await hasBin("codex")) {
    worker = "codex";
  } else if (await hasBin("gemini")) {
    worker = "gemini-cli";
  } else if (await hasBin("pi")) {
    worker = "pi";
  } else if (await hasBin("agy")) {
    worker = "agy";
  } else if (await hasBin("opencode")) {
    worker = "opencode";
  } else if (await hasBin("copilot")) {
    worker = "copilot";
  } else if (await hasBin("cursor-agent")) {
    worker = "cursor";
  } else if (await hasBin("goose")) {
    worker = "goose";
  } else {
    worker = "coding-agent";
  }

  const name = sanitizeFactoryName(options.name ?? path.basename(dir));
  const actor = options.actor?.trim() || "YOUR_GITHUB_USERNAME";
  const testCommand = options.testCommand?.trim() || (await detectTestCommand(dir));

  const created: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];

  const writeIfAllowed = async (relPath: string, content: string) => {
    const abs = path.join(dir, relPath);
    const exists = await fs
      .access(abs)
      .then(() => true)
      .catch(() => false);
    if (exists && !options.force) {
      skipped.push(relPath);
      return;
    }
    await fs.writeFile(abs, content, "utf8");
    if (exists) updated.push(relPath);
    else created.push(relPath);
  };

  await writeIfAllowed(
    "factory.yml",
    renderFactoryYaml({ name, template, repoSlug, worker, actor, testCommand })
  );

  await writeIfAllowed("AGENTS.md", renderAgentsMd(name, testCommand));

  if (template === "local") {
    const starterIssue = JSON.stringify({
      id: "ISS-1",
      title: "Add initial module and unit tests",
      description: "Implement the first working feature and add deterministic unit tests.",
      status: "todo",
      labels: ["feature"],
    });
    await writeIfAllowed("backlog.jsonl", `${starterIssue}\n`);
  }

  // Ensure .factory/ is ignored in .gitignore
  const gitignorePath = path.join(dir, ".gitignore");
  const existingIgnore = await fs.readFile(gitignorePath, "utf8").catch(() => null);
  if (existingIgnore === null) {
    await fs.writeFile(gitignorePath, DEFAULT_GITIGNORE, "utf8");
    created.push(".gitignore");
  } else if (!/^\s*\.factory\/?\s*$/m.test(existingIgnore)) {
    const sep = existingIgnore.endsWith("\n") || existingIgnore.length === 0 ? "" : "\n";
    await fs.writeFile(
      gitignorePath,
      `${existingIgnore}${sep}\n# FactoryFactoryImpl runtime state\n.factory/\n`,
      "utf8"
    );
    updated.push(".gitignore");
  } else {
    skipped.push(".gitignore");
  }

  return {
    dir,
    template,
    worker,
    repo: template === "github" ? repoSlug : undefined,
    created,
    updated,
    skipped,
  };
}
