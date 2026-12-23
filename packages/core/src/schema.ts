import { z } from "zod";

/**
 * Canonical Factory IR (Intermediate Representation)
 *
 * Whether authored in `factory.yml`, JSON, or TypeScript (`defineFactory(...)`),
 * every configuration compiles down to this validated IR before planning or execution.
 */

export const BacklogConfigSchema = z
  .object({
    plugin: z.string().min(1).describe("Backlog provider plugin name (e.g. local-jsonl, github-issues, memory)"),
    path: z.string().optional().describe("Local file path for file-backed backlogs"),
    repo: z.string().optional().describe("Remote repository slug (owner/name) for external trackers"),
    labels: z.array(z.string()).optional().describe("Filter issues by labels"),
  })
  .passthrough();

export const RepoConfigSchema = z
  .object({
    plugin: z.string().min(1).describe("Repository provider plugin name (e.g. local-git, github, memory)"),
    path: z.string().optional().describe("Local repository directory path"),
    default_branch: z.string().default("main").describe("Primary integration branch"),
    remote: z.string().optional().describe("Optional git remote URL or slug"),
  })
  .passthrough();

export const SandboxConfigSchema = z
  .object({
    plugin: z
      .string()
      .min(1)
      .describe(
        "Sandbox isolation provider (e.g. git-worktree, docker, podman, apple-container, cloudflare-sandbox, e2b, modal, remote-sandbox, none, memory)"
      ),
    root: z.string().optional().describe("Directory where ephemeral sandboxes are created"),
    workspace_mode: z
      .enum(["worktree", "clone"])
      .optional()
      .describe("Workspace creation strategy: 'worktree' (fast shared .git) or 'clone' (container-native self-contained .git)"),
    runtime_bin: z
      .string()
      .optional()
      .describe("Optional container CLI binary override (defaults to docker, podman, or container)"),
    endpoint: z
      .string()
      .optional()
      .describe("HTTP endpoint URL for remote microVM sandboxes (cloudflare-sandbox, e2b, modal, remote-sandbox)"),
    token_env: z
      .string()
      .optional()
      .describe("Environment variable name holding the Bearer token / API key for remote sandboxes"),
    template: z
      .string()
      .optional()
      .describe("Remote sandbox template / image identifier (e.g. E2B template ID or Cloudflare Sandbox image)"),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Per-command execution timeout in milliseconds for remote sandboxes"),
    image: z.string().optional().describe("Container image for docker/podman/apple-container sandbox gates/tests (e.g. node:26-alpine)"),
    agent_image: z
      .string()
      .optional()
      .describe("Optional container image with CLI coding agents (claude/codex/gemini) baked in"),
    containerize_workers: z
      .boolean()
      .optional()
      .describe("Run CLI coding workers inside Docker (auto-enabled when agent_image is set or for command-agent)"),
    network: z.enum(["none", "bridge", "host"]).default("none").describe("Container network mode for docker sandbox"),
    workdir: z.string().default("/workspace").describe("Working directory inside container sandbox"),
    read_only: z.boolean().default(true).describe("Mount container root filesystem read-only with /tmp tmpfs"),
    memory: z.string().optional().describe("Docker container memory limit (default 1g)"),
    cpus: z.union([z.string(), z.number()]).optional().describe("Docker container CPU limit (default 2)"),
    pids_limit: z.number().int().positive().optional().describe("Docker container PID limit (default 128)"),
    cleanup: z.boolean().default(true).describe("Remove sandbox after merge/completion"),
  })
  .passthrough();

export const McpServerConfigSchema = z
  .object({
    command: z.string().min(1).describe("Executable command to spawn the stdio MCP server"),
    args: z.array(z.string()).default([]).describe("Command arguments for the MCP server"),
    env: z.record(z.string(), z.string()).optional().describe("Additional environment variables"),
  })
  .passthrough();

export const WorkerContextSchema = z
  .object({
    agents_md: z.boolean().default(true).describe("Automatically load AGENTS.md from the repo"),
    catalog_info: z.boolean().default(false).describe("Load Backstage catalog-info.yaml metadata if present"),
    extra_files: z.array(z.string()).optional().describe("Additional context files to inject"),
  })
  .default({ agents_md: true, catalog_info: false });

