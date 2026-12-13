import type {
  AuthMe,
  BacklogIssue,
  BenchmarkReport,
  DoctorPayload,
  FactoryEvent,
  FactorySnapshot,
  IssueDetail,
  IssueDiffResult,
  SchedulerStatus,
} from "./types";

let activeCsrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  activeCsrfToken = token;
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
  getSnapshot: () => requestJson<FactorySnapshot>("/api/snapshot"),
  getBacklog: () => requestJson<{ issues: BacklogIssue[] }>("/api/backlog"),
  getIssueDetail: (issueId: string) =>
    requestJson<IssueDetail>(`/api/issue/${encodeURIComponent(issueId)}`),
  getIssueDiff: (issueId: string) =>
    requestJson<IssueDiffResult>(`/api/issue/${encodeURIComponent(issueId)}/diff`),
  getRunEvents: (runId: string) =>
    requestJson<{ runId: string; events: FactoryEvent[] }>(`/api/runs/${encodeURIComponent(runId)}`),
  getDoctor: () => requestJson<DoctorPayload>("/api/doctor"),

  createIssue: (payload: {
    title: string;
    description?: string;
    labels?: string[];
    priority?: "low" | "medium" | "high";
    dependsOn?: string[];
  }) => requestJson<{ issue: BacklogIssue }>("/api/issues", { method: "POST", body: JSON.stringify(payload) }),

  runTick: (payload: {
    issueId?: string;
    model?: string;
    draft?: boolean;
    autoMerge?: boolean;
    keepSandbox?: boolean;
  }) =>
    requestJson<{ outcomes: Array<{ issueId: string; finalStatus: string; reason?: string }>; totalCostUsd: number }>(
      "/api/tick",
      { method: "POST", body: JSON.stringify(payload) }
    ),

  mergeRef: (payload: { ref: string; mergeMethod?: "squash" | "merge" | "rebase"; dryRun?: boolean }) =>
    requestJson<{ merge: { merged: boolean; summary?: string }; postMerge?: { healthy: boolean } }>(
      "/api/merge",
      { method: "POST", body: JSON.stringify(payload) }
    ),

  approveIssue: (payload: { issueId: string; gateId?: string; note?: string }) =>
    requestJson<{ approved: boolean }>("/api/approve", { method: "POST", body: JSON.stringify(payload) }),

  runProbe: () =>
    requestJson<{ healthy: boolean; checks: Array<{ probeId: string; healthy: boolean; summary: string }> }>(
      "/api/probe",
      { method: "POST", body: "{}" }
    ),

  runScout: (payload: { dryRun: boolean; force?: boolean }) =>
    requestJson<{
      skipped: boolean;
      skipReason?: string;
      proposals: Array<{ title: string; rationale?: string }>;
      createdIssues: Array<{ id: string; title: string }>;
    }>("/api/scout", { method: "POST", body: JSON.stringify(payload) }),

  promoteScout: (issueId: string) =>
    requestJson<{ promoted: boolean; issue: BacklogIssue }>("/api/scout/promote", {
      method: "POST",
      body: JSON.stringify({ issueId }),
    }),

  runBench: (payload: { suite?: string; compare?: string; models?: string; task?: string }) =>
    requestJson<{ report: BenchmarkReport }>("/api/bench", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  controlScheduler: (action: "pause" | "resume" | "trigger", issueId?: string) =>
    requestJson<{ scheduler: SchedulerStatus }>("/api/scheduler", {
      method: "POST",
      body: JSON.stringify({ action, ...(issueId ? { issueId } : {}) }),
    }),
};
