/**
 * Durable Factory State & Issue Leasing (OpenAI Symphony & Gas City pattern)
 *
 * Keeps crash-safe execution state outside agent context windows:
 *   - Per-issue leases with TTL prevent duplicate claims across restarts or parallel daemons
 *   - Async human approval records let `ffimpl approve <id>` resume paused Level 4 runs
 *   - Run history & cumulative totals track throughput, retries, tokens, and USD cost
 */

export interface IssueLease {
  issueId: string;
  ownerId: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface ApprovalRecord {
  issueId: string;
  gateId: string;
  approvedBy: string;
  approvedAt: string;
  note?: string;
  /** Optional commit SHA binding so stale approvals cannot approve unreviewed V2 code */
  commitSha?: string;
}

export interface PendingReviewRecord {
  issueId: string;
  workspaceId: string;
  branch: string;
  workspacePath: string;
  isolated: boolean;
  workspaceMode?: "worktree" | "clone";
  baseCommitSha?: string;
  stageIndex: number;
  gateId: string;
  pausedAt: string;
}

export interface HistoricalOutcome {
  issueId: string;
  title: string;
  finalStatus: string;
  attempts: number;
  tokensUsed: number;
  costUsd: number;
  releaseId?: string;
  completedAt: string;
}

export interface FactoryState {
  version: 1;
  factoryName: string;
  updatedAt: string;
  leases: Record<string, IssueLease>;
  approvals: ApprovalRecord[];
  history: HistoricalOutcome[];
  totals: {
    issuesProcessed: number;
    issuesSucceeded: number;
    tokensUsed: number;
    costUsd: number;
  };
  /** ISO timestamp of the last non-dry-run `ffimpl scout` execution (for cooldown enforcement) */
  lastScoutAt?: string;
  /** Lowercased/normalized titles previously proposed by `scout` (anti-churn memory) */
  scoutedTitles?: string[];
  /** Preserved workspaces paused at a pre-deploy `human` gate so post-approval runs land exact reviewed code */
  pendingReviews?: Record<string, PendingReviewRecord>;
  /** Persisted revoked session cookie JTIs -> Unix epoch expiry seconds */
  revokedSessions?: Record<string, number>;
  /** Persisted webhook delivery IDs -> Unix epoch expiry ms for replay deduplication */
  webhookDeliveries?: Record<string, number>;
}

export interface StateStore {
  load(factoryName: string): Promise<FactoryState>;
  acquireLease(factoryName: string, issueId: string, ownerId: string, ttlMs: number): Promise<boolean>;
  releaseLease(factoryName: string, issueId: string, ownerId: string): Promise<void>;
  recordApproval(factoryName: string, record: ApprovalRecord): Promise<void>;
  hasApproval(factoryName: string, issueId: string, gateId?: string): Promise<boolean>;
  recordOutcome(factoryName: string, outcome: HistoricalOutcome): Promise<void>;
  recordScoutRun?(factoryName: string, titles: string[], ranAt?: string): Promise<void>;
  savePendingReview?(factoryName: string, record: PendingReviewRecord): Promise<void>;
  getPendingReview?(factoryName: string, issueId: string): Promise<PendingReviewRecord | undefined>;
  clearPendingReview?(factoryName: string, issueId: string): Promise<void>;
  revokeSession?(factoryName: string, jti: string, expiresAtEpochSec: number): Promise<void>;
  isSessionRevoked?(factoryName: string, jti: string): Promise<boolean>;
  /** Records a webhook delivery ID for `ttlMs`. Returns `true` if newly recorded, `false` if duplicate. */
  recordWebhookDelivery?(factoryName: string, deliveryId: string, ttlMs: number): Promise<boolean>;
}

export function createEmptyState(factoryName: string): FactoryState {
  return {
    version: 1,
    factoryName,
    updatedAt: new Date().toISOString(),
    leases: {},
    approvals: [],
    history: [],
    totals: {
      issuesProcessed: 0,
      issuesSucceeded: 0,
      tokensUsed: 0,
      costUsd: 0,
    },
  };
}

/**
 * Sums USD spend recorded in `state.history` within a rolling window (default 24 hours).
 */
export function computeRollingSpendUsd(
  state: FactoryState,
  windowMs = 24 * 60 * 60 * 1000,
  nowMs = Date.now()
): number {
  const cutoff = nowMs - windowMs;
  let total = 0;
  for (const item of state.history) {
    const ts = Date.parse(item.completedAt);
    if (!Number.isNaN(ts) && ts >= cutoff && Number.isFinite(item.costUsd)) {
      total += item.costUsd;
    }
  }
  return Number(total.toFixed(6));
}

/**
 * Counts trailing consecutive failed/blocked outcomes at the end of `state.history`.
 * Intentional `in_review` human-gate pauses do not increment the failure streak.
 */
export function countRecentConsecutiveFailures(state: FactoryState): number {
  let streak = 0;
  for (let i = state.history.length - 1; i >= 0; i -= 1) {
    const status = state.history[i].finalStatus;
    if (status === "blocked") {
      streak += 1;
    } else if (status === "done") {
      break;
    }
  }
  return streak;
}

/**
 * Browser-safe & test-safe in-memory StateStore implementation.
 */
export class MemoryStateStore implements StateStore {
  private state?: FactoryState;