export const ReasoningEffortSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const WorkerConfigSchema = z
  .object({
    plugin: z
      .string()
      .min(1)
      .describe("Worker provider (e.g. shell, coding-agent, planner-agent, reviewer-agent, llm-agent, agy, acp, rpc)"),
    role: z.enum(["deterministic", "planner", "coder", "reviewer", "releaser", "custom"]).optional(),
    command: z.string().optional().describe("Shell command for deterministic/script workers, or binary override for CLI/ACP workers"),
    transport: z
      .enum(["cli", "acp"])
      .optional()
      .describe("Transport for CLI agent workers: native CLI flags ('cli') or Agent Client Protocol stdio JSON-RPC ('acp')"),
    allow_terminal: z
      .boolean()
      .optional()
      .describe("ACP workers: allow agent terminal/execute permission requests (default false)"),
    model: z.string().optional().describe("Model identifier (e.g. mock-sonnet, anthropic/claude-opus-5-6, gemini/gemini-4-neon, gemini-4-neon-high)"),
    reasoning_effort: ReasoningEffortSchema.optional().describe("Reasoning / thinking effort level for supported models (none, low, medium, high, xhigh, max)"),
    thinking_level: ReasoningEffortSchema.optional().describe("Alias for reasoning_effort (maps to Gemini thinkingConfig.thinkingLevel)"),
    instructions: z.string().optional().describe("Inline instructions or path to a prompt file"),
    skills: z.array(z.string()).default([]).describe("Paths to AAIF SKILL.md files attached to this worker"),
    tools: z.array(z.string()).default([]).describe("MCP tool URIs or built-in tool allowlist"),
    mcp_servers: z.array(z.string()).default([]).describe("Named MCP servers from top-level mcp_servers attached to this worker"),
    agent_loop: z
      .enum(["auto", "single-shot", "tool-loop"])
      .default("auto")
      .describe("Execution mode for live LLM workers: single-shot JSON patch or multi-turn tool-calling loop"),
    max_turns: z.number().int().min(1).max(30).default(8).describe("Maximum tool-calling turns per invocation"),
    context: WorkerContextSchema.optional(),
    max_tokens: z.number().int().positive().optional().describe("Per-invocation token cap"),
  })
  .passthrough();

export const TeamConfigSchema = z
  .object({
    members: z.array(z.string().min(1)).min(1).describe("Worker IDs belonging to this team"),
    strategy: z
      .enum(["sequential", "parallel", "decompose-parallel-review"])
      .default("sequential")
      .describe("Coordination strategy across team members"),
  })
  .passthrough();

export const TwinConfigSchema = z
  .object({
    plugin: z.string().min(1).default("process").describe("Digital twin lifecycle provider (e.g. process, docker, mock, or external plugin)"),
    command: z.string().optional().describe("Shell command to launch a local process twin"),
    image: z.string().optional().describe("Docker image for a containerized digital twin"),
    ports: z.array(z.string()).default([]).describe("Host:container port mappings for Docker twins"),
    ready_url: z.string().optional().describe("HTTP readiness URL polled until 2xx before gates run"),
    startup_timeout_ms: z.number().int().positive().default(15_000),
    env: z.record(z.string(), z.string()).default({}).describe("Env vars exported to the twin and downstream gates"),
  })
  .passthrough();

