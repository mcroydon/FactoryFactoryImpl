import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSlug } from "../src/slug.js";

test("handles simple space-separated words", () => {
  assert.equal(normalizeSlug("Hello World"), "hello-world");
});
