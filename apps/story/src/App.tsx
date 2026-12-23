import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildOtlpTracePayload,
  createVirtualPluginRegistry,
  exportGraphToDot,
  exportGraphToMermaid,
  FactoryCloudEvent,
  FactoryEngine,
  FactoryRunReport,
  MemoryStateStore,
  parseFactoryYaml,
  VirtualChaosConfig,
  VirtualFactoryWorld,
} from "@ffimpl/core";
import { CHAPTERS } from "./chapters";
import { ConfigDiffPane } from "./ConfigDiffPane";
import { DevOpsBridgeView } from "./DevOpsBridgeView";
import { FoundationsView } from "./FoundationsView";
import { RoadmapView } from "./RoadmapView";
import { SecurityView } from "./SecurityView";
import { ToolsView } from "./ToolsView";
import {
  analyzeSafeguards,
  CHAOS_FAULTS,
  ChaosFaultKey,
  decodeShareHash,
  encodeShareHash,
  PLAYGROUND_SNIPPETS,
  SafeguardKey,
} from "./playground";
import { TopologyGraph } from "./TopologyGraph";

type InspectorTab = "events" | "backlog" | "workspace" | "export";
type StoryView =
  | { kind: "foundations" }
  | { kind: "chapter"; index: number }
  | { kind: "bridge" }
  | { kind: "security" }
  | { kind: "roadmap" }
  | { kind: "tools"; tab?: "converter" | "trace" | "preview" | "readiness" };

function loadInitialState(): {
  view: StoryView;
  customYaml?: string;
  chaos: VirtualChaosConfig;
  hasCustomSpec: boolean;
} {
  if (typeof window === "undefined") {
    return { view: { kind: "foundations" }, chaos: {}, hasCustomSpec: false };
  }
  const decoded = decodeShareHash(window.location.hash);
  if (!decoded) {
    return { view: { kind: "foundations" }, chaos: {}, hasCustomSpec: false };
  }
  if (decoded.view === "foundations") {
    return { view: { kind: "foundations" }, chaos: {}, hasCustomSpec: false };
  }
  if (decoded.view === "bridge") {
    return { view: { kind: "bridge" }, chaos: {}, hasCustomSpec: false };
  }
  if (decoded.view === "security") {
    return { view: { kind: "security" }, chaos: {}, hasCustomSpec: false };
  }
  if (decoded.view === "roadmap") {
    return { view: { kind: "roadmap" }, chaos: {}, hasCustomSpec: false };
  }
  if (decoded.view === "tools") {
    return { view: { kind: "tools" }, chaos: {}, hasCustomSpec: false };
  }
  const idx = CHAPTERS.findIndex(
    (c) => c.id === decoded.chapterId || c.number === decoded.chapterId
  );
  if (idx < 0) {
    return { view: { kind: "foundations" }, chaos: {}, hasCustomSpec: false };
  }
  return {
    view: { kind: "chapter", index: idx },
    customYaml: decoded.yaml,
    chaos: decoded.chaos ?? {},
    hasCustomSpec: Boolean(decoded.yaml),
  };
}

function eventToActiveNode(ev: FactoryCloudEvent | undefined): {
  nodeId?: string;
  edgeKind?: "flow" | "retry" | "feedback";
} {
  if (!ev) return {};
  const d = ev.data as Record<string, unknown>;
  switch (ev.type) {
    case "factory.issue.claimed":
    case "factory.issue.deferred":
    case "factory.issue.opened":
    case "factory.merge.skipped":
    case "factory.scout.started":
    case "factory.scout.skipped":
    case "factory.scout.completed":
      return { nodeId: "backlog", edgeKind: ev.type === "factory.issue.opened" || ev.type === "factory.scout.completed" ? "feedback" : "flow" };
    case "factory.sandbox.created":
    case "factory.sandbox.cleaned":
      return { nodeId: "sandbox", edgeKind: "flow" };
    case "factory.sandbox.merged":
    case "factory.merge.started":
    case "factory.merge.completed":
    case "factory.post_merge.started":
    case "factory.post_merge.completed":
    case "factory.probe.run.started":
    case "factory.probe.run.completed":
      return { nodeId: "repo", edgeKind: "flow" };
    case "factory.stage.started":
    case "factory.stage.completed":
    case "factory.gate.evaluated":
    case "factory.deploy.completed":
    case "factory.probe.evaluated":
      return { nodeId: d.stage ? `stage:${String(d.stage)}` : undefined, edgeKind: "flow" };
    case "factory.retry.triggered":
      return { nodeId: d.toStage ? `stage:${String(d.toStage)}` : undefined, edgeKind: "retry" };
    default:
      return {};
  }
}