export const GateConfigSchema = z
  .object({
    plugin: z
      .string()
      .min(1)
      .describe("Gate provider (e.g. shell, holdout-suite, policy, human, reviewer-agent, llm-judge, browser-verify, github-checks, rpc)"),
    command: z.string().optional().describe("Command for shell-based CI/lint/test gates"),
    path: z.string().optional().describe("Directory containing holdout scenarios"),
    hidden_from_workers: z
      .boolean()
      .default(false)
      .describe("When true, coding workers cannot inspect this gate's scenarios (StrongDM holdout pattern)"),
    max_diff_lines: z.number().int().positive().optional().describe("Policy gate: maximum changed lines"),
    protected_paths: z.array(z.string()).optional().describe("Policy gate: glob/prefix paths workers cannot modify"),
    max_tokens_per_issue: z.number().int().positive().optional().describe("Policy gate: token budget per issue"),
    mode: z.enum(["required", "auto"]).optional().describe("Human gate mode: required (L4) vs auto (L5 dark factory)"),
    slack_webhook: z.string().optional().describe("Human gate: optional Slack incoming webhook URL for approval alerts"),
    worker: z.string().optional().describe("Optional evaluator worker ID (for independent AI review gates)"),
    model: z.string().optional().describe("Model identifier for llm-judge rubric evaluation"),
    reasoning_effort: ReasoningEffortSchema.optional().describe("Reasoning / thinking effort level for llm-judge (none, low, medium, high, xhigh, max)"),
    thinking_level: ReasoningEffortSchema.optional().describe("Alias for reasoning_effort on llm-judge (maps to Gemini thinkingConfig.thinkingLevel)"),
    base_url: z.string().optional().describe("Optional custom API base URL for llm-judge"),
    rubric: z.string().optional().describe("Natural-language rubric for llm-judge"),
    criteria: z.array(z.string()).optional().describe("Explicit behavioral acceptance criteria scored by llm-judge"),
    min_score: z.number().min(0).max(1).default(0.85).optional().describe("Minimum satisfaction score (0.0-1.0) for llm-judge"),
    url: z.string().optional().describe("browser-verify gate: target base URL (defaults to loopback-only unless allow_external_url: true)"),
    start_command: z.string().optional().describe("browser-verify gate: optional dev server command started inside workspace and stopped after verification"),
    ready_url: z.string().optional().describe("browser-verify gate: readiness URL polled before capturing routes"),
    startup_timeout_ms: z.number().int().positive().optional().describe("browser-verify gate: server readiness timeout in milliseconds"),
    routes: z.array(z.string()).optional().describe("browser-verify gate: list of routes to visit and screenshot (e.g. ['/', '/pricing'])"),
    viewport: z
      .object({
        width: z.number().int().min(320).max(3840).default(1280),
        height: z.number().int().min(240).max(2160).default(800),
      })
      .optional()
      .describe("browser-verify gate: viewport dimensions for headless screenshot capture"),
    fail_on_console_error: z.boolean().optional().describe("browser-verify gate: fail gate when page console/runtime errors occur (default true)"),
    fail_on_http_error: z.boolean().optional().describe("browser-verify gate: fail gate on HTTP >= 400 responses (default true)"),
    max_pixel_diff_ratio: z.number().min(0).max(1).optional().describe("browser-verify gate: maximum allowed visual diff ratio against baseline screenshots"),
    capture_command: z.string().optional().describe("browser-verify gate: optional custom capture command emitting JSON captures"),
    require_browser: z.boolean().optional().describe("browser-verify gate: fail if neither Playwright nor Chromium is available (default false)"),
    allow_external_url: z.boolean().optional().describe("browser-verify gate: explicitly allow non-loopback URLs (default false for SSRF protection)"),
  })
  .passthrough();

export const TargetConfigSchema = z
  .object({
    plugin: z.string().min(1).describe("Deployment target provider (e.g. local-release, preview, github-release, memory)"),
    path: z.string().optional().describe("Output directory for local release deployments"),
    environment: z.string().default("local").describe("Logical target environment name"),
  })
  .passthrough();

export const ProbeActionSchema = z.object({
  action: z.enum(["open-issue", "rollback", "notify"]).default("open-issue"),
  labels: z.array(z.string()).default(["regression", "auto-filed"]),
  priority: z.enum(["low", "medium", "high", "critical"]).default("high"),
});

export const ProbeConfigSchema = z
  .object({
    plugin: z.string().min(1).describe("Post-deploy probe provider (e.g. local-health, http-health, memory)"),
    target: z.string().default("default").describe("Target name to verify after deployment"),
    command: z.string().optional().describe("Optional shell command to verify deployed release"),
    url: z.string().optional().describe("Optional HTTP health URL"),
    on_failure: ProbeActionSchema.default({
      action: "open-issue",
      labels: ["regression", "auto-filed"],
      priority: "high",
    }),
  })
  .passthrough();

export const OnFailEdgeSchema = z.object({
  goto: z.string().min(1).describe("Stage name to loop back to on failure"),
  max_retries: z.number().int().min(0).max(20).default(2).describe("Mechanical upper bound on retry loops"),
  feedback: z.boolean().default(true).describe("Feed failure diagnostics back into the target stage's context"),
});

export const PipelineStageSchema = z
  .object({
    stage: z.string().min(1).describe("Unique stage name in the factory pipeline"),
    worker: z.string().optional().describe("Worker ID executed at this stage"),
    team: z.string().optional().describe("Team ID executed at this stage"),
    gate: z.string().optional().describe("Single gate ID checked at this stage"),
    gates: z.array(z.string().min(1)).optional().describe("Multiple gate IDs checked at this stage"),
    target: z.string().optional().describe("Deployment target ID ('default' refers to top-level target)"),
    probe: z.string().optional().describe("Post-deploy telemetry probe ID"),
    on_fail: OnFailEdgeSchema.optional().describe("Bounded self-healing loop edge on failure"),
  })
  .refine(
    (s) => {
      const kinds = [
        Boolean(s.worker),
        Boolean(s.team),
        Boolean(s.gate || (s.gates && s.gates.length > 0)),
        Boolean(s.target),
        Boolean(s.probe),
      ].filter(Boolean);
      return kinds.length === 1;
    },
    {
      message: "Each pipeline stage must specify exactly one of: worker, team, gate(s), target, or probe",
    }
  );

