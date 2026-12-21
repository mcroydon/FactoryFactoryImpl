import type { FactoryConfig, VirtualChaosConfig } from "@ffimpl/core";

export type ChaosFaultKey = keyof VirtualChaosConfig;

export interface ChaosFaultMeta {
  key: ChaosFaultKey;
  label: string;
  shortLabel: string;
  description: string;
  safeguardKey: SafeguardKey;
  safeguardLabel: string;
}

export type SafeguardKey = "sandbox" | "retries" | "evaluator" | "policy" | "probe";

export interface SafeguardStatus {
  sandbox: boolean;
  retries: boolean;
  evaluator: boolean;
  policy: boolean;
  probe: boolean;
}

export const CHAOS_FAULTS: ChaosFaultMeta[] = [
  {
    key: "workspaceCollision",
    label: "Workspace Collision",
    shortLabel: "Collision",
    description:
      "Simulates a dirty-main merge conflict when no isolated sandbox (git worktree or Docker) is configured.",
    safeguardKey: "sandbox",
    safeguardLabel: "sandbox",
  },
  {
    key: "flakyTest",
    label: "Flaky CI Test",
    shortLabel: "Flaky CI",
    description:
      "First shell CI run fails with a transient timeout. Blocks one-shot pipelines; self-heals when an on_fail retry edge exists.",
    safeguardKey: "retries",
    safeguardLabel: "on_fail retry",
  },
  {
    key: "hallucinatedShortcut",
    label: "Reward-Hacking Fix",
    shortLabel: "Shortcut",
    description:
      "Attempt 1 ships a brittle happy-path shortcut that passes visible unit tests. Only caught by a holdout suite, LLM judge, or independent reviewer.",
    safeguardKey: "evaluator",
    safeguardLabel: "holdout / judge",
  },
  {
    key: "scopeCreep",
    label: "Protected-Path Edit",
    shortLabel: "Scope Creep",
    description:
      "Worker also edits .github/workflows/deploy.yml (+160 diff lines). Only blocked when a mechanical policy gate is active.",
    safeguardKey: "policy",
    safeguardLabel: "policy gate",
  },
  {
    key: "prodRegression",
    label: "Prod 503 Regression",
    shortLabel: "Prod 503",
    description:
      "Deployed release spikes 503s and p99 latency. Goes unnoticed unless a post-deploy probe stage closes the loop.",
    safeguardKey: "probe",
    safeguardLabel: "health probe",
  },
];

export function analyzeSafeguards(config: FactoryConfig): SafeguardStatus {
  const sandbox = Boolean(config.sandbox && config.sandbox.plugin !== "none");

  const retries = config.pipeline.some(
    (s) => Boolean(s.on_fail && s.on_fail.max_retries > 0)
  );

  const usedGateIds = new Set<string>();
  const usedWorkerIds = new Set<string>();
  for (const stage of config.pipeline) {
    if (stage.gate) usedGateIds.add(stage.gate);
    for (const g of stage.gates ?? []) usedGateIds.add(g);
    if (stage.worker) usedWorkerIds.add(stage.worker);
    if (stage.team && config.teams[stage.team]) {
      for (const m of config.teams[stage.team].members) usedWorkerIds.add(m);
    }
  }

  const evaluator =
    [...usedGateIds].some((id) => {
      const p = config.gates[id]?.plugin;
      return p === "holdout-suite" || p === "llm-judge" || p === "reviewer-agent";
    }) ||
    [...usedWorkerIds].some((id) => config.workers[id]?.plugin === "reviewer-agent");

  const policy = [...usedGateIds].some((id) => config.gates[id]?.plugin === "policy");

  const probe = config.pipeline.some((s) => Boolean(s.probe));

  return { sandbox, retries, evaluator, policy, probe };
}

export interface PlaygroundSnippet {
  id: SafeguardKey;
  label: string;
  description: string;
  apply: (yaml: string, config: FactoryConfig) => string;
}

function insertTopLevelBlockBefore(yaml: string, anchorKey: string, block: string): string {
  const re = new RegExp(`^${anchorKey}:`, "m");
  const match = re.exec(yaml);
  if (match && match.index !== undefined) {
    return `${yaml.slice(0, match.index)}${block.trimEnd()}\n\n${yaml.slice(match.index)}`;
  }
  return `${yaml.trimEnd()}\n\n${block.trimEnd()}\n`;
}

function appendUnderTopLevelKey(yaml: string, key: string, indentedBlock: string): string {
  const lines = yaml.split("\n");
  const startIdx = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (startIdx < 0) {
    return insertTopLevelBlockBefore(yaml, "pipeline", `${key}:\n${indentedBlock}`);
  }
  let insertAt = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
      insertAt = i;
      break;
    }
  }
  // Step back over trailing blank lines so formatting stays tight
  while (insertAt > startIdx + 1 && lines[insertAt - 1].trim() === "") {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, ...indentedBlock.split("\n"));
  return lines.join("\n");
}

