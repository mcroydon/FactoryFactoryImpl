import type { FactoryEvent, GraphEdge, GraphNode } from "../types";

interface BlueprintGraphProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  events: FactoryEvent[];
  selectedStage: string | null;
  onSelectStage: (stageId: string) => void;
}

export function BlueprintGraph({
  nodes,
  edges,
  events,
  selectedStage,
  onSelectStage,
}: BlueprintGraphProps) {
  if (nodes.length === 0) {
    return <div className="empty-box">No pipeline stages defined.</div>;
  }

  // Derive live stage status from recent CloudEvents
  const stageStatus = new Map<string, "ok" | "fail" | "running">();
  for (const ev of events) {
    const stage = typeof ev.data?.stage === "string" ? ev.data.stage : null;
    if (!stage) continue;
    if (ev.type === "factory.worker.invoked") stageStatus.set(stage, "running");
    else if (ev.type === "factory.stage.completed") {
      stageStatus.set(stage, ev.data?.passed === false ? "fail" : "ok");
    } else if (ev.type === "factory.gate.evaluated") {
      stageStatus.set(stage, ev.data?.passed ? "ok" : "fail");
    }
  }

  const nodeW = 164;
  const nodeH = 60;
  const gapX = 48;
  const padX = 24;
  const padY = 48;
  const totalW = Math.max(640, padX * 2 + nodes.length * nodeW + Math.max(0, nodes.length - 1) * gapX);
  const totalH = 172;

  const pos = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, idx) => {
    pos.set(n.id, { x: padX + idx * (nodeW + gapX), y: padY });
  });

  const strokeFor = (id: string, kind: GraphNode["kind"]) => {
    const st = stageStatus.get(id);
    if (st === "ok") return "#4ade80";
    if (st === "fail") return "#f87171";
    if (st === "running") return "#38bdf8";
    if (kind === "worker" || kind === "team") return "#c084fc";
    if (kind === "gate") return "#fbbf24";
    if (kind === "target") return "#34d399";
    return "#38bdf8";
  };

  return (
    <div className="blueprint-wrap">
      <svg viewBox={`0 0 ${totalW} ${totalH}`} className="blueprint-svg" role="img" aria-label="Factory Blueprint Graph">
        <defs>
          <marker id="bp-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#475569" />
          </marker>
          <marker id="bp-arrow-retry" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#fbbf24" />
          </marker>
        </defs>

        {edges.map((e, i) => {
          const from = pos.get(e.from);
          const to = pos.get(e.to);
          if (!from || !to) return null;
          if (e.kind === "retry") {
            const x1 = from.x + nodeW / 2;
            const y1 = from.y + nodeH;
            const x2 = to.x + nodeW / 2;
            const y2 = to.y + nodeH;
            const cy = y1 + 42;
            return (
              <g key={`edge-${i}`}>
                <path
                  d={`M ${x1} ${y1} Q ${(x1 + x2) / 2} ${cy} ${x2} ${y2}`}
                  fill="none"
                  stroke="#fbbf24"
                  strokeWidth="1.6"
                  strokeDasharray="4 3"
                  markerEnd="url(#bp-arrow-retry)"
                />
                {e.label && (
                  <text
                    x={(x1 + x2) / 2}
                    y={cy - 4}
                    textAnchor="middle"
                    fill="#fbbf24"
                    fontSize="10"
                    fontFamily="ui-monospace, monospace"
                  >
                    {e.label}
                  </text>
                )}
              </g>
            );
          }
          const x1 = from.x + nodeW;
          const y1 = from.y + nodeH / 2;
          const x2 = to.x - 4;
          const y2 = to.y + nodeH / 2;
          return (
            <line
              key={`edge-${i}`}
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              stroke="#475569"
              strokeWidth="1.6"
              markerEnd="url(#bp-arrow)"
            />
          );
        })}

        {nodes.map((n) => {
          const p = pos.get(n.id)!;
          const isSelected = selectedStage === n.id;
          const stroke = strokeFor(n.id, n.kind);
          const st = stageStatus.get(n.id);
          return (
            <g
              key={n.id}
              className="bp-node"
              onClick={() => onSelectStage(n.id)}
              style={{ cursor: "pointer" }}
            >
              <rect
                x={p.x}
                y={p.y}
                width={nodeW}
                height={nodeH}
                rx={6}
                fill={isSelected ? "#16243a" : "#111827"}
                stroke={stroke}
                strokeWidth={isSelected ? 2.4 : 1.4}
              />
              <text
                x={p.x + 12}
                y={p.y + 20}
                fill="#94a3b8"
                fontSize="9.5"
                fontFamily="ui-monospace, monospace"
              >
                {n.kind.toUpperCase()}
                {st ? ` · ${st.toUpperCase()}` : ""}
              </text>
              <text x={p.x + 12} y={p.y + 37} fill="#f8fafc" fontSize="12.5" fontWeight="600">
                {n.label.slice(0, 18)}
              </text>
              {n.sublabel && (
                <text
                  x={p.x + 12}
                  y={p.y + 52}
                  fill="#64748b"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                >
                  {n.sublabel.slice(0, 22)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
