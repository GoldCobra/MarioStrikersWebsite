import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { ReportRefusedError } from "./errors.ts";
import { reportMatchInTransaction, reportProblem, type ManualReport } from "./reports.ts";

const ONE_V_ONE: ManualReport = {
  gameId: 2,
  mode: "1v1",
  team1: [{ discordId: "195905866527014912", name: "GoldCobra" }],
  team2: [{ discordId: "329703291980087296", name: "goldenpalazzo" }],
  team1Score: 2,
  team2Score: 3,
  channelName: "tournament-results",
  channelId: "1234567890123456789",
  guildId: "268737069939949569",
  tournament: "Hot Friday #2",
  stage: "Final",
  setUri: "https://start.gg/set/1",
};

const TWO_V_TWO: ManualReport = {
  ...ONE_V_ONE,
  mode: "2v2",
  team1: [
    { discordId: "100000000000000001", name: "a" },
    { discordId: "100000000000000002", name: "b" },
  ],
  team2: [
    { discordId: "100000000000000003", name: "c" },
    { discordId: "100000000000000004", name: "d" },
  ],
  team1Score: 3,
  team2Score: 0,
  tournament: "",
  stage: "",
  setUri: "",
};

const THRESHOLDS = [
  { rank_number: 0, min_elo: 500, tier: "Unranked" },
  { rank_number: 1, min_elo: 500, tier: "Bronze" },
];

function database(
  options: { season?: boolean; legacyId?: number | null; players?: { id: number; discord_id: string }[] } = {},
) {
  const players = options.players ?? [
    { id: 11, discord_id: "195905866527014912" },
    { id: 22, discord_id: "329703291980087296" },
    { id: 1, discord_id: "100000000000000001" },
    { id: 2, discord_id: "100000000000000002" },
    { id: 3, discord_id: "100000000000000003" },
    { id: 4, discord_id: "100000000000000004" },
  ];
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text, values } = statement;
    if (text.includes("sp_getapplock")) return [{ lock_result: 0 }];
    if (text.includes("FROM rocci121_toby.CompetitiveSeason"))
      return options.season === false ? [] : [{ id: 4, name: "Chill Season 2026" }];
    if (text.includes("FROM rocci121_toby.CompetitiveGame")) return [{ code: "SMS" }];
    if (text.includes("EXEC dbo.ReportScore2"))
      return { sets: [[{ Id: options.legacyId === undefined ? 501 : options.legacyId }]] };
    if (text.includes("EXEC dbo.ReportScore"))
      return { sets: [[{ Match: options.legacyId === undefined ? 4711 : options.legacyId }]] };
    if (text.includes("SELECT ID AS id, DiscordID AS discord_id FROM dbo.Player")) {
      return players.filter((player) => values.includes(player.discord_id));
    }
    if (text.includes("FROM rocci121_toby.CompetitiveRankThreshold")) return THRESHOLDS;
    if (text.includes("CompetitiveMatchSequence")) return [{ match_number: 78, season_match_number: 12 }];
    if (text.includes("FROM rocci121_toby.CompetitivePlayerRating rating WITH (UPDLOCK, HOLDLOCK)")) {
      return players.map((player) => ({
        id: player.id * 10,
        player_id: player.id,
        elo: 500,
        rank_number: 0,
        placement_played: 0,
        placement_complete: false,
        peak_elo: 500,
        peak_rank_number: 0,
      }));
    }
    if (text.includes("INSERT INTO rocci121_toby.RatedMatch (")) {
      const ids = players.filter((player) => values.includes(player.id)).map((player) => player.id);
      return {
        sets: [[{ id: 901 }], ids.map((playerId, index) => ({ participant_id: 70 + index, player_id: playerId }))],
      };
    }
    if (text.includes("FROM rocci121_toby.CompetitiveSeasonRewardProgress progress")) return [];
    if (text.includes("FROM rocci121_toby.RatedMatch rm WITH (UPDLOCK, HOLDLOCK)")) {
      return [
        {
          Id: 901,
          Status: "completed",
          Team1Score: 2,
          Team2Score: 3,
          CompletedAtUtc: new Date(),
          SeasonId: 4,
          GameId: 2,
          ModeCode: "1v1",
          MatchNumber: 78,
          MatchCode: "manual:1:4711",
          GameCode: "SMS",
        },
      ];
    }
    if (text.includes("FROM rocci121_toby.CompetitiveWhrSync WITH (UPDLOCK, HOLDLOCK)")) return [];
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveWhrSync")) {
      return [{ Id: 5, RatedMatchId: 901, SyncStatus: "pending", WhrRunnerStatus: "pending_external_runner" }];
    }
    if (text.includes("UPDATE rocci121_toby.CompetitiveWhrSync")) {
      return [
        {
          Id: 5,
          RatedMatchId: 901,
          SyncStatus: "synced",
          LegacyMatchId: 4711,
          WhrRunnerStatus: "pending_external_runner",
        },
      ];
    }
    return { affected: [1] };
  });
}

