/**
 * Spec-to-Fleet DAG Planner (`ffimpl spec` & Control Plane Workstreams)
 *
 * Pure, browser-safe parser, validator, topological wave scheduler, and deterministic
 * Markdown RFC slicer that turns a natural-language specification into a reviewable
 * dependency-linked task DAG before dispatching issues to the factory fleet.
 */

export type SpecTaskPriority = "low" | "medium" | "high" | "critical";

export interface SpecTaskNode {
  id: string;
  title: string;
  description: string;
  priority: SpecTaskPriority;
  labels: string[];
  dependsOn: string[];
  estimatedFiles: string[];
  estimatedCostUsd: number;
}

export interface SpecPlan {
  title: string;
  summary: string;
  tasks: SpecTaskNode[];
  totalEstimatedCostUsd: number;
  totalEstimatedFiles: number;
  /** Topologically sorted waves of task IDs (tasks within the same wave can run in parallel). */
  waveOrder: string[][];
}

function normalizePriority(raw: unknown): SpecTaskPriority {
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "critical") return raw;
  return "medium";
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
}

/**
 * Computes topological execution waves (Kahn's algorithm) and throws on dependency cycles.
 */
export function computeSpecWaveOrder(tasks: readonly SpecTaskNode[]): string[][] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const t of tasks) {
    inDegree.set(t.id, 0);
    dependents.set(t.id, []);
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (!byId.has(dep) || dep === t.id) continue;
      inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      dependents.get(dep)!.push(t.id);
    }
  }

  const waves: string[][] = [];
  let remaining = tasks.length;
  const visited = new Set<string>();

  while (remaining > 0) {
    const wave: string[] = [];
    for (const t of tasks) {
      if (!visited.has(t.id) && (inDegree.get(t.id) ?? 0) === 0) {
        wave.push(t.id);
      }
    }
    if (wave.length === 0) {
      const cyclic = tasks.filter((t) => !visited.has(t.id)).map((t) => t.id);
      throw new Error(`Spec plan contains a circular dependency involving: ${cyclic.join(", ")}`);
    }
    for (const id of wave) {
      visited.add(id);
      remaining -= 1;
      for (const nextId of dependents.get(id) ?? []) {
        inDegree.set(nextId, (inDegree.get(nextId) ?? 1) - 1);
      }
    }
    waves.push(wave);
  }

  return waves;
}

/**
 * Validates and finalizes a list of SpecTaskNodes into a complete SpecPlan with wave scheduling
 * and cost/file blast-radius rollups.
 */
export function finalizeSpecPlan(input: {
  title: string;
  summary?: string;
  tasks: SpecTaskNode[];
}): SpecPlan {
  const cleanTasks: SpecTaskNode[] = input.tasks
    .filter((t) => t.title.trim().length > 0)
    .map((t, idx) => ({
      id: (t.id || `T-${idx + 1}`).trim().toUpperCase(),
      title: t.title.trim().slice(0, 140),
      description: t.description.trim() || t.title.trim(),
      priority: normalizePriority(t.priority),
      labels: normalizeStringArray(t.labels),
      dependsOn: normalizeStringArray(t.dependsOn).map((d) => d.toUpperCase()),
      estimatedFiles: normalizeStringArray(t.estimatedFiles),
      estimatedCostUsd:
        typeof t.estimatedCostUsd === "number" && Number.isFinite(t.estimatedCostUsd) && t.estimatedCostUsd >= 0
          ? Number(t.estimatedCostUsd.toFixed(2))
          : 0.35,
    }));

  if (cleanTasks.length === 0) {
    throw new Error("Spec plan must contain at least one task.");
  }

  const validIds = new Set(cleanTasks.map((t) => t.id));
  for (const t of cleanTasks) {
    t.dependsOn = t.dependsOn.filter((d) => d !== t.id && validIds.has(d));
  }

  const waveOrder = computeSpecWaveOrder(cleanTasks);
  const distinctFiles = new Set<string>();
  let totalCost = 0;
  for (const t of cleanTasks) {
    totalCost += t.estimatedCostUsd;
    for (const f of t.estimatedFiles) distinctFiles.add(f);
  }

  return {
    title: input.title.trim() || "Untitled Workstream",
    summary:
      input.summary?.trim() ||
      `Planned ${cleanTasks.length} task(s) across ${waveOrder.length} execution wave(s).`,
    tasks: cleanTasks,
    totalEstimatedCostUsd: Number(totalCost.toFixed(2)),
    totalEstimatedFiles: distinctFiles.size,
    waveOrder,
  };
}

