import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  BacklogPlugin,
  ExternalPluginConfig,
  FactoryConfig,
  GatePlugin,
  PluginKind,
  PluginRegistry,
  ProbePlugin,
  RepoPlugin,
  TargetPlugin,
  TwinPlugin,
  WorkerPlugin,
} from "@ffimpl/core";
import {
  RpcBacklogPlugin,
  RpcGatePlugin,
  RpcProbePlugin,
  RpcRepoPlugin,
  RpcTargetPlugin,
  RpcTwinPlugin,
  RpcWorkerPlugin,
} from "./rpc-plugin.js";

export interface LoadedExternalPlugin {
  name: string;
  source: string;
  transport: "esm" | "json-rpc";
  kind?: PluginKind;
}

/**
 * Resolves either a local file path (relative to `baseDir`) OR a third-party npm
 * package installed in the user's project directory (`createRequire` from `baseDir`).
 */
export function resolvePluginModuleUrl(specifier: string, baseDir: string): string {
  const isPath =
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(specifier);

  if (isPath) {
    return pathToFileURL(path.resolve(baseDir, specifier)).href;
  }

  // Bare npm package specifier: resolve relative to user's factory baseDir first!
  try {
    const req = createRequire(path.join(path.resolve(baseDir), "package.json"));
    const resolved = req.resolve(specifier);
    return pathToFileURL(resolved).href;
  } catch {
    return specifier;
  }
}

function registerPluginByKind(
  registry: PluginRegistry,
  kind: PluginKind,
  plugin: unknown,
  overrideName?: string
): string {
  const obj = plugin as { name?: string };
  const named = overrideName ? { ...obj, name: overrideName } : obj;
  const finalName = named.name;
  if (!finalName) {
    throw new Error(`External "${kind}" plugin is missing a \`name\` property`);
  }

  switch (kind) {
    case "backlog":
      registry.registerBacklog(named as BacklogPlugin);
      break;
    case "repo":
      registry.registerRepo(named as RepoPlugin);
      break;
    case "worker":
      registry.registerWorker(named as WorkerPlugin);
      break;
    case "gate":
      registry.registerGate(named as GatePlugin);
      break;
    case "target":
      registry.registerTarget(named as TargetPlugin);
      break;
    case "probe":
      registry.registerProbe(named as ProbePlugin);
      break;
    case "twin":
      registry.registerTwin(named as TwinPlugin);
      break;
  }
  return finalName;
}

async function loadEsmPlugin(
  entry: ExternalPluginConfig,
  registry: PluginRegistry,
  baseDir: string
): Promise<LoadedExternalPlugin> {
  const specifier = entry.module!;
  const importTarget = resolvePluginModuleUrl(specifier, baseDir);
  const mod = (await import(importTarget)) as Record<string, unknown>;

  // Convention 1: `export function register(registry, ctx)` or `export default function(registry, ctx)`
  const registerFn =
    typeof mod.register === "function"
      ? (mod.register as (r: PluginRegistry, ctx: { baseDir: string; env: Record<string, string> }) => void | Promise<void>)
      : typeof mod.default === "function"
        ? (mod.default as (r: PluginRegistry, ctx: { baseDir: string; env: Record<string, string> }) => void | Promise<void>)
        : undefined;

  if (registerFn) {
    await registerFn(registry, { baseDir, env: entry.env ?? {} });
    return {
      name: entry.name ?? specifier,
      source: specifier,
      transport: "esm",
      kind: entry.kind,
    };
  }

  // Convention 2: `export default { kind: "target", plugin: { ... } }` or explicit `entry.kind`
  const def = mod.default as Record<string, unknown> | undefined;
  if (def && typeof def === "object") {
    if (typeof def.kind === "string" && def.plugin) {
      const name = registerPluginByKind(registry, def.kind as PluginKind, def.plugin, entry.name);
      return { name, source: specifier, transport: "esm", kind: def.kind as PluginKind };
    }
    if (entry.kind) {
      const name = registerPluginByKind(registry, entry.kind, def, entry.name);
      return { name, source: specifier, transport: "esm", kind: entry.kind };
    }
  }

  // Convention 3: Named exports matching primitive kinds (`export const gate = ...`, `export const target = ...`, etc.)
  const kinds: PluginKind[] = ["backlog", "repo", "worker", "gate", "target", "probe", "twin"];
  let registeredName: string | undefined;
  let registeredKind: PluginKind | undefined;
  for (const kind of kinds) {
    const candidate = mod[kind] ?? (def && typeof def === "object" ? def[kind] : undefined);
    if (candidate) {
      registeredName = registerPluginByKind(registry, kind, candidate, entry.name);
      registeredKind = kind;
    }
  }

  if (!registeredName) {
    throw new Error(
      `External plugin module "${specifier}" must export \`register(registry)\`, a default \`{ kind, plugin }\`, or named primitive exports (${kinds.join(", ")}).`
    );
  }

  return {
    name: registeredName,
    source: specifier,
    transport: "esm",
    kind: registeredKind,
  };
}

function loadRpcPlugin(entry: ExternalPluginConfig, registry: PluginRegistry): LoadedExternalPlugin {
  const opts = {
    name: entry.name!,
    command: entry.command!,
    env: entry.env ?? {},
    timeoutMs: entry.timeout_ms ?? 30_000,
  };

  switch (entry.kind!) {
    case "backlog":
      registry.registerBacklog(new RpcBacklogPlugin(opts));
      break;
    case "repo":
      registry.registerRepo(new RpcRepoPlugin(opts));
      break;
    case "worker":
      registry.registerWorker(new RpcWorkerPlugin(opts));
      break;
    case "gate":
      registry.registerGate(new RpcGatePlugin(opts));
      break;
    case "target":
      registry.registerTarget(new RpcTargetPlugin(opts));
      break;
    case "probe":
      registry.registerProbe(new RpcProbePlugin(opts));
      break;
    case "twin":
      registry.registerTwin(new RpcTwinPlugin(opts));
      break;
  }

  return {
    name: entry.name!,
    source: entry.command!,
    transport: "json-rpc",
    kind: entry.kind,
  };
}

/**
 * Dynamically loads all external `plugins:` declared in `factory.yml` into the registry.
 */
export async function loadExternalPlugins(
  config: FactoryConfig,
  registry: PluginRegistry,
  baseDir: string
): Promise<LoadedExternalPlugin[]> {
  const loaded: LoadedExternalPlugin[] = [];
  for (const entry of config.plugins ?? []) {
    if (entry.module) {
      loaded.push(await loadEsmPlugin(entry, registry, baseDir));
    } else if (entry.command && entry.kind && entry.name) {
      loaded.push(loadRpcPlugin(entry, registry));
    }
  }
  return loaded;
}
