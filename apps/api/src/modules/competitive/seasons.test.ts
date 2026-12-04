import assert from "node:assert/strict";
import { test } from "node:test";
import mssql from "mssql";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import {
  SEASON_END_GRACE_MINUTES,
  activateDueSeason,
  beginDueSeasonEnding,
  finalizeDueEndingSeason,
  runDueSeasonSteps,
} from "./seasons.ts";

const THRESHOLDS = [
  { rank_number: 0, min_elo: 1000, tier: "Unranked" },
  { rank_number: 1, min_elo: 1000, tier: "Bronze" },
  { rank_number: 7, min_elo: 1200, tier: "Gold" },
];

const CANCELLED = [
  {
    Id: 501,
    MatchCode: "q-501",
    ModeCode: "1v1",
    MatchNumber: 40,
    SeasonMatchNumber: 12,
    ThreadId: "1500000000000000001",
    ThreadUrl: "https://discord.com/channels/1/501",
    GameType: "SMS",
  },
  {
    Id: 502,
    MatchCode: "q-502",
    ModeCode: "2v2",
    MatchNumber: 41,
    SeasonMatchNumber: 3,
    ThreadId: null,
    ThreadUrl: null,
    GameType: "MSBL",
  },
];

interface Scenario {
  due?: boolean;
  lock?: number;
  endingSeason?: object | null;
  finalizeSeason?: object | null;
  blocking?: boolean;
  nextSeason?: object | null;
  previousSeason?: object | null;
  cancelled?: readonly object[];
  rewardChanges?: readonly object[];
}

function database(scenario: Scenario = {}) {
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text } = statement;
    if (text.includes("sp_getapplock")) return [{ lock_result: scenario.lock ?? 0 }];
    if (text.includes("END AS due")) return [{ due: scenario.due === false ? 0 : 1 }];
    if (text.includes("SET LifecycleStatus = 'ending'")) return scenario.endingSeason ? [scenario.endingSeason] : [];
    if (text.includes("WHERE LifecycleStatus = 'ending' AND FinalizeAfterUtc <= SYSUTCDATETIME()")) {
      return scenario.finalizeSeason ? [scenario.finalizeSeason] : [];
    }
    if (text.includes("@CancelledMatches")) return scenario.cancelled ?? [];
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonSnapshot")) return { affected: [7] };
    if (text.includes("SELECT game.Id AS GameId, mode.Code AS ModeCode")) {
      return [
        { GameId: 2, ModeCode: "1v1" },
        { GameId: 3, ModeCode: "2v2" },
      ];
    }
    if (text.includes("FROM rocci121_toby.CompetitiveRankThreshold") && text.includes("ORDER BY RankNumber")) {
      return THRESHOLDS;
    }
    if (text.includes("crc.Outcome AS outcome")) return scenario.rewardChanges ?? [];
    if (text.includes("WHERE LifecycleStatus IN ('active','ending') OR IsActive = 1")) {
      return scenario.blocking ? [{ Id: 9 }] : [];
    }
    if (text.includes("WHERE LifecycleStatus = 'scheduled' AND IsCompleted = 0 AND StartDateUtc")) {
      return scenario.nextSeason ? [scenario.nextSeason] : [];
    }
    if (text.includes("WHERE LifecycleStatus = 'completed' AND IsCompleted = 1")) {
      return scenario.previousSeason ? [scenario.previousSeason] : [];
    }
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonAwardResult (")) return [{ id: 1 }];
    if (/WITH (ranked|candidates|teamAverages|winningPairs) AS/.test(text)) return [];
    return { affected: [1] };
  });
}

const events = (statements: readonly RecordedStatement[]) =>
  statements
    .filter((statement) => statement.text.includes("INSERT INTO rocci121_toby.CompetitiveDiscordEvent"))
    .map((statement) => ({
      kind: statement.values[0],
      seasonId: statement.values[1],
      ratedMatchId: statement.values[2],
      detail: typeof statement.values[3] === "string" ? (JSON.parse(statement.values[3]) as unknown) : null,
    }));

const indexOf = (statements: readonly RecordedStatement[], needle: string): number =>
  statements.findIndex((statement) => statement.text.includes(needle));

test("nothing due: one read and no transaction", async () => {
  const db = database({ due: false });
  const report = await runDueSeasonSteps(db);
  assert.deepEqual(report, { due: false, ended: null, finalized: null, activated: null, busy: [] });
  assert.equal(db.statements.length, 1);
  assert.deepEqual(db.transactions, []);
});

