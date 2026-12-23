export interface AuthMe {
  authenticated: boolean;
  canMutate: boolean;
  actor: string;
  method: "loopback" | "token" | "cookie" | "proxy" | "none";
  authRequired: boolean;
  reason?: string;
  factoryName: string;
  csrfToken: string | null;
  hasTokenAuth: boolean;
  hasGitHubOAuth: boolean;
  hasTrustProxy: boolean;
}

export interface FactoryEvent {
  specversion: string;
  id: string;
  source: string;
  type: string;
  subject?: string;
  time: string;
  data: Record<string, unknown>;
}

export interface GraphNode {
  id: string;
  kind: "worker" | "team" | "gate" | "target" | "probe";
  label: string;
  sublabel?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: "next" | "retry" | "probe";
  label?: string;
}

export interface BacklogIssue {
  id: string;
  title: string;
  description: string;
  status: "todo" | "in_progress" | "in_review" | "done" | "blocked";
  labels?: string[];
  priority?: string;
  dependsOn?: string[];
  waitingOn?: string[];
  url?: string;
}

export interface HistoricalOutcome {
  issueId: string;
  title?: string;
  finalStatus: string;
  attempts: number;
  tokensUsed: number;
  costUsd: number;
  completedAt: string;
}

export interface SavedRunMeta {
  id: string;
  size: number;
  updatedAt: string;
}

export interface BenchmarkVariantSummary {
  variantId: string;
  label: string;
  workerPlugin?: string;
  model?: string;
  passed: number;
  total: number;
  passRate: number;
  avgAttempts: number;
  totalWallTimeMs: number;
  avgWallTimeMs: number;
  totalTokens: number;
  totalCostUsd: number;
  costPerSolvedUsd: number | null;
}

export interface BenchmarkTaskResult {
  taskId: string;
  taskTitle: string;
  variantId: string;
  baseCommit: string;
  passed: boolean;
  finalStatus: string;
  attempts: number;
  wallTimeMs: number;
  tokensUsed: number;
  costUsd: number;
  reason?: string;
}

export interface BenchmarkReport {
  benchId: string;
  suiteName: string;
  factoryName: string;
  createdAt: string;
  variants: Array<{ id: string; label: string; workerPlugin?: string; model?: string }>;
  tasks: Array<{ id: string; title: string; baseCommit: string }>;
  results: BenchmarkTaskResult[];
  summaries: BenchmarkVariantSummary[];
}

export interface SchedulerStatus {
  enabled: boolean;
  paused: boolean;
  intervalSec: number;
  probeIntervalSec: number;
  scoutOnIdle: boolean;
  activeOperation: { kind: string; issueId?: string; startedAt: string } | null;
  lastRunAt: string | null;
  lastNote: string | null;
  webhookHits: number;
  lastWebhookSummary: string | null;
}

export interface FactorySnapshot {
  factoryName: string;
  stateBackend: "file" | "sqlite" | "postgres" | "http";
  stateLocation: string;
  dataDir: string;
  actionsEnabled: boolean;
  authMode: string;
  graph: { nodes: GraphNode[]; edges: GraphEdge[] };
  pipeline: Array<{
    stage: string;
    worker?: string;
    team?: string;
    gate?: string;
    gates?: string[];
    target?: string;
    on_fail?: { goto?: string; max_retries?: number; feedback?: boolean };
  }>;
  workers: Array<{ id: string; plugin: string; model?: string; transport?: string }>;
  gates: Array<{ id: string; plugin: string; command?: string; hiddenFromWorkers: boolean; mode?: string }>;
  target: { plugin: string; draft?: boolean; autoMerge?: boolean; repo?: string } | null;
  sandbox: Record<string, unknown> | null;
  trust: Record<string, unknown> | null;
  postMergeStages: string[];
  scoutEnabled: boolean;
  scoutConfig: Record<string, unknown> | null;
  budgets: {
    max_tokens_per_run?: number;
    max_cost_usd_per_run?: number;
    max_cost_usd_per_day?: number;
    max_consecutive_failures?: number;
    max_wall_time_ms?: number;
    max_files_changed?: number;
  } | null;
  state: {
    leases?: Record<string, { holder: string; acquiredAt: string; expiresAt: string }>;
    approvals?: Array<{ issueId: string; gateId: string; approvedBy: string; approvedAt: string; note?: string }>;
    history?: HistoricalOutcome[];
  };
  spend24h: number;
  failStreak: number;
  events: FactoryEvent[];
  savedRuns: SavedRunMeta[];
  benchmarks: BenchmarkReport[];
  scheduler: SchedulerStatus;
}

