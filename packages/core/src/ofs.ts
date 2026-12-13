import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  FactoryConfig,
  FactoryConfigSchema,
  GateConfig,
  PipelineStageConfig,
  WorkerConfig,
} from "./schema.js";

/**
 * Open Factory Spec (OFS) Compatibility Compiler (`warpdotdev/open-factory-spec`)
 *
 * Pure, browser-safe compiler that translates an Open Factory Spec bundle
 * (`factory.yaml` with `schemaVersion: v1alpha1|v1alpha2` plus `workers/<name>/worker.md`,
 * `stages/<name>.md`, `scorers/<slug>/scorer.md`, `runners/<name>.yaml`, and `skills/`)
 * into `ffimpl`'s Canonical JSON IR (`FactoryConfig`).
 *
 * Design principles:
 *  - Never weakens `ffimpl`'s deterministic outer loop or public-repo `trust:` defaults.
 *  - Surfaces clear, actionable warnings for Warp-cloud-only or semantic-foreman features.
 */

export interface OfsWorkerFile {
  markdown: string;
  skillPaths?: string[];
}

export interface OfsBundle {
  factoryYaml: string;
  workers?: Record<string, OfsWorkerFile>;
  stages?: Record<string, string>;
  scorers?: Record<string, string>;
  runners?: Record<string, string>;
  sharedSkillPaths?: string[];
  automationNames?: string[];
  hasBenchmarks?: boolean;
}

export interface OfsCompileOptions {
  /** Override target/backlog mode; defaults to "github" when `repositories` has a GitHub slug, else "local" */
  mode?: "local" | "github";
  /** Default authorized actor for public GitHub trust boundary */
  defaultActor?: string;
}

export interface OfsCompileResult {
  config: FactoryConfig;
  warnings: string[];
  sourceSchemaVersion: string;
  foremanWorker?: string;
  mappedWorkers: string[];
  mappedScorers: string[];
}

/**
 * Returns true if a parsed YAML/JSON object looks like an Open Factory Spec `factory.yaml`
 * (`schemaVersion: v1alpha1` / `v1alpha2`, without `apiVersion: ffimpl/v1alpha1`).
 */
export function isOpenFactorySpecObject(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (obj.apiVersion === "ffimpl/v1alpha1") return false;
  return typeof obj.schemaVersion === "string" && obj.schemaVersion.trim().length > 0;
}

/**
 * Convenience detector for raw YAML text so callers (e.g. `@ffimpl/cli`) can detect
 * Open Factory Spec `factory.yaml` files without depending directly on `yaml`.
 */
export function isOpenFactorySpecYaml(yamlText: string): boolean {
  try {
    return isOpenFactorySpecObject(parseYaml(yamlText));
  } catch {
    return false;
  }
}

/**
 * Splits a Markdown file with optional leading YAML frontmatter (`--- ... ---`).
 */
export function parseMarkdownFrontmatter(markdown: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: normalized.trim() };
  }
  const parsed = parseYaml(match[1]);
  const frontmatter =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  return { frontmatter, body: match[2].trim() };
}

const RESERVED_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeWorkerId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^workers\//, "")
    .replace(/^agents\//, "")
    .replace(/\/(worker|agent)\.md$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned || RESERVED_PROTOTYPE_KEYS.has(cleaned.toLowerCase())) {
    throw new Error(`Security violation: disallowed OFS identifier "${raw}"`);
  }
  return cleaned;
}

function extractRepoSlug(repositories: unknown): string | undefined {
  if (!Array.isArray(repositories) || repositories.length === 0) return undefined;
  const first = repositories[0];
  if (typeof first === "string") {
    const cleaned = first.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
    if (/^[^/\s]+\/[^/\s]+$/.test(cleaned)) return cleaned;
  } else if (first && typeof first === "object") {
    const rec = first as Record<string, unknown>;
    const candidate =
      typeof rec.repo === "string"
        ? rec.repo
        : typeof rec.slug === "string"
          ? rec.slug
          : typeof rec.name === "string"
            ? rec.name
            : typeof rec.url === "string"
              ? rec.url
              : undefined;
    if (candidate) {
      const cleaned = candidate.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
      if (/^[^/\s]+\/[^/\s]+$/.test(cleaned)) return cleaned;
    }
  }
  return undefined;
}