export const BudgetsConfigSchema = z
  .object({
    max_tokens_per_run: z.number().int().positive().default(100_000),
    max_issues_per_run: z.number().int().positive().default(10),
    max_stage_executions: z.number().int().positive().default(50),
    max_cost_usd_per_run: z
      .number()
      .positive()
      .optional()
      .describe("Hard USD spend circuit breaker per factory run (denial-of-wallet protection)"),
    max_cost_usd_per_day: z
      .number()
      .positive()
      .optional()
      .describe("Hard rolling 24-hour USD spend cap enforced across runs and `watch` cycles via StateStore"),
    max_consecutive_failures: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("Circuit breaker: halt/pause `run` and `watch` after N consecutive blocked/failed outcomes"),
    max_wall_time_ms: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Hard wall-clock time cap in milliseconds per factory run"),
    max_files_changed: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Blast-radius cap: maximum distinct files a worker may modify per issue"),
  })
  .default({
    max_tokens_per_run: 100_000,
    max_issues_per_run: 10,
    max_stage_executions: 50,
  });

export const AuthorAssociationSchema = z.enum([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
]);

export const TrustConfigSchema = z.object({
  authorized_actors: z
    .array(z.string().min(1))
    .default([])
    .describe("Explicit allowlist of actor logins (e.g. GitHub usernames) authorized to trigger work or /approve"),
  readonly_actors: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional allowlist of actor logins granted read-only Control Plane access without mutation rights"),
  allowed_associations: z
    .array(AuthorAssociationSchema)
    .default(["OWNER", "MEMBER", "COLLABORATOR"])
    .describe("Repository roles trusted when authorized_actors is empty (default: OWNER, MEMBER, COLLABORATOR)"),
  issue_policy: z
    .enum(["authorized-only", "labeled-by-authorized", "locked-only", "any"])
    .default("authorized-only")
    .describe("Controls whether public-repo issues from untrusted authors can enter the factory"),
  require_approver_match: z
    .boolean()
    .default(true)
    .describe("Require GitHub /approve comments to come from an authorized actor or role"),
  deny_paths: z
    .array(z.string().min(1))
    .default([".github/workflows/**", "factory.yml", "AGENTS.md", ".git/**"])
    .describe("Workspace paths workers are mechanically blocked from modifying"),
  scrub_host_env: z
    .boolean()
    .default(true)
    .describe("Strip host credentials (GITHUB_TOKEN, *_API_KEY, *_SECRET, etc.) from shell gates and workers"),
});

export const PluginKindSchema = z.enum([
  "backlog",
  "repo",
  "worker",
  "gate",
  "target",
  "probe",
  "twin",
]);

export const ExternalPluginConfigSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .optional()
      .describe("Plugin name exposed to factory.yml (required for command/JSON-RPC plugins)"),
    module: z
      .string()
      .min(1)
      .optional()
      .describe("Local JS/TS file path or npm package specifier exporting register(registry) or plugin objects"),
    command: z
      .string()
      .min(1)
      .optional()
      .describe("Executable command for a language-agnostic stdio JSON-RPC 2.0 plugin (Go, Python, Rust, Bash, etc.)"),
    kind: PluginKindSchema.optional().describe("Primitive kind implemented by a command/JSON-RPC plugin"),
    env: z.record(z.string(), z.string()).default({}).describe("Extra environment variables passed to the plugin"),
    timeout_ms: z.number().int().positive().default(30_000).describe("Per-call timeout for JSON-RPC plugins"),
  })
  .refine((p) => Boolean(p.module) !== Boolean(p.command), {
    message: "Each external plugin entry must specify either `module` (ESM/npm) OR `command` (JSON-RPC executable), not both",
  })
  .refine((p) => !p.command || (Boolean(p.name) && Boolean(p.kind)), {
    message: "External `command` (JSON-RPC) plugins must specify both `name` and `kind`",
  });

