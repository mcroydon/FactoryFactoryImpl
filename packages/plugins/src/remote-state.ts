import {
  ApprovalRecord,
  createEmptyState,
  FactoryState,
  HistoricalOutcome,
  PendingReviewRecord,
  StateStore,
} from "@ffimpl/core";

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount?: number | null;
}

export interface PgQueryable {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<PgQueryResult<R>>;
  connect?: () => Promise<PgQueryable & { release?: () => void }>;
  end?: () => Promise<void>;
}

/**
 * Multi-host PostgreSQL StateStore for distributed `ffimpl` runners and cloud deployments.
 *
 * Uses atomic row-level UPSERT + conditional lease expiration so multiple CI workers or
 * `ffimpl serve` replicas never claim the same issue concurrently.
 *
 * Loads `pg` lazily at runtime (`npm install pg`) so local-only users carry zero DB bloat;
 * tests can also inject any `PgQueryable` client directly.
 */
export class PostgresStateStore implements StateStore {
  private readonly connectionString: string;
  private readonly tableName: string;
  private client?: PgQueryable;
  private initPromise?: Promise<void>;

  constructor(options: { connectionString: string; tableName?: string; client?: PgQueryable }) {
    this.connectionString = options.connectionString;
    const rawTable = options.tableName ?? "ffimpl_state";
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rawTable)) {
      throw new Error(`Invalid PostgreSQL table name "${rawTable}"`);
    }
    this.tableName = rawTable;
    this.client = options.client;
  }

  private async getClient(): Promise<PgQueryable> {
    if (!this.client) {
      let pgMod: unknown;
      try {
        const modName = "pg";
        pgMod = await import(modName);
      } catch {
        throw new Error(
          'PostgreSQL state backend requires the optional `pg` driver. Install it with `npm install pg`.'
        );
      }
      const PoolCtor = (pgMod as { Pool?: new (opts: { connectionString: string }) => PgQueryable }).Pool ??
        (pgMod as { default?: { Pool?: new (opts: { connectionString: string }) => PgQueryable } }).default?.Pool;
      if (!PoolCtor) {
        throw new Error("Could not locate `Pool` export on `pg` module.");
      }
      this.client = new PoolCtor({ connectionString: this.connectionString });
    }
    if (!this.initPromise) {
      this.initPromise = this.ensureSchema(this.client);
    }
    await this.initPromise;
    return this.client;
  }

  private async ensureSchema(db: PgQueryable): Promise<void> {
    await db.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        factory_name TEXT PRIMARY KEY,
        state_json JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName}_leases (
        factory_name TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        acquired_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (factory_name, issue_id)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName}_revoked_sessions (
        factory_name TEXT NOT NULL,
        jti TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (factory_name, jti)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName}_webhook_deliveries (
        factory_name TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (factory_name, delivery_id)
      )
    `);
  }

  async load(factoryName: string): Promise<FactoryState> {
    const db = await this.getClient();
    const res = await db.query<{ state_json: FactoryState | string }>(
      `SELECT state_json FROM ${this.tableName} WHERE factory_name = $1`,
      [factoryName]
    );
    const raw = res.rows[0]?.state_json;
    const base: FactoryState =
      raw === undefined
        ? createEmptyState(factoryName)
        : typeof raw === "string"
          ? (JSON.parse(raw) as FactoryState)
          : { ...createEmptyState(factoryName), ...raw };

    const leasesRes = await db.query<{
      issue_id: string;
      owner_id: string;
      acquired_at: string | Date;
      expires_at: string | Date;
    }>(
      `SELECT issue_id, owner_id, acquired_at, expires_at FROM ${this.tableName}_leases WHERE factory_name = $1 AND expires_at > NOW()`,
      [factoryName]
    );

    const leases: FactoryState["leases"] = {};
    for (const row of leasesRes.rows) {
      leases[row.issue_id] = {
        issueId: row.issue_id,
        ownerId: row.owner_id,
        acquiredAt: row.acquired_at instanceof Date ? row.acquired_at.toISOString() : String(row.acquired_at),
        expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      };
    }

    return {
      ...base,
      factoryName,
      leases,
    };
  }

  private async withStateTransaction(
    factoryName: string,
    mutate: (state: FactoryState) => void
  ): Promise<void> {
    const rootDb = await this.getClient();
    const dedicated = rootDb.connect ? await rootDb.connect() : rootDb;
    const release = (dedicated as { release?: () => void }).release;
    try {
      await dedicated.query("BEGIN");
      const res = await dedicated.query<{ state_json: FactoryState | string }>(
        `SELECT state_json FROM ${this.tableName} WHERE factory_name = $1 FOR UPDATE`,
        [factoryName]
      );
      const raw = res.rows[0]?.state_json;
      const st: FactoryState =
        raw === undefined
          ? createEmptyState(factoryName)
          : typeof raw === "string"
            ? (JSON.parse(raw) as FactoryState)
            : { ...createEmptyState(factoryName), ...raw };
      mutate(st);
      const updatedAt = new Date().toISOString();
      const copy: FactoryState = { ...st, factoryName, updatedAt };
      await dedicated.query(
        `INSERT INTO ${this.tableName} (factory_name, state_json, updated_at)
         VALUES ($1, $2::jsonb, $3::timestamptz)
         ON CONFLICT (factory_name) DO UPDATE SET state_json = EXCLUDED.state_json, updated_at = EXCLUDED.updated_at`,
        [factoryName, JSON.stringify(copy), updatedAt]
      );
      await dedicated.query("COMMIT");
    } catch (err) {
      await dedicated.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      release?.call(dedicated);
    }
  }

  async acquireLease(factoryName: string, issueId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const db = await this.getClient();
    const res = await db.query<{ owner_id: string }>(
      `INSERT INTO ${this.tableName}_leases (factory_name, issue_id, owner_id, acquired_at, expires_at)
       VALUES ($1, $2, $3, NOW(), NOW() + ($4 * INTERVAL '1 millisecond'))
       ON CONFLICT (factory_name, issue_id) DO UPDATE
         SET owner_id = EXCLUDED.owner_id,
             acquired_at = NOW(),
             expires_at = NOW() + ($4 * INTERVAL '1 millisecond')
         WHERE ${this.tableName}_leases.expires_at <= NOW()
            OR ${this.tableName}_leases.owner_id = EXCLUDED.owner_id
       RETURNING owner_id`,
      [factoryName, issueId, ownerId, Math.max(1, Math.floor(ttlMs))]
    );
    return res.rows.length > 0 && res.rows[0].owner_id === ownerId;
  }

  async releaseLease(factoryName: string, issueId: string, ownerId: string): Promise<void> {
    const db = await this.getClient();
    await db.query(
      `DELETE FROM ${this.tableName}_leases WHERE factory_name = $1 AND issue_id = $2 AND owner_id = $3`,
      [factoryName, issueId, ownerId]
    );
  }

  async recordApproval(factoryName: string, record: ApprovalRecord): Promise<void> {
    await this.withStateTransaction(factoryName, (st) => {
      st.approvals.push(record);
    });
  }

  async hasApproval(factoryName: string, issueId: string, gateId?: string): Promise<boolean> {
    const st = await this.load(factoryName);
    return st.approvals.some(
      (a) => a.issueId === issueId && (!gateId || a.gateId === gateId || a.gateId === "*")
    );
  }

  async recordOutcome(factoryName: string, outcome: HistoricalOutcome): Promise<void> {
    await this.withStateTransaction(factoryName, (st) => {
      st.history.push(outcome);
      if (st.history.length > 500) {
        st.history = st.history.slice(-500);
      }
      st.totals.issuesProcessed += 1;
      if (outcome.finalStatus === "done") st.totals.issuesSucceeded += 1;
      st.totals.tokensUsed += outcome.tokensUsed;
      st.totals.costUsd = Number((st.totals.costUsd + outcome.costUsd).toFixed(6));
    });
  }

  async recordScoutRun(factoryName: string, titles: string[], ranAt?: string): Promise<void> {
    await this.withStateTransaction(factoryName, (st) => {
      st.lastScoutAt = ranAt ?? new Date().toISOString();
      const existing = new Set(st.scoutedTitles ?? []);
      for (const t of titles) {
        const norm = t.trim().toLowerCase();
        if (norm) existing.add(norm);
      }
      st.scoutedTitles = [...existing].slice(-200);
    });
  }

  async savePendingReview(factoryName: string, record: PendingReviewRecord): Promise<void> {
    await this.withStateTransaction(factoryName, (st) => {
      st.pendingReviews = { ...(st.pendingReviews ?? {}), [record.issueId]: record };
    });
  }

  async getPendingReview(factoryName: string, issueId: string): Promise<PendingReviewRecord | undefined> {
    const st = await this.load(factoryName);
    return st.pendingReviews?.[issueId];
  }

  async clearPendingReview(factoryName: string, issueId: string): Promise<void> {
    await this.withStateTransaction(factoryName, (st) => {
      if (st.pendingReviews && issueId in st.pendingReviews) {
        delete st.pendingReviews[issueId];
      }
    });
  }

  async revokeSession(factoryName: string, jti: string, expiresAtEpochSec: number): Promise<void> {
    const db = await this.getClient();
    await db.query(
      `DELETE FROM ${this.tableName}_revoked_sessions WHERE factory_name = $1 AND expires_at <= NOW()`,
      [factoryName]
    );
    await db.query(
      `INSERT INTO ${this.tableName}_revoked_sessions (factory_name, jti, expires_at)
       VALUES ($1, $2, TO_TIMESTAMP($3))
       ON CONFLICT (factory_name, jti) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [factoryName, jti, expiresAtEpochSec]
    );
  }

  async isSessionRevoked(factoryName: string, jti: string): Promise<boolean> {
    const db = await this.getClient();
    const res = await db.query<{ ok: number }>(
      `SELECT 1 AS ok FROM ${this.tableName}_revoked_sessions
       WHERE factory_name = $1 AND jti = $2 AND expires_at > NOW() LIMIT 1`,
      [factoryName, jti]
    );
    return res.rows.length > 0;
  }

  async recordWebhookDelivery(factoryName: string, deliveryId: string, ttlMs: number): Promise<boolean> {
    const db = await this.getClient();
    await db.query(
      `DELETE FROM ${this.tableName}_webhook_deliveries WHERE factory_name = $1 AND expires_at <= NOW()`,
      [factoryName]
    );
    const res = await db.query<{ delivery_id: string }>(
      `INSERT INTO ${this.tableName}_webhook_deliveries (factory_name, delivery_id, expires_at)
       VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 millisecond'))
       ON CONFLICT (factory_name, delivery_id) DO NOTHING
       RETURNING delivery_id`,
      [factoryName, deliveryId, Math.max(1, Math.floor(ttlMs))]
    );
    return res.rows.length > 0;
  }

  async close(): Promise<void> {
    if (this.client?.end) {
      await this.client.end();
    }
  }
}

