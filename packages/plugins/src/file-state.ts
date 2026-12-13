import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  ApprovalRecord,
  createEmptyState,
  FactoryState,
  HistoricalOutcome,
  PendingReviewRecord,
  StateStore,
} from "@ffimpl/core";

/**
 * Atomic, Crash-Safe File State Store (`.factory/state.json`)
 *
 * Uses per-file async serialization and atomic temp-file rename so parallel
 * workers or sudden restarts never corrupt leases, approvals, or cost totals.
 */
export class FileStateStore implements StateStore {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(public readonly filePath: string) {}

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  private async readDisk(factoryName: string): Promise<FactoryState> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as FactoryState;
      return {
        ...createEmptyState(factoryName),
        ...parsed,
        leases: parsed.leases ?? {},
        approvals: parsed.approvals ?? [],
        history: parsed.history ?? [],
        totals: { ...createEmptyState(factoryName).totals, ...(parsed.totals ?? {}) },
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return createEmptyState(factoryName);
      }
      throw err;
    }
  }

  private async writeDisk(state: FactoryState): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await fs.rename(tmp, this.filePath);
  }

  async load(factoryName: string): Promise<FactoryState> {
    return this.withLock(() => this.readDisk(factoryName));
  }

  async acquireLease(
    factoryName: string,
    issueId: string,
    ownerId: string,
    ttlMs: number
  ): Promise<boolean> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      const now = Date.now();

      // Reclaim any expired leases automatically
      for (const [id, lease] of Object.entries(st.leases)) {
        if (Date.parse(lease.expiresAt) <= now) {
          delete st.leases[id];
        }
      }

      const existing = st.leases[issueId];
      if (existing && existing.ownerId !== ownerId) {
        await this.writeDisk(st);
        return false;
      }

      st.leases[issueId] = {
        issueId,
        ownerId,
        acquiredAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      st.updatedAt = new Date(now).toISOString();
      await this.writeDisk(st);
      return true;
    });
  }

  async releaseLease(factoryName: string, issueId: string, ownerId: string): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      const existing = st.leases[issueId];
      if (existing && existing.ownerId === ownerId) {
        delete st.leases[issueId];
        st.updatedAt = new Date().toISOString();
        await this.writeDisk(st);
      }
    });
  }

  async recordApproval(factoryName: string, record: ApprovalRecord): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      st.approvals.push(record);
      st.updatedAt = new Date().toISOString();
      await this.writeDisk(st);
    });
  }

  async hasApproval(factoryName: string, issueId: string, gateId?: string): Promise<boolean> {
    const st = await this.load(factoryName);
    return st.approvals.some(
      (a) => a.issueId === issueId && (!gateId || a.gateId === "*" || a.gateId === gateId)
    );
  }

  async recordOutcome(factoryName: string, outcome: HistoricalOutcome): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      st.history.push(outcome);
      if (st.history.length > 200) st.history = st.history.slice(-200);
      st.totals.issuesProcessed += 1;
      if (outcome.finalStatus === "done") st.totals.issuesSucceeded += 1;
      st.totals.tokensUsed += outcome.tokensUsed;
      st.totals.costUsd = Number((st.totals.costUsd + outcome.costUsd).toFixed(6));
      st.updatedAt = new Date().toISOString();
      await this.writeDisk(st);
    });
  }

  async recordScoutRun(factoryName: string, titles: string[], ranAt = new Date().toISOString()): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      st.lastScoutAt = ranAt;
      const seen = new Set(st.scoutedTitles ?? []);
      for (const t of titles) {
        const norm = t.trim().toLowerCase();
        if (norm) seen.add(norm);
      }
      st.scoutedTitles = [...seen].slice(-200);
      st.updatedAt = new Date().toISOString();
      await this.writeDisk(st);
    });
  }

  async savePendingReview(factoryName: string, record: PendingReviewRecord): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      st.pendingReviews = { ...(st.pendingReviews ?? {}), [record.issueId]: record };
      st.updatedAt = new Date().toISOString();
      await this.writeDisk(st);
    });
  }

  async getPendingReview(factoryName: string, issueId: string): Promise<PendingReviewRecord | undefined> {
    const st = await this.load(factoryName);
    return st.pendingReviews?.[issueId];
  }

  async clearPendingReview(factoryName: string, issueId: string): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      if (st.pendingReviews && issueId in st.pendingReviews) {
        delete st.pendingReviews[issueId];
        st.updatedAt = new Date().toISOString();
        await this.writeDisk(st);
      }
    });
  }

  async revokeSession(factoryName: string, jti: string, expiresAtEpochSec: number): Promise<void> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      const nowSec = Math.floor(Date.now() / 1000);
      const next: Record<string, number> = {};
      for (const [k, exp] of Object.entries(st.revokedSessions ?? {})) {
        if (exp > nowSec) next[k] = exp;
      }
      next[jti] = expiresAtEpochSec;
      st.revokedSessions = next;
      st.updatedAt = new Date().toISOString();
      await this.writeDisk(st);
    });
  }

  async isSessionRevoked(factoryName: string, jti: string): Promise<boolean> {
    const st = await this.load(factoryName);
    const exp = st.revokedSessions?.[jti];
    return typeof exp === "number" && exp > Math.floor(Date.now() / 1000);
  }

  async recordWebhookDelivery(factoryName: string, deliveryId: string, ttlMs: number): Promise<boolean> {
    return this.withLock(async () => {
      const st = await this.readDisk(factoryName);
      const nowMs = Date.now();
      const next: Record<string, number> = {};
      for (const [k, exp] of Object.entries(st.webhookDeliveries ?? {})) {
        if (exp > nowMs) next[k] = exp;
      }
      if (deliveryId in next) {
        return false;
      }
      next[deliveryId] = nowMs + ttlMs;
      const entries = Object.entries(next);
      st.webhookDeliveries = entries.length > 1000 ? Object.fromEntries(entries.slice(-1000)) : next;
      st.updatedAt = new Date().toISOString();
      await this.writeDisk(st);
      return true;
    });
  }
}
