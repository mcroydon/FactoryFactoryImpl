import { FactoryConfig, PipelineStageConfig } from "./schema.js";

export type NodeKind = "backlog" | "repo" | "sandbox" | "worker" | "team" | "gate" | "target" | "probe";

export interface GraphNode {
  id: string;
  label: string;
  kind: NodeKind;
  plugin?: string;
  meta?: Record<string, unknown>;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: "flow" | "retry" | "feedback" | "uses";
  label?: string;
}

export interface FactoryGraph {
  factoryName: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  stages: string[];
  warnings: string[];
}

export class GraphValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super(`Factory graph validation failed:\n- ${errors.join("\n- ")}`);
    this.name = "GraphValidationError";
  }
}

/**
 * Resolves all cross-references in a FactoryConfig, validates pipeline integrity
 * (including bounded cycle targets), and produces an implicit topology graph
 * suitable for planning, DOT export, Mermaid export, and interactive visualization.
 */
export function buildFactoryGraph(config: FactoryConfig): FactoryGraph {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const stageIndex = new Map<string, number>();
  config.pipeline.forEach((stage, idx) => {
    if (stageIndex.has(stage.stage)) {
      errors.push(`Duplicate pipeline stage name: "${stage.stage}"`);
    }
    stageIndex.set(stage.stage, idx);
  });

  // 1. Substrate nodes (backlog, repo, optional sandbox)
  nodes.push({
    id: "backlog",
    label: `Backlog (${config.backlog.plugin})`,
    kind: "backlog",
    plugin: config.backlog.plugin,
    meta: { path: config.backlog.path, repo: config.backlog.repo },
  });

  nodes.push({
    id: "repo",
    label: `Repo (${config.repo.plugin})`,
    kind: "repo",
    plugin: config.repo.plugin,
    meta: { default_branch: config.repo.default_branch, path: config.repo.path },
  });

  let entryPrev = "backlog";
  edges.push({ from: "backlog", to: "repo", kind: "uses", label: "context" });

  if (config.sandbox) {
    nodes.push({
      id: "sandbox",
      label: `Sandbox (${config.sandbox.plugin})`,
      kind: "sandbox",
      plugin: config.sandbox.plugin,
    });
    edges.push({ from: "backlog", to: "sandbox", kind: "flow", label: "claim" });
    edges.push({ from: "repo", to: "sandbox", kind: "uses", label: "isolate" });
    entryPrev = "sandbox";
  }

  // Validate team member references
  for (const [teamId, team] of Object.entries(config.teams)) {
    for (const member of team.members) {
      if (!config.workers[member]) {
        errors.push(`Team "${teamId}" references unknown worker "${member}"`);
      }
    }
  }

  // Validate gate worker references
  for (const [gateId, gate] of Object.entries(config.gates)) {
    if (gate.worker && !config.workers[gate.worker]) {
      errors.push(`Gate "${gateId}" references unknown evaluator worker "${gate.worker}"`);
    }
  }

  // 2. Pipeline stage nodes & flow edges
  let prevNodeId = entryPrev;
  for (const stage of config.pipeline) {
    const stageNodeId = `stage:${stage.stage}`;
    const node = resolveStageNode(stage, stageNodeId, config, errors);
    nodes.push(node);

    edges.push({
      from: prevNodeId,
      to: stageNodeId,
      kind: "flow",
      label: prevNodeId === "backlog" ? "claim" : "pass",
    });

    if (stage.on_fail) {
      const targetIdx = stageIndex.get(stage.on_fail.goto);
      if (targetIdx === undefined) {
        errors.push(`Stage "${stage.stage}" on_fail.goto references unknown stage "${stage.on_fail.goto}"`);
      } else {
        edges.push({
          from: stageNodeId,
          to: `stage:${stage.on_fail.goto}`,
          kind: "retry",
          label: `fail (max ${stage.on_fail.max_retries}x)`,
        });
      }
    }

    if (stage.probe) {
      const probeCfg = config.probes[stage.probe];
      if (probeCfg && probeCfg.on_failure.action === "open-issue") {
        edges.push({
          from: stageNodeId,
          to: "backlog",
          kind: "feedback",
          label: "regression -> open issue",
        });
      }
    }

    prevNodeId = stageNodeId;
  }

  // Check useful first-principles warnings
  const hasAgentWorker = Object.values(config.workers).some(
    (w) => w.plugin.includes("agent") || Boolean(w.model)
  );
  if (hasAgentWorker && !config.sandbox) {
    warnings.push(
      "Agent worker configured without a sandbox — consider adding `sandbox: { plugin: git-worktree }` to isolate main."
    );
  }
  if (config.backlog.plugin === "github-issues" && !config.trust) {
    warnings.push(
      "GitHub Issues backlog configured without an explicit `trust:` policy — defaults restrict to OWNER/MEMBER/COLLABORATOR; declare `trust.authorized_actors` explicitly for public repos."
    );
  }
  if (config.trust?.issue_policy === "any" && config.backlog.plugin === "github-issues") {
    warnings.push(
      "Dangerous public-repo setting: `trust.issue_policy: any` allows any GitHub user to queue untrusted prompts."
    );
  }

  // Validate post_merge stage references if declared
  for (const pmStage of config.post_merge ?? []) {
    resolveStageNode(pmStage, `post_merge:${pmStage.stage}`, config, errors);
  }

  // Validate scout configuration if declared
  if (config.scout) {
    if (!config.workers[config.scout.worker]) {
      errors.push(`Scout references unknown worker "${config.scout.worker}"`);
    }
    if (config.scout.mode === "auto" && config.budgets?.max_cost_usd_per_day === undefined) {
      warnings.push(
        "Scout is set to `mode: auto` without `budgets.max_cost_usd_per_day` — consider adding a rolling 24h USD cap."
      );
    }
  }

  if (errors.length > 0) {
    throw new GraphValidationError(errors);
  }

  return {
    factoryName: config.name,
    nodes,
    edges,
    stages: config.pipeline.map((s) => s.stage),
    warnings,
  };
}

