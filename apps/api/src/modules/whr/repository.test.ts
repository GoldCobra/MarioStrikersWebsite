import assert from "node:assert/strict";
import { test } from "node:test";
import mssql from "mssql";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import {
  applyDiff,
  getMatchFingerprint,
  loadGameState,
  markGameRunnerFailed,
  markModeRunnerNotComputed,
  rebuildGame,
} from "./repository.ts";

const COUNTS = { HistoryDeleted: 1, HistoryUpdated: 2, HistoryInserted: 3, StatsInserted: 4, RatingsUpdated: 5 };

test("the fingerprint reads the BIGINT count as mssql delivers it", async () => {
  const db = createFakeDatabase(() => [{ MatchCount: "21879", MaxMatchId: 30001, MatchChecksum: -12345 }]);
  assert.equal(await getMatchFingerprint(db, 1), "21879:30001:-12345");
  const [statement] = db.statements;
  assert.ok(statement);
  assert.ok(statement.text.includes("CHECKSUM_AGG(BINARY_CHECKSUM([Match], Player1, Player2"));
  assert.equal(statement.types?.[0], mssql.Int);
  const empty = createFakeDatabase(() => []);
  assert.equal(await getMatchFingerprint(empty, 1), "0:0:0");
});

test("a game's state: matches in their stable order, day numbers from SQL, a missing rating as 0", async () => {
  const db = createFakeDatabase(() => ({
    sets: [
      [{ MatchCount: "2", MaxMatchId: 8, MatchChecksum: 5 }],
      [{ MatchId: 7, Player1: 11, Player2: 22, P1Wins: 2, P1Losses: 0, DayNumber: 9100 }],
      [{ Player: 11, DayNumber: 9100, RatingWHR: 12.5 }],
      [
        { Player: 11, RatingWHR: 12.5 },
        { Player: 22, RatingWHR: null },
      ],
    ],
  }));
  const state = await loadGameState(db, 3);
  assert.equal(state.fingerprint, "2:8:5");
  assert.deepEqual(state.matches, [{ player1: 11, player2: 22, p1Wins: 2, p1Losses: 0, day: 9100 }]);
  assert.deepEqual(state.history, [{ playerId: 11, day: 9100, ratingElo: 12.5 }]);
  assert.deepEqual(state.ratings, [
    { playerId: 11, ratingElo: 12.5 },
    { playerId: 22, ratingElo: 0 },
  ]);
  const text = db.statements[0]?.text ?? "";
  assert.ok(text.includes("WHERE GameType = @gameType AND FutureMatch = 0 AND P1Wins + P1Losses > 0"));
  assert.ok(text.includes("ORDER BY MatchDate ASC, [Match] ASC"));
  assert.ok(text.includes("DATEDIFF(day, '2000-01-01', CAST(MatchDate AS date))"));
});

test("a diff is written in one transaction from futbot's JSON rows", async () => {
  const db = createFakeDatabase((statement: RecordedStatement) =>
    statement.text.includes("#WhrHistory") ? [COUNTS] : undefined,
  );
  const written = await applyDiff(db, 2, {
    upserts: [{ playerId: 11, day: 9100, ratingElo: 8.764547947 }],
    inserts: 1,
    updates: 0,
    deletes: [{ playerId: 22, day: 9000 }],
    ratingUpdates: [{ playerId: 11, ratingElo: 8.764547947 }],
  });
  assert.deepEqual(written, {
    historyDeleted: 1,
    historyUpdated: 2,
    historyInserted: 3,
    statsInserted: 4,
    ratingsUpdated: 5,
  });
  assert.deepEqual(db.transactions, ["begin", "commit"]);
  const [statement] = db.statements;
  assert.ok(statement);
  assert.deepEqual(statement.values, [2, "[[11,9100,8.764547947]]", "[[11,8.764547947]]", "[[22,9000]]"]);
  assert.equal(statement.types?.[0], mssql.Int);
  for (const type of statement.types.slice(1)) assert.deepEqual(type, mssql.NVarChar(mssql.MAX));
  assert.ok(statement.text.includes("AND ps.RatingWHR <> r.RatingWHR"));
  assert.ok(statement.text.includes("DELETE h"));
});

test("a rebuild replaces the whole history of the game", async () => {
  const db = createFakeDatabase((statement: RecordedStatement) =>
    statement.text.includes("#WhrHistory") ? [COUNTS] : undefined,
  );
  await rebuildGame(db, 1, { history: [], ratings: [{ playerId: 5, ratingElo: 0 }] });
  const text = db.statements[0]?.text ?? "";
  assert.ok(text.includes("DELETE FROM dbo.WhrRatingHistory WHERE GameType = @gameType;"));
  assert.ok(!text.includes("DELETE h"));
});

test("the runner marks: futbot's error text and the 2v2 reason", async () => {
  const db = createFakeDatabase(() => ({ affected: [3] }));
  assert.equal(await markGameRunnerFailed(db, 1, "1v1", new Error("boom")), 3);
  assert.deepEqual(db.statements[0]?.values, ["boom", 1, "1v1"]);
  assert.equal(await markModeRunnerNotComputed(db, "2v2", "TST reason"), 3);
  const marks = db.statements[1];
  assert.deepEqual(marks?.values, ["TST reason", "2v2", "TST reason"]);
  assert.ok(marks.text.includes("OR (WhrRunnerStatus = 'not_configured' AND ISNULL(LastError, N'') <> @p2)"));
});
