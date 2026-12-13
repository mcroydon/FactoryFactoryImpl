import { useState } from "react";
import type { IssueDiffResult, ParsedDiffFile } from "../types";

interface DiffViewerProps {
  diff: IssueDiffResult | null;
  loading?: boolean;
}

function renderPatchLines(file: ParsedDiffFile) {
  const lines = file.patch.split("\n");
  let oldLine = 0;
  let newLine = 0;

  return lines.map((line, idx) => {
    if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file ") || line.startsWith("deleted file ")) {
      return (
        <div key={idx} className="diff-line diff-meta">
          <span className="diff-ln" />
          <span className="diff-ln" />
          <span className="diff-code">{line}</span>
        </div>
      );
    }
    if (line.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      return (
        <div key={idx} className="diff-line diff-hunk">
          <span className="diff-ln">…</span>
          <span className="diff-ln">…</span>
          <span className="diff-code">{line}</span>
        </div>
      );
    }
    if (line.startsWith("+")) {
      const ln = newLine++;
      return (
        <div key={idx} className="diff-line diff-add">
          <span className="diff-ln" />
          <span className="diff-ln">{ln}</span>
          <span className="diff-code">{line}</span>
        </div>
      );
    }
    if (line.startsWith("-")) {
      const ln = oldLine++;
      return (
        <div key={idx} className="diff-line diff-del">
          <span className="diff-ln">{ln}</span>
          <span className="diff-ln" />
          <span className="diff-code">{line}</span>
        </div>
      );
    }
    const o = oldLine > 0 ? oldLine++ : "";
    const n = newLine > 0 ? newLine++ : "";
    return (
      <div key={idx} className="diff-line">
        <span className="diff-ln">{o}</span>
        <span className="diff-ln">{n}</span>
        <span className="diff-code">{line}</span>
      </div>
    );
  });
}

export function DiffViewer({ diff, loading }: DiffViewerProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  if (loading) {
    return <div className="empty-box">Loading git diff…</div>;
  }

  if (!diff || diff.files.length === 0) {
    return (
      <div className="empty-box">
        No local git diff available for this issue yet. Diffs appear once a worker modifies a worktree,
        pushes a factory branch, or lands a commit.
      </div>
    );
  }

  const visibleFiles = selectedPath
    ? diff.files.filter((f) => f.path === selectedPath)
    : diff.files;

  return (
    <div className="diff-viewer">
      <div className="diff-toolbar">
        <div className="diff-summary">
          <span className="badge info">{diff.source}</span>
          {diff.ref && <code className="mono-sm">{diff.ref}</code>}
          <span>{diff.files.length} file(s)</span>
          <span className="diff-stat-add">+{diff.totalAdditions}</span>
          <span className="diff-stat-del">-{diff.totalDeletions}</span>
          {diff.truncated && <span className="badge warn">truncated</span>}
        </div>
        {selectedPath && (
          <button type="button" className="btn btn-xs" onClick={() => setSelectedPath(null)}>
            Show all files
          </button>
        )}
      </div>

      <div className="diff-layout">
        <aside className="diff-file-tree">
          <button
            type="button"
            className={`diff-tree-item ${selectedPath === null ? "active" : ""}`}
            onClick={() => setSelectedPath(null)}
          >
            <span>All files ({diff.files.length})</span>
          </button>
          {diff.files.map((f) => (
            <button
              key={f.path}
              type="button"
              className={`diff-tree-item ${selectedPath === f.path ? "active" : ""}`}
              onClick={() => setSelectedPath(f.path)}
              title={f.path}
            >
              <span className={`file-status st-${f.status}`}>{f.status[0].toUpperCase()}</span>
              <span className="file-name">{f.path}</span>
              <span className="file-counts">
                <span className="diff-stat-add">+{f.additions}</span>
                <span className="diff-stat-del">-{f.deletions}</span>
              </span>
            </button>
          ))}
        </aside>

        <div className="diff-patches">
          {visibleFiles.map((f) => (
            <div key={f.path} className="diff-file-card">
              <div className="diff-file-head">
                <span className={`file-status st-${f.status}`}>{f.status}</span>
                <code>{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</code>
                <span className="file-counts">
                  <span className="diff-stat-add">+{f.additions}</span>{" "}
                  <span className="diff-stat-del">-{f.deletions}</span>
                </span>
              </div>
              <div className="diff-code-wrap">{renderPatchLines(f)}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
