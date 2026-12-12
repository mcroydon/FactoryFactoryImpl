import { randomBytes } from "node:crypto";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  buildFactoryGraph,
  computeRollingSpendUsd,
  countRecentConsecutiveFailures,
  FactoryCloudEvent,
  FactoryConfig,
  FactoryEngine,
  PluginRegistry,
  resolveUnmetDependencies,
  StateStore,
} from "@ffimpl/core";
import { createLiveRunRecorder, sanitizeArtifactId, SavedIssueArtifact } from "./observability.js";

export interface FactoryUiServerOptions {
  config: FactoryConfig;
  baseDir: string;
  registry: PluginRegistry;
  stateStore: StateStore;
  stateBackend: "file" | "sqlite";
  stateLocation: string;
  host?: string;
  port?: number;
}

export interface FactoryUiServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

async function readEventsJsonl(eventsPath: string, limit = 300): Promise<FactoryCloudEvent[]> {
  try {
    const raw = await fs.readFile(eventsPath, "utf8");
    const lines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const tail = lines.slice(-limit);
    const events: FactoryCloudEvent[] = [];
    for (const line of tail) {
      try {
        events.push(JSON.parse(line) as FactoryCloudEvent);
      } catch {
        // skip incomplete trailing line during concurrent write
      }
    }
    return events;
  } catch {
    return [];
  }
}

