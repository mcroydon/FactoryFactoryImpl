import { useMemo, useState } from "react";
import {
  buildFactoryGraph,
  compileOpenFactorySpec,
  exportFactoryTarget,
  ExportTarget,
  FactoryCloudEvent,
  FactoryConfig,
  isOpenFactorySpecYaml,
  parseFactoryYaml,
  renderCompiledFactoryYaml,
} from "@ffimpl/core";
import { ControlPlanePreview } from "./ControlPlanePreview";
import { ReadinessScorer } from "./ReadinessScorer";
import { TopologyGraph } from "./TopologyGraph";

type ToolTab = "converter" | "trace" | "preview" | "readiness";

const SAMPLE_OFS_YAML = `schemaVersion: v1alpha1
name: acme-open-factory
description: Multi-stage Open Factory Spec example compiled live in-browser
repositories:
  - acme/widget-service
workerDefaults:
  model: auto
  environmentId: ENV_WARP_CLOUD
blueprint:
  stages:
    - name: spec
      worker: workers/spec
      gate: true
    - name: implement
      worker: workers/implement
    - name: review
      worker: workers/review
`;

const SAMPLE_OFS_WORKER_MD = `---
harness: opencode
model: ollama/qwen2.5-coder:32b
---
Implement the approved specification with tightly scoped diffs and deterministic unit tests.
`;

const SAMPLE_OFS_SCORER_MD = `---
minScore: 0.9
model: anthropic/claude-sonnet-4-5
criteria:
  - All unit and edge-case tests pass
  - No unrelated refactors or protected path edits
---
Score the implementation diff against the issue specification and repository conventions.
`;

const SAMPLE_NATIVE_YAML = `apiVersion: ffimpl/v1alpha1
name: linkrot-patrol
state:
  backend: sqlite
  path: .factory/state.db
trust:
  authorized_actors: [mcroydon]
  issue_policy: authorized-only
  deny_paths: [.github/workflows/**, factory.yml, AGENTS.md, .git/**]
budgets:
  max_cost_usd_per_run: 5.00
  max_cost_usd_per_day: 10.00
  max_consecutive_failures: 3
  max_wall_time_ms: 900000
  max_files_changed: 25
backlog:
  plugin: github-issues
  repo: mcroydon/linkrot-patrol
  labels: [factory:ready]
repo:
  plugin: github
  repo: mcroydon/linkrot-patrol
  default_branch: main
sandbox:
  plugin: docker
  workspace_mode: clone
  image: node:26-alpine
  network: none
workers:
  coder:
    plugin: opencode
    model: ollama/qwen2.5-coder:32b
gates:
  unit-tests:
    plugin: shell
    command: npm test
  holdouts:
    plugin: holdout-suite
    path: ../holdouts
    hidden_from_workers: true
target:
  plugin: github-pr
  repo: mcroydon/linkrot-patrol
  draft: true
  auto_merge: false
pipeline:
  - stage: code
    worker: coder
  - stage: verify
    gates: [unit-tests, holdouts]
    on_fail:
      goto: code
      max_retries: 3
      feedback: true
  - stage: open-pr
    target: default
`;

