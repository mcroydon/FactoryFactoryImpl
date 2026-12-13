import type { HistoricalOutcome } from "../types";

interface EconomicsChartsProps {
  history: HistoricalOutcome[];
  spend24h: number;
  dailyCap?: number;
}

export function EconomicsCharts({ history, spend24h, dailyCap }: EconomicsChartsProps) {
  const recent = history.slice(-20);
  const totalRuns = history.length;
  const doneRuns = history.filter((h) => h.finalStatus === "done");
  const passRate = totalRuns > 0 ? Math.round((doneRuns.length / totalRuns) * 100) : 0;
  const totalCost = history.reduce((s, h) => s + (h.costUsd || 0), 0);
  const avgCostPerDone = doneRuns.length > 0 ? totalCost / doneRuns.length : 0;
  const avgAttempts =
    totalRuns > 0 ? (history.reduce((s, h) => s + (h.attempts || 1), 0) / totalRuns).toFixed(2) : "—";

  const maxCost = Math.max(0.01, ...recent.map((r) => r.costUsd || 0));
  const chartW = 360;
  const chartH = 88;
  const barGap = 4;
  const barW = recent.length > 0 ? Math.max(8, Math.floor((chartW - barGap * recent.length) / recent.length)) : 16;

  // Rolling 5-run pass-rate sparkline points
  const rollingPoints: Array<{ x: number; y: number; rate: number; label: string }> = recent.map((item, idx) => {
    const win = recent.slice(Math.max(0, idx - 4), idx + 1);
    const rate = win.filter((w) => w.finalStatus === "done").length / win.length;
    const x = recent.length === 1 ? chartW / 2 : (idx / (recent.length - 1)) * (chartW - 16) + 8;
    const y = chartH - 10 - rate * (chartH - 22);
    return { x, y, rate: Math.round(rate * 100), label: `${item.issueId}: ${Math.round(rate * 100)}%` };
  });
  const polyline = rollingPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  return (
    <div className="econ-panel">
      <div className="econ-kpis">
        <div className="econ-kpi">
          <span className="stat-label">Pass Rate</span>
          <span className={`stat-val ${passRate >= 80 ? "tone-ok" : passRate >= 50 ? "tone-warn" : ""}`}>
            {totalRuns > 0 ? `${passRate}%` : "—"}
          </span>
          <span className="mono-sm muted">{doneRuns.length}/{totalRuns} done</span>
        </div>
        <div className="econ-kpi">
          <span className="stat-label">24h Spend</span>
          <span className="stat-val">${spend24h.toFixed(4)}</span>
          <span className="mono-sm muted">{dailyCap ? `cap $${dailyCap.toFixed(2)}` : "no daily cap"}</span>
        </div>
        <div className="econ-kpi">
          <span className="stat-label">$/Solved Issue</span>
          <span className="stat-val">{doneRuns.length > 0 ? `$${avgCostPerDone.toFixed(4)}` : "—"}</span>
          <span className="mono-sm muted">total ${totalCost.toFixed(4)}</span>
        </div>
        <div className="econ-kpi">
          <span className="stat-label">Avg Attempts</span>
          <span className="stat-val">{avgAttempts}</span>
          <span className="mono-sm muted">last {recent.length} runs</span>
        </div>
      </div>

      {recent.length > 0 && (
        <div className="econ-charts">
          <div className="econ-chart-box">
            <div className="econ-chart-head">
              <span>USD Cost per Run (last {recent.length})</span>
              <span className="mono-sm muted">peak ${maxCost.toFixed(4)}</span>
            </div>
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="econ-svg" role="img" aria-label="USD cost per run">
              {recent.map((r, i) => {
                const h = Math.max(3, ((r.costUsd || 0) / maxCost) * (chartH - 16));
                const x = i * (barW + barGap);
                const y = chartH - 6 - h;
                const fill =
                  r.finalStatus === "done" ? "#4ade80" : r.finalStatus === "in_review" ? "#fbbf24" : "#f87171";
                return (
                  <g key={`${r.issueId}-${i}`}>
                    <rect x={x} y={y} width={barW} height={h} rx={2} fill={fill} opacity={0.85}>
                      <title>{`${r.issueId} (${r.finalStatus}): $${(r.costUsd || 0).toFixed(4)} · ${r.attempts} attempt(s)`}</title>
                    </rect>
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="econ-chart-box">
            <div className="econ-chart-head">
              <span>Rolling Pass Rate Trend (5-run window)</span>
              <span className="mono-sm muted">0% → 100%</span>
            </div>
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="econ-svg" role="img" aria-label="Rolling pass rate sparkline">
              <line x1={0} y1={chartH - 10} x2={chartW} y2={chartH - 10} stroke="#1e293b" strokeWidth={1} />
              <line x1={0} y1={12} x2={chartW} y2={12} stroke="#1e293b" strokeDasharray="3 3" strokeWidth={1} />
              {rollingPoints.length >= 2 && (
                <polyline fill="none" stroke="#38bdf8" strokeWidth={2} points={polyline} />
              )}
              {rollingPoints.map((p, i) => (
                <circle key={i} cx={p.x} cy={p.y} r={3} fill="#38bdf8">
                  <title>{p.label}</title>
                </circle>
              ))}
            </svg>
          </div>
        </div>
      )}
    </div>
  );
}