async function listSavedRuns(runsDir: string): Promise<Array<{ id: string; size: number; updatedAt: string }>> {
  try {
    const entries = await fs.readdir(runsDir, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e) => e.name)
      .sort()
      .reverse()
      .slice(0, 30);
    const out: Array<{ id: string; size: number; updatedAt: string }> = [];
    for (const f of files) {
      const st = await fs.stat(path.join(runsDir, f)).catch(() => null);
      if (st) {
        out.push({
          id: f.replace(/\.jsonl$/, ""),
          size: st.size,
          updatedAt: st.mtime.toISOString(),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk: Buffer | string) => {
      raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (raw.length > 100_000) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
}

async function readScoutSourcesForUi(baseDir: string, sources: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of sources) {
    try {
      const full = path.resolve(baseDir, rel);
      const r = path.relative(baseDir, full);
      if (r.startsWith("..") || path.isAbsolute(r)) continue;
      out[rel] = (await fs.readFile(full, "utf8")).slice(0, 6000);
    } catch {
      // optional source file may not exist yet
    }
  }
  return out;
}

async function fileFingerprint(filePath: string): Promise<string> {
  try {
    const st = await fs.stat(filePath);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function renderInspectorHtml(factoryName: string, csrfToken: string, actionsEnabled: boolean): string {
  const safeName = factoryName.replace(/[<>&"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c] ?? c
  );

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} — ffimpl Live Inspector</title>
  <style>
    :root {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #162032;
      --border: #1e293b;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --green: #4ade80;
      --amber: #fbbf24;
      --red: #f87171;
      --purple: #c084fc;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      flex-wrap: wrap;
      padding: 12px 20px;
      background: #070c17;
      border-bottom: 1px solid var(--border);
    }
    .title-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .title-wrap h1 { margin: 0; font-size: 15px; letter-spacing: -0.01em; }
    .tag {
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
    }
    .tag.live { border-color: #166534; background: #052e16; color: var(--green); }
    .tag.warn { border-color: #92400e; background: #451a03; color: #fde68a; }
    .tag.err { border-color: #991b1b; background: #450a0a; color: #fecaca; }
    .metrics {
      display: flex;
      gap: 14px;
      flex-wrap: wrap;
      align-items: center;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }
    .metrics strong { color: var(--text); }
    .actions-bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    main {
      max-width: 1400px;
      margin: 0 auto;
      padding: 16px 20px 36px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 9px 14px;
      background: #0d1526;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
      font-size: 12.5px;
    }
    .panel-body { padding: 12px 14px; }
    .btn {
      font-family: var(--mono);
      font-size: 11px;
      padding: 4px 10px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      cursor: pointer;
    }
    .btn:hover:not(:disabled) { border-color: var(--accent); color: #f8fafc; }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn.primary { border-color: #0369a1; background: #0c2338; color: #7dd3fc; }
    .btn.approve { border-color: #166534; background: #052e16; color: var(--green); padding: 2px 7px; }
    select {
      font-family: var(--mono);
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    .svg-wrap { overflow-x: auto; padding: 4px 0; }
    .grid {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 16px;
    }
    @media (max-width: 980px) { .grid { grid-template-columns: 1fr; } }
    .event-list {
      max-height: 440px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .ev-row {
      display: grid;
      grid-template-columns: 68px 86px 1fr;
      gap: 8px;
      align-items: baseline;
      padding: 5px 8px;
      border-radius: 5px;
      border: 1px solid transparent;
      cursor: pointer;
    }
    .ev-row:hover { background: var(--surface-2); }
    .ev-row.selected { background: var(--surface-2); border-color: var(--border); }
    .ev-time { color: #64748b; font-size: 10.5px; }
    .badge {
      display: inline-block;
      text-align: center;
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .badge.green { border-color: #166534; background: #052e16; color: var(--green); }
    .badge.amber { border-color: #92400e; background: #451a03; color: #fde68a; }
    .badge.red { border-color: #991b1b; background: #450a0a; color: #fecaca; }
    .badge.info { border-color: #075985; background: #082f49; color: #7dd3fc; }
    .badge.purple { border-color: #6b21a8; background: #3b0764; color: #e9d5ff; }
    .ev-detail, .action-out {
      margin-top: 10px;
      padding: 10px;
      background: #070c17;
      border: 1px solid var(--border);
      border-radius: 6px;
      font-family: var(--mono);
      font-size: 11px;
      color: #cbd5e1;
      overflow-x: auto;
      max-height: 220px;
      white-space: pre-wrap;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #151f32; vertical-align: top; }
    th { font-family: var(--mono); font-size: 10.5px; color: var(--muted); text-transform: uppercase; }
    td.mono { font-family: var(--mono); font-size: 11.5px; }
    tr.clickable { cursor: pointer; }
    tr.clickable:hover { background: var(--surface-2); }
    .muted { color: var(--muted); }
    .stack { display: flex; flex-direction: column; gap: 16px; }
    .drawer { border-color: #075985; }
    .timeline-item {
      border-left: 2px solid var(--border);
      padding: 6px 0 6px 12px;
      margin-left: 6px;
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .timeline-item.pass { border-left-color: var(--green); }
    .timeline-item.fail { border-left-color: var(--red); }
    .timeline-item.warn { border-left-color: var(--amber); }
    .timeline-meta { color: var(--muted); font-size: 11px; margin-top: 2px; white-space: pre-wrap; }
    .link-btn {
      background: none; border: none; padding: 0; color: var(--accent);
      font-family: var(--mono); font-size: 11.5px; cursor: pointer; text-decoration: underline;
    }
  </style>
</head>
<body>
  <header>
    <div class="title-wrap">
      <h1 id="factory-name">${safeName}</h1>
      <span class="tag" id="backend-tag">state: ...</span>
      <span class="tag live" id="conn-tag">SSE connecting</span>
    </div>
    <div class="metrics" id="metrics-bar">Loading snapshot...</div>
    ${
      actionsEnabled
        ? `<div class="actions-bar">
      <button type="button" class="btn primary" id="btn-probe">Run Probes</button>
      <button type="button" class="btn primary" id="btn-scout">Scout (Dry-Run)</button>
      <button type="button" class="btn" id="btn-scout-propose">Scout (Propose)</button>
    </div>`
        : `<span class="tag">read-only (non-loopback)</span>`
    }
  </header>
  <main>
    <section class="panel" id="action-banner" style="display:none">
      <div class="panel-head">
        <span id="action-title">Action Output</span>
        <button type="button" class="btn" id="close-action">Dismiss</button>
      </div>
      <div class="panel-body">
        <pre class="action-out" id="action-out" style="margin:0"></pre>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <span>Blueprint Topology (Live SVG)</span>
        <span class="muted" id="topology-meta"></span>
      </div>
      <div class="panel-body">
        <div class="svg-wrap" id="topology-svg"></div>
      </div>
    </section>

    <section class="panel drawer" id="issue-drawer" style="display:none">
      <div class="panel-head">
        <span id="drawer-title">Issue Drill-Down</span>
        <div class="actions-bar">
          <span class="muted" id="drawer-meta" style="font-family:var(--mono);font-size:11px"></span>
          <button type="button" class="btn" id="close-drawer">Close</button>
        </div>
      </div>
      <div class="panel-body" id="drawer-body"></div>
    </section>

    <div class="grid">
      <section class="panel">
        <div class="panel-head">
          <span>CloudEvents (<span id="event-count">0</span>)</span>
          <div class="actions-bar">
            <select id="run-selector" title="Select live tail or archived run">
              <option value="live">Live tail (.factory/events.jsonl)</option>
            </select>
          </div>
        </div>
        <div class="panel-body">
          <div class="event-list" id="event-list"></div>
          <pre class="ev-detail" id="ev-detail" style="display:none"></pre>
        </div>
      </section>

      <div class="stack">
        <section class="panel">
          <div class="panel-head">
            <span>Backlog Queue</span>
            <button type="button" class="btn" id="refresh-backlog">Refresh Backlog</button>
          </div>
          <div class="panel-body" id="backlog-body">
            <span class="muted">Click "Refresh Backlog" to query configured backlog plugin.</span>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <span>Recent Run History <span class="muted" style="font-weight:400">(click issue to inspect)</span></span>
            <span class="muted" id="leases-meta"></span>
          </div>
          <div class="panel-body" id="history-body">
            <span class="muted">No outcomes recorded yet.</span>
          </div>
        </section>

        <section class="panel" id="bench-panel" style="display:none">
          <div class="panel-head">
            <span>Benchmark Scorecards</span>
            <span class="muted" id="bench-meta"></span>
          </div>
          <div class="panel-body" id="bench-body"></div>
        </section>
      </div>
    </div>
  </main>

  <script>
    const CSRF_TOKEN = ${JSON.stringify(csrfToken)};
    const ACTIONS_ENABLED = ${actionsEnabled ? "true" : "false"};
    let latestSnapshot = null;
    let selectedRunId = "live";
    let archivedRunEvents = null;
    let selectedIdx = null;

    function esc(v) {
      return String(v ?? "").replace(/[<>&"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
    }

    function fmtBadge(ev) {
      const d = ev.data || {};
      switch (ev.type) {
        case "factory.issue.claimed": return { label: "CLAIM", cls: "info", text: (d.issueId || "") + " " + (d.title || "") };
        case "factory.issue.deferred": return { label: "DEFERRED", cls: "amber", text: (d.issueId || "") + " waiting on " + (d.waitingOn || []).join(", ") };
        case "factory.stage.started": return { label: "STAGE", cls: "info", text: (d.stage || "") + " (attempt " + (d.attempt || 1) + ")" };
        case "factory.stage.completed": return { label: d.passed ? "STAGE OK" : "RETRY", cls: d.passed ? "green" : "amber", text: (d.stage || "") + (d.reason ? ": " + d.reason : "") };
        case "factory.worker.invoked": return { label: "WORKER", cls: "purple", text: (d.workerId || "") + " (" + (d["gen_ai.request.model"] || d.plugin || "") + ") attempt " + (d.attempt || 1) };
        case "factory.worker.progress": return { label: "STEP", cls: "info", text: (d.tool || d.kind || "progress") + ": " + (d.message || "") };
        case "factory.worker.completed": return { label: "RESULT", cls: "purple", text: d.summary || "" };
        case "factory.gate.evaluated": return { label: d.passed ? "PASS" : d.needsHuman ? "HUMAN" : "FAIL", cls: d.passed ? "green" : d.needsHuman ? "amber" : "red", text: (d.gateId || "") + ": " + (d.reason || "") };
        case "factory.retry.triggered": return { label: "RETRY", cls: "amber", text: (d.fromStage || "") + " -> " + (d.toStage || "") + " (#" + (d.retryCount || 1) + ")" };
        case "factory.merge.completed": return { label: d.merged ? "MERGED" : "MERGE", cls: d.merged ? "green" : "amber", text: d.summary || d.ref || "" };
        case "factory.merge.skipped": return { label: "REVIEW", cls: "amber", text: (d.issueId || "") + ": " + (d.reason || "") };
        case "factory.post_merge.completed": return { label: d.healthy ? "MAIN OK" : "MAIN FAIL", cls: d.healthy ? "green" : "red", text: d.healthy ? "Post-merge healthy" : "Post-merge failed" };
        case "factory.probe.evaluated": return { label: d.healthy ? "HEALTHY" : "PROBE", cls: d.healthy ? "green" : "red", text: (d.probeId || "") + ": " + (d.summary || "") };
        case "factory.scout.started": return { label: "SCOUT", cls: "info", text: "Scouting (" + (d.mode || "propose") + ")" };
        case "factory.scout.completed": return { label: "PROPOSED", cls: "green", text: "Proposed " + (d.proposedCount || 0) + " issue(s)" };
        case "factory.scout.skipped": return { label: "SCOUT", cls: "", text: d.reason || "Skipped" };
        case "factory.budget.halted": return { label: "HALTED", cls: "red", text: d.reason || "Circuit breaker tripped" };
        case "factory.deploy.completed": return { label: "DEPLOY", cls: "green", text: (d.releaseId || "") + " -> " + (d.environment || "") };
        case "factory.issue.completed": return { label: "DONE", cls: "green", text: (d.issueId || "") + " in " + (d.attempts || 1) + " attempt(s)" };
        case "factory.issue.blocked": return { label: "BLOCKED", cls: "red", text: (d.issueId || "") + ": " + (d.reason || "") };
        default: return { label: ev.type.replace("factory.", "").slice(0, 10).toUpperCase(), cls: "", text: JSON.stringify(d).slice(0, 140) };
      }
    }

    function computeStageStatuses(events) {
      const statusByNode = {};
      const retriesByStage = {};
      let activeNode = null;
      for (const ev of (events || [])) {
        const d = ev.data || {};
        if (ev.type === "factory.stage.started" && d.stage) {
          activeNode = "stage:" + d.stage;
          statusByNode[activeNode] = "active";
        } else if (ev.type === "factory.stage.completed" && d.stage) {
          const nid = "stage:" + d.stage;
          statusByNode[nid] = d.passed ? "pass" : "fail";
          if (activeNode === nid) activeNode = null;
        } else if (ev.type === "factory.gate.evaluated" && d.stage && d.needsHuman) {
          statusByNode["stage:" + d.stage] = "human";
        } else if (ev.type === "factory.retry.triggered" && d.fromStage) {
          retriesByStage[d.fromStage] = (retriesByStage[d.fromStage] || 0) + 1;
        }
      }
      return { statusByNode, retriesByStage, activeNode };
    }

    function renderBlueprintSvg(graph, events, postMergeStages) {
      const nodes = (graph && graph.nodes) || [];
      const edges = (graph && graph.edges) || [];
      if (nodes.length === 0) return '<span class="muted">No topology nodes.</span>';
      const { statusByNode, retriesByStage } = computeStageStatuses(events);

      const boxW = 148, boxH = 52, gap = 36, padX = 16, padY = 20;
      const retryEdges = edges.filter(e => e.kind === "retry" || e.kind === "on_fail");
      const hasRetries = retryEdges.length > 0;
      const pmCount = (postMergeStages || []).length;
      const width = Math.max(640, padX * 2 + nodes.length * boxW + Math.max(0, nodes.length - 1) * gap);
      const height = padY + boxH + (hasRetries ? 56 : 20) + (pmCount > 0 ? 44 : 0);

      const pos = {};
      nodes.forEach((n, i) => {
        pos[n.id] = { x: padX + i * (boxW + gap), y: padY };
      });

      const strokeFor = (id) => {
        const st = statusByNode[id];
        if (st === "active") return "#38bdf8";
        if (st === "pass") return "#4ade80";
        if (st === "fail") return "#f87171";
        if (st === "human") return "#fbbf24";
        return "#334155";
      };
      const fillFor = (id) => {
        const st = statusByNode[id];
        if (st === "active") return "#0c2338";
        if (st === "pass") return "#062517";
        if (st === "fail") return "#2b0f14";
        if (st === "human") return "#2b1d07";
        return "#0b1120";
      };

      let svg = '<svg width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" xmlns="http://www.w3.org/2000/svg">';
      svg += '<defs>' +
        '<marker id="arr-flow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,1 L9,5 L0,9 z" fill="#475569"/></marker>' +
        '<marker id="arr-retry" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,1 L9,5 L0,9 z" fill="#fbbf24"/></marker>' +
        '</defs>';

      // Forward arrows between consecutive nodes
      for (let i = 0; i < nodes.length - 1; i++) {
        const a = pos[nodes[i].id], b = pos[nodes[i + 1].id];
        svg += '<line x1="' + (a.x + boxW) + '" y1="' + (a.y + boxH / 2) + '" x2="' + (b.x - 4) + '" y2="' + (b.y + boxH / 2) + '" stroke="#475569" stroke-width="1.5" marker-end="url(#arr-flow)"/>';
      }

      // Retry back-edges
      retryEdges.forEach((e, idx) => {
        const from = pos[e.from], to = pos[e.to];
        if (!from || !to) return;
        const x1 = from.x + boxW / 2, y1 = from.y + boxH;
        const x2 = to.x + boxW / 2, y2 = to.y + boxH;
        const dip = y1 + 32 + idx * 14;
        const stageName = String(e.from || "").replace(/^stage:/, "");
        const count = retriesByStage[stageName] || 0;
        const lbl = (e.label || "on_fail") + (count > 0 ? " (" + count + "x)" : "");
        svg += '<path d="M' + x1 + ',' + y1 + ' C' + x1 + ',' + dip + ' ' + x2 + ',' + dip + ' ' + x2 + ',' + (y2 + 4) + '" fill="none" stroke="#fbbf24" stroke-width="1.4" stroke-dasharray="4 3" marker-end="url(#arr-retry)"/>';
        svg += '<text x="' + ((x1 + x2) / 2) + '" y="' + (dip + 2) + '" text-anchor="middle" fill="#fde68a" font-size="10" font-family="ui-monospace,monospace">' + esc(lbl) + '</text>';
      });

      // Stage boxes
      nodes.forEach((n) => {
        const p = pos[n.id];
        const st = statusByNode[n.id];
        svg += '<g>';
        svg += '<rect x="' + p.x + '" y="' + p.y + '" width="' + boxW + '" height="' + boxH + '" rx="6" fill="' + fillFor(n.id) + '" stroke="' + strokeFor(n.id) + '" stroke-width="' + (st === "active" ? "2" : "1.2") + '"/>';
        svg += '<text x="' + (p.x + 10) + '" y="' + (p.y + 18) + '" fill="#94a3b8" font-size="9.5" font-family="ui-monospace,monospace">' + esc(String(n.kind || "").toUpperCase()) + (st ? " · " + st.toUpperCase() : "") + '</text>';
        svg += '<text x="' + (p.x + 10) + '" y="' + (p.y + 36) + '" fill="#e2e8f0" font-size="12" font-weight="600" font-family="ui-monospace,monospace">' + esc(String(n.label || "").slice(0, 17)) + '</text>';
        svg += '</g>';
      });

      // Post-merge strip
      if (pmCount > 0) {
        const pmY = height - 30;
        svg += '<text x="' + padX + '" y="' + (pmY + 14) + '" fill="#94a3b8" font-size="10.5" font-family="ui-monospace,monospace">post_merge: ' + esc(postMergeStages.join(" -> ")) + '</text>';
      }

      svg += '</svg>';
      return svg;
    }

    function showActionOutput(title, obj) {
      document.getElementById("action-banner").style.display = "block";
      document.getElementById("action-title").textContent = title;
      document.getElementById("action-out").textContent = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
    }

    async function openIssueDrawer(issueId) {
      const drawer = document.getElementById("issue-drawer");
      const titleEl = document.getElementById("drawer-title");
      const metaEl = document.getElementById("drawer-meta");
      const bodyEl = document.getElementById("drawer-body");
      drawer.style.display = "block";
      titleEl.textContent = "Issue Drill-Down: " + issueId;
      metaEl.textContent = "Loading...";
      bodyEl.innerHTML = '<span class="muted">Loading saved artifact & CloudEvents...</span>';

      try {
        const res = await fetch("/api/issue/" + encodeURIComponent(issueId));
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        const parts = [];
        if (data.finalStatus) parts.push("status=" + data.finalStatus);
        if (data.attempts) parts.push("attempts=" + data.attempts);
        if (typeof data.costUsd === "number") parts.push("cost=$" + data.costUsd.toFixed(4));
        if (data.commitSha) parts.push("sha=" + String(data.commitSha).slice(0, 8));
        if (data.runId) parts.push("run=" + data.runId);
        metaEl.textContent = parts.join(" · ");

        const evs = data.events || [];
        let html = "";
        if (data.title) {
          html += '<div style="margin-bottom:8px;font-weight:600">' + esc(data.title) + '</div>';
        }
        if (data.reason) {
          html += '<div class="muted" style="margin-bottom:10px;font-family:var(--mono);font-size:11.5px">' + esc(data.reason) + '</div>';
        }
        if (evs.length === 0) {
          html += '<span class="muted">No detailed CloudEvents archived for this issue yet.</span>';
        } else {
          html += evs.map(ev => {
            const b = fmtBadge(ev);
            const d = ev.data || {};
            const cls = b.cls === "green" ? "pass" : b.cls === "red" ? "fail" : b.cls === "amber" ? "warn" : "";
            const t = ev.time ? new Date(ev.time).toLocaleTimeString() : "";
            const extras = [];
            if (d.details) extras.push(String(d.details).slice(0, 600));
            if (d.metrics) extras.push("metrics: " + JSON.stringify(d.metrics));
            return '<div class="timeline-item ' + cls + '">' +
              '<span class="ev-time">' + esc(t) + '</span> ' +
              '<span class="badge ' + b.cls + '">' + esc(b.label) + '</span> ' +
              '<span>' + esc(b.text) + '</span>' +
              (extras.length ? '<div class="timeline-meta">' + esc(extras.join("\\n")) + '</div>' : '') +
              '</div>';
          }).join("");
        }
        bodyEl.innerHTML = html;
      } catch (err) {
        metaEl.textContent = "error";
        bodyEl.innerHTML = '<span style="color:var(--red)">' + esc(err.message || err) + '</span>';
      }
    }

    async function approveIssue(issueId) {
      if (!ACTIONS_ENABLED) return;
      try {
        const res = await fetch("/api/approve", {
          method: "POST",
          headers: { "content-type": "application/json", "x-ffimpl-csrf": CSRF_TOKEN },
          body: JSON.stringify({ issueId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        showActionOutput("Approved " + issueId, data);
      } catch (err) {
        showActionOutput("Approve Failed", err.message || String(err));
      }
    }

    function renderSnapshot(snap) {
      latestSnapshot = snap;
      document.getElementById("factory-name").textContent = snap.factoryName;
      document.getElementById("backend-tag").textContent = "state: " + snap.stateBackend;

      const cap = snap.budgets && snap.budgets.max_cost_usd_per_day ? "/$" + Number(snap.budgets.max_cost_usd_per_day).toFixed(2) : "";
      const activeLeases = Object.values((snap.state && snap.state.leases) || {}).filter(l => Date.parse(l.expiresAt) > Date.now()).length;
      document.getElementById("metrics-bar").innerHTML =
        '<span>24h spend <strong>$' + Number(snap.spend24h || 0).toFixed(4) + cap + '</strong></span>' +
        '<span>total <strong>$' + Number((snap.state && snap.state.totals && snap.state.totals.costUsd) || 0).toFixed(4) + '</strong></span>' +
        '<span>processed <strong>' + ((snap.state && snap.state.totals && snap.state.totals.issuesProcessed) || 0) + '</strong></span>' +
        '<span>fail streak <strong>' + (snap.failStreak || 0) + '</strong></span>' +
        '<span>leases <strong>' + activeLeases + '</strong></span>';

      // Populate saved run selector without losing current selection
      const sel = document.getElementById("run-selector");
      const runs = snap.savedRuns || [];
      const currentVal = selectedRunId;
      sel.innerHTML = '<option value="live">Live tail (.factory/events.jsonl)</option>' +
        runs.map(r => '<option value="' + esc(r.id) + '">Run: ' + esc(r.id) + '</option>').join("");
      sel.value = runs.some(r => r.id === currentVal) ? currentVal : "live";

      const activeEvents = selectedRunId === "live" ? (snap.events || []) : (archivedRunEvents || []);
      document.getElementById("topology-svg").innerHTML = renderBlueprintSvg(
        snap.graph,
        activeEvents,
        snap.postMergeStages || []
      );

      const extras = [];
      if (snap.scoutEnabled) extras.push("scout enabled");
      if (runs.length) extras.push(runs.length + " archived run(s)");
      document.getElementById("topology-meta").textContent = extras.join(" · ");

      const events = activeEvents.slice().reverse();
      document.getElementById("event-count").textContent = String(events.length);
      const listEl = document.getElementById("event-list");
      listEl.innerHTML = events.length === 0
        ? '<span class="muted">No events recorded yet. Run \`ffimpl tick\` or \`ffimpl watch\`.</span>'
        : events.map((ev, idx) => {
            const b = fmtBadge(ev);
            const t = ev.time ? new Date(ev.time).toLocaleTimeString() : "";
            const subj = ev.subject ? '<button type="button" class="link-btn" data-issue="' + esc(ev.subject) + '">' + esc(ev.subject) + '</button> ' : '';
            return '<div class="ev-row ' + (selectedIdx === idx ? 'selected' : '') + '" data-idx="' + idx + '">' +
              '<span class="ev-time">' + esc(t) + '</span>' +
              '<span class="badge ' + b.cls + '">' + esc(b.label) + '</span>' +
              '<span>' + subj + esc(b.text) + '</span></div>';
          }).join("");

      listEl.querySelectorAll(".ev-row").forEach(row => {
        row.addEventListener("click", (e) => {
          if (e.target && e.target.getAttribute && e.target.getAttribute("data-issue")) {
            e.stopPropagation();
            openIssueDrawer(e.target.getAttribute("data-issue"));
            return;
          }
          const i = Number(row.getAttribute("data-idx"));
          selectedIdx = selectedIdx === i ? null : i;
          const detail = document.getElementById("ev-detail");
          if (selectedIdx === null) {
            detail.style.display = "none";
          } else {
            detail.style.display = "block";
            detail.textContent = JSON.stringify(events[selectedIdx], null, 2);
          }
          renderSnapshot(latestSnapshot);
        });
      });

      const history = ((snap.state && snap.state.history) || []).slice(-15).reverse();
      document.getElementById("leases-meta").textContent = "approvals=" + (((snap.state && snap.state.approvals) || []).length);
      document.getElementById("history-body").innerHTML = history.length === 0
        ? '<span class="muted">No outcomes recorded yet.</span>'
        : '<table><thead><tr><th>Issue</th><th>Status</th><th>Attempts</th><th>Cost</th></tr></thead><tbody>' +
          history.map(h =>
            '<tr class="clickable" data-issue="' + esc(h.issueId) + '"><td class="mono" style="color:var(--accent)">' + esc(h.issueId) + '</td><td class="mono">' + esc(h.finalStatus) +
            '</td><td class="mono">' + esc(h.attempts) + '</td><td class="mono">$' + Number(h.costUsd || 0).toFixed(4) + '</td></tr>'
          ).join("") + '</tbody></table>';

      document.querySelectorAll("#history-body tr[data-issue]").forEach(tr => {
        tr.addEventListener("click", () => openIssueDrawer(tr.getAttribute("data-issue")));
      });

      const benches = snap.benchmarks || [];
      const benchPanel = document.getElementById("bench-panel");
      if (benches.length > 0) {
        benchPanel.style.display = "block";
        const latest = benches[0];
        document.getElementById("bench-meta").textContent = latest.suiteName + " (" + benches.length + " run" + (benches.length === 1 ? "" : "s") + ")";
        document.getElementById("bench-body").innerHTML =
          '<table><thead><tr><th>Variant</th><th>Pass</th><th>Avg Time</th><th>$/Solved</th></tr></thead><tbody>' +
          (latest.summaries || []).map(s =>
            '<tr><td class="mono">' + esc(s.label) + '</td><td class="mono">' + esc(s.passed + '/' + s.total + ' (' + s.passRate + '%)') +
            '</td><td class="mono">' + ((s.avgWallTimeMs || 0) / 1000).toFixed(1) + 's</td><td class="mono">' +
            (s.costPerSolvedUsd !== null && s.costPerSolvedUsd !== undefined ? '$' + Number(s.costPerSolvedUsd).toFixed(4) : '—') + '</td></tr>'
          ).join("") + '</tbody></table>';
      } else {
        benchPanel.style.display = "none";
      }
    }

    async function refreshBacklog() {
      const el = document.getElementById("backlog-body");
      el.innerHTML = '<span class="muted">Querying backlog...</span>';
      try {
        const res = await fetch("/api/backlog");
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        if (!data.issues || data.issues.length === 0) {
          el.innerHTML = '<span class="muted">Backlog is empty (0 issues).</span>';
          return;
        }
        el.innerHTML = '<table><thead><tr><th>ID</th><th>Status</th><th>Title</th><th></th></tr></thead><tbody>' +
          data.issues.map(i => {
            const approveBtn = ACTIONS_ENABLED && i.status === "in_review"
              ? '<button type="button" class="btn approve" data-approve="' + esc(i.id) + '">Approve</button>'
              : '';
            return '<tr class="clickable" data-issue="' + esc(i.id) + '"><td class="mono" style="color:var(--accent)">' + esc(i.id) + '</td><td class="mono">' + esc(i.status) +
              (i.waitingOn && i.waitingOn.length ? ' <span class="muted">(wait: ' + esc(i.waitingOn.join(", ")) + ')</span>' : '') +
              '</td><td>' + esc(i.title) + '</td><td>' + approveBtn + '</td></tr>';
          }).join("") + '</tbody></table>';

        el.querySelectorAll("button[data-approve]").forEach(btn => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            approveIssue(btn.getAttribute("data-approve"));
          });
        });
        el.querySelectorAll("tr[data-issue]").forEach(tr => {
          tr.addEventListener("click", () => openIssueDrawer(tr.getAttribute("data-issue")));
        });
      } catch (err) {
        el.innerHTML = '<span style="color:var(--red)">' + esc(err.message || err) + '</span>';
      }
    }

    document.getElementById("refresh-backlog").addEventListener("click", refreshBacklog);
    document.getElementById("close-drawer").addEventListener("click", () => {
      document.getElementById("issue-drawer").style.display = "none";
    });
    document.getElementById("close-action").addEventListener("click", () => {
      document.getElementById("action-banner").style.display = "none";
    });

    document.getElementById("run-selector").addEventListener("change", async (e) => {
      selectedRunId = e.target.value;
      selectedIdx = null;
      document.getElementById("ev-detail").style.display = "none";
      if (selectedRunId === "live") {
        archivedRunEvents = null;
        if (latestSnapshot) renderSnapshot(latestSnapshot);
        return;
      }
      try {
        const res = await fetch("/api/runs/" + encodeURIComponent(selectedRunId));
        const data = await res.json();
        archivedRunEvents = data.events || [];
        if (latestSnapshot) renderSnapshot(latestSnapshot);
      } catch (err) {
        showActionOutput("Failed to load run archive", err.message || String(err));
      }
    });

    if (ACTIONS_ENABLED) {
      document.getElementById("btn-probe").addEventListener("click", async (e) => {
        const btn = e.target;
        btn.disabled = true;
        try {
          const res = await fetch("/api/probe", {
            method: "POST",
            headers: { "content-type": "application/json", "x-ffimpl-csrf": CSRF_TOKEN },
            body: "{}",
          });
          showActionOutput("Probe Run Result", await res.json());
        } catch (err) {
          showActionOutput("Probe Failed", err.message || String(err));
        } finally {
          btn.disabled = false;
        }
      });

      const runScoutAction = async (dryRun, btn) => {
        btn.disabled = true;
        try {
          const res = await fetch("/api/scout", {
            method: "POST",
            headers: { "content-type": "application/json", "x-ffimpl-csrf": CSRF_TOKEN },
            body: JSON.stringify({ dryRun, force: true }),
          });
          showActionOutput(dryRun ? "Scout Preview (Dry-Run)" : "Scout Proposals Created", await res.json());
        } catch (err) {
          showActionOutput("Scout Failed", err.message || String(err));
        } finally {
          btn.disabled = false;
        }
      };

      document.getElementById("btn-scout").addEventListener("click", (e) => runScoutAction(true, e.target));
      document.getElementById("btn-scout-propose").addEventListener("click", (e) => runScoutAction(false, e.target));
    }

    const es = new EventSource("/api/stream");
    const connTag = document.getElementById("conn-tag");
    es.addEventListener("open", () => { connTag.textContent = "SSE live"; connTag.className = "tag live"; });
    es.addEventListener("error", () => { connTag.textContent = "SSE reconnecting"; connTag.className = "tag warn"; });
    es.addEventListener("snapshot", (ev) => {
      try { renderSnapshot(JSON.parse(ev.data)); } catch {}
    });
  </script>
</body>
</html>`;
}

export function createFactoryUiApp(options: FactoryUiServerOptions): {
  csrfToken: string;
  buildSnapshot: () => Promise<Record<string, unknown>>;
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  dispose: () => void;
} {
  const host = options.host ?? "127.0.0.1";
  const actionsEnabled = isLoopbackHost(host);
  const csrfToken = randomBytes(16).toString("hex");
  const factoryDir = path.join(options.baseDir, ".factory");
  const eventsPath = path.join(factoryDir, "events.jsonl");
  const runsDir = path.join(factoryDir, "runs");
  const artifactsDir = path.join(factoryDir, "artifacts");
  const benchDir = path.join(factoryDir, "bench");
  const graph = buildFactoryGraph(options.config);

  const listBenchmarks = async (): Promise<Array<Record<string, unknown>>> => {
    try {
      const files = (await fs.readdir(benchDir))
        .filter((f) => f.endsWith(".json"))
        .sort()
        .reverse()
        .slice(0, 10);
      const reports: Array<Record<string, unknown>> = [];
      for (const f of files) {
        try {
          const raw = await fs.readFile(path.join(benchDir, f), "utf8");
          reports.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          // skip unreadable report
        }
      }
      return reports;
    } catch {
      return [];
    }
  };

  const buildSnapshot = async () => {
    const state = await options.stateStore.load(options.config.name);
    const events = await readEventsJsonl(eventsPath);
    const savedRuns = await listSavedRuns(runsDir);
    const benchmarks = await listBenchmarks();
    return {
      factoryName: options.config.name,
      stateBackend: options.stateBackend,
      stateLocation: options.stateLocation,
      actionsEnabled,
      graph,
      postMergeStages: (options.config.post_merge ?? []).map((s) => s.stage),
      scoutEnabled: Boolean(options.config.scout),
      budgets: options.config.budgets ?? null,
      state,
      spend24h: computeRollingSpendUsd(state),
      failStreak: countRecentConsecutiveFailures(state),
      events,
      savedRuns,
      benchmarks,
    };
  };

  const sseClients = new Set<http.ServerResponse>();
  let lastFingerprint = "";

  const pushSseSnapshot = async () => {
    if (sseClients.size === 0) return;
    try {
      const snap = await buildSnapshot();
      const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
      for (const client of sseClients) {
        client.write(payload);
      }
    } catch {
      // ignore transient read errors while state/events are being written
    }
  };

  const pollTimer = setInterval(async () => {
    if (sseClients.size === 0) return;
    const fp = `${await fileFingerprint(eventsPath)}|${await fileFingerprint(options.stateLocation)}|${await fileFingerprint(runsDir)}`;
    if (fp === lastFingerprint) return;
    lastFingerprint = fp;
    await pushSseSnapshot();
  }, 750);
  pollTimer.unref?.();

  const json = (res: http.ServerResponse, status: number, payload: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(payload));
  };

  const requireAuthorizedPost = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (!actionsEnabled) {
      json(res, 403, { error: "Interactive UI actions are disabled when bound to a non-loopback host." });
      return false;
    }
    const header = req.headers?.["x-ffimpl-csrf"];
    const provided = Array.isArray(header) ? header[0] : header;
    if (provided !== csrfToken) {
      json(res, 403, { error: "Missing or invalid x-ffimpl-csrf token." });
      return false;
    }
    return true;
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const reqUrl = new URL(req.url ?? "/", `http://${host}`);

    if (method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderInspectorHtml(options.config.name, csrfToken, actionsEnabled));
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/snapshot") {
      try {
        json(res, 200, await buildSnapshot());
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/runs") {
      try {
        json(res, 200, { runs: await listSavedRuns(runsDir) });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/benchmarks") {
      try {
        json(res, 200, { benchmarks: await listBenchmarks() });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && reqUrl.pathname.startsWith("/api/runs/")) {
      const runId = decodeURIComponent(reqUrl.pathname.slice("/api/runs/".length));
      if (!/^[a-zA-Z0-9._-]+$/.test(runId)) {
        json(res, 400, { error: "Invalid run ID" });
        return;
      }
      const target = path.join(runsDir, `${runId}.jsonl`);
      const events = await readEventsJsonl(target, 1000);
      json(res, 200, { runId, events });
      return;
    }

    if (method === "GET" && reqUrl.pathname.startsWith("/api/issue/")) {
      const issueId = decodeURIComponent(reqUrl.pathname.slice("/api/issue/".length));
      if (!issueId) {
        json(res, 400, { error: "Missing issue ID" });
        return;
      }
      try {
        const artPath = path.join(artifactsDir, `${sanitizeArtifactId(issueId)}.json`);
        const rawArt = await fs.readFile(artPath, "utf8").catch(() => null);
        if (rawArt) {
          json(res, 200, JSON.parse(rawArt) as SavedIssueArtifact);
          return;
        }
        // Fallback: synthesize drill-down from live events.jsonl + StateStore history
        const [allEvents, state] = await Promise.all([
          readEventsJsonl(eventsPath, 1000),
          options.stateStore.load(options.config.name),
        ]);
        const filtered = allEvents.filter(
          (ev) => ev.subject === issueId || (ev.data as Record<string, unknown>)?.issueId === issueId
        );
        const hist = [...(state.history ?? [])].reverse().find((h) => h.issueId === issueId);
        json(res, 200, {
          issueId,
          title: hist?.title,
          finalStatus: hist?.finalStatus,
          attempts: hist?.attempts,
          tokensUsed: hist?.tokensUsed,
          costUsd: hist?.costUsd,
          events: filtered,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/backlog") {
      try {
        const backlogPlugin = options.registry.getBacklog(options.config.backlog.plugin);
        const rawIssues = await backlogPlugin.list(options.config.backlog, {
          baseDir: options.baseDir,
          factoryName: options.config.name,
          trust: options.config.trust,
        });
        const issues = rawIssues.map((i) => ({
          ...i,
          waitingOn: i.status === "todo" ? resolveUnmetDependencies(i, rawIssues) : [],
        }));
        json(res, 200, { issues });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      try {
        lastFingerprint = `${await fileFingerprint(eventsPath)}|${await fileFingerprint(options.stateLocation)}|${await fileFingerprint(runsDir)}`;
        const snap = await buildSnapshot();
        res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      } catch {
        // client will receive next update
      }
      return;
    }

    if (method === "POST" && reqUrl.pathname === "/api/approve") {
      if (!requireAuthorizedPost(req, res)) return;
      try {
        const body = await readJsonBody(req);
        const issueId = typeof body.issueId === "string" ? body.issueId.trim() : "";
        if (!issueId) {
          json(res, 400, { error: "Missing `issueId`" });
          return;
        }
        const gateId = typeof body.gateId === "string" && body.gateId.trim() ? body.gateId.trim() : "*";
        const approvedBy =
          typeof body.by === "string" && body.by.trim()
            ? body.by.trim()
            : process.env.USER ?? "ui-operator";
        const record = {
          issueId,
          gateId,
          approvedBy,
          approvedAt: new Date().toISOString(),
          note: typeof body.note === "string" ? body.note : "Approved via ffimpl Live Inspector",
        };
        await options.stateStore.recordApproval(options.config.name, record);
        await pushSseSnapshot();
        json(res, 200, { approved: true, record });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && reqUrl.pathname === "/api/probe") {
      if (!requireAuthorizedPost(req, res)) return;
      try {
        const engine = new FactoryEngine(options.config, options.registry);
        const recorder = createLiveRunRecorder(options.baseDir, options.config.name, "ui-probe");
        const report = await engine.runProbes({
          baseDir: options.baseDir,
          openIssueOnFailure: false,
          onEvent: recorder.onEvent,
        });
        await recorder.finalize(report.events);
        await pushSseSnapshot();
        json(res, 200, {
          healthy: report.healthy,
          checks: report.checks,
          openedIssueIds: report.openedIssueIds,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && reqUrl.pathname === "/api/scout") {
      if (!requireAuthorizedPost(req, res)) return;
      try {
        if (!options.config.scout) {
          json(res, 400, { error: "No `scout:` section configured in factory.yml." });
          return;
        }
        const body = await readJsonBody(req);
        const dryRun = body.dryRun !== false;
        const force = Boolean(body.force);
        const engine = new FactoryEngine(options.config, options.registry);
        const sourceContents = await readScoutSourcesForUi(
          options.baseDir,
          options.config.scout.sources ?? []
        );
        const recorder = createLiveRunRecorder(options.baseDir, options.config.name, "ui-scout", {
          persistLive: false,
        });
        const report = await engine.runScout({
          baseDir: options.baseDir,
          dryRun,
          force,
          // Always cap UI-triggered scout at "propose" so UI clicks never auto-enqueue factory:ready
          mode: "propose",
          sourceContents,
          stateStore: options.stateStore,
        });
        if (!dryRun && !report.skipped) {
          await recorder.finalize(report.events);
        }
        await pushSseSnapshot();
        json(res, 200, {
          mode: report.mode,
          dryRun: report.dryRun,
          skipped: report.skipped,
          skipReason: report.skipReason,
          proposals: report.proposals,
          createdIssues: report.createdIssues,
          tokensUsed: report.tokensUsed,
          costUsd: report.costUsd,
        });
      } catch (err) {
        json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    json(res, 404, { error: "Not found" });
  };

  return {
    csrfToken,
    buildSnapshot,
    handleRequest,
    dispose: () => {
      clearInterval(pollTimer);
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
    },
  };
}

export async function startFactoryUiServer(
  options: FactoryUiServerOptions
): Promise<FactoryUiServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;
  const app = createFactoryUiApp(options);
  const server = http.createServer((req, res) => {
    void app.handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    url,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve) => {
        app.dispose();
        server.close(() => resolve());
      }),
  };
}
