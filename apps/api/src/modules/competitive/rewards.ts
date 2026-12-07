// Season reward progress during a season, futbot's rules (src/utils/competitiveSeasonRewards.js and
// CompetitiveRatingDao._applySeasonRewardProgressForChanges): once placed, a player works through the tiers Bronze to
// Strikers Titan; each tier takes 5 counted wins, and a win counts toward the current target only when the player was
// placed before the match and the rank after it belongs to the target's tier or a higher one. Live play only moves the
// progress; the earned tiers (CompetitiveSeasonRewardEarned) are written when futbot finalizes the season. Pure: the
// repository reads and writes CompetitiveSeasonRewardProgress. shownRewardLevel is the level the website's rating cards
// and Recharged show of it.

import { PLACEMENT_MATCHES } from "./rating.ts";

export const REWARD_REQUIRED_WINS = 5;

export interface RewardTier {
  readonly order: number;
  readonly tier: string;
  /** The CompetitiveRankThreshold.Tier values that belong to it. */
  readonly thresholdTiers: readonly string[];
}

export const REWARD_TIERS: readonly RewardTier[] = [
  { order: 1, tier: "Bronze", thresholdTiers: ["Bronze"] },
  { order: 2, tier: "Silver", thresholdTiers: ["Silver"] },
  { order: 3, tier: "Gold", thresholdTiers: ["Gold"] },
  { order: 4, tier: "Platinum", thresholdTiers: ["Platinum"] },
  { order: 5, tier: "Diamond", thresholdTiers: ["Diamond"] },
  { order: 6, tier: "Master", thresholdTiers: ["Master"] },
  { order: 7, tier: "Strikers Titan", thresholdTiers: ["Titan", "Strikers Titan"] },
];

const TIER_BY_ORDER = new Map(REWARD_TIERS.map((tier) => [tier.order, tier]));
const ORDER_BY_TIER_NAME = new Map(
  REWARD_TIERS.flatMap((tier) => [tier.tier, ...tier.thresholdTiers].map((name) => [name.toLowerCase(), tier.order])),
);

/** A CompetitiveSeasonRewardProgress row's values. */
export interface RewardProgress {
  readonly highestEarnedTier: string | null;
  readonly highestEarnedTierOrder: number;
  /** Null once Strikers Titan is earned. */
  readonly currentTargetTier: string | null;
  readonly currentTargetTierOrder: number | null;
  readonly currentTargetWins: number;
  readonly requiredWins: number;
}

export function initialRewardProgress(): RewardProgress {
  return {
    highestEarnedTier: null,
    highestEarnedTierOrder: 0,
    currentTargetTier: "Bronze",
    currentTargetTierOrder: 1,
    currentTargetWins: 0,
    requiredWins: REWARD_REQUIRED_WINS,
  };
}

/** What shownRewardLevel needs of a CompetitiveSeasonRewardProgress row. */
export type RewardCounts = Pick<
  RewardProgress,
  "highestEarnedTierOrder" | "currentTargetTierOrder" | "currentTargetWins" | "requiredWins"
>;

/** The season reward level a player shows: a tier (0 Unranked, 1 Bronze … 7 Strikers Titan) and its wins. */
export interface ShownRewardLevel {
  readonly order: number;
  readonly wins: number;
  readonly requiredWins: number;
}

/**
 * The season reward level a player shows: the tier they work on with its wins ("Silver 2/5"). An earned tier shows in
 * full ("Bronze 5/5") until the next one has its first win, as does the last one, Strikers Titan. Without a row it is
 * Bronze without a win once the player is placed, Unranked before.
 */
export function shownRewardLevel(progress: RewardCounts | null, placed: boolean): ShownRewardLevel {
  if (!progress) return { order: placed ? 1 : 0, wins: 0, requiredWins: REWARD_REQUIRED_WINS };
  const { highestEarnedTierOrder: earned, currentTargetTierOrder: target, requiredWins } = progress;
  const working = target !== null && TIER_BY_ORDER.has(target) ? target : 0;
  const wins = Math.min(requiredWins, progress.currentTargetWins);
  // Earning a tier sets the next one's wins to 0, so "earned, and no win yet" is a tier just completed.
  if (TIER_BY_ORDER.has(earned) && (!working || !wins)) return { order: earned, wins: requiredWins, requiredWins };
  return { order: working, wins, requiredWins };
}

/** The reward tier of a rank (by its threshold's Tier), or null for ranks outside the tiers (Unranked). */
export function rewardTierOrderForRank(
  rankNumber: number,
  thresholds: readonly { readonly rankNumber: number; readonly tier: string | null }[],
): number | null {
  const tier = thresholds.find((row) => row.rankNumber === rankNumber)?.tier;
  return tier ? (ORDER_BY_TIER_NAME.get(tier.toLowerCase()) ?? null) : null;
}

/** What a rating change needs from the progress: placed players have a row, wins of placed players may count. */
export interface RewardChange {
  readonly won: boolean;
  readonly placementBefore: number;
  readonly placementAfter: number;
}

export function hasRewardProgress(change: RewardChange): boolean {
  return change.placementAfter >= PLACEMENT_MATCHES;
}

export function countsAsRewardWin(change: RewardChange): boolean {
  return change.won && change.placementBefore >= PLACEMENT_MATCHES;
}

/**
 * The progress after a counted win whose rank belongs to the given tier; null when the win does not count (no target
 * left, or a tier below the target). The fifth win earns the target and moves on to the next tier.
 */
export function advanceRewardProgress(progress: RewardProgress, tierOrder: number | null): RewardProgress | null {
  const target = progress.currentTargetTierOrder;
  if (!target || tierOrder === null || tierOrder < target) return null;
  const wins = progress.currentTargetWins + 1;
  if (wins < progress.requiredWins) return { ...progress, currentTargetWins: wins };
  const earned = TIER_BY_ORDER.get(target);
  const next = TIER_BY_ORDER.get(target + 1);
  return {
    highestEarnedTier: earned?.tier ?? null,
    highestEarnedTierOrder: target,
    currentTargetTier: next?.tier ?? null,
    currentTargetTierOrder: next?.order ?? null,
    currentTargetWins: 0,
    requiredWins: progress.requiredWins,
  };
}
