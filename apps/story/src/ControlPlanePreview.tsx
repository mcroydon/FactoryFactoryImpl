import { useMemo, useState } from "react";
import { buildDeterministicSpecPlan } from "@ffimpl/core";

type PreviewScreen = "board" | "approvals" | "workstreams" | "runs" | "cassettes" | "benchmarks";
type DemoFactoryId = "linkrot-patrol" | "factory-factory-impl";

const DEMO_WORKSTREAM_RFC = `# Add W3C Traceparent Propagation & Org Readiness Heatmap

## 1. Implement W3C traceparent parser and OTLP stitching
Parse and validate W3C traceparent headers in packages/core/src/telemetry.ts and attach traceparent to CloudEvents.

## 2. Wire HTTP webhook and remote sandbox headers
Forward incoming traceparent headers in packages/cli/src/ui-server.ts and packages/plugins/src/remote-sandbox.ts.

## 3. Add unit tests for cross-runner trace stitching
Verify traceparent inheritance and OTLP traceId matching in packages/core/src/test/engine.test.ts.
`;

interface DemoIssue {
  id: string;
  title: string;
  col: "ready" | "deferred" | "in_progress" | "in_review" | "done";
  priority: "high" | "medium" | "low";
  labels: string[];
  waitingOn?: string[];
  cost?: string;
}

const DEMO_ISSUES: Record<DemoFactoryId, DemoIssue[]> = {
  "linkrot-patrol": [
    { id: "GH-46", title: "Add --max-redirects flag to HTTP probe", col: "ready", priority: "medium", labels: ["factory:ready", "cli"] },
    { id: "GH-47", title: "Emit SARIF report format for GitHub Code Scanning", col: "deferred", priority: "low", labels: ["factory:ready"], waitingOn: ["GH-44"] },
    { id: "GH-45", title: "Cache DNS lookups per domain across batch runs", col: "in_progress", priority: "high", labels: ["perf", "factory:ready"] },
    { id: "GH-44", title: "Add sitemap.xml crawler support with robots.txt guard", col: "in_review", priority: "high", labels: ["feature"], cost: "$0.0412" },
    { id: "GH-43", title: "Default scout.mode to propose on public repos", col: "done", priority: "medium", labels: ["security"], cost: "$0.0185" },
  ],
  "factory-factory-impl": [
    { id: "GH-108", title: "Add cassette replay fixture for ACP workers", col: "ready", priority: "high", labels: ["factory:ready", "acp"] },
    { id: "GH-109", title: "Export GitHub Actions YAML from factory.yml", col: "deferred", priority: "medium", labels: ["export"], waitingOn: ["GH-108"] },
    { id: "GH-107", title: "Stream container stdout lines into Live Inspector", col: "in_progress", priority: "high", labels: ["ui", "sandbox"] },
    { id: "GH-106", title: "Support E2B microVM template override in sandbox config", col: "in_review", priority: "medium", labels: ["sandbox"], cost: "$0.0520" },
    { id: "GH-105", title: "Add RS256 GitHub App installation token auth", col: "done", priority: "high", labels: ["security"], cost: "$0.0394" },
  ],
};

const DEMO_DIFF_FILES = [
  {
    path: "src/sitemap.ts",
    status: "added" as const,
    add: 11,
    del: 0,
    lines: [
      { kind: "meta", text: "diff --git a/src/sitemap.ts b/src/sitemap.ts" },
      { kind: "hunk", text: "@@ -0,0 +1,11 @@" },
      { kind: "add", ln: 1, text: "+export function extractSitemapUrls(xml: string): string[] {" },
      { kind: "add", ln: 2, text: "+  const urls: string[] = [];" },
      { kind: "add", ln: 3, text: "+  for (const match of xml.matchAll(/<loc>([^<]+)<\\/loc>/gi)) {" },
      { kind: "add", ln: 4, text: "+    const candidate = match[1].trim();" },
      { kind: "add", ln: 5, text: "+    if (candidate.startsWith('https://') || candidate.startsWith('http://')) {" },
      { kind: "add", ln: 6, text: "+      urls.push(candidate);" },
      { kind: "add", ln: 7, text: "+    }" },
      { kind: "add", ln: 8, text: "+  }" },
      { kind: "add", ln: 9, text: "+  return [...new Set(urls)];" },
      { kind: "add", ln: 10, text: "+}" },
    ],
  },
  {
    path: "src/cli.ts",
    status: "modified" as const,
    add: 4,
    del: 1,
    lines: [
      { kind: "meta", text: "diff --git a/src/cli.ts b/src/cli.ts" },
      { kind: "hunk", text: "@@ -42,4 +42,7 @@" },
      { kind: "ctx", ln: 42, text: "   const targets = collectHtmlFiles(rootDir);" },
      { kind: "del", ln: 43, text: "-  return auditTargets(targets, opts);" },
      { kind: "add", ln: 43, text: "+  if (opts.sitemap) {" },
      { kind: "add", ln: 44, text: "+    targets.push(...(await loadSitemapTargets(opts.sitemap)));" },
      { kind: "add", ln: 45, text: "+  }" },
      { kind: "add", ln: 46, text: "+  return auditTargets(targets, opts);" },
    ],
  },
];

