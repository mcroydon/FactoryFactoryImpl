import { useMemo, useState } from "react";
import type { StoryChapter } from "./chapters";

interface ConfigDiffPaneProps {
  chapter: StoryChapter;
  prevChapter?: StoryChapter;
  yaml: string;
  onChangeYaml: (next: string) => void;
  onResetYaml: () => void;
  parseError?: string;
  warnings: string[];
}

export function ConfigDiffPane({
  chapter,
  prevChapter,
  yaml,
  onChangeYaml,
  onResetYaml,
  parseError,
  warnings,
}: ConfigDiffPaneProps) {
  const [mode, setMode] = useState<"diff" | "edit">("diff");
  const isDirty = yaml.trim() !== chapter.yaml.trim();

  const diffLines = useMemo(() => {
    const prevSet = new Set((prevChapter?.yaml ?? "").split("\n").map((l) => l.trim()));
    return yaml.split("\n").map((line, i) => {
      const trimmed = line.trim();
      const isAdded = Boolean(prevChapter) && trimmed.length > 0 && !prevSet.has(trimmed);
      return { num: i + 1, line, isAdded };
    });
  }, [yaml, prevChapter]);

  return (
    <section className="pane left-pane">
      <div className="story-card">
        <div className="story-header">
          <span className="chapter-pill">Chapter {chapter.number}</span>
          <span className="autonomy-pill">{chapter.autonomyTag}</span>
        </div>
        <h2>{chapter.title}</h2>
        <p className="story-change">
          <strong>What grew:</strong> {chapter.whatChanged}
        </p>
        <p className="story-bridge">
          <strong>DevOps → Neo-Factory bridge:</strong> {chapter.devopsBridge}
        </p>
        <div className="cli-hint">
          <span className="cli-label">Run locally:</span>
          <code>{chapter.cliCommand}</code>
        </div>
      </div>

      <div className="editor-bar">
        <div className="editor-title">
          <span className="dot green" />
          <code>factory.yml</code>
          <span className="line-count">{yaml.split("\n").length} lines</span>
          {isDirty && <span className="dirty-tag">modified</span>}
        </div>
        <div className="editor-actions">
          <button
            type="button"
            className={`seg-btn ${mode === "diff" ? "active" : ""}`}
            onClick={() => setMode("diff")}
          >
            Diff View
          </button>
          <button
            type="button"
            className={`seg-btn ${mode === "edit" ? "active" : ""}`}
            onClick={() => setMode("edit")}
          >
            Live Edit
          </button>
          {isDirty && (
            <button type="button" className="seg-btn" onClick={onResetYaml}>
              Reset
            </button>
          )}
        </div>
      </div>

      {chapter.experiments.length > 0 && (
        <div className="experiments-bar">
          <span className="exp-label">Try live:</span>
          {chapter.experiments.map((exp) => (
            <button
              key={exp.label}
              type="button"
              className="exp-chip"
              title={exp.description}
              onClick={() => {
                onChangeYaml(exp.transform(chapter.yaml));
                setMode("edit");
              }}
            >
              ✦ {exp.label}
            </button>
          ))}
        </div>
      )}

      {parseError && (
        <div className="alert error">
          <strong>Schema / Graph Error:</strong>
          <pre>{parseError}</pre>
        </div>
      )}

      {warnings.length > 0 && !parseError && (
        <div className="alert warn">
          <strong>Plan Warning:</strong> {warnings.join(" ")}
        </div>
      )}

      <div className="code-surface">
        {mode === "diff" ? (
          <div className="diff-viewer" onDoubleClick={() => setMode("edit")} title="Double-click to edit live">
            {diffLines.map((row) => (
              <div key={row.num} className={`diff-row ${row.isAdded ? "added" : ""}`}>
                <span className="ln">{row.num}</span>
                <span className="gutter">{row.isAdded ? "+" : " "}</span>
                <span className="code-text">{row.line || " "}</span>
              </div>
            ))}
          </div>
        ) : (
          <textarea
            className="yaml-editor"
            value={yaml}
            onChange={(e) => onChangeYaml(e.target.value)}
            spellCheck={false}
            aria-label="Editable factory.yml configuration"
          />
        )}
      </div>
    </section>
  );
}