test("a due step runs all three steps in futbot's order, each in its own transaction under the exclusive lock", async () => {
  const db = database({ endingSeason: { Id: 3, DisplayName: "Chill" } });
  const report = await runDueSeasonSteps(db);
  assert.deepEqual(report.ended, { seasonId: 3, name: "Chill" });
  assert.equal(report.finalized, null);
  assert.equal(report.activated, null);
  assert.deepEqual(db.transactions, ["begin", "commit", "begin", "commit", "begin", "commit"]);
  const locks = db.statements.filter((statement) => statement.text.includes("sp_getapplock"));
  assert.equal(locks.length, 3);
  for (const lock of locks) assert.deepEqual(lock.values, ["competitive-season-transition", "Exclusive", 0]);
});

test("a step that finds the season transition lock taken waits for the next minute", async () => {
  const db = database({ lock: -1, endingSeason: { Id: 3, DisplayName: "Chill" } });
  const report = await runDueSeasonSteps(db);
  assert.deepEqual(report.busy, ["ending", "finalization", "activation"]);
  assert.equal(report.ended, null);
  assert.equal(indexOf(db.statements, "SET LifecycleStatus = 'ending'"), -1);
  assert.deepEqual(db.transactions, ["begin", "rollback", "begin", "rollback", "begin", "rollback"]);
});

test("ending: futbot's statement with the 60-minute grace period, and the season_ending event", async () => {
  const db = database({ endingSeason: { Id: 3, DisplayName: "Chill" } });
  assert.deepEqual(await beginDueSeasonEnding(db), { seasonId: 3, name: "Chill" });
  const update = db.statements[0];
  assert.ok(update);
  assert.ok(update.text.includes("FinalizeAfterUtc = COALESCE(FinalizeAfterUtc, DATEADD(minute, @p0, EndDateUtc))"));
  assert.ok(update.text.includes("FROM rocci121_toby.CompetitiveSeason WITH (UPDLOCK, HOLDLOCK)"));
  assert.ok(update.text.includes("ORDER BY EndDateUtc ASC, Id ASC"));
  assert.deepEqual(update.values, [SEASON_END_GRACE_MINUTES]);
  assert.equal(update.types?.[0], mssql.Int);
  assert.deepEqual(events(db.statements), [
    { kind: "season_ending", seasonId: 3, ratedMatchId: null, detail: { season: 3 } },
  ]);
});

test("ending: no active season past its end, nothing written", async () => {
  const db = database();
  assert.equal(await beginDueSeasonEnding(db), null);
  assert.deepEqual(events(db.statements), []);
});

