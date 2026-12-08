// The engine against futbot's own numbers (futbot-vectors.json, recorded from futbot's CompetitiveRatingDao before its
// copy of the rules was removed, docs/adr/0020): the live rating of a match and the replay of a partition must give
// every value to the last bit, so ratings futbot wrote and ratings this engine writes stay one chain. The vectors were
// recorded under futbot's placement rules, so they are replayed with those (futbotPlacement), not with the season's:
// since 2026-12-05 every game and mode of Chill 2026 places like MSC 1v1 (placementRulesFor).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  CURRENT_PLACEMENT,
  MSC_GAME_ID,
  RECHARGED_FIRST_SEASON_ID,
  STANDARD_PLACED_K,
  STANDARD_PLACEMENT,
  newPlayerRating,
  rateTeams,
  startRating,
  type PlacementRules,
  type PlayerRating,
} from "./rating.ts";
import { replayPartition, type CompletedMatch, type StoredChange } from "./replay.ts";
import {
  advanceRewardProgress,
  countsAsRewardWin,
  hasRewardProgress,
  initialRewardProgress,
  rewardTierOrderForRank,
  type RewardProgress,
} from "./rewards.ts";

/** When the vectors were recorded: every match has futbot's K bands (placedKFor). */
const RECORDED_AT = new Date("2026-12-04T20:00:00Z");

type ProgressTuple = [string | null, number, string | null, number | null, number, number];

/** futbot's getPlacementRules when the vectors were recorded (b885999): the current placement for MSC 1v1 only. */
function futbotPlacement(game: number, mode: string, season: number): PlacementRules {
  return game === MSC_GAME_ID && mode === "1v1" && season >= RECHARGED_FIRST_SEASON_ID
    ? CURRENT_PLACEMENT
    : STANDARD_PLACEMENT;
}

interface Vectors {
  readonly thresholds: [number, number, string][];
  readonly replay: {
    readonly name: string;
    readonly season: number;
    readonly game: number;
    readonly mode: string;
    readonly changes: [number, number, number, number, number][];
    readonly matches: [number, number, [number, number, number][]][];
    readonly expected: {
      readonly changes: number[][];
      readonly ratings: number[][];
      readonly progress: [number, ...ProgressTuple][];
      readonly touched: number;
      readonly earned: [number, string, number, number, number, number][];
    };
  }[];
  readonly live: {
    readonly name: string;
    readonly season: number;
    readonly game: number;
    readonly mode: string;
    readonly winner: number;
    readonly players: [number, number, number[] | null, ProgressTuple | null][];
    readonly expected: number[][];
    readonly progress: [number, ...ProgressTuple][];
  }[];
}

const vectors = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "futbot-vectors.json"), "utf8")) as Vectors;
const thresholds = vectors.thresholds.map(([rankNumber, minElo, tier]) => ({
  rankNumber,
  minElo,
  tier,
  isActive: true,
}));
const decimal4 = (value: number): number => (Math.sign(value) * Math.round(Math.abs(value) * 1e4)) / 1e4;

function toProgress([highest, highestOrder, target, targetOrder, wins, required]: ProgressTuple): RewardProgress {
  return {
    highestEarnedTier: highest,
    highestEarnedTierOrder: highestOrder,
    currentTargetTier: target,
    currentTargetTierOrder: targetOrder,
    currentTargetWins: wins,
    requiredWins: required,
  };
}