function summarizeEvent(ev: FactoryCloudEvent): { badge: string; tone: string; text: string } {
  const d = ev.data as Record<string, unknown>;
  switch (ev.type) {
    case "factory.plan.created":
      return {
        badge: "PLAN",
        tone: "info",
        text: `Planned ${String(d.pendingCount)} pending issue(s) across [${((d.stages as string[]) ?? []).join(" → ")}]`,
      };
    case "factory.issue.claimed":
      return { badge: "CLAIM", tone: "info", text: `Claimed ${String(d.issueId)}: ${String(d.title)}` };
    case "factory.issue.deferred":
      return {
        badge: "DEFERRED",
        tone: "amber",
        text: `Deferred ${String(d.issueId)}: ${String(d.title)} (waiting on ${((d.waitingOn as string[]) ?? []).join(", ")})`,
      };
    case "factory.merge.started":
      return {
        badge: "MERGING",
        tone: "info",
        text: `Merging ${String(d.ref)}${d.dryRun ? " (dry-run)" : ""} via ${String(d.plugin ?? "target")}`,
      };
    case "factory.merge.completed":
      return {
        badge: d.dryRun ? "DRY-RUN" : d.merged ? "MERGED" : "MERGE FAIL",
        tone: d.dryRun ? "amber" : d.merged ? "green" : "red",
        text: String(d.summary ?? d.ref),
      };
    case "factory.merge.skipped":
      return {
        badge: "REVIEW",
        tone: "amber",
        text: `${String(d.issueId ?? "")}: ${String(d.reason ?? "awaiting approval/checks")}`,
      };
    case "factory.post_merge.started":
      return {
        badge: "POST-MERGE",
        tone: "info",
        text: `Verifying ${String(d.branch ?? "main")}${d.commitSha ? ` @ ${String(d.commitSha).slice(0, 7)}` : ""}${d.prNumber ? ` (PR #${String(d.prNumber)})` : ""}`,
      };
    case "factory.post_merge.completed":
      return {
        badge: d.healthy ? "MAIN OK" : "REGRESSION",
        tone: d.healthy ? "green" : "red",
        text: d.healthy
          ? `Post-merge healthy (${String(d.stagesRun ?? 0)} stage(s) passed)`
          : `Post-merge failed${((d.openedIssueIds as string[]) ?? []).length ? ` — opened ${((d.openedIssueIds as string[]) ?? []).join(", ")}` : ""}`,
      };
    case "factory.probe.run.started":
      return {
        badge: "PROBING",
        tone: "info",
        text: `Running outer probes on ${String(d.branch ?? "main")} (${((d.probeIds as string[]) ?? []).join(", ")})`,
      };
    case "factory.probe.run.completed":
      return {
        badge: d.healthy ? "PROBES OK" : "DRIFT",
        tone: d.healthy ? "green" : "red",
        text: d.healthy
          ? `All ${String(d.checked ?? 0)} probe(s) healthy`
          : `${String(d.failed ?? 0)}/${String(d.checked ?? 0)} probe(s) failed${((d.openedIssueIds as string[]) ?? []).length ? ` — opened ${((d.openedIssueIds as string[]) ?? []).join(", ")}` : ""}`,
      };
    case "factory.budget.halted":
      return {
        badge: "HALTED",
        tone: "red",
        text: String(d.reason ?? "Budget or failure circuit breaker tripped"),
      };
    case "factory.scout.started":
      return {
        badge: "SCOUT",
        tone: "info",
        text: `Scouting next work via ${String(d.workerId ?? "scout")} (mode=${String(d.mode ?? "propose")}${d.dryRun ? ", dry-run" : ""})`,
      };
    case "factory.scout.skipped":
      return {
        badge: "SCOUT SKIP",
        tone: "muted",
        text: String(d.reason ?? "Scout skipped"),
      };
    case "factory.scout.completed":
      return {
        badge: "PROPOSED",
        tone: "teal",
        text: `Scout proposed ${String(d.proposedCount ?? 0)} issue(s)${((d.createdIds as string[]) ?? []).length ? ` (${((d.createdIds as string[]) ?? []).join(", ")})` : ""}`,
      };
    case "factory.sandbox.created":
      return {
        badge: "SANDBOX",
        tone: "teal",
        text: `Branch ${String(d.branch)} (isolated=${String(d.isolated)}${d.hasAgentsMd ? ", AGENTS.md loaded" : ""}${d.hasCatalogInfo ? ", catalog-info.yaml loaded" : ""})`,
      };
    case "factory.worker.invoked":
      return {
        badge: "WORKER",
        tone: "purple",
        text: `${String(d.workerId)} (${String(d["gen_ai.request.model"] ?? d.plugin)}) · attempt ${String(d.attempt)}${(d.skillsLoaded as string[] | undefined)?.length ? ` · skills: ${(d.skillsLoaded as string[]).join(", ")}` : ""}`,
      };
    case "factory.worker.completed": {
      const inTok = Number(d["gen_ai.usage.input_tokens"] ?? 0);
      const outTok = Number(d["gen_ai.usage.output_tokens"] ?? 0);
      const tokStr = inTok + outTok > 0 ? ` (${inTok + outTok} tok)` : "";
      return { badge: "PATCH", tone: "purple", text: `${String(d.summary)}${tokStr}` };
    }
    case "factory.gate.evaluated": {
      const ok = Boolean(d.passed);
      const needsHuman = Boolean(d.needsHuman);
      const holdout = d.hiddenFromWorkers ? " [HOLDOUT]" : "";
      return {
        badge: ok ? "PASS" : needsHuman ? "HUMAN" : "FAIL",
        tone: ok ? "green" : needsHuman ? "amber" : "red",
        text: `${String(d.gateId)}${holdout}: ${String(d.reason)}`,
      };
    }
    case "factory.retry.triggered":
      return {
        badge: "RETRY",
        tone: "amber",
        text: `Self-heal loop: ${String(d.fromStage)} → ${String(d.toStage)} (retry ${String(d.retryNumber)}/${String(d.maxRetries)})`,
      };
    case "factory.issue.decomposed":
      return { badge: "SPLIT", tone: "info", text: String(d.summary) };
    case "factory.sandbox.merged":
      return {
        badge: "MERGE",
        tone: "green",
        text: `Merged ${String(d.branch)} → ${String(d.targetBranch)} (${String(d.commitSha)})`,
      };
    case "factory.deploy.completed":
      return {
        badge: "DEPLOY",
        tone: "green",
        text: `Released ${String(d.releaseId)} → ${String(d.environment)} (${String(d.location)})`,
      };
    case "factory.probe.evaluated":
      return {
        badge: d.healthy ? "HEALTHY" : "ALERT",
        tone: d.healthy ? "green" : "red",
        text: `${String(d.probeId)}: ${String(d.summary)}`,
      };
    case "factory.issue.opened":
      return {
        badge: "NEW ISSUE",
        tone: "amber",
        text: `Auto-filed ${String(d.issueId)}: ${String(d.title)}`,
      };
    case "factory.issue.completed":
      return {
        badge: "DONE",
        tone: "green",
        text: `Completed ${String(d.issueId)} in ${String(d.attempts)} attempt(s)${d.reason ? ` — ${String(d.reason)}` : ""}`,
      };
    case "factory.issue.blocked":
      return {
        badge: "HALTED",
        tone: "amber",
        text: `${String(d.issueId)} → ${String(d.finalStatus)}: ${String(d.reason)}`,
      };
    case "factory.twin.started":
      return {
        badge: "TWIN UP",
        tone: "teal",
        text: `Started Digital Twin "${String(d.twinName)}" (${String(d.plugin)})${d.url ? ` @ ${String(d.url)}` : ""}`,
      };
    case "factory.twin.stopped":
      return {
        badge: "TWIN STOP",
        tone: "muted",
        text: `Tore down Digital Twin "${String(d.twinName)}"`,
      };
    case "factory.lease.skipped":
      return {
        badge: "LEASE",
        tone: "muted",
        text: `Skipped ${String(d.issueId)}: ${String(d.reason)}`,
      };
    case "factory.run.completed":
      return {
        badge: "CONVERGED",
        tone: "green",
        text: `Run finished: ${String(d.succeeded)}/${String(d.processed)} done · ${String(d.totalTokensUsed)} tokens`,
      };
    default:
      return { badge: ev.type.replace("factory.", "").toUpperCase(), tone: "muted", text: JSON.stringify(d) };
  }
}

export function App() {
  const initialRef = useRef<ReturnType<typeof loadInitialState> | null>(null);
  if (!initialRef.current) {
    initialRef.current = loadInitialState();
  }
  const initial = initialRef.current;

  const [view, setView] = useState<StoryView>(initial.view);
  const chapterIdx = view.kind === "chapter" ? view.index : 0;
  const chapter = CHAPTERS[chapterIdx];
  const prevChapter = chapterIdx > 0 ? CHAPTERS[chapterIdx - 1] : undefined;
  const coreChapters = CHAPTERS.filter((c) => !c.bonus);
  const bonusChapters = CHAPTERS.filter((c) => c.bonus);

  const [yaml, setYaml] = useState(initial.customYaml ?? chapter.yaml);
  const [chaos, setChaos] = useState<VirtualChaosConfig>(initial.chaos);
  const [forceEditToken, setForceEditToken] = useState(initial.hasCustomSpec ? 1 : 0);
  const [shareCopied, setShareCopied] = useState(false);

  const [activeTab, setActiveTab] = useState<InspectorTab>("events");
  const [worldSnapshot, setWorldSnapshot] = useState<VirtualFactoryWorld | null>(null);
  const [report, setReport] = useState<FactoryRunReport | null>(null);
  const [importedEvents, setImportedEvents] = useState<FactoryCloudEvent[] | null>(null);
  const [visibleCount, setVisibleCount] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [selectedEventIdx, setSelectedEventIdx] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stateStoreRef = useRef<MemoryStateStore>(new MemoryStateStore());
  const worldRef = useRef<VirtualFactoryWorld | null>(null);
  const isFirstChapterSync = useRef(true);

  const selectChapter = (idx: number) => {
    setView({ kind: "chapter", index: idx });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Sync YAML & reset run whenever active chapter switches (preserve initial shared spec on first mount)
  useEffect(() => {
    if (isFirstChapterSync.current) {
      isFirstChapterSync.current = false;
      return;
    }
    setYaml(chapter.yaml);
    setReport(null);
    setImportedEvents(null);
    setWorldSnapshot(null);
    worldRef.current = null;
    stateStoreRef.current = new MemoryStateStore();
    setVisibleCount(0);
    setIsPlaying(false);
    setSelectedEventIdx(null);
  }, [chapter]);

  // Keep browser URL hash subtly synced with view/chapter/chaos/spec
  useEffect(() => {
    if (typeof window === "undefined") return;
    const hash = encodeShareHash(
      view.kind === "chapter"
        ? { view: "chapter", chapterId: chapter.id, yaml, chaos }
        : { view: view.kind },
      chapter.yaml
    );
    if (window.location.hash !== hash) {
      window.history.replaceState(null, "", hash);
    }
  }, [view, chapter, yaml, chaos]);

  // Live parse & graph build on every edit!
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, ...parseFactoryYaml(yaml) };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
    }
  }, [yaml]);

  const safeguards = useMemo(
    () => (parsed.ok ? analyzeSafeguards(parsed.config) : null),
    [parsed]
  );

  const activeChaosCount = useMemo(
    () => CHAOS_FAULTS.filter((f) => Boolean(chaos[f.key])).length,
    [chaos]
  );

  const events = importedEvents ?? (report ? [...report.events] : []);
  const shownEvents = events.slice(0, visibleCount);
  const currentEvent =
    selectedEventIdx !== null ? shownEvents[selectedEventIdx] : shownEvents[shownEvents.length - 1];
  const activeVisual = eventToActiveNode(currentEvent);

  // Playback timer
  useEffect(() => {
    if (!isPlaying) return;
    if (visibleCount >= events.length) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setVisibleCount((c) => Math.min(c + 1, events.length));
      setSelectedEventIdx(null);
    }, 480);
    return () => window.clearTimeout(timer);
  }, [isPlaying, visibleCount, events.length]);

  const clearRun = () => {
    setReport(null);
    setWorldSnapshot(null);
    worldRef.current = null;
    setVisibleCount(0);
    setIsPlaying(false);
    setSelectedEventIdx(null);
  };

  const toggleChaosFault = (key: ChaosFaultKey) => {
    setChaos((prev) => ({ ...prev, [key]: !prev[key] }));
    clearRun();
  };

  const applySafeguardFix = (safeguardKey: SafeguardKey) => {
    if (!parsed.ok) return;
    const snip = PLAYGROUND_SNIPPETS.find((s) => s.id === safeguardKey);
    if (!snip) return;
    const next = snip.apply(yaml, parsed.config);
    if (next !== yaml) {
      setYaml(next);
      setForceEditToken((n) => n + 1);
      clearRun();
    }
  };

  const handleCopyShareLink = () => {
    const hash = encodeShareHash(
      view.kind === "chapter"
        ? { view: "chapter", chapterId: chapter.id, yaml, chaos }
        : { view: view.kind },
      chapter.yaml
    );
    window.history.replaceState(null, "", hash);
    const fullUrl = `${window.location.origin}${window.location.pathname}${hash}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(fullUrl).catch(() => undefined);
    }
    setShareCopied(true);
    window.setTimeout(() => setShareCopied(false), 2000);
  };

  const runLiveEngine = async (autoPlay: boolean) => {
    if (!parsed.ok) return;
    setImportedEvents(null);
    const world = new VirtualFactoryWorld(chapter.seed, chaos);
    const stateStore = new MemoryStateStore();
    worldRef.current = world;
    stateStoreRef.current = stateStore;
    const registry = createVirtualPluginRegistry(world);
    const engine = new FactoryEngine(parsed.config, registry);
    const runReport = await engine.run({ stateStore });
    setWorldSnapshot(world);
    setReport(runReport);
    setSelectedEventIdx(null);
    if (autoPlay) {
      setVisibleCount(1);
      setIsPlaying(true);
    } else {
      setVisibleCount(runReport.events.length);
      setIsPlaying(false);
    }
  };

  const approveAndResume = async (issueId: string) => {
    if (!parsed.ok || !worldRef.current) return;
    const stateStore = stateStoreRef.current;
    await stateStore.recordApproval(parsed.config.name, {
      issueId,
      gateId: "*",
      approvedBy: "browser-operator",
      approvedAt: new Date().toISOString(),
    });
    const registry = createVirtualPluginRegistry(worldRef.current);
    const engine = new FactoryEngine(parsed.config, registry);
    const resumed = await engine.run({ stateStore });
    const prevEvents = report ? [...report.events] : [];
    const combined: FactoryRunReport = {
      ...resumed,
      events: [...prevEvents, ...resumed.events],
      totalTokensUsed: (report?.totalTokensUsed ?? 0) + resumed.totalTokensUsed,
      totalCostUsd: Number(((report?.totalCostUsd ?? 0) + resumed.totalCostUsd).toFixed(6)),
    };
    setWorldSnapshot(worldRef.current);
    setReport(combined);
    setSelectedEventIdx(null);
    setVisibleCount(prevEvents.length + 1);
    setIsPlaying(true);
  };

  const pausedIssues = useMemo(
    () => (worldSnapshot?.issues ?? []).filter((i) => i.status === "in_review"),
    [worldSnapshot, report]
  );

  const uncaughtChaos = useMemo(
    () => (worldSnapshot ? worldSnapshot.getUncaughtChaosFindings() : []),
    [worldSnapshot, report]
  );

  const runCompletedAndVisible = Boolean(report) && visibleCount >= events.length;
  const allIssuesDone =
    Boolean(report) &&
    report!.outcomes.length > 0 &&
    report!.outcomes.every((o) => o.finalStatus === "done");

  const handleImportJsonl = async (file: File) => {
    const text = await file.text();
    const parsedEvents = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as FactoryCloudEvent);
    if (view.kind !== "chapter") {
      setView({ kind: "chapter", index: 0 });
    }
    setImportedEvents(parsedEvents);
    setReport(null);
    setVisibleCount(1);
    setIsPlaying(true);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <button
          type="button"
          className="brand"
          onClick={() => {
            setView({ kind: "foundations" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          title="Back to 00 Foundations"
        >
          <div>
            <h1>FactoryFactoryImpl</h1>
            <p>A growing software factory from first principles — real engine live in-browser</p>
          </div>
        </button>

        <nav className="chapter-nav" aria-label="Story Chapters">
          <button
            type="button"
            className={`chapter-tab ${view.kind === "foundations" ? "active" : ""}`}
            onClick={() => {
              setView({ kind: "foundations" });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <span className="ch-num">00</span>
            <span className="ch-name">Foundations</span>
          </button>

          {coreChapters.map((ch) => {
            const idx = CHAPTERS.indexOf(ch);
            return (
              <button
                key={ch.id}
                type="button"
                className={`chapter-tab ${view.kind === "chapter" && idx === chapterIdx ? "active" : ""}`}
                onClick={() => selectChapter(idx)}
              >
                <span className="ch-num">{ch.number}</span>
                <span className="ch-name">{ch.shortTitle}</span>
              </button>
            );
          })}

          <button
            type="button"
            className={`chapter-tab ${view.kind === "bridge" ? "active" : ""}`}
            onClick={() => {
              setView({ kind: "bridge" });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <span className="ch-num">07</span>
            <span className="ch-name">DevOps Bridge</span>
          </button>

          {bonusChapters.length > 0 && <span className="nav-divider" aria-hidden="true" />}

          {bonusChapters.map((ch) => {
            const idx = CHAPTERS.indexOf(ch);
            return (
              <button
                key={ch.id}
                type="button"
                className={`chapter-tab bonus-tab ${view.kind === "chapter" && idx === chapterIdx ? "active" : ""}`}
                onClick={() => selectChapter(idx)}
              >
                <span className="ch-num">{ch.number}</span>
                <span className="ch-name">{ch.shortTitle}</span>
              </button>
            );
          })}

          <span className="nav-divider" aria-hidden="true" />

          <button
            type="button"
            className={`chapter-tab ${view.kind === "security" ? "active" : ""}`}
            onClick={() => {
              setView({ kind: "security" });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <span className="ch-num">🛡</span>
            <span className="ch-name">Security</span>
          </button>

          <button
            type="button"
            className={`chapter-tab ${view.kind === "roadmap" ? "active" : ""}`}
            onClick={() => {
              setView({ kind: "roadmap" });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <span className="ch-num">◷</span>
            <span className="ch-name">Roadmap</span>
          </button>

          <button
            type="button"
            className={`chapter-tab ${view.kind === "tools" ? "active" : ""}`}
            onClick={() => {
              setView({ kind: "tools" });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <span className="ch-num">⌘</span>
            <span className="ch-name">Tools</span>
          </button>
        </nav>

        <div className="topbar-right">
          <input
            ref={fileInputRef}
            type="file"
            accept=".jsonl,.json"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImportJsonl(f);
            }}
          />
          <button
            type="button"
            className="ghost-btn"
            onClick={() => fileInputRef.current?.click()}
            title="Replay a real .factory/events.jsonl file produced by the CLI"
          >
            ↑ Import CLI Trace
          </button>
        </div>
      </header>

      <div className="dev-disclaimer" role="note" aria-label="Early development notice">
        <span className="dev-disclaimer-tag">EARLY DEVELOPMENT</span>
        <span className="dev-disclaimer-text">
          FactoryFactoryImpl (<code>ffimpl</code>) is an experimental, pre-1.0 reference
          implementation built for learning and exploration —{" "}
          <strong>not suitable for production use</strong>.{" "}
          <button
            type="button"
            className="dev-disclaimer-link"
            onClick={() => {
              setView({ kind: "roadmap" });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            Known limitations &amp; roadmap →
          </button>
        </span>
      </div>

      {view.kind === "foundations" && (
        <FoundationsView
          onSelectChapter={selectChapter}
          onGoToSecurity={() => {
            setView({ kind: "security" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onGoToTools={(tab) => {
            setView({ kind: "tools", tab: tab ?? "preview" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      )}

      {view.kind === "bridge" && (
        <DevOpsBridgeView
          onSelectChapter={selectChapter}
          onGoToFoundations={() => {
            setView({ kind: "foundations" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onGoToSecurity={() => {
            setView({ kind: "security" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onGoToRoadmap={() => {
            setView({ kind: "roadmap" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      )}

      {view.kind === "roadmap" && (
        <RoadmapView
          onGoToFoundations={() => {
            setView({ kind: "foundations" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onGoToSecurity={() => {
            setView({ kind: "security" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      )}

      {view.kind === "security" && (
        <SecurityView
          onGoToBridge={() => {
            setView({ kind: "bridge" });
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onSelectChapter={selectChapter}
        />
      )}

      {view.kind === "tools" && <ToolsView key={view.tab ?? "converter"} initialTab={view.tab} />}

      {view.kind === "chapter" && (
        <>
          <main className="split-grid">
            <ConfigDiffPane
              chapter={chapter}
              prevChapter={prevChapter}
              yaml={yaml}
              parsedConfig={parsed.ok ? parsed.config : undefined}
              onChangeYaml={(next) => {
                setYaml(next);
                clearRun();
              }}
              onResetYaml={() => {
                setYaml(chapter.yaml);
                clearRun();
              }}
              onCopyShareLink={handleCopyShareLink}
              shareCopied={shareCopied}
              parseError={parsed.ok ? undefined : parsed.error}
              warnings={parsed.ok ? parsed.graph.warnings : []}
              forceEditToken={forceEditToken}
            />

            <section className="pane right-pane">
              <div className="control-bar">
                <div className="control-group">
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={!parsed.ok}
                    onClick={() => void runLiveEngine(true)}
                  >
                    ▶ Run & Animate
                  </button>
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={!parsed.ok}
                    onClick={() => void runLiveEngine(false)}
                  >
                    ⚡ Run Instant
                  </button>
                  {events.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => setIsPlaying((p) => !p)}
                      >
                        {isPlaying ? "⏸ Pause" : "▶ Resume"}
                      </button>
                      <button
                        type="button"
                        className="secondary-btn"
                        disabled={visibleCount <= 1}
                        onClick={() => {
                          setIsPlaying(false);
                          setVisibleCount((c) => Math.max(1, c - 1));
                        }}
                      >
                        ← Step
                      </button>
                      <button
                        type="button"
                        className="secondary-btn"
                        disabled={visibleCount >= events.length}
                        onClick={() => {
                          setIsPlaying(false);
                          setVisibleCount((c) => Math.min(events.length, c + 1));
                        }}
                      >
                        Step →
                      </button>
                    </>
                  )}
                </div>
                <div className="step-counter">
                  {events.length > 0
                    ? `Event ${visibleCount} / ${events.length}${importedEvents ? " (CLI trace)" : ""}`
                    : "Ready to plan & run"}
                </div>
              </div>

              <div className="chaos-bar" aria-label="Chaos fault injection toggles">
                <div className="chaos-head">
                  <span className="chaos-label">
                    Chaos Injection
                    {activeChaosCount > 0 && <span className="chaos-count">{activeChaosCount} active</span>}
                  </span>
                  <div className="chaos-quick">
                    {activeChaosCount < CHAOS_FAULTS.length && (
                      <button
                        type="button"
                        className="chaos-mini-btn"
                        onClick={() => {
                          const all: VirtualChaosConfig = {};
                          for (const f of CHAOS_FAULTS) all[f.key] = true;
                          setChaos(all);
                          clearRun();
                        }}
                      >
                        Enable all 5
                      </button>
                    )}
                    {activeChaosCount > 0 && (
                      <button
                        type="button"
                        className="chaos-mini-btn"
                        onClick={() => {
                          setChaos({});
                          clearRun();
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
                <div className="chaos-toggles">
                  {CHAOS_FAULTS.map((fault) => {
                    const enabled = Boolean(chaos[fault.key]);
                    const guarded = safeguards ? safeguards[fault.safeguardKey] : false;
                    return (
                      <button
                        key={fault.key}
                        type="button"
                        className={`chaos-toggle ${enabled ? "on" : ""} ${guarded ? "guarded" : "exposed"}`}
                        aria-pressed={enabled}
                        title={`${fault.description} (${guarded ? `Guarded by ${fault.safeguardLabel}` : `Exposed — missing ${fault.safeguardLabel}`})`}
                        onClick={() => toggleChaosFault(fault.key)}
                      >
                        <span className="chaos-dot" />
                        <span>{fault.shortLabel}</span>
                        <span className="chaos-state">{guarded ? "guarded" : "exposed"}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {parsed.ok && (
                <TopologyGraph
                  graph={parsed.graph}
                  activeNodeId={activeVisual.nodeId}
                  activeEdgeKind={activeVisual.edgeKind}
                />
              )}

              <div className="kpi-strip">
                <div className="kpi">
                  <span className="kpi-label">Issues</span>
                  <span className="kpi-val">
                    {report
                      ? `${report.outcomes.filter((o) => o.finalStatus === "done").length}/${report.outcomes.length} done`
                      : `${chapter.seed.issues.length} todo`}
                  </span>
                </div>
                <div className="kpi">
                  <span className="kpi-label">Self-Heal Retries</span>
                  <span className="kpi-val">
                    {shownEvents.filter((e) => e.type === "factory.retry.triggered").length}
                  </span>
                </div>
                <div className="kpi">
                  <span className="kpi-label">Releases Cut</span>
                  <span className="kpi-val">
                    {shownEvents.filter((e) => e.type === "factory.deploy.completed").length}
                  </span>
                </div>
                <div className="kpi">
                  <span className="kpi-label">Tokens & Est. Cost</span>
                  <span className="kpi-val">
                    {shownEvents
                      .reduce(
                        (sum, e) =>
                          sum +
                          Number(e.data["gen_ai.usage.input_tokens"] ?? 0) +
                          Number(e.data["gen_ai.usage.output_tokens"] ?? 0),
                        0
                      )
                      .toLocaleString()}{" "}
                    <small style={{ color: "#94a3b8", fontWeight: 500 }}>
                      ($
                      {shownEvents
                        .reduce((sum, e) => sum + Number(e.data["gen_ai.usage.cost_usd"] ?? 0), 0)
                        .toFixed(4)}
                      )
                    </small>
                  </span>
                </div>
              </div>

              {runCompletedAndVisible && uncaughtChaos.length > 0 && (
                <div className="chaos-audit-banner warn">
                  <div className="chaos-audit-title">
                    ⚠ {uncaughtChaos.length} injected chaos fault{uncaughtChaos.length === 1 ? "" : "s"} slipped past this <code>factory.yml</code>
                  </div>
                  <div className="chaos-audit-list">
                    {uncaughtChaos.map((finding) => {
                      const meta = CHAOS_FAULTS.find((f) => f.key === finding.fault);
                      const snip = meta
                        ? PLAYGROUND_SNIPPETS.find((s) => s.id === meta.safeguardKey)
                        : undefined;
                      return (
                        <div key={finding.fault} className="chaos-audit-row">
                          <div>
                            <strong>{finding.title}:</strong> {finding.detail}
                          </div>
                          {snip && parsed.ok && !safeguards?.[snip.id] && (
                            <button
                              type="button"
                              className="chaos-fix-btn"
                              onClick={() => applySafeguardFix(snip.id)}
                            >
                              {snip.label}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {runCompletedAndVisible &&
                activeChaosCount > 0 &&
                uncaughtChaos.length === 0 &&
                allIssuesDone && (
                  <div className="chaos-audit-banner ok">
                    <strong>✓ Chaos resilience verified:</strong> this <code>factory.yml</code> absorbed
                    and recovered from all {activeChaosCount} active fault
                    {activeChaosCount === 1 ? "" : "s"} cleanly.
                  </div>
                )}

              {pausedIssues.length > 0 && visibleCount >= events.length && (
                <div className="approve-banner">
                  <div>
                    <strong>⏸ Paused at Level 4 Human Gate</strong> —{" "}
                    {pausedIssues.map((i) => i.id).join(", ")} is in <code>in_review</code> awaiting async
                    sign-off.
                  </div>
                  <div className="approve-actions">
                    {pausedIssues.map((iss) => (
                      <button
                        key={iss.id}
                        type="button"
                        className="approve-btn"
                        onClick={() => void approveAndResume(iss.id)}
                      >
                        ✓ Approve & Resume ({iss.id})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="inspector-tabs">
                {(
                  [
                    ["events", `CloudEvents (${shownEvents.length})`],
                    ["backlog", `Backlog & Releases`],
                    ["workspace", `Workspace & Code`],
                    ["export", `DOT / Mermaid / OTLP`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`tab-btn ${activeTab === id ? "active" : ""}`}
                    onClick={() => setActiveTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="inspector-body">
                {activeTab === "events" && (
                  <div className="events-panel">
                    {shownEvents.length === 0 ? (
                      <div className="empty-state">
                        Click <strong>▶ Run & Animate</strong> to execute this exact <code>factory.yml</code> through{" "}
                        <code>@ffimpl/core</code> and watch every CloudEvent unfold live.
                      </div>
                    ) : (
                      <div className="event-list">
                        {shownEvents.map((ev, idx) => {
                          const s = summarizeEvent(ev);
                          const isSelected =
                            selectedEventIdx === idx || (selectedEventIdx === null && idx === shownEvents.length - 1);
                          return (
                            <button
                              key={ev.id}
                              type="button"
                              className={`event-row ${isSelected ? "selected" : ""}`}
                              onClick={() => setSelectedEventIdx(idx)}
                            >
                              <span className="ev-id">{ev.id}</span>
                              <span className={`ev-badge tone-${s.tone}`}>{s.badge}</span>
                              {ev.subject && <span className="ev-subj">{ev.subject}</span>}
                              <span className="ev-text">{s.text}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {currentEvent && (
                      <details className="raw-event">
                        <summary>Inspect raw CloudEvent 1.0 JSON ({currentEvent.type})</summary>
                        <pre>{JSON.stringify(currentEvent, null, 2)}</pre>
                      </details>
                    )}
                  </div>
                )}

                {activeTab === "backlog" && (
                  <div className="state-grid">
                    <div>
                      <h3>Backlog Ledger</h3>
                      {(worldSnapshot?.issues ?? chapter.seed.issues).map((iss) => (
                        <div key={iss.id} className="item-card">
                          <div className="item-top">
                            <strong>{iss.id}</strong>
                            <span className={`status-pill status-${iss.status}`}>{iss.status}</span>
                          </div>
                          <div className="item-title">{iss.title}</div>
                          {iss.labels && iss.labels.length > 0 && (
                            <div className="label-row">
                              {iss.labels.map((l) => (
                                <span key={l} className="mini-tag">
                                  {l}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                    <div>
                      <h3>Releases & Commits</h3>
                      {(worldSnapshot?.releases ?? []).length === 0 ? (
                        <div className="empty-state small">No releases cut yet. Run the factory to deploy.</div>
                      ) : (
                        worldSnapshot!.releases.map((rel) => (
                          <div key={rel.releaseId} className="item-card">
                            <div className="item-top">
                              <strong>🚀 {rel.releaseId}</strong>
                              <span className="mini-tag">{rel.environment}</span>
                            </div>
                            <div className="item-title">{rel.summary}</div>
                            <div className="item-meta">
                              commit <code>{rel.commitSha}</code> · branch <code>{rel.branch}</code>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {activeTab === "workspace" && (
                  <div className="files-panel">
                    {Object.entries(worldSnapshot?.files ?? chapter.seed.files).map(([filePath, content]) => (
                      <div key={filePath} className="file-card">
                        <div className="file-head">{filePath}</div>
                        <pre>{content}</pre>
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === "export" && parsed.ok && (
                  <div className="export-stack">
                    <div className="export-grid">
                      <div className="file-card">
                        <div className="file-head">Graphviz DOT (StrongDM Attractor style)</div>
                        <pre>{exportGraphToDot(parsed.graph)}</pre>
                      </div>
                      <div className="file-card">
                        <div className="file-head">Mermaid Flowchart</div>
                        <pre>{exportGraphToMermaid(parsed.graph)}</pre>
                      </div>
                    </div>
                    <div className="file-card">
                      <div className="file-head">
                        OpenTelemetry OTLP/JSON Trace ({shownEvents.length} span{shownEvents.length === 1 ? "" : "s"})
                      </div>
                      <pre>
                        {shownEvents.length > 0
                          ? JSON.stringify(buildOtlpTracePayload(shownEvents, parsed.config.name), null, 2)
                          : "// Run the factory above to generate live OpenTelemetry resourceSpans with gen_ai.* attributes."}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            </section>
          </main>

          <footer className="chapter-pager">
            <button
              type="button"
              className="secondary-btn"
              onClick={() => {
                if (chapterIdx === 0) {
                  setView({ kind: "foundations" });
                  window.scrollTo({ top: 0, behavior: "smooth" });
                } else if (chapterIdx === coreChapters.length) {
                  setView({ kind: "bridge" });
                  window.scrollTo({ top: 0, behavior: "smooth" });
                } else {
                  selectChapter(chapterIdx - 1);
                }
              }}
            >
              {chapterIdx === 0
                ? "← 00 · Foundations"
                : chapterIdx === coreChapters.length
                  ? "← 07 · DevOps Bridge"
                  : `← ${CHAPTERS[chapterIdx - 1].number} · ${CHAPTERS[chapterIdx - 1].shortTitle}`}
            </button>
            <span className="pager-label">
              {chapter.bonus ? `Bonus Chapter ${chapter.number}` : `Chapter ${chapter.number}`} · {chapter.shortTitle}
            </span>
            {chapterIdx === coreChapters.length - 1 ? (
              <button
                type="button"
                className="primary-btn"
                onClick={() => {
                  setView({ kind: "bridge" });
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              >
                07 · DevOps Bridge Summary →
              </button>
            ) : chapterIdx < CHAPTERS.length - 1 ? (
              <button
                type="button"
                className="primary-btn"
                onClick={() => selectChapter(chapterIdx + 1)}
              >
                Next: {CHAPTERS[chapterIdx + 1].number} · {CHAPTERS[chapterIdx + 1].shortTitle} →
              </button>
            ) : (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => {
                  setView({ kind: "foundations" });
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              >
                Back to 00 · Foundations
              </button>
            )}
          </footer>
        </>
      )}
    </div>
  );
}
