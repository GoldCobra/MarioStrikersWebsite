import assert from "node:assert/strict";
import test from "node:test";
import { CURVE, costOf, levelOf, progressOf, thresholdOf } from "./curve.ts";

test("the totals of the owner's bands: 999 at 2,647,650 XP", () => {
  assert.equal(thresholdOf(1), 0);
  assert.equal(thresholdOf(2), 350);
  assert.equal(thresholdOf(25), 8_400);
  assert.equal(thresholdOf(26), 9_400);
  assert.equal(thresholdOf(100), 83_400);
  assert.equal(thresholdOf(250), 375_900);
  assert.equal(thresholdOf(500), 1_025_900);
  assert.equal(thresholdOf(999), 2_647_650);
});

test("the max level takes about two years at four hours a day (owner, 2026-12-20)", () => {
  // Six matches an hour of 130 XP on average; the day's first three count double, the first gives +100 (rules.ts).
  const perDay = 24 * 130 + 3 * 130 + 100;
  const years = thresholdOf(CURVE.maxLevel) / perDay / 365;
  assert.ok(years > 1.9 && years < 2.1, `${years.toFixed(2)} years`);
});

test("each band's cost per level, none at the max level", () => {
  const costs = [1, 24, 25, 99, 100, 249, 250, 499, 500, 998, 999].map((level) => costOf(level));
  assert.deepEqual(costs, [350, 350, 1_000, 1_000, 1_950, 1_950, 2_600, 2_600, 3_250, 3_250, null]);
});

test("the level a total reaches, at every band edge", () => {
  const cases: [number, number][] = [
    [0, 1],
    [349, 1],
    [350, 2],
    [8_399, 24],
    [8_400, 25],
    [83_399, 99],
    [83_400, 100],
    [375_899, 249],
    [375_900, 250],
    [1_025_899, 499],
    [1_025_900, 500],
    [2_647_649, 998],
    [2_647_650, 999],
    [99_999_999, 999],
  ];
  for (const [total, level] of cases) assert.equal(levelOf(total), level, `total ${String(total)}`);
});

test("a level always starts at its threshold and never falls as XP grows", () => {
  let previous = 1;
  for (let total = 0; total <= 2_800_000; total += 97) {
    const level = levelOf(total);
    assert.ok(level >= previous);
    assert.ok(thresholdOf(level) <= total);
    if (level < CURVE.maxLevel) assert.ok(total < thresholdOf(level + 1));
    previous = level;
  }
});

test("the progress inside a level, MAX at the top", () => {
  assert.deepEqual(progressOf(4_240), { level: 13, maxLevel: 999, xpInLevel: 40, xpForLevel: 350, totalXp: 4_240 });
  assert.deepEqual(progressOf(4_700), { level: 14, maxLevel: 999, xpInLevel: 150, xpForLevel: 350, totalXp: 4_700 });
  assert.deepEqual(progressOf(2_647_750), {
    level: 999,
    maxLevel: 999,
    xpInLevel: 100,
    xpForLevel: null,
    totalXp: 2_647_750,
  });
});

test("refuses totals and levels that cannot be", () => {
  assert.throws(() => levelOf(-1), RangeError);
  assert.throws(() => levelOf(1.5), RangeError);
  assert.throws(() => thresholdOf(0), RangeError);
  assert.throws(() => costOf(1_000), RangeError);
});
