import {
  BacklogConfig,
  BacklogPlugin,
  FactoryCloudEvent,
  Issue,
  IssueStatus,
  parseIssueDependencies,
  PluginContext,
  redactSecrets,
} from "@ffimpl/core";

/**
 * Linear GraphQL Backlog Plugin (`plugin: linear`) — OpenAI Symphony pattern!
 *
 * Connects directly to Linear's GraphQL API (`LINEAR_API_KEY`) as the factory's
 * control plane: polls issues by team/labels, transitions workflow states, posts
 * progress comments, and creates sub-issues or auto-filed regressions.
 */

interface LinearIssueRelationNode {
  type: string;
  issue: {
    identifier: string;
    state?: { type: string };
  };
}

interface LinearIssueNode {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  priority: number;
  state: { id: string; name: string; type: string };
  labels: { nodes: Array<{ name: string }> };
  creator?: { email?: string | null; name?: string | null; displayName?: string | null } | null;
  inverseRelations?: { nodes: LinearIssueRelationNode[] };
}

interface LinearTeamState {
  id: string;
  name: string;
  type: string;
}

interface LinearTeamLabel {
  id: string;
  name: string;
}

export class LinearBacklogPlugin implements BacklogPlugin {
  readonly name = "linear";
  private readonly issueUuidByIdentifier = new Map<string, string>();
  private readonly teamMetaCache = new Map<
    string,
    { id: string; states: LinearTeamState[]; labels: LinearTeamLabel[] }
  >();

  private getConfig(config: BacklogConfig): { apiKey: string; endpoint: string; teamKey: string } {
    const apiKey = process.env.LINEAR_API_KEY;
    if (!apiKey) {
      throw new Error("linear backlog plugin requires LINEAR_API_KEY in environment");
    }
    const teamKey = typeof config.team === "string" ? config.team : undefined;
    if (!teamKey) {
      throw new Error("linear backlog plugin requires `backlog.team` (e.g. `team: ENG`) in factory.yml");
    }
    const endpoint =
      typeof config.api_url === "string"
        ? config.api_url
        : process.env.LINEAR_API_URL ?? "https://api.linear.app/graphql";
    return { apiKey, endpoint, teamKey };
  }

  private async graphql<T>(
    endpoint: string,
    apiKey: string,
    query: string,
    variables: Record<string, unknown> = {}
  ): Promise<T> {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "content-type": "application/json",
        authorization: apiKey,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      throw new Error(`Linear GraphQL HTTP ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      throw new Error(`Linear GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
    }
    return json.data as T;
  }

  private mapStateTypeToStatus(stateName: string, stateType: string): IssueStatus {
    const lower = stateName.toLowerCase();
    if (lower.includes("review")) return "in_review";
    if (lower.includes("block")) return "blocked";
    if (stateType === "completed") return "done";
    if (stateType === "canceled") return "blocked";
    if (stateType === "started") return "in_progress";
    return "todo";
  }

  private mapPriority(priority: number): Issue["priority"] {
    if (priority === 1) return "critical";
    if (priority === 2) return "high";
    if (priority === 3) return "medium";
    return "low";
  }

  private async getTeamMeta(
    endpoint: string,
    apiKey: string,
    teamKey: string
  ): Promise<{ id: string; states: LinearTeamState[]; labels: LinearTeamLabel[] }> {
    const cached = this.teamMetaCache.get(teamKey);
    if (cached) return cached;

    const data = await this.graphql<{
      teams: {
        nodes: Array<{
          id: string;
          key: string;
          states: { nodes: LinearTeamState[] };
          labels?: { nodes: LinearTeamLabel[] };
        }>;
      };
    }>(
      endpoint,
      apiKey,
      `query TeamStates($key: String!) {
        teams(filter: { key: { eq: $key } }) {
          nodes {
            id
            key
            states { nodes { id name type } }
            labels { nodes { id name } }
          }
        }
      }`,
      { key: teamKey }
    );

    const team = data.teams.nodes[0];
    if (!team) {
      throw new Error(`Linear team with key "${teamKey}" not found`);
    }
    const meta = {
      id: team.id,
      states: team.states.nodes,
      labels: team.labels?.nodes ?? [],
    };
    this.teamMetaCache.set(teamKey, meta);
    return meta;
  }