const DEMO_WATERFALL = [
  { id: "w1", kind: "lifecycle", title: "Claimed GH-44", status: "info", left: 0, width: 5, dur: "0.1s", summary: "Add sitemap.xml crawler support", steps: [] as string[] },
  {
    id: "w2",
    kind: "worker",
    title: "Worker: coder (claude-sonnet-4-6)",
    status: "ok",
    left: 5,
    width: 34,
    dur: "18.4s · $0.0241",
    summary: "Implemented extractSitemapUrls() and wired --sitemap flag",
    steps: [
      "read_file src/cli.ts — inspected CLI flag parser",
      "write_file src/sitemap.ts — created XML <loc> parser",
      "edit_file src/cli.ts — wired --sitemap loader",
    ],
  },
  {
    id: "w3",
    kind: "gate",
    title: "Gate: unit-tests (docker --network none)",
    status: "fail",
    left: 39,
    width: 11,
    dur: "3.2s",
    summary: "1 failing assertion: duplicate <loc> entries not deduplicated",
    stderr: "AssertionError [ERR_ASSERTION]: Expected 2 unique URLs, got 3 in test/sitemap.test.ts:19",
    steps: [] as string[],
  },
  { id: "w4", kind: "retry", title: "Retry: verify → code", status: "warn", left: 50, width: 4, dur: "0.1s", summary: "Attempt 2 / 3 (stderr feedback injected)", steps: [] as string[] },
  {
    id: "w5",
    kind: "worker",
    title: "Worker: coder (claude-sonnet-4-6)",
    status: "ok",
    left: 54,
    width: 22,
    dur: "11.2s · $0.0171",
    summary: "Deduplicated URLs via Set and added unit test",
    steps: ["edit_file src/sitemap.ts — wrapped return in [...new Set(urls)]"],
  },
  { id: "w6", kind: "gate", title: "Gate: unit-tests + holdouts [hidden]", status: "ok", left: 76, width: 16, dur: "4.8s", summary: "48/48 unit tests & 4/4 hidden holdouts passed", steps: [] as string[] },
  { id: "w7", kind: "deploy", title: "Draft PR #48 opened", status: "ok", left: 92, width: 8, dur: "1.4s", summary: "Awaiting human sign-off in Approvals Inbox", steps: [] as string[] },
];

const DEMO_BENCH = [
  { variant: "claude-code (claude-sonnet-4-6)", passed: 5, total: 5, rate: 100, retries: "1.2", time: "21.4s", cost: "$0.1420", cps: "$0.0284" },
  { variant: "pi (claude-sonnet-4-6)", passed: 5, total: 5, rate: 100, retries: "1.4", time: "24.8s", cost: "$0.1310", cps: "$0.0262" },
  { variant: "opencode (qwen2.5-coder:32b)", passed: 4, total: 5, rate: 80, retries: "1.8", time: "34.1s", cost: "$0.0000", cps: "$0.0000" },
];

const ECON_BARS = [
  { id: "GH-36", cost: 0.031, ok: true },
  { id: "GH-37", cost: 0.048, ok: true },
  { id: "GH-38", cost: 0.022, ok: true },
  { id: "GH-39", cost: 0.064, ok: false },
  { id: "GH-40", cost: 0.029, ok: true },
  { id: "GH-41", cost: 0.037, ok: true },
  { id: "GH-42", cost: 0.019, ok: true },
  { id: "GH-43", cost: 0.0185, ok: true },
  { id: "GH-44", cost: 0.0412, ok: true },
];

