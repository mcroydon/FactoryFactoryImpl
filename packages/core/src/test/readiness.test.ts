import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scoreToReadinessLevel } from "../index.js";

describe("scoreToReadinessLevel", () => {
  const boundaryCases: Array<{
    score: number;
    level: 1 | 2 | 3 | 4 | 5;
    tag: "L1" | "L2" | "L3" | "L4" | "L5";
    name: string;
  }> = [
    { score: 0, level: 1, tag: "L1", name: "Functional Baseline" },
    { score: 34, level: 1, tag: "L1", name: "Functional Baseline" },
    { score: 35, level: 2, tag: "L2", name: "Documented & Testable" },
    { score: 54, level: 2, tag: "L2", name: "Documented & Testable" },
    { score: 55, level: 3, tag: "L3", name: "Self-Healing Ready" },
    { score: 72, level: 3, tag: "L3", name: "Self-Healing Ready" },
    { score: 73, level: 4, tag: "L4", name: "Governed Factory Ready" },
    { score: 89, level: 4, tag: "L4", name: "Governed Factory Ready" },
    { score: 90, level: 5, tag: "L5", name: "Autonomous Ready" },
    { score: 100, level: 5, tag: "L5", name: "Autonomous Ready" },
  ];

  for (const { score, level, tag, name } of boundaryCases) {
    it(`maps score ${score} to ${tag} (${name})`, () => {
      const result = scoreToReadinessLevel(score);
      assert.equal(result.level, level);
      assert.equal(result.tag, tag);
      assert.equal(result.name, name);
      assert.ok(result.summary.length > 0);
    });
  }

  it("handles out-of-range and non-finite scores safely", () => {
    const belowZero = scoreToReadinessLevel(-10);
    assert.equal(belowZero.level, 1);
    assert.equal(belowZero.tag, "L1");
    assert.equal(belowZero.name, "Functional Baseline");

    const aboveHundred = scoreToReadinessLevel(125);
    assert.equal(aboveHundred.level, 5);
    assert.equal(aboveHundred.tag, "L5");
    assert.equal(aboveHundred.name, "Autonomous Ready");

    const nanScore = scoreToReadinessLevel(Number.NaN);
    assert.equal(nanScore.level, 1);
    assert.equal(nanScore.tag, "L1");
    assert.equal(nanScore.name, "Functional Baseline");
  });
});
