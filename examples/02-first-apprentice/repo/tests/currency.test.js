import test from "node:test";
import assert from "node:assert/strict";
import { formatCurrency } from "../src/currency.js";

test("formatCurrency converts cents to USD", () => {
  assert.equal(formatCurrency(1250), "$12.50");
  assert.equal(formatCurrency(5), "$0.05");
});
