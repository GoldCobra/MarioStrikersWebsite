import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { silentLogger } from "../../lib/logger.ts";
import { MSC_PLACED_K_FROM } from "./rating.ts";
import {
  CompetitiveLockBusyError,
  PROFILE_GRACE_MS,
  partitionLockResource,
  rateRechargedReport,
  rechargedMatchCode,
} from "./repository.ts";

const NOW = Date.parse("2026-12-04T18:00:00Z");
const SETTINGS = { guildId: "268737069939949569", now: () => NOW, log: silentLogger };

const REPORT = {
  id: 77,
  player1_discord_id: "195905866527014912",
  player1_score: 1,
  player2_discord_id: "329703291980087296",
  player2_score: 0,
  played_at: new Date("2026-12-04T17:59:00Z"),
  received_at: new Date("2026-12-04T17:59:30Z"),
  status: "pending",
};

const THRESHOLDS = [
  { rank_number: 0, min_elo: 500, tier: "Unranked" },
  { rank_number: 1, min_elo: 500, tier: "Bronze" },
  { rank_number: 7, min_elo: 945, tier: "Gold" },
  { rank_number: 8, min_elo: 1025, tier: "Gold" },
  { rank_number: 9, min_elo: 1105, tier: "Gold" },
  { rank_number: 10, min_elo: 1190, tier: "Platinum" },
];

function rating(playerId: number, overrides: Record<string, unknown> = {}) {
  return {
    id: playerId * 10,
    player_id: playerId,
    elo: 1000,
    rank_number: 0,
    placement_played: 0,
    placement_complete: false,
    peak_elo: 1000,
    peak_rank_number: 0,
    ...overrides,
  };
}

interface Scenario {
  lock?: number;
  partitionLock?: number;
  report?: Record<string, unknown> | null;
  players?: { player_id: number; discord_id: string }[];
  season?: { season_id: number; lifecycle_status: string } | null;
  existing?: { rated_match_id: number; status: string; season_id: number } | null;
  ratings?: Record<string, unknown>[];
  progress?: Record<string, unknown>[];
  closed?: number;
  mirror?: "ok" | "fails";
}

const PLAYERS = [
  { player_id: 12, discord_id: REPORT.player1_discord_id },
  { player_id: 5, discord_id: REPORT.player2_discord_id },
];

function database(scenario: Scenario = {}) {
  return createFakeDatabase(({ text }: RecordedStatement) => {
    if (text.includes("ExternalMatchReport report WITH (UPDLOCK)")) {
      return {
        sets: [[{ lock_result: scenario.lock ?? 0 }], scenario.report === null ? [] : [scenario.report ?? REPORT]],
      };
    }
    if (text.includes("FROM dbo.Player player")) {
      return {
        sets: [
          scenario.players ?? PLAYERS,
          scenario.season === null ? [] : [scenario.season ?? { season_id: 4, lifecycle_status: "active" }],
          scenario.existing ? [scenario.existing] : [],
          THRESHOLDS,
          [{ code: "MSC" }],
        ],
      };
    }
    if (text.includes("CompetitiveMatchSequence WITH (UPDLOCK, HOLDLOCK)")) {
      return {
        sets: [
          [{ lock_result: scenario.partitionLock ?? 0 }],
          [{ match_number: 41, season_match_number: 7 }],
          scenario.ratings ?? [rating(5), rating(12)],
        ],
      };
    }
    if (text.includes("INSERT INTO rocci121_toby.RatedMatch")) {
      return { sets: [[{ rated_match_id: 900 }], scenario.progress ?? []] };
    }
    if (text.includes("SELECT @@ROWCOUNT AS closed")) return { sets: [[{ closed: scenario.closed ?? 1 }]] };
    if (text.includes("INSERT INTO dbo.Match")) {
      if (scenario.mirror === "fails") throw new Error("Trigger failed.");
      return { sets: [[{ mirrored: true }]] };
    }
    if (text.includes("UPDATE rocci121_toby.ExternalMatchReport")) return { affected: [1] };
    throw new Error(`Unexpected statement: ${text.slice(0, 120)}`);
  });
}

