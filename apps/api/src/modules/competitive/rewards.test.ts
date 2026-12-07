import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REWARD_TIERS,
  advanceRewardProgress,
  countsAsRewardWin,
  hasRewardProgress,
  initialRewardProgress,
  rewardTierOrderForRank,
  shownRewardLevel,
  type RewardProgress,
} from "./rewards.ts";

// The live thresholds' tiers: rank 0 Unranked has none of the reward tiers, rank 19 is "Titan".
const THRESHOLD_TIERS = [
  { rankNumber: 0, tier: "Unranked" },
  { rankNumber: 1, tier: "Bronze" },
  { rankNumber: 4, tier: "Silver" },
  { rankNumber: 7, tier: "Gold" },
  { rankNumber: 10, tier: "Platinum" },
  { rankNumber: 13, tier: "Diamond" },
  { rankNumber: 16, tier: "Master" },
  { rankNumber: 19, tier: "Titan" },
];

test("ranks map to reward tiers by their threshold's tier", () => {
  assert.equal(rewardTierOrderForRank(0, THRESHOLD_TIERS), null);
  assert.equal(rewardTierOrderForRank(1, THRESHOLD_TIERS), 1);
  assert.equal(rewardTierOrderForRank(7, THRESHOLD_TIERS), 3);
  assert.equal(rewardTierOrderForRank(19, THRESHOLD_TIERS), 7);
  assert.equal(rewardTierOrderForRank(19, [{ rankNumber: 19, tier: "strikers titan" }]), 7);
  assert.equal(rewardTierOrderForRank(5, THRESHOLD_TIERS), null, "a rank without a threshold row has no tier");
});

test("placed players have progress; only wins of players placed before the match count", () => {
  assert.equal(hasRewardProgress({ won: true, placementBefore: 3, placementAfter: 4 }), false);
  assert.equal(hasRewardProgress({ won: false, placementBefore: 4, placementAfter: 5 }), true);
  assert.equal(countsAsRewardWin({ won: true, placementBefore: 4, placementAfter: 5 }), false);
  assert.equal(countsAsRewardWin({ won: true, placementBefore: 5, placementAfter: 5 }), true);
  assert.equal(countsAsRewardWin({ won: false, placementBefore: 5, placementAfter: 5 }), false);
});

test("five counted wins earn a tier and move to the next; lower tiers do not count", () => {
  let progress: RewardProgress = initialRewardProgress();
  for (let win = 1; win <= 4; win += 1) {
    progress = advanceRewardProgress(progress, 1) ?? assert.fail("a Bronze win counts toward Bronze");
    assert.equal(progress.currentTargetWins, win);
  }
  progress = advanceRewardProgress(progress, 3) ?? assert.fail("a Gold win counts toward Bronze too");
  assert.deepEqual(progress, {
    highestEarnedTier: "Bronze",
    highestEarnedTierOrder: 1,
    currentTargetTier: "Silver",
    currentTargetTierOrder: 2,
    currentTargetWins: 0,
    requiredWins: 5,
  });
  assert.equal(advanceRewardProgress(progress, 1), null, "a Bronze win no longer counts toward Silver");
  assert.equal(advanceRewardProgress(progress, null), null, "a rank without a tier never counts");
});

test("35 wins at Titan earn all seven tiers, then nothing counts", () => {
  let progress: RewardProgress = initialRewardProgress();
  for (let win = 0; win < REWARD_TIERS.length * 5; win += 1) {
    progress = advanceRewardProgress(progress, 7) ?? assert.fail(`win ${String(win + 1)} counts`);
  }
  assert.equal(progress.highestEarnedTier, "Strikers Titan");
  assert.equal(progress.highestEarnedTierOrder, 7);
  assert.equal(progress.currentTargetTier, null);
  assert.equal(progress.currentTargetTierOrder, null);
  assert.equal(advanceRewardProgress(progress, 7), null);
});

test("the level shown: the tier worked on with its wins; an earned one in full until the next has a win", () => {
  assert.deepEqual(shownRewardLevel(null, false), { order: 0, wins: 0, requiredWins: 5 }, "in placement: Unranked");
  assert.deepEqual(shownRewardLevel(null, true), { order: 1, wins: 0, requiredWins: 5 }, "placed: Bronze, no win yet");
  let progress: RewardProgress = initialRewardProgress();
  const shown: string[] = [];
  for (let win = 0; win <= REWARD_TIERS.length * 5; win += 1) {
    const level = shownRewardLevel(progress, true);
    shown.push(`${String(level.order)} ${String(level.wins)}/${String(level.requiredWins)}`);
    progress = advanceRewardProgress(progress, 7) ?? progress;
  }
  assert.deepEqual(shown.slice(0, 8), ["1 0/5", "1 1/5", "1 2/5", "1 3/5", "1 4/5", "1 5/5", "2 1/5", "2 2/5"]);
  assert.deepEqual(shown.slice(-6), ["6 5/5", "7 1/5", "7 2/5", "7 3/5", "7 4/5", "7 5/5"]);
  assert.deepEqual(shownRewardLevel(progress, true), { order: 7, wins: 5, requiredWins: 5 }, "the last one stays");
});
