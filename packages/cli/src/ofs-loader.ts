import { promises as fs } from "node:fs";
import path from "node:path";
import {
  compileOpenFactorySpec,
  OfsBundle,
  OfsCompileOptions,
  OfsCompileResult,
  OfsWorkerFile,
} from "@ffimpl/core";

async function readDirSafe(dir: string) {
  return fs.readdir(dir, { withFileTypes: true }).catch(() => []);
}

async function readFileIfExists(filePath: string): Promise<string | null> {
  return fs.readFile(filePath, "utf8").catch(() => null);
}

async function findSkillPaths(rootDir: string, baseDir: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await readDirSafe(rootDir);
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const skillMd = path.join(full, "SKILL.md");
      const exists = await fs.access(skillMd).then(() => true).catch(() => false);
      if (exists) {
        results.push(path.relative(baseDir, skillMd).replace(/\\/g, "/"));
      }
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      results.push(path.relative(baseDir, full).replace(/\\/g, "/"));
    }
  }
  return results.sort();
}

/**
 * Reads an Open Factory Spec (OFS) directory from disk into an `OfsBundle` and compiles it
 * into `ffimpl`'s Canonical JSON IR (`FactoryConfig`).
 */
export async function loadOfsDirectory(
  baseDir: string,
  factoryYamlText: string,
  options: OfsCompileOptions = {}
): Promise<OfsCompileResult> {
  const workers: Record<string, OfsWorkerFile> = {};
  const stages: Record<string, string> = {};
  const scorers: Record<string, string> = {};
  const runners: Record<string, string> = {};
  const automationNames: string[] = [];

  // 1. Workers (`workers/<name>/worker.md` or legacy `agents/<name>/agent.md`)
  for (const [folder, fileName] of [
    ["workers", "worker.md"],
    ["agents", "agent.md"],
  ] as const) {
    const dir = path.join(baseDir, folder);
    for (const entry of await readDirSafe(dir)) {
      if (!entry.isDirectory()) continue;
      const mdPath = path.join(dir, entry.name, fileName);
      const md = await readFileIfExists(mdPath);
      if (md === null) continue;
      if (!workers[entry.name]) {
        const skillPaths = await findSkillPaths(path.join(dir, entry.name, "skills"), baseDir);
        workers[entry.name] = { markdown: md, skillPaths };
      }
    }
  }

  // 2. Stages (`stages/<name>.md`)
  for (const entry of await readDirSafe(path.join(baseDir, "stages"))) {
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    const content = await readFileIfExists(path.join(baseDir, "stages", entry.name));
    if (content !== null) {
      stages[entry.name.replace(/\.md$/i, "")] = content.trim();
    }
  }

  // 3. Scorers (`scorers/<slug>/scorer.md`)
  for (const entry of await readDirSafe(path.join(baseDir, "scorers"))) {
    if (!entry.isDirectory()) continue;
    const content = await readFileIfExists(path.join(baseDir, "scorers", entry.name, "scorer.md"));
    if (content !== null) {
      scorers[entry.name] = content;
    }
  }

  // 4. Runners (`runners/<name>.yaml|yml`)
  for (const entry of await readDirSafe(path.join(baseDir, "runners"))) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
    const content = await readFileIfExists(path.join(baseDir, "runners", entry.name));
    if (content !== null) {
      runners[entry.name.replace(/\.ya?ml$/i, "")] = content;
    }
  }

  // 5. Shared skills (`skills/*/SKILL.md` or `skills/*.md`)
  const sharedSkillPaths = await findSkillPaths(path.join(baseDir, "skills"), baseDir);

  // 6. Automations & Benchmarks (detected for transparency warnings)
  for (const entry of await readDirSafe(path.join(baseDir, "automations"))) {
    if (entry.isDirectory() || entry.isFile()) {
      automationNames.push(entry.name.replace(/\.md$/i, ""));
    }
  }
  const hasBenchmarks = await fs
    .access(path.join(baseDir, "benchmarks", "suite.yaml"))
    .then(() => true)
    .catch(() => false);

  const bundle: OfsBundle = {
    factoryYaml: factoryYamlText,
    workers,
    stages,
    scorers,
    runners,
    sharedSkillPaths,
    automationNames: automationNames.sort(),
    hasBenchmarks,
  };

  return compileOpenFactorySpec(bundle, options);
}