function resolveStageNode(
  stage: PipelineStageConfig,
  id: string,
  config: FactoryConfig,
  errors: string[]
): GraphNode {
  if (stage.worker) {
    const w = config.workers[stage.worker];
    if (!w) {
      errors.push(`Stage "${stage.stage}" references unknown worker "${stage.worker}"`);
      return { id, label: stage.stage, kind: "worker" };
    }
    return {
      id,
      label: `${stage.stage} (${w.model ?? w.plugin})`,
      kind: "worker",
      plugin: w.plugin,
      meta: { workerId: stage.worker, model: w.model, skills: w.skills, tools: w.tools },
    };
  }

  if (stage.team) {
    const t = config.teams[stage.team];
    if (!t) {
      errors.push(`Stage "${stage.stage}" references unknown team "${stage.team}"`);
      return { id, label: stage.stage, kind: "team" };
    }
    return {
      id,
      label: `${stage.stage} [team: ${t.members.join(" -> ")}]`,
      kind: "team",
      plugin: t.strategy,
      meta: { teamId: stage.team, members: t.members, strategy: t.strategy },
    };
  }

  if (stage.gate || stage.gates) {
    const gateIds = stage.gates ?? (stage.gate ? [stage.gate] : []);
    for (const gid of gateIds) {
      if (!config.gates[gid]) {
        errors.push(`Stage "${stage.stage}" references unknown gate "${gid}"`);
      }
    }
    const plugins = gateIds.map((gid) => config.gates[gid]?.plugin ?? "?").join(", ");
    const hasHoldout = gateIds.some((gid) => config.gates[gid]?.hidden_from_workers);
    const hasHuman = gateIds.some((gid) => config.gates[gid]?.plugin === "human");
    return {
      id,
      label: `${stage.stage} (${gateIds.join(" + ")})`,
      kind: "gate",
      plugin: plugins,
      meta: { gateIds, hasHoldout, hasHuman },
    };
  }

  if (stage.target) {
    const targetCfg =
      stage.target === "default" ? config.target ?? config.targets.default : config.targets[stage.target];
    if (!targetCfg) {
      errors.push(`Stage "${stage.stage}" references unknown target "${stage.target}"`);
      return { id, label: stage.stage, kind: "target" };
    }
    return {
      id,
      label: `${stage.stage} (${targetCfg.plugin})`,
      kind: "target",
      plugin: targetCfg.plugin,
      meta: { targetId: stage.target, environment: targetCfg.environment },
    };
  }

  if (stage.probe) {
    const probeCfg = config.probes[stage.probe];
    if (!probeCfg) {
      errors.push(`Stage "${stage.stage}" references unknown probe "${stage.probe}"`);
      return { id, label: stage.stage, kind: "probe" };
    }
    return {
      id,
      label: `${stage.stage} (${probeCfg.plugin})`,
      kind: "probe",
      plugin: probeCfg.plugin,
      meta: { probeId: stage.probe, on_failure: probeCfg.on_failure },
    };
  }

  return { id, label: stage.stage, kind: "worker" };
}

