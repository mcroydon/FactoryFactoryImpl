import { useState } from "react";
import { api } from "../api";
import type { SpecPlan, SpecTaskNode } from "../types";

interface SpecPlannerPanelProps {
  canMutate: boolean;
  onDispatched: (message: string) => void;
  onError: (message: string) => void;
}

const SAMPLE_SPEC = `# Add Rate-Limit Telemetry & Dashboard Panel

## 1. Track sliding-window denial counters
Record per-route rate-limit denials in the Control Plane server and expose counts on \`GET /api/snapshot\`.
Touch \`packages/cli/src/ui-server.ts\`.

## 2. Add denial counter unit tests
Verify burst requests increment denial counters and reset cleanly after the sliding window expires.
Touch \`packages/cli/src/test/server.test.ts\`.

## 3. Render rate-limit status pill in Live Inspector
Display recent denial counts in the Control Plane Config & Doctor panel.
Touch \`apps/ui/src/App.tsx\`.
`;

export function SpecPlannerPanel({ canMutate, onDispatched, onError }: SpecPlannerPanelProps) {
  const [specMarkdown, setSpecMarkdown] = useState(SAMPLE_SPEC);
  const [maxTasks, setMaxTasks] = useState(6);
  const [useWorker, setUseWorker] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [plan, setPlan] = useState<SpecPlan | null>(null);
  const [dispatchedResult, setDispatchedResult] = useState<
    Array<{ localId: string; issueId: string; title: string; dependsOn: string[] }>
  >([]);

  const handlePlan = async () => {
    setPlanning(true);
    setDispatchedResult([]);
    try {
      const res = await api.planSpec({ specMarkdown, maxTasks, useWorker });
      setPlan(res.plan);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlanning(false);
    }
  };

  const updateTask = (id: string, patch: Partial<SpecTaskNode>) => {
    setPlan((prev) => {
      if (!prev) return prev;
      const tasks = prev.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
      const totalEstimatedCostUsd = Number(
        tasks.reduce((sum, t) => sum + (Number(t.estimatedCostUsd) || 0), 0).toFixed(2)
      );
      return { ...prev, tasks, totalEstimatedCostUsd };
    });
  };

  const removeTask = (id: string) => {
    setPlan((prev) => {
      if (!prev) return prev;
      const tasks = prev.tasks
        .filter((t) => t.id !== id)
        .map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => d !== id) }));
      const waveOrder = prev.waveOrder
        .map((w) => w.filter((tid) => tid !== id))
        .filter((w) => w.length > 0);
      const totalEstimatedCostUsd = Number(
        tasks.reduce((sum, t) => sum + (Number(t.estimatedCostUsd) || 0), 0).toFixed(2)
      );
      return { ...prev, tasks, waveOrder, totalEstimatedCostUsd };
    });
  };

  const handleDispatch = async () => {
    if (!plan || plan.tasks.length === 0) return;
    setDispatching(true);
    try {
      const res = await api.dispatchSpec(plan);
      setDispatchedResult(res.created);
      onDispatched(`Dispatched ${res.created.length} dependency-linked issue(s) to backlog`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDispatching(false);
    }
  };

  const taskById = new Map((plan?.tasks ?? []).map((t) => [t.id, t]));

  return (
    <div style={{ display: "grid", gap: "16px" }}>
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2 style={{ margin: 0, fontSize: "16px" }}>Spec-to-Fleet Workstream Planner</h2>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: "12px" }}>
              Paste a Markdown RFC or feature specification, slice it into a dependency-ordered task
              DAG, prune or edit tasks, then approve &amp; dispatch directly to your backlog.
            </p>
          </div>
        </div>
        <div className="panel-body" style={{ display: "grid", gap: "12px" }}>
          <textarea
            className="input"
            rows={10}
            value={specMarkdown}
            onChange={(e) => setSpecMarkdown(e.target.value)}
            placeholder="# Feature RFC..."
            style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "12px" }}
          />
          <div style={{ display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
              Max tasks:
              <input
                type="number"
                className="input"
                min={1}
                max={20}
                value={maxTasks}
                onChange={(e) => setMaxTasks(Math.max(1, Math.min(20, Number(e.target.value) || 6)))}
                style={{ width: "68px" }}
              />
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
              <input
                type="checkbox"
                checked={useWorker}
                onChange={(e) => setUseWorker(e.target.checked)}
              />
              Use live read-only planner worker (unchecked = instant deterministic Markdown slicer)
            </label>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canMutate || planning || !specMarkdown.trim()}
              onClick={() => void handlePlan()}
            >
              {planning ? "Slicing Spec…" : "Slice into Task DAG"}
            </button>
          </div>
        </div>
      </div>

      {plan && (
        <div className="panel">
          <div className="panel-head">
            <div>
              <h3 style={{ margin: 0, fontSize: "15px" }}>{plan.title}</h3>
              <div className="mono-sm muted" style={{ marginTop: "4px" }}>
                {plan.tasks.length} task(s) · {plan.waveOrder.length} wave(s) · ~
                {plan.totalEstimatedFiles} file(s) · est. ${plan.totalEstimatedCostUsd.toFixed(2)}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canMutate || dispatching || plan.tasks.length === 0}
              onClick={() => void handleDispatch()}
            >
              {dispatching ? "Dispatching…" : `Approve & Dispatch ${plan.tasks.length} Issue(s)`}
            </button>
          </div>
          <div className="panel-body" style={{ display: "grid", gap: "12px" }}>
            {plan.waveOrder.map((wave, waveIdx) => (
              <div
                key={`wave-${waveIdx}`}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: "8px",
                  padding: "12px",
                  display: "grid",
                  gap: "10px",
                }}
              >
                <div className="mono-sm" style={{ fontWeight: 700 }}>
                  Wave {waveIdx + 1} ({wave.length} parallel task{wave.length === 1 ? "" : "s"})
                </div>
                {wave.map((tid) => {
                  const task = taskById.get(tid);
                  if (!task) return null;
                  return (
                    <div
                      key={task.id}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: "6px",
                        padding: "10px",
                        display: "grid",
                        gap: "8px",
                      }}
                    >
                      <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                        <span className="pill info">{task.id}</span>
                        <input
                          className="input"
                          value={task.title}
                          onChange={(e) => updateTask(task.id, { title: e.target.value })}
                          style={{ flex: 1, fontWeight: 600 }}
                        />
                        <select
                          className="input"
                          value={task.priority}
                          onChange={(e) =>
                            updateTask(task.id, {
                              priority: e.target.value as SpecTaskNode["priority"],
                            })
                          }
                          style={{ width: "110px" }}
                        >
                          <option value="low">low</option>
                          <option value="medium">medium</option>
                          <option value="high">high</option>
                          <option value="critical">critical</option>
                        </select>
                        <span className="mono-sm muted">~${task.estimatedCostUsd.toFixed(2)}</span>
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => removeTask(task.id)}
                        >
                          Remove
                        </button>
                      </div>
                      <textarea
                        className="input"
                        rows={2}
                        value={task.description}
                        onChange={(e) => updateTask(task.id, { description: e.target.value })}
                        style={{ fontSize: "12px" }}
                      />
                      <div className="mono-sm muted" style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
                        <span>
                          Depends on: {task.dependsOn.length > 0 ? task.dependsOn.join(", ") : "none"}
                        </span>
                        <span>
                          Files: {task.estimatedFiles.length > 0 ? task.estimatedFiles.join(", ") : "tbd"}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}

      {dispatchedResult.length > 0 && (
        <div className="panel">
          <div className="panel-head">
            <h3 style={{ margin: 0, fontSize: "14px" }}>Dispatched Backlog Issues</h3>
          </div>
          <div className="panel-body">
            <ul style={{ margin: 0, paddingLeft: "18px", display: "grid", gap: "6px" }}>
              {dispatchedResult.map((item) => (
                <li key={item.issueId} className="mono-sm">
                  <strong>
                    {item.localId} → {item.issueId}
                  </strong>
                  : {item.title}
                  {item.dependsOn.length > 0 ? ` (depends on ${item.dependsOn.join(", ")})` : ""}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