test("finalization: cancel, snapshot, final rewards and awards per partition, completed, then the events", async () => {
  const db = database({
    finalizeSeason: { Id: 3, DisplayName: "Chill" },
    cancelled: CANCELLED,
    rewardChanges: [
      // A placed winner at Gold: five such wins earn the tier.
      ...[1, 2, 3, 4, 5].map((index) => ({
        rated_match_id: 100 + index,
        player_id: 11,
        outcome: "win",
        rank_after: 7,
        elo_after: 1200 + index,
        placement_before: 5,
        placement_after: 5,
      })),
    ],
  });
  const finalized = await finalizeDueEndingSeason(db);
  assert.ok(finalized);
  assert.equal(finalized.seasonId, 3);
  assert.equal(finalized.snapshotRows, 7);
  assert.deepEqual(
    finalized.partitions.map(({ gameId, mode }) => [gameId, mode]),
    [
      [2, "1v1"],
      [3, "2v2"],
    ],
  );

  const cancel = db.statements[indexOf(db.statements, "@CancelledMatches")];
  assert.ok(cancel);
  assert.ok(cancel.text.includes("FROM rocci121_toby.RatedMatch rm WITH (HOLDLOCK)"));
  assert.ok(cancel.text.includes("rm.Status IN ('creating','active')"));
  assert.ok(cancel.text.includes("CancelReason = 'season_end_cancelled'"));
  const snapshot = db.statements[indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitiveSeasonSnapshot")];
  assert.ok(snapshot?.text.includes("FROM rocci121_toby.CompetitivePlayerRating rating WITH (HOLDLOCK)"));

  // futbot's order: cancel, snapshot, partitions (rewards with earned tiers, then awards), completed, events.
  const order = [
    "@CancelledMatches",
    "INSERT INTO rocci121_toby.CompetitiveSeasonSnapshot",
    "SELECT game.Id AS GameId, mode.Code AS ModeCode",
    "DELETE FROM rocci121_toby.CompetitiveSeasonRewardEarned",
    "DELETE playerRows",
    "SET LifecycleStatus = 'completed'",
    "INSERT INTO rocci121_toby.CompetitiveDiscordEvent",
  ].map((needle) => indexOf(db.statements, needle));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  assert.ok(order.every((index) => index >= 0));

  const earned = db.statements.find((statement) =>
    statement.text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonRewardEarned"),
  );
  assert.ok(earned, "the earned Gold tier is written");
  assert.equal(finalized.partitions[0]?.earnedRowsInserted, 1);

  assert.deepEqual(events(db.statements), [
    {
      kind: "match_cancelled",
      seasonId: 3,
      ratedMatchId: 501,
      detail: {
        matchCode: "q-501",
        gameCode: "SMS",
        mode: "1v1",
        matchNumber: 40,
        seasonMatchNumber: 12,
        threadId: "1500000000000000001",
        threadUrl: "https://discord.com/channels/1/501",
      },
    },
    {
      kind: "match_cancelled",
      seasonId: 3,
      ratedMatchId: 502,
      detail: {
        matchCode: "q-502",
        gameCode: "MSBL",
        mode: "2v2",
        matchNumber: 41,
        seasonMatchNumber: 3,
        threadId: null,
        threadUrl: null,
      },
    },
    { kind: "season_finalized", seasonId: 3, ratedMatchId: null, detail: { season: 3, cancelledMatches: 2 } },
  ]);
});

test("finalization: no ending season past its grace period, nothing written", async () => {
  const db = database();
  assert.equal(await finalizeDueEndingSeason(db), null);
  assert.equal(db.statements.length, 1);
});

test("activation waits while a season is active or ending", async () => {
  const db = database({ blocking: true, nextSeason: { Id: 4, DisplayName: "Rise", SoftResetFactor: 0.7 } });
  assert.equal(await activateDueSeason(db), null);
  assert.equal(db.statements.length, 1);
});

test("activation carries the ladder over with the new season's factor, bound as futbot bound it", async () => {
  const db = database({
    nextSeason: { Id: 4, DisplayName: "Rise", SoftResetFactor: 0.7 },
    previousSeason: { Id: 3 },
  });
  assert.deepEqual(await activateDueSeason(db), { seasonId: 4, name: "Rise" });
  const carry = db.statements[indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitivePlayerRating")];
  assert.ok(carry);
  assert.ok(carry.text.includes("SELECT @p2 + (oldRating.Elo - @p3) * @p4 AS Elo"));
  // The season ids INT; the placement count and the default rating untyped whole numbers (INT), the factor FLOAT.
  assert.deepEqual(
    carry.values.map((value, index) => [value, carry.types?.[index]]),
    [
      [4, mssql.Int],
      [5, mssql.Int],
      [1000, mssql.Int],
      [1000, mssql.Int],
      [0.7, mssql.Float],
      [3, mssql.Int],
      [4, mssql.Int],
    ],
  );
  const sequences = indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitiveSeasonMatchSequence");
  const activate = indexOf(db.statements, "SET LifecycleStatus = 'active'");
  assert.ok(sequences > indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitivePlayerRating"));
  assert.ok(activate > sequences);
  assert.deepEqual(events(db.statements), [
    { kind: "season_activated", seasonId: 4, ratedMatchId: null, detail: { season: 4 } },
  ]);
});

test("activation with a factor of 1.00 binds it as a whole number, as futbot did", async () => {
  const db = database({ nextSeason: { Id: 4, DisplayName: "Rise", SoftResetFactor: 1 }, previousSeason: { Id: 3 } });
  await activateDueSeason(db);
  const carry = db.statements[indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitivePlayerRating")];
  assert.equal(carry?.values[4], 1);
  assert.equal(carry.types?.[4], mssql.Int);
});

test("the first season activates without a carry-over", async () => {
  const db = database({ nextSeason: { Id: 1, DisplayName: "Dawn", SoftResetFactor: 0.7 } });
  assert.deepEqual(await activateDueSeason(db), { seasonId: 1, name: "Dawn" });
  assert.equal(indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitivePlayerRating"), -1);
  assert.ok(indexOf(db.statements, "INSERT INTO rocci121_toby.CompetitiveSeasonMatchSequence") > 0);
});