function attachGateToPipeline(yaml: string, gateId: string): string {
  const lines = yaml.split("\n");
  const pipeIdx = lines.findIndex((l) => l.startsWith("pipeline:"));
  if (pipeIdx < 0) return yaml;

  // Prefer attaching to an existing gate stage
  for (let i = pipeIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length > 0 && !line.startsWith(" ") && !line.startsWith("#")) break;

    const singleMatch = /^(\s+)gate:\s*(\S+)\s*$/.exec(line);
    if (singleMatch) {
      const indent = singleMatch[1];
      const existing = singleMatch[2];
      if (existing === gateId) return yaml;
      lines.splice(i, 1, `${indent}gates:`, `${indent}  - ${existing}`, `${indent}  - ${gateId}`);
      return lines.join("\n");
    }

    const inlineListMatch = /^(\s+)gates:\s*\[([^\]]*)\]\s*$/.exec(line);
    if (inlineListMatch) {
      const indent = inlineListMatch[1];
      const items = inlineListMatch[2]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.includes(gateId)) return yaml;
      lines[i] = `${indent}gates: [${[...items, gateId].join(", ")}]`;
      return lines.join("\n");
    }

    const blockListMatch = /^(\s+)gates:\s*$/.exec(line);
    if (blockListMatch) {
      const indent = blockListMatch[1];
      let j = i + 1;
      const existing: string[] = [];
      while (j < lines.length && lines[j].startsWith(`${indent}  - `)) {
        existing.push(lines[j].slice(indent.length + 4).trim());
        j += 1;
      }
      if (existing.includes(gateId)) return yaml;
      lines.splice(j, 0, `${indent}  - ${gateId}`);
      return lines.join("\n");
    }
  }

  // Fallback: insert a new verify stage before release/target
  for (let i = pipeIdx + 1; i < lines.length; i++) {
    if (/^\s+target:/.test(lines[i])) {
      let stageStart = i;
      while (stageStart > pipeIdx && !/^\s+-\s+stage:/.test(lines[stageStart])) {
        stageStart -= 1;
      }
      lines.splice(stageStart, 0, `  - stage: verify-${gateId}`, `    gate: ${gateId}`);
      return lines.join("\n");
    }
  }
  lines.push(`  - stage: verify-${gateId}`, `    gate: ${gateId}`);
  return lines.join("\n");
}

