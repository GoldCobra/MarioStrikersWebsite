import assert from "node:assert/strict";
import test from "node:test";
import { CURVE, costOf, levelOf, progressOf, thresholdOf } from "./curve.ts";

test("the totals of the owner's bands: 9999 at 15,905,200 XP", () => {
  assert.equal(thresholdOf(1), 0);
  assert.equal(thresholdOf(2), 350);
  assert.equal(thresholdOf(25), 8_400);
  assert.equal(thresholdOf(26), 9_050);
  assert.equal(thresholdOf(100), 57_150);
  assert.equal(thresholdOf(1_000), 957_150);
  assert.equal(thresholdOf(5_000), 6_157_150);
  assert.equal(thresholdOf(9_999), 15_905_200);
});

test("each band's cost per level, none at the max level", () => {
  const costs = [1, 24, 25, 99, 100, 999, 1_000, 4_999, 5_000, 9_998, 9_999].map((level) => costOf(level));
  assert.deepEqual(costs, [350, 350, 650, 650, 1_000, 1_000, 1_300, 1_300, 1_950, 1_950, null]);
});

test("the level a total reaches, at every band edge", () => {
  const cases: [number, number][] = [
    [0, 1],
    [349, 1],
    [350, 2],
    [8_399, 24],
    [8_400, 25],
    [57_149, 99],
    [57_150, 100],
    [957_150, 1_000],
    [6_157_149, 4_999],
    [6_157_150, 5_000],
    [15_905_199, 9_998],
    [15_905_200, 9_999],
    [99_999_999, 9_999],
  ];
  for (const [total, level] of cases) assert.equal(levelOf(total), level, `total ${String(total)}`);
});

test("a level always starts at its threshold and never falls as XP grows", () => {
  let previous = 1;
  for (let total = 0; total <= 7_000_000; total += 997) {
    const level = levelOf(total);
    assert.ok(level >= previous);
    assert.ok(thresholdOf(level) <= total);
    if (level < CURVE.maxLevel) assert.ok(total < thresholdOf(level + 1));
    previous = level;
  }
});

test("the progress inside a level, MAX at the top", () => {
  assert.deepEqual(progressOf(4_240), { level: 13, maxLevel: 9_999, xpInLevel: 40, xpForLevel: 350, totalXp: 4_240 });
  assert.deepEqual(progressOf(4_700), { level: 14, maxLevel: 9_999, xpInLevel: 150, xpForLevel: 350, totalXp: 4_700 });
  assert.deepEqual(progressOf(15_905_300), {
    level: 9_999,
    maxLevel: 9_999,
    xpInLevel: 100,
    xpForLevel: null,
    totalXp: 15_905_300,
  });
});

test("refuses totals and levels that cannot be", () => {
  assert.throws(() => levelOf(-1), RangeError);
  assert.throws(() => levelOf(1.5), RangeError);
  assert.throws(() => thresholdOf(0), RangeError);
  assert.throws(() => costOf(10_000), RangeError);
});
