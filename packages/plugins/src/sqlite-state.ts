import { promises as fs } from "node:fs";
import path from "node:path";
import {
  ApprovalRecord,
  createEmptyState,
  FactoryConfig,
  FactoryState,
  HistoricalOutcome,
  IssueLease,
  PendingReviewRecord,
  StateStore,
} from "@ffimpl/core";
import { FileStateStore } from "./file-state.js";
import { HttpStateStore, PostgresStateStore } from "./remote-state.js";

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabase;
}

/**
 * ACID SQLite State Store (`.factory/state.db`) powered by Node's built-in `node:sqlite`.
 *
 * Zero external native dependencies: uses WAL mode + busy_timeout + IMMEDIATE transactions
 * for crash-safe multi-process leases, approvals, 24h rolling cost history, and scout memory.
 */
export class SqliteStateStore implements StateStore {
  private dbPromise?: Promise<SqliteDatabase>;
  private db?: SqliteDatabase;

  constructor(public readonly dbPath: string) {}

  private async getDb(): Promise<SqliteDatabase> {
    if (this.db) return this.db;
    if (!this.dbPromise) {
      this.dbPromise = (async () => {
        let sqliteMod: NodeSqliteModule;
        try {
          sqliteMod = (await import("node:sqlite" as string)) as unknown as NodeSqliteModule;
        } catch (err) {
          throw new Error(
            `state.backend: sqlite requires Node.js >= 22.5 with built-in \`node:sqlite\` (${err instanceof Error ? err.message : String(err)})`
          );
        }

        if (this.dbPath !== ":memory:") {
          await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
        }
        const db = new sqliteMod.DatabaseSync(this.dbPath);
        db.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA busy_timeout = 5000;
          PRAGMA synchronous = NORMAL;

          CREATE TABLE IF NOT EXISTS leases (
            factory_name TEXT NOT NULL,
            issue_id     TEXT NOT NULL,
            owner_id     TEXT NOT NULL,
            acquired_at  TEXT NOT NULL,
            expires_at   TEXT NOT NULL,
            PRIMARY KEY (factory_name, issue_id)
          );

          CREATE TABLE IF NOT EXISTS approvals (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            factory_name TEXT NOT NULL,
            issue_id     TEXT NOT NULL,
            gate_id      TEXT NOT NULL,
            approved_by  TEXT NOT NULL,
            approved_at  TEXT NOT NULL,
            note         TEXT,
            commit_sha   TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_approvals_lookup
            ON approvals (factory_name, issue_id, gate_id);

          CREATE TABLE IF NOT EXISTS pending_reviews (
            factory_name TEXT NOT NULL,
            issue_id     TEXT NOT NULL,
            record_json  TEXT NOT NULL,
            paused_at    TEXT NOT NULL,
            PRIMARY KEY (factory_name, issue_id)
          );

          CREATE TABLE IF NOT EXISTS history (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            factory_name TEXT NOT NULL,
            issue_id     TEXT NOT NULL,
            title        TEXT NOT NULL,
            final_status TEXT NOT NULL,
            attempts     INTEGER NOT NULL,
            tokens_used  INTEGER NOT NULL,
            cost_usd     REAL NOT NULL,
            release_id   TEXT,
            completed_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_history_factory_time
            ON history (factory_name, completed_at);

          CREATE TABLE IF NOT EXISTS factory_meta (
            factory_name        TEXT PRIMARY KEY,
            updated_at          TEXT NOT NULL,
            issues_processed    INTEGER NOT NULL DEFAULT 0,
            issues_succeeded    INTEGER NOT NULL DEFAULT 0,
            tokens_used         INTEGER NOT NULL DEFAULT 0,
            cost_usd            REAL NOT NULL DEFAULT 0,
            last_scout_at       TEXT,
            scouted_titles_json TEXT NOT NULL DEFAULT '[]'
          );

          CREATE TABLE IF NOT EXISTS revoked_sessions (
            factory_name TEXT NOT NULL,
            jti          TEXT NOT NULL,
            expires_at   INTEGER NOT NULL,
            PRIMARY KEY (factory_name, jti)
          );

          CREATE TABLE IF NOT EXISTS webhook_deliveries (
            factory_name TEXT NOT NULL,
            delivery_id  TEXT NOT NULL,
            expires_at   INTEGER NOT NULL,
            PRIMARY KEY (factory_name, delivery_id)
          );
        `);

        // Backwards-compatible migration for existing SQLite databases created before commit_sha
        const approvalCols = db.prepare(`PRAGMA table_info(approvals)`).all();
        if (!approvalCols.some((c) => String(c.name) === "commit_sha")) {
          db.exec(`ALTER TABLE approvals ADD COLUMN commit_sha TEXT`);
        }

        this.db = db;
        return db;
      })();
    }
    return this.dbPromise;
  }

  private ensureMetaRow(db: SqliteDatabase, factoryName: string, nowIso: string): void {
    db.prepare(
      `INSERT OR IGNORE INTO factory_meta (factory_name, updated_at) VALUES (?, ?)`
    ).run(factoryName, nowIso);
  }

  private runTransaction<T>(db: SqliteDatabase, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  async load(factoryName: string): Promise<FactoryState> {
    const db = await this.getDb();
    const empty = createEmptyState(factoryName);

    const meta = db
      .prepare(`SELECT * FROM factory_meta WHERE factory_name = ?`)
      .get(factoryName);

    const leaseRows = db
      .prepare(`SELECT issue_id, owner_id, acquired_at, expires_at FROM leases WHERE factory_name = ?`)
      .all(factoryName);
    const leases: Record<string, IssueLease> = {};
    for (const r of leaseRows) {
      const issueId = String(r.issue_id);
      leases[issueId] = {
        issueId,
        ownerId: String(r.owner_id),
        acquiredAt: String(r.acquired_at),
        expiresAt: String(r.expires_at),
      };
    }

    const approvalRows = db
      .prepare(
        `SELECT issue_id, gate_id, approved_by, approved_at, note, commit_sha FROM approvals WHERE factory_name = ? ORDER BY id ASC`
      )
      .all(factoryName);
    const approvals: ApprovalRecord[] = approvalRows.map((r) => ({
      issueId: String(r.issue_id),
      gateId: String(r.gate_id),
      approvedBy: String(r.approved_by),
      approvedAt: String(r.approved_at),
      ...(typeof r.note === "string" ? { note: r.note } : {}),
      ...(typeof r.commit_sha === "string" ? { commitSha: r.commit_sha } : {}),
    }));

    const pendingRows = db
      .prepare(`SELECT issue_id, record_json FROM pending_reviews WHERE factory_name = ?`)
      .all(factoryName);
    const pendingReviews: Record<string, PendingReviewRecord> = {};
    for (const r of pendingRows) {
      if (typeof r.record_json !== "string") continue;
      try {
        const parsed = JSON.parse(r.record_json) as PendingReviewRecord;
        if (parsed && typeof parsed.issueId === "string") {
          pendingReviews[parsed.issueId] = parsed;
        }
      } catch {
        // ignore malformed row
      }
    }

    const historyRows = db
      .prepare(
        `SELECT issue_id, title, final_status, attempts, tokens_used, cost_usd, release_id, completed_at
         FROM (SELECT * FROM history WHERE factory_name = ? ORDER BY id DESC LIMIT 200)
         ORDER BY id ASC`
      )
      .all(factoryName);
    const history: HistoricalOutcome[] = historyRows.map((r) => ({
      issueId: String(r.issue_id),
      title: String(r.title),
      finalStatus: String(r.final_status),
      attempts: Number(r.attempts),
      tokensUsed: Number(r.tokens_used),
      costUsd: Number(r.cost_usd),
      ...(typeof r.release_id === "string" ? { releaseId: r.release_id } : {}),
      completedAt: String(r.completed_at),
    }));

    let scoutedTitles: string[] | undefined;
    if (meta && typeof meta.scouted_titles_json === "string") {
      try {
        const parsed = JSON.parse(meta.scouted_titles_json) as unknown;
        if (Array.isArray(parsed) && parsed.length > 0) {
          scoutedTitles = parsed.map(String);
        }
      } catch {
        // ignore malformed json
      }
    }

    return {
      ...empty,
      updatedAt: meta ? String(meta.updated_at) : empty.updatedAt,
      leases,
      approvals,
      history,
      totals: meta
        ? {
            issuesProcessed: Number(meta.issues_processed ?? 0),
            issuesSucceeded: Number(meta.issues_succeeded ?? 0),
            tokensUsed: Number(meta.tokens_used ?? 0),
            costUsd: Number(meta.cost_usd ?? 0),
          }
        : empty.totals,
      ...(meta && typeof meta.last_scout_at === "string" ? { lastScoutAt: meta.last_scout_at } : {}),
      ...(scoutedTitles ? { scoutedTitles } : {}),
      ...(Object.keys(pendingReviews).length > 0 ? { pendingReviews } : {}),
    };
  }

  async acquireLease(
    factoryName: string,
    issueId: string,
    ownerId: string,
    ttlMs: number
  ): Promise<boolean> {
    const db = await this.getDb();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresIso = new Date(now + ttlMs).toISOString();

    return this.runTransaction(db, () => {
      db.prepare(`DELETE FROM leases WHERE factory_name = ? AND expires_at <= ?`).run(
        factoryName,
        nowIso
      );

      const existing = db
        .prepare(`SELECT owner_id, expires_at FROM leases WHERE factory_name = ? AND issue_id = ?`)
        .get(factoryName, issueId);

      if (existing && String(existing.owner_id) !== ownerId && Date.parse(String(existing.expires_at)) > now) {
        return false;
      }

      db.prepare(
        `INSERT INTO leases (factory_name, issue_id, owner_id, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (factory_name, issue_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           acquired_at = excluded.acquired_at,
           expires_at = excluded.expires_at`
      ).run(factoryName, issueId, ownerId, nowIso, expiresIso);

      this.ensureMetaRow(db, factoryName, nowIso);
      db.prepare(`UPDATE factory_meta SET updated_at = ? WHERE factory_name = ?`).run(nowIso, factoryName);
      return true;
    });
  }

  async releaseLease(factoryName: string, issueId: string, ownerId: string): Promise<void> {
    const db = await this.getDb();
    const nowIso = new Date().toISOString();
    this.runTransaction(db, () => {
      db.prepare(`DELETE FROM leases WHERE factory_name = ? AND issue_id = ? AND owner_id = ?`).run(
        factoryName,
        issueId,
        ownerId
      );
      this.ensureMetaRow(db, factoryName, nowIso);
      db.prepare(`UPDATE factory_meta SET updated_at = ? WHERE factory_name = ?`).run(nowIso, factoryName);
    });
  }

  async recordApproval(factoryName: string, record: ApprovalRecord): Promise<void> {
    const db = await this.getDb();
    const nowIso = new Date().toISOString();
    this.runTransaction(db, () => {
      db.prepare(
        `INSERT INTO approvals (factory_name, issue_id, gate_id, approved_by, approved_at, note, commit_sha)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        factoryName,
        record.issueId,
        record.gateId,
        record.approvedBy,
        record.approvedAt,
        record.note ?? null,
        record.commitSha ?? null
      );
      this.ensureMetaRow(db, factoryName, nowIso);
      db.prepare(`UPDATE factory_meta SET updated_at = ? WHERE factory_name = ?`).run(nowIso, factoryName);
    });
  }

  async savePendingReview(factoryName: string, record: PendingReviewRecord): Promise<void> {
    const db = await this.getDb();
    const nowIso = new Date().toISOString();
    this.runTransaction(db, () => {
      db.prepare(
        `INSERT INTO pending_reviews (factory_name, issue_id, record_json, paused_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (factory_name, issue_id) DO UPDATE SET
           record_json = excluded.record_json,
           paused_at = excluded.paused_at`
      ).run(factoryName, record.issueId, JSON.stringify(record), record.pausedAt);
      this.ensureMetaRow(db, factoryName, nowIso);
      db.prepare(`UPDATE factory_meta SET updated_at = ? WHERE factory_name = ?`).run(nowIso, factoryName);
    });
  }

  async getPendingReview(factoryName: string, issueId: string): Promise<PendingReviewRecord | undefined> {
    const db = await this.getDb();
    const row = db
      .prepare(`SELECT record_json FROM pending_reviews WHERE factory_name = ? AND issue_id = ? LIMIT 1`)
      .get(factoryName, issueId);
    if (!row || typeof row.record_json !== "string") return undefined;
    try {
      return JSON.parse(row.record_json) as PendingReviewRecord;
    } catch {
      return undefined;
    }
  }

  async clearPendingReview(factoryName: string, issueId: string): Promise<void> {
    const db = await this.getDb();
    const nowIso = new Date().toISOString();
    this.runTransaction(db, () => {
      db.prepare(`DELETE FROM pending_reviews WHERE factory_name = ? AND issue_id = ?`).run(
        factoryName,
        issueId
      );
      this.ensureMetaRow(db, factoryName, nowIso);
      db.prepare(`UPDATE factory_meta SET updated_at = ? WHERE factory_name = ?`).run(nowIso, factoryName);
    });
  }

  async hasApproval(factoryName: string, issueId: string, gateId?: string): Promise<boolean> {
    const db = await this.getDb();
    const row = gateId
      ? db
          .prepare(
            `SELECT 1 AS ok FROM approvals WHERE factory_name = ? AND issue_id = ? AND (gate_id = '*' OR gate_id = ?) LIMIT 1`
          )
          .get(factoryName, issueId, gateId)
      : db
          .prepare(`SELECT 1 AS ok FROM approvals WHERE factory_name = ? AND issue_id = ? LIMIT 1`)
          .get(factoryName, issueId);
    return Boolean(row);
  }

  async recordOutcome(factoryName: string, outcome: HistoricalOutcome): Promise<void> {
    const db = await this.getDb();
    const nowIso = new Date().toISOString();
    this.runTransaction(db, () => {
      db.prepare(
        `INSERT INTO history (factory_name, issue_id, title, final_status, attempts, tokens_used, cost_usd, release_id, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        factoryName,
        outcome.issueId,
        outcome.title,
        outcome.finalStatus,
        outcome.attempts,
        outcome.tokensUsed,
        outcome.costUsd,
        outcome.releaseId ?? null,
        outcome.completedAt
      );

      this.ensureMetaRow(db, factoryName, nowIso);
      db.prepare(
        `UPDATE factory_meta
         SET updated_at = ?,
             issues_processed = issues_processed + 1,
             issues_succeeded = issues_succeeded + ?,
             tokens_used = tokens_used + ?,
             cost_usd = ROUND(cost_usd + ?, 6)
         WHERE factory_name = ?`
      ).run(
        nowIso,
        outcome.finalStatus === "done" ? 1 : 0,
        outcome.tokensUsed,
        outcome.costUsd,
        factoryName
      );
    });
  }

  async recordScoutRun(
    factoryName: string,
    titles: string[],
    ranAt = new Date().toISOString()
  ): Promise<void> {
    const db = await this.getDb();
    this.runTransaction(db, () => {
      this.ensureMetaRow(db, factoryName, ranAt);
      const row = db
        .prepare(`SELECT scouted_titles_json FROM factory_meta WHERE factory_name = ?`)
        .get(factoryName);
      const existing: string[] =
        row && typeof row.scouted_titles_json === "string"
          ? (JSON.parse(row.scouted_titles_json) as string[])
          : [];
      const seen = new Set(existing);
      for (const t of titles) {
        const norm = t.trim().toLowerCase();
        if (norm) seen.add(norm);
      }
      const next = [...seen].slice(-200);
      db.prepare(
        `UPDATE factory_meta SET last_scout_at = ?, scouted_titles_json = ?, updated_at = ? WHERE factory_name = ?`
      ).run(ranAt, JSON.stringify(next), ranAt, factoryName);
    });
  }

  async revokeSession(factoryName: string, jti: string, expiresAtEpochSec: number): Promise<void> {
    const db = await this.getDb();
    const nowSec = Math.floor(Date.now() / 1000);
    this.runTransaction(db, () => {
      db.prepare(`DELETE FROM revoked_sessions WHERE factory_name = ? AND expires_at <= ?`).run(
        factoryName,
        nowSec
      );
      db.prepare(
        `INSERT INTO revoked_sessions (factory_name, jti, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT (factory_name, jti) DO UPDATE SET expires_at = excluded.expires_at`
      ).run(factoryName, jti, expiresAtEpochSec);
    });
  }

  async isSessionRevoked(factoryName: string, jti: string): Promise<boolean> {
    const db = await this.getDb();
    const nowSec = Math.floor(Date.now() / 1000);
    const row = db
      .prepare(
        `SELECT 1 AS ok FROM revoked_sessions WHERE factory_name = ? AND jti = ? AND expires_at > ? LIMIT 1`
      )
      .get(factoryName, jti, nowSec);
    return Boolean(row);
  }

  async recordWebhookDelivery(factoryName: string, deliveryId: string, ttlMs: number): Promise<boolean> {
    const db = await this.getDb();
    const nowMs = Date.now();
    return this.runTransaction(db, () => {
      db.prepare(`DELETE FROM webhook_deliveries WHERE factory_name = ? AND expires_at <= ?`).run(
        factoryName,
        nowMs
      );
      const existing = db
        .prepare(`SELECT 1 AS ok FROM webhook_deliveries WHERE factory_name = ? AND delivery_id = ? LIMIT 1`)
        .get(factoryName, deliveryId);
      if (existing) return false;
      db.prepare(
        `INSERT INTO webhook_deliveries (factory_name, delivery_id, expires_at) VALUES (?, ?, ?)`
      ).run(factoryName, deliveryId, nowMs + ttlMs);
      return true;
    });
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = undefined;
      this.dbPromise = undefined;
    }
  }
}

function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) parsed.password = "***";
    for (const key of [...parsed.searchParams.keys()]) {
      if (/(?:token|key|secret|password|auth)/i.test(key)) {
        parsed.searchParams.set(key, "***");
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/\/\/([^:@/\s]+):([^@/\s]+)@/, "//$1:***@");
  }
}

/**
 * Resolves the configured StateStore (`file`, `sqlite`, `postgres`, or `http`).
 */
export function createStateStore(config: FactoryConfig, baseDir: string): {
  store: StateStore;
  backend: "file" | "sqlite" | "postgres" | "http";
  location: string;
} {
  const backend = config.state?.backend ?? "file";
  if (backend === "postgres") {
    const url =
      config.state?.url ??
      process.env.FFIMPL_DATABASE_URL ??
      process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        "state.backend is 'postgres' but no connection URL was provided (set state.url, FFIMPL_DATABASE_URL, or DATABASE_URL)."
      );
    }
    const safeLocation = redactUrlCredentials(url);
    return {
      store: new PostgresStateStore({ connectionString: url, tableName: config.state?.table }),
      backend: "postgres",
      location: safeLocation,
    };
  }
  if (backend === "http") {
    const url = config.state?.url ?? process.env.FFIMPL_STATE_URL;
    if (!url) {
      throw new Error(
        "state.backend is 'http' but no endpoint URL was provided (set state.url or FFIMPL_STATE_URL)."
      );
    }
    const tokenEnv = config.state?.token_env ?? "FFIMPL_STATE_TOKEN";
    if (!/^FFIMPL_STATE_[A-Z0-9_]*$/.test(tokenEnv)) {
      throw new Error(
        `Security violation: state.token_env "${tokenEnv}" is not an allowed state token variable name (must start with FFIMPL_STATE_).`
      );
    }
    const token = process.env[tokenEnv];
    return {
      store: new HttpStateStore({ baseUrl: url, token }),
      backend: "http",
      location: redactUrlCredentials(url),
    };
  }
  if (backend === "sqlite") {
    const location = path.resolve(baseDir, config.state?.path ?? ".factory/state.db");
    return { store: new SqliteStateStore(location), backend: "sqlite", location };
  }
  const location = path.resolve(baseDir, config.state?.path ?? ".factory/state.json");
  return { store: new FileStateStore(location), backend: "file", location };
}
