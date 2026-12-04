import test from "node:test";
import assert from "node:assert/strict";
import { calculateDiscount } from "../src/pricing.js";

test("applies 20% discount correctly", () => {
  assert.equal(calculateDiscount(100, 20), 80);
});

test("clamps out-of-range discounts", () => {
  assert.equal(calculateDiscount(50, 150), 0);
  assert.equal(calculateDiscount(50, -10), 50);
});
