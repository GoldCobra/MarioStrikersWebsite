import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CURRENT_PLACEMENT,
  MSC_GAME_ID,
  MSC_PLACED_K_FROM,
  STANDARD_PLACED_K,
  STANDARD_PLACEMENT,
  defaultRating,
  eloDelta,
  kFactor,
  newPlayerRating,
  nextPlacementPlayed,
  placedKFor,
  placementRulesFor,
  rankForElo,
  rateOneVOne,
  rateTeams,
  ratePlayer,
  ratingRulesFor,
  startRating,
  type PlayerRating,
  type RankThreshold,
  type RatingRules,
} from "./rating.ts";

// The live ladder (futbot's scripts/migrateCompetitiveRankThresholds.js): rank 0 Unranked starts at 500.
const THRESHOLDS: readonly RankThreshold[] = [
  [0, 500],
  [1, 500],
  [2, 570],
  [3, 640],
  [4, 715],
  [5, 790],
  [6, 865],
  [7, 945],
  [8, 1025],
  [9, 1105],
  [10, 1190],
  [11, 1275],
  [12, 1360],
  [13, 1450],
  [14, 1540],
  [15, 1630],
  [16, 1725],
  [17, 1820],
  [18, 1915],
  [19, 2015],
].map(([rankNumber, minElo]) => ({ rankNumber: rankNumber ?? 0, minElo: minElo ?? 0, isActive: true }));

function placed(elo: number, peakElo = elo, peakRankNumber = rankForElo(peakElo, THRESHOLDS)): PlayerRating {
  return {
    elo,
    rankNumber: rankForElo(elo, THRESHOLDS),
    placementPlayed: 5,
    placementComplete: true,
    peakElo,
    peakRankNumber,
  };
}

test("the deltas are futbot's to the last bit", () => {
  // [myElo, opponentElo, won, placement] → futbot's calculateCompetitiveEloDelta with getKFactor, run on futbot's code.
  const vectors: readonly [number, number, boolean, boolean, number][] = [
    [500, 500, true, true, 50],
    [500, 500, false, true, -50],
    [1200, 1000, true, false, 15.376196694530698],
    [1000, 1200, false, false, -15.376196694530694],
    [1000, 1200, true, false, 48.62380330546931],
    [1300, 1500, true, false, 39.50684018569381],
    [1600, 1400, false, false, -30.389877065918313],
    [1800, 1790, true, false, 15.539610106688041],
    [740.1234, 812.5, true, true, 60.267732431077235],
    [1249.9999, 1250, true, false, 32.00000921034037],
    [1250, 1249.9999, false, false, -26.000007483401554],
  ];
  for (const [myElo, opponentElo, won, placement, expected] of vectors) {
    assert.equal(eloDelta(myElo, opponentElo, won, placement), expected, `${String(myElo)} vs ${String(opponentElo)}`);
  }
});

test("K is 100 in placement, then by the rating before the match", () => {
  assert.equal(kFactor(2400, true), 100);
  assert.equal(kFactor(500, false), 64);
  assert.equal(kFactor(1249.9999, false), 64);
  assert.equal(kFactor(1250, false), 52);
  assert.equal(kFactor(1549.9999, false), 52);
  assert.equal(kFactor(1550, false), 40);
  assert.equal(kFactor(1749.9999, false), 40);
  assert.equal(kFactor(1750, false), 32);
  assert.equal(kFactor(3000, false), 32);
});

test("the rank is the highest active rank the rating reaches, at least 1", () => {
  assert.equal(rankForElo(500, THRESHOLDS), 1);
  assert.equal(rankForElo(569.9999, THRESHOLDS), 1);
  assert.equal(rankForElo(570, THRESHOLDS), 2);
  assert.equal(rankForElo(1724.9999, THRESHOLDS), 15);
  assert.equal(rankForElo(2015, THRESHOLDS), 19);
  assert.equal(rankForElo(9000, THRESHOLDS), 19);
  assert.equal(rankForElo(100, THRESHOLDS), 1);
  const inactiveTop = THRESHOLDS.map((row) => (row.rankNumber === 19 ? { ...row, isActive: false } : row));
  assert.equal(rankForElo(2100, inactiveTop), 18);
});

test("the default rating is rank 0's minimum and must exist", () => {
  assert.equal(defaultRating(THRESHOLDS), 500);
  assert.throws(() => defaultRating(THRESHOLDS.filter((row) => row.rankNumber !== 0)), /no rank 0/);
});