  async list(config: BacklogConfig, ctx: PluginContext): Promise<Issue[]> {
    const { apiKey, endpoint, teamKey } = this.getConfig(config);
    const data = await this.graphql<{ issues: { nodes: LinearIssueNode[] } }>(
      endpoint,
      apiKey,
      `query ListFactoryIssues($teamKey: String!) {
        issues(
          first: 30
          filter: {
            team: { key: { eq: $teamKey } }
            state: { type: { nin: ["completed", "canceled"] } }
          }
        ) {
          nodes {
            id
            identifier
            title
            description
            priority
            state { id name type }
            labels { nodes { name } }
            creator { email name displayName }
            inverseRelations {
              nodes {
                type
                issue {
                  identifier
                  state { type }
                }
              }
            }
          }
        }
      }`,
      { teamKey }
    );

    const openIdentifiers = new Set(
      data.issues.nodes
        .filter((n) => n.state.type !== "completed")
        .map((n) => n.identifier.toUpperCase())
    );
    const hashPrefix = `${teamKey.toUpperCase()}-`;
    const authorizedActors = [
      ...(ctx.trust?.authorized_actors ?? []),
      ...(Array.isArray(config.authorized_actors) ? config.authorized_actors.map(String) : []),
    ]
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
    const issuePolicy = ctx.trust?.issue_policy ?? "authorized-only";

    const issues: Issue[] = [];
    for (const node of data.issues.nodes) {
      this.issueUuidByIdentifier.set(node.identifier, node.id);
      const labels = node.labels.nodes.map((l) => l.name);
      const creatorHandles = [
        node.creator?.email,
        node.creator?.displayName,
        node.creator?.name,
      ]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim().toLowerCase());

      let authorTrusted = true;
      if (authorizedActors.length > 0) {
        authorTrusted = creatorHandles.some((h) => authorizedActors.includes(h));
        if (!authorTrusted && issuePolicy !== "any") {
          continue;
        }
      }

      const selfId = node.identifier.toUpperCase();

      const dependsOnSet = new Set<string>();
      const unmetSet = new Set<string>();

      for (const rel of node.inverseRelations?.nodes ?? []) {
        if (rel.type.toLowerCase() !== "blocks") continue;
        const blockerId = rel.issue?.identifier?.toUpperCase();
        if (!blockerId || blockerId === selfId) continue;
        dependsOnSet.add(blockerId);
        if (rel.issue.state?.type !== "completed") {
          unmetSet.add(blockerId);
        }
      }

      for (const parsedDep of parseIssueDependencies(node.description ?? "", hashPrefix)) {
        const depId = parsedDep.toUpperCase();
        if (depId === selfId) continue;
        dependsOnSet.add(depId);
        if (openIdentifiers.has(depId)) {
          unmetSet.add(depId);
        }
      }

      const dependsOn = [...dependsOnSet];
      const unmetDependencies = [...unmetSet];

      issues.push({
        id: node.identifier,
        title: node.title,
        description: node.description ?? "",
        status: this.mapStateTypeToStatus(node.state.name, node.state.type),
        labels,
        priority: this.mapPriority(node.priority),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        ...(unmetDependencies.length > 0 ? { unmetDependencies } : {}),
        metadata: {
          linearId: node.id,
          linearState: node.state.name,
          ...(creatorHandles[0] ? { linearCreator: creatorHandles[0] } : {}),
          untrustedAuthor: !authorTrusted,
        },
      });
    }

