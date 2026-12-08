// A partition's ratings replayed from its matches (futbot's _rebuildRatingPartitionCore and _rebuildRewardPartition,
// number for number): what a rollback or a rebuild writes. Pure: the rollback reads the partition, calls replayPartition
// and writes what it returns.
//
// - A player starts from their earliest change of the partition in completion order (its EloBefore, RankBefore and
//   PlacementBefore), whatever that match's status: a rolled-back match keeps its change rows, and the earliest one
//   holds the season start (a carried-over rating, the partition's start rating). A player without any change starts at
//   the partition's start rating.
// - Only completed matches are replayed, in completion order (CompletedAtUtc, then Id). Each team plays against the
//   other team's average rating before the match, and every player of a match moves at once, by the K that applied when
//   the match was completed (placedKFor).
// - Ratings chain unrounded, as futbot's rebuild does; the DECIMAL(10,4) columns round on the way into the database.
// - The season reward progress is replayed from the rewritten change rows of the completed matches; a completed
//   season also gets its earned tiers.

import {
  PLACEMENT_MATCHES,
  defaultRating,
  expectedScore,
  nextPlacementPlayed,
  placedKFor,
  placementRulesFor,
  rankForElo,
  type PlacementRules,
  type RankThreshold,
} from "./rating.ts";
import {
  advanceRewardProgress,
  countsAsRewardWin,
  hasRewardProgress,
  initialRewardProgress,
  rewardTierOrderForRank,
  REWARD_TIERS,
  type RewardProgress,
} from "./rewards.ts";

/** A stored change row of the partition (any match status), in completion order. */
export interface StoredChange {
  readonly ratedMatchId: number;
  readonly playerId: number;
  readonly eloBefore: number;
  readonly rankBefore: number;
  readonly placementBefore: number;
}

/** A completed match of the partition, in completion order, with its participants (team, then participant order). */
export interface CompletedMatch {
  readonly id: number;
  /** RatedMatch.CompletedAtUtc. */
  readonly completedAt: Date;
  readonly winnerTeamNumber: number;
  readonly participants: readonly {
    readonly participantId: number;
    readonly playerId: number;
    readonly teamNumber: number;
  }[];
}

export interface PartitionInput {
  readonly seasonId: number;
  readonly gameId: number;
  readonly mode: string;
  readonly thresholds: readonly (RankThreshold & { readonly tier: string | null })[];
  /** Every change row of the partition, ordered by its match's completion time, match id, change id. */
  readonly changes: readonly StoredChange[];
  /** The completed matches, ordered by completion time, then id. */
  readonly matches: readonly CompletedMatch[];
  /** A completed season: the earned tiers are written too. */
  readonly writeFinalRewards: boolean;
  /** The placement rules to replay with; the season's (placementRulesFor) when absent. */
  readonly rules?: PlacementRules;
}

/** One rewritten change row (futbot's UPDATE of CompetitiveRatingChange by match and player). */
export interface ReplayedChange {
  readonly ratedMatchId: number;
  readonly playerId: number;
  readonly participantId: number;
  readonly teamNumber: number;
  readonly outcome: "win" | "loss";
  readonly eloBefore: number;
  readonly eloAfter: number;
  readonly eloDelta: number;
  readonly rankBefore: number;
  readonly rankAfter: number;
  readonly placementBefore: number;
  readonly placementAfter: number;
}

/** A player's rating row after the replay, in futbot's write order. */
export interface ReplayedRating {
  readonly playerId: number;
  readonly elo: number;
  readonly rank: number;
  readonly wins: number;
  readonly losses: number;
  readonly placementPlayed: number;
  readonly placementComplete: boolean;
  readonly peakElo: number;
  readonly peakRank: number;
}

export interface EarnedTier {
  readonly playerId: number;
  readonly tier: string;
  readonly tierOrder: number;
  readonly ratedMatchId: number;
  readonly rankAfter: number;
  readonly eloAfter: number;
}

export interface PartitionReplay {
  readonly changes: readonly ReplayedChange[];
  readonly ratings: readonly ReplayedRating[];
  /** The reward progress rows the partition ends with, by player, in the order they were first created. */
  readonly progress: readonly { readonly playerId: number; readonly progress: RewardProgress }[];
  /** Earned tiers (a completed season only), in the order they were earned. */
  readonly earned: readonly EarnedTier[];
  /** futbot's counts: progress rows touched (once per change of a placed player) and earned rows written. */
  readonly progressRowsTouched: number;
}

interface PlayerState {
  readonly playerId: number;
  elo: number;
  rank: number;
  wins: number;
  losses: number;
  placementPlayed: number;
  placementComplete: boolean;
  peakElo: number;
  peakRank: number;
}