test("a first placement match between new players: +50 for the winner, the loser stays on the floor", () => {
  const [winner, loser] = rateOneVOne(newPlayerRating(500), newPlayerRating(500), true, THRESHOLDS);
  assert.deepEqual(winner, {
    won: true,
    eloBefore: 500,
    eloAfter: 550,
    eloDelta: 50,
    rankBefore: 0,
    rankAfter: 0,
    placementBefore: 0,
    placementAfter: 1,
    placementCompleteAfter: false,
    peakEloAfter: 550,
    peakRankAfter: 0,
  });
  assert.equal(loser.eloAfter, 500);
  assert.equal(loser.eloDelta, 0, "the stored delta is the one after the floor");
  assert.equal(loser.placementAfter, 1);
  assert.equal(loser.peakEloAfter, 500);
});

test("the fifth match completes placement at placement K and sets the rank", () => {
  const fourth: PlayerRating = { ...newPlayerRating(500), elo: 760, placementPlayed: 4, peakElo: 790 };
  const result = ratePlayer(fourth, 700, true, THRESHOLDS);
  assert.equal(result.eloAfter, 760 + eloDelta(760, 700, true, true));
  assert.equal(result.eloDelta, result.eloAfter - 760, "futbot stores after minus before");
  assert.equal(result.placementAfter, 5);
  assert.equal(result.placementCompleteAfter, true);
  assert.equal(result.rankAfter, rankForElo(result.eloAfter, THRESHOLDS));
  assert.ok(result.eloAfter > 790);
  assert.equal(result.peakRankAfter, result.rankAfter);
});

test("a new peak during placement keeps peak rank 0", () => {
  const second: PlayerRating = { ...newPlayerRating(500), elo: 550, placementPlayed: 1, peakElo: 550 };
  const result = ratePlayer(second, 500, true, THRESHOLDS);
  assert.ok(result.peakEloAfter > 550);
  assert.equal(result.peakRankAfter, 0);
});

test("placed players count no further placement and keep their peak below it", () => {
  const veteran: PlayerRating = { ...placed(1200, 1400), placementPlayed: 254 };
  const result = ratePlayer(veteran, 1180, false, THRESHOLDS);
  assert.equal(result.placementBefore, 254);
  assert.equal(result.placementAfter, 254);
  assert.equal(result.eloAfter, 1200 + eloDelta(1200, 1180, false, false));
  assert.equal(result.eloDelta, result.eloAfter - 1200);
  assert.equal(result.rankAfter, rankForElo(result.eloAfter, THRESHOLDS));
  assert.equal(result.peakEloAfter, 1400);
  assert.equal(result.peakRankAfter, veteran.peakRankNumber);
});

test("the placement counter stops at five", () => {
  assert.equal(nextPlacementPlayed(0), 1);
  assert.equal(nextPlacementPlayed(4), 5);
  assert.equal(nextPlacementPlayed(5), 5);
  assert.equal(nextPlacementPlayed(254), 254);
});

test("placement from Chill 2026 starts at 1000 in every game and mode; older seasons at the default", () => {
  assert.equal(placementRulesFor(4), CURRENT_PLACEMENT);
  assert.equal(placementRulesFor(5), CURRENT_PLACEMENT);
  assert.equal(placementRulesFor(3), STANDARD_PLACEMENT, "older seasons keep the rules they were rated with");
  assert.equal(startRating(CURRENT_PLACEMENT, THRESHOLDS), 1000);
  assert.equal(startRating(STANDARD_PLACEMENT, THRESHOLDS), 500);
});

/** The current placement with the K bands of every game but MSC. */
const CURRENT: RatingRules = { ...CURRENT_PLACEMENT, placedK: STANDARD_PLACED_K };

test("placement K falls from 200 to 100 over the five placement matches", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(CURRENT_PLACEMENT.k), [200, 175, 150, 125, 100]);
  const first = ratePlayer(newPlayerRating(1000), 1000, true, THRESHOLDS, CURRENT);
  assert.equal(first.eloAfter, 1100);
  const placed = ratePlayer(placed1000(), 1000, true, THRESHOLDS, CURRENT);
  assert.equal(placed.eloAfter, 1000 + eloDelta(1000, 1000, true, false), "placed players use the normal K bands");
});

function placed1000(): PlayerRating {
  return { ...newPlayerRating(1000), rankNumber: 7, placementPlayed: 5, placementComplete: true };
}

function placement(results: readonly boolean[], opponentElo: number): PlayerRating {
  let rating = newPlayerRating(1000);
  for (const won of results) {
    const result = ratePlayer(rating, opponentElo, won, THRESHOLDS, CURRENT);
    rating = {
      elo: result.eloAfter,
      rankNumber: result.rankAfter,
      placementPlayed: result.placementAfter,
      placementComplete: result.placementCompleteAfter,
      peakElo: result.peakEloAfter,
      peakRankNumber: result.peakRankAfter,
    };
  }
  return rating;
}

