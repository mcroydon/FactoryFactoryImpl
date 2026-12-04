import test from "node:test";
import assert from "node:assert/strict";
import { formatTitle } from "../src/format.js";

test("formatTitle trims whitespace", () => {
  assert.equal(formatTitle("  Factory  "), "Factory");
});
