import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { api, getStreamUrl, setActiveFactoryId, setCsrfToken } from "./api";
import { AuthGate } from "./components/AuthGate";
import { BlueprintGraph } from "./components/BlueprintGraph";
import { CassettePanel } from "./components/CassettePanel";
import { DiffViewer } from "./components/DiffViewer";
import { EconomicsCharts } from "./components/EconomicsCharts";
import { IssueDrawer } from "./components/IssueDrawer";
import { SpecPlannerPanel } from "./components/SpecPlannerPanel";
import { VisualGallery } from "./components/VisualGallery";
import { WaterfallView } from "./components/WaterfallView";
import type {
  AuthMe,
  BacklogIssue,
  CassetteListItem,
  DoctorPayload,
  FactoryEvent,
  FactorySnapshot,
  IssueDetail,
  IssueDiffResult,
  IssueVisualsResponse,
  ReadinessReport,
} from "./types";

type NavView = "board" | "approvals" | "workstreams" | "runs" | "cassettes" | "blueprint" | "benchmarks" | "config";

function summarizeEvent(ev: FactoryEvent): { badge: string; tone: string; text: string } {
  const d = ev.data ?? {};
  switch (ev.type) {
    case "factory.issue.claimed":
      return { badge: "CLAIM", tone: "info", text: `${String(d.issueId ?? "")} — ${String(d.title ?? "")}` };
    case "factory.issue.deferred":
      return {
        badge: "DEFER",
        tone: "warn",
        text: `${String(d.issueId ?? "")} waiting on ${((d.waitingOn as string[]) ?? []).join(", ")}`,
      };
    case "factory.worker.invoked":
      return {
        badge: "WORKER",
        tone: "purple",
        text: `${String(d.workerId ?? "")} (${String(d["gen_ai.request.model"] ?? d.plugin ?? "")}) attempt ${String(d.attempt ?? 1)}`,
      };
    case "factory.worker.progress":
      return {
        badge: "STEP",
        tone: "info",
        text: `${String(d.tool ?? d.kind ?? "step")}: ${String(d.message ?? "")}`,
      };
    case "factory.worker.completed":
      return { badge: "RESULT", tone: "purple", text: String(d.summary ?? "") };
    case "factory.gate.evaluated":
      return {
        badge: d.passed ? "PASS" : d.needsHuman ? "HUMAN" : "FAIL",
        tone: d.passed ? "ok" : d.needsHuman ? "warn" : "fail",
        text: `${String(d.gateId ?? "")}: ${String(d.reason ?? "")}`,
      };
    case "factory.retry.triggered":
      return {
        badge: "RETRY",
        tone: "warn",
        text: `${String(d.fromStage ?? "")} → ${String(d.toStage ?? "")} (${String(d.retryNumber ?? d.retryCount ?? "?")}/${String(d.maxRetries ?? "?")})`,
      };
    case "factory.deploy.completed":
      return { badge: "DEPLOY", tone: "ok", text: `${String(d.releaseId ?? "")} — ${String(d.summary ?? d.environment ?? "")}` };
    case "factory.merge.completed":
      return { badge: "MERGE", tone: d.merged ? "ok" : "fail", text: String(d.summary ?? d.ref ?? "") };
    case "factory.issue.completed":
      return { badge: "DONE", tone: "ok", text: `${String(d.issueId ?? "")} (${String(d.attempts ?? 1)} attempt)` };
    case "factory.issue.blocked":
      return { badge: "BLOCKED", tone: "fail", text: `${String(d.issueId ?? "")}: ${String(d.reason ?? "")}` };
    case "factory.budget.halted":
      return { badge: "BUDGET", tone: "fail", text: String(d.reason ?? "") };
    default:
      return { badge: ev.type.replace(/^factory\./, "").toUpperCase().slice(0, 10), tone: "info", text: JSON.stringify(d).slice(0, 140) };
  }
}

