import assert from "node:assert/strict";
import { test } from "node:test";
import mssql from "mssql";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { computeWholeHistoryRatings, type WhrResult } from "./math.ts";
import {
  TST_NOT_COMPUTED_REASON,
  computeInWorker,
  createWhrRunner,
  whrLogDetails,
  type WhrRunReport,
} from "./runner.ts";
import type { WhrJob } from "./worker.ts";

const MATCHES = [
  { MatchId: 1, Player1: 11, Player2: 22, P1Wins: 2, P1Losses: 1, DayNumber: 9000 },
  { MatchId: 2, Player1: 22, Player2: 33, P1Wins: 0, P1Losses: 2, DayNumber: 9001 },
];

interface Scenario {
  lock?: number;
  backlog?: readonly { GameId: number; BacklogCount: number }[];
  fingerprint?: () => string;
}

function fingerprintRow(fingerprint: string) {
  const [count, max, checksum] = fingerprint.split(":").map(Number);
  // COUNT_BIG arrives as a string, as mssql reads a BIGINT.
  return { MatchCount: String(count), MaxMatchId: max, MatchChecksum: checksum };
}

function database(scenario: Scenario = {}) {
  const fingerprint = scenario.fingerprint ?? (() => "2:2:77");
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text } = statement;
    if (text.includes("sp_getapplock")) return [{ lock_result: scenario.lock ?? 0 }];
    if (text.includes("SET WhrRunnerStatus = 'not_configured'")) return { affected: [2] };
    if (text.includes("#PendingLegacyStats")) return [{ StampedRows: 3, CountedSingles: 2, CountedDoubles: 1 }];
    if (text.includes("BacklogCount")) return [...(scenario.backlog ?? [])];
    if (text.includes("FROM dbo.WhrRatingHistory") && text.includes("FROM dbo.PlayerStats")) {
      if (text.includes("#WhrHistory")) {
        return [{ HistoryDeleted: 0, HistoryUpdated: 0, HistoryInserted: 4, StatsInserted: 1, RatingsUpdated: 3 }];
      }
      return {
        sets: [[fingerprintRow(fingerprint())], MATCHES, [], [{ Player: 11, RatingWHR: null }]],
      };
    }
    if (text.includes("COUNT_BIG(*) AS MatchCount")) return [fingerprintRow(fingerprint())];
    if (text.includes("SET WhrRunnerStatus = 'running'")) return { affected: [1] };
    if (text.includes("SET WhrRunnerStatus = 'complete'")) return { affected: [1] };
    if (text.includes("SET WhrRunnerStatus = 'failed'")) return { affected: [1] };
    return { affected: [0] };
  });
}

const direct = (job: WhrJob): Promise<WhrResult> =>
  Promise.resolve(computeWholeHistoryRatings(job.matches, job.options));

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("the first run recalculates every game once (startup), after the 2v2 marks and the legacy stats", async () => {
  const db = database();
  const time = clock();
  const runner = createWhrRunner({ database: db, compute: direct, now: time.now, gameTypes: [2] });
  const report = await runner.run();
  assert.equal(report.status, "complete");
  assert.equal(report.tstRows, 2);
  assert.deepEqual(report.legacyStats, { stampedRows: 3, countedSingles: 2, countedDoubles: 1 });
  const [game] = report.games;
  assert.equal(game?.reason, "startup");
  assert.equal(game.matches, 2);
  assert.equal(game.players, 3);
  assert.equal(game.historyInserted, 4);
  assert.equal(game.syncRows, 1);

  const order = [
    "sp_getapplock",
    "SET WhrRunnerStatus = 'not_configured'",
    "#PendingLegacyStats",
    "BacklogCount",
    "SET WhrRunnerStatus = 'running'",
    "ORDER BY MatchDate ASC, [Match] ASC",
    "INSERT INTO dbo.WhrRatingHistory",
    "SET WhrRunnerStatus = 'complete'",
  ].map((needle) => db.statements.findIndex((statement) => statement.text.includes(needle)));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  // The lock: an exclusive app lock of the runner, without waiting, in a transaction of its own.
  const lock = db.statements.find((statement) => statement.text.includes("sp_getapplock"));
  assert.deepEqual(lock?.values, ["competitive-whr-runner", "Exclusive", 0]);
  const notComputed = db.statements.find((statement) => statement.text.includes("'not_configured'"));
  assert.ok(notComputed?.values.includes(TST_NOT_COMPUTED_REASON));
  // The runner statuses bind the game as futbot did, a TINYINT.
  const running = db.statements.find((statement) => statement.text.includes("SET WhrRunnerStatus = 'running'"));
  assert.equal(running?.types?.[0], mssql.TinyInt);
  assert.deepEqual(running.values, [2, "1v1"]);
});

