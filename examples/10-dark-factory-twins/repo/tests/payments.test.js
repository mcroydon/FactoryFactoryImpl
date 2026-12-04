import test from "node:test";
import assert from "node:assert/strict";
import { charge } from "../src/payments.js";

test("routes charges to the Payments Digital Twin", () => {
  assert.equal(process.env.PAYMENTS_MODE, "twin");
  assert.ok(process.env.TWIN_PAYMENTS_URL);
  const res = charge(42);
  assert.equal(res.ok, true);
  assert.equal(res.endpoint, process.env.TWIN_PAYMENTS_URL);
});
