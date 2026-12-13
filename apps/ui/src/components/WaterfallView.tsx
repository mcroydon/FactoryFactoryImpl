import { useState } from "react";
import type { FactoryEvent } from "../types";

interface WaterfallViewProps {
  events: FactoryEvent[];
  emptyMessage?: string;
}

interface StageSpan {
  id: string;
  kind: "worker" | "gate" | "retry" | "deploy" | "lifecycle";
  title: string;
  status: "ok" | "fail" | "warn" | "running" | "info";
  startMs: number;
  endMs: number;
  summary: string;
  details?: string;
  tokens?: number;
  costUsd?: number;
  steps: Array<{ time: string; tool: string; message: string }>;
}

function buildWaterfallSpans(events: FactoryEvent[]): StageSpan[] {
  if (events.length === 0) return [];
  const sorted = [...events].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  const spans: StageSpan[] = [];
  let activeWorker: StageSpan | null = null;

  for (const ev of sorted) {
    const t = Date.parse(ev.time) || Date.now();
    const d = ev.data ?? {};

    if (ev.type === "factory.worker.invoked") {
      activeWorker = {
        id: ev.id,
        kind: "worker",
        title: `Worker: ${String(d.workerId ?? "worker")} (${String(d["gen_ai.request.model"] ?? d.plugin ?? "")})`,
        status: "running",
        startMs: t,
        endMs: t + 200,
        summary: `Attempt ${String(d.attempt ?? 1)} · stage ${String(d.stage ?? "")}`,
        steps: [],
      };
      spans.push(activeWorker);
    } else if (ev.type === "factory.worker.progress") {
      const step = {
        time: ev.time,
        tool: String(d.tool ?? d.kind ?? "step"),
        message: String(d.message ?? ""),
      };
      if (activeWorker) {
        activeWorker.steps.push(step);
        activeWorker.endMs = Math.max(activeWorker.endMs, t);
      } else {
        spans.push({
          id: ev.id,
          kind: "worker",
          title: `Step: ${step.tool}`,
          status: "info",
          startMs: t,
          endMs: t + 100,
          summary: step.message,
          steps: [],
        });
      }
    } else if (ev.type === "factory.worker.completed") {
      if (activeWorker) {
        activeWorker.status = "ok";
        activeWorker.endMs = Math.max(activeWorker.startMs + 150, t);
        activeWorker.summary = String(d.summary ?? activeWorker.summary);
        if (typeof d.tokensUsed === "number") activeWorker.tokens = d.tokensUsed;
        if (typeof d.costUsd === "number") activeWorker.costUsd = d.costUsd;
        activeWorker = null;
      } else {
        spans.push({
          id: ev.id,
          kind: "worker",
          title: `Worker: ${String(d.workerId ?? "worker")}`,
          status: "ok",
          startMs: t,
          endMs: t + 200,
          summary: String(d.summary ?? ""),
          tokens: typeof d.tokensUsed === "number" ? d.tokensUsed : undefined,
          costUsd: typeof d.costUsd === "number" ? d.costUsd : undefined,
          steps: [],
        });
      }
    } else if (ev.type === "factory.gate.evaluated") {
      const passed = Boolean(d.passed);
      const needsHuman = Boolean(d.needsHuman);
      spans.push({
        id: ev.id,
        kind: "gate",
        title: `Gate: ${String(d.gateId ?? "gate")}${d.hiddenFromWorkers ? " [holdout]" : ""}`,
        status: passed ? "ok" : needsHuman ? "warn" : "fail",
        startMs: t,
        endMs: t + 180,
        summary: String(d.reason ?? (passed ? "passed" : "failed")),
        details: typeof d.details === "string" && d.details.trim() ? d.details : undefined,
        steps: [],
      });
    } else if (ev.type === "factory.retry.triggered") {
      spans.push({
        id: ev.id,
        kind: "retry",
        title: `Retry: ${String(d.fromStage ?? "")} → ${String(d.toStage ?? "")}`,
        status: "warn",
        startMs: t,
        endMs: t + 120,
        summary: `Attempt ${String(d.retryNumber ?? d.retryCount ?? "?")} / ${String(d.maxRetries ?? "?")}`,
        steps: [],
      });
    } else if (ev.type === "factory.deploy.completed" || ev.type === "factory.merge.completed") {
      spans.push({
        id: ev.id,
        kind: "deploy",
        title: ev.type === "factory.merge.completed" ? "Merge PR" : `Deploy: ${String(d.releaseId ?? "target")}`,
        status: "ok",
        startMs: t,
        endMs: t + 180,
        summary: String(d.summary ?? d.location ?? d.environment ?? "completed"),
        steps: [],
      });
    } else if (ev.type === "factory.issue.claimed" || ev.type === "factory.issue.completed" || ev.type === "factory.issue.blocked") {
      spans.push({
        id: ev.id,
        kind: "lifecycle",
        title:
          ev.type === "factory.issue.claimed"
            ? "Claimed Issue"
            : ev.type === "factory.issue.completed"
              ? "Issue Completed"
              : "Issue Halted / Blocked",
        status:
          ev.type === "factory.issue.completed"
            ? "ok"
            : ev.type === "factory.issue.blocked"
              ? "fail"
              : "info",
        startMs: t,
        endMs: t + 120,
        summary: String(d.reason ?? d.title ?? ev.subject ?? ""),
        tokens: typeof d.tokensUsed === "number" ? d.tokensUsed : undefined,
        costUsd: typeof d.costUsd === "number" ? d.costUsd : undefined,
        steps: [],
      });
    }
  }

  return spans;
}