  async load(factoryName: string): Promise<FactoryState> {
    if (!this.state) {
      this.state = createEmptyState(factoryName);
    }
    return this.state;
  }

  async acquireLease(factoryName: string, issueId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const st = await this.load(factoryName);
    const now = Date.now();
    const existing = st.leases[issueId];
    if (existing && existing.ownerId !== ownerId && Date.parse(existing.expiresAt) > now) {
      return false;
    }
    st.leases[issueId] = {
      issueId,
      ownerId,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    st.updatedAt = new Date(now).toISOString();
    return true;
  }

  async releaseLease(factoryName: string, issueId: string, ownerId: string): Promise<void> {
    const st = await this.load(factoryName);
    const existing = st.leases[issueId];
    if (existing && existing.ownerId === ownerId) {
      delete st.leases[issueId];
      st.updatedAt = new Date().toISOString();
    }
  }

  async recordApproval(factoryName: string, record: ApprovalRecord): Promise<void> {
    const st = await this.load(factoryName);
    st.approvals.push(record);
    st.updatedAt = new Date().toISOString();
  }

  async hasApproval(factoryName: string, issueId: string, gateId?: string): Promise<boolean> {
    const st = await this.load(factoryName);
    return st.approvals.some(
      (a) => a.issueId === issueId && (!gateId || a.gateId === "*" || a.gateId === gateId)
    );
  }

  async recordOutcome(factoryName: string, outcome: HistoricalOutcome): Promise<void> {
    const st = await this.load(factoryName);
    st.history.push(outcome);
    if (st.history.length > 200) st.history = st.history.slice(-200);
    st.totals.issuesProcessed += 1;
    if (outcome.finalStatus === "done") st.totals.issuesSucceeded += 1;
    st.totals.tokensUsed += outcome.tokensUsed;
    st.totals.costUsd = Number((st.totals.costUsd + outcome.costUsd).toFixed(6));
    st.updatedAt = new Date().toISOString();
  }

  async recordScoutRun(factoryName: string, titles: string[], ranAt = new Date().toISOString()): Promise<void> {
    const st = await this.load(factoryName);
    st.lastScoutAt = ranAt;
    const seen = new Set(st.scoutedTitles ?? []);
    for (const t of titles) {
      const norm = t.trim().toLowerCase();
      if (norm) seen.add(norm);
    }
    st.scoutedTitles = [...seen].slice(-200);
    st.updatedAt = new Date().toISOString();
  }

  async savePendingReview(factoryName: string, record: PendingReviewRecord): Promise<void> {
    const st = await this.load(factoryName);
    st.pendingReviews = { ...(st.pendingReviews ?? {}), [record.issueId]: record };
    st.updatedAt = new Date().toISOString();
  }

  async getPendingReview(factoryName: string, issueId: string): Promise<PendingReviewRecord | undefined> {
    const st = await this.load(factoryName);
    return st.pendingReviews?.[issueId];
  }

  async clearPendingReview(factoryName: string, issueId: string): Promise<void> {
    const st = await this.load(factoryName);
    if (st.pendingReviews && issueId in st.pendingReviews) {
      delete st.pendingReviews[issueId];
      st.updatedAt = new Date().toISOString();
    }
  }

  async revokeSession(factoryName: string, jti: string, expiresAtEpochSec: number): Promise<void> {
    const st = await this.load(factoryName);
    const nowSec = Math.floor(Date.now() / 1000);
    const next: Record<string, number> = {};
    for (const [k, exp] of Object.entries(st.revokedSessions ?? {})) {
      if (exp > nowSec) next[k] = exp;
    }
    next[jti] = expiresAtEpochSec;
    st.revokedSessions = next;
    st.updatedAt = new Date().toISOString();
  }

  async isSessionRevoked(factoryName: string, jti: string): Promise<boolean> {
    const st = await this.load(factoryName);
    const exp = st.revokedSessions?.[jti];
    return typeof exp === "number" && exp > Math.floor(Date.now() / 1000);
  }

  async recordWebhookDelivery(factoryName: string, deliveryId: string, ttlMs: number): Promise<boolean> {
    const st = await this.load(factoryName);
    const nowMs = Date.now();
    const next: Record<string, number> = {};
    for (const [k, exp] of Object.entries(st.webhookDeliveries ?? {})) {
      if (exp > nowMs) next[k] = exp;
    }
    if (deliveryId in next) {
      st.webhookDeliveries = next;
      return false;
    }
    next[deliveryId] = nowMs + ttlMs;
    st.webhookDeliveries = next;
    st.updatedAt = new Date().toISOString();
    return true;
  }
}
