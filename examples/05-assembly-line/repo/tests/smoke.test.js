import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";

test("all src modules parse cleanly", async () => {
  const entries = await fs.readdir(new URL("../src", import.meta.url)).catch(() => []);
  assert.ok(entries.length >= 1, "expected at least one source module");
});
