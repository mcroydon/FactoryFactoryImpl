import type { FactoryGraph, GraphNode, NodeKind } from "@ffimpl/core";

interface TopologyGraphProps {
  graph: FactoryGraph;
  activeNodeId?: string;
  activeEdgeKind?: "flow" | "retry" | "feedback";
}

const KIND_COLORS: Record<NodeKind, { fill: string; stroke: string; badge: string }> = {
  backlog: { fill: "#0f2942", stroke: "#38bdf8", badge: "BACKLOG" },
  repo: { fill: "#1e1b4b", stroke: "#818cf8", badge: "REPO" },
  sandbox: { fill: "#064e3b", stroke: "#34d399", badge: "SANDBOX" },
  worker: { fill: "#3b1764", stroke: "#c084fc", badge: "WORKER" },
  team: { fill: "#4a1d96", stroke: "#e879f9", badge: "TEAM" },
  gate: { fill: "#451a03", stroke: "#fbbf24", badge: "GATE" },
  target: { fill: "#052e16", stroke: "#4ade80", badge: "TARGET" },
  probe: { fill: "#450a0a", stroke: "#f87171", badge: "PROBE" },
};

interface LayoutPos {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function TopologyGraph({ graph, activeNodeId, activeEdgeKind }: TopologyGraphProps) {
  const substrateIds = new Set(["backlog", "repo", "sandbox"]);
  const substrateNodes = graph.nodes.filter((n) => substrateIds.has(n.id));
  const stageNodes = graph.nodes.filter((n) => !substrateIds.has(n.id));

  const nodeW = 148;
  const nodeH = 54;
  const gapX = 36;
  const padX = 24;

  // Place substrate on top-left or left rail, and stages horizontally below/beside
  const positions = new Map<string, LayoutPos>();

  // Top row: substrate (backlog, repo, sandbox)
  substrateNodes.forEach((n, idx) => {
    positions.set(n.id, {
      x: padX + idx * (nodeW + gapX),
      y: 26,
      w: nodeW,
      h: nodeH,
    });
  });

  // Main pipeline row
  const pipelineY = 132;
  stageNodes.forEach((n, idx) => {
    positions.set(n.id, {
      x: padX + idx * (nodeW + gapX),
      y: pipelineY,
      w: nodeW,
      h: nodeH,
    });
  });

  const maxCols = Math.max(substrateNodes.length, stageNodes.length, 3);
  const svgWidth = Math.max(600, padX * 2 + maxCols * nodeW + (maxCols - 1) * gapX);
  const svgHeight = 258;

  const renderNode = (node: GraphNode) => {
    const pos = positions.get(node.id);
    if (!pos) return null;
    const style = KIND_COLORS[node.kind];
    const isActive = activeNodeId === node.id;
    const shortLabel = node.label.length > 21 ? node.label.slice(0, 20) + "…" : node.label;

    return (
      <g key={node.id} className={`graph-node ${isActive ? "is-active" : ""}`}>
        {isActive && (
          <rect
            x={pos.x - 4}
            y={pos.y - 4}
            width={pos.w + 8}
            height={pos.h + 8}
            rx={12}
            fill="none"
            stroke={style.stroke}
            strokeWidth={2.5}
            opacity={0.75}
            className="pulse-ring"
          />
        )}
        <rect
          x={pos.x}
          y={pos.y}
          width={pos.w}
          height={pos.h}
          rx={9}
          fill={style.fill}
          stroke={style.stroke}
          strokeWidth={isActive ? 2.4 : 1.4}
        />
        <text
          x={pos.x + 10}
          y={pos.y + 18}
          fill={style.stroke}
          fontSize={9}
          fontWeight={700}
          letterSpacing="0.08em"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          {style.badge}
        </text>
        <text
          x={pos.x + 10}
          y={pos.y + 38}
          fill="#f8fafc"
          fontSize={11.5}
          fontWeight={600}
          fontFamily="system-ui, -apple-system, sans-serif"
        >
          {shortLabel}
        </text>
      </g>
    );
  };

