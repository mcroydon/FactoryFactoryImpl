import { Fragment, useMemo, useState } from "react";
import roadmapRaw from "../../../ROADMAP.md?raw";

interface RoadmapViewProps {
  onGoToFoundations: () => void;
  onGoToSecurity: () => void;
}

interface LimitationItem {
  num: string;
  title: string;
  bullets: string[];
}

interface MilestoneItem {
  done: boolean;
  title: string;
  detail: string;
}

interface MilestoneGroup {
  title: string;
  items: MilestoneItem[];
}

function renderInlineMarkdown(text: string) {
  const parts: Array<{ kind: "text" | "bold" | "code" | "em"; value: string }> = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ kind: "text", value: text.slice(lastIdx, match.index) });
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push({ kind: "bold", value: token.slice(2, -2) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push({ kind: "code", value: token.slice(1, -1) });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parts.push({ kind: "em", value: token.slice(1, -1) });
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parts.push({ kind: "text", value: text.slice(lastIdx) });
  }

  return parts.map((p, idx) => {
    if (p.kind === "bold") return <strong key={idx}>{p.value}</strong>;
    if (p.kind === "code") return <code key={idx}>{p.value}</code>;
    if (p.kind === "em") return <em key={idx}>{p.value}</em>;
    return <Fragment key={idx}>{p.value}</Fragment>;
  });
}

function parseRoadmapMarkdown(md: string): {
  intro: string;
  limitations: LimitationItem[];
  groups: MilestoneGroup[];
} {
  const lines = md.split(/\r?\n/);
  let intro = "";
  let section: "top" | "limitations" | "planned" = "top";
  const limitations: LimitationItem[] = [];
  const groups: MilestoneGroup[] = [];
  let currentLim: LimitationItem | null = null;
  let currentGroup: MilestoneGroup | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === "---") continue;
    if (line.startsWith("# ")) continue;

    if (line.startsWith("## ")) {
      const heading = line.slice(3).trim().toLowerCase();
      if (heading.includes("shortcoming") || heading.includes("limitation")) {
        section = "limitations";
      } else {
        section = "planned";
      }
      currentLim = null;
      continue;
    }

    if (section === "top") {
      intro = intro ? `${intro} ${line}` : line;
      continue;
    }

    if (section === "limitations") {
      const numMatch = rawLine.match(/^(\d+)\.\s+(.*)$/);
      if (numMatch) {
        const cleanTitle = numMatch[2].replace(/^\*\*(.*)\*\*$/, "$1").trim();
        currentLim = {
          num: numMatch[1].padStart(2, "0"),
          title: cleanTitle,
          bullets: [],
        };
        limitations.push(currentLim);
        continue;
      }
      const subMatch = rawLine.match(/^\s+-\s+(.*)$/);
      if (subMatch && currentLim) {
        currentLim.bullets.push(subMatch[1].trim());
      }
      continue;
    }

    if (section === "planned") {
      if (line.startsWith("### ")) {
        currentGroup = { title: line.slice(4).trim(), items: [] };
        groups.push(currentGroup);
        continue;
      }
      const checkMatch = line.match(/^-\s+\[([ xX])\]\s+(.*)$/);
      if (checkMatch && currentGroup) {
        const done = checkMatch[1].toLowerCase() === "x";
        const body = checkMatch[2].trim();
        const splitMatch = body.match(/^\*\*([^*]+?):?\*\*:?\s*(.*)$/);
        const title = splitMatch ? splitMatch[1].replace(/:$/, "").trim() : body;
        const detail = splitMatch ? splitMatch[2].trim() : "";
        currentGroup.items.push({ done, title, detail });
      }
    }
  }

  return { intro, limitations, groups };
}