test("a pending report is rated in one transaction, then its legacy mirror in a second one", async () => {
  const db = database();
  const attempt = await rateRechargedReport(db, 77, SETTINGS);
  assert.deepEqual(attempt, { status: "rated", ratedMatchId: 900 });
  assert.deepEqual(db.transactions, ["begin", "commit", "begin", "commit"]);
  assert.equal(db.statements.length, 6);
  const [lock, context, partition, match, finish, mirror] = db.statements as [
    RecordedStatement,
    RecordedStatement,
    RecordedStatement,
    RecordedStatement,
    RecordedStatement,
    RecordedStatement,
  ];
  assert.match(lock.text, /@LockMode = 'Shared'/);
  assert.ok(lock.values.includes("competitive-season-transition"));
  assert.ok(lock.values.includes(3000), "the app locks wait 3 s at most");
  assert.ok(context.values.includes(rechargedMatchCode(77)));
  assert.doesNotMatch(context.text, /RatedMatch rated WITH/, "the match code lookup takes no range lock");
  assert.match(partition.text, /CompetitiveMatchSequence WITH \(UPDLOCK, HOLDLOCK\)/);
  assert.match(partition.text, /CompetitiveSeasonMatchSequence WITH \(UPDLOCK, HOLDLOCK\)/);
  assert.ok(partition.values.includes(partitionLockResource(4)));
  assert.equal(partitionLockResource(4), "competitive-rating-rebuild:4:1:1v1");
  assert.ok(partition.values.includes(1000), "new MSC 1v1 rating rows start at 1000");
  // New players at 1000, MSC placement K 200: the winner gains 100, the loser loses 100.
  assert.ok(match.values.includes(1100));
  assert.ok(match.values.includes(900));
  assert.match(match.text, /'completed'/);
  const changeAt = match.text.indexOf("INSERT INTO rocci121_toby.CompetitiveRatingChange");
  const updateAt = match.text.indexOf("UPDATE rocci121_toby.CompetitivePlayerRating");
  const progressAt = match.text.indexOf("CompetitiveSeasonRewardProgress progress WITH (UPDLOCK, HOLDLOCK)");
  assert.ok(changeAt > 0 && changeAt < updateAt && updateAt < progressAt, "change rows, ratings, then progress locks");
  assert.match(finish.text, /CompetitiveRankRoleSync/);
  assert.match(finish.text, /SET Status = 'rated', RatedMatchId = @p\d+/);
  assert.doesNotMatch(
    finish.text,
    /INSERT INTO rocci121_toby\.CompetitiveSeasonRewardProgress/,
    "unplaced: no progress",
  );
  assert.match(mirror.text, /INSERT INTO rocci121_toby\.CompetitiveWhrSync/);
  const syncAt = mirror.text.indexOf("INSERT INTO rocci121_toby.CompetitiveWhrSync");
  assert.ok(syncAt < mirror.text.indexOf("INSERT INTO dbo.Match"), "the sync row comes first");
  assert.match(mirror.text, /'synced',\s+'pending_external_runner'/);
  assert.ok(mirror.values.includes("MSC 1v1 #41"));
  assert.ok(mirror.values.includes("Competitive Rated MSC 1v1 #41"));
  assert.ok(mirror.values.includes("1-0"));
});

test("a failed legacy mirror never undoes the rating; it is logged for futbot's tick to write", async () => {
  const warnings: string[] = [];
  const log = { ...silentLogger, warn: (_object: unknown, message?: string) => void warnings.push(message ?? "") };
  const db = database({ mirror: "fails" });
  assert.deepEqual(await rateRechargedReport(db, 77, { ...SETTINGS, log }), { status: "rated", ratedMatchId: 900 });
  // The fake database runs a transaction once; the real one tries a deadlocked mirror twice more.
  assert.deepEqual(db.transactions, ["begin", "commit", "begin", "rollback"]);
  assert.deepEqual(warnings, ["[recharged] Legacy mirror not written; futbot's tick writes it"]);
});

test("completing placement creates the reward progress; a placed player's counted win advances it", async () => {
  const placedWinner = rating(12, {
    elo: 1200,
    rank_number: 10,
    placement_played: 5,
    placement_complete: true,
    peak_elo: 1200,
    peak_rank_number: 10,
  });
  const finishingLoser = rating(5, { placement_played: 4 });
  const db = database({
    ratings: [finishingLoser, placedWinner],
    progress: [
      {
        player_id: 12,
        highest_earned_tier: null,
        highest_earned_tier_order: 0,
        current_target_tier: "Bronze",
        current_target_tier_order: 1,
        current_target_wins: 2,
        required_wins: 5,
      },
    ],
  });
  await rateRechargedReport(db, 77, SETTINGS);
  const finish = db.statements[4];
  assert.ok(finish);
  assert.match(finish.text, /UPDATE rocci121_toby\.CompetitiveSeasonRewardProgress/);
  assert.match(finish.text, /INSERT INTO rocci121_toby\.CompetitiveSeasonRewardProgress/);
  assert.ok(finish.values.includes(3), "the third counted win toward Bronze");
});