test("futbot's checks refuse a report before anything is written", () => {
  assert.equal(reportProblem({ ...ONE_V_ONE, team2Score: 2 }), "Draw reports are not supported for Competitive ELO.");
  assert.equal(reportProblem({ ...ONE_V_ONE, team1Score: 1.5 }), "team1 wins must be a non-negative integer.");
  assert.equal(
    reportProblem({ ...ONE_V_ONE, team2: [{ discordId: "195905866527014912", name: "x" }] }),
    "Every reported player must be a distinct Discord user.",
  );
  assert.equal(
    reportProblem({ ...TWO_V_TWO, team1: TWO_V_TWO.team1.slice(0, 1) }),
    "A 2v2 report needs 2 player(s) per team.",
  );
  assert.equal(reportProblem(ONE_V_ONE), null);
});

test("a 1v1 report: ReportScore as futbot called it, then the completed match manual:1:<id>, rated and linked", async () => {
  const db = database();
  const { match, changes } = await reportMatchInTransaction(db, ONE_V_ONE);
  const texts = db.statements.map((statement) => statement.text);
  const at = (needle: string) => texts.findIndex((text) => text.includes(needle));
  const order = [
    at("sp_getapplock"),
    at("FROM rocci121_toby.CompetitiveSeason"),
    at("EXEC dbo.ReportScore"),
    at("CompetitiveMatchSequence"),
    at("INSERT INTO rocci121_toby.RatedMatch ("),
    at("INSERT INTO rocci121_toby.CompetitiveRatingChange"),
    at("UPDATE rocci121_toby.CompetitiveWhrSync"),
  ];
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  const exec = db.statements[at("EXEC dbo.ReportScore")];
  assert.deepEqual(exec?.values, [
    2,
    "<@!195905866527014912>GoldCobra",
    "<@!329703291980087296>goldenpalazzo",
    "2-3",
    "Hot Friday #2",
    "Final",
    "tournament-results",
    "268737069939949569",
    0,
    0,
    "https://start.gg/set/1",
  ]);
  const insert = db.statements[at("INSERT INTO rocci121_toby.RatedMatch (")];
  assert.ok(insert?.values.includes("manual:1:4711"));
  assert.ok(insert?.text.includes("'completed'"));
  assert.equal(match.legacyMatchId, 4711);
  assert.equal(match.matchNumber, 78);
  assert.deepEqual(
    changes.map((change) => [change.playerId, change.outcome]),
    [
      [11, "loss"],
      [22, "win"],
    ],
  );
});

test("a 2v2 report finds ReportScore2's MultiMatch row by its four players", async () => {
  const db = database();
  const { match } = await reportMatchInTransaction(db, TWO_V_TWO);
  const exec = db.statements.find((statement) => statement.text.includes("EXEC dbo.ReportScore2"));
  assert.ok(exec?.text.includes("mm.Player5 = (SELECT ID FROM dbo.Player WHERE DiscordID ="));
  assert.ok(exec?.values.includes("<@!100000000000000003>c"));
  assert.equal(match.legacyMultiMatchId, 501);
  const insert = db.statements.find((statement) => statement.text.includes("INSERT INTO rocci121_toby.RatedMatch ("));
  assert.ok(insert?.values.includes("manual:2:501"));
});

test("no active season, no legacy id or a player without a row stops the report; nothing outlives the transaction", async () => {
  await assert.rejects(
    reportMatchInTransaction(database({ season: false }), ONE_V_ONE),
    (error: unknown) =>
      error instanceof ReportRefusedError &&
      error.message === "No active Competitive season is available for report ELO updates.",
  );
  await assert.rejects(
    reportMatchInTransaction(database({ legacyId: null }), ONE_V_ONE),
    /Legacy 1v1 report did not return a match id/,
  );
  await assert.rejects(
    reportMatchInTransaction(database({ players: [{ id: 11, discord_id: "195905866527014912" }] }), ONE_V_ONE),
    (error: unknown) =>
      error instanceof ReportRefusedError &&
      error.message.includes("No Player row found for Discord ID 329703291980087296"),
  );
});