export function RoadmapView({ onGoToFoundations, onGoToSecurity }: RoadmapViewProps) {
  const [filter, setFilter] = useState<"all" | "planned" | "done">("all");
  const parsed = useMemo(() => parseRoadmapMarkdown(roadmapRaw), []);

  const counts = useMemo(() => {
    let done = 0;
    let planned = 0;
    for (const g of parsed.groups) {
      for (const item of g.items) {
        if (item.done) done += 1;
        else planned += 1;
      }
    }
    return { done, planned, total: done + planned };
  }, [parsed.groups]);

  return (
    <article className="doc-page">
      <div className="doc-shell">
        <header className="doc-header">
          <div className="doc-meta">ROADMAP &amp; KNOWN LIMITATIONS · LIVE FROM ROADMAP.MD</div>
          <h2>Known Limitations &amp; Roadmap</h2>
          <p className="doc-intro">{renderInlineMarkdown(parsed.intro)}</p>

          <div className="sec-stat-strip">
            <div className="sec-stat-card">
              <span className="sec-stat-val">v0.5.2</span>
              <span className="sec-stat-lbl">Current Reference Release</span>
            </div>
            <div className="sec-stat-card">
              <span className="sec-stat-val">{parsed.limitations.length}</span>
              <span className="sec-stat-lbl">Documented Current Limits</span>
            </div>
            <div className="sec-stat-card">
              <span className="sec-stat-val">{counts.done}</span>
              <span className="sec-stat-lbl">Shipped Roadmap Milestones</span>
            </div>
            <div className="sec-stat-card">
              <span className="sec-stat-val">{counts.planned}</span>
              <span className="sec-stat-lbl">Open Next-Up Items</span>
            </div>
          </div>

          <div className="doc-actions">
            <button type="button" className="doc-primary-btn" onClick={onGoToSecurity}>
              Inspect Security &amp; Trust Model →
            </button>
            <a
              href="https://github.com/mcroydon/FactoryFactoryImpl/blob/main/ROADMAP.md"
              target="_blank"
              rel="noreferrer"
              className="secondary-btn roadmap-ext-link"
            >
              View raw ROADMAP.md on GitHub ↗
            </a>
          </div>
        </header>

        <section className="doc-section">
          <h3>1. Honest Limitations Today</h3>
          <p className="doc-sub">
            Where <code>ffimpl</code> currently draws boundaries, what requires explicit opt-in
            configuration, and what still escalates to human operators.
          </p>

          <div className="roadmap-limits-grid">
            {parsed.limitations.map((lim) => (
              <div key={lim.num} className="roadmap-limit-card">
                <div className="roadmap-limit-head">
                  <span className="roadmap-limit-num">{lim.num}</span>
                  <h4>{renderInlineMarkdown(lim.title)}</h4>
                </div>
                <ul className="roadmap-limit-bullets">
                  {lim.bullets.map((b, i) => (
                    <li key={i}>{renderInlineMarkdown(b)}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>

        <section className="doc-section">
          <div className="roadmap-toolbar">
            <div>
              <h3>2. Shipped Milestones &amp; Planned Work</h3>
              <p className="doc-sub">
                Rendered directly from the repository&apos;s <code>ROADMAP.md</code> at build time so
                readers never hit an external login wall or stale summary.
              </p>
            </div>
            <div className="roadmap-filter-pills" role="tablist" aria-label="Filter roadmap items">
              {([
                ["all", `All (${counts.total})`],
                ["planned", `Planned Next (${counts.planned})`],
                ["done", `Shipped (${counts.done})`],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  className={`tools-mini-btn ${filter === id ? "active" : ""}`}
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="roadmap-groups">
            {parsed.groups.map((group) => {
              const visibleItems = group.items.filter((item) => {
                if (filter === "done") return item.done;
                if (filter === "planned") return !item.done;
                return true;
              });
              if (visibleItems.length === 0) return null;
              return (
                <div key={group.title} className="roadmap-group">
                  <h4>{group.title}</h4>
                  <ul className="roadmap-list">
                    {visibleItems.map((item) => (
                      <li key={item.title} className={`roadmap-item ${item.done ? "is-done" : "is-planned"}`}>
                        <span className={`roadmap-badge ${item.done ? "done" : "planned"}`}>
                          {item.done ? "✓ Shipped" : "○ Planned"}
                        </span>
                        <div className="roadmap-item-copy">
                          <strong>{renderInlineMarkdown(item.title)}</strong>
                          {item.detail && <p>{renderInlineMarkdown(item.detail)}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>

        <footer className="doc-footer">
          <button type="button" className="secondary-btn" onClick={onGoToFoundations}>
            ← Back to 00: Foundations
          </button>
          <button type="button" className="doc-primary-btn" onClick={onGoToSecurity}>
            Open Security &amp; Trust Explorer →
          </button>
        </footer>
      </div>
    </article>
  );
}
