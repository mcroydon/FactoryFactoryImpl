import { parse as parseYaml } from "yaml";
import { ZodError } from "zod";
import { FactoryConfig, FactoryConfigSchema } from "./schema.js";
import { buildFactoryGraph, FactoryGraph } from "./graph.js";

export interface ParseResult {
  config: FactoryConfig;
  graph: FactoryGraph;
}

export class FactoryConfigError extends Error {
  constructor(
    message: string,
    public readonly issues: Array<{ path: string; message: string }>
  ) {
    super(message);
    this.name = "FactoryConfigError";
  }
}

/**
 * Parse a `factory.yml` (or JSON string) into a validated Canonical Factory IR
 * plus its resolved topology graph. Browser-safe and Node-safe.
 */
export function parseFactoryYaml(source: string): ParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new FactoryConfigError(`YAML syntax error: ${msg}`, [{ path: "$", message: msg }]);
  }

  return parseFactoryObject(raw);
}

/**
 * Validate a plain JS object (e.g. from `factory.ts` or parsed JSON) into the
 * Canonical Factory IR + resolved topology graph.
 */
export function parseFactoryObject(raw: unknown): ParseResult {
  if (!raw || typeof raw !== "object") {
    throw new FactoryConfigError("Factory config must be a YAML/JSON mapping object.", [
      { path: "$", message: "Expected an object at root" },
    ]);
  }

  let config: FactoryConfig;
  try {
    config = FactoryConfigSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => ({
        path: i.path.length ? i.path.join(".") : "$",
        message: i.message,
      }));
      const formatted = issues.map((i) => `  - ${i.path}: ${i.message}`).join("\n");
      throw new FactoryConfigError(`Invalid factory configuration:\n${formatted}`, issues);
    }
    throw err;
  }

  const graph = buildFactoryGraph(config);
  return { config, graph };
}