/**
 * Zero-dependency REST/HTTP StateStore for Cloudflare Workers (D1 / Durable Objects)
 * or any lightweight remote state microservice.
 *
 * Expected endpoints under `<baseUrl>`:
 *   - GET    /state/:factoryName                         -> FactoryState JSON
 *   - POST   /state/:factoryName/leases                  -> { issueId, ownerId, ttlMs } -> { acquired: boolean }
 *   - DELETE /state/:factoryName/leases/:id              -> { ownerId }
 *   - POST   /state/:factoryName/approvals               -> ApprovalRecord
 *   - POST   /state/:factoryName/outcomes                -> HistoricalOutcome
 *   - POST   /state/:factoryName/scout                   -> { titles, ranAt }
 *   - PUT    /state/:factoryName/pending-reviews/:id     -> PendingReviewRecord
 *   - GET    /state/:factoryName/pending-reviews/:id     -> { record: PendingReviewRecord | null }
 *   - DELETE /state/:factoryName/pending-reviews/:id     -> {}
 *   - POST   /state/:factoryName/revoked-sessions        -> { jti, expiresAtEpochSec }
 *   - GET    /state/:factoryName/revoked-sessions/:jti   -> { revoked: boolean }
 *   - POST   /state/:factoryName/webhook-deliveries      -> { deliveryId, ttlMs } -> { recorded: boolean }
 */
