import { useState } from "react";
import { scopeAssetUrl } from "../api";
import type { IssueVisualsResponse, VisualArtifactItem } from "../types";

interface VisualGalleryProps {
  visuals: IssueVisualsResponse | null;
  loading?: boolean;
}

export function VisualGallery({ visuals, loading }: VisualGalleryProps) {
  const [expanded, setExpanded] = useState<VisualArtifactItem | null>(null);

  if (loading) {
    return <div className="empty-box">Loading visual verification artifacts…</div>;
  }

  const artifacts = visuals?.artifacts ?? [];
  if (artifacts.length === 0) {
    return null;
  }

  const manifest = visuals?.manifest;

  return (
    <div className="visual-section">
      {manifest && (
        <div className="visual-banner">
          <div className="visual-banner-left">
            <span className={`badge ${manifest.passed ? "ok" : "fail"}`}>
              {manifest.passed ? "VISUAL PASS" : "VISUAL FAIL"}
            </span>
            <strong>{manifest.summary}</strong>
          </div>
          <span className="mono-sm muted">
            {manifest.engine} · {manifest.viewport} · attempt {manifest.attempt}
          </span>
        </div>
      )}

      <div className="visual-grid">
        {artifacts.map((art) => {
          const isImage = art.mimeType.startsWith("image/");
          const src = scopeAssetUrl(art.url);
          return (
            <div key={`${art.path}-${art.route ?? art.label}`} className="visual-card">
              <div className="visual-card-head">
                <span className="mono-sm">{art.route ?? art.label}</span>
                <div className="visual-pill-row">
                  {typeof art.httpStatus === "number" && (
                    <span className={`badge ${art.httpStatus >= 200 && art.httpStatus < 400 ? "ok" : "fail"}`}>
                      HTTP {art.httpStatus}
                    </span>
                  )}
                  {typeof art.consoleErrors === "number" && (
                    <span className={`badge ${art.consoleErrors === 0 ? "ok" : "fail"}`}>
                      {art.consoleErrors} err
                    </span>
                  )}
                  {typeof art.pixelDiffRatio === "number" && (
                    <span className={`badge ${art.pixelDiffRatio <= 0.05 ? "info" : "warn"}`}>
                      Δ {(art.pixelDiffRatio * 100).toFixed(1)}%
                    </span>
                  )}
                </div>
              </div>

              {isImage ? (
                <button
                  type="button"
                  className="visual-thumb-btn"
                  onClick={() => setExpanded(art)}
                  title="Click to inspect full screenshot"
                >
                  <img src={src} alt={art.label} className="visual-thumb" loading="lazy" />
                </button>
              ) : (
                <div className="visual-report-box">
                  <span className="mono-sm muted">{art.path}</span>
                  <a href={src} target="_blank" rel="noreferrer" className="btn btn-xs">
                    Open JSON Report ↗
                  </a>
                </div>
              )}

              <div className="visual-card-foot mono-sm muted">
                <span>{art.viewport ?? "viewport"}</span>
                <span>{art.path}</span>
              </div>
            </div>
          );
        })}
      </div>

      {expanded && (
        <div className="modal-backdrop" onClick={() => setExpanded(null)}>
          <div className="modal visual-lightbox" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div>
                <strong>{expanded.route ?? expanded.label}</strong>{" "}
                <span className="mono-sm muted">({expanded.viewport ?? expanded.path})</span>
              </div>
              <button type="button" className="btn btn-xs" onClick={() => setExpanded(null)}>
                ✕ Close
              </button>
            </div>
            <div className="visual-lightbox-body">
              <img src={scopeAssetUrl(expanded.url)} alt={expanded.label} className="visual-full-img" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
