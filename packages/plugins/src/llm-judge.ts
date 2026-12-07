import { promises as fs } from "node:fs";
import path from "node:path";
import { GateInput, GatePlugin, GateResult } from "@ffimpl/core";
import { callLlmJson, isLiveModel } from "./llm-client.js";

/**
 * Probabilistic Satisfaction / Rubric Judge Gate (`plugin: llm-judge`)
 *
 * Inspired by StrongDM's Dark Factory satisfaction evaluator:
 * Instead of only binary unit tests, scores candidate changes against
 * natural-language acceptance criteria (0.0 - 1.0) using an independent model
 * and passes iff `score >= min_score` (default 0.85).
 */
export class LlmJudgeGatePlugin implements GatePlugin {
  readonly name = "llm-judge";

  async evaluate(input: GateInput): Promise<GateResult> {
    const minScore = typeof input.config.min_score === "number" ? input.config.min_score : 0.85;
    const criteria = input.config.criteria ?? [
      "Implementation fully addresses the issue description",
      "Edge cases and invalid inputs are handled cleanly",
      "Code follows repository AGENTS.md conventions",
    ];
    const rubric = input.config.rubric ?? "Evaluate behavioral satisfaction against each criterion.";
    const model = input.config.model ?? "mock-opus";
    const baseUrl = typeof input.config.base_url === "string" ? input.config.base_url : undefined;

    if (isLiveModel(model, baseUrl)) {
      const roadmapRel =
        typeof input.config.roadmap_path === "string" ? input.config.roadmap_path : "ROADMAP.md";
      const roadmapText = await fs
        .readFile(path.resolve(input.workspace.path, roadmapRel), "utf8")
        .then((t) => t.slice(0, 4000))
        .catch(() => "");

      const diffBlock = input.workspace.changes
        .map(
          (c) =>
            `### ${c.path} (+${c.linesAdded}/-${c.linesRemoved})\n\`\`\`\n${c.content.slice(0, 6000)}\n\`\`\``
        )
        .join("\n\n");

      const res = await callLlmJson<{
        score: number;
        summary: string;
        criteriaResults?: Array<{ criterion: string; met: boolean; note: string }>;
      }>({
        model,
        baseUrl,
        maxTokens: 1024,
        system: [
          `You are an independent behavioral satisfaction judge inside a software factory.`,
          `Score the candidate changes strictly between 0.0 and 1.0 against the rubric, criteria, AGENTS.md, and ROADMAP.md constraints (if provided).`,
          `Respond ONLY with JSON: {"score": 0.92, "summary": "...", "criteriaResults": [{"criterion": "...", "met": true, "note": "..."}]}`,
        ].join("\n"),
        prompt: [
          `## Issue ${input.issue.id}: ${input.issue.title}\n${input.issue.description}`,
          `## Rubric\n${rubric}`,
          `## Acceptance Criteria\n${criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`,
          input.workspace.agentsMd ? `## AGENTS.md\n${input.workspace.agentsMd}` : "",
          roadmapText ? `## ${roadmapRel}\n${roadmapText}` : "",
          `## Candidate Changes\n${diffBlock || "(no changes)"}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      });

      const score = Math.max(0, Math.min(1, Number(res.data.score) || 0));
      const passed = score >= minScore;
      const failedCriteria = (res.data.criteriaResults ?? []).filter((c) => !c.met);
      const details =
        failedCriteria.length > 0
          ? failedCriteria.map((c) => `- [UNMET] ${c.criterion}: ${c.note}`).join("\n")
          : res.data.summary;

      return {
        passed,
        reason: passed
          ? `LLM judge satisfied (${score.toFixed(2)} >= ${minScore}): ${res.data.summary}`
          : `LLM judge below threshold (${score.toFixed(2)} < ${minScore}): ${res.data.summary}`,
        details,
        metrics: {
          satisfactionScore: Number(score.toFixed(3)),
          minScore,
          criteriaTotal: criteria.length,
          criteriaMet: criteria.length - failedCriteria.length,
        },
      };
    }

    // Offline deterministic rubric evaluation (for local testing without API keys)
    const hasChanges = input.workspace.changes.length > 0;
    const hasExport = input.workspace.changes.some((c) => c.content.includes("export "));
    const hasTodoStub = input.workspace.changes.some((c) => /TODO|FIXME|throw new Error\("not implemented"\)/i.test(c.content));

    let score = 0;
    if (hasChanges) score += 0.45;
    if (hasExport) score += 0.35;
    if (!hasTodoStub && hasChanges) score += 0.15;
    score = Number(Math.min(1, score).toFixed(2));

    const passed = score >= minScore;
    return {
      passed,
      reason: passed
        ? `Offline rubric judge satisfied (${score.toFixed(2)} >= ${minScore})`
        : `Offline rubric judge below threshold (${score.toFixed(2)} < ${minScore})${hasTodoStub ? " — unfinished TODO/FIXME found" : ""}`,
      details: criteria.map((c) => `- ${passed ? "[MET]" : "[CHECK]"} ${c}`).join("\n"),
      metrics: { satisfactionScore: score, minScore, criteriaTotal: criteria.length },
    };
  }
}
