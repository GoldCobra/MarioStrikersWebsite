import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { CompetitiveLockBusyError } from "./errors.ts";
import { completeMatchInTransaction, type MatchResult } from "./match-rating.ts";
import { MSC_PLACED_K_FROM, newPlayerRating, rateTeams, type PlayerRating } from "./rating.ts";

const THRESHOLDS = [
  { rank_number: 0, min_elo: 500, tier: "Unranked" },
  { rank_number: 1, min_elo: 500, tier: "Bronze" },
  { rank_number: 4, min_elo: 715, tier: "Silver" },
  { rank_number: 7, min_elo: 945, tier: "Gold" },
  { rank_number: 8, min_elo: 1025, tier: "Gold" },
  { rank_number: 10, min_elo: 1190, tier: "Platinum" },
];
const LADDER = THRESHOLDS.map((row) => ({ rankNumber: row.rank_number, minElo: row.min_elo, isActive: true }));

const RESULT: MatchResult = { winnerTeamNumber: 1, team1Score: 3, team2Score: 1, homeTeamNumber: 2, awayTeamNumber: 1 };

interface Scenario {
  readonly seasonLock?: number;
  readonly partitionLock?: number;
  readonly match?: Record<string, unknown> | null;
  readonly participants?: readonly {
    participant_id: number;
    player_id: number;
    discord_id: string;
    team_number: number;
  }[];
  readonly existing?: readonly Record<string, unknown>[];
  readonly ratings?: readonly Record<string, unknown>[];
  readonly progress?: readonly Record<string, unknown>[];
}

const MATCH = {
  id: 900,
  season_id: 4,
  season_name: "Chill Season 2026",
  lifecycle_status: "active",
  game_id: 2,
  game_code: "SMS",
  mode: "1v1",
  match_number: 77,
  status: "active",
};

const PARTICIPANTS = [
  { participant_id: 71, player_id: 22, discord_id: "222222222222222222", team_number: 1 },
  { participant_id: 72, player_id: 11, discord_id: "111111111111111111", team_number: 2 },
];

function rating(playerId: number, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: playerId * 10,
    player_id: playerId,
    elo: 1000,
    rank_number: 7,
    placement_played: 5,
    placement_complete: true,
    peak_elo: 1000,
    peak_rank_number: 7,
    ...overrides,
  };
}

function database(scenario: Scenario) {
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text, values } = statement;
    if (text.includes("sp_getapplock")) {
      const season = values.includes("competitive-season-transition");
      return [{ lock_result: season ? (scenario.seasonLock ?? 0) : (scenario.partitionLock ?? 0) }];
    }
    if (text.includes("FROM rocci121_toby.RatedMatch rated WITH (UPDLOCK, HOLDLOCK)")) {
      return {
        sets: [
          scenario.match === null ? [] : [scenario.match ?? MATCH],
          scenario.participants ?? PARTICIPANTS,
          scenario.existing ?? [],
        ],
      };
    }
    if (text.includes("FROM rocci121_toby.CompetitiveRankThreshold")) return THRESHOLDS;
    if (text.includes("FROM rocci121_toby.CompetitivePlayerRating rating WITH (UPDLOCK, HOLDLOCK)")) {
      return scenario.ratings ?? [rating(11), rating(22)];
    }
    if (text.includes("FROM rocci121_toby.CompetitiveSeasonRewardProgress progress WITH (UPDLOCK, HOLDLOCK)")) {
      return scenario.progress ?? [];
    }
    return { affected: [1] };
  });
}

const writes = (statements: readonly RecordedStatement[]) =>
  statements.filter(
    (statement) => /\b(INSERT|UPDATE|DELETE)\b/.test(statement.text) && !statement.text.includes("sp_getapplock"),
  );

function toRating(row: ReturnType<typeof rating>): PlayerRating {
  return {
    elo: row.elo,
    rankNumber: row.rank_number,
    placementPlayed: row.placement_played,
    placementComplete: row.placement_complete,
    peakElo: row.peak_elo,
    peakRankNumber: row.peak_rank_number,
  };
}