export const MergePolicySchema = z
  .object({
    reconcile_on_run: z
      .boolean()
      .default(false)
      .describe("Reconcile & merge ready `in_review` PRs/MRs at the start of `run` / `watch` before claiming new work"),
    require_approval: z
      .boolean()
      .default(true)
      .describe("Require an authorized human approval (e.g. PR review, /approve comment, or `ffimpl approve`)"),
    require_checks: z
      .boolean()
      .default(true)
      .describe("Require CI checks/statuses on the PR head commit to pass when checks exist"),
    allow_draft_when_approved: z
      .boolean()
      .default(true)
      .describe("Mark an approved Draft PR ready for review automatically before merging"),
    merge_method: z.enum(["squash", "merge", "rebase"]).default("squash").describe("Default merge method"),
    delete_branch: z.boolean().default(true).describe("Delete remote feature branch after merging"),
    target: z.string().default("default").describe("Target name from factory.yml used for merging"),
  })
  .passthrough();

export const StateConfigSchema = z
  .object({
    backend: z
      .enum(["file", "sqlite", "postgres", "http"])
      .default("file")
      .describe(
        "Durable state backend: local JSON file, built-in node:sqlite, multi-host PostgreSQL (`postgres`), or remote REST/Cloudflare Worker (`http`)"
      ),
    path: z.string().min(1).optional().describe("Optional custom path for file / SQLite DB"),
    url: z
      .string()
      .min(1)
      .optional()
      .describe("Connection URL for `postgres` (or DATABASE_URL / FFIMPL_DATABASE_URL) or base endpoint URL for `http` state server"),
    table: z
      .string()
      .min(1)
      .optional()
      .describe("Optional PostgreSQL table name prefix (defaults to `ffimpl_state`)"),
    token_env: z
      .string()
      .min(1)
      .optional()
      .describe("Environment variable holding the Bearer token for `http` remote state backend (default FFIMPL_STATE_TOKEN)"),
  })
  .passthrough();

export const ScoutConfigSchema = z
  .object({
    worker: z.string().min(1).describe("Worker ID from `workers:` invoked in read-only mode to propose next work"),
    sources: z
      .array(z.string().min(1))
      .default(["ROADMAP.md", "README.md"])
      .describe("Repo-relative files read as north-star/telemetry inputs (e.g. ROADMAP.md, README.md, .factory/events.jsonl)"),
    mode: z
      .enum(["propose", "auto"])
      .default("propose")
      .describe("'propose' files issues for human review; 'auto' files directly with backlog ready labels"),
    proposal_labels: z
      .array(z.string().min(1))
      .default(["factory:proposed"])
      .describe("Labels applied to scouted issues when mode is 'propose'"),
    auto_labels: z
      .array(z.string().min(1))
      .optional()
      .describe("Labels applied when mode is 'auto' (defaults to backlog.labels or ['factory:ready'])"),
    max_open_proposals: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(3)
      .describe("Skip scouting when this many open proposal/ready issues already exist"),
    max_proposals_per_run: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(2)
      .describe("Maximum number of new issues to propose per scout invocation"),
    cooldown_minutes: z
      .number()
      .min(0)
      .default(60)
      .describe("Minimum minutes between scout runs (persisted in StateStore)"),
    on_idle: z
      .boolean()
      .default(false)
      .describe("Run scout automatically inside `ffimpl watch` when backlog has 0 claimable issues"),
    instructions: z.string().optional().describe("Optional prioritization guidance for the scout worker"),
  })
  .passthrough();

export const FactoryConfigSchema = z.object({
  apiVersion: z.literal("ffimpl/v1alpha1").default("ffimpl/v1alpha1"),
  name: z.string().min(1).describe("Human-readable factory name"),
  description: z.string().optional(),
  concurrency: z.number().int().min(1).max(16).default(1).describe("Maximum issues processed in parallel"),
  plugins: z.array(ExternalPluginConfigSchema).default([]).describe("External ESM/npm or JSON-RPC 2.0 plugins"),
  backlog: BacklogConfigSchema,
  repo: RepoConfigSchema,
  sandbox: SandboxConfigSchema.optional(),
  mcp_servers: z.record(z.string(), McpServerConfigSchema).default({}),
  twins: z.record(z.string(), TwinConfigSchema).default({}),
  workers: z.record(z.string(), WorkerConfigSchema).default({}),
  teams: z.record(z.string(), TeamConfigSchema).default({}),
  gates: z.record(z.string(), GateConfigSchema).default({}),
  target: TargetConfigSchema.optional(),
  targets: z.record(z.string(), TargetConfigSchema).default({}),
  probes: z.record(z.string(), ProbeConfigSchema).default({}),
  budgets: BudgetsConfigSchema.optional(),
  trust: TrustConfigSchema.optional(),
  pipeline: z.array(PipelineStageSchema).min(1).describe("Ordered pipeline stages with optional bounded retry edges"),
  post_merge: z
    .array(PipelineStageSchema)
    .default([])
    .describe("Stages executed after a PR merges to default_branch (smoke tests, hidden holdouts, live probes, releases)"),
  post_merge_on_failure: ProbeActionSchema.optional().describe(
    "Action taken when a post_merge gate fails (defaults to opening a regression issue)"
  ),
  merge_policy: MergePolicySchema.optional().describe(
    "Level 4 merge reconciliation policy for landing ready `in_review` PRs inside `run` / `watch`"
  ),
  scout: ScoutConfigSchema.optional().describe(
    "Proactive read-only discovery loop that proposes next bounded issues from ROADMAP.md, codebase, and traces"
  ),
  state: StateConfigSchema.optional().describe(
    "Durable state backend configuration (`file` default or `sqlite` via Node built-in node:sqlite)"
  ),
});

