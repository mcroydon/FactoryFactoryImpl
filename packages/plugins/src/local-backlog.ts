import { promises as fs } from "node:fs";
import path from "node:path";
import { BacklogConfig, BacklogPlugin, Issue, IssueStatus, PluginContext } from "@ffimpl/core";

/**
 * Local JSONL Backlog Plugin (inspired by Steve Yegge's Beads)
 *
 * Stores one JSON issue per line in `backlog.jsonl` — human-readable,
 * git-diffable, and durable across agent context resets.
 */
export class LocalJsonlBacklogPlugin implements BacklogPlugin {
  readonly name = "local-jsonl";
  private readonly fileLocks = new Map<string, Promise<unknown>>();

  private withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(filePath) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.fileLocks.set(filePath, next.catch(() => undefined));
    return next;
  }

  private resolvePath(config: BacklogConfig, ctx: PluginContext): string {
    return path.resolve(ctx.baseDir, config.path ?? "./backlog.jsonl");
  }

  async list(config: BacklogConfig, ctx: PluginContext): Promise<Issue[]> {
    const filePath = this.resolvePath(config, ctx);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const issues: Issue[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      issues.push(JSON.parse(trimmed) as Issue);
    }

    if (config.labels && config.labels.length > 0) {
      return issues.filter((issue) =>
        config.labels!.every((lbl) => (issue.labels ?? []).includes(lbl))
      );
    }
    return issues;
  }

  private async writeAll(filePath: string, issues: Issue[]): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const body = issues.map((i) => JSON.stringify(i)).join("\n") + (issues.length ? "\n" : "");
    await fs.writeFile(filePath, body, "utf8");
  }

  async updateStatus(
    config: BacklogConfig,
    ctx: PluginContext,
    issueId: string,
    status: IssueStatus,
    note?: string
  ): Promise<Issue> {
    const filePath = this.resolvePath(config, ctx);
    return this.withFileLock(filePath, async () => {
      const all = await this.readAllUnfiltered(filePath);
      const target = all.find((i) => i.id === issueId);
      if (!target) {
        throw new Error(`Issue "${issueId}" not found in ${filePath}`);
      }
      target.status = status;
      if (note) {
        target.metadata = { ...(target.metadata ?? {}), lastNote: note, updatedAt: new Date().toISOString() };
      }
      await this.writeAll(filePath, all);
      return target;
    });
  }

  async create(
    config: BacklogConfig,
    ctx: PluginContext,
    input: Omit<Issue, "id" | "status"> & { id?: string; status?: IssueStatus }
  ): Promise<Issue> {
    const filePath = this.resolvePath(config, ctx);
    return this.withFileLock(filePath, async () => {
      const all = await this.readAllUnfiltered(filePath);
      const maxNum = all.reduce((max, i) => {
        const m = i.id.match(/(\d+)$/);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0);
      const created: Issue = {
        id: input.id ?? `ISS-${maxNum + 1}`,
        title: input.title,
        description: input.description,
        status: input.status ?? "todo",
        labels: input.labels ?? [],
        priority: input.priority ?? "medium",
        ...(input.parentId ? { parentId: input.parentId } : {}),
        ...(input.dependsOn && input.dependsOn.length > 0 ? { dependsOn: input.dependsOn } : {}),
        ...(input.spec ? { spec: input.spec } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      all.push(created);
      await this.writeAll(filePath, all);
      return created;
    });
  }

  private async readAllUnfiltered(filePath: string): Promise<Issue[]> {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return raw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Issue);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }
}