test("a queue match is rated in the lock order, its rows written as futbot wrote them", async () => {
  const loser = rating(11, { elo: 1100 });
  const winner = rating(22, { elo: 980 });
  const db = database({ ratings: [loser, winner] });
  const outcome = await completeMatchInTransaction(db, 900, RESULT);
  if (outcome.status !== "rated") throw new Error(`expected rated, got ${outcome.status}`);
  const texts = db.statements.map((statement) => statement.text);
  const order = [
    texts.findIndex((text) => text.includes("sp_getapplock") && !text.includes("CompetitivePlayerRating")),
    texts.findIndex((text) => text.includes("RatedMatch rated WITH (UPDLOCK, HOLDLOCK)")),
    texts.findIndex((text, index) => index > 1 && text.includes("sp_getapplock")),
    texts.findIndex((text) => text.includes("INSERT INTO rocci121_toby.CompetitiveRatingChange")),
    texts.findIndex((text) => text.includes("UPDATE rocci121_toby.CompetitivePlayerRating")),
    texts.findIndex((text) => text.includes("UPDATE rocci121_toby.RatedMatch")),
  ];
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    "season lock, match row, partition lock, changes, ratings, match",
  );
  assert.ok(order.every((index) => index >= 0));
  const partitionLock = db.statements.find((statement, index) => index > 1 && statement.text.includes("sp_getapplock"));
  assert.ok(partitionLock?.values.includes("competitive-rating-rebuild:4:2:1v1"));
  assert.ok(partitionLock?.values.includes("Shared"));

  // Participant order: player 22 (team 1, the winner), then player 11.
  const expected = rateTeams(
    [
      { playerId: 22, teamNumber: 1, rating: toRating(winner) },
      { playerId: 11, teamNumber: 2, rating: toRating(loser) },
    ],
    1,
    LADDER,
  );
  const updates = db.statements.filter((statement) =>
    statement.text.includes("UPDATE rocci121_toby.CompetitivePlayerRating"),
  );
  assert.equal(updates.length, 2, "one statement per player");
  assert.equal(updates[0]?.values[0], expected[0]?.eloAfter);
  assert.equal(updates[1]?.values[0], expected[1]?.eloAfter);
  assert.ok(updates.every((statement) => statement.text.includes("UpdatedAtUtc = SYSUTCDATETIME()")));
  const match = db.statements.find((statement) => statement.text.includes("UPDATE rocci121_toby.RatedMatch"));
  assert.ok(match?.text.includes("CompletedAtUtc = SYSUTCDATETIME()"));
  assert.deepEqual(match?.values, [3, 1, 2, 1, 1, 900]);
  assert.deepEqual(
    outcome.changes.map((change) => [change.playerId, change.discordId, change.outcome, change.eloAfter]),
    [
      [22, "222222222222222222", "win", expected[0]?.eloAfter],
      [11, "111111111111111111", "loss", expected[1]?.eloAfter],
    ],
  );
  assert.equal(outcome.match.seasonName, "Chill Season 2026");
});

test("a placed player's match moves by the K of its game and time", async () => {
  const before = new Date(MSC_PLACED_K_FROM.getTime() - 1);
  const msc = { ...MATCH, game_id: 1, game_code: "MSC" };
  for (const [match, completedAt, delta] of [
    [msc, before, 32],
    [msc, MSC_PLACED_K_FROM, 20],
    [MATCH, MSC_PLACED_K_FROM, 32],
  ] as const) {
    const db = database({ match, ratings: [rating(11), rating(22)] });
    const outcome = await completeMatchInTransaction(db, 900, RESULT, completedAt);
    assert.ok(outcome.status === "rated");
    assert.deepEqual(
      outcome.changes.map((change) => change.eloDelta),
      [delta, -delta],
      `${match.game_code} ${completedAt.toISOString()}`,
    );
  }
});

test("a new player's rating row starts at the season's start: 1000 in every game from season 4, 500 before", async () => {
  for (const [match, start] of [
    [MATCH, 1000],
    [{ ...MATCH, game_id: 1, game_code: "MSC" }, 1000],
    [{ ...MATCH, game_id: 3, game_code: "MSBL", mode: "2v2" }, 1000],
    [{ ...MATCH, season_id: 3 }, 500],
    [{ ...MATCH, game_id: 1, game_code: "MSC", season_id: 3 }, 500],
  ] as const) {
    const db = database({ match, ratings: [rating(11, newRatingRow(start)), rating(22, newRatingRow(start))] });
    await completeMatchInTransaction(db, 900, RESULT);
    const ensure = db.statements.find((statement) =>
      statement.text.includes("INSERT INTO rocci121_toby.CompetitivePlayerRating"),
    );
    assert.ok(ensure?.values.includes(start), `${match.game_code} season ${String(match.season_id)}`);
  }
});

function newRatingRow(start: number) {
  const fresh = newPlayerRating(start);
  return {
    elo: fresh.elo,
    rank_number: 0,
    placement_played: 0,
    placement_complete: false,
    peak_elo: fresh.peakElo,
    peak_rank_number: 0,
  };
}

