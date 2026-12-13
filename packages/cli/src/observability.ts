import { appendFileSync, mkdirSync, promises as fs } from "node:fs";
import path from "node:path";
import {
  buildOtlpTracePayload,
  exportOtlpTraces,
  FactoryCloudEvent,
  IssueRunOutcome,
} from "@ffimpl/core";

export interface SavedIssueArtifact {
  issueId: string;
  title?: string;
  finalStatus?: string;
  attempts?: number;
  tokensUsed?: number;
  costUsd?: number;
  commitSha?: string;
  reason?: string;
  runId: string;
  updatedAt: string;
  events: FactoryCloudEvent[];
}

export interface LiveRunRecorder {
  runId: string;
  eventsPath: string;
  runLogPath: string;
  onEvent: (ev: FactoryCloudEvent) => void;
  finalize: (
    events: readonly FactoryCloudEvent[],
    outcomes?: readonly IssueRunOutcome[]
  ) => Promise<{ logPath: string; otlpPath: string; runLogPath: string; exportedSpans?: number }>;
}

export function sanitizeArtifactId(issueId: string): string {
  return issueId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "unknown";
}

function makeRunId(command: string): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "")
    .replace("T", "-");
  const rand = Math.random().toString(36).slice(2, 6);
  const safeCmd = command.replace(/[^a-z0-9-]+/gi, "").toLowerCase() || "run";
  return `${stamp}-${safeCmd}-${rand}`;
}

/**
 * Streams CloudEvents incrementally into `.factory/events.jsonl` AND a persistent per-run
 * archive `.factory/runs/<runId>.jsonl`, then saves OTLP traces and per-issue artifacts
 * under `.factory/artifacts/<issueId>.json` for Live Inspector drill-down.
 */
export function createLiveRunRecorder(
  baseDir: string,
  factoryName: string,
  command: string,
  options: { persistLive?: boolean; dataDir?: string } = {}
): LiveRunRecorder {
  const persistLive = options.persistLive !== false;
  const factoryDir = options.dataDir ? path.resolve(options.dataDir) : path.join(baseDir, ".factory");
  const runsDir = path.join(factoryDir, "runs");
  const artifactsDir = path.join(factoryDir, "artifacts");
  const eventsPath = path.join(factoryDir, "events.jsonl");
  const runId = makeRunId(command);
  const runLogPath = path.join(runsDir, `${runId}.jsonl`);

  let dirsReady = false;
  const ensureDirsSync = () => {
    if (dirsReady || !persistLive) return;
    mkdirSync(runsDir, { recursive: true });
    mkdirSync(artifactsDir, { recursive: true });
    dirsReady = true;
  };

  const onEvent = (ev: FactoryCloudEvent) => {
    if (!persistLive) return;
    try {
      ensureDirsSync();
      const line = JSON.stringify(ev) + "\n";
      appendFileSync(eventsPath, line, "utf8");
      appendFileSync(runLogPath, line, "utf8");
    } catch {
      // Never abort a factory run due to a transient local telemetry write error
    }
  };

  const finalize = async (
    events: readonly FactoryCloudEvent[],
    outcomes: readonly IssueRunOutcome[] = []
  ) => {
    await fs.mkdir(runsDir, { recursive: true });
    await fs.mkdir(artifactsDir, { recursive: true });

    // If events weren't streamed live (e.g. persistLive=false), write the run archive now
    if (!persistLive && events.length > 0) {
      const jsonl = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      await fs.appendFile(eventsPath, jsonl, "utf8");
      await fs.writeFile(runLogPath, jsonl, "utf8");
    }

    // Keep `.factory/events.jsonl` bounded to the last 2,000 events
    try {
      const existing = await fs.readFile(eventsPath, "utf8");
      const lines = existing.split("\n").filter(Boolean);
      if (lines.length > 2000) {
        await fs.writeFile(eventsPath, lines.slice(-2000).join("\n") + "\n", "utf8");
      }
    } catch {
      // ignore if file hasn't been created (0 events)
    }

    // Prune `.factory/runs/` to the 30 most recent run archives
    try {
      const files = (await fs.readdir(runsDir))
        .filter((f) => f.endsWith(".jsonl"))
        .sort();
      if (files.length > 30) {
        for (const stale of files.slice(0, files.length - 30)) {
          await fs.rm(path.join(runsDir, stale), { force: true }).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }

    // Persist per-issue artifacts (outcome + filtered CloudEvents including gate details & metrics)
    const outcomeById = new Map<string, IssueRunOutcome>();
    for (const o of outcomes) {
      outcomeById.set(o.issueId, o);
    }
    const eventsByIssue = new Map<string, FactoryCloudEvent[]>();
    for (const ev of events) {
      const subj = ev.subject ?? (typeof (ev.data as Record<string, unknown>)?.issueId === "string"
        ? String((ev.data as Record<string, unknown>).issueId)
        : undefined);
      if (!subj) continue;
      const list = eventsByIssue.get(subj) ?? [];
      list.push(ev);
      eventsByIssue.set(subj, list);
    }
    const allIssueIds = new Set<string>([...outcomeById.keys(), ...eventsByIssue.keys()]);
    const updatedAt = new Date().toISOString();
    for (const issueId of allIssueIds) {
      const o = outcomeById.get(issueId);
      const artifact: SavedIssueArtifact = {
        issueId,
        title: o?.title,
        finalStatus: o?.finalStatus,
        attempts: o?.attempts,
        tokensUsed: o?.tokensUsed,
        costUsd: o?.costUsd,
        commitSha: o?.commitSha,
        reason: o?.reason,
        runId,
        updatedAt,
        events: eventsByIssue.get(issueId) ?? [],
      };
      const artPath = path.join(artifactsDir, `${sanitizeArtifactId(issueId)}.json`);
      await fs.writeFile(artPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
    }

    const otlpPath = path.join(factoryDir, "traces.otlp.json");
    await fs.writeFile(
      otlpPath,
      JSON.stringify(buildOtlpTracePayload(events, factoryName), null, 2) + "\n",
      "utf8"
    );

    let exportedSpans: number | undefined;
    const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (otlpEndpoint && events.length > 0) {
      const exp = await exportOtlpTraces(events, factoryName, otlpEndpoint).catch(() => null);
      if (exp?.ok) {
        exportedSpans = exp.spanCount;
      }
    }

    return { logPath: eventsPath, otlpPath, runLogPath, exportedSpans };
  };

  return { runId, eventsPath, runLogPath, onEvent, finalize };
}
