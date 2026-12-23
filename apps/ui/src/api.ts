import type {
  AuthMe,
  BacklogIssue,
  BenchmarkReport,
  CassetteListItem,
  CassetteReplayRecord,
  DoctorPayload,
  FactoryEvent,
  FactorySnapshot,
  IssueDetail,
  IssueDiffResult,
  IssueVisualsResponse,
  ReadinessReport,
  SchedulerStatus,
  SpecPlan,
} from "./types";

let activeCsrfToken: string | null = null;
let activeFactoryId: string | null = null;

export function setCsrfToken(token: string | null): void {
  activeCsrfToken = token;
}

export function setActiveFactoryId(factoryId: string | null): void {
  activeFactoryId = factoryId;
}

export function getStreamUrl(): string {
  return activeFactoryId ? `/api/f/${encodeURIComponent(activeFactoryId)}/stream` : "/api/stream";
}

function scoped(subpath: string): string {
  return activeFactoryId
    ? `/api/f/${encodeURIComponent(activeFactoryId)}${subpath}`
    : `/api${subpath}`;
}

export function scopeAssetUrl(apiUrl: string): string {
  if (!activeFactoryId || !apiUrl.startsWith("/api/")) return apiUrl;
  return `/api/f/${encodeURIComponent(activeFactoryId)}${apiUrl.slice("/api".length)}`;
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.method && init.method.toUpperCase() !== "GET") {
    headers["content-type"] = "application/json";
    if (activeCsrfToken) {
      headers["x-ffimpl-csrf"] = activeCsrfToken;
    }
  }
  const resp = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    throw new Error(typeof data.error === "string" ? data.error : `HTTP ${resp.status}`);
  }
  return data as T;
}

export const api = {
  getAuthMe: () => requestJson<AuthMe>("/api/auth/me"),
  loginWithToken: (token: string) =>
    requestJson<{ authenticated: boolean; canMutate: boolean; actor: string; csrfToken: string }>(
      "/api/auth/login",
      { method: "POST", body: JSON.stringify({ token }) }
    ),
  logout: () => requestJson<{ ok: boolean }>("/api/auth/logout", { method: "POST", body: "{}" }),
  getFactories: () =>
    requestJson<{
      defaultId: string;
      factories: Array<{
        id: string;
        name: string;
        repo: string;
        stateBackend: string;
        spend24h: number;
      }>;
    }>("/api/factories"),
  getSnapshot: () => requestJson<FactorySnapshot>(scoped("/snapshot")),
  getBacklog: () => requestJson<{ issues: BacklogIssue[] }>(scoped("/backlog")),
  getIssueDetail: (issueId: string) =>
    requestJson<IssueDetail>(scoped(`/issue/${encodeURIComponent(issueId)}`)),
  getIssueDiff: (issueId: string) =>
    requestJson<IssueDiffResult>(scoped(`/issue/${encodeURIComponent(issueId)}/diff`)),
  getIssueVisuals: (issueId: string) =>
    requestJson<IssueVisualsResponse>(scoped(`/issue/${encodeURIComponent(issueId)}/visuals`)),
  getCassettes: () =>
    requestJson<{ cassettes: CassetteListItem[] }>(scoped("/cassettes")),
  replayCassette: (
    cassetteId: string,
    payload: { reEvaluateGates?: boolean; approve?: boolean; issueId?: string } = {}
  ) =>
    requestJson<{ ok: boolean; replay: CassetteReplayRecord }>(
      scoped(`/cassettes/${encodeURIComponent(cassetteId)}/replay`),
      { method: "POST", body: JSON.stringify(payload) }
    ),
  getRunEvents: (runId: string) =>
    requestJson<{ runId: string; events: FactoryEvent[] }>(scoped(`/runs/${encodeURIComponent(runId)}`)),
  getDoctor: () => requestJson<DoctorPayload>(scoped("/doctor")),
  getReadiness: () => requestJson<{ readiness: ReadinessReport }>(scoped("/readiness")),

  createIssue: (payload: {
    title: string;
    description?: string;
    labels?: string[];
    priority?: "low" | "medium" | "high";
    dependsOn?: string[];
  }) => requestJson<{ issue: BacklogIssue }>(scoped("/issues"), { method: "POST", body: JSON.stringify(payload) }),

  runTick: (payload: {
    issueId?: string;
    model?: string;
    draft?: boolean;
    autoMerge?: boolean;
    keepSandbox?: boolean;
    feedback?: string;
    reopen?: boolean;
  }) =>
    requestJson<{ outcomes: Array<{ issueId: string; finalStatus: string; reason?: string }>; totalCostUsd: number }>(
      scoped("/tick"),
      { method: "POST", body: JSON.stringify(payload) }
    ),

  mergeRef: (payload: { ref: string; mergeMethod?: "squash" | "merge" | "rebase"; dryRun?: boolean }) =>
    requestJson<{ merge: { merged: boolean; summary?: string }; postMerge?: { healthy: boolean } }>(
      scoped("/merge"),
      { method: "POST", body: JSON.stringify(payload) }
    ),

  approveIssue: (payload: { issueId: string; gateId?: string; note?: string }) =>
    requestJson<{ approved: boolean }>(scoped("/approve"), { method: "POST", body: JSON.stringify(payload) }),

  runProbe: () =>
    requestJson<{ healthy: boolean; checks: Array<{ probeId: string; healthy: boolean; summary: string }> }>(
      scoped("/probe"),
      { method: "POST", body: "{}" }
    ),

  runScout: (payload: { dryRun: boolean; force?: boolean }) =>
    requestJson<{
      skipped: boolean;
      skipReason?: string;
      proposals: Array<{ title: string; rationale?: string }>;
      createdIssues: Array<{ id: string; title: string }>;
    }>(scoped("/scout"), { method: "POST", body: JSON.stringify(payload) }),

  promoteScout: (issueId: string) =>
    requestJson<{ promoted: boolean; issue: BacklogIssue }>(scoped("/scout/promote"), {
      method: "POST",
      body: JSON.stringify({ issueId }),
    }),

  runBench: (payload: { suite?: string; compare?: string; models?: string; task?: string }) =>
    requestJson<{ report: BenchmarkReport }>(scoped("/bench"), {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  controlScheduler: (action: "pause" | "resume" | "trigger", issueId?: string) =>
    requestJson<{ scheduler: SchedulerStatus }>(scoped("/scheduler"), {
      method: "POST",
      body: JSON.stringify({ action, ...(issueId ? { issueId } : {}) }),
    }),

  planSpec: (payload: { specMarkdown: string; maxTasks?: number; useWorker?: boolean }) =>
    requestJson<{ plan: SpecPlan }>(scoped("/spec/plan"), {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  dispatchSpec: (plan: SpecPlan) =>
    requestJson<{
      plan: SpecPlan;
      created: Array<{ localId: string; issueId: string; title: string; dependsOn: string[] }>;
    }>(scoped("/spec/dispatch"), {
      method: "POST",
      body: JSON.stringify({ plan }),
    }),
};
