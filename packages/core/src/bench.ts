import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * OFS-Compatible Benchmark Suite Schema & Scorecard Engine (`benchmarks/suite.yaml` + `tasks/*.yaml`)
 *
 * Pure, browser-safe parser and scorecard aggregator for comparing harnesses, models,
 * and factory configurations side-by-side against pinned Git commit SHAs.
 */

export const BenchmarkTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  baseCommit: z.string().min(1).optional().describe("Git commit SHA, branch, or tag to check out before running"),
  verifyCommand: z.string().min(1).optional().describe("Optional deterministic verification command run in workspace"),
  scorers: z.array(z.string().min(1)).default([]).describe("Optional OFS scorer slugs (`scorers/<slug>/scorer.md`)"),
  labels: z.array(z.string().min(1)).default([]),
  spec: z.record(z.string(), z.unknown()).optional(),
});

export type BenchmarkTask = z.infer<typeof BenchmarkTaskSchema>;

export const BenchmarkSuiteSchema = z.object({
  name: z.string().min(1).default("factory-benchmark"),
  description: z.string().optional(),
  baseCommit: z.string().min(1).optional(),
  tasks: z.array(z.union([z.string().min(1), BenchmarkTaskSchema])).min(1),
});

export type BenchmarkSuiteInput = z.infer<typeof BenchmarkSuiteSchema>;

export interface BenchmarkVariant {
  id: string;
  label: string;
  workerPlugin?: string;
  model?: string;
}

export interface BenchmarkTaskResult {
  taskId: string;
  taskTitle: string;
  variantId: string;
  baseCommit: string;
  passed: boolean;
  finalStatus: string;
  attempts: number;
  wallTimeMs: number;
  tokensUsed: number;
  costUsd: number;
  verifyExitCode?: number;
  reason?: string;
}

export interface BenchmarkVariantSummary {
  variantId: string;
  label: string;
  workerPlugin?: string;
  model?: string;
  passed: number;
  total: number;
  passRate: number;
  avgAttempts: number;
  totalWallTimeMs: number;
  avgWallTimeMs: number;
  totalTokens: number;
  totalCostUsd: number;
  costPerSolvedUsd: number | null;
}

export interface BenchmarkReport {
  benchId: string;
  suiteName: string;
  factoryName: string;
  createdAt: string;
  variants: BenchmarkVariant[];
  tasks: Array<{ id: string; title: string; baseCommit: string }>;
  results: BenchmarkTaskResult[];
  summaries: BenchmarkVariantSummary[];
}

export function parseBenchmarkSuiteYaml(yamlText: string): BenchmarkSuiteInput {
  const raw = parseYaml(yamlText);
  return BenchmarkSuiteSchema.parse(raw);
}

