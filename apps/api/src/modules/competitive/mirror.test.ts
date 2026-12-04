import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import {
  applyPendingLegacyStats,
  linkLegacyRow,
  markRolledBack,
  retryRolledBackMirrors,
  statsDeltaUpdate,
  syncCompletedMatch,
  syncPendingCompletedMatches,
} from "./mirror.ts";
import { render, sql } from "../../db/sql.ts";

const COMPLETED = new Date("2026-12-05T10:15:00.123Z");

function match(mode: "1v1" | "2v2") {
  return {
    Id: 900,
    MatchCode: "q-900",
    SeasonId: 4,
    GameId: mode === "2v2" ? 3 : 2,
    ModeCode: mode,
    MatchNumber: 77,
    Team1Score: 3,
    Team2Score: 1,
    CompletedAtUtc: COMPLETED,
    GuildId: "268737069939949569",
    ThreadUrl: "https://discord.com/channels/1/2",
    GameCode: mode === "2v2" ? "MSBL" : "SMS",
    Status: "completed",
  };
}

function database(
  options: {
    mode?: "1v1" | "2v2";
    sync?: Record<string, unknown> | null;
    existingMirror?: number | null;
    fail?: boolean;
  } = {},
) {
  const mode = options.mode ?? "1v1";
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text } = statement;
    if (options.fail && text.includes("INSERT INTO dbo.")) throw new Error("legacy trigger failed");
    if (text.includes("FROM rocci121_toby.RatedMatch rm WITH (UPDLOCK, HOLDLOCK)")) return [match(mode)];
    if (text.includes("FROM rocci121_toby.CompetitiveWhrSync WITH (UPDLOCK, HOLDLOCK)"))
      return options.sync ? [options.sync] : [];
    if (text.includes("FROM rocci121_toby.RatedMatchParticipant rmp")) {
      return mode === "2v2"
        ? [1, 2, 3, 4].map((id) => ({ PlayerId: id, TeamNumber: id <= 2 ? 1 : 2 }))
        : [
            { PlayerId: 11, TeamNumber: 1 },
            { PlayerId: 22, TeamNumber: 2 },
          ];
    }
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveWhrSync"))
      return [{ Id: 5, RatedMatchId: 900, SyncStatus: "pending" }];
    if (
      text.includes("FROM dbo.Match WITH (UPDLOCK, HOLDLOCK)") ||
      text.includes("FROM dbo.MultiMatch WITH (UPDLOCK, HOLDLOCK)")
    ) {
      return options.existingMirror
        ? [{ LegacyMatchId: options.existingMirror, LegacyMultiMatchId: options.existingMirror }]
        : [];
    }
    if (text.includes("INSERT INTO dbo.Match")) return [{ LegacyMatchId: 4711 }];
    if (text.includes("INSERT INTO dbo.MultiMatch")) return [{ LegacyMultiMatchId: 501 }];
    if (text.includes("UPDATE rocci121_toby.CompetitiveWhrSync")) {
      return [
        {
          Id: 5,
          RatedMatchId: 900,
          SyncStatus: text.includes("'rolled_back'") ? "rolled_back" : "synced",
          WhrRunnerStatus: "pending_external_runner",
        },
      ];
    }
    return { affected: [1] };
  });
}

test("a 1v1 mirror: the dbo.Match row as futbot wrote it, the sync row synced, records left for the counting job", async () => {
  const db = database();
  const sync = await syncCompletedMatch(db, 900);
  assert.equal(sync?.syncStatus, "synced");
  const insert = db.statements.find((statement) => statement.text.includes("INSERT INTO dbo.Match"));
  assert.ok(insert);
  assert.deepEqual(insert.values.slice(1), [
    11,
    22,
    11,
    22,
    "3-1",
    3,
    1,
    COMPLETED,
    1,
    0,
    "Competitive Rated",
    "SMS 1v1 #77",
    "Competitive Rated SMS 1v1 #77",
    "268737069939949569",
    "https://discord.com/channels/1/2",
    "CompetitiveRatedMatch:900",
  ]);
  assert.ok(
    !db.statements.some((statement) => statement.text.includes("UPDATE ps")),
    "PlayerStats records are counted later",
  );
});