test("a partition replays to futbot's rebuild, value for value", () => {
  assert.ok(vectors.replay.length >= 10);
  for (const partition of vectors.replay) {
    const changes: StoredChange[] = partition.changes.map(
      ([ratedMatchId, playerId, eloBefore, rankBefore, placementBefore]) => ({
        ratedMatchId,
        playerId,
        eloBefore,
        rankBefore,
        placementBefore,
      }),
    );
    const matches: CompletedMatch[] = partition.matches.map(([id, winnerTeamNumber, participants]) => ({
      id,
      completedAt: RECORDED_AT,
      winnerTeamNumber,
      participants: participants.map(([participantId, playerId, teamNumber]) => ({
        participantId,
        playerId,
        teamNumber,
      })),
    }));
    for (const writeFinalRewards of [false, true]) {
      const replay = replayPartition({
        seasonId: partition.season,
        gameId: partition.game,
        mode: partition.mode,
        thresholds,
        changes,
        matches,
        writeFinalRewards,
        rules: futbotPlacement(partition.game, partition.mode, partition.season),
      });
      const label = `${partition.name}${writeFinalRewards ? " (final rewards)" : ""}`;
      assert.deepEqual(
        replay.changes.map((change) => [
          change.ratedMatchId,
          change.playerId,
          change.participantId,
          change.teamNumber,
          change.outcome === "win" ? 1 : 0,
          change.eloBefore,
          change.eloAfter,
          change.eloDelta,
          change.rankBefore,
          change.rankAfter,
          change.placementBefore,
          change.placementAfter,
        ]),
        partition.expected.changes,
        `${label}: change rows`,
      );
      assert.deepEqual(
        replay.ratings.map((rating) => [
          rating.playerId,
          rating.elo,
          rating.rank,
          rating.wins,
          rating.losses,
          rating.placementPlayed,
          rating.placementComplete ? 1 : 0,
          rating.peakElo,
          rating.peakRank,
        ]),
        partition.expected.ratings,
        `${label}: rating rows, in futbot's write order`,
      );
      const progress = new Map(replay.progress.map((row) => [row.playerId, row.progress]));
      assert.equal(progress.size, partition.expected.progress.length, `${label}: reward progress rows`);
      for (const [playerId, ...expected] of partition.expected.progress) {
        assert.deepEqual(
          progress.get(playerId),
          toProgress(expected),
          `${label}: reward progress of ${String(playerId)}`,
        );
      }
      assert.equal(replay.progressRowsTouched, partition.expected.touched, `${label}: reward rows touched`);
      const earned = replay.earned.map((row) => [
        row.playerId,
        row.tier,
        row.tierOrder,
        row.ratedMatchId,
        row.rankAfter,
        decimal4(row.eloAfter),
      ]);
      const sortEarned = (rows: (string | number)[][]) =>
        [...rows].sort((a, b) => Number(a[0]) - Number(b[0]) || Number(a[2]) - Number(b[2]));
      assert.deepEqual(
        sortEarned(earned),
        sortEarned(writeFinalRewards ? partition.expected.earned : []),
        `${label}: earned tiers`,
      );
    }
  }
});

test("a match rates every player as futbot's live rating does, reward progress included", () => {
  assert.ok(vectors.live.length >= 150);
  for (const [index, match] of vectors.live.entries()) {
    const label = `${match.name} match ${String(index)}`;
    const rules = futbotPlacement(match.game, match.mode, match.season);
    const players = match.players.map(([playerId, teamNumber, stored]) => {
      const rating: PlayerRating = stored
        ? {
            elo: Number(stored[0]),
            rankNumber: Number(stored[1]),
            placementPlayed: Number(stored[2]),
            placementComplete: stored[3] === 1,
            peakElo: Number(stored[4]),
            peakRankNumber: Number(stored[5]),
          }
        : newPlayerRating(startRating(rules, thresholds));
      return { playerId, teamNumber, rating };
    });
    const results = rateTeams(players, match.winner, thresholds, { ...rules, placedK: STANDARD_PLACED_K });
    assert.deepEqual(
      results.map((result) => [
        result.eloBefore,
        result.eloAfter,
        result.eloDelta,
        result.rankBefore,
        result.rankAfter,
        result.placementBefore,
        result.placementAfter,
        result.placementCompleteAfter ? 1 : 0,
        result.peakEloAfter,
        result.peakRankAfter,
      ]),
      match.expected,
      `${label}: rating`,
    );
    // futbot writes a player's progress after their change; its last write per player is the row they end with.
    const written = new Map<number, RewardProgress>();
    players.forEach((player, position) => {
      const result = results[position];
      if (!result) return;
      const change = {
        won: result.won,
        placementBefore: result.placementBefore,
        placementAfter: result.placementAfter,
      };
      if (!hasRewardProgress(change)) return;
      const storedProgress = match.players[position]?.[3];
      const current = storedProgress ? toProgress(storedProgress) : initialRewardProgress();
      const advanced = countsAsRewardWin(change)
        ? advanceRewardProgress(current, rewardTierOrderForRank(result.rankAfter, thresholds))
        : null;
      if (!storedProgress || advanced) written.set(player.playerId, advanced ?? current);
    });
    assert.deepEqual(
      [...written.entries()].map(([playerId, progress]) => [
        playerId,
        progress.highestEarnedTier,
        progress.highestEarnedTierOrder,
        progress.currentTargetTier,
        progress.currentTargetTierOrder,
        progress.currentTargetWins,
        progress.requiredWins,
      ]),
      match.progress,
      `${label}: reward progress writes`,
    );
  }
});