function mapOfsHarnessToPlugin(
  harness: unknown,
  model: unknown,
  workerId: string,
  warnings: string[]
): { plugin: string; model?: string } {
  const harnessName =
    typeof harness === "string"
      ? harness.trim().toLowerCase()
      : harness && typeof harness === "object" && typeof (harness as Record<string, unknown>).type === "string"
        ? String((harness as Record<string, unknown>).type).trim().toLowerCase()
        : harness && typeof harness === "object" && typeof (harness as Record<string, unknown>).name === "string"
          ? String((harness as Record<string, unknown>).name).trim().toLowerCase()
          : "";

  const modelStr =
    typeof model === "string" && model.trim()
      ? model.trim()
      : harness && typeof harness === "object" && typeof (harness as Record<string, unknown>).model === "string"
        ? String((harness as Record<string, unknown>).model).trim()
        : undefined;

  if (harnessName) {
    if (harnessName === "claude" || harnessName === "claude-code" || harnessName === "claude_code") {
      return { plugin: "claude-code", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "codex" || harnessName === "openai-codex" || harnessName === "codex-cli") {
      return { plugin: "codex", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "gemini" || harnessName === "gemini-cli") {
      return { plugin: "gemini-cli", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "gemini-acp") {
      return { plugin: "gemini-acp", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "opencode") {
      return { plugin: "opencode", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "goose") {
      return { plugin: "goose", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "copilot" || harnessName === "github-copilot") {
      return { plugin: "copilot", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "cursor" || harnessName === "cursor-agent") {
      return { plugin: "cursor", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "pi") {
      return { plugin: "pi", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    if (harnessName === "acp") {
      return { plugin: "acp", ...(modelStr && modelStr !== "auto" ? { model: modelStr } : {}) };
    }
    warnings.push(
      `OFS worker "${workerId}" specifies harness "${harnessName}", which has no built-in ffimpl preset; mapped to \`coding-agent\` (swap to a CLI/ACP plugin or \`command-agent\` if needed).`
    );
  }

  if (modelStr && modelStr.toLowerCase() !== "auto") {
    return { plugin: "coding-agent", model: modelStr };
  }

  if (modelStr?.toLowerCase() === "auto") {
    warnings.push(
      `OFS worker "${workerId}" uses \`model: auto\` (Warp Agent shorthand); mapped to \`coding-agent\` (\`mock-sonnet\` — set a live model or CLI/ACP plugin like \`claude-code\` / \`opencode\` before running live).`
    );
  }

  return { plugin: "coding-agent", model: "mock-sonnet" };
}

function inferWorkerRole(
  workerId: string,
  frontmatter: Record<string, unknown>
): WorkerConfig["role"] {
  const roleRaw = String(frontmatter.workerRole ?? frontmatter.agentType ?? frontmatter.role ?? "").toLowerCase();
  const idLower = workerId.toLowerCase();
  if (roleRaw === "foreman" || roleRaw === "main" || idLower.includes("plan") || idLower.includes("triage") || idLower.includes("spec")) {
    return "planner";
  }
  if (idLower.includes("review") || roleRaw.includes("review")) {
    return "reviewer";
  }
  if (idLower.includes("release") || idLower.includes("deploy")) {
    return "releaser";
  }
  return "coder";
}

function isForemanFrontmatter(frontmatter: Record<string, unknown>, workerId: string): boolean {
  const role = String(frontmatter.workerRole ?? frontmatter.agentType ?? "").trim().toUpperCase();
  return role === "FOREMAN" || role === "MAIN" || workerId.toLowerCase() === "foreman";
}

interface ParsedOfsStage {
  name: string;
  worker?: string;
  prompt?: string;
  humanGate?: boolean;
  transitions?: unknown;
}

function parseBlueprintStages(blueprint: unknown, stagePrompts: Record<string, string>): ParsedOfsStage[] {
  if (!blueprint || typeof blueprint !== "object") return [];
  const bp = blueprint as Record<string, unknown>;
  const rawStages = bp.stages;
  const out: ParsedOfsStage[] = [];

  const pushStage = (name: string, obj: Record<string, unknown>) => {
    const workerRaw =
      typeof obj.worker === "string"
        ? obj.worker
        : typeof obj.agent === "string"
          ? obj.agent
          : undefined;
    const inlinePrompt =
      typeof obj.instructions === "string"
        ? obj.instructions
        : typeof obj.prompt === "string"
          ? obj.prompt
          : undefined;
    const stageFilePrompt = stagePrompts[name];
    const hasHumanGate =
      Boolean(obj.gate) ||
      Boolean(obj.humanGate) ||
      Boolean(obj.requiresApproval) ||
      Boolean(obj.approval) ||
      String(obj.type ?? "").toLowerCase() === "gate";

    out.push({
      name,
      worker: workerRaw ? normalizeWorkerId(workerRaw) : undefined,
      prompt: [stageFilePrompt, inlinePrompt].filter(Boolean).join("\n\n") || undefined,
      humanGate: hasHumanGate,
      transitions: obj.transitions,
    });
  };

  if (Array.isArray(rawStages)) {
    for (let i = 0; i < rawStages.length; i += 1) {
      const item = rawStages[i];
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name =
        typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : typeof rec.id === "string" && rec.id.trim()
            ? rec.id.trim()
            : `stage-${i + 1}`;
      pushStage(name, rec);
    }
  } else if (rawStages && typeof rawStages === "object") {
    for (const [key, val] of Object.entries(rawStages as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      pushStage(key, val as Record<string, unknown>);
    }
  }

  return out;
}

/**
 * Compiles an Open Factory Spec (OFS) bundle into a validated `ffimpl` `FactoryConfig` (Canonical IR).
 */
export function compileOpenFactorySpec(
  bundle: OfsBundle,
  options: OfsCompileOptions = {}
): OfsCompileResult {
  const warnings: string[] = [];
  const root = parseYaml(bundle.factoryYaml);
  if (!isOpenFactorySpecObject(root)) {
    throw new Error(
      `Not a valid Open Factory Spec document: expected \`schemaVersion\` (e.g. "v1alpha1") in factory.yaml`
    );
  }
  const ofs = root as Record<string, unknown>;
  const sourceSchemaVersion = String(ofs.schemaVersion);
  const name =
    typeof ofs.name === "string" && ofs.name.trim() ? ofs.name.trim() : "ofs-imported-factory";
  const description = typeof ofs.description === "string" ? ofs.description : undefined;

  const defaults =
    (ofs.workerDefaults && typeof ofs.workerDefaults === "object"
      ? (ofs.workerDefaults as Record<string, unknown>)
      : ofs.agentDefaults && typeof ofs.agentDefaults === "object"
        ? (ofs.agentDefaults as Record<string, unknown>)
        : {}) as Record<string, unknown>;

  if (defaults.environmentId) {
    warnings.push(
      `OFS \`workerDefaults.environmentId\` ("${String(defaults.environmentId)}") is specific to Warp cloud environments and was omitted; configure \`sandbox:\` locally instead.`
    );
  }

  const repoSlug = extractRepoSlug(ofs.repositories);
  const mode: "local" | "github" = options.mode ?? (repoSlug ? "github" : "local");
  const defaultActor = options.defaultActor ?? "YOUR_GITHUB_USERNAME";

  // 1. Parse runners -> sandbox config
  let dockerImage: string | undefined;
  for (const [runnerName, runnerYaml] of Object.entries(bundle.runners ?? {})) {
    try {
      const parsed = parseYaml(runnerYaml) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object") {
        const img =
          typeof parsed.image === "string"
            ? parsed.image
            : typeof (parsed.docker as Record<string, unknown> | undefined)?.image === "string"
              ? String((parsed.docker as Record<string, unknown>).image)
              : undefined;
        if (img && !dockerImage) {
          dockerImage = img;
        } else if (!img) {
          warnings.push(
            `OFS runner "${runnerName}" does not specify a Docker image; using local \`sandbox: git-worktree\`.`
          );
        }
      }
    } catch {
      warnings.push(`Skipped unparseable OFS runner file "${runnerName}".`);
    }
  }

  // 2. Parse workers/*/worker.md -> workers:
  const workers: Record<string, WorkerConfig> = Object.create(null);
  let foremanWorker: string | undefined;
  const sharedSkills = bundle.sharedSkillPaths ?? [];

  for (const [rawId, file] of Object.entries(bundle.workers ?? {})) {
    const workerId = normalizeWorkerId(rawId);
    const { frontmatter, body } = parseMarkdownFrontmatter(file.markdown);
    const isForeman = isForemanFrontmatter(frontmatter, workerId);
    if (isForeman) {
      foremanWorker = workerId;
    }

    const mapped = mapOfsHarnessToPlugin(
      frontmatter.harness ?? defaults.harness,
      frontmatter.model ?? defaults.model,
      workerId,
      warnings
    );

    const workerSkills = [...new Set([...sharedSkills, ...(file.skillPaths ?? [])])];
    workers[workerId] = {
      plugin: mapped.plugin,
      role: inferWorkerRole(workerId, frontmatter),
      ...(mapped.model ? { model: mapped.model } : {}),
      ...(body ? { instructions: body } : {}),
      skills: workerSkills,
      tools: [],
      mcp_servers: [],
      agent_loop: "auto",
      max_turns: 8,
      context: { agents_md: true, catalog_info: false },
    };
  }

  if (foremanWorker) {
    warnings.push(
      `OFS foreman worker "${foremanWorker}" uses LLM-driven orchestration in Warp; ffimpl compiles \`blueprint.stages\` into a deterministic outer pipeline instead.`
    );
  }

  // 3. Parse scorers/*/scorer.md -> llm-judge gates
  const gates: Record<string, GateConfig> = Object.create(null);
  const mappedScorers: string[] = [];

  for (const [rawSlug, scorerMd] of Object.entries(bundle.scorers ?? {})) {
    const slug = normalizeWorkerId(rawSlug);
    const gateId = `scorer-${slug}`;
    const { frontmatter, body } = parseMarkdownFrontmatter(scorerMd);
    const rawThreshold = frontmatter.minScore ?? frontmatter.passingScore ?? frontmatter.threshold;
    const minScore =
      typeof rawThreshold === "number" && rawThreshold >= 0 && rawThreshold <= 1
        ? rawThreshold
        : 0.85;
    const criteria = Array.isArray(frontmatter.criteria)
      ? frontmatter.criteria.map(String)
      : undefined;

    gates[gateId] = {
      plugin: "llm-judge",
      hidden_from_workers: true,
      rubric: body || `Evaluate run output against OFS scorer "${slug}".`,
      ...(criteria ? { criteria } : {}),
      min_score: minScore,
      ...(typeof frontmatter.model === "string" ? { model: frontmatter.model } : {}),
    };
    mappedScorers.push(gateId);
  }

  // Always include a safe mechanical guardrail gate
  gates.guardrails = {
    plugin: "policy",
    hidden_from_workers: false,
    max_diff_lines: 400,
    protected_paths: [".github/workflows/**", "factory.yml", "factory.yaml", "AGENTS.md"],
  };

  // 4. Parse blueprint.stages -> pipeline stages
  const parsedStages = parseBlueprintStages(ofs.blueprint, bundle.stages ?? {});
  const pipeline: PipelineStageConfig[] = [];
  let primaryCodeStage: string | undefined;
  let sawSemanticTransitions = false;

  for (const st of parsedStages) {
    if (st.transitions) sawSemanticTransitions = true;

    if (st.worker) {
      if (!Object.prototype.hasOwnProperty.call(workers, st.worker)) {
        const mapped = mapOfsHarnessToPlugin(defaults.harness, defaults.model, st.worker, warnings);
        workers[st.worker] = {
          plugin: mapped.plugin,
          role: inferWorkerRole(st.worker, {}),
          ...(mapped.model ? { model: mapped.model } : {}),
          ...(st.prompt ? { instructions: st.prompt } : {}),
          skills: [...sharedSkills],
          tools: [],
          mcp_servers: [],
          agent_loop: "auto",
          max_turns: 8,
          context: { agents_md: true, catalog_info: false },
        };
      } else if (st.prompt) {
        workers[st.worker].instructions = [workers[st.worker].instructions, `## Stage: ${st.name}\n${st.prompt}`]
          .filter(Boolean)
          .join("\n\n");
      }

      pipeline.push({ stage: st.name, worker: st.worker });
      if (!primaryCodeStage && workers[st.worker].role === "coder") {
        primaryCodeStage = st.name;
      }
    }

    if (st.humanGate) {
      const humanGateId = `gate-${normalizeWorkerId(st.name)}`;
      gates[humanGateId] = {
        plugin: "human",
        hidden_from_workers: false,
        mode: "required",
      };
      pipeline.push({ stage: `${st.name}-approval`, gate: humanGateId });
    }
  }

  if (sawSemanticTransitions) {
    warnings.push(
      `OFS semantic \`blueprint.stages.*.transitions\` rules were flattened into deterministic stage order; add explicit \`on_fail: { goto, max_retries }\` edges in ffimpl if custom retry loops are needed.`
    );
  }

  // Fallback if blueprint.stages was empty: wire non-foreman workers (or foreman) sequentially
  if (pipeline.length === 0) {
    const workerIds = Object.keys(workers);
    const nonForeman = workerIds.filter((id) => id !== foremanWorker);
    const ordered = nonForeman.length > 0 ? nonForeman : workerIds;
    if (ordered.length === 0) {
      const mapped = mapOfsHarnessToPlugin(defaults.harness, defaults.model, "coder", warnings);
      workers.coder = {
        plugin: mapped.plugin,
        role: "coder",
        ...(mapped.model ? { model: mapped.model } : {}),
        skills: [...sharedSkills],
        tools: [],
        mcp_servers: [],
        agent_loop: "auto",
        max_turns: 8,
        context: { agents_md: true, catalog_info: false },
      };
      pipeline.push({ stage: "code", worker: "coder" });
      primaryCodeStage = "code";
    } else {
      for (const wid of ordered) {
        pipeline.push({ stage: wid, worker: wid });
        if (!primaryCodeStage && workers[wid].role === "coder") primaryCodeStage = wid;
      }
    }
  }

  if (!primaryCodeStage) {
    primaryCodeStage = pipeline.find((s) => Boolean(s.worker))?.stage ?? pipeline[0]!.stage;
  }

  // Verification stage combining guardrails + any compiled OFS scorers
  const verifyGates = ["guardrails", ...mappedScorers];
  pipeline.push({
    stage: "verify",
    gates: verifyGates,
    on_fail: {
      goto: primaryCodeStage,
      max_retries: 2,
      feedback: true,
    },
  });

  // Delivery target stage
  pipeline.push({
    stage: mode === "github" ? "open-pr" : "release",
    target: "default",
  });

  if (bundle.automationNames && bundle.automationNames.length > 0) {
    warnings.push(
      `OFS \`automations/\` (${bundle.automationNames.join(", ")}) are event/cron triggers; run \`ffimpl watch --interval 60\` or GitHub Actions schedules to trigger runs.`
    );
  }
  if (bundle.hasBenchmarks) {
    warnings.push(
      `OFS \`benchmarks/\` suite detected; replay benchmarking (\`ffimpl bench\`) is planned on ROADMAP.md and not yet executed automatically.`
    );
  }

  const rawConfig = {
    apiVersion: "ffimpl/v1alpha1" as const,
    name,
    ...(description ? { description } : {}),
    concurrency: 1,
    trust: {
      authorized_actors: [defaultActor],
      allowed_associations: ["OWNER", "MEMBER", "COLLABORATOR"],
      issue_policy: "authorized-only",
      require_approver_match: true,
      deny_paths: [".github/workflows/**", "factory.yml", "factory.yaml", "AGENTS.md", ".git/**"],
      scrub_host_env: true,
    },
    budgets: {
      max_tokens_per_run: 80_000,
      max_issues_per_run: 5,
      max_stage_executions: 30,
      max_cost_usd_per_run: 5.0,
    },
    backlog:
      mode === "github"
        ? {
            plugin: "github-issues",
            repo: repoSlug ?? "YOUR_ORG/YOUR_REPO",
            labels: ["factory:ready"],
          }
        : {
            plugin: "local-jsonl",
            path: "backlog.jsonl",
          },
    repo:
      mode === "github"
        ? {
            plugin: "github",
            repo: repoSlug ?? "YOUR_ORG/YOUR_REPO",
            default_branch: "main",
            push_branch: true,
          }
        : {
            plugin: "local-git",
            path: ".",
            default_branch: "main",
          },
    sandbox: dockerImage
      ? {
          plugin: "docker",
          image: dockerImage,
          network: "none" as const,
          read_only: true,
          cleanup: true,
        }
      : {
          plugin: "git-worktree",
          cleanup: true,
        },
    workers: { ...workers },
    gates: { ...gates },
    target:
      mode === "github"
        ? {
            plugin: "github-pr",
            repo: repoSlug ?? "YOUR_ORG/YOUR_REPO",
            base: "main",
            draft: true,
            auto_merge: false,
            environment: "github",
          }
        : {
            plugin: "local-release",
            path: "releases",
            environment: "local",
          },
    pipeline,
  };

  const config = FactoryConfigSchema.parse(rawConfig);
  return {
    config,
    warnings,
    sourceSchemaVersion,
    foremanWorker,
    mappedWorkers: Object.keys(workers),
    mappedScorers,
  };
}

/**
 * Serializes a compiled FactoryConfig into clean, editable YAML (`factory.yml`).
 */
export function renderCompiledFactoryYaml(
  config: FactoryConfig,
  headerLines: string[] = []
): string {
  const header =
    headerLines.length > 0 ? headerLines.map((l) => `# ${l}`).join("\n") + "\n\n" : "";
  return header + stringifyYaml(config, { lineWidth: 110 });
}