/**
 * Builds a structured read-only planning prompt for slicing a Markdown RFC/spec into a JSON task DAG.
 */
export function buildSpecPlannerPrompt(
  specMarkdown: string,
  options: { maxTasks?: number; repoName?: string } = {}
): string {
  const maxTasks = Math.max(1, Math.min(20, options.maxTasks ?? 8));
  return [
    `You are a read-only software factory architect slicing a feature specification into an execution DAG${options.repoName ? ` for ${options.repoName}` : ""}.`,
    `Break the specification below into at most ${maxTasks} small, independently verifiable engineering tasks.`,
    `Order dependencies cleanly using local IDs ("T-1", "T-2", ...) so independent tasks can run in parallel waves while dependent tasks wait for prerequisites.`,
    `Return ONLY valid JSON matching this exact schema (no markdown prose outside JSON):`,
    JSON.stringify(
      {
        title: "Workstream title",
        summary: "1-2 sentence executive summary",
        tasks: [
          {
            id: "T-1",
            title: "Short imperative task title",
            description: "Clear acceptance criteria, scope boundaries, and required tests",
            priority: "high",
            labels: ["workstream"],
            dependsOn: [],
            estimatedFiles: ["src/example.ts", "src/test/example.test.ts"],
            estimatedCostUsd: 0.4,
          },
        ],
      },
      null,
      2
    ),
    "",
    "## Feature Specification / RFC",
    specMarkdown.trim().slice(0, 16_000),
  ].join("\n\n");
}

function extractLastJsonCandidate(rawText: string): string {
  const trimmed = rawText.trim();
  const fencedRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fencedRe.exec(trimmed)) !== null) {
    if (m[1]?.trim()) blocks.push(m[1].trim());
  }
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    try {
      JSON.parse(blocks[i]);
      return blocks[i];
    } catch {
      // try earlier block
    }
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  return trimmed;
}

/**
 * Parses a worker's JSON response into a validated, cycle-free SpecPlan.
 */
