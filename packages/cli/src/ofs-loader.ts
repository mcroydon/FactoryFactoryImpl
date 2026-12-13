import { promises as fs } from "node:fs";
import path from "node:path";
import {
  compileOpenFactorySpec,
  OfsBundle,
  OfsCompileOptions,
  OfsCompileResult,
  OfsWorkerFile,
} from "@ffimpl/core";

async function isPathConfined(realBase: string, candidatePath: string): Promise<string | null> {
  try {
    const lst = await fs.lstat(candidatePath);
    if (lst.isSymbolicLink()) return null;
    const realTarget = await fs.realpath(candidatePath);
    const rel = path.relative(realBase, realTarget);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

async function readDirSafe(dir: string, realBase: string) {
  const safeDir = await isPathConfined(realBase, dir);
  if (!safeDir) return [];
  return fs.readdir(safeDir, { withFileTypes: true }).catch(() => []);
}

async function readFileIfExists(filePath: string, realBase: string): Promise<string | null> {
  const safeFile = await isPathConfined(realBase, filePath);
  if (!safeFile) return null;
  const lst = await fs.lstat(safeFile).catch(() => null);
  if (!lst || !lst.isFile()) return null;
  return fs.readFile(safeFile, "utf8").catch(() => null);
}

async function findSkillPaths(rootDir: string, realBase: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await readDirSafe(rootDir, realBase);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const skillMd = path.join(full, "SKILL.md");
      const safeSkill = await isPathConfined(realBase, skillMd);
      if (safeSkill) {
        results.push(path.relative(realBase, safeSkill).replace(/\\/g, "/"));
      }
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      const safeFile = await isPathConfined(realBase, full);
      if (safeFile) {
        results.push(path.relative(realBase, safeFile).replace(/\\/g, "/"));
      }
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
  const realBase = await fs.realpath(baseDir).catch(() => path.resolve(baseDir));
  const workers: Record<string, OfsWorkerFile> = Object.create(null);
  const stages: Record<string, string> = Object.create(null);
  const scorers: Record<string, string> = Object.create(null);
  const runners: Record<string, string> = Object.create(null);
  const automationNames: string[] = [];

  // 1. Workers (`workers/<name>/worker.md` or legacy `agents/<name>/agent.md`)
  for (const [folder, fileName] of [
    ["workers", "worker.md"],
    ["agents", "agent.md"],
  ] as const) {
    const dir = path.join(realBase, folder);
    for (const entry of await readDirSafe(dir, realBase)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const mdPath = path.join(dir, entry.name, fileName);
      const md = await readFileIfExists(mdPath, realBase);
      if (md === null) continue;
      if (!Object.prototype.hasOwnProperty.call(workers, entry.name)) {
        const skillPaths = await findSkillPaths(path.join(dir, entry.name, "skills"), realBase);
        workers[entry.name] = { markdown: md, skillPaths };
      }
    }
  }

  // 2. Stages (`stages/<name>.md`)
  for (const entry of await readDirSafe(path.join(realBase, "stages"), realBase)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !/\.md$/i.test(entry.name)) continue;
    const content = await readFileIfExists(path.join(realBase, "stages", entry.name), realBase);
    if (content !== null) {
      stages[entry.name.replace(/\.md$/i, "")] = content.trim();
    }
  }

  // 3. Scorers (`scorers/<slug>/scorer.md`)
  for (const entry of await readDirSafe(path.join(realBase, "scorers"), realBase)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const content = await readFileIfExists(
      path.join(realBase, "scorers", entry.name, "scorer.md"),
      realBase
    );
    if (content !== null) {
      scorers[entry.name] = content;
    }
  }

  // 4. Runners (`runners/<name>.yaml|yml`)
  for (const entry of await readDirSafe(path.join(realBase, "runners"), realBase)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !/\.ya?ml$/i.test(entry.name)) continue;
    const content = await readFileIfExists(path.join(realBase, "runners", entry.name), realBase);
    if (content !== null) {
      runners[entry.name.replace(/\.ya?ml$/i, "")] = content;
    }
  }

  // 5. Shared skills (`skills/*/SKILL.md` or `skills/*.md`)
  const sharedSkillPaths = await findSkillPaths(path.join(realBase, "skills"), realBase);

  // 6. Automations & Benchmarks (detected for transparency warnings)
  for (const entry of await readDirSafe(path.join(realBase, "automations"), realBase)) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() || entry.isFile()) {
      automationNames.push(entry.name.replace(/\.md$/i, ""));
    }
  }
  const hasBenchmarks = Boolean(
    await isPathConfined(realBase, path.join(realBase, "benchmarks", "suite.yaml"))
  );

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