export type BacklogConfig = z.infer<typeof BacklogConfigSchema>;
export type RepoConfig = z.infer<typeof RepoConfigSchema>;
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type TwinConfig = z.infer<typeof TwinConfigSchema>;
export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;
export type TeamConfig = z.infer<typeof TeamConfigSchema>;
export type GateConfig = z.infer<typeof GateConfigSchema>;
export type TargetConfig = z.infer<typeof TargetConfigSchema>;
export type ProbeConfig = z.infer<typeof ProbeConfigSchema>;
export type PipelineStageConfig = z.infer<typeof PipelineStageSchema>;
export type BudgetsConfig = z.infer<typeof BudgetsConfigSchema>;
export type TrustConfig = z.infer<typeof TrustConfigSchema>;
export type MergePolicyConfig = z.infer<typeof MergePolicySchema>;
export type ScoutConfig = z.infer<typeof ScoutConfigSchema>;
export type StateConfig = z.infer<typeof StateConfigSchema>;
export type PluginKind = z.infer<typeof PluginKindSchema>;
export type ExternalPluginConfig = z.infer<typeof ExternalPluginConfigSchema>;
export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;
export type FactoryConfigInput = z.input<typeof FactoryConfigSchema>;

/**
 * CDK-style TypeScript helper!
 * Allows authoring `factory.ts` with full static typing, loops, and reusable blueprints
 * that compile directly into the exact same Canonical Factory IR as `factory.yml`.
 */
export function defineFactory(config: FactoryConfigInput): FactoryConfig {
  return FactoryConfigSchema.parse(config);
}

/**
 * Canonical JSON Schema (Draft 2020-12) for editor autocomplete and shift-left validation.
 */
