import {
  BacklogConfig,
  BacklogPlugin,
  Issue,
  IssueStatus,
  parseIssueDependencies,
  PluginContext,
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
  inverseRelations?: { nodes: LinearIssueRelationNode[] };
}

interface LinearTeamState {
  id: string;
  name: string;
  type: string;
}

export class LinearBacklogPlugin implements BacklogPlugin {
  readonly name = "linear";
  private readonly issueUuidByIdentifier = new Map<string, string>();
  private readonly teamMetaCache = new Map<string, { id: string; states: LinearTeamState[] }>();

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
  ): Promise<{ id: string; states: LinearTeamState[] }> {
    const cached = this.teamMetaCache.get(teamKey);
    if (cached) return cached;

    const data = await this.graphql<{
      teams: { nodes: Array<{ id: string; key: string; states: { nodes: LinearTeamState[] } }> };
    }>(
      endpoint,
      apiKey,
      `query TeamStates($key: String!) {
        teams(filter: { key: { eq: $key } }) {
          nodes {
            id
            key
            states { nodes { id name type } }
          }
        }
      }`,
      { key: teamKey }
    );

    const team = data.teams.nodes[0];
    if (!team) {
      throw new Error(`Linear team with key "${teamKey}" not found`);
    }
    const meta = { id: team.id, states: team.states.nodes };
    this.teamMetaCache.set(teamKey, meta);
    return meta;
  }

  async list(config: BacklogConfig, _ctx: PluginContext): Promise<Issue[]> {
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

    const issues = data.issues.nodes.map((node) => {
      this.issueUuidByIdentifier.set(node.identifier, node.id);
      const labels = node.labels.nodes.map((l) => l.name);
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

      return {
        id: node.identifier,
        title: node.title,
        description: node.description ?? "",
        status: this.mapStateTypeToStatus(node.state.name, node.state.type),
        labels,
        priority: this.mapPriority(node.priority),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        ...(unmetDependencies.length > 0 ? { unmetDependencies } : {}),
        metadata: { linearId: node.id, linearState: node.state.name },
      };
    });

    if (config.labels && config.labels.length > 0) {
      return issues.filter((i) => config.labels!.every((lbl) => i.labels.includes(lbl)));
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