test("a placed player's RANKED match moves 20 instead of 32 since 2026-12-08, 09:00 UTC", async () => {
  const placed = { rank_number: 7, placement_played: 5, placement_complete: true };
  for (const [now, winner, loser] of [
    [MSC_PLACED_K_FROM.getTime() - 1, 1032, 968],
    [MSC_PLACED_K_FROM.getTime(), 1020, 980],
  ] as const) {
    const db = database({ ratings: [rating(5, placed), rating(12, placed)] });
    assert.equal((await rateRechargedReport(db, 77, { ...SETTINGS, now: () => now })).status, "rated");
    const write = db.statements.find((statement) => statement.text.includes("INSERT INTO rocci121_toby.RatedMatch"));
    assert.ok(write?.values.includes(winner) && write.values.includes(loser), String(winner));
  }
});

test("a report whose season has not been activated yet waits; nothing is written", async () => {
  const db = database({ season: { season_id: 5, lifecycle_status: "scheduled" } });
  assert.deepEqual(await rateRechargedReport(db, 77, SETTINGS), { status: "waiting", reason: "season_not_active_yet" });
  assert.equal(db.statements.length, 2);
  assert.deepEqual(db.transactions, ["begin", "commit"]);
});

test("a report outside an open season is rejected as season_closed", async () => {
  for (const season of [null, { season_id: 3, lifecycle_status: "completed" }]) {
    const db = database({ season });
    assert.deepEqual(await rateRechargedReport(db, 77, SETTINGS), { status: "rejected", reason: "season_closed" });
    assert.match(db.statements[2]?.text ?? "", /SET Status = 'rejected'/);
    assert.ok(db.statements[2]?.values.includes("season_closed"));
  }
});

test("a missing profile waits out the grace, then the report is rejected as player_not_found", async () => {
  const waiting = database({ players: [PLAYERS[0] as { player_id: number; discord_id: string }] });
  assert.deepEqual(await rateRechargedReport(waiting, 77, SETTINGS), { status: "waiting", reason: "profile_missing" });
  const late = database({
    players: [],
    report: { ...REPORT, received_at: new Date(NOW - PROFILE_GRACE_MS) },
  });
  assert.deepEqual(await rateRechargedReport(late, 77, SETTINGS), { status: "rejected", reason: "player_not_found" });
});

test("an earlier rating of the report is kept: rated, rolled back or cancelled", async () => {
  const rated = database({ existing: { rated_match_id: 600, status: "completed", season_id: 4 } });
  assert.deepEqual(await rateRechargedReport(rated, 77, SETTINGS), { status: "rated", ratedMatchId: 600 });
  assert.match(rated.statements[2]?.text ?? "", /SET Status = 'rated'/);
  assert.equal(rated.statements.length, 3, "no mirror for futbot's own rated match");
  const rolledBack = database({ existing: { rated_match_id: 601, status: "rolled_back", season_id: 4 } });
  assert.deepEqual(await rateRechargedReport(rolledBack, 77, SETTINGS), { status: "rated", ratedMatchId: 601 });
  const cancelled = database({ existing: { rated_match_id: 602, status: "cancelled", season_id: 4 } });
  assert.deepEqual(await rateRechargedReport(cancelled, 77, SETTINGS), { status: "rejected", reason: "season_closed" });
  const half = database({ existing: { rated_match_id: 603, status: "active", season_id: 4 } });
  assert.deepEqual(await rateRechargedReport(half, 77, SETTINGS), { status: "waiting", reason: "match_in_progress" });
});

test("a report that is no longer pending is left alone", async () => {
  const db = database({ report: { ...REPORT, status: "rated" } });
  assert.deepEqual(await rateRechargedReport(db, 77, SETTINGS), { status: "closed" });
  assert.equal(db.statements.length, 1);
  assert.deepEqual(await rateRechargedReport(database({ report: null }), 77, SETTINGS), { status: "closed" });
});

test("a lock futbot holds rolls back and says so", async () => {
  const season = database({ lock: -1 });
  await assert.rejects(rateRechargedReport(season, 77, SETTINGS), CompetitiveLockBusyError);
  assert.deepEqual(season.transactions, ["begin", "rollback"]);
  const partition = database({ partitionLock: -1 });
  await assert.rejects(rateRechargedReport(partition, 77, SETTINGS), CompetitiveLockBusyError);
  assert.equal(partition.statements.length, 3, "nothing is written");
});

test("a write that does not close the report rolls everything back", async () => {
  const db = database({ closed: 0 });
  await assert.rejects(rateRechargedReport(db, 77, SETTINGS), /not closed as rated/);
  assert.deepEqual(db.transactions, ["begin", "rollback"]);
});