    if (config.labels && config.labels.length > 0) {
      return issues.filter((i) => config.labels!.every((lbl) => (i.labels ?? []).includes(lbl)));
    }
    return issues;
  }

  async updateStatus(
    config: BacklogConfig,
    _ctx: PluginContext,
    issueId: string,
    status: IssueStatus,
    note?: string
  ): Promise<Issue> {
    const { apiKey, endpoint, teamKey } = this.getConfig(config);
    const meta = await this.getTeamMeta(endpoint, apiKey, teamKey);
    const uuid = this.issueUuidByIdentifier.get(issueId) ?? issueId;

    const targetState =
      (status === "in_review" && meta.states.find((s) => s.name.toLowerCase().includes("review"))) ||
      (status === "done" && meta.states.find((s) => s.type === "completed")) ||
      (status === "in_progress" && meta.states.find((s) => s.type === "started")) ||
      (status === "blocked" &&
        (meta.states.find((s) => s.name.toLowerCase().includes("block")) ??
          meta.states.find((s) => s.type === "backlog"))) ||
      meta.states.find((s) => s.type === "unstarted");

    if (targetState) {
      await this.graphql(
        endpoint,
        apiKey,
        `mutation UpdateIssueState($id: String!, $stateId: String!) {
          issueUpdate(id: $id, input: { stateId: $stateId }) { success }
        }`,
        { id: uuid, stateId: targetState.id }
      );
    }

    if (note) {
      await this.graphql(
        endpoint,
        apiKey,
        `mutation AddComment($issueId: String!, $body: String!) {
          commentCreate(input: { issueId: $issueId, body: $body }) { success }
        }`,
        { issueId: uuid, body: `[ffimpl] Status → \`${status}\`: ${note}` }
      );
    }

    return { id: issueId, title: issueId, description: note ?? "", status };
  }

  async create(
    config: BacklogConfig,
    _ctx: PluginContext,
    input: Omit<Issue, "id" | "status"> & { id?: string; status?: IssueStatus }
  ): Promise<Issue> {
    const { apiKey, endpoint, teamKey } = this.getConfig(config);
    const meta = await this.getTeamMeta(endpoint, apiKey, teamKey);
    const parentUuid = input.parentId ? this.issueUuidByIdentifier.get(input.parentId) : undefined;

    const priorityNum =
      input.priority === "critical" ? 1 : input.priority === "high" ? 2 : input.priority === "medium" ? 3 : 4;

    const labelIds = (input.labels ?? [])
      .map((lbl) => meta.labels.find((l) => l.name.toLowerCase() === lbl.toLowerCase())?.id)
      .filter((id): id is string => Boolean(id));

    const data = await this.graphql<{
      issueCreate: { success: boolean; issue: { id: string; identifier: string; title: string; description: string | null } };
    }>(
      endpoint,
      apiKey,
      `mutation CreateIssue($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue { id identifier title description }
        }
      }`,
      {
        input: {
          teamId: meta.id,
          title: input.title,
          description: input.description,
          priority: priorityNum,
          ...(parentUuid ? { parentId: parentUuid } : {}),
          ...(labelIds.length > 0 ? { labelIds } : {}),
        },
      }
    );

    const created = data.issueCreate.issue;
    this.issueUuidByIdentifier.set(created.identifier, created.id);
    return {
      id: created.identifier,
      title: created.title,
      description: created.description ?? "",
      status: "todo",
      labels: input.labels ?? [],
      priority: input.priority ?? "medium",
      parentId: input.parentId,
      metadata: { linearId: created.id },
    };
  }
}

// ─── Linear Agent Interaction SDK (`AgentSession` & `AgentActivity`) ──────────

export type LinearAgentActivityType = "thought" | "action" | "elicitation" | "response" | "error";

export type LinearAgentActivityContent =
  | { type: "thought"; body: string }
  | { type: "elicitation"; body: string }
  | { type: "response"; body: string }
  | { type: "error"; body: string }
  | { type: "action"; action: string; parameter?: string; result?: string; body?: string };

export interface LinearAgentSessionPlanStep {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}

export interface LinearAgentSessionClientOptions {
  /** Linear `actor=app` OAuth token (`LINEAR_APP_TOKEN`) or API key fallback (`LINEAR_API_KEY`). */
  token?: string;
  /** Optional custom GraphQL endpoint (defaults to `LINEAR_API_URL` or `https://api.linear.app/graphql`). */
  apiUrl?: string;
  /** Optional custom fetch implementation for unit testing. */
  fetchImpl?: typeof fetch;
}

export interface LinearAgentActivityOptions {
  ephemeral?: boolean;
  signal?: "continue" | "stop" | "auth";
}

/**
 * Lightweight zero-dependency client for Linear's Agent Interaction SDK
 * (`agentActivityCreate`, `agentSessionUpdate`, `agentSessionCreateOnIssue`).
 *
 * Allows a self-hosted `ffimpl serve` instance to behave as a native assignable
 * Linear Agent, streaming live `thought`/`action`/`elicitation`/`response`/`error`
 * activities straight into Linear's AgentSession UI with automatic secret redaction.
 */