/**
 * Export the factory topology as Graphviz DOT (inspired by StrongDM Attractor).
 */
export function exportGraphToDot(graph: FactoryGraph): string {
  const shapes: Record<NodeKind, string> = {
    backlog: "folder",
    repo: "cylinder",
    sandbox: "box3d",
    worker: "box",
    team: "component",
    gate: "diamond",
    target: "Msquare",
    probe: "ellipse",
  };

  const lines: string[] = [
    `digraph "${escapeDot(graph.factoryName)}" {`,
    `  rankdir=LR;`,
    `  node [fontname="Helvetica", fontsize=11];`,
    `  edge [fontname="Helvetica", fontsize=10];`,
    "",
  ];

  for (const node of graph.nodes) {
    lines.push(`  "${escapeDot(node.id)}" [label="${escapeDot(node.label)}", shape=${shapes[node.kind]}];`);
  }

  lines.push("");

  for (const edge of graph.edges) {
    const attrs: string[] = [];
    if (edge.label) attrs.push(`label="${escapeDot(edge.label)}"`);
    if (edge.kind === "retry") attrs.push(`style=dashed, color="#d97706"`);
    if (edge.kind === "feedback") attrs.push(`style=dotted, color="#dc2626"`);
    if (edge.kind === "uses") attrs.push(`style=dotted, color="#64748b"`);
    lines.push(`  "${escapeDot(edge.from)}" -> "${escapeDot(edge.to)}" [${attrs.join(", ")}];`);
  }

  lines.push("}");
  return lines.join("\n");
}

/**
 * Export the factory topology as Mermaid flowchart syntax.
 */
export function exportGraphToMermaid(graph: FactoryGraph): string {
  const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_]/g, "_");
  const lines: string[] = ["flowchart LR"];
  for (const node of graph.nodes) {
    const sid = safeId(node.id);
    const lbl = node.label.replace(/"/g, "'");
    if (node.kind === "gate") {
      lines.push(`  ${sid}{"${lbl}"}`);
    } else if (node.kind === "repo" || node.kind === "backlog") {
      lines.push(`  ${sid}[("${lbl}")]`);
    } else {
      lines.push(`  ${sid}["${lbl}"]`);
    }
  }
  for (const edge of graph.edges) {
    const from = safeId(edge.from);
    const to = safeId(edge.to);
    const label = edge.label ? `|"${edge.label}"|` : "";
    if (edge.kind === "retry" || edge.kind === "feedback" || edge.kind === "uses") {
      lines.push(`  ${from} -.->${label} ${to}`);
    } else {
      lines.push(`  ${from} -->${label} ${to}`);
    }
  }
  return lines.join("\n");
}

function escapeDot(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