export function replayPartition(input: PartitionInput): PartitionReplay {
  const floor = defaultRating(input.thresholds);
  const rules = input.rules ?? placementRulesFor(input.seasonId);
  const startElo = rules.startElo ?? floor;
  const states = new Map<number, PlayerState>();
  const ensureState = (playerId: number, base?: StoredChange): PlayerState => {
    let state = states.get(playerId);
    if (!state) {
      const elo = base ? base.eloBefore : startElo;
      const rank = base ? base.rankBefore : 0;
      const placement = base ? base.placementBefore : 0;
      state = {
        playerId,
        elo,
        rank,
        wins: 0,
        losses: 0,
        placementPlayed: placement,
        placementComplete: placement >= PLACEMENT_MATCHES,
        peakElo: elo,
        peakRank: rank,
      };
      states.set(playerId, state);
    }
    return state;
  };
  for (const change of input.changes) ensureState(change.playerId, change);
  for (const match of input.matches) {
    for (const participant of match.participants) ensureState(participant.playerId);
  }

  const changes: ReplayedChange[] = [];
  for (const match of input.matches) {
    const placedK = placedKFor(input.gameId, match.completedAt);
    const average = (teamNumber: number): number => {
      const team = match.participants.filter((participant) => participant.teamNumber === teamNumber);
      if (!team.length) {
        throw new Error(`Completed match ${String(match.id)} has no team ${String(teamNumber)} participants`);
      }
      return team.reduce((sum, participant) => sum + ensureState(participant.playerId).elo, 0) / team.length;
    };
    const averages = new Map([
      [1, average(1)],
      [2, average(2)],
    ]);
    const next = match.participants.map((participant) => {
      const state = ensureState(participant.playerId);
      const won = participant.teamNumber === match.winnerTeamNumber;
      const opponentElo = averages.get(participant.teamNumber === 1 ? 2 : 1) ?? 0;
      const isPlacement = !state.placementComplete;
      const k = isPlacement ? rules.k(state.placementPlayed) : placedK(state.elo);
      const delta = k * ((won ? 1 : 0) - expectedScore(state.elo, opponentElo));
      const floored = Math.max(state.elo + delta, floor);
      const eloAfter = isPlacement && rules.cap !== null ? Math.min(floored, Math.max(rules.cap, state.elo)) : floored;
      const placementAfter = nextPlacementPlayed(state.placementPlayed);
      const placementCompleteAfter = state.placementComplete || placementAfter >= PLACEMENT_MATCHES;
      const rankAfter = placementCompleteAfter ? rankForElo(eloAfter, input.thresholds) : 0;
      const newPeak = eloAfter > state.peakElo;
      changes.push({
        ratedMatchId: match.id,
        playerId: participant.playerId,
        participantId: participant.participantId,
        teamNumber: participant.teamNumber,
        outcome: won ? "win" : "loss",
        eloBefore: state.elo,
        eloAfter,
        eloDelta: eloAfter - state.elo,
        rankBefore: state.rank,
        rankAfter,
        placementBefore: state.placementPlayed,
        placementAfter,
      });
      return {
        state,
        won,
        eloAfter,
        rankAfter,
        placementAfter,
        placementCompleteAfter,
        peakElo: newPeak ? eloAfter : state.peakElo,
        peakRank: newPeak ? rankAfter : state.peakRank,
      };
    });
    for (const entry of next) {
      Object.assign(entry.state, {
        elo: entry.eloAfter,
        rank: entry.rankAfter,
        placementPlayed: entry.placementAfter,
        placementComplete: entry.placementCompleteAfter,
        peakElo: entry.peakElo,
        peakRank: entry.peakRank,
      });
      entry.state.wins += entry.won ? 1 : 0;
      entry.state.losses += entry.won ? 0 : 1;
    }
  }

  const ratings = [...states.values()].map((state) => ({
    playerId: state.playerId,
    elo: state.elo,
    rank: state.rank,
    wins: state.wins,
    losses: state.losses,
    placementPlayed: state.placementPlayed,
    placementComplete: state.placementComplete,
    peakElo: state.peakElo,
    peakRank: state.peakRank,
  }));
  return { changes, ratings, ...replayRewards(changes, input.thresholds, input.writeFinalRewards) };
}

/** What the season reward progress reads of a change row of a completed match. */
export type RewardChangeRow = Pick<
  ReplayedChange,
  "ratedMatchId" | "playerId" | "outcome" | "rankAfter" | "eloAfter" | "placementBefore" | "placementAfter"
>;

/**
 * The season reward progress replayed from the change rows of a partition's completed matches, in completion order
 * (futbot's _applySeasonRewardProgressForChanges from scratch); with writeFinalRewards also the earned tiers.
 */
export function replayRewards(
  changes: readonly RewardChangeRow[],
  thresholds: PartitionInput["thresholds"],
  writeFinalRewards: boolean,
): Pick<PartitionReplay, "progress" | "earned" | "progressRowsTouched"> {
  const progress = new Map<number, RewardProgress>();
  const earned: EarnedTier[] = [];
  const earnedKeys = new Set<string>();
  let progressRowsTouched = 0;
  for (const change of changes) {
    const rewardChange = {
      won: change.outcome === "win",
      placementBefore: change.placementBefore,
      placementAfter: change.placementAfter,
    };
    if (!hasRewardProgress(rewardChange)) continue;
    const current = progress.get(change.playerId) ?? initialRewardProgress();
    if (!progress.has(change.playerId)) progress.set(change.playerId, current);
    progressRowsTouched += 1;
    if (!countsAsRewardWin(rewardChange)) continue;
    const advanced = advanceRewardProgress(current, rewardTierOrderForRank(change.rankAfter, thresholds));
    if (!advanced) continue;
    if (writeFinalRewards && advanced.highestEarnedTierOrder > current.highestEarnedTierOrder) {
      const tier = REWARD_TIERS.find((entry) => entry.order === advanced.highestEarnedTierOrder);
      const key = `${String(change.playerId)}:${tier?.tier ?? ""}`;
      if (tier && !earnedKeys.has(key)) {
        earnedKeys.add(key);
        earned.push({
          playerId: change.playerId,
          tier: tier.tier,
          tierOrder: tier.order,
          ratedMatchId: change.ratedMatchId,
          rankAfter: change.rankAfter,
          eloAfter: change.eloAfter,
        });
      }
    }
    progress.set(change.playerId, advanced);
  }
  return {
    progress: [...progress.entries()].map(([playerId, value]) => ({ playerId, progress: value })),
    earned,
    progressRowsTouched,
  };
}