export function parseSpecPlanJson(rawText: string, fallbackTitle = "Workstream Plan"): SpecPlan {
  const candidate = extractLastJsonCandidate(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    throw new Error(
      `Failed to parse SpecPlan JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Record<string, unknown>).tasks)) {
    throw new Error("SpecPlan JSON must be an object containing a `tasks` array.");
  }
  const obj = parsed as {
    title?: unknown;
    summary?: unknown;
    tasks: Array<Record<string, unknown>>;
  };

  const tasks: SpecTaskNode[] = obj.tasks.map((raw, idx) => ({
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `T-${idx + 1}`,
    title: String(raw.title ?? raw.name ?? `Task ${idx + 1}`),
    description: String(raw.description ?? raw.details ?? raw.title ?? ""),
    priority: normalizePriority(raw.priority),
    labels: normalizeStringArray(raw.labels),
    dependsOn: normalizeStringArray(raw.dependsOn ?? raw.depends_on),
    estimatedFiles: normalizeStringArray(raw.estimatedFiles ?? raw.estimated_files),
    estimatedCostUsd: Number(raw.estimatedCostUsd ?? raw.estimated_cost_usd ?? 0.35),
  }));

  return finalizeSpecPlan({
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title : fallbackTitle,
    summary: typeof obj.summary === "string" ? obj.summary : undefined,
    tasks,
  });
}

/**
 * Deterministic offline Markdown RFC slicer (zero LLM calls).
 * Extracts `#` title and `##`/`###` sections or checklist items into a clean, dependency-linked DAG.
 */
export function buildDeterministicSpecPlan(specMarkdown: string, maxTasks = 8): SpecPlan {
  const lines = specMarkdown.replace(/\r\n/g, "\n").split("\n");
  let title = "Workstream Plan";
  const sections: Array<{ heading: string; body: string[] }> = [];
  let current: { heading: string; body: string[] } | null = null;

  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line.trim());
    if (h1 && title === "Workstream Plan") {
      title = h1[1].trim();
      continue;
    }
    const sub = /^#{2,3}\s+(.+)$/.exec(line.trim());
    if (sub) {
      if (current) sections.push(current);
      current = { heading: sub[1].trim(), body: [] };
      continue;
    }
    if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(current);

  const rawTasks: Array<{ title: string; description: string; files: string[] }> = [];
  const fileMentionRe = /\b(?:packages|apps|src|tests?|docs|examples|\.github)\/[A-Za-z0-9._/-]+\.[a-z0-9]+\b/g;

  if (sections.length > 0) {
    for (const sec of sections.slice(0, maxTasks)) {
      const bodyText = sec.body.join("\n").trim();
      const files = [...new Set(bodyText.match(fileMentionRe) ?? [])];
      rawTasks.push({
        title: sec.heading.replace(/^\d+[.)]\s*/, ""),
        description: bodyText || `Implement ${sec.heading} with deterministic unit tests.`,
        files,
      });
    }
  } else {
    // Fall back to checklist/bullet items
    const bullets = lines
      .map((l) => /^\s*(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s*)?(.+)$/.exec(l)?.[1]?.trim())
      .filter((x): x is string => Boolean(x))
      .slice(0, maxTasks);

    if (bullets.length > 0) {
      for (const b of bullets) {
        const files = [...new Set(b.match(fileMentionRe) ?? [])];
        rawTasks.push({
          title: b.slice(0, 100),
          description: `${b}\n\nInclude focused unit tests and ensure lint + build pass.`,
          files,
        });
      }
    } else {
      const clean = specMarkdown.trim();
      rawTasks.push({
        title: title,
        description: clean || "Implement requested specification with deterministic tests.",
        files: [...new Set(clean.match(fileMentionRe) ?? [])],
      });
    }
  }

  const tasks: SpecTaskNode[] = rawTasks.map((rt, idx) => {
    const id = `T-${idx + 1}`;
    const isTestOrDocs = /\b(?:tests?|testing|verify|verification|docs?|rollout|deploy|ui|polish)\b/i.test(rt.title);
    const deps =
      idx > 0 && isTestOrDocs
        ? [`T-${idx}`]
        : idx > 0 && /\b(?:after|depends|phase\s*[2-9]|step\s*[2-9])\b/i.test(rt.description)
          ? [`T-${idx}`]
          : [];
    return {
      id,
      title: rt.title,
      description: rt.description,
      priority: idx === 0 ? "high" : "medium",
      labels: ["workstream"],
      dependsOn: deps,
      estimatedFiles: rt.files.length > 0 ? rt.files : [`src/${id.toLowerCase()}.ts`],
      estimatedCostUsd: Number((0.25 + Math.min(rt.files.length, 6) * 0.1).toFixed(2)),
    };
  });

  return finalizeSpecPlan({ title, tasks });
}

/**
 * Formats a SpecPlan as readable Markdown with wave schedule and blast-radius summary.
 */
export function formatSpecPlanMarkdown(plan: SpecPlan): string {
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const lines: string[] = [
    `# Workstream Plan — ${plan.title}`,
    "",
    plan.summary,
    "",
    `- **Tasks:** ${plan.tasks.length} across ${plan.waveOrder.length} wave(s)`,
    `- **Estimated Blast Radius:** ~${plan.totalEstimatedFiles} file(s)`,
    `- **Estimated Cost:** ~$${plan.totalEstimatedCostUsd.toFixed(2)}`,
    "",
    "| Wave | ID | Task | Priority | Depends On | Est. Cost |",
    "| ---: | :--- | :--- | :---: | :--- | ---: |",
  ];

  plan.waveOrder.forEach((wave, waveIdx) => {
    for (const id of wave) {
      const t = byId.get(id);
      if (!t) continue;
      lines.push(
        `| ${waveIdx + 1} | \`${t.id}\` | ${t.title} | ${t.priority} | ${t.dependsOn.join(", ") || "—"} | $${t.estimatedCostUsd.toFixed(2)} |`
      );
    }
  });
  lines.push("");
  return lines.join("\n");
}