export function App() {
  const [auth, setAuth] = useState<AuthMe | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [factories, setFactories] = useState<Array<{ id: string; name: string; repo: string; stateBackend: string; spend24h: number }>>([]);
  const [currentFactoryId, setCurrentFactoryId] = useState<string | null>(null);
  const [view, setView] = useState<NavView>("board");
  const [snapshot, setSnapshot] = useState<FactorySnapshot | null>(null);
  const [issues, setIssues] = useState<BacklogIssue[]>([]);
  const [doctor, setDoctor] = useState<DoctorPayload | null>(null);
  const [readiness, setReadiness] = useState<ReadinessReport | null>(null);
  const [sseState, setSseState] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [toast, setToast] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  // Interactive drawers & modals
  const [drawerIssueId, setDrawerIssueId] = useState<string | null>(null);
  const [showNewIssue, setShowNewIssue] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newLabels, setNewLabels] = useState("");
  const [newPriority, setNewPriority] = useState<"low" | "medium" | "high">("medium");
  const [newDependsOn, setNewDependsOn] = useState("");

  // Approvals inbox selection
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [approvalDetail, setApprovalDetail] = useState<IssueDetail | null>(null);
  const [approvalDiff, setApprovalDiff] = useState<IssueDiffResult | null>(null);
  const [approvalVisuals, setApprovalVisuals] = useState<IssueVisualsResponse | null>(null);
  const [approvalLoadingDiff, setApprovalLoadingDiff] = useState(false);
  const [approvalFeedback, setApprovalFeedback] = useState("");
  const [cassettes, setCassettes] = useState<CassetteListItem[]>([]);

  // Runs & Replay view
  const [selectedRunId, setSelectedRunId] = useState<string>("live");
  const [runEvents, setRunEvents] = useState<FactoryEvent[] | null>(null);
  const [eventFilter, setEventFilter] = useState("");

  // Blueprint selected stage
  const [selectedStage, setSelectedStage] = useState<string | null>(null);

  // Bench launcher form
  const [benchSuite, setBenchSuite] = useState("benchmarks/suite.yaml");
  const [benchCompare, setBenchCompare] = useState("");
  const [benchModels, setBenchModels] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const showToast = useCallback((tone: "ok" | "err" | "info", text: string) => {
    setToast({ tone, text });
  }, []);

  const refreshAuthAndData = useCallback(async () => {
    setAuthLoading(true);
    try {
      const me = await api.getAuthMe();
      setAuth(me);
      setCsrfToken(me.csrfToken);
      if (me.authenticated) {
        const facRes = await api.getFactories().catch(() => null);
        if (facRes && facRes.factories.length > 0) {
          setFactories(facRes.factories);
          const nextId = currentFactoryId && facRes.factories.some((f) => f.id === currentFactoryId)
            ? currentFactoryId
            : facRes.defaultId;
          setCurrentFactoryId(nextId);
          setActiveFactoryId(facRes.factories.length > 1 ? nextId : null);
        }
        const [snap, bl, cas] = await Promise.all([
          api.getSnapshot(),
          api.getBacklog().catch(() => ({ issues: [] })),
          api.getCassettes().catch(() => ({ cassettes: [] })),
        ]);
        setSnapshot(snap);
        setIssues(bl.issues);
        setCassettes(cas.cassettes);
      }
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : String(err));
    } finally {
      setAuthLoading(false);
    }
  }, [showToast]);

  const refreshBacklog = useCallback(async () => {
    try {
      const bl = await api.getBacklog();
      setIssues(bl.issues);
    } catch {
      // ignore transient backlog error
    }
  }, []);

  const refreshCassettes = useCallback(async () => {
    try {
      const res = await api.getCassettes();
      setCassettes(res.cassettes);
    } catch {
      // ignore transient cassettes error
    }
  }, []);

  useEffect(() => {
    void refreshAuthAndData();
  }, [refreshAuthAndData]);

  // Live SSE subscription once authenticated (re-subscribes when switching factories)
  useEffect(() => {
    if (!auth?.authenticated) return;
    const es = new EventSource(getStreamUrl());
    es.addEventListener("open", () => setSseState("live"));
    es.addEventListener("error", () => setSseState("reconnecting"));
    es.addEventListener("snapshot", (ev) => {
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as FactorySnapshot;
        setSnapshot(snap);
        void refreshBacklog();
      } catch {
        // ignore parse error
      }
    });
    return () => es.close();
  }, [auth?.authenticated, currentFactoryId, refreshBacklog]);

  const handleSwitchFactory = async (nextId: string) => {
    setCurrentFactoryId(nextId);
    setActiveFactoryId(factories.length > 1 ? nextId : null);
    setDrawerIssueId(null);
    setSelectedApprovalId(null);
    setSelectedRunId("live");
    setRunEvents(null);
    setDoctor(null);
    setReadiness(null);
    try {
      const [snap, bl, cas] = await Promise.all([
        api.getSnapshot(),
        api.getBacklog().catch(() => ({ issues: [] })),
        api.getCassettes().catch(() => ({ cassettes: [] })),
      ]);
      setSnapshot(snap);
      setIssues(bl.issues);
      setCassettes(cas.cassettes);
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : String(err));
    }
  };

  // Load doctor & readiness payloads when opening Config & Doctor view
  useEffect(() => {
    if (view === "config" && auth?.authenticated) {
      void api.getDoctor().then(setDoctor).catch(() => undefined);
      void api
        .getReadiness()
        .then((res) => setReadiness(res.readiness))
        .catch(() => setReadiness(null));
    }
  }, [view, auth?.authenticated, currentFactoryId]);

  // Load saved run archive when selectedRunId changes
  useEffect(() => {
    if (selectedRunId === "live") {
      setRunEvents(null);
      return;
    }
    void api
      .getRunEvents(selectedRunId)
      .then((res) => setRunEvents(res.events))
      .catch(() => setRunEvents([]));
  }, [selectedRunId]);

  const approvalQueue = useMemo(() => {
    const inReview = issues.filter((i) => i.status === "in_review");
    const scoutProposals = issues.filter(
      (i) =>
        i.status === "todo" &&
        (i.labels ?? []).some((l) => l.toLowerCase().includes("proposal") || l.toLowerCase().includes("scout"))
    );
    const seen = new Set<string>();
    const combined: Array<{ issue: BacklogIssue; kind: "review" | "proposal" }> = [];
    for (const i of inReview) {
      seen.add(i.id);
      combined.push({ issue: i, kind: "review" });
    }
    for (const i of scoutProposals) {
      if (!seen.has(i.id)) combined.push({ issue: i, kind: "proposal" });
    }
    return combined;
  }, [issues]);

  // Auto-select first approval item
  useEffect(() => {
    if (view !== "approvals") return;
    if (selectedApprovalId && approvalQueue.some((a) => a.issue.id === selectedApprovalId)) return;
    setSelectedApprovalId(approvalQueue[0]?.issue.id ?? null);
  }, [view, approvalQueue, selectedApprovalId]);

  // Load detail, diff & visuals for selected approval item
  useEffect(() => {
    if (view !== "approvals" || !selectedApprovalId) {
      setApprovalDetail(null);
      setApprovalDiff(null);
      setApprovalVisuals(null);
      return;
    }
    void api.getIssueDetail(selectedApprovalId).then(setApprovalDetail).catch(() => setApprovalDetail(null));
    void api.getIssueVisuals(selectedApprovalId).then(setApprovalVisuals).catch(() => setApprovalVisuals(null));
    setApprovalLoadingDiff(true);
    void api
      .getIssueDiff(selectedApprovalId)
      .then(setApprovalDiff)
      .catch(() => setApprovalDiff(null))
      .finally(() => setApprovalLoadingDiff(false));
  }, [view, selectedApprovalId]);

  // Kanban columns
  const kanban = useMemo(() => {
    const ready: BacklogIssue[] = [];
    const deferred: BacklogIssue[] = [];
    const inProgress: BacklogIssue[] = [];
    const inReview: BacklogIssue[] = [];
    const finished: BacklogIssue[] = [];
    for (const i of issues) {
      if (i.status === "in_progress") inProgress.push(i);
      else if (i.status === "in_review") inReview.push(i);
      else if (i.status === "done" || i.status === "blocked") finished.push(i);
      else if ((i.waitingOn?.length ?? 0) > 0) deferred.push(i);
      else ready.push(i);
    }
    return { ready, deferred, inProgress, inReview, finished };
  }, [issues]);

  const activeEvents = runEvents ?? snapshot?.events ?? [];
  const filteredEvents = useMemo(() => {
    const q = eventFilter.trim().toLowerCase();
    const list = [...activeEvents].reverse();
    if (!q) return list;
    return list.filter(
      (ev) =>
        ev.type.toLowerCase().includes(q) ||
        (ev.subject ?? "").toLowerCase().includes(q) ||
        JSON.stringify(ev.data).toLowerCase().includes(q)
    );
  }, [activeEvents, eventFilter]);

  const executeOp = async (name: string, fn: () => Promise<string>) => {
    setBusyAction(name);
    try {
      const msg = await fn();
      showToast("ok", msg);
      await refreshBacklog();
    } catch (err) {
      showToast("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateIssue = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    await executeOp("create-issue", async () => {
      const res = await api.createIssue({
        title: newTitle.trim(),
        description: newDesc.trim() || newTitle.trim(),
        labels: newLabels
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        priority: newPriority,
        dependsOn: newDependsOn
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setNewTitle("");
      setNewDesc("");
      setNewLabels("");
      setNewDependsOn("");
      setShowNewIssue(false);
      return `Created ${res.issue.id}: ${res.issue.title}`;
    });
  };

  if (authLoading) {
    return <div className="loading-screen">Connecting to ffimpl Control Plane…</div>;
  }

  if (auth && !auth.authenticated) {
    return <AuthGate auth={auth} onAuthenticated={refreshAuthAndData} />;
  }

  const canMutate = Boolean(auth?.canMutate);
  const dailyCap = snapshot?.budgets?.max_cost_usd_per_day;
  const spendPct = dailyCap && dailyCap > 0 ? Math.min(100, ((snapshot?.spend24h ?? 0) / dailyCap) * 100) : 0;
  const activeStageMeta = snapshot?.pipeline.find((p) => p.stage === selectedStage) ?? null;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-dot" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="brand-name">{snapshot?.factoryName ?? auth?.factoryName ?? "ffimpl"}</div>
            <div className="brand-sub mono-sm">
              {snapshot?.stateBackend ?? "state"} · {snapshot?.authMode ?? auth?.method}
            </div>
            {factories.length > 1 && (
              <select
                className="input factory-switcher"
                aria-label="Switch active factory"
                value={currentFactoryId ?? ""}
                onChange={(e) => void handleSwitchFactory(e.target.value)}
              >
                {factories.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name} ({f.stateBackend})
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <nav className="nav">
          <button type="button" className={`nav-item ${view === "board" ? "active" : ""}`} onClick={() => setView("board")}>
            <span>Board</span>
            <span className="nav-count">{issues.length}</span>
          </button>
          <button type="button" className={`nav-item ${view === "approvals" ? "active" : ""}`} onClick={() => setView("approvals")}>
            <span>Approvals</span>
            <span className={`nav-count ${approvalQueue.length > 0 ? "alert" : ""}`}>{approvalQueue.length}</span>
          </button>
          <button type="button" className={`nav-item ${view === "workstreams" ? "active" : ""}`} onClick={() => setView("workstreams")}>
            <span>Workstreams</span>
            <span className="nav-count">DAG</span>
          </button>
          <button type="button" className={`nav-item ${view === "runs" ? "active" : ""}`} onClick={() => setView("runs")}>
            <span>Runs & Replay</span>
            <span className="nav-count">{snapshot?.savedRuns.length ?? 0}</span>
          </button>
          <button
            type="button"
            className={`nav-item ${view === "cassettes" ? "active" : ""}`}
            onClick={() => {
              setView("cassettes");
              void refreshCassettes();
            }}
          >
            <span>Cassettes</span>
            <span className="nav-count">{cassettes.length}</span>
          </button>
          <button type="button" className={`nav-item ${view === "blueprint" ? "active" : ""}`} onClick={() => setView("blueprint")}>
            <span>Blueprint</span>
            <span className="nav-count">{snapshot?.graph.nodes.length ?? 0}</span>
          </button>
          <button type="button" className={`nav-item ${view === "benchmarks" ? "active" : ""}`} onClick={() => setView("benchmarks")}>
            <span>Benchmarks</span>
            <span className="nav-count">{snapshot?.benchmarks.length ?? 0}</span>
          </button>
          <button type="button" className={`nav-item ${view === "config" ? "active" : ""}`} onClick={() => setView("config")}>
            <span>Doctor & Config</span>
          </button>
        </nav>

        <div className="sidebar-section">
          <div className="sidebar-label">24H SPEND</div>
          <div className="spend-line mono-sm">
            <span>${(snapshot?.spend24h ?? 0).toFixed(4)}</span>
            <span className="muted">{dailyCap ? `/ $${dailyCap.toFixed(2)}` : "uncapped"}</span>
          </div>
          {dailyCap && (
            <div className="meter">
              <div className={`meter-fill ${spendPct > 85 ? "fail" : ""}`} style={{ width: `${spendPct}%` }} />
            </div>
          )}
        </div>

        <div className="sidebar-section">
          <div className="sidebar-label">QUICK ACTIONS</div>
          <div className="sidebar-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!canMutate || busyAction !== null}
              onClick={() =>
                executeOp("tick-next", async () => {
                  const r = await api.runTick({});
                  const o = r.outcomes[0];
                  return o ? `Ticked ${o.issueId} → ${o.finalStatus}` : "No claimable issues in queue";
                })
              }
            >
              {busyAction === "tick-next" ? "Running tick…" : "▶ Tick Next Issue"}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canMutate || busyAction !== null}
              onClick={() =>
                executeOp("probe", async () => {
                  const r = await api.runProbe();
                  return `Probes: ${r.healthy ? "healthy" : "degraded"} (${r.checks.length} checked)`;
                })
              }
            >
              {busyAction === "probe" ? "Probing…" : "Run Probes"}
            </button>
            {snapshot?.scoutEnabled && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={!canMutate || busyAction !== null}
                onClick={() =>
                  executeOp("scout", async () => {
                    const r = await api.runScout({ dryRun: false });
                    return r.skipped
                      ? `Scout skipped: ${r.skipReason}`
                      : `Scout created ${r.createdIssues.length} proposal(s)`;
                  })
                }
              >
                {busyAction === "scout" ? "Scouting…" : "Scout Proposals"}
              </button>
            )}
          </div>
        </div>

        <div className="sidebar-footer">
          <div className="actor-row">
            <span className="mono-sm">{auth?.actor}</span>
            {auth?.method === "cookie" && (
              <button
                type="button"
                className="link-btn"
                onClick={async () => {
                  await api.logout();
                  await refreshAuthAndData();
                }}
              >
                Sign out
              </button>
            )}
          </div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <span className={`pill ${sseState === "live" ? "ok" : "warn"}`}>
              {sseState === "live" ? "● SSE Live" : "○ Reconnecting"}
            </span>
            {snapshot?.scheduler && (
              <span className={`pill ${snapshot.scheduler.activeOperation ? "info" : snapshot.scheduler.enabled && !snapshot.scheduler.paused ? "ok" : "muted"}`}>
                {snapshot.scheduler.activeOperation
                  ? `Running ${snapshot.scheduler.activeOperation.kind}${snapshot.scheduler.activeOperation.issueId ? ` (${snapshot.scheduler.activeOperation.issueId})` : ""}`
                  : snapshot.scheduler.enabled
                    ? snapshot.scheduler.paused
                      ? "Scheduler Paused"
                      : `Scheduler ${snapshot.scheduler.intervalSec}s`
                    : "Manual Mode"}
              </span>
            )}
            {snapshot?.scheduler?.enabled && canMutate && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() =>
                  executeOp("scheduler", async () => {
                    const next = snapshot.scheduler.paused ? "resume" : "pause";
                    await api.controlScheduler(next);
                    return `Scheduler ${next}d`;
                  })
                }
              >
                {snapshot.scheduler.paused ? "Resume" : "Pause"}
              </button>
            )}
            {(snapshot?.failStreak ?? 0) > 0 && (
              <span className="pill fail">Fail streak: {snapshot?.failStreak}</span>
            )}
          </div>

          <div className="topbar-right">
            {canMutate && (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => setShowNewIssue(true)}>
                + New Issue
              </button>
            )}
          </div>
        </header>

        {toast && (
          <div className={`toast toast-${toast.tone}`}>
            <span>{toast.text}</span>
            <button type="button" className="link-btn" onClick={() => setToast(null)}>
              ✕
            </button>
          </div>
        )}

        <main className="content">
          {/* ─── WORKSTREAMS (SPEC-TO-FLEET PLANNER) VIEW ────────────────────── */}
          {view === "workstreams" && (
            <SpecPlannerPanel
              canMutate={canMutate}
              onDispatched={(msg) => {
                showToast("ok", msg);
                void refreshBacklog();
                setView("board");
              }}
              onError={(msg) => showToast("err", msg)}
            />
          )}

          {/* ─── BOARD (KANBAN) VIEW ─────────────────────────────────────────── */}
          {view === "board" && (
            <div className="kanban">
              {[
                { key: "ready", title: "Ready", items: kanban.ready, tone: "info" },
                { key: "deferred", title: "Deferred", items: kanban.deferred, tone: "warn" },
                { key: "inProgress", title: "In Progress", items: kanban.inProgress, tone: "purple" },
                { key: "inReview", title: "In Review", items: kanban.inReview, tone: "warn" },
                { key: "finished", title: "Done / Blocked", items: kanban.finished, tone: "ok" },
              ].map((col) => (
                <section key={col.key} className="kanban-col">
                  <header className="kanban-col-head">
                    <span className="kanban-col-title">{col.title}</span>
                    <span className={`badge ${col.tone}`}>{col.items.length}</span>
                  </header>
                  <div className="kanban-cards">
                    {col.items.length === 0 ? (
                      <div className="kanban-empty">Empty</div>
                    ) : (
                      col.items.map((issue) => (
                        <div
                          key={issue.id}
                          className={`issue-card st-${issue.status}`}
                          onClick={() => setDrawerIssueId(issue.id)}
                        >
                          <div className="issue-card-top">
                            <span className="mono-sm">{issue.id}</span>
                            {issue.priority && <span className="badge muted">{issue.priority}</span>}
                          </div>
                          <div className="issue-card-title">{issue.title}</div>
                          {(issue.labels?.length ?? 0) > 0 && (
                            <div className="chip-row">
                              {issue.labels!.slice(0, 4).map((l) => (
                                <span key={l} className="chip">{l}</span>
                              ))}
                            </div>
                          )}
                          {(issue.waitingOn?.length ?? 0) > 0 && (
                            <div className="waiting-note mono-sm">
                              ⏳ waiting on {issue.waitingOn!.join(", ")}
                            </div>
                          )}
                          <div className="issue-card-actions" onClick={(e) => e.stopPropagation()}>
                            {col.key === "ready" && canMutate && (
                              <button
                                type="button"
                                className="btn btn-xs btn-primary"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  executeOp(`tick-${issue.id}`, async () => {
                                    const r = await api.runTick({ issueId: issue.id });
                                    const o = r.outcomes[0];
                                    return o ? `${o.issueId} → ${o.finalStatus}` : `Finished ${issue.id}`;
                                  })
                                }
                              >
                                ▶ Run
                              </button>
                            )}
                            {col.key === "inReview" && canMutate && (
                              <button
                                type="button"
                                className="btn btn-xs btn-ok"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  executeOp(`approve-${issue.id}`, async () => {
                                    await api.approveIssue({ issueId: issue.id });
                                    return `Approved ${issue.id}`;
                                  })
                                }
                              >
                                Approve
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={() => setDrawerIssueId(issue.id)}
                            >
                              Inspect
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              ))}
            </div>
          )}

          {/* ─── APPROVALS INBOX VIEW ────────────────────────────────────────── */}
          {view === "approvals" && (
            <div className="split-view">
              <aside className="split-list">
                <div className="panel-head">Decision Queue ({approvalQueue.length})</div>
                {approvalQueue.length === 0 ? (
                  <div className="empty-box">Nothing waiting for human review or promotion.</div>
                ) : (
                  approvalQueue.map(({ issue, kind }) => (
                    <button
                      key={issue.id}
                      type="button"
                      className={`list-item ${selectedApprovalId === issue.id ? "active" : ""}`}
                      onClick={() => setSelectedApprovalId(issue.id)}
                    >
                      <div className="list-item-top">
                        <span className="mono-sm">{issue.id}</span>
                        <span className={`badge ${kind === "review" ? "warn" : "info"}`}>
                          {kind === "review" ? "Needs Approval" : "Scout Proposal"}
                        </span>
                      </div>
                      <div className="list-item-title">{issue.title}</div>
                    </button>
                  ))
                )}
              </aside>

              <section className="split-detail">
                {!selectedApprovalId ? (
                  <div className="empty-box">Select an item on the left to inspect its diff, gate scores, and take action.</div>
                ) : (
                  (() => {
                    const entry = approvalQueue.find((a) => a.issue.id === selectedApprovalId);
                    if (!entry) return null;
                    return (
                      <div className="approval-detail">
                        <div className="approval-head">
                          <div>
                            <div className="mono-sm muted">{entry.issue.id}</div>
                            <h2>{entry.issue.title}</h2>
                          </div>
                          <div className="btn-group">
                            {entry.kind === "review" ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-ok"
                                  disabled={!canMutate || busyAction !== null}
                                  onClick={() =>
                                    executeOp(`approve-${entry.issue.id}`, async () => {
                                      await api.approveIssue({ issueId: entry.issue.id });
                                      return `Approved ${entry.issue.id}`;
                                    })
                                  }
                                >
                                  ✓ Approve Gate
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-primary"
                                  disabled={!canMutate || busyAction !== null}
                                  onClick={() =>
                                    executeOp(`merge-${entry.issue.id}`, async () => {
                                      const res = await api.mergeRef({ ref: entry.issue.id });
                                      return res.merge.summary ?? `Merged ${entry.issue.id}`;
                                    })
                                  }
                                >
                                  ⎇ Merge PR
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={!canMutate || busyAction !== null}
                                onClick={() =>
                                  executeOp(`promote-${entry.issue.id}`, async () => {
                                    await api.promoteScout(entry.issue.id);
                                    return `Promoted ${entry.issue.id} to Ready`;
                                  })
                                }
                              >
                                Promote to Ready
                              </button>
                            )}
                          </div>
                        </div>

                        {entry.issue.description && <p className="muted">{entry.issue.description}</p>}

                        {entry.kind === "review" && canMutate && (
                          <div className="feedback-box">
                            <textarea
                              className="input textarea"
                              rows={2}
                              placeholder="Request changes… (reopens issue and injects feedback into the worker's next run)"
                              value={approvalFeedback}
                              onChange={(e) => setApprovalFeedback(e.target.value)}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction !== null || !approvalFeedback.trim()}
                              onClick={() =>
                                executeOp(`rerun-${entry.issue.id}`, async () => {
                                  const text = approvalFeedback.trim();
                                  const r = await api.runTick({
                                    issueId: entry.issue.id,
                                    feedback: text,
                                    reopen: true,
                                  });
                                  setApprovalFeedback("");
                                  const o = r.outcomes[0];
                                  return o
                                    ? `Re-ran ${o.issueId} with feedback → ${o.finalStatus}`
                                    : `Re-run finished for ${entry.issue.id}`;
                                })
                              }
                            >
                              {busyAction === `rerun-${entry.issue.id}` ? "Re-running…" : "Request Changes & Re-run"}
                            </button>
                          </div>
                        )}

                        {(approvalVisuals?.artifacts.length ?? 0) > 0 && (
                          <div className="sub-section">
                            <h3>Visual Verification</h3>
                            <VisualGallery visuals={approvalVisuals} />
                          </div>
                        )}

                        <div className="sub-section">
                          <h3>Code Diff</h3>
                          <DiffViewer diff={approvalDiff} loading={approvalLoadingDiff} />
                        </div>

                        <div className="sub-section">
                          <h3>Execution & Gate Timeline</h3>
                          <WaterfallView events={approvalDetail?.events ?? []} />
                        </div>
                      </div>
                    );
                  })()
                )}
              </section>
            </div>
          )}

          {/* ─── RUNS & REPLAY VIEW ──────────────────────────────────────────── */}
          {view === "runs" && (
            <div className="stack">
              <EconomicsCharts
                history={snapshot?.state.history ?? []}
                spend24h={snapshot?.spend24h ?? 0}
                dailyCap={snapshot?.budgets?.max_cost_usd_per_day}
              />

              <div className="toolbar">
                <div className="toolbar-group">
                  <label className="field-label" htmlFor="run-select">Run Archive:</label>
                  <select
                    id="run-select"
                    className="input"
                    value={selectedRunId}
                    onChange={(e) => setSelectedRunId(e.target.value)}
                  >
                    <option value="live">Live tail (.factory/events.jsonl)</option>
                    {(snapshot?.savedRuns ?? []).map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.id} ({Math.max(1, Math.round(r.size / 1024))} KB)
                      </option>
                    ))}
                  </select>
                </div>
                <input
                  className="input"
                  placeholder="Filter events by issue, stage, or tool…"
                  value={eventFilter}
                  onChange={(e) => setEventFilter(e.target.value)}
                />
              </div>

              <div className="panel">
                <div className="panel-head">Stage Waterfall ({activeEvents.length} events)</div>
                <WaterfallView events={activeEvents} />
              </div>

              <div className="panel">
                <div className="panel-head">CloudEvents Stream ({filteredEvents.length})</div>
                <div className="event-list">
                  {filteredEvents.length === 0 ? (
                    <div className="empty-box">No matching events.</div>
                  ) : (
                    filteredEvents.slice(0, 150).map((ev) => {
                      const s = summarizeEvent(ev);
                      return (
                        <div
                          key={ev.id}
                          className="event-row"
                          onClick={() => ev.subject && setDrawerIssueId(ev.subject)}
                        >
                          <span className="mono-sm muted">{(ev.time ?? "").slice(11, 19)}</span>
                          <span className={`badge ${s.tone}`}>{s.badge}</span>
                          <span className="mono-sm accent">{ev.subject ?? "—"}</span>
                          <span className="event-text">{s.text}</span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ─── BLUEPRINT VIEW ──────────────────────────────────────────────── */}
          {view === "blueprint" && snapshot && (
            <div className="stack">
              <div className="panel">
                <div className="panel-head">
                  Pipeline Blueprint (click any stage to inspect)
                  {snapshot.postMergeStages.length > 0 && (
                    <span className="muted mono-sm"> · post_merge: {snapshot.postMergeStages.join(" → ")}</span>
                  )}
                </div>
                <BlueprintGraph
                  nodes={snapshot.graph.nodes}
                  edges={snapshot.graph.edges}
                  events={snapshot.events}
                  selectedStage={selectedStage}
                  onSelectStage={setSelectedStage}
                />
              </div>

              {activeStageMeta && (
                <div className="panel">
                  <div className="panel-head">Stage Detail: {activeStageMeta.stage}</div>
                  <pre className="code-block">{JSON.stringify(activeStageMeta, null, 2)}</pre>
                </div>
              )}

              <div className="grid-2">
                <div className="panel">
                  <div className="panel-head">Workers ({snapshot.workers.length})</div>
                  <table className="table">
                    <thead>
                      <tr><th>ID</th><th>Plugin</th><th>Model</th><th>Transport</th></tr>
                    </thead>
                    <tbody>
                      {snapshot.workers.map((w) => (
                        <tr key={w.id}>
                          <td className="mono-sm">{w.id}</td>
                          <td><span className="badge purple">{w.plugin}</span></td>
                          <td className="mono-sm">{w.model ?? "default"}</td>
                          <td className="mono-sm muted">{w.transport ?? "native"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="panel">
                  <div className="panel-head">Gates ({snapshot.gates.length})</div>
                  <table className="table">
                    <thead>
                      <tr><th>ID</th><th>Plugin</th><th>Details</th></tr>
                    </thead>
                    <tbody>
                      {snapshot.gates.map((g) => (
                        <tr key={g.id}>
                          <td className="mono-sm">{g.id}</td>
                          <td><span className="badge warn">{g.plugin}</span></td>
                          <td className="mono-sm muted">
                            {g.command ?? g.mode ?? (g.hiddenFromWorkers ? "hidden holdout" : "configured")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ─── BENCHMARKS VIEW ─────────────────────────────────────────────── */}
          {view === "benchmarks" && (
            <div className="stack">
              <div className="panel">
                <div className="panel-head">Run OFS Benchmark Suite (`ffimpl bench`)</div>
                <div className="bench-form">
                  <input
                    className="input"
                    placeholder="Suite path (benchmarks/suite.yaml)"
                    value={benchSuite}
                    onChange={(e) => setBenchSuite(e.target.value)}
                  />
                  <input
                    className="input"
                    placeholder="Compare plugins (e.g. claude-code,opencode,pi)"
                    value={benchCompare}
                    onChange={(e) => setBenchCompare(e.target.value)}
                  />
                  <input
                    className="input"
                    placeholder="Models (e.g. claude-sonnet-4-6,claude-opus-4-6)"
                    value={benchModels}
                    onChange={(e) => setBenchModels(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!canMutate || busyAction !== null}
                    onClick={() =>
                      executeOp("bench", async () => {
                        const res = await api.runBench({
                          suite: benchSuite.trim() || undefined,
                          compare: benchCompare.trim() || undefined,
                          models: benchModels.trim() || undefined,
                        });
                        return `Benchmark "${res.report.suiteName}" finished (${res.report.variants.length} variant(s))`;
                      })
                    }
                  >
                    {busyAction === "bench" ? "Benchmarking…" : "Run Benchmark"}
                  </button>
                </div>
              </div>

              {(snapshot?.benchmarks ?? []).length === 0 ? (
                <div className="empty-box">
                  No benchmark scorecards saved under <code>.factory/bench/</code> yet. Run{" "}
                  <code>ffimpl bench --compare claude-code,opencode</code> or launch one above.
                </div>
              ) : (
                snapshot!.benchmarks.map((b) => (
                  <div key={b.benchId} className="panel">
                    <div className="panel-head">
                      <span>{b.suiteName}</span>
                      <span className="mono-sm muted">
                        {b.benchId} · {b.tasks.length} task(s) · {b.variants.length} variant(s)
                      </span>
                    </div>
                    <table className="table">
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
                        {b.summaries.map((s) => (
                          <tr key={s.variantId}>
                            <td className="mono-sm">{s.label}</td>
                            <td>
                              <div className="pass-bar-cell">
                                <div className="meter narrow">
                                  <div className={`meter-fill ${s.passRate >= 80 ? "ok" : s.passRate >= 50 ? "warn" : "fail"}`} style={{ width: `${s.passRate}%` }} />
                                </div>
                                <span className="mono-sm">{s.passed}/{s.total} ({s.passRate}%)</span>
                              </div>
                            </td>
                            <td className="mono-sm">{s.avgAttempts}</td>
                            <td className="mono-sm">{(s.avgWallTimeMs / 1000).toFixed(1)}s</td>
                            <td className="mono-sm">${s.totalCostUsd.toFixed(4)}</td>
                            <td className="mono-sm">{s.costPerSolvedUsd !== null ? `$${s.costPerSolvedUsd.toFixed(4)}` : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))
              )}
            </div>
          )}

          {/* ─── CASSETTES & REGRESSION MATRIX VIEW ──────────────────────────── */}
          {view === "cassettes" && (
            <CassettePanel
              cassettes={cassettes}
              canMutate={canMutate}
              onRefresh={refreshCassettes}
              onNotify={showToast}
            />
          )}

          {/* ─── DOCTOR & CONFIG VIEW ────────────────────────────────────────── */}
          {view === "config" && (
            <div className="stack">
              <div className="panel">
                <div className="panel-head">
                  <span>Agent Readiness Scorecard (8 Pillars · L1–L5)</span>
                  {readiness && (
                    <span className={`badge ${readiness.overallScore >= 73 ? "ok" : readiness.overallScore >= 55 ? "warn" : "fail"}`}>
                      {readiness.level.tag} {readiness.level.name} · {readiness.overallScore}/100
                    </span>
                  )}
                </div>
                {!readiness ? (
                  <div className="empty-box">Computing repository Agent Readiness…</div>
                ) : (
                  <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 12 }}>
                    <div className="muted">{readiness.level.summary}</div>
                    <div className="checks-grid" style={{ padding: 0 }}>
                      {readiness.pillars.map((p) => (
                        <div key={p.id} className="check-card">
                          <div className="check-head">
                            <strong>{p.name}</strong>
                            <span className={`badge ${p.score >= 75 ? "ok" : p.score >= 50 ? "warn" : "fail"}`}>
                              {p.score}% ({p.passed}/{p.total})
                            </span>
                          </div>
                          <div className="meter" style={{ margin: "6px 0" }}>
                            <div
                              className={`meter-fill ${p.score >= 75 ? "ok" : p.score >= 50 ? "warn" : "fail"}`}
                              style={{ width: `${p.score}%` }}
                            />
                          </div>
                          <div className="mono-sm muted">
                            {p.checks
                              .filter((c) => !c.passed)
                              .map((c) => `✗ ${c.label}`)
                              .slice(0, 2)
                              .join(" · ") || "✓ All checks passed"}
                          </div>
                        </div>
                      ))}
                    </div>
                    {readiness.recommendations.length > 0 && (
                      <div className="mono-sm muted">
                        <strong>Top next steps:</strong>{" "}
                        {readiness.recommendations
                          .slice(0, 3)
                          .map((r) => `${r.label}${r.autoFixable ? " [--fix]" : ""}`)
                          .join(" · ")}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="panel">
                <div className="panel-head">Environment & Doctor Checks</div>
                {!doctor ? (
                  <div className="empty-box">Loading doctor checks…</div>
                ) : (
                  <div className="checks-grid">
                    {doctor.checks.map((c) => (
                      <div key={c.name} className="check-card">
                        <div className="check-head">
                          <strong>{c.name}</strong>
                          <span className={`badge ${c.status}`}>{c.status}</span>
                        </div>
                        <div className="mono-sm muted">{c.detail}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {doctor && (
                <div className="grid-2">
                  <div className="panel">
                    <div className="panel-head">Trust Boundary & Webhooks</div>
                    <div className="kv-list">
                      <div><span className="muted">Webhook HMAC</span><span className="mono-sm">{doctor.webhooks.configured ? "configured" : "disabled"}</span></div>
                      <div><span className="muted">GitHub Webhook</span><code>POST {doctor.webhooks.githubPath}</code></div>
                      <div><span className="muted">Linear Webhook</span><code>POST {doctor.webhooks.linearPath}</code></div>
                      <div><span className="muted">Webhook Triggers</span><span className="mono-sm">{doctor.scheduler.webhookHits}</span></div>
                      {doctor.scheduler.lastWebhookSummary && (
                        <div><span className="muted">Last Webhook</span><span className="mono-sm">{doctor.scheduler.lastWebhookSummary}</span></div>
                      )}
                    </div>
                    {doctor.trust && (
                      <pre className="code-block">{JSON.stringify(doctor.trust, null, 2)}</pre>
                    )}
                  </div>

                  <div className="panel">
                    <div className="panel-head">factory.yml (Secrets Redacted)</div>
                    <pre className="code-block tall">{doctor.configYaml ?? "Config loaded programmatically."}</pre>
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* ─── ISSUE DETAIL & DIFF DRAWER ──────────────────────────────────────── */}
      <IssueDrawer
        issueId={drawerIssueId}
        issueMeta={issues.find((i) => i.id === drawerIssueId)}
        canMutate={canMutate}
        onClose={() => setDrawerIssueId(null)}
        onActionComplete={async (msg) => {
          showToast(msg.startsWith("Error:") ? "err" : "ok", msg);
          await refreshBacklog();
        }}
      />

      {/* ─── NEW ISSUE MODAL ─────────────────────────────────────────────────── */}
      {showNewIssue && (
        <div className="drawer-backdrop" onClick={() => setShowNewIssue(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>New Backlog Issue</h2>
              <button type="button" className="btn btn-xs" onClick={() => setShowNewIssue(false)}>
                ✕
              </button>
            </div>
            <form className="modal-form" onSubmit={handleCreateIssue}>
              <label className="field-label">Title</label>
              <input
                className="input"
                required
                placeholder="Fix null dereference in session parser"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                autoFocus
              />
              <label className="field-label">Description / Acceptance Criteria</label>
              <textarea
                className="input textarea"
                rows={4}
                placeholder="Describe expected behavior, edge cases, and tests…"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
              />
              <div className="form-row">
                <div>
                  <label className="field-label">Labels (comma-separated)</label>
                  <input
                    className="input"
                    placeholder="factory:ready, bug"
                    value={newLabels}
                    onChange={(e) => setNewLabels(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">Priority</label>
                  <select
                    className="input"
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as "low" | "medium" | "high")}
                  >
                    <option value="high">high</option>
                    <option value="medium">medium</option>
                    <option value="low">low</option>
                  </select>
                </div>
              </div>
              <label className="field-label">Depends On (optional issue IDs, comma-separated)</label>
              <input
                className="input"
                placeholder="GH-12, GH-14"
                value={newDependsOn}
                onChange={(e) => setNewDependsOn(e.target.value)}
              />
              <div className="modal-actions">
                <button type="button" className="btn" onClick={() => setShowNewIssue(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={busyAction !== null || !newTitle.trim()}>
                  Create Issue
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
