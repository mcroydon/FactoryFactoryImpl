import { useEffect, useState } from "react";
import { api } from "../api";
import type { BacklogIssue, IssueDetail, IssueDiffResult, IssueVisualsResponse } from "../types";
import { DiffViewer } from "./DiffViewer";
import { VisualGallery } from "./VisualGallery";
import { WaterfallView } from "./WaterfallView";

interface IssueDrawerProps {
  issueId: string | null;
  issueMeta?: BacklogIssue;
  canMutate: boolean;
  onClose: () => void;
  onActionComplete: (message: string) => Promise<void>;
}

export function IssueDrawer({
  issueId,
  issueMeta,
  canMutate,
  onClose,
  onActionComplete,
}: IssueDrawerProps) {
  const [tab, setTab] = useState<"timeline" | "diff" | "actions">("timeline");
  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [diff, setDiff] = useState<IssueDiffResult | null>(null);
  const [visuals, setVisuals] = useState<IssueVisualsResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Action form state
  const [overrideModel, setOverrideModel] = useState("");
  const [draftMode, setDraftMode] = useState<"inherit" | "true" | "false">("inherit");
  const [autoMergeMode, setAutoMergeMode] = useState<"inherit" | "true" | "false">("inherit");
  const [keepSandbox, setKeepSandbox] = useState(false);
  const [reviewFeedback, setReviewFeedback] = useState("");
  const [approveNote, setApproveNote] = useState("");
  const [mergeMethod, setMergeMethod] = useState<"squash" | "merge" | "rebase">("squash");

  useEffect(() => {
    if (!issueId) return;
    setFeedback(null);
    setDetail(null);
    setDiff(null);
    setVisuals(null);
    void api.getIssueDetail(issueId).then(setDetail).catch(() => undefined);
    void api.getIssueVisuals(issueId).then(setVisuals).catch(() => setVisuals(null));
    setLoadingDiff(true);
    void api
      .getIssueDiff(issueId)
      .then(setDiff)
      .catch(() => setDiff(null))
      .finally(() => setLoadingDiff(false));
  }, [issueId]);

  if (!issueId) return null;

  const title = detail?.title ?? issueMeta?.title ?? issueId;
  const status = issueMeta?.status ?? detail?.finalStatus ?? "unknown";

  const runAction = async (fn: () => Promise<string>) => {
    setBusy(true);
    setFeedback(null);
    try {
      const msg = await fn();
      setFeedback(msg);
      await onActionComplete(msg);
      const updated = await api.getIssueDetail(issueId).catch(() => null);
      if (updated) setDetail(updated);
      const updatedDiff = await api.getIssueDiff(issueId).catch(() => null);
      if (updatedDiff) setDiff(updatedDiff);
    } catch (err) {
      setFeedback(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <div className="drawer-id">
              <span className="mono-sm">{issueId}</span>
              <span className={`badge st-${status}`}>{status}</span>
              {detail?.commitSha && <code className="mono-sm">{detail.commitSha.slice(0, 8)}</code>}
            </div>
            <h2>{title}</h2>
          </div>
          <button type="button" className="btn btn-xs" onClick={onClose}>
            ✕ Close
          </button>
        </div>

        <div className="drawer-stats">
          <div>
            <span className="stat-label">Attempts</span>
            <span className="stat-val">{detail?.attempts ?? "—"}</span>
          </div>
          <div>
            <span className="stat-label">Tokens</span>
            <span className="stat-val">
              {typeof detail?.tokensUsed === "number" ? detail.tokensUsed.toLocaleString() : "—"}
            </span>
          </div>
          <div>
            <span className="stat-label">Cost</span>
            <span className="stat-val">
              {typeof detail?.costUsd === "number" ? `$${detail.costUsd.toFixed(4)}` : "—"}
            </span>
          </div>
          <div>
            <span className="stat-label">Diff</span>
            <span className="stat-val">
              {diff && diff.files.length > 0
                ? `${diff.files.length} files (+${diff.totalAdditions} / -${diff.totalDeletions})`
                : "none"}
            </span>
          </div>
        </div>

        {issueMeta?.description && (
          <p className="drawer-desc">{issueMeta.description}</p>
        )}

        <div className="tabs">
          <button
            type="button"
            className={`tab ${tab === "timeline" ? "active" : ""}`}
            onClick={() => setTab("timeline")}
          >
            Timeline & Waterfall ({detail?.events?.length ?? 0})
          </button>
          <button
            type="button"
            className={`tab ${tab === "diff" ? "active" : ""}`}
            onClick={() => setTab("diff")}
          >
            Diff &amp; Visuals ({diff?.files.length ?? 0}
            {(visuals?.artifacts.length ?? 0) > 0 ? ` · ${visuals!.artifacts.length} img` : ""})
          </button>
          <button
            type="button"
            className={`tab ${tab === "actions" ? "active" : ""}`}
            onClick={() => setTab("actions")}
          >
            Operator Actions
          </button>
        </div>

        {feedback && (
          <div className={`notice ${feedback.startsWith("Error:") ? "err" : "ok"}`}>{feedback}</div>
        )}

        <div className="drawer-body">
          {tab === "timeline" && (
            <WaterfallView
              events={detail?.events ?? []}
              emptyMessage="No execution events yet for this issue. Dispatch it from the Actions tab or Board."
            />
          )}

          {tab === "diff" && (
            <div className="stack">
              <VisualGallery visuals={visuals} />
              <DiffViewer diff={diff} loading={loadingDiff} />
            </div>
          )}

          {tab === "actions" && (
            <div className="actions-grid">
              {!canMutate && (
                <div className="notice warn">
                  Operator actions are disabled in read-only mode. Sign in with an authorized actor or run on loopback.
                </div>
              )}

              <div className="action-card">
                <h3>Dispatch Issue (`ffimpl tick --issue {issueId}`)</h3>
                <p className="muted">Run this single issue through the pipeline now with optional runtime overrides.</p>
                <div className="form-row">
                  <input
                    className="input"
                    placeholder="Optional worker model override (e.g. claude-sonnet-4-6)"
                    value={overrideModel}
                    onChange={(e) => setOverrideModel(e.target.value)}
                  />
                  <select
                    className="input"
                    aria-label="Draft PR override"
                    value={draftMode}
                    onChange={(e) => setDraftMode(e.target.value as "inherit" | "true" | "false")}
                  >
                    <option value="inherit">draft: inherit</option>
                    <option value="true">draft: true</option>
                    <option value="false">draft: false</option>
                  </select>
                  <select
                    className="input"
                    aria-label="Auto-merge override"
                    value={autoMergeMode}
                    onChange={(e) => setAutoMergeMode(e.target.value as "inherit" | "true" | "false")}
                  >
                    <option value="inherit">auto_merge: inherit</option>
                    <option value="true">auto_merge: true</option>
                    <option value="false">auto_merge: false</option>
                  </select>
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={keepSandbox}
                      onChange={(e) => setKeepSandbox(e.target.checked)}
                    />
                    Keep sandbox
                  </label>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!canMutate || busy}
                  onClick={() =>
                    runAction(async () => {
                      const r = await api.runTick({
                        issueId,
                        model: overrideModel.trim() || undefined,
                        draft: draftMode === "inherit" ? undefined : draftMode === "true",
                        autoMerge: autoMergeMode === "inherit" ? undefined : autoMergeMode === "true",
                        keepSandbox,
                      });
                      const o = r.outcomes[0];
                      return o
                        ? `Tick finished for ${o.issueId}: ${o.finalStatus}${o.reason ? ` (${o.reason})` : ""}`
                        : "Tick completed (no claimable work)";
                    })
                  }
                >
                  {busy ? "Running…" : `Run ${issueId} now`}
                </button>
              </div>

              <div className="action-card">
                <h3>Request Changes & Re-run with Feedback</h3>
                <p className="muted">
                  Send human review instructions directly into the worker's next attempt (reopens paused/blocked issues automatically).
                </p>
                <textarea
                  className="input textarea"
                  rows={3}
                  placeholder="Describe requested changes, edge cases to handle, or style adjustments…"
                  value={reviewFeedback}
                  onChange={(e) => setReviewFeedback(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={!canMutate || busy || !reviewFeedback.trim()}
                  onClick={() =>
                    runAction(async () => {
                      const text = reviewFeedback.trim();
                      const r = await api.runTick({
                        issueId,
                        feedback: text,
                        reopen: true,
                        model: overrideModel.trim() || undefined,
                        keepSandbox,
                      });
                      setReviewFeedback("");
                      const o = r.outcomes[0];
                      return o
                        ? `Re-ran ${o.issueId} with feedback → ${o.finalStatus}`
                        : `Re-run completed for ${issueId}`;
                    })
                  }
                >
                  {busy ? "Re-running…" : "Request Changes & Re-run"}
                </button>
              </div>

              <div className="action-card">
                <h3>Approve Human Gate (`ffimpl approve {issueId}`)</h3>
                <p className="muted">Record approval in the StateStore so a paused Level 4 issue can resume.</p>
                <input
                  className="input"
                  placeholder="Optional approval note"
                  value={approveNote}
                  onChange={(e) => setApproveNote(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-ok"
                  disabled={!canMutate || busy}
                  onClick={() =>
                    runAction(async () => {
                      await api.approveIssue({ issueId, note: approveNote.trim() || undefined });
                      return `Recorded approval for ${issueId}`;
                    })
                  }
                >
                  Approve {issueId}
                </button>
              </div>

              <div className="action-card">
                <h3>Merge PR (`ffimpl merge {issueId}`)</h3>
                <p className="muted">Mark Draft PR ready, merge via target plugin, delete branch, and run post_merge.</p>
                <div className="form-row">
                  <select
                    className="input"
                    value={mergeMethod}
                    onChange={(e) => setMergeMethod(e.target.value as "squash" | "merge" | "rebase")}
                  >
                    <option value="squash">squash</option>
                    <option value="merge">merge</option>
                    <option value="rebase">rebase</option>
                  </select>
                  <button
                    type="button"
                    className="btn"
                    disabled={!canMutate || busy}
                    onClick={() =>
                      runAction(async () => {
                        const res = await api.mergeRef({ ref: issueId, mergeMethod });
                        return res.merge.summary ?? `Merged ${issueId}`;
                      })
                    }
                  >
                    Merge {issueId}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
