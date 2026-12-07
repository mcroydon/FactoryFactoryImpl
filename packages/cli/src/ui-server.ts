import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  buildFactoryGraph,
  computeRollingSpendUsd,
  countRecentConsecutiveFailures,
  FactoryCloudEvent,
  FactoryConfig,
  PluginRegistry,
  resolveUnmetDependencies,
  StateStore,
} from "@ffimpl/core";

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

async function readEventsJsonl(eventsPath: string, limit = 250): Promise<FactoryCloudEvent[]> {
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

async function fileFingerprint(filePath: string): Promise<string> {
  try {
    const st = await fs.stat(filePath);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function renderInspectorHtml(factoryName: string): string {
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
      gap: 16px;
      flex-wrap: wrap;
      padding: 12px 20px;
      background: #070c17;
      border-bottom: 1px solid var(--border);
    }
    .title-wrap { display: flex; align-items: center; gap: 10px; }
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
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }
    .metrics strong { color: var(--text); }
    main {
      max-width: 1360px;
      margin: 0 auto;
      padding: 16px 20px 32px;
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
      padding: 10px 14px;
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
    .btn:hover { border-color: var(--accent); color: #f8fafc; }
    .topology {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .node {
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    .node.active {
      border-color: var(--accent);
      background: #0c2338;
      color: #f8fafc;
    }
    .node .kind { color: var(--muted); font-size: 10px; text-transform: uppercase; display: block; }
    .arrow { color: #475569; }
    .grid {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 16px;
    }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .event-list {
      max-height: 460px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-family: var(--mono);
      font-size: 11.5px;
    }
    .ev-row {
      display: grid;
      grid-template-columns: 70px 88px 1fr;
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
    .ev-detail {
      margin-top: 10px;
      padding: 10px;
      background: #070c17;
      border: 1px solid var(--border);
      border-radius: 6px;
      font-family: var(--mono);
      font-size: 11px;
      color: #cbd5e1;
      overflow-x: auto;
      max-height: 180px;
      white-space: pre-wrap;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #151f32; vertical-align: top; }
    th { font-family: var(--mono); font-size: 10.5px; color: var(--muted); text-transform: uppercase; }
    td.mono { font-family: var(--mono); font-size: 11.5px; }
    .muted { color: var(--muted); }
    .stack { display: flex; flex-direction: column; gap: 16px; }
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
  </header>
  <main>
    <section class="panel">
      <div class="panel-head">
        <span>Pipeline Topology</span>
        <span class="muted" id="topology-meta"></span>
      </div>
      <div class="panel-body">
        <div class="topology" id="topology"></div>
      </div>
    </section>

    <div class="grid">
      <section class="panel">
        <div class="panel-head">
          <span>Live CloudEvents (<span id="event-count">0</span>)</span>
          <span class="muted" style="font-family:var(--mono);font-size:11px">.factory/events.jsonl</span>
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
            <span>Recent Run History</span>
            <span class="muted" id="leases-meta"></span>
          </div>
          <div class="panel-body" id="history-body">
            <span class="muted">No outcomes recorded yet.</span>
          </div>
        </section>
      </div>
    </div>
  </main>

  <script>
    let latestSnapshot = null;
    let selectedIdx = null;

    function esc(v) {
      return String(v ?? "").replace(/[<>&"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
    }

    function fmtBadge(ev) {
      const d = ev.data || {};
      switch (ev.type) {
        case "factory.issue.claimed": return { label: "CLAIM", cls: "info", text: (d.issueId || "") + " " + (d.title || "") };
        case "factory.issue.deferred": return { label: "DEFERRED", cls: "amber", text: (d.issueId || "") + " waiting on " + (d.waitingOn || []).join(", ") };
        case "factory.worker.invoked": return { label: "WORKER", cls: "purple", text: (d.workerId || "") + " (" + (d["gen_ai.request.model"] || d.plugin || "") + ") attempt " + (d.attempt || 1) };
        case "factory.worker.completed": return { label: "RESULT", cls: "purple", text: d.summary || "" };
        case "factory.gate.evaluated": return { label: d.passed ? "PASS" : d.needsHuman ? "HUMAN" : "FAIL", cls: d.passed ? "green" : d.needsHuman ? "amber" : "red", text: (d.gateId || "") + ": " + (d.reason || "") };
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

      const lastEv = (snap.events || [])[snap.events.length - 1];
      const activeStage = lastEv && lastEv.data && lastEv.data.stage ? "stage:" + lastEv.data.stage : null;
      const nodes = (snap.graph && snap.graph.nodes) || [];
      document.getElementById("topology").innerHTML = nodes.map((n, idx) =>
        (idx > 0 ? '<span class="arrow">→</span>' : '') +
        '<div class="node ' + (activeStage === n.id ? 'active' : '') + '"><span class="kind">' + esc(n.kind) + '</span>' + esc(n.label) + '</div>'
      ).join("");

      const extras = [];
      if (snap.postMergeStages && snap.postMergeStages.length) extras.push("post_merge: " + snap.postMergeStages.join(" → "));
      if (snap.scoutEnabled) extras.push("scout enabled");
      document.getElementById("topology-meta").textContent = extras.join(" · ");

      const events = (snap.events || []).slice().reverse();
      document.getElementById("event-count").textContent = String(events.length);
      const listEl = document.getElementById("event-list");
      listEl.innerHTML = events.length === 0
        ? '<span class="muted">No events in .factory/events.jsonl yet. Run \`ffimpl tick\` or \`ffimpl watch\`.</span>'
        : events.map((ev, idx) => {
            const b = fmtBadge(ev);
            const t = ev.time ? new Date(ev.time).toLocaleTimeString() : "";
            return '<div class="ev-row ' + (selectedIdx === idx ? 'selected' : '') + '" data-idx="' + idx + '">' +
              '<span class="ev-time">' + esc(t) + '</span>' +
              '<span class="badge ' + b.cls + '">' + esc(b.label) + '</span>' +
              '<span>' + esc(b.text) + '</span></div>';
          }).join("");

      listEl.querySelectorAll(".ev-row").forEach(row => {
        row.addEventListener("click", () => {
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

      const history = ((snap.state && snap.state.history) || []).slice(-12).reverse();
      document.getElementById("leases-meta").textContent = "approvals=" + (((snap.state && snap.state.approvals) || []).length);
      document.getElementById("history-body").innerHTML = history.length === 0
        ? '<span class="muted">No outcomes recorded yet.</span>'
        : '<table><thead><tr><th>Issue</th><th>Status</th><th>Attempts</th><th>Cost</th></tr></thead><tbody>' +
          history.map(h =>
            '<tr><td class="mono">' + esc(h.issueId) + '</td><td class="mono">' + esc(h.finalStatus) +
            '</td><td class="mono">' + esc(h.attempts) + '</td><td class="mono">$' + Number(h.costUsd || 0).toFixed(4) + '</td></tr>'
          ).join("") + '</tbody></table>';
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
        el.innerHTML = '<table><thead><tr><th>ID</th><th>Status</th><th>Title</th></tr></thead><tbody>' +
          data.issues.map(i =>
            '<tr><td class="mono">' + esc(i.id) + '</td><td class="mono">' + esc(i.status) +
            (i.waitingOn && i.waitingOn.length ? ' <span class="muted">(wait: ' + esc(i.waitingOn.join(", ")) + ')</span>' : '') +
            '</td><td>' + esc(i.title) + '</td></tr>'
          ).join("") + '</tbody></table>';
      } catch (err) {
        el.innerHTML = '<span style="color:var(--red)">' + esc(err.message || err) + '</span>';
      }
    }

    document.getElementById("refresh-backlog").addEventListener("click", refreshBacklog);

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
  buildSnapshot: () => Promise<Record<string, unknown>>;
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  dispose: () => void;
} {
  const host = options.host ?? "127.0.0.1";
  const eventsPath = path.join(options.baseDir, ".factory/events.jsonl");
  const graph = buildFactoryGraph(options.config);

  const buildSnapshot = async () => {
    const state = await options.stateStore.load(options.config.name);
    const events = await readEventsJsonl(eventsPath);
    return {
      factoryName: options.config.name,
      stateBackend: options.stateBackend,
      stateLocation: options.stateLocation,
      graph,
      postMergeStages: (options.config.post_merge ?? []).map((s) => s.stage),
      scoutEnabled: Boolean(options.config.scout),
      budgets: options.config.budgets ?? null,
      state,
      spend24h: computeRollingSpendUsd(state),
      failStreak: countRecentConsecutiveFailures(state),
      events,
    };
  };

  const sseClients = new Set<http.ServerResponse>();
  let lastFingerprint = "";

  const pollTimer = setInterval(async () => {
    if (sseClients.size === 0) return;
    const fp = `${await fileFingerprint(eventsPath)}|${await fileFingerprint(options.stateLocation)}`;
    if (fp === lastFingerprint) return;
    lastFingerprint = fp;
    try {
      const snap = await buildSnapshot();
      const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
      for (const client of sseClients) {
        client.write(payload);
      }
    } catch {
      // ignore transient read errors while state/events are being written
    }
  }, 1500);
  pollTimer.unref?.();

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", `http://${host}`);

    if (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderInspectorHtml(options.config.name));
      return;
    }

    if (reqUrl.pathname === "/api/snapshot") {
      try {
        const snap = await buildSnapshot();
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(snap));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (reqUrl.pathname === "/api/backlog") {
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
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ issues }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (reqUrl.pathname === "/api/stream") {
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
        lastFingerprint = `${await fileFingerprint(eventsPath)}|${await fileFingerprint(options.stateLocation)}`;
        const snap = await buildSnapshot();
        res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      } catch {
        // client will receive next update
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  };

  return {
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