export function parseBenchmarkTaskYaml(yamlText: string, fallbackId?: string): BenchmarkTask {
  const raw = parseYaml(yamlText) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid benchmark task YAML${fallbackId ? ` (${fallbackId})` : ""}`);
  }
  return BenchmarkTaskSchema.parse({
    id: raw.id ?? fallbackId,
    title: raw.title ?? raw.name ?? raw.id ?? fallbackId,
    prompt: raw.prompt ?? raw.description ?? raw.instructions,
    baseCommit: raw.baseCommit ?? raw.base_commit ?? raw.commit ?? raw.sha,
    verifyCommand: raw.verifyCommand ?? raw.verify_command ?? raw.verify,
    scorers: raw.scorers ?? [],
    labels: raw.labels ?? [],
    spec: raw.spec,
  });
}

/**
 * Parses CLI `--compare` / `--models` specs into concrete benchmark variants.
 * Examples:
 *  - `--compare claude-code,opencode,pi` -> swaps worker plugin
 *  - `--compare claude-code:claude-sonnet-4-5,pi:openai/gpt-4.1` -> swaps plugin + model
 *  - `--models claude-sonnet-4-5,claude-haiku-4-5` -> keeps configured worker, swaps model
 */
export function parseBenchmarkVariants(options: {
  compare?: string;
  models?: string;
  defaultWorkerPlugin?: string;
  defaultModel?: string;
}): BenchmarkVariant[] {
  const variants: BenchmarkVariant[] = [];

  if (options.compare && options.compare.trim()) {
    for (const rawEntry of options.compare.split(",").map((s) => s.trim()).filter(Boolean)) {
      const colonIdx = rawEntry.indexOf(":");
      if (colonIdx > 0) {
        const plugin = rawEntry.slice(0, colonIdx).trim();
        const model = rawEntry.slice(colonIdx + 1).trim();
        variants.push({
          id: `${plugin}:${model}`,
          label: `${plugin} (${model})`,
          workerPlugin: plugin,
          model,
        });
      } else {
        variants.push({
          id: rawEntry,
          label: rawEntry,
          workerPlugin: rawEntry,
        });
      }
    }
  }

  if (options.models && options.models.trim()) {
    for (const model of options.models.split(",").map((s) => s.trim()).filter(Boolean)) {
      variants.push({
        id: `model:${model}`,
        label: model,
        model,
      });
    }
  }

  if (variants.length === 0) {
    const label = options.defaultModel
      ? `${options.defaultWorkerPlugin ?? "default"} (${options.defaultModel})`
      : options.defaultWorkerPlugin ?? "default";
    variants.push({
      id: "default",
      label,
      workerPlugin: options.defaultWorkerPlugin,
      model: options.defaultModel,
    });
  }

  return variants;
}

export function summarizeBenchmarkResults(
  variants: readonly BenchmarkVariant[],
  results: readonly BenchmarkTaskResult[]
): BenchmarkVariantSummary[] {
  return variants.map((v) => {
    const rows = results.filter((r) => r.variantId === v.id);
    const total = rows.length;
    const passed = rows.filter((r) => r.passed).length;
    const totalWallTimeMs = rows.reduce((s, r) => s + r.wallTimeMs, 0);
    const totalTokens = rows.reduce((s, r) => s + r.tokensUsed, 0);
    const totalCostUsd = Number(rows.reduce((s, r) => s + r.costUsd, 0).toFixed(6));
    const totalAttempts = rows.reduce((s, r) => s + r.attempts, 0);

    return {
      variantId: v.id,
      label: v.label,
      workerPlugin: v.workerPlugin,
      model: v.model,
      passed,
      total,
      passRate: total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 0,
      avgAttempts: total > 0 ? Number((totalAttempts / total).toFixed(2)) : 0,
      totalWallTimeMs,
      avgWallTimeMs: total > 0 ? Math.round(totalWallTimeMs / total) : 0,
      totalTokens,
      totalCostUsd,
      costPerSolvedUsd: passed > 0 ? Number((totalCostUsd / passed).toFixed(6)) : null,
    };
  });
}

export function formatBenchmarkMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [
    `# Benchmark Scorecard: ${report.suiteName}`,
    ``,
    `- **Factory:** \`${report.factoryName}\``,
    `- **Bench ID:** \`${report.benchId}\``,
    `- **Tasks:** ${report.tasks.length} · **Variants:** ${report.variants.length}`,
    ``,
    `| Variant | Pass Rate | Avg Retries | Avg Time | Tokens | Total Cost | $/Solved |`,
    `| :--- | :---: | :---: | :---: | :---: | :---: | :---: |`,
  ];
  for (const s of report.summaries) {
    const cps = s.costPerSolvedUsd !== null ? `$${s.costPerSolvedUsd.toFixed(4)}` : "—";
    lines.push(
      `| ${s.label} | ${s.passed}/${s.total} (${s.passRate}%) | ${s.avgAttempts} | ${(s.avgWallTimeMs / 1000).toFixed(1)}s | ${s.totalTokens.toLocaleString()} | $${s.totalCostUsd.toFixed(4)} | ${cps} |`
    );
  }
  return lines.join("\n") + "\n";
}