export const PLAYGROUND_SNIPPETS: PlaygroundSnippet[] = [
  {
    id: "sandbox",
    label: "+ Worktree Sandbox",
    description: "Isolate each issue in its own git worktree branch to prevent main collisions.",
    apply(yaml) {
      if (/^sandbox:/m.test(yaml)) {
        return yaml.replace(/(^sandbox:[\s\S]*?plugin:\s*)none/m, "$1git-worktree");
      }
      return insertTopLevelBlockBefore(
        yaml,
        "workers",
        `sandbox:\n  plugin: git-worktree\n  cleanup: true`
      );
    },
  },
  {
    id: "retries",
    label: "+ Self-Heal Retry",
    description: "Add a bounded on_fail retry edge with failure feedback on the verification gate.",
    apply(yaml, config) {
      const workerStage =
        config.pipeline.find((s) => Boolean(s.worker || s.team))?.stage ?? "implement";
      const gateStage = config.pipeline.find(
        (s) => Boolean(s.gate || s.gates) && !s.on_fail
      );
      if (!gateStage) return yaml;

      const lines = yaml.split("\n");
      const pipeIdx = lines.findIndex((l) => l.startsWith("pipeline:"));
      if (pipeIdx < 0) return yaml;

      const escapedStage = gateStage.stage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const stageRe = new RegExp(`^\\s+-\\s+stage:\\s*${escapedStage}\\s*$`);
      const stageStart = lines.findIndex((l, idx) => idx > pipeIdx && stageRe.test(l));
      if (stageStart < 0) return yaml;

      let insertAt = stageStart + 1;
      while (insertAt < lines.length) {
        const line = lines[insertAt];
        if (/^\s+-\s+stage:/.test(line)) break;
        if (line.trim().length > 0 && !line.startsWith(" ") && !line.startsWith("#")) break;
        insertAt += 1;
      }
      while (insertAt > stageStart + 1 && lines[insertAt - 1].trim() === "") {
        insertAt -= 1;
      }
      lines.splice(
        insertAt,
        0,
        `    on_fail:`,
        `      goto: ${workerStage}`,
        `      max_retries: 3`,
        `      feedback: true`
      );
      return lines.join("\n");
    },
  },
  {
    id: "evaluator",
    label: "+ Holdout Gate",
    description: "Add a hidden behavioral holdout suite that coding workers cannot see or game.",
    apply(yaml, config) {
      const gateId = config.gates["holdout-scenarios"]
        ? "holdout-scenarios"
        : config.gates["holdout"]
          ? "holdout"
          : "holdout-scenarios";
      let next = yaml;
      if (!config.gates[gateId]) {
        next = appendUnderTopLevelKey(
          next,
          "gates",
          `  ${gateId}:\n    plugin: holdout-suite\n    hidden_from_workers: true`
        );
      }
      return attachGateToPipeline(next, gateId);
    },
  },
  {
    id: "policy",
    label: "+ Policy Guardrails",
    description: "Enforce max_diff_lines and protect .github/workflows/** mechanically.",
    apply(yaml, config) {
      const gateId = config.gates["policy-guard"]
        ? "policy-guard"
        : config.gates["policy"]
          ? "policy"
          : "policy-guard";
      let next = yaml;
      if (!config.gates[gateId]) {
        next = appendUnderTopLevelKey(
          next,
          "gates",
          `  ${gateId}:\n    plugin: policy\n    max_diff_lines: 100\n    protected_paths:\n      - .github/workflows/**`
        );
      }
      return attachGateToPipeline(next, gateId);
    },
  },
  {
    id: "probe",
    label: "+ Prod Health Probe",
    description: "Add a post-deploy health probe that auto-files regression issues on failure.",
    apply(yaml, config) {
      let next = yaml;
      const probeId = Object.keys(config.probes)[0] ?? "prod-health";
      if (!config.probes[probeId]) {
        next = insertTopLevelBlockBefore(
          next,
          "pipeline",
          `probes:\n  ${probeId}:\n    plugin: local-health\n    target: default\n    on_failure:\n      action: open-issue\n      labels: [regression]\n      priority: high`
        );
      }
      return `${next.trimEnd()}\n  - stage: observe\n    probe: ${probeId}`;
    },
  },
];

// --- Shareable URL Hash encoding (UTF-8 safe Base64URL) ---

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(encoded: string): string | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export interface ShareableState {
  view: "foundations" | "bridge" | "security" | "roadmap" | "tools" | "chapter";
  chapterId?: string;
  yaml?: string;
  chaos?: VirtualChaosConfig;
}

const VALID_CHAOS_KEYS = new Set<ChaosFaultKey>(CHAOS_FAULTS.map((f) => f.key));

export function encodeShareHash(state: ShareableState, defaultYaml?: string): string {
  const params = new URLSearchParams();
  if (state.view === "foundations") {
    params.set("view", "foundations");
  } else if (state.view === "bridge") {
    params.set("view", "bridge");
  } else if (state.view === "security") {
    params.set("view", "security");
  } else if (state.view === "roadmap") {
    params.set("view", "roadmap");
  } else if (state.view === "tools") {
    params.set("view", "tools");
  } else if (state.chapterId) {
    params.set("ch", state.chapterId);
    const activeChaos = (Object.entries(state.chaos ?? {}) as Array<[ChaosFaultKey, boolean | undefined]>)
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k);
    if (activeChaos.length > 0) {
      params.set("chaos", activeChaos.join(","));
    }
    if (state.yaml && defaultYaml && state.yaml.trim() !== defaultYaml.trim()) {
      params.set("spec", encodeBase64Url(state.yaml));
    }
  }
  return `#${params.toString()}`;
}

export function decodeShareHash(hash: string): ShareableState | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return null;
  try {
    const params = new URLSearchParams(raw);
    const view = params.get("view");
    if (view === "foundations") return { view: "foundations" };
    if (view === "bridge") return { view: "bridge" };
    if (view === "security") return { view: "security" };
    if (view === "roadmap") return { view: "roadmap" };
    if (view === "tools") return { view: "tools" };

    const ch = params.get("ch");
    if (!ch) return null;

    const chaos: VirtualChaosConfig = {};
    const chaosParam = params.get("chaos");
    if (chaosParam) {
      for (const token of chaosParam.split(",")) {
        const key = token.trim() as ChaosFaultKey;
        if (VALID_CHAOS_KEYS.has(key)) {
          chaos[key] = true;
        }
      }
    }

    const specParam = params.get("spec");
    const decodedYaml =
      specParam && specParam.length <= 65_536 ? decodeBase64Url(specParam) ?? undefined : undefined;
    return {
      view: "chapter",
      chapterId: ch,
      yaml: decodedYaml,
      chaos,
    };
  } catch {
    return null;
  }
}
