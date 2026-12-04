import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Hidden holdout behavioral scenario — stored outside the repo worktree so the coding agent
// cannot inspect or overfit to it!
const mod = await import(
  pathToFileURL(path.join(process.env.FACTORY_WORKSPACE_DIR, "src/slug.js")).href
);

assert.equal(mod.normalizeSlug("Café & Crème!!"), "cafe-creme");
assert.equal(mod.normalizeSlug("  ---Multiple   Spaces---  "), "multiple-spaces");