const DEMO_VISUAL_CHECKS = [
  { route: "/", viewport: "1280x800", http: 200, consoleErrors: 0, diffPct: "0.4%", status: "ok" as const },
  { route: "/reports/sitemap", viewport: "1280x800", http: 200, consoleErrors: 0, diffPct: "1.8%", status: "ok" as const },
  { route: "/mobile-preview", viewport: "390x844", http: 200, consoleErrors: 0, diffPct: "0.0%", status: "ok" as const },
];

const DEMO_CASSETTE_MATRIX = [
  { issue: "GH-44", gate: "unit-tests", recorded: true, liveStrict: true, delta: "PASS (SAME)", tone: "ok" as const, detail: "48/48 tests passed" },
  { issue: "GH-44", gate: "holdouts", recorded: true, liveStrict: true, delta: "PASS (SAME)", tone: "ok" as const, detail: "4/4 hidden scenarios passed" },
  { issue: "GH-44", gate: "browser-verify", recorded: true, liveStrict: true, delta: "NEW GATE", tone: "info" as const, detail: "3 routes verified (0 console errors, 1280x800)" },
  { issue: "GH-44", gate: "policy (max_diff_lines: 12)", recorded: true, liveStrict: false, delta: "REGRESSION", tone: "fail" as const, detail: "15 changed lines exceeded tightened cap of 12" },
];