export function WaterfallView({ events, emptyMessage }: WaterfallViewProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const spans = buildWaterfallSpans(events);

  if (spans.length === 0) {
    return <div className="empty-box">{emptyMessage ?? "No stage timeline events recorded yet."}</div>;
  }

  const minMs = Math.min(...spans.map((s) => s.startMs));
  const maxMs = Math.max(...spans.map((s) => s.endMs), minMs + 1000);
  const totalRange = Math.max(1, maxMs - minMs);

  return (
    <div className="waterfall">
      {spans.map((s) => {
        const leftPct = Math.max(0, Math.min(94, ((s.startMs - minMs) / totalRange) * 100));
        const widthPct = Math.max(3, Math.min(100 - leftPct, ((s.endMs - s.startMs) / totalRange) * 100));
        const durSec = ((s.endMs - s.startMs) / 1000).toFixed(s.endMs - s.startMs >= 10_000 ? 1 : 2);
        const hasExtra = Boolean(s.details || s.steps.length > 0);
        const isOpen = expandedId === s.id;

        return (
          <div key={s.id} className={`wf-row ${isOpen ? "open" : ""}`}>
            <button
              type="button"
              className="wf-main"
              onClick={() => hasExtra && setExpandedId(isOpen ? null : s.id)}
            >
              <div className="wf-meta">
                <span className={`badge ${s.status}`}>{s.kind}</span>
                <span className="wf-title">{s.title}</span>
                <span className="wf-summary">{s.summary}</span>
              </div>
              <div className="wf-bar-cell">
                <div className="wf-track">
                  <div
                    className={`wf-bar bar-${s.status}`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  />
                </div>
                <span className="wf-dur mono-sm">
                  {durSec}s
                  {typeof s.costUsd === "number" ? ` · $${s.costUsd.toFixed(4)}` : ""}
                  {s.steps.length > 0 ? ` · ${s.steps.length} step(s)` : ""}
                  {hasExtra ? (isOpen ? " ▾" : " ▸") : ""}
                </span>
              </div>
            </button>

            {isOpen && (
              <div className="wf-expand">
                {s.steps.length > 0 && (
                  <div className="wf-steps">
                    <div className="wf-subhead">Live Worker Steps ({s.steps.length})</div>
                    {s.steps.map((st, idx) => (
                      <div key={idx} className="wf-step-line">
                        <span className="mono-sm muted">{st.time.slice(11, 19)}</span>
                        <span className="badge info">{st.tool}</span>
                        <span>{st.message}</span>
                      </div>
                    ))}
                  </div>
                )}
                {s.details && (
                  <div className="wf-details">
                    <div className="wf-subhead">Gate / Command Output</div>
                    <pre className="code-block">{s.details}</pre>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