export interface IssueDetail {
  issueId: string;
  title?: string;
  finalStatus?: string;
  attempts?: number;
  tokensUsed?: number;
  costUsd?: number;
  commitSha?: string;
  reason?: string;
  runId?: string;
  updatedAt?: string;
  events: FactoryEvent[];
}

export interface ParsedDiffFile {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  patch: string;
}

export interface IssueDiffResult {
  issueId: string;
  source: "worktree" | "branch" | "commit" | "none";
  ref?: string;
  baseBranch?: string;
  files: ParsedDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated?: boolean;
}

export interface DoctorPayload {
  checks: Array<{ name: string; status: "ok" | "warn" | "fail"; detail: string }>;
  trust: Record<string, unknown> | null;
  budgets: Record<string, unknown> | null;
  sandbox: Record<string, unknown> | null;
  scheduler: SchedulerStatus;
  webhooks: { configured: boolean; githubPath: string; linearPath: string };
  configYaml: string | null;
}

export interface VisualArtifactItem {
  kind: "screenshot" | "report" | "diff";
  label: string;
  path: string;
  mimeType: string;
  url: string;
  route?: string;
  viewport?: string;
  consoleErrors?: number;
  httpStatus?: number;
  pixelDiffRatio?: number;
  capturedAt?: string;
}

export interface IssueVisualsResponse {
  issueId: string;
  manifest: {
    issueId: string;
    gateId: string;
    attempt: number;
    baseUrl: string;
    viewport: string;
    engine: string;
    passed: boolean;
    summary: string;
    capturedAt: string;
    artifacts: VisualArtifactItem[];
  } | null;
  artifacts: VisualArtifactItem[];
}

export type GateRegressionStatus =
  | "unchanged_pass"
  | "unchanged_fail"
  | "regression"
  | "fixed"
  | "new_gate"
  | "removed_gate";

export interface CassetteGateComparisonRow {
  issueId: string;
  gateId: string;
  attempt: number;
  recordedPassed: boolean | null;
  recordedReason?: string;
  livePassed: boolean | null;
  liveReason?: string;
  status: GateRegressionStatus;
}

export interface CassetteRegressionSummary {
  total: number;
  unchangedPass: number;
  unchangedFail: number;
  regressions: number;
  fixed: number;
  newGates: number;
  removedGates: number;
  rows: CassetteGateComparisonRow[];
}

export interface CassetteReplayRecord {
  cassetteId: string;
  replayedAt: string;
  reEvaluateGates: boolean;
  liveCostUsd: number;
  stats: {
    workerHits: number;
    workerMisses: number;
    gateHits: number;
    gateLiveReEvaluations: number;
  };
  outcomes: Array<{
    issueId: string;
    finalStatus: string;
    attempts: number;
    reason?: string;
  }>;
  comparison: CassetteRegressionSummary;
}

export interface CassetteListItem {
  id: string;
  factoryName?: string;
  recordedAt?: string;
  issueIds?: string[];
  issueCount?: number;
  workerEntries?: number;
  gateEntries?: number;
  totalTokens?: number;
  totalCostUsd?: number;
  size: number;
  updatedAt: string;
  lastReplay?: CassetteReplayRecord | null;
}

export interface ReadinessPillarResult {
  id: string;
  name: string;
  score: number;
  passed: number;
  total: number;
  checks: Array<{
    id: string;
    label: string;
    passed: boolean;
    detail: string;
    recommendation?: string;
    autoFixable?: boolean;
  }>;
}

export interface ReadinessReport {
  repoName: string;
  evaluatedAt: string;
  overallScore: number;
  level: {
    level: number;
    tag: string;
    name: string;
    summary: string;
  };
  passedChecks: number;
  totalChecks: number;
  pillars: ReadinessPillarResult[];
  recommendations: Array<{
    pillar: string;
    checkId: string;
    label: string;
    action: string;
    autoFixable: boolean;
  }>;
}

export interface SpecTaskNode {
  id: string;
  title: string;
  description: string;
  priority: "low" | "medium" | "high" | "critical";
  labels: string[];
  dependsOn: string[];
  estimatedFiles: string[];
  estimatedCostUsd: number;
}

export interface SpecPlan {
  title: string;
  summary: string;
  tasks: SpecTaskNode[];
  totalEstimatedCostUsd: number;
  totalEstimatedFiles: number;
  waveOrder: string[][];
}