test("a 2v2 mirror goes to dbo.MultiMatch; an identical mirror already there is linked, not written again", async () => {
  const doubles = database({ mode: "2v2" });
  await syncCompletedMatch(doubles, 900);
  assert.ok(doubles.statements.some((statement) => statement.text.includes("INSERT INTO dbo.MultiMatch")));
  const existing = database({ existingMirror: 4700 });
  await syncCompletedMatch(existing, 900);
  assert.ok(!existing.statements.some((statement) => statement.text.includes("INSERT INTO dbo.Match")));
  const update = existing.statements.find((statement) =>
    statement.text.includes("UPDATE rocci121_toby.CompetitiveWhrSync"),
  );
  assert.ok(update?.values.includes(4700));
});

test("a mirror synced or rolled back before is left alone; a failure is marked on the sync row and thrown", async () => {
  for (const status of ["synced", "rolled_back"]) {
    const db = database({ sync: { Id: 5, RatedMatchId: 900, SyncStatus: status } });
    assert.equal((await syncCompletedMatch(db, 900))?.syncStatus, status);
    assert.ok(!db.statements.some((statement) => statement.text.includes("INSERT INTO dbo.")));
  }
  const failing = database({ fail: true });
  await assert.rejects(syncCompletedMatch(failing, 900), /legacy trigger failed/);
  const marked = failing.statements.find((statement) =>
    statement.text.includes("MERGE rocci121_toby.CompetitiveWhrSync"),
  );
  assert.ok(marked?.values.includes("legacy trigger failed"));
});

test("a manual report's legacy row is linked as its mirror; a rollback takes the records out and deletes the row", async () => {
  const link = database();
  const linked = await linkLegacyRow(link, { ratedMatchId: 900, legacyMatchId: 4711, legacyMultiMatchId: null });
  assert.equal(linked?.syncStatus, "synced");
  await assert.rejects(
    linkLegacyRow(link, { ratedMatchId: 900, legacyMatchId: null, legacyMultiMatchId: null }),
    /no legacy match id/,
  );

  const rollback = database({
    sync: {
      Id: 5,
      RatedMatchId: 900,
      GameId: 2,
      ModeCode: "1v1",
      MatchNumber: 77,
      SyncStatus: "synced",
      LegacyMatchId: 4711,
      LegacyMultiMatchId: null,
      LegacyStatsAppliedAtUtc: new Date(),
    },
  });
  const rolledBack = await markRolledBack(rollback, 900);
  assert.equal(rolledBack?.syncStatus, "rolled_back");
  const texts = rollback.statements.map((statement) => statement.text);
  const reverse = texts.findIndex((text) => text.includes("UPDATE ps"));
  const remove = texts.findIndex((text) => text.includes("DELETE FROM dbo.Match"));
  assert.ok(reverse >= 0 && remove > reverse, "records out before the row goes");
  assert.ok(texts[reverse]?.includes("CASE WHEN ps.MatchWins < delta.MatchWins THEN 0"), "never below zero");
});

test("the PlayerStats delta adds or removes, singles or doubles columns", () => {
  const legs = sql`SELECT 2 AS GameType, 11 AS Player, 3 AS GamesWon, 1 AS GamesLost`;
  const added = statsDeltaUpdate(legs);
  const removed = statsDeltaUpdate(legs, { doubles: true, sign: -1 });
  const text = (statement: typeof added) => render(statement).text;
  assert.ok(text(added).includes("MatchWins = ps.MatchWins + delta.MatchWins"));
  assert.ok(
    text(removed).includes("Wins2v2 = CASE WHEN ps.Wins2v2 < delta.Wins2v2 THEN 0 ELSE ps.Wins2v2 - delta.Wins2v2 END"),
  );
});

// The mirror job's fallback: missing mirrors written, rolled-back ones taken back, the mirrors counted once.
const SESSION_SETTING = /\bSET\s+(NOCOUNT|XACT_ABORT|LOCK_TIMEOUT|TRANSACTION\s+ISOLATION)\b/i;