export class LinearAgentSessionClient {
  private readonly token: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: LinearAgentSessionClientOptions = {}) {
    const token = (opts.token ?? process.env.LINEAR_APP_TOKEN ?? process.env.LINEAR_API_KEY ?? "").trim();
    if (!token) {
      throw new Error(
        "LinearAgentSessionClient requires LINEAR_APP_TOKEN (OAuth actor=app token) or LINEAR_API_KEY."
      );
    }
    this.token = token;
    this.endpoint = (opts.apiUrl ?? process.env.LINEAR_API_URL ?? "https://api.linear.app/graphql").trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private authHeader(): string {
    // Personal/team API keys use raw `lin_api_...`; OAuth `actor=app` tokens use `Bearer <token>`.
    if (this.token.startsWith("lin_api_") || this.token.toLowerCase().startsWith("bearer ")) {
      return this.token;
    }
    return `Bearer ${this.token}`;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(this.endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "content-type": "application/json",
        authorization: this.authHeader(),
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      const text = redactSecrets(await res.text().catch(() => ""));
      throw new Error(`Linear Agent API HTTP ${res.status}: ${text}`);
    }
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (json.errors?.length) {
      throw new Error(
        `Linear Agent API GraphQL error: ${redactSecrets(json.errors.map((e) => e.message).join("; "))}`
      );
    }
    return json.data as T;
  }

  private sanitizeContent(content: LinearAgentActivityContent): Record<string, unknown> {
    if (content.type === "action") {
      return {
        type: "action",
        action: redactSecrets(content.action).slice(0, 120),
        ...(content.parameter !== undefined ? { parameter: redactSecrets(content.parameter).slice(0, 500) } : {}),
        ...(content.result !== undefined ? { result: redactSecrets(content.result).slice(0, 1500) } : {}),
        ...(content.body !== undefined ? { body: redactSecrets(content.body).slice(0, 4000) } : {}),
      };
    }
    return {
      type: content.type,
      body: redactSecrets(content.body).slice(0, 4000),
    };
  }

  async createActivity(
    agentSessionId: string,
    content: LinearAgentActivityContent,
    opts: LinearAgentActivityOptions = {}
  ): Promise<{ id?: string; success: boolean }> {
    const input: Record<string, unknown> = {
      agentSessionId,
      content: this.sanitizeContent(content),
      ...(opts.ephemeral ? { ephemeral: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    };
    const data = await this.graphql<{
      agentActivityCreate: { success: boolean; agentActivity?: { id: string } };
    }>(
      `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
        agentActivityCreate(input: $input) {
          success
          agentActivity { id }
        }
      }`,
      { input }
    );
    return {
      success: Boolean(data?.agentActivityCreate?.success),
      id: data?.agentActivityCreate?.agentActivity?.id,
    };
  }

  async updateSession(
    agentSessionId: string,
    input: {
      externalUrls?: Array<{ label: string; url: string }>;
      plan?: LinearAgentSessionPlanStep[];
    }
  ): Promise<{ success: boolean }> {
    const cleanInput: Record<string, unknown> = {};
    if (input.externalUrls?.length) {
      cleanInput.externalUrls = input.externalUrls.map((u) => ({
        label: redactSecrets(u.label).slice(0, 80),
        url: u.url,
      }));
    }
    if (input.plan?.length) {
      cleanInput.plan = input.plan.map((s) => ({
        content: redactSecrets(s.content).slice(0, 200),
        status: s.status,
      }));
    }
    const data = await this.graphql<{ agentSessionUpdate: { success: boolean } }>(
      `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
        agentSessionUpdate(id: $id, input: $input) {
          success
        }
      }`,
      { id: agentSessionId, input: cleanInput }
    );
    return { success: Boolean(data?.agentSessionUpdate?.success) };
  }

  async createSessionOnIssue(issueId: string): Promise<{ id?: string; success: boolean }> {
    const data = await this.graphql<{
      agentSessionCreateOnIssue: { success: boolean; agentSession?: { id: string } };
    }>(
      `mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) {
        agentSessionCreateOnIssue(input: $input) {
          success
          agentSession { id }
        }
      }`,
      { input: { issueId } }
    );
    return {
      success: Boolean(data?.agentSessionCreateOnIssue?.success),
      id: data?.agentSessionCreateOnIssue?.agentSession?.id,
    };
  }
}

/**
 * Pure mapper translating an `ffimpl` CloudEvent into a Linear AgentActivity payload.
 * Returns `null` for low-signal lifecycle events that should not spam Linear.
 */
export function mapFactoryEventToLinearActivity(
  ev: FactoryCloudEvent
): { content: LinearAgentActivityContent; ephemeral?: boolean } | null {
  const d = (ev.data ?? {}) as Record<string, unknown>;
  switch (ev.type) {
    case "factory.issue.claimed":
      return {
        content: {
          type: "thought",
          body: `Claimed **${String(d.issueId ?? ev.subject ?? "")}**: ${String(d.title ?? "")}`,
        },
        ephemeral: true,
      };
    case "factory.sandbox.created":
      return {
        content: {
          type: "action",
          action: "Prepare sandbox",
          parameter: `${String(d.plugin ?? "sandbox")} · branch \`${String(d.branch ?? "")}\``,
          result: d.isolated ? "Isolated workspace ready" : "Workspace ready",
        },
        ephemeral: true,
      };
    case "factory.worker.invoked":
      return {
        content: {
          type: "thought",
          body: `Running worker **${String(d.workerId ?? "worker")}** (\`${String(
            d["gen_ai.request.model"] ?? d.plugin ?? "worker"
          )}\`) — attempt ${String(d.attempt ?? 1)}`,
        },
        ephemeral: true,
      };
    case "factory.worker.progress": {
      const tool = typeof d.tool === "string" && d.tool ? d.tool : String(d.kind ?? "step");
      const param =
        typeof d.path === "string" && d.path
          ? d.path
          : typeof d.message === "string"
            ? d.message.slice(0, 140)
            : undefined;
      return {
        content: {
          type: "action",
          action: tool,
          ...(param ? { parameter: param } : {}),
        },
        ephemeral: true,
      };
    }
    case "factory.gate.evaluated": {
      const gateId = String(d.gateId ?? "gate");
      const reason = String(d.reason ?? "");
      if (d.needsHuman === true) {
        return {
          content: {
            type: "elicitation",
            body: `Human approval required at gate **${gateId}**: ${reason}\n\nReply \`/approve\` in this session or approve in the \`ffimpl\` Control Plane to continue.`,
          },
        };
      }
      return {
        content: {
          type: "action",
          action: `Gate: ${gateId}`,
          result: `${d.passed ? "PASSED" : "FAILED"} — ${reason}`,
        },
      };
    }
    case "factory.retry.triggered":
      return {
        content: {
          type: "thought",
          body: `Self-healing retry ${String(d.retryNumber ?? 1)}/${String(d.maxRetries ?? 1)}: \`${String(
            d.fromStage ?? ""
          )}\` → \`${String(d.toStage ?? "")}\``,
        },
        ephemeral: true,
      };
    case "factory.deploy.completed":
      return {
        content: {
          type: "action",
          action: `Deploy (${String(d.environment ?? "target")})`,
          parameter: String(d.releaseId ?? ""),
          result: String(d.location ?? d.summary ?? "Deployed"),
        },
      };
    case "factory.issue.completed": {
      const issueId = String(d.issueId ?? ev.subject ?? "");
      const attempts = String(d.attempts ?? 1);
      const reason = typeof d.reason === "string" && d.reason ? ` — ${d.reason}` : "";
      const loc = typeof d.releaseLocation === "string" && d.releaseLocation ? `\n\nArtifact/PR: ${d.releaseLocation}` : "";
      return {
        content: {
          type: "response",
          body: `Completed **${issueId}** in ${attempts} attempt(s)${reason}.${loc}`,
        },
      };
    }
    case "factory.issue.blocked": {
      const issueId = String(d.issueId ?? ev.subject ?? "");
      const status = String(d.finalStatus ?? "blocked");
      const reason = String(d.reason ?? "Paused by factory gate");
      if (status === "in_review") {
        return {
          content: {
            type: "elicitation",
            body: `**${issueId}** is paused in review: ${reason}\n\nReply \`/approve\` here or provide requested changes to iterate.`,
          },
        };
      }
      return {
        content: {
          type: "error",
          body: `Halted **${issueId}** (\`${status}\`): ${reason}`,
        },
      };
    }
    default:
      return null;
  }
}

export interface LinearAgentEventBridge {
  onEvent: (ev: FactoryCloudEvent) => void;
  flush: () => Promise<void>;
  readonly stats: { sent: number; failed: number; droppedProgress: number };
}

/**
 * Streams `ffimpl` CloudEvents sequentially into an active Linear `AgentSession`,
 * throttling high-frequency `factory.worker.progress` events and swallowing
 * transient network failures so engine execution is never interrupted.
 */
export function createLinearAgentEventBridge(
  client: Pick<LinearAgentSessionClient, "createActivity">,
  agentSessionId: string,
  opts: { progressThrottleMs?: number } = {}
): LinearAgentEventBridge {
  const progressThrottleMs = Math.max(0, opts.progressThrottleMs ?? 1500);
  let lastProgressAt = 0;
  let chain: Promise<void> = Promise.resolve();
  const stats = { sent: 0, failed: 0, droppedProgress: 0 };

  return {
    stats,
    onEvent(ev: FactoryCloudEvent) {
      if (ev.type === "factory.worker.progress" && progressThrottleMs > 0) {
        const now = Date.now();
        if (now - lastProgressAt < progressThrottleMs) {
          stats.droppedProgress += 1;
          return;
        }
        lastProgressAt = now;
      }
      const mapped = mapFactoryEventToLinearActivity(ev);
      if (!mapped) return;
      chain = chain.then(async () => {
        try {
          await client.createActivity(agentSessionId, mapped.content, {
            ephemeral: mapped.ephemeral,
          });
          stats.sent += 1;
        } catch {
          stats.failed += 1;
        }
      });
    },
    async flush() {
      await chain;
    },
  };
}