test("a match rated before answers its stored changes and writes nothing; partial rows are refused", async () => {
  const stored = PARTICIPANTS.map((participant) => ({
    PlayerId: participant.player_id,
    DiscordId: participant.discord_id,
    TeamNumber: participant.team_number,
    Outcome: participant.team_number === 1 ? "win" : "loss",
    EloBefore: 1000,
    EloAfter: participant.team_number === 1 ? 1032 : 968,
    EloDelta: participant.team_number === 1 ? 32 : -32,
    RankBefore: 7,
    RankAfter: 7,
    PlacementBefore: 5,
    PlacementAfter: 5,
  }));
  const db = database({ existing: stored, match: { ...MATCH, status: "completed" } });
  const outcome = await completeMatchInTransaction(db, 900, RESULT);
  if (outcome.status !== "already_rated") throw new Error(`expected already_rated, got ${outcome.status}`);
  assert.deepEqual(writes(db.statements), []);
  {
    assert.deepEqual(outcome.changes[0], {
      ratedMatchId: 900,
      playerId: 22,
      discordId: "222222222222222222",
      teamNumber: 1,
      outcome: "win",
      eloBefore: 1000,
      eloAfter: 1032,
      eloDelta: 32,
      rankBefore: 7,
      rankAfter: 7,
      placementBefore: 5,
      placementAfter: 5,
      placementComplete: true,
      placementGamesLeft: 0,
    });
  }
  await assert.rejects(completeMatchInTransaction(database({ existing: stored.slice(0, 1) }), 900, RESULT), /Partial/);
});

test("a cancelled match, a closed season, a missing match, no participants or another season are never rated", async () => {
  for (const [scenario, status, result] of [
    [{ match: { ...MATCH, status: "cancelled" } }, "cancelled", RESULT],
    [{ match: { ...MATCH, lifecycle_status: "completed" } }, "season_closed", RESULT],
    [{ match: null }, "not_found", RESULT],
    [{ participants: [] }, "not_ready", RESULT],
    [{}, "season_mismatch", { ...RESULT, seasonId: 3 }],
  ] as const) {
    const db = database(scenario);
    const outcome = await completeMatchInTransaction(db, 900, result);
    assert.equal(outcome.status, status);
    assert.deepEqual(writes(db.statements), [], status);
  }
});

test("a lock a season step or a rollback holds answers busy before anything is read or written", async () => {
  const season = database({ seasonLock: -1 });
  await assert.rejects(completeMatchInTransaction(season, 900, RESULT), CompetitiveLockBusyError);
  assert.equal(season.statements.length, 1);
  const partition = database({ partitionLock: -1 });
  await assert.rejects(completeMatchInTransaction(partition, 900, RESULT), CompetitiveLockBusyError);
  assert.deepEqual(writes(partition.statements), []);
});

test("a 2v2 match rates each player against the other team's average; four rating rows", async () => {
  const participants = [
    { participant_id: 81, player_id: 1, discord_id: "100000000000000001", team_number: 1 },
    { participant_id: 82, player_id: 2, discord_id: "100000000000000002", team_number: 1 },
    { participant_id: 83, player_id: 3, discord_id: "100000000000000003", team_number: 2 },
    { participant_id: 84, player_id: 4, discord_id: "100000000000000004", team_number: 2 },
  ];
  const ratings = [
    rating(1, { elo: 900 }),
    rating(2, { elo: 1300 }),
    rating(3, { elo: 1000 }),
    rating(4, { elo: 1100 }),
  ];
  const db = database({ match: { ...MATCH, game_id: 3, game_code: "MSBL", mode: "2v2" }, participants, ratings });
  const outcome = await completeMatchInTransaction(db, 900, { ...RESULT, winnerTeamNumber: 2 });
  assert.equal(outcome.status, "rated");
  const expected = rateTeams(
    ratings.map((row, index) => ({ playerId: row.player_id, teamNumber: index < 2 ? 1 : 2, rating: toRating(row) })),
    2,
    LADDER,
  );
  const updates = db.statements.filter((statement) =>
    statement.text.includes("UPDATE rocci121_toby.CompetitivePlayerRating"),
  );
  assert.deepEqual(
    updates.map((statement) => statement.values[0]),
    expected.map((result) => result.eloAfter),
  );
});

test("a player whose placement completes gets a reward row; a placed winner's existing row advances", async () => {
  const ratings = [
    rating(11, { placement_played: 4, placement_complete: false, rank_number: 0 }),
    rating(22, { elo: 1000 }),
  ];
  const progress = [
    {
      player_id: 22,
      highest_earned_tier: null,
      highest_earned_tier_order: 0,
      current_target_tier: "Bronze",
      current_target_tier_order: 1,
      current_target_wins: 2,
      required_wins: 5,
    },
  ];
  const db = database({ ratings, progress });
  await completeMatchInTransaction(db, 900, RESULT);
  const rewards = db.statements.find(
    (statement) =>
      statement.text.includes("CompetitiveSeasonRewardProgress (") ||
      statement.text.includes("UPDATE rocci121_toby.CompetitiveSeasonRewardProgress"),
  );
  assert.ok(rewards, "the reward writes");
  assert.ok(
    rewards.text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonRewardProgress"),
    "player 11 completes placement",
  );
  assert.ok(
    rewards.text.includes("UPDATE rocci121_toby.CompetitiveSeasonRewardProgress"),
    "player 22 wins as a placed player",
  );
  assert.ok(rewards.values.includes(3), "the winner's third win toward Bronze");
});
