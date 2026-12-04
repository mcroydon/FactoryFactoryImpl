import test from "node:test";
import assert from "node:assert/strict";
import { healthStatus } from "../src/health.js";

test("healthStatus returns ok: true", () => {
  assert.equal(healthStatus().ok, true);
});
