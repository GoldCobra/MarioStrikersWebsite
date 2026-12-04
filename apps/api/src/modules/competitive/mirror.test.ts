import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { linkLegacyRow, markRolledBack, statsDeltaUpdate, syncCompletedMatch } from "./mirror.ts";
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