test("placement against equal opponents: 5/5 Platinum I, 0/5 Silver I", () => {
  const perfect = placement([true, true, true, true, true], 1000);
  assert.equal(Math.round(perfect.elo), 1255);
  assert.equal(perfect.rankNumber, 10);
  assert.equal(perfect.placementComplete, true);
  const winless = placement([false, false, false, false, false], 1000);
  assert.equal(Math.round(winless.elo), 745);
  assert.equal(winless.rankNumber, 4);
});

test("placement never lifts a rating above 1500, also against the strongest opponents", () => {
  const perfect = placement([true, true, true, true, true], 2400);
  assert.equal(perfect.elo, 1500);
  assert.equal(perfect.rankNumber, 13, "Diamond I at most");
  const aboveCap: PlayerRating = { ...newPlayerRating(1000), elo: 1600, peakElo: 1600, placementPlayed: 2 };
  assert.equal(ratePlayer(aboveCap, 1600, true, THRESHOLDS, CURRENT).eloAfter, 1600);
  assert.ok(ratePlayer(aboveCap, 1600, false, THRESHOLDS, CURRENT).eloAfter < 1600);
  const placedHigh = { ...placed1000(), elo: 1490, peakElo: 1490 };
  assert.ok(ratePlayer(placedHigh, 1490, true, THRESHOLDS, CURRENT).eloAfter > 1500, "no cap after placement");
});

test("rateTeams rates every player against the other team's average before the match, in the given order", () => {
  const player = (playerId: number, teamNumber: number, elo: number) => ({
    playerId,
    teamNumber,
    rating: { ...newPlayerRating(elo), placementPlayed: 5, placementComplete: true, rankNumber: 7, peakRankNumber: 7 },
  });
  const [a, b, c, d] = [player(1, 1, 900), player(2, 1, 1300), player(3, 2, 1000), player(4, 2, 1100)];
  const players = [a, b, c, d];
  const results = rateTeams(players, 2, THRESHOLDS);
  assert.deepEqual(
    results.map((result) => result.eloAfter),
    [
      ratePlayer(a.rating, 1050, false, THRESHOLDS).eloAfter,
      ratePlayer(b.rating, 1050, false, THRESHOLDS).eloAfter,
      ratePlayer(c.rating, 1100, true, THRESHOLDS).eloAfter,
      ratePlayer(d.rating, 1100, true, THRESHOLDS).eloAfter,
    ],
  );
  assert.throws(() => rateTeams(players.slice(0, 2), 1, THRESHOLDS), /no team 2 players/);
});

test("MSC matches of placed players move less since 2026-12-08, 09:00 UTC; older ones and other games keep their K", () => {
  const before = new Date(MSC_PLACED_K_FROM.getTime() - 1);
  assert.equal(MSC_PLACED_K_FROM.toISOString(), "2026-12-08T09:00:00.000Z");
  const elos = [500, 1249.9999, 1250, 1549.9999, 1550, 1749.9999, 1750, 3000];
  const kOf = (gameId: number, completedAt: Date) => elos.map((elo) => placedKFor(gameId, completedAt)(elo));
  assert.deepEqual(kOf(MSC_GAME_ID, MSC_PLACED_K_FROM), [40, 40, 36, 36, 32, 32, 24, 24]);
  const standard = [64, 64, 52, 52, 40, 40, 32, 32];
  assert.deepEqual(kOf(MSC_GAME_ID, before), standard, "an older MSC match");
  assert.deepEqual(kOf(2, MSC_PLACED_K_FROM), standard, "SMS");
  assert.deepEqual(kOf(3, MSC_PLACED_K_FROM), standard, "MSBL");

  const rules = ratingRulesFor({ seasonId: 4, gameId: MSC_GAME_ID }, MSC_PLACED_K_FROM);
  const win = (elo: number, opponent: number) =>
    Math.round(ratePlayer(placed(elo), opponent, true, THRESHOLDS, rules).eloDelta);
  assert.deepEqual([win(1000, 1000), win(1300, 1300), win(1600, 1600), win(1800, 1800)], [20, 18, 16, 12]);
  assert.deepEqual([win(1000, 1200), win(1000, 800)], [30, 10], "a stronger and a weaker opponent");
  // Placement stays as it is in every game.
  assert.equal(ratePlayer(newPlayerRating(1000), 1000, true, THRESHOLDS, rules).eloAfter, 1100);
  assert.equal(rules.cap, 1500);
});