export function ControlPlanePreview() {
  const [factoryId, setFactoryId] = useState<DemoFactoryId>("linkrot-patrol");
  const [screen, setScreen] = useState<PreviewScreen>("board");
  const [selectedDiffFile, setSelectedDiffFile] = useState<string>("src/sitemap.ts");
  const [expandedSpan, setExpandedSpan] = useState<string>("w3");
  const [reviewNote, setReviewNote] = useState("");
  const [simToast, setSimToast] = useState<string | null>(null);
  const [specInput, setSpecInput] = useState(DEMO_WORKSTREAM_RFC);
  const demoSpecPlan = useMemo(() => {
    try {
      return buildDeterministicSpecPlan(specInput, 6);
    } catch {
      return null;
    }
  }, [specInput]);
  const [cassetteLiveMode, setCassetteLiveMode] = useState<boolean>(true);

  const issues = DEMO_ISSUES[factoryId];
  const activeDiff = DEMO_DIFF_FILES.find((f) => f.path === selectedDiffFile) ?? DEMO_DIFF_FILES[0];

  const notify = (msg: string) => {
    setSimToast(msg);
  };

  return (
    <div className="cp-gallery">
      <div className="cp-intro-bar">
        <div>
          <strong>Interactive Control Plane Preview (`ffimpl ui` / `ffimpl serve`)</strong>
          <span className="cp-intro-sub">
            Click through all six views below—Kanban Board, Approvals + Diff &amp; Visual Verification, Workstreams (Spec-to-Fleet DAG), Stage Waterfall + Economics, Cassettes Regression Matrix, and OFS Benchmarks.
          </span>
        </div>
        <div className="cp-screen-pills">
          {([
            ["board", "1. Kanban Board"],
            ["approvals", "2. Approvals, Diff & Visuals"],
            ["workstreams", "3. Workstreams (DAG)"],
            ["runs", "4. Waterfall & Economics"],
            ["cassettes", "5. Cassettes Matrix"],
            ["benchmarks", "6. Benchmarks"],
          ] as Array<[PreviewScreen, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`tools-mini-btn ${screen === id ? "active" : ""}`}
              onClick={() => setScreen(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Browser-window frame showcasing the real apps/ui layout */}
      <div className="cp-window">
        <div className="cp-chrome">
          <div className="cp-dots">
            <span /><span /><span />
          </div>
          <div className="cp-url">
            http://127.0.0.1:4310/{screen === "board" ? "" : screen}
            {" · "}
            {factoryId === "linkrot-patrol" ? "sqlite · loopback" : "postgres · github-oauth"}
          </div>
          <span className="cp-pill ok">● SSE Live</span>
        </div>

        <div className="cp-shell">
          <aside className="cp-sidebar">
            <div className="cp-brand">
              <span className="cp-brand-dot" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="cp-brand-name">{factoryId}</div>
                <select
                  className="cp-select"
                  aria-label="Preview factory switcher"
                  value={factoryId}
                  onChange={(e) => {
                    setFactoryId(e.target.value as DemoFactoryId);
                    setSimToast(`Switched active factory to ${e.target.value}`);
                  }}
                >
                  <option value="linkrot-patrol">linkrot-patrol (sqlite)</option>
                  <option value="factory-factory-impl">factory-factory-impl (postgres)</option>
                </select>
              </div>
            </div>

            <div className="cp-nav">
              {([
                ["board", "Board", String(issues.length)],
                ["approvals", "Approvals", "1"],
                ["workstreams", "Workstreams", "DAG"],
                ["runs", "Runs & Replay", "9"],
                ["cassettes", "Cassettes", "2"],
                ["benchmarks", "Benchmarks", "3"],
              ] as Array<[PreviewScreen, string, string]>).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  className={`cp-nav-item ${screen === id ? "active" : ""}`}
                  onClick={() => setScreen(id)}
                >
                  <span>{label}</span>
                  <span className={`cp-count ${id === "approvals" ? "warn" : ""}`}>{count}</span>
                </button>
              ))}
            </div>

            <div className="cp-spend-box">
              <div className="cp-mini-label">24H SPEND (EXACT CLI USD)</div>
              <div className="cp-spend-row">
                <span>$0.3097</span>
                <span className="cp-muted">/ $5.00</span>
              </div>
              <div className="cp-meter"><div className="cp-meter-fill" style={{ width: "16%" }} /></div>
            </div>

            <button
              type="button"
              className="cp-btn primary"
              onClick={() => notify(`Simulated POST /api/tick on ${factoryId} — claimed next ready issue`)}
            >
              ▶ Tick Next Issue
            </button>
          </aside>

          <div className="cp-main">
            {simToast && (
              <div className="cp-toast">
                <span>{simToast}</span>
                <button type="button" onClick={() => setSimToast(null)}>✕</button>
              </div>
            )}

            {/* Screen 1: Kanban Board */}
            {screen === "board" && (
              <div className="cp-kanban">
                {([
                  ["ready", "Ready"],
                  ["deferred", "Deferred"],
                  ["in_progress", "In Progress"],
                  ["in_review", "In Review"],
                  ["done", "Done"],
                ] as const).map(([colKey, colTitle]) => {
                  const colItems = issues.filter((i) => i.col === colKey);
                  return (
                    <div key={colKey} className="cp-col">
                      <div className="cp-col-head">
                        <span>{colTitle}</span>
                        <span className="cp-count">{colItems.length}</span>
                      </div>
                      <div className="cp-col-body">
                        {colItems.map((item) => (
                          <div key={item.id} className="cp-card">
                            <div className="cp-card-top">
                              <span className="cp-id">{item.id}</span>
                              <span className="cp-chip">{item.priority}</span>
                            </div>
                            <div className="cp-card-title">{item.title}</div>
                            <div className="cp-chips">
                              {item.labels.map((l) => (
                                <span key={l} className="cp-chip">{l}</span>
                              ))}
                            </div>
                            {item.waitingOn && (
                              <div className="cp-wait">⏳ waiting on {item.waitingOn.join(", ")}</div>
                            )}
                            {item.cost && <div className="cp-cost">exact cost: {item.cost}</div>}
                            <div className="cp-card-btns">
                              {colKey === "ready" && (
                                <button
                                  type="button"
                                  className="cp-btn xs primary"
                                  onClick={() => notify(`Dispatched ${item.id} into isolated sandbox`)}
                                >
                                  ▶ Run
                                </button>
                              )}
                              {colKey === "in_review" && (
                                <button
                                  type="button"
                                  className="cp-btn xs ok"
                                  onClick={() => setScreen("approvals")}
                                >
                                  Review Diff →
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Screen 3: Workstreams (Spec-to-Fleet DAG Planner powered live by @ffimpl/core) */}
            {screen === "workstreams" && (
              <div style={{ display: "grid", gap: "12px", padding: "12px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <div>
                    <div className="cp-id">POST /api/spec/plan → POST /api/spec/dispatch · powered live by @ffimpl/core</div>
                    <h4 style={{ margin: "4px 0 0" }}>Spec-to-Fleet Workstream Planner (`ffimpl spec`)</h4>
                  </div>
                  {demoSpecPlan && (
                    <button
                      type="button"
                      className="cp-btn primary"
                      onClick={() =>
                        notify(
                          `Simulated POST /api/spec/dispatch — created ${demoSpecPlan.tasks.length} dependency-linked issues across ${demoSpecPlan.waveOrder.length} waves`
                        )
                      }
                    >
                      Approve &amp; Dispatch {demoSpecPlan.tasks.length} Issues (~${demoSpecPlan.totalEstimatedCostUsd.toFixed(2)})
                    </button>
                  )}
                </div>
                <textarea
                  value={specInput}
                  onChange={(e) => setSpecInput(e.target.value)}
                  rows={6}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    fontSize: "11px",
                    padding: "8px",
                    borderRadius: "6px",
                    border: "1px solid rgba(148,163,184,0.28)",
                    background: "rgba(15,23,42,0.55)",
                    color: "#e2e8f0",
                  }}
                />
                {demoSpecPlan && (
                  <div style={{ display: "grid", gap: "8px" }}>
                    {demoSpecPlan.waveOrder.map((wave, wIdx) => (
                      <div
                        key={`w-${wIdx}`}
                        style={{
                          border: "1px solid rgba(148,163,184,0.22)",
                          borderRadius: "8px",
                          padding: "8px 10px",
                          display: "grid",
                          gap: "6px",
                        }}
                      >
                        <div className="cp-mini-label">
                          WAVE {wIdx + 1} ({wave.length} PARALLEL TASK{wave.length === 1 ? "" : "S"})
                        </div>
                        {wave.map((tid) => {
                          const t = demoSpecPlan.tasks.find((x) => x.id === tid);
                          if (!t) return null;
                          return (
                            <div
                              key={t.id}
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                gap: "8px",
                                alignItems: "center",
                                fontSize: "12px",
                              }}
                            >
                              <span>
                                <strong className="cp-id">{t.id}</strong> {t.title}
                                {t.dependsOn.length > 0 && (
                                  <span className="cp-muted"> · after {t.dependsOn.join(", ")}</span>
                                )}
                              </span>
                              <span className="cp-mono cp-muted">~${t.estimatedCostUsd.toFixed(2)}</span>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Screen 2: Approvals Inbox + Built-in Git Diff Viewer */}
            {screen === "approvals" && (
              <div className="cp-approvals">
                <div className="cp-approval-head">
                  <div>
                    <div className="cp-id">GH-44 · Draft PR #48 · 48/48 tests + 4/4 hidden holdouts passed · $0.0412</div>
                    <h4>Add sitemap.xml crawler support with robots.txt guard</h4>
                  </div>
                  <div className="cp-btn-row">
                    <button
                      type="button"
                      className="cp-btn ok"
                      onClick={() => notify("Recorded operator approval for GH-44")}
                    >
                      ✓ Approve Gate
                    </button>
                    <button
                      type="button"
                      className="cp-btn primary"
                      onClick={() => notify("Squash-merged PR #48 and chained post_merge checks")}
                    >
                      ⎇ Merge PR
                    </button>
                  </div>
                </div>

                <div className="cp-feedback-row">
                  <input
                    className="cp-input"
                    placeholder="Request changes… (e.g. 'Also reject non-UTF-8 sitemap responses')"
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                  />
                  <button
                    type="button"
                    className="cp-btn"
                    onClick={() => {
                      const msg = reviewNote.trim() || "Handle sitemap index recursion";
                      setReviewNote("");
                      notify(`Reopened GH-44 and injected human-review feedback: "${msg}"`);
                    }}
                  >
                    Request Changes &amp; Re-run
                  </button>
                </div>

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
                    gap: 8,
                    marginBottom: 10,
                  }}
                >
                  {DEMO_VISUAL_CHECKS.map((v) => (
                    <div
                      key={v.route}
                      style={{
                        border: "1px solid #1e293b",
                        borderRadius: 6,
                        padding: "7px 9px",
                        background: "#0d1424",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                        <code style={{ color: "#7dd3fc" }}>{v.route}</code>
                        <span style={{ color: "#4ade80", fontWeight: 600 }}>HTTP {v.http}</span>
                      </div>
                      <div style={{ fontSize: 10.5, color: "#94a3b8", marginTop: 4 }}>
                        browser-verify · {v.viewport} · {v.consoleErrors} err · Δ {v.diffPct}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="cp-diff-box">
                  <div className="cp-diff-tree">
                    {DEMO_DIFF_FILES.map((f) => (
                      <button
                        key={f.path}
                        type="button"
                        className={`cp-diff-file ${selectedDiffFile === f.path ? "active" : ""}`}
                        onClick={() => setSelectedDiffFile(f.path)}
                      >
                        <span className={`cp-fst ${f.status}`}>{f.status[0].toUpperCase()}</span>
                        <span className="cp-fname">{f.path}</span>
                        <span className="cp-fstat">
                          <span className="add">+{f.add}</span>{" "}
                          <span className="del">-{f.del}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                  <div className="cp-diff-code">
                    {activeDiff.lines.map((l, idx) => (
                      <div key={idx} className={`cp-dline ${l.kind}`}>
                        <span className="cp-dln">{l.ln ?? ""}</span>
                        <span>{l.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Screen 3: Stage Waterfall & Economics Charts */}
            {screen === "runs" && (
              <div className="cp-runs">
                <div className="cp-econ-strip">
                  <div className="cp-kpi"><span>Pass Rate</span><strong className="ok">89%</strong></div>
                  <div className="cp-kpi"><span>24h Spend</span><strong>$0.3097</strong></div>
                  <div className="cp-kpi"><span>$/Solved</span><strong>$0.0344</strong></div>
                  <div className="cp-kpi"><span>Avg Attempts</span><strong>1.22</strong></div>
                  <div className="cp-spark">
                    <div className="cp-mini-label">USD / RUN (LAST 9)</div>
                    <svg viewBox="0 0 180 34" className="cp-spark-svg" role="img" aria-label="USD spend per run">
                      {ECON_BARS.map((b, i) => {
                        const h = Math.max(4, (b.cost / 0.065) * 28);
                        return (
                          <rect
                            key={b.id}
                            x={i * 19 + 4}
                            y={32 - h}
                            width={13}
                            height={h}
                            rx={2}
                            fill={b.ok ? "#4ade80" : "#f87171"}
                          >
                            <title>{`${b.id}: $${b.cost.toFixed(4)}`}</title>
                          </rect>
                        );
                      })}
                    </svg>
                  </div>
                </div>

                <div className="cp-wf-list">
                  {DEMO_WATERFALL.map((s) => {
                    const isOpen = expandedSpan === s.id;
                    const expandable = s.steps.length > 0 || Boolean(s.stderr);
                    return (
                      <div key={s.id} className="cp-wf-row">
                        <button
                          type="button"
                          className="cp-wf-btn"
                          onClick={() => expandable && setExpandedSpan(isOpen ? "" : s.id)}
                        >
                          <div className="cp-wf-left">
                            <span className={`cp-pill ${s.status}`}>{s.kind}</span>
                            <strong>{s.title}</strong>
                            <span className="cp-muted">{s.summary}</span>
                          </div>
                          <div className="cp-wf-right">
                            <div className="cp-wf-track">
                              <div className={`cp-wf-bar ${s.status}`} style={{ left: `${s.left}%`, width: `${s.width}%` }} />
                            </div>
                            <span className="cp-dur">
                              {s.dur}
                              {expandable ? (isOpen ? " ▾" : " ▸") : ""}
                            </span>
                          </div>
                        </button>
                        {isOpen && (
                          <div className="cp-wf-extra">
                            {s.steps.map((st, idx) => (
                              <div key={idx} className="cp-wf-step">• {st}</div>
                            ))}
                            {s.stderr && <pre className="cp-stderr">{s.stderr}</pre>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Screen 4: Cassettes & Gate Regression Matrix */}
            {screen === "cassettes" && (
              <div className="cp-bench">
                <div className="cp-approval-head" style={{ marginBottom: 10 }}>
                  <div>
                    <div className="cp-id">cassette-2026-12-15T20-12-00Z · recorded $0.0412 · replay cost $0.0000</div>
                    <h4>Deterministic Cassette Replay &amp; Gate Regression Matrix</h4>
                  </div>
                  <div className="cp-btn-row">
                    <button
                      type="button"
                      className={`cp-btn ${cassetteLiveMode ? "primary" : ""}`}
                      onClick={() => {
                        setCassetteLiveMode(true);
                        notify("Re-evaluated current factory.yml gates against cached worker edits ($0.00 LLM) — caught 1 regression");
                      }}
                    >
                      ▶ Re-Evaluate Gates Live ($0)
                    </button>
                    <button
                      type="button"
                      className={`cp-btn ${!cassetteLiveMode ? "primary" : ""}`}
                      onClick={() => {
                        setCassetteLiveMode(false);
                        notify("Replayed exact cached cassette boundaries (0 regressions)");
                      }}
                    >
                      Replay Cached
                    </button>
                  </div>
                </div>

                <div className="cp-econ-strip" style={{ marginBottom: 10 }}>
                  <div className="cp-kpi"><span>Live LLM Cost</span><strong className="ok">$0.0000</strong></div>
                  <div className="cp-kpi"><span>Worker Hits</span><strong>2 / 2</strong></div>
                  <div className="cp-kpi"><span>Regressions</span><strong style={{ color: cassetteLiveMode ? "#f87171" : "#4ade80" }}>{cassetteLiveMode ? "1" : "0"}</strong></div>
                  <div className="cp-kpi"><span>New Gates</span><strong>{cassetteLiveMode ? "+1" : "0"}</strong></div>
                </div>

                <table className="cp-table">
                  <thead>
                    <tr>
                      <th>Issue</th>
                      <th>Gate</th>
                      <th>Recorded</th>
                      <th>Replay</th>
                      <th>Delta</th>
                      <th>Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {DEMO_CASSETTE_MATRIX.filter((r) => cassetteLiveMode || r.delta !== "NEW GATE").map((row) => {
                      const livePass = cassetteLiveMode ? row.liveStrict : row.recorded;
                      const deltaLabel = cassetteLiveMode ? row.delta : "PASS (SAME)";
                      const deltaColor =
                        !cassetteLiveMode
                          ? "#4ade80"
                          : row.tone === "fail"
                            ? "#f87171"
                            : row.tone === "info"
                              ? "#38bdf8"
                              : "#4ade80";
                      return (
                        <tr key={row.gate}>
                          <td className="cp-mono">{row.issue}</td>
                          <td className="cp-mono">{row.gate}</td>
                          <td><span style={{ color: "#4ade80" }}>PASS</span></td>
                          <td><span style={{ color: livePass ? "#4ade80" : "#f87171" }}>{livePass ? "PASS" : "FAIL"}</span></td>
                          <td><strong style={{ color: deltaColor, fontSize: 11 }}>{deltaLabel}</strong></td>
                          <td className="cp-mono">{row.detail}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Screen 5: OFS Benchmarks Scorecard */}
            {screen === "benchmarks" && (
              <div className="cp-bench">
                <div className="cp-approval-head">
                  <div>
                    <div className="cp-id">benchmarks/suite.yaml · 5 SHA-pinned tasks · OFS-compatible</div>
                    <h4>Harness &amp; Model Benchmark Scorecard</h4>
                  </div>
                  <button
                    type="button"
                    className="cp-btn primary"
                    onClick={() => notify("Triggered POST /api/bench comparing claude-code, pi, and opencode")}
                  >
                    ▶ Run Benchmark Suite
                  </button>
                </div>

                <table className="cp-table">
                  <thead>
                    <tr>
                      <th>Variant</th>
                      <th>Pass Rate</th>
                      <th>Avg Retries</th>
                      <th>Avg Time</th>
                      <th>Total Cost</th>
                      <th>$/Solved</th>
                    </tr>
                  </thead>
                  <tbody>
                    {DEMO_BENCH.map((row) => (
                      <tr key={row.variant}>
                        <td className="cp-mono">{row.variant}</td>
                        <td>
                          <div className="cp-rate-cell">
                            <div className="cp-meter narrow">
                              <div className={`cp-meter-fill ${row.rate === 100 ? "ok" : "warn"}`} style={{ width: `${row.rate}%` }} />
                            </div>
                            <span>{row.passed}/{row.total} ({row.rate}%)</span>
                          </div>
                        </td>
                        <td className="cp-mono">{row.retries}</td>
                        <td className="cp-mono">{row.time}</td>
                        <td className="cp-mono">{row.cost}</td>
                        <td className="cp-mono">{row.cps}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="cp-launch-strip">
        <div>
          <div className="cp-mini-label">RUN THIS CONTROL PLANE ON YOUR OWN REPO</div>
          <pre className="cp-cmd">{`# Local zero-auth mode (binds 127.0.0.1:4310):
npx @ffimpl/cli ui

# Deployable multi-repo server (Auth + HMAC webhooks + Watch scheduler + /healthz):
npx @ffimpl/cli serve --factories ./repo-a,./repo-b --host 0.0.0.0 --auth-token "$FFIMPL_UI_TOKEN" --data-dir /data`}</pre>
        </div>
      </div>
    </div>
  );
}