export function generateFactoryJsonSchema(): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "urn:ffimpl:schema:factory:v1alpha1",
    title: "Software Factory Configuration (factory.yml)",
    description:
      "Declarative, tool-agnostic configuration for a first-principles software factory (ffimpl/v1alpha1).",
    type: "object",
    required: ["name", "backlog", "repo", "pipeline"],
    additionalProperties: false,
    properties: {
      apiVersion: {
        type: "string",
        const: "ffimpl/v1alpha1",
        default: "ffimpl/v1alpha1",
      },
      name: { type: "string", minLength: 1 },
      description: { type: "string" },
      concurrency: { type: "integer", minimum: 1, maximum: 16, default: 1 },
      plugins: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            module: { type: "string" },
            command: { type: "string" },
            kind: {
              type: "string",
              enum: ["backlog", "repo", "worker", "gate", "target", "probe", "twin"],
            },
            env: { type: "object", additionalProperties: { type: "string" } },
            timeout_ms: { type: "integer", minimum: 1 },
          },
        },
      },
      backlog: {
        type: "object",
        required: ["plugin"],
        properties: {
          plugin: { type: "string" },
          path: { type: "string" },
          repo: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
        },
        additionalProperties: true,
      },
      repo: {
        type: "object",
        required: ["plugin"],
        properties: {
          plugin: { type: "string" },
          path: { type: "string" },
          repo: { type: "string", description: "GitHub repository slug (owner/name)" },
          default_branch: { type: "string", default: "main" },
          remote: { type: "string" },
          push_branch: { type: "boolean", default: true },
        },
        additionalProperties: true,
      },
      sandbox: {
        type: "object",
        required: ["plugin"],
        properties: {
          plugin: { type: "string" },
          root: { type: "string" },
          workspace_mode: { type: "string", enum: ["worktree", "clone"] },
          runtime_bin: { type: "string" },
          endpoint: { type: "string" },
          token_env: { type: "string" },
          template: { type: "string" },
          timeout_ms: { type: "integer", minimum: 1 },
          image: { type: "string" },
          agent_image: { type: "string" },
          containerize_workers: { type: "boolean" },
          network: { type: "string", enum: ["none", "bridge", "host"], default: "none" },
          workdir: { type: "string", default: "/workspace" },
          read_only: { type: "boolean", default: true },
          memory: { type: "string", default: "1g" },
          cpus: { type: ["string", "number"] },
          pids_limit: { type: "integer", minimum: 1 },
          cleanup: { type: "boolean", default: true },
        },
        additionalProperties: true,
      },
      mcp_servers: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["command"],
          properties: {
            command: { type: "string" },
            args: { type: "array", items: { type: "string" } },
            env: { type: "object", additionalProperties: { type: "string" } },
          },
          additionalProperties: true,
        },
      },
      twins: {
        type: "object",
        additionalProperties: {
          type: "object",
          properties: {
            plugin: { type: "string", default: "process" },
            command: { type: "string" },
            image: { type: "string" },
            ports: { type: "array", items: { type: "string" } },
            ready_url: { type: "string" },
            startup_timeout_ms: { type: "integer", minimum: 1 },
            env: { type: "object", additionalProperties: { type: "string" } },
          },
          additionalProperties: true,
        },
      },
      workers: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["plugin"],
          properties: {
            plugin: { type: "string" },
            role: {
              type: "string",
              enum: ["deterministic", "planner", "coder", "reviewer", "releaser", "custom"],
            },
            command: { type: "string" },
            transport: { type: "string", enum: ["cli", "acp"] },
            allow_terminal: { type: "boolean", default: false },
            model: { type: "string" },
            reasoning_effort: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"] },
            thinking_level: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"] },
            base_url: { type: "string", description: "Optional custom LLM API base URL (Ollama, OpenRouter, LiteLLM)" },
            instructions: { type: "string" },
            skills: { type: "array", items: { type: "string" } },
            tools: { type: "array", items: { type: "string" } },
            max_context_files: { type: "integer", minimum: 1, default: 20 },
            context: {
              type: "object",
              properties: {
                agents_md: { type: "boolean", default: true },
                catalog_info: { type: "boolean", default: false },
                extra_files: { type: "array", items: { type: "string" } },
              },
            },
            max_tokens: { type: "integer", minimum: 1 },
          },
          additionalProperties: true,
        },
      },
      teams: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["members"],
          properties: {
            members: { type: "array", items: { type: "string" }, minItems: 1 },
            strategy: {
              type: "string",
              enum: ["sequential", "parallel", "decompose-parallel-review"],
              default: "sequential",
            },
          },
          additionalProperties: true,
        },
      },
      gates: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["plugin"],
          properties: {
            plugin: { type: "string" },
            command: { type: "string" },
            path: { type: "string" },
            hidden_from_workers: { type: "boolean", default: false },
            max_diff_lines: { type: "integer", minimum: 1 },
            protected_paths: { type: "array", items: { type: "string" } },
            max_tokens_per_issue: { type: "integer", minimum: 1 },
            mode: { type: "string", enum: ["required", "auto"] },
            worker: { type: "string" },
            model: { type: "string" },
            reasoning_effort: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"] },
            thinking_level: { type: "string", enum: ["none", "low", "medium", "high", "xhigh", "max"] },
          },
          additionalProperties: true,
        },
      },
      target: {
        type: "object",
        required: ["plugin"],
        properties: {
          plugin: { type: "string" },
          path: { type: "string" },
          repo: { type: "string", description: "GitHub repository slug (owner/name) for github-pr" },
          base: { type: "string", default: "main", description: "Base branch for github-pr" },
          draft: { type: "boolean", default: false },
          auto_merge: { type: "boolean", default: false },
          environment: { type: "string", default: "local" },
        },
        additionalProperties: true,
      },
      targets: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["plugin"],
          properties: {
            plugin: { type: "string" },
            path: { type: "string" },
            environment: { type: "string", default: "local" },
          },
          additionalProperties: true,
        },
      },
      probes: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["plugin"],
          properties: {
            plugin: { type: "string" },
            target: { type: "string", default: "default" },
            command: { type: "string" },
            url: { type: "string" },
            on_failure: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["open-issue", "rollback", "notify"] },
                labels: { type: "array", items: { type: "string" } },
                priority: { type: "string", enum: ["low", "medium", "high", "critical"] },
              },
            },
          },
          additionalProperties: true,
        },
      },
      budgets: {
        type: "object",
        properties: {
          max_tokens_per_run: { type: "integer", minimum: 1 },
          max_issues_per_run: { type: "integer", minimum: 1 },
          max_stage_executions: { type: "integer", minimum: 1 },
          max_cost_usd_per_run: { type: "number", exclusiveMinimum: 0 },
          max_cost_usd_per_day: { type: "number", exclusiveMinimum: 0 },
          max_consecutive_failures: { type: "integer", minimum: 1, maximum: 20 },
          max_wall_time_ms: { type: "integer", minimum: 1 },
          max_files_changed: { type: "integer", minimum: 1 },
        },
      },
      trust: {
        type: "object",
        description: "Public-repo authorization, actor allowlist, deny_paths, and host credential scrubbing",
        properties: {
          authorized_actors: { type: "array", items: { type: "string" } },
          readonly_actors: { type: "array", items: { type: "string" } },
          allowed_associations: {
            type: "array",
            items: {
              type: "string",
              enum: [
                "OWNER",
                "MEMBER",
                "COLLABORATOR",
                "CONTRIBUTOR",
                "FIRST_TIME_CONTRIBUTOR",
                "FIRST_TIMER",
                "MANNEQUIN",
                "NONE",
              ],
            },
          },
          issue_policy: {
            type: "string",
            enum: ["authorized-only", "labeled-by-authorized", "locked-only", "any"],
            default: "authorized-only",
          },
          require_approver_match: { type: "boolean", default: true },
          deny_paths: { type: "array", items: { type: "string" } },
          scrub_host_env: { type: "boolean", default: true },
        },
      },
      pipeline: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          required: ["stage"],
          properties: {
            stage: { type: "string", minLength: 1 },
            worker: { type: "string" },
            team: { type: "string" },
            gate: { type: "string" },
            gates: { type: "array", items: { type: "string" } },
            target: { type: "string" },
            probe: { type: "string" },
            on_fail: {
              type: "object",
              required: ["goto"],
              properties: {
                goto: { type: "string" },
                max_retries: { type: "integer", minimum: 0, maximum: 20, default: 2 },
                feedback: { type: "boolean", default: true },
              },
            },
          },
        },
      },
      post_merge: {
        type: "array",
        description: "Stages executed after a PR merges to default_branch (smoke gates, holdouts, probes, releases)",
        items: {
          type: "object",
          required: ["stage"],
          properties: {
            stage: { type: "string", minLength: 1 },
            worker: { type: "string" },
            team: { type: "string" },
            gate: { type: "string" },
            gates: { type: "array", items: { type: "string" } },
            target: { type: "string" },
            probe: { type: "string" },
          },
        },
      },
      post_merge_on_failure: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["open-issue", "rollback", "notify"] },
          labels: { type: "array", items: { type: "string" } },
          priority: { type: "string", enum: ["low", "medium", "high", "critical"] },
        },
      },
      merge_policy: {
        type: "object",
        description: "Level 4 merge reconciliation policy for landing ready in_review PRs inside run / watch",
        properties: {
          reconcile_on_run: { type: "boolean", default: false },
          require_approval: { type: "boolean", default: true },
          require_checks: { type: "boolean", default: true },
          allow_draft_when_approved: { type: "boolean", default: true },
          merge_method: { type: "string", enum: ["squash", "merge", "rebase"], default: "squash" },
          delete_branch: { type: "boolean", default: true },
          target: { type: "string", default: "default" },
        },
      },
      scout: {
        type: "object",
        description: "Proactive read-only discovery loop proposing next issues from ROADMAP.md, codebase, and traces",
        required: ["worker"],
        properties: {
          worker: { type: "string", minLength: 1 },
          sources: { type: "array", items: { type: "string" }, default: ["ROADMAP.md", "README.md"] },
          mode: { type: "string", enum: ["propose", "auto"], default: "propose" },
          proposal_labels: { type: "array", items: { type: "string" }, default: ["factory:proposed"] },
          auto_labels: { type: "array", items: { type: "string" } },
          max_open_proposals: { type: "integer", minimum: 1, maximum: 20, default: 3 },
          max_proposals_per_run: { type: "integer", minimum: 1, maximum: 10, default: 2 },
          cooldown_minutes: { type: "number", minimum: 0, default: 60 },
          on_idle: { type: "boolean", default: false },
          instructions: { type: "string" },
        },
      },
      state: {
        type: "object",
        description: "Durable state backend configuration (file, sqlite, postgres, or remote http)",
        properties: {
          backend: { type: "string", enum: ["file", "sqlite", "postgres", "http"], default: "file" },
          path: { type: "string", minLength: 1 },
          url: { type: "string", minLength: 1 },
          table: { type: "string", minLength: 1 },
          token_env: { type: "string", minLength: 1 },
        },
      },
    },
  };
}
