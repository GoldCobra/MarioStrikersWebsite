// The WHR math against futbot's own numbers (futbot-whr-vectors.json, recorded from futbot's computeWholeHistoryRatings
// and diffWhrState before its copy was removed, docs/adr/0020): the same iterations and convergence, every player-day
// rating to the last bit, and the same diff against a stored history.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildRebuildState, computeWholeHistoryRatings, diffWhrState, hasWhrChanges } from "./math.ts";

interface WhrVectors {
  readonly cases: {
    readonly matches: [number, number, number, number, number][];
    readonly iterations: number;
    readonly converged: boolean;
    readonly maxStepElo: number;
    readonly matchCount: number;
    readonly gameCount: number;
    readonly players: [number, [number, number][]][];
    readonly existingHistory: [number, number, number][];
    readonly existingRatings: [number, number][];
    readonly diff: unknown;
  }[];
}

const vectors = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "futbot-whr-vectors.json"), "utf8"),
) as WhrVectors;

test("the WHR vectors are there", () => {
  assert.ok(vectors.cases.length >= 2);
});

for (const [index, vector] of vectors.cases.entries()) {
  const matches = vector.matches.map(([player1, player2, p1Wins, p1Losses, day]) => ({
    player1,
    player2,
    p1Wins,
    p1Losses,
    day,
  }));

  test(`WHR case ${String(index)}: futbot's ratings, to the last bit`, () => {
    const computed = computeWholeHistoryRatings(matches);
    assert.equal(computed.iterations, vector.iterations);
    assert.equal(computed.converged, vector.converged);
    assert.equal(computed.maxStepElo, vector.maxStepElo);
    assert.equal(computed.matchCount, vector.matchCount);
    assert.equal(computed.gameCount, vector.gameCount);
    // The player order is futbot's Map order, which the diff and the writes follow.
    assert.deepEqual(
      [...computed.players.entries()].map(([playerId, days]) => [
        playerId,
        days.map((day) => [day.day, day.ratingElo]),
      ]),
      vector.players,
    );
  });

  test(`WHR case ${String(index)}: futbot's diff against the stored history`, () => {
    const computed = computeWholeHistoryRatings(matches);
    const diff = diffWhrState({
      computed: computed.players,
      existingHistory: vector.existingHistory.map(([playerId, day, ratingElo]) => ({ playerId, day, ratingElo })),
      existingRatings: vector.existingRatings.map(([playerId, ratingElo]) => ({ playerId, ratingElo })),
    });
    assert.equal(JSON.stringify(diff), JSON.stringify(vector.diff));
  });
}

test("an unchanged history needs no write; a rebuild rates every stored and computed player", () => {
  const computed = computeWholeHistoryRatings([
    { player1: 1, player2: 2, p1Wins: 2, p1Losses: 1, day: 9000 },
    { player1: 2, player2: 3, p1Wins: 0, p1Losses: 2, day: 9001 },
  ]);
  const history = [...computed.players].flatMap(([playerId, days]) =>
    days.map(({ day, ratingElo }) => ({ playerId, day, ratingElo })),
  );
  const ratings = [...computed.players].map(([playerId, days]) => ({
    playerId,
    ratingElo: days.at(-1)?.ratingElo ?? 0,
  }));
  assert.equal(
    hasWhrChanges(diffWhrState({ computed: computed.players, existingHistory: history, existingRatings: ratings })),
    false,
  );

  const rebuild = buildRebuildState({ computed: computed.players, existingRatings: [{ playerId: 9, ratingElo: 50 }] });
  assert.equal(rebuild.history.length, history.length);
  // A stored player without a result goes to 0; every computed player gets its last day's rating.
  assert.deepEqual(rebuild.ratings[0], { playerId: 9, ratingElo: 0 });
  assert.deepEqual(rebuild.ratings.slice(1), ratings);
});

test("results the history cannot use are skipped, as futbot skipped them", () => {
  const computed = computeWholeHistoryRatings([
    { player1: 1, player2: 1, p1Wins: 1, p1Losses: 0, day: 9000 },
    { player1: 1, player2: 2, p1Wins: 0, p1Losses: 0, day: 9000 },
    { player1: 1, player2: 2, p1Wins: -1, p1Losses: 2, day: 9000 },
  ]);
  assert.equal(computed.matchCount, 0);
  assert.equal(computed.players.size, 0);
  assert.equal(computed.converged, true);
});
