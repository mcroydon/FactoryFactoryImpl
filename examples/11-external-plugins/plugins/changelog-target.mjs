import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * External ESM Target Plugin (`changelog-release`)
 *
 * Any external JS/TS module or npm package can extend FactoryFactoryImpl simply by
 * exporting `register(registry)` or named primitive objects (`backlog`, `repo`,
 * `worker`, `gate`, `target`, `probe`, `twin`).
 */
export function register(registry) {
  registry.registerTarget({
    name: "changelog-release",
    async deploy(config, ctx, issue, workspace, commitSha) {
      const outPath = path.resolve(ctx.baseDir, config.path ?? "./CHANGELOG.md");
      const entry = `- **${issue.id}** (${commitSha ?? "local"}): ${issue.title} [${workspace.changes.map((c) => c.path).join(", ")}]\n`;
      await fs.appendFile(outPath, entry, "utf8");
      return {
        releaseId: `changelog-${issue.id.toLowerCase()}`,
        issueId: issue.id,
        branch: workspace.branch,
        commitSha,
        environment: config.environment ?? "local",
        location: outPath,
        deployedAt: new Date().toISOString(),
        summary: `Appended ${issue.id} to ${path.basename(outPath)}`,
      };
    },
  });
}