const SAMPLE_TRACE_JSONL = [
  {
    specversion: "1.0",
    id: "ev-1",
    source: "factory://linkrot-patrol",
    type: "factory.plan.created",
    time: "2026-12-11T16:10:00.000Z",
    data: { factoryName: "linkrot-patrol", pendingCount: 1, stages: ["code", "verify", "open-pr"] },
  },
  {
    specversion: "1.0",
    id: "ev-2",
    source: "factory://linkrot-patrol",
    type: "factory.issue.claimed",
    subject: "GH-37",
    time: "2026-12-11T16:10:01.000Z",
    data: { issueId: "GH-37", title: "Add reusable GitHub Composite Action (action.yml)" },
  },
  {
    specversion: "1.0",
    id: "ev-3",
    source: "factory://linkrot-patrol",
    type: "factory.worker.invoked",
    subject: "GH-37",
    time: "2026-12-11T16:10:03.000Z",
    data: { stage: "code", workerId: "coder", plugin: "claude-code", attempt: 1, "gen_ai.request.model": "claude-sonnet-4-5" },
  },
  {
    specversion: "1.0",
    id: "ev-3b",
    source: "factory://linkrot-patrol",
    type: "factory.worker.progress",
    subject: "GH-37",
    time: "2026-12-11T16:10:15.000Z",
    data: { workerId: "coder", kind: "tool_call", tool: "write_file", path: "action.yml", message: "write_file action.yml (completed)" },
  },
  {
    specversion: "1.0",
    id: "ev-4",
    source: "factory://linkrot-patrol",
    type: "factory.worker.completed",
    subject: "GH-37",
    time: "2026-12-11T16:10:34.000Z",
    data: { stage: "code", workerId: "coder", summary: "Added action.yml and updated README usage docs", filesChanged: 2, tokensUsed: 14200 },
  },
  {
    specversion: "1.0",
    id: "ev-5",
    source: "factory://linkrot-patrol",
    type: "factory.gate.evaluated",
    subject: "GH-37",
    time: "2026-12-11T16:10:37.000Z",
    data: {
      stage: "verify",
      gateId: "unit-tests",
      plugin: "shell",
      passed: false,
      reason: "node --test failed: missing action.yml input validation test",
      details: "AssertionError [ERR_ASSERTION]: expected inputs.offline default to be 'false'",
    },
  },
  {
    specversion: "1.0",
    id: "ev-6",
    source: "factory://linkrot-patrol",
    type: "factory.retry.triggered",
    subject: "GH-37",
    time: "2026-12-11T16:10:37.500Z",
    data: { fromStage: "verify", toStage: "code", retryCount: 1, maxRetries: 3 },
  },
  {
    specversion: "1.0",
    id: "ev-7",
    source: "factory://linkrot-patrol",
    type: "factory.worker.completed",
    subject: "GH-37",
    time: "2026-12-11T16:10:55.000Z",
    data: { stage: "code", workerId: "coder", summary: "Fixed default input string and added action.yml test", filesChanged: 2, tokensUsed: 8400 },
  },
  {
    specversion: "1.0",
    id: "ev-8",
    source: "factory://linkrot-patrol",
    type: "factory.gate.evaluated",
    subject: "GH-37",
    time: "2026-12-11T16:10:58.000Z",
    data: { stage: "verify", gateId: "unit-tests", plugin: "shell", passed: true, reason: "All 42 unit tests passed inside Docker (--network none)" },
  },
  {
    specversion: "1.0",
    id: "ev-9",
    source: "factory://linkrot-patrol",
    type: "factory.gate.evaluated",
    subject: "GH-37",
    time: "2026-12-11T16:11:01.000Z",
    data: { stage: "verify", gateId: "holdouts", plugin: "holdout-suite", hiddenFromWorkers: true, passed: true, reason: "3/3 hidden holdout suites passed", metrics: { score: 1.0 } },
  },
  {
    specversion: "1.0",
    id: "ev-10",
    source: "factory://linkrot-patrol",
    type: "factory.deploy.completed",
    subject: "GH-37",
    time: "2026-12-11T16:11:04.000Z",
    data: { stage: "open-pr", releaseId: "PR-38", environment: "github", summary: "Opened & squash-merged PR #38" },
  },
  {
    specversion: "1.0",
    id: "ev-11",
    source: "factory://linkrot-patrol",
    type: "factory.issue.completed",
    subject: "GH-37",
    time: "2026-12-11T16:11:05.000Z",
    data: { issueId: "GH-37", attempts: 2, tokensUsed: 22600, costUsd: 0.142, reason: "Merged PR #38" },
  },
]
  .map((e) => JSON.stringify(e))
  .join("\n");

function isValidCloudEvent(val: unknown): val is FactoryCloudEvent {
  return (
    val !== null &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    typeof (val as Record<string, unknown>).type === "string"
  );
}