  return (
    <div className="topology-wrap">
      <svg viewBox={`0 0 ${svgWidth} ${svgHeight}`} className="topology-svg" role="img" aria-label="Factory topology graph">
        <defs>
          <marker id="arrow-flow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
            <polygon points="0 0, 8 3, 0 6" fill="#64748b" />
          </marker>
          <marker id="arrow-retry" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
            <polygon points="0 0, 8 3, 0 6" fill="#f59e0b" />
          </marker>
          <marker id="arrow-feedback" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
            <polygon points="0 0, 8 3, 0 6" fill="#ef4444" />
          </marker>
        </defs>

        {/* Render edges */}
        {graph.edges.map((edge, idx) => {
          const from = positions.get(edge.from);
          const to = positions.get(edge.to);
          if (!from || !to) return null;

          let d = "";
          let labelX = 0;
          let labelY = 0;
          let stroke = "#64748b";
          let dash: string | undefined;
          let marker = "url(#arrow-flow)";

          if (edge.kind === "retry") {
            // Arc under the pipeline stages
            const x1 = from.x + from.w / 2;
            const y1 = from.y + from.h;
            const x2 = to.x + to.w / 2;
            const y2 = to.y + to.h;
            const arcY = pipelineY + nodeH + 42;
            d = `M ${x1} ${y1} C ${x1} ${arcY}, ${x2} ${arcY}, ${x2} ${y2}`;
            labelX = (x1 + x2) / 2;
            labelY = arcY - 2;
            stroke = "#f59e0b";
            dash = "5 4";
            marker = "url(#arrow-retry)";
          } else if (edge.kind === "feedback") {
            // Wide closed-loop arc from observe back to backlog!
            const x1 = from.x + from.w / 2;
            const y1 = from.y;
            const x2 = to.x + to.w / 2;
            const y2 = to.y;
            const topY = 8;
            d = `M ${x1} ${y1} C ${x1} ${topY}, ${x2 + 120} ${topY}, ${x2} ${y2}`;
            labelX = (x1 + x2) / 2 + 40;
            labelY = 18;
            stroke = "#ef4444";
            dash = "3 4";
            marker = "url(#arrow-feedback)";
          } else if (edge.kind === "uses") {
            const x1 = from.x + from.w;
            const y1 = from.y + from.h / 2;
            const x2 = to.x;
            const y2 = to.y + to.h / 2;
            d = `M ${x1} ${y1} L ${x2} ${y2}`;
            labelX = (x1 + x2) / 2;
            labelY = y1 - 7;
            stroke = "#475569";
            dash = "2 3";
          } else if (from.y < to.y) {
            // Substrate down to first stage
            const x1 = from.x + from.w / 2;
            const y1 = from.y + from.h;
            const x2 = to.x + to.w / 2;
            const y2 = to.y;
            const midY = (y1 + y2) / 2;
            d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
            labelX = (x1 + x2) / 2 + 12;
            labelY = midY - 3;
          } else {
            // Horizontal flow between pipeline stages
            const x1 = from.x + from.w;
            const y1 = from.y + from.h / 2;
            const x2 = to.x;
            const y2 = to.y + to.h / 2;
            d = `M ${x1} ${y1} L ${x2} ${y2}`;
            labelX = (x1 + x2) / 2;
            labelY = y1 - 8;
          }

          const highlight = activeEdgeKind === edge.kind;

          return (
            <g key={`${edge.from}-${edge.to}-${idx}`}>
              <path
                d={d}
                fill="none"
                stroke={stroke}
                strokeWidth={highlight ? 2.6 : 1.5}
                strokeDasharray={dash}
                markerEnd={marker}
                opacity={edge.kind === "uses" ? 0.55 : 0.9}
              />
              {edge.label && (
                <text
                  x={labelX}
                  y={labelY}
                  textAnchor="middle"
                  fill={edge.kind === "retry" ? "#fbbf24" : edge.kind === "feedback" ? "#f87171" : "#94a3b8"}
                  fontSize={9.5}
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {edge.label}
                </text>
              )}
            </g>
          );
        })}

        {/* Render nodes */}
        {graph.nodes.map(renderNode)}
      </svg>
    </div>
  );
}