export class HttpStateStore implements StateStore {
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(options: { baseUrl: string; token?: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
  }

  private async req<T>(method: string, route: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
    const resp = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`HttpStateStore ${method} ${route} failed (${resp.status}): ${txt.slice(0, 200)}`);
    }
    const text = await resp.text();
    return (text.trim() ? JSON.parse(text) : {}) as T;
  }

  async load(factoryName: string): Promise<FactoryState> {
    const data = await this.req<Partial<FactoryState>>(
      "GET",
      `/state/${encodeURIComponent(factoryName)}`
    );
    return { ...createEmptyState(factoryName), ...data, factoryName };
  }

  async acquireLease(factoryName: string, issueId: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const res = await this.req<{ acquired?: boolean }>(
      "POST",
      `/state/${encodeURIComponent(factoryName)}/leases`,
      { issueId, ownerId, ttlMs }
    );
    return Boolean(res.acquired);
  }

  async releaseLease(factoryName: string, issueId: string, ownerId: string): Promise<void> {
    await this.req(
      "DELETE",
      `/state/${encodeURIComponent(factoryName)}/leases/${encodeURIComponent(issueId)}`,
      { ownerId }
    );
  }

  async recordApproval(factoryName: string, record: ApprovalRecord): Promise<void> {
    await this.req("POST", `/state/${encodeURIComponent(factoryName)}/approvals`, record);
  }

  async hasApproval(factoryName: string, issueId: string, gateId?: string): Promise<boolean> {
    const st = await this.load(factoryName);
    return st.approvals.some(
      (a) => a.issueId === issueId && (!gateId || a.gateId === gateId || a.gateId === "*")
    );
  }

  async recordOutcome(factoryName: string, outcome: HistoricalOutcome): Promise<void> {
    await this.req("POST", `/state/${encodeURIComponent(factoryName)}/outcomes`, outcome);
  }

  async recordScoutRun(factoryName: string, titles: string[], ranAt?: string): Promise<void> {
    await this.req("POST", `/state/${encodeURIComponent(factoryName)}/scout`, {
      titles,
      ranAt: ranAt ?? new Date().toISOString(),
    });
  }

  async savePendingReview(factoryName: string, record: PendingReviewRecord): Promise<void> {
    await this.req(
      "PUT",
      `/state/${encodeURIComponent(factoryName)}/pending-reviews/${encodeURIComponent(record.issueId)}`,
      record
    );
  }

  async getPendingReview(factoryName: string, issueId: string): Promise<PendingReviewRecord | undefined> {
    const res = await this.req<{ record?: PendingReviewRecord | null } | PendingReviewRecord>(
      "GET",
      `/state/${encodeURIComponent(factoryName)}/pending-reviews/${encodeURIComponent(issueId)}`
    );
    if (res && typeof res === "object" && "record" in res) {
      return res.record ?? undefined;
    }
    if (res && typeof res === "object" && "issueId" in res) {
      return res as PendingReviewRecord;
    }
    return undefined;
  }

  async clearPendingReview(factoryName: string, issueId: string): Promise<void> {
    await this.req(
      "DELETE",
      `/state/${encodeURIComponent(factoryName)}/pending-reviews/${encodeURIComponent(issueId)}`
    );
  }

  async revokeSession(factoryName: string, jti: string, expiresAtEpochSec: number): Promise<void> {
    await this.req("POST", `/state/${encodeURIComponent(factoryName)}/revoked-sessions`, {
      jti,
      expiresAtEpochSec,
    });
  }

  async isSessionRevoked(factoryName: string, jti: string): Promise<boolean> {
    const res = await this.req<{ revoked?: boolean }>(
      "GET",
      `/state/${encodeURIComponent(factoryName)}/revoked-sessions/${encodeURIComponent(jti)}`
    );
    return Boolean(res.revoked);
  }

  async recordWebhookDelivery(factoryName: string, deliveryId: string, ttlMs: number): Promise<boolean> {
    const res = await this.req<{ recorded?: boolean }>(
      "POST",
      `/state/${encodeURIComponent(factoryName)}/webhook-deliveries`,
      { deliveryId, ttlMs }
    );
    return Boolean(res.recorded);
  }
}