test("the sweep mirrors completed matches without a mirror, oldest first; one failure does not stop the rest", async () => {
  const db = createFakeDatabase((statement: RecordedStatement) => {
    const { text, values } = statement;
    if (text.includes("SELECT TOP (@p0) rm.Id AS RatedMatchId")) return [{ RatedMatchId: 1 }, { RatedMatchId: 2 }];
    // Match 1 is gone meanwhile (null, "skipped"); match 2's lookup fails.
    if (text.includes("SELECT rm.*, game.Code AS GameCode")) {
      if (values.includes(2)) throw new Error("lookup failed");
      return [];
    }
    return { affected: [1] };
  });
  const results = await syncPendingCompletedMatches(db);
  assert.deepEqual(results, [
    { ratedMatchId: 1, syncStatus: "skipped" },
    { ratedMatchId: 2, syncStatus: "failed", error: "lookup failed" },
  ]);
  const select = db.statements[0];
  assert.deepEqual(select?.values, [50]);
  assert.ok(select.text.includes("AND (sync.Id IS NULL OR sync.SyncStatus IN ('pending','failed'))"));
  assert.ok(select.text.includes("ORDER BY rm.CompletedAtUtc ASC, rm.Id ASC"));
  // The failure was marked on the sync row, so the next sweep tries it again.
  assert.ok(db.statements.some((statement) => statement.text.includes("MERGE rocci121_toby.CompetitiveWhrSync")));
});

test("a rolled-back match whose mirror is still there is taken back", async () => {
  const db = createFakeDatabase((statement: RecordedStatement) => {
    const { text } = statement;
    if (text.includes("WHERE rm.Status = 'rolled_back' AND sync.SyncStatus <> 'rolled_back'")) {
      return [{ RatedMatchId: 7 }];
    }
    if (text.includes("SELECT TOP 1 * FROM rocci121_toby.CompetitiveWhrSync WITH (UPDLOCK, HOLDLOCK)")) {
      return [
        {
          Id: 70,
          RatedMatchId: 7,
          SeasonId: 4,
          GameId: 2,
          ModeCode: "1v1",
          MatchNumber: 12,
          SyncStatus: "failed",
          LegacyMatchId: 3001,
          LegacyMultiMatchId: null,
          WhrRunnerStatus: "complete",
          LastError: "deadlock",
          LegacyStatsAppliedAtUtc: new Date("2026-12-01T00:00:00Z"),
        },
      ];
    }
    if (text.includes("SET SyncStatus = 'rolled_back'")) {
      return [{ Id: 70, RatedMatchId: 7, SyncStatus: "rolled_back", WhrRunnerStatus: "pending_external_runner" }];
    }
    return { affected: [1] };
  });
  assert.deepEqual(await retryRolledBackMirrors(db), [{ ratedMatchId: 7, syncStatus: "rolled_back" }]);
  assert.ok(db.statements.some((statement) => statement.text.includes("DELETE FROM dbo.Match WHERE [Match] = @p0")));
});

test("the legacy stats: futbot's single statement, without a session setting, in a transaction", async () => {
  const db = createFakeDatabase(() => [{ StampedRows: 4, CountedSingles: 3, CountedDoubles: 1 }]);
  assert.deepEqual(await applyPendingLegacyStats(db), { stampedRows: 4, countedSingles: 3, countedDoubles: 1 });
  assert.deepEqual(db.transactions, ["begin", "commit"]);
  const [statement] = db.statements;
  assert.ok(statement);
  assert.equal(SESSION_SETTING.test(statement.text), false);
  assert.ok(statement.text.includes("FROM rocci121_toby.CompetitiveWhrSync sync WITH (UPDLOCK, HOLDLOCK)"));
  assert.ok(statement.text.includes("WHERE sync.SyncStatus = 'synced'"));
  assert.ok(statement.text.includes("MatchWins2v2 = ps.MatchWins2v2 + delta.MatchWins2v2"));
  assert.ok(statement.text.includes("SET LegacyStatsAppliedAtUtc = @appliedAtUtc"));
  assert.deepEqual(statement.values, []);
});
