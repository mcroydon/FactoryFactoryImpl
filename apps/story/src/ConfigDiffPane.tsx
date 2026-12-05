import { useEffect, useMemo, useState } from "react";
import type { FactoryConfig } from "@ffimpl/core";
import type { StoryChapter } from "./chapters";
import {
  analyzeSafeguards,
  PLAYGROUND_SNIPPETS,
  type SafeguardKey,
} from "./playground";

interface ConfigDiffPaneProps {
  chapter: StoryChapter;
  prevChapter?: StoryChapter;
  yaml: string;
  parsedConfig?: FactoryConfig;
  onChangeYaml: (next: string) => void;
  onResetYaml: () => void;
  onCopyShareLink: () => void;
  shareCopied: boolean;
  parseError?: string;
  warnings: string[];
  /** Optional external signal to switch into edit mode (e.g. when loading a shared custom spec) */
  forceEditToken?: number;
}

export function ConfigDiffPane({
  chapter,
  prevChapter,
  yaml,
  parsedConfig,
  onChangeYaml,
  onResetYaml,
  onCopyShareLink,
  shareCopied,
  parseError,
  warnings,
  forceEditToken,
}: ConfigDiffPaneProps) {
  const [mode, setMode] = useState<"diff" | "edit">("diff");
  const [diffBase, setDiffBase] = useState<"prev" | "default">("prev");
  const isDirty = yaml.trim() !== chapter.yaml.trim();

  useEffect(() => {
    if (forceEditToken && forceEditToken > 0) {
      setMode("edit");
    }
  }, [forceEditToken]);

  useEffect(() => {
    setDiffBase("prev");
  }, [chapter.id]);

  const safeguards = useMemo(
    () => (parsedConfig ? analyzeSafeguards(parsedConfig) : null),
    [parsedConfig]
  );

  const baselineYaml = useMemo(() => {
    if (isDirty && (diffBase === "default" || !prevChapter)) {
      return chapter.yaml;
    }
    return prevChapter?.yaml ?? "";
  }, [isDirty, diffBase, prevChapter, chapter.yaml]);

  const diffLines = useMemo(() => {
    const hasBaseline = baselineYaml.length > 0;
    const prevSet = new Set(baselineYaml.split("\n").map((l) => l.trim()));
    return yaml.split("\n").map((line, i) => {
      const trimmed = line.trim();
      const isAdded = hasBaseline && trimmed.length > 0 && !prevSet.has(trimmed);
      return { num: i + 1, line, isAdded };
    });
  }, [yaml, baselineYaml]);

  const applySnippet = (id: SafeguardKey) => {
    if (!parsedConfig) return;
    const snippet = PLAYGROUND_SNIPPETS.find((s) => s.id === id);
    if (!snippet) return;
    const next = snippet.apply(yaml, parsedConfig);
    if (next !== yaml) {
      onChangeYaml(next);
      setMode("edit");
    }
  };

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
          <span className={`dot ${parseError ? "red" : "green"}`} />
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
          {mode === "diff" && isDirty && prevChapter && (
            <button
              type="button"
              className="seg-btn"
              onClick={() => setDiffBase((b) => (b === "prev" ? "default" : "prev"))}
              title="Switch diff baseline between previous chapter and this chapter's default YAML"
            >
              {diffBase === "prev" ? `vs Ch ${prevChapter.number}` : "vs Default"}
            </button>
          )}
          {isDirty && (
            <button type="button" className="seg-btn" onClick={onResetYaml}>
              Reset
            </button>
          )}
          <button
            type="button"
            className={`seg-btn ${shareCopied ? "copied" : ""}`}
            onClick={onCopyShareLink}
            title="Copy a shareable permalink encoding this chapter, custom YAML edits, and chaos toggles"
          >
            {shareCopied ? "✓ Copied" : "Share"}
          </button>
        </div>
      </div>

      {safeguards && (
        <div className="safeguards-bar" aria-label="Playground safeguard composer">
          <span className="exp-label">Safeguards:</span>
          {PLAYGROUND_SNIPPETS.map((snip) => {
            const active = safeguards[snip.id];
            return (
              <button
                key={snip.id}
                type="button"
                className={`safeguard-chip ${active ? "present" : "missing"}`}
                disabled={active}
                title={
                  active
                    ? `${snip.label.replace(/^\+\s*/, "")} is active in this factory.yml`
                    : snip.description
                }
                onClick={() => applySnippet(snip.id)}
              >
                {active ? `✓ ${snip.label.replace(/^\+\s*/, "")}` : snip.label}
              </button>
            );
          })}
        </div>
      )}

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
          <div
            className="diff-viewer"
            onDoubleClick={() => setMode("edit")}
            title="Double-click to edit live"
          >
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
            onKeyDown={(e) => {
              if (e.key === "Tab") {
                e.preventDefault();
                const el = e.currentTarget;
                const start = el.selectionStart;
                const end = el.selectionEnd;
                const next = `${yaml.slice(0, start)}  ${yaml.slice(end)}`;
                onChangeYaml(next);
                requestAnimationFrame(() => {
                  el.selectionStart = start + 2;
                  el.selectionEnd = start + 2;
                });
              }
            }}
            spellCheck={false}
            aria-label="Editable factory.yml configuration"
          />
        )}
      </div>
    </section>
  );
}