test("later runs: nothing within ten minutes, then the fingerprint decides", async () => {
  let fingerprint = "2:2:77";
  const db = database({ fingerprint: () => fingerprint });
  const time = clock();
  const runner = createWhrRunner({ database: db, compute: direct, now: time.now, gameTypes: [2] });
  await runner.run();

  time.advance(5 * 60_000);
  assert.equal((await runner.run()).status, "idle");
  time.advance(6 * 60_000);
  assert.equal((await runner.run()).status, "idle", "the fingerprint is unchanged");

  fingerprint = "3:3:78";
  time.advance(11 * 60_000);
  const changed = await runner.run();
  assert.equal(changed.games[0]?.reason, "matches_changed");
});

test("waiting sync rows recalculate their game at once", async () => {
  const db = database({ backlog: [{ GameId: 2, BacklogCount: 4 }] });
  const time = clock();
  const runner = createWhrRunner({ database: db, compute: direct, now: time.now, gameTypes: [2, 3] });
  await runner.run();
  const second = await runner.run();
  assert.deepEqual(
    second.games.map((game) => [game.gameType, game.reason]),
    [[2, "backlog"]],
  );
});

test("a game that does not converge is marked failed and named in futbot's error; the other games still run", async () => {
  const db = database();
  const runner = createWhrRunner({
    database: db,
    gameTypes: [1, 2],
    compute: (job) =>
      Promise.resolve({
        ...computeWholeHistoryRatings(job.matches),
        converged: false,
        iterations: 10_000,
        maxStepElo: 0.5,
      }),
  });
  await assert.rejects(runner.run(), {
    message:
      "WHR recalculation failed for game type 1, 2 (1: WHR did not converge after 10000 iterations (last step 0.500000 Elo); 2: WHR did not converge after 10000 iterations (last step 0.500000 Elo))",
  });
  const failed = db.statements.filter((statement) => statement.text.includes("SET WhrRunnerStatus = 'failed'"));
  assert.equal(failed.length, 2);
  assert.equal(db.statements.filter((statement) => statement.text.includes("#WhrHistory")).length, 0);
});

test("another runner holds the lock: nothing runs", async () => {
  const db = database({ lock: -1 });
  const report = await createWhrRunner({ database: db, compute: direct }).run();
  assert.deepEqual(report, { status: "busy", games: [], tstRows: 0, legacyStats: null });
  assert.equal(db.statements.length, 1);
});

test("a run in flight is joined, never started twice", async () => {
  const db = database();
  const runner = createWhrRunner({ database: db, compute: direct, gameTypes: [2] });
  const [first, second] = await Promise.all([runner.run(), runner.run()]);
  assert.equal(first, second);
  assert.equal(db.statements.filter((statement) => statement.text.includes("sp_getapplock")).length, 1);
});

test("the log line keeps futbot's whr.recalc_complete details", () => {
  const report: WhrRunReport = {
    status: "complete",
    tstRows: 2,
    legacyStats: { stampedRows: 3, countedSingles: 2, countedDoubles: 1 },
    games: [
      {
        gameType: 2,
        reason: "backlog",
        matches: 120,
        games: 300,
        players: 40,
        iterations: 90,
        historyDeleted: 1,
        historyUpdated: 2,
        historyInserted: 3,
        statsInserted: 0,
        ratingsUpdated: 4,
        syncRows: 5,
        durationMs: 812,
      },
      {
        gameType: 3,
        reason: "startup",
        matches: 10,
        games: 20,
        players: 5,
        iterations: 50,
        historyDeleted: 0,
        historyUpdated: 0,
        historyInserted: 0,
        statsInserted: 0,
        ratingsUpdated: 0,
        syncRows: 0,
        durationMs: 30,
      },
    ],
  };
  assert.deepEqual(whrLogDetails(report), {
    games: "2:backlog:matches=120:players=40:written=10:sync=5:812ms",
    legacyStats: "3:1v1=2:2v2=1",
    tstRows: 2,
  });
  assert.equal(
    whrLogDetails({
      status: "idle",
      games: [],
      tstRows: 0,
      legacyStats: { stampedRows: 0, countedSingles: 0, countedDoubles: 0 },
    }),
    null,
  );
});

test("the worker thread computes exactly what the math computes", async () => {
  const matches = MATCHES.map((row) => ({
    player1: row.Player1,
    player2: row.Player2,
    p1Wins: row.P1Wins,
    p1Losses: row.P1Losses,
    day: row.DayNumber,
  }));
  const inWorker = await computeInWorker({ matches });
  assert.deepEqual(inWorker, computeWholeHistoryRatings(matches));
  assert.ok(inWorker.players instanceof Map);
});