function parseTraceInput(text: string): { events: FactoryCloudEvent[]; format: string; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { events: [], format: "empty" };

  // Try single JSON document (OTLP traces.otlp.json or JSON array of CloudEvents)
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown> | unknown[];
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(isValidCloudEvent);
        if (valid.length === 0 && parsed.length > 0) {
          return { events: [], format: "json", error: "JSON array contains no valid CloudEvent objects (expected objects with string `type`)." };
        }
        return { events: valid, format: "CloudEvents JSON array" };
      }
      if (Array.isArray(parsed.resourceSpans)) {
        const synthesized: FactoryCloudEvent[] = [];
        for (const rs of parsed.resourceSpans as Array<Record<string, unknown>>) {
          const scopeSpans = (rs.scopeSpans as Array<Record<string, unknown>>) ?? [];
          for (const ss of scopeSpans) {
            const spans = (ss.spans as Array<Record<string, unknown>>) ?? [];
            for (const sp of spans) {
              const attrs: Record<string, unknown> = {};
              for (const a of (sp.attributes as Array<{ key: string; value?: Record<string, unknown> }>) ?? []) {
                const v = a.value;
                attrs[a.key] = v?.stringValue ?? v?.intValue ?? v?.doubleValue ?? v?.boolValue ?? v;
              }
              const ns = Number(sp.startTimeUnixNano ?? 0);
              synthesized.push({
                specversion: "1.0",
                id: String(sp.spanId ?? Math.random().toString(36).slice(2)),
                source: "otlp://imported",
                type: String(sp.name ?? "factory.span") as FactoryCloudEvent["type"],
                subject: typeof attrs["ffimpl.issue_id"] === "string" ? String(attrs["ffimpl.issue_id"]) : undefined,
                time: ns > 0 ? new Date(Math.floor(ns / 1_000_000)).toISOString() : new Date().toISOString(),
                datacontenttype: "application/json",
                data: attrs,
              });
            }
          }
        }
        return { events: synthesized, format: "OpenTelemetry (traces.otlp.json)" };
      }
    } catch {
      // fall through to NDJSON parsing
    }
  }

  // NDJSON `.factory/events.jsonl`
  const events: FactoryCloudEvent[] = [];
  const lines = trimmed.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isValidCloudEvent(parsed)) {
        return {
          events: [],
          format: "jsonl",
          error: `Line ${i + 1}: expected a CloudEvent JSON object with a string \`type\` field`,
        };
      }
      events.push(parsed);
    } catch (err) {
      return {
        events: [],
        format: "jsonl",
        error: `Line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { events, format: "CloudEvents NDJSON (.factory/events.jsonl)" };
}

function summarizeTraceEvent(ev: FactoryCloudEvent): { badge: string; tone: string; text: string } {
  const d = (ev.data ?? {}) as Record<string, unknown>;
  switch (ev.type) {
    case "factory.plan.created": {
      const stages = Array.isArray(d.stages) ? d.stages.map(String) : [];
      return { badge: "PLAN", tone: "info", text: `Pending: ${String(d.pendingCount ?? 0)} · Stages: ${stages.join(" → ")}` };
    }
    case "factory.issue.claimed":
      return { badge: "CLAIM", tone: "info", text: `${String(d.issueId ?? "")} — ${String(d.title ?? "")}` };
    case "factory.worker.invoked":
      return { badge: "WORKER", tone: "purple", text: `${String(d.workerId ?? "")} (${String(d["gen_ai.request.model"] ?? d.plugin ?? "")}) attempt ${String(d.attempt ?? 1)}` };
    case "factory.worker.progress":
      return { badge: "STEP", tone: "info", text: `${String(d.workerId ?? "")}: ${String(d.message ?? d.tool ?? d.kind ?? "progress")}` };
    case "factory.worker.completed":
      return { badge: "RESULT", tone: "purple", text: String(d.summary ?? "") };
    case "factory.gate.evaluated":
      return {
        badge: d.passed ? "PASS" : d.needsHuman ? "HUMAN" : "FAIL",
        tone: d.passed ? "green" : d.needsHuman ? "amber" : "red",
        text: `${String(d.gateId ?? "")}: ${String(d.reason ?? "")}`,
      };
    case "factory.retry.triggered":
      return { badge: "RETRY", tone: "amber", text: `${String(d.fromStage ?? "")} → ${String(d.toStage ?? "")} (retry ${String(d.retryCount ?? 1)}/${String(d.maxRetries ?? "?")})` };
    case "factory.deploy.completed":
      return { badge: "DEPLOY", tone: "green", text: `${String(d.releaseId ?? "")} — ${String(d.summary ?? d.environment ?? "")}` };
    case "factory.issue.completed":
      return { badge: "DONE", tone: "green", text: `${String(d.issueId ?? "")} in ${String(d.attempts ?? 1)} attempt(s)${d.reason ? ` (${String(d.reason)})` : ""}` };
    case "factory.issue.blocked":
      return { badge: "BLOCKED", tone: "red", text: `${String(d.issueId ?? "")}: ${String(d.reason ?? "")}` };
    default:
      return { badge: ev.type.replace(/^factory\./, "").slice(0, 10).toUpperCase(), tone: "muted", text: JSON.stringify(d).slice(0, 140) };
  }
}

export interface ToolsViewProps {
  initialTab?: ToolTab;
}

export function ToolsView({ initialTab = "converter" }: ToolsViewProps) {
  const [tab, setTab] = useState<ToolTab>(initialTab);

  // Converter, Validator & Multi-Target Exporter state
  const [yamlText, setYamlText] = useState<string>(SAMPLE_OFS_YAML);
  const [workerMd, setWorkerMd] = useState<string>(SAMPLE_OFS_WORKER_MD);
  const [scorerMd, setScorerMd] = useState<string>(SAMPLE_OFS_SCORER_MD);
  const [exportFormat, setExportFormat] = useState<"ffimpl" | ExportTarget>("ffimpl");
  const [copied, setCopied] = useState(false);

  // Trace Replay state
  const [traceText, setTraceText] = useState<string>(SAMPLE_TRACE_JSONL);
  const [selectedIssue, setSelectedIssue] = useState<string>("all");
  const [selectedEvIdx, setSelectedEvIdx] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const isOfs = useMemo(() => isOpenFactorySpecYaml(yamlText), [yamlText]);

  const compiled = useMemo((): {
    ok: true;
    source: "ofs" | "ffimpl";
    config: FactoryConfig;
    renderedYaml: string;
    warnings: string[];
  } | {
    ok: false;
    error: string;
  } => {
    try {
      if (isOfs) {
        const res = compileOpenFactorySpec({
          factoryYaml: yamlText,
          workers: workerMd.trim() ? { implement: { markdown: workerMd } } : undefined,
          scorers: scorerMd.trim() ? { quality: scorerMd } : undefined,
        });
        return {
          ok: true,
          source: "ofs",
          config: res.config,
          renderedYaml: renderCompiledFactoryYaml(res.config, [
            `Compiled from Open Factory Spec (${res.sourceSchemaVersion})`,
          ]),
          warnings: res.warnings,
        };
      }
      const parsed = parseFactoryYaml(yamlText);
      return {
        ok: true,
        source: "ffimpl",
        config: parsed.config,
        renderedYaml: renderCompiledFactoryYaml(parsed.config),
        warnings: [],
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [yamlText, workerMd, scorerMd, isOfs]);

  const graph = useMemo(
    () => (compiled.ok ? buildFactoryGraph(compiled.config) : null),
    [compiled]
  );

  const parsedTrace = useMemo(() => parseTraceInput(traceText), [traceText]);

  const traceStats = useMemo(() => {
    const issueIds = new Set<string>();
    let retries = 0;
    let gatePass = 0;
    let gateFail = 0;
    let totalCost = 0;
    let totalTokens = 0;

    for (const ev of parsedTrace.events) {
      const d = (ev.data ?? {}) as Record<string, unknown>;
      const subj = ev.subject ?? (typeof d.issueId === "string" ? d.issueId : undefined);
      if (subj) issueIds.add(subj);
      if (ev.type === "factory.retry.triggered") retries += 1;
      if (ev.type === "factory.gate.evaluated") {
        if (d.passed) gatePass += 1;
        else gateFail += 1;
      }
      if (ev.type === "factory.issue.completed" || ev.type === "factory.issue.blocked") {
        if (typeof d.costUsd === "number") totalCost += d.costUsd;
        if (typeof d.tokensUsed === "number") totalTokens += d.tokensUsed;
      }
    }
    return {
      issues: [...issueIds],
      retries,
      gatePass,
      gateFail,
      totalCost,
      totalTokens,
    };
  }, [parsedTrace.events]);

  const visibleTraceEvents = useMemo(() => {
    if (selectedIssue === "all") return parsedTrace.events;
    return parsedTrace.events.filter((ev) => {
      const d = (ev.data ?? {}) as Record<string, unknown>;
      return ev.subject === selectedIssue || d.issueId === selectedIssue;
    });
  }, [parsedTrace.events, selectedIssue]);

  const exportedOutput = useMemo(() => {
    if (!compiled.ok) return null;
    if (exportFormat === "ffimpl") {
      return {
        filename: "factory.yml",
        content: compiled.renderedYaml,
        notes: [] as string[],
      };
    }
    const res = exportFactoryTarget(compiled.config, exportFormat);
    return {
      filename: res.suggestedFilename.split("/").pop() ?? res.suggestedFilename,
      content: res.content,
      notes: res.notes,
    };
  }, [compiled, exportFormat]);

  const handleCopy = async () => {
    if (!exportedOutput) return;
    await navigator.clipboard?.writeText(exportedOutput.content).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownload = () => {
    if (!exportedOutput) return;
    const blob = new Blob([exportedOutput.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = exportedOutput.filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleTraceFile = async (file: File) => {
    const content = await file.text();
    setTraceText(content);
    setSelectedIssue("all");
    setSelectedEvIdx(null);
  };

  return (
    <article className="doc-page">
      <div className="doc-shell" style={{ maxWidth: 1220 }}>
        <header className="doc-header">
          <div className="doc-meta">IN-BROWSER WORKBENCH · ZERO BACKEND</div>
          <h2>Factory Validator, Multi-Target Exporter &amp; Control Plane UI</h2>
          <p className="doc-intro">
            Powered live by <code>@ffimpl/core</code> right in your browser. Validate native{" "}
            <code>factory.yml</code> configs, compile Warp Open Factory Spec (<code>factory.yaml</code>)
            repositories into deterministic <code>ffimpl</code> IR, transpile to{" "}
            <code>GitHub Actions</code> / <code>Docker Compose</code> / <code>Temporal</code> /{" "}
            <code>Cloudflare Workflows</code>, replay real <code>.factory/events.jsonl</code> /{" "}
            <code>traces.otlp.json</code> runs, or click through interactive preview screens of the{" "}
            <code>ffimpl ui</code> / <code>ffimpl serve</code> Control Plane.
          </p>

          <div className="tools-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "converter"}
              className={`tools-tab-btn ${tab === "converter" ? "active" : ""}`}
              onClick={() => setTab("converter")}
            >
              Validator, OFS Converter &amp; Exporter
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "trace"}
              className={`tools-tab-btn ${tab === "trace" ? "active" : ""}`}
              onClick={() => setTab("trace")}
            >
              Trace Replay Viewer ({parsedTrace.events.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "preview"}
              className={`tools-tab-btn ${tab === "preview" ? "active" : ""}`}
              onClick={() => setTab("preview")}
            >
              Control Plane UI Preview
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "readiness"}
              className={`tools-tab-btn ${tab === "readiness" ? "active" : ""}`}
              onClick={() => setTab("readiness")}
            >
              Agent Readiness Scorer
            </button>
          </div>
        </header>

        {tab === "converter" && (
          <div className="tools-grid">
            <section className="tools-card">
              <div className="tools-card-head">
                <span>Input Spec (`factory.yml` or OFS `factory.yaml`)</span>
                <div className="tools-btn-row">
                  <button
                    type="button"
                    className="tools-mini-btn"
                    onClick={() => {
                      setYamlText(SAMPLE_OFS_YAML);
                      setWorkerMd(SAMPLE_OFS_WORKER_MD);
                      setScorerMd(SAMPLE_OFS_SCORER_MD);
                    }}
                  >
                    Load OFS Sample
                  </button>
                  <button
                    type="button"
                    className="tools-mini-btn"
                    onClick={() => setYamlText(SAMPLE_NATIVE_YAML)}
                  >
                    Load Native Sample
                  </button>
                </div>
              </div>
              <textarea
                className="tools-textarea"
                value={yamlText}
                onChange={(e) => setYamlText(e.target.value)}
                spellCheck={false}
                rows={18}
              />

              {isOfs && (
                <div className="tools-ofs-extras">
                  <label className="tools-sublabel">
                    Optional OFS `workers/implement/worker.md`
                    <textarea
                      className="tools-textarea small"
                      value={workerMd}
                      onChange={(e) => setWorkerMd(e.target.value)}
                      spellCheck={false}
                      rows={5}
                    />
                  </label>
                  <label className="tools-sublabel">
                    Optional OFS `scorers/quality/scorer.md`
                    <textarea
                      className="tools-textarea small"
                      value={scorerMd}
                      onChange={(e) => setScorerMd(e.target.value)}
                      spellCheck={false}
                      rows={6}
                    />
                  </label>
                </div>
              )}
            </section>

            <section className="tools-card">
              <div className="tools-card-head">
                <span>
                  {compiled.ok
                    ? compiled.source === "ofs"
                      ? "Compiled Open Factory Spec → ffimpl/v1alpha1"
                      : "Valid Native ffimpl/v1alpha1"
                    : "Validation Error"}
                </span>
                {compiled.ok && exportedOutput && (
                  <div className="tools-btn-row">
                    <button type="button" className="tools-mini-btn" onClick={handleCopy}>
                      {copied ? "✓ Copied" : "Copy Output"}
                    </button>
                    <button type="button" className="tools-mini-btn" onClick={handleDownload}>
                      ↓ Download {exportedOutput.filename}
                    </button>
                  </div>
                )}
              </div>

              {!compiled.ok ? (
                <pre className="tools-error">{compiled.error}</pre>
              ) : (
                <div className="tools-output-stack">
                  {graph && (
                    <div className="tools-graph-box">
                      <TopologyGraph graph={graph} />
                    </div>
                  )}

                  <div className="tools-btn-row" role="group" aria-label="Export target format">
                    {(
                      [
                        ["ffimpl", "factory.yml"],
                        ["github-actions", "GitHub Actions"],
                        ["compose", "Docker Compose"],
                        ["temporal", "Temporal TS"],
                        ["cloudflare-workflows", "CF Workflows"],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className={`tools-mini-btn ${exportFormat === id ? "active" : ""}`}
                        onClick={() => setExportFormat(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {(compiled.warnings.length > 0 || (exportedOutput?.notes.length ?? 0) > 0) && (
                    <div className="tools-warnings">
                      <div className="tools-warn-title">
                        Notes ({compiled.warnings.length + (exportedOutput?.notes.length ?? 0)})
                      </div>
                      <ul>
                        {[...compiled.warnings, ...(exportedOutput?.notes ?? [])].map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <pre className="tools-code">{exportedOutput?.content ?? compiled.renderedYaml}</pre>
                </div>
              )}
            </section>
          </div>
        )}

        {tab === "trace" && (
          <div className="tools-trace-stack">
            <div
              className={`tools-dropzone ${dragOver ? "drag-over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void handleTraceFile(file);
              }}
            >
              <div>
                <strong>Drop `.factory/events.jsonl` or `.factory/traces.otlp.json` here</strong>
                <span className="tools-muted">
                  {" "}
                  — parsed 100% locally in your browser ({parsedTrace.format})
                </span>
              </div>
              <div className="tools-btn-row">
                <label className="tools-mini-btn" style={{ cursor: "pointer" }}>
                  Choose File
                  <input
                    type="file"
                    accept=".jsonl,.json"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleTraceFile(f);
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="tools-mini-btn"
                  onClick={() => {
                    setTraceText(SAMPLE_TRACE_JSONL);
                    setSelectedIssue("all");
                    setSelectedEvIdx(null);
                  }}
                >
                  Load L5 Sample Trace
                </button>
              </div>
            </div>

            {parsedTrace.error ? (
              <pre className="tools-error">{parsedTrace.error}</pre>
            ) : (
              <>
                <div className="tools-kpi-bar">
                  <span>
                    Events <strong>{parsedTrace.events.length}</strong>
                  </span>
                  <span>
                    Issues <strong>{traceStats.issues.length}</strong>
                  </span>
                  <span>
                    Gates{" "}
                    <strong>
                      {traceStats.gatePass} pass / {traceStats.gateFail} fail
                    </strong>
                  </span>
                  <span>
                    Retries <strong>{traceStats.retries}</strong>
                  </span>
                  <span>
                    Tokens <strong>{traceStats.totalTokens.toLocaleString()}</strong>
                  </span>
                  <span>
                    Cost <strong>${traceStats.totalCost.toFixed(4)}</strong>
                  </span>
                </div>

                <div className="tools-issue-pills">
                  <button
                    type="button"
                    className={`tools-mini-btn ${selectedIssue === "all" ? "active" : ""}`}
                    onClick={() => {
                      setSelectedIssue("all");
                      setSelectedEvIdx(null);
                    }}
                  >
                    All Events ({parsedTrace.events.length})
                  </button>
                  {traceStats.issues.map((id) => (
                    <button
                      key={id}
                      type="button"
                      className={`tools-mini-btn ${selectedIssue === id ? "active" : ""}`}
                      onClick={() => {
                        setSelectedIssue(id);
                        setSelectedEvIdx(null);
                      }}
                    >
                      {id}
                    </button>
                  ))}
                </div>

                <div className="tools-card">
                  <div className="tools-card-head">
                    <span>
                      Timeline ({visibleTraceEvents.length} event{visibleTraceEvents.length === 1 ? "" : "s"})
                    </span>
                    <span className="tools-muted">Click any row to inspect raw CloudEvent payload</span>
                  </div>
                  <div className="tools-trace-list">
                    {visibleTraceEvents.map((ev, idx) => {
                      const s = summarizeTraceEvent(ev);
                      const d = (ev.data ?? {}) as Record<string, unknown>;
                      const ts = ev.time ? new Date(ev.time).toLocaleTimeString() : "";
                      return (
                        <div
                          key={`${ev.id}-${idx}`}
                          className={`tools-trace-row ${selectedEvIdx === idx ? "selected" : ""}`}
                          onClick={() => setSelectedEvIdx(selectedEvIdx === idx ? null : idx)}
                        >
                          <span className="tools-trace-time">{ts}</span>
                          <span className={`tools-badge ${s.tone}`}>{s.badge}</span>
                          <div className="tools-trace-msg">
                            <div>
                              {ev.subject && <code className="tools-subj">{ev.subject}</code>} {s.text}
                            </div>
                            {Boolean(d.details) && (
                              <div className="tools-trace-sub">{String(d.details).slice(0, 260)}</div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {selectedEvIdx !== null && visibleTraceEvents[selectedEvIdx] && (
                    <pre className="tools-code" style={{ margin: "10px 14px 14px" }}>
                      {JSON.stringify(visibleTraceEvents[selectedEvIdx], null, 2)}
                    </pre>
                  )}
                </div>
              </>
            )}
          </div>
        )}
        {tab === "preview" && <ControlPlanePreview />}

        {tab === "readiness" && <ReadinessScorer />}
      </div>
    </article>
  );
}
