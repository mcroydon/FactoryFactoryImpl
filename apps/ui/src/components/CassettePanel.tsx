import { useEffect, useState } from "react";
import { api } from "../api";
import type { CassetteListItem, CassetteReplayRecord, GateRegressionStatus } from "../types";

interface CassettePanelProps {
  cassettes: CassetteListItem[];
  canMutate: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (tone: "ok" | "err" | "info", text: string) => void;
}

function statusBadge(status: GateRegressionStatus): { cls: string; label: string } {
  switch (status) {
    case "regression":
      return { cls: "fail", label: "REGRESSION" };
    case "fixed":
      return { cls: "ok", label: "FIXED" };
    case "unchanged_pass":
      return { cls: "ok", label: "PASS (SAME)" };
    case "unchanged_fail":
      return { cls: "warn", label: "FAIL (SAME)" };
    case "new_gate":
      return { cls: "info", label: "NEW GATE" };
    case "removed_gate":
      return { cls: "muted-badge", label: "REMOVED" };
  }
}

export function CassettePanel({
  cassettes,
  canMutate,
  onRefresh,
  onNotify,
}: CassettePanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(cassettes[0]?.id ?? null);
  const [busyMode, setBusyMode] = useState<"live" | "exact" | null>(null);
  const [activeReplay, setActiveReplay] = useState<CassetteReplayRecord | null>(null);

  useEffect(() => {
    if (selectedId && cassettes.some((c) => c.id === selectedId)) return;
    setSelectedId(cassettes[0]?.id ?? null);
  }, [cassettes, selectedId]);

  const selected = cassettes.find((c) => c.id === selectedId) ?? null;
  const displayReplay =
    activeReplay && activeReplay.cassetteId === selected?.id
      ? activeReplay
      : selected?.lastReplay ?? null;

  const runReplay = async (reEvaluateGates: boolean) => {
    if (!selected) return;
    setBusyMode(reEvaluateGates ? "live" : "exact");
    try {
      const res = await api.replayCassette(selected.id, { reEvaluateGates, approve: true });
      setActiveReplay(res.replay);
      const cmp = res.replay.comparison;
      onNotify(
        cmp.regressions > 0 ? "err" : "ok",
        `Replayed ${selected.id} ($0.00 LLM): ${cmp.regressions} regression(s), ${cmp.fixed} fixed, ${cmp.unchangedPass} pass`
      );
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMode(null);
    }
  };

  if (cassettes.length === 0) {
    return (
      <div className="panel">
        <div className="panel-head">
          <span>Deterministic Cassettes &amp; Gate Regression Matrix</span>
        </div>
        <div className="empty-box">
          No cassettes recorded yet. Run{" "}
          <code>ffimpl tick --record-cassette</code> (or <code>ffimpl run --record-cassette</code>) to capture
          offline worker/gate boundaries under <code>.factory/cassettes/</code>, then re-evaluate stricter gates
          here at $0.00 live LLM cost.
        </div>
      </div>
    );
  }

  return (
    <div className="split-view">
      <aside className="split-list">
        <div className="split-list-head">
          <span>Recorded Cassettes</span>
          <span className="mono-sm muted">{cassettes.length}</span>
        </div>
        {cassettes.map((c) => {
          const regs = c.lastReplay?.comparison.regressions ?? 0;
          const fixed = c.lastReplay?.comparison.fixed ?? 0;
          return (
            <button
              key={c.id}
              type="button"
              className={`list-item ${selected?.id === c.id ? "active" : ""}`}
              onClick={() => setSelectedId(c.id)}
            >
              <div className="list-item-top">
                <span className="mono-sm">{c.id}</span>
                {c.lastReplay ? (
                  <span className={`badge ${regs > 0 ? "fail" : fixed > 0 ? "ok" : "info"}`}>
                    {regs > 0 ? `${regs} reg` : fixed > 0 ? `${fixed} fixed` : "verified"}
                  </span>
                ) : (
                  <span className="badge info">recorded</span>
                )}
              </div>
              <div className="list-item-title">
                {(c.issueIds ?? []).join(", ") || `${c.issueCount ?? 0} issue(s)`}
              </div>
              <div className="mono-sm muted">
                {c.workerEntries ?? 0} worker · {c.gateEntries ?? 0} gate · ${(c.totalCostUsd ?? 0).toFixed(4)}
              </div>
            </button>
          );
        })}
      </aside>

      <section className="split-detail">
        {selected && (
          <div className="stack">
            <div className="panel">
              <div className="approval-head">
                <div>
                  <div className="mono-sm muted">
                    {selected.factoryName ?? "factory"} · recorded {selected.recordedAt ?? selected.updatedAt}
                  </div>
                  <h2>{selected.id}</h2>
                </div>
                <div className="btn-group">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!canMutate || busyMode !== null}
                    onClick={() => void runReplay(true)}
                  >
                    {busyMode === "live" ? "Re-evaluating…" : "▶ Re-Evaluate Gates Live ($0 LLM)"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!canMutate || busyMode !== null}
                    onClick={() => void runReplay(false)}
                  >
                    {busyMode === "exact" ? "Replaying…" : "Replay Cached"}
                  </button>
                </div>
              </div>

              <div className="drawer-stats">
                <div>
                  <span className="stat-label">Issues</span>
                  <span className="stat-val">{(selected.issueIds ?? []).join(", ") || selected.issueCount || 0}</span>
                </div>
                <div>
                  <span className="stat-label">Recorded Workers</span>
                  <span className="stat-val">{selected.workerEntries ?? 0}</span>
                </div>
                <div>
                  <span className="stat-label">Recorded Gates</span>
                  <span className="stat-val">{selected.gateEntries ?? 0}</span>
                </div>
                <div>
                  <span className="stat-label">Saved LLM Cost</span>
                  <span className="stat-val">${(selected.totalCostUsd ?? 0).toFixed(4)}</span>
                </div>
              </div>
            </div>

            {!displayReplay ? (
              <div className="empty-box">
                Click <strong>Re-Evaluate Gates Live ($0 LLM)</strong> to replay this cassette&apos;s recorded worker
                edits against your current <code>factory.yml</code> gates and build the regression matrix.
              </div>
            ) : (
              <div className="panel">
                <div className="panel-head">
                  <span>Gate Regression Matrix</span>
                  <span className="mono-sm muted">
                    replayed {displayReplay.replayedAt} · workerHits={displayReplay.stats.workerHits} · liveGates=
                    {displayReplay.stats.gateLiveReEvaluations} · $0.00 live API cost
                  </span>
                </div>

                <div className="cassette-kpi-row">
                  <div className="cassette-kpi">
                    <span className="stat-label">Total Checks</span>
                    <span className="stat-val">{displayReplay.comparison.total}</span>
                  </div>
                  <div className="cassette-kpi kpi-ok">
                    <span className="stat-label">Unchanged Pass</span>
                    <span className="stat-val">{displayReplay.comparison.unchangedPass}</span>
                  </div>
                  <div className="cassette-kpi kpi-fail">
                    <span className="stat-label">Regressions</span>
                    <span className="stat-val">{displayReplay.comparison.regressions}</span>
                  </div>
                  <div className="cassette-kpi kpi-ok">
                    <span className="stat-label">Fixed</span>
                    <span className="stat-val">{displayReplay.comparison.fixed}</span>
                  </div>
                  <div className="cassette-kpi">
                    <span className="stat-label">New / Removed</span>
                    <span className="stat-val">
                      +{displayReplay.comparison.newGates} / -{displayReplay.comparison.removedGates}
                    </span>
                  </div>
                </div>

                <table className="table">
                  <thead>
                    <tr>
                      <th>Issue</th>
                      <th>Gate</th>
                      <th>Attempt</th>
                      <th>Recorded</th>
                      <th>Live Replay</th>
                      <th>Delta</th>
                      <th>Live Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayReplay.comparison.rows.map((row) => {
                      const b = statusBadge(row.status);
                      return (
                        <tr key={`${row.issueId}-${row.gateId}-${row.attempt}`}>
                          <td className="mono-sm">{row.issueId}</td>
                          <td className="mono-sm">{row.gateId}</td>
                          <td className="mono-sm">{row.attempt}</td>
                          <td>
                            {row.recordedPassed === null ? (
                              <span className="muted">—</span>
                            ) : (
                              <span className={`badge ${row.recordedPassed ? "ok" : "fail"}`}>
                                {row.recordedPassed ? "PASS" : "FAIL"}
                              </span>
                            )}
                          </td>
                          <td>
                            {row.livePassed === null ? (
                              <span className="muted">—</span>
                            ) : (
                              <span className={`badge ${row.livePassed ? "ok" : "fail"}`}>
                                {row.livePassed ? "PASS" : "FAIL"}
                              </span>
                            )}
                          </td>
                          <td>
                            <span className={`badge ${b.cls}`}>{b.label}</span>
                          </td>
                          <td className="mono-sm muted">{row.liveReason ?? row.recordedReason ?? "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
