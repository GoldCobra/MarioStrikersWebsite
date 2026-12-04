// npm run ops:recharged-rating-switch -- <schema|dry-run> [...]: the one-off steps of moving the Recharged rating into
// the website (docs/adr/0019). Delete this file once they have run on the server (docs/adr/0014).
//
// schema [--apply]: in one transaction that checks its result (rolled back without --apply)
// - rocci121_toby.CompetitiveRankRoleSync: the Discord rank role requests futbot works off, one row per player (its
//   latest request); Version lets futbot delete a row only if no newer request came in meanwhile;
// - ExternalMatchReport.Player1Goals and Player2Goals: a report's goals, optional, for 10-0 sweeps.
//
// dry-run --player1 <discord id> --player2 <discord id>: a synthetic live report of the two players, rated by the real
// code (rating and legacy mirror) in one transaction that reads every written row back and then rolls everything back.

import type { Database, Queries } from "../db/database.ts";
import { sql, t } from "../db/sql.ts";
import { rateReportInTransaction, writeMirror } from "../modules/competitive/repository.ts";
import { runOperation } from "./run-operation.ts";

const argv = process.argv.slice(2);
const [step] = argv;
const apply = argv.includes("--apply");
const argument = (name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

/** Thrown to roll a transaction back once its result is read. */
class Rollback extends Error {
  readonly result: unknown;

  constructor(result: unknown) {
    super("rolled back on purpose");
    this.result = result;
  }
}

/** Runs `run` in a transaction that is always rolled back, and answers what it returned. */
async function rolledBack<T>(database: Database, run: (tx: Queries) => Promise<T>): Promise<T> {
  try {
    await database.transaction(async (tx) => {
      throw new Rollback(await run(tx));
    });
  } catch (error) {
    if (error instanceof Rollback) return error.result as T;
    throw error;
  }
  throw new Error("The transaction was not rolled back");
}

const SCHEMA = sql`
  IF OBJECT_ID(N'rocci121_toby.CompetitiveRankRoleSync', 'U') IS NULL
    CREATE TABLE rocci121_toby.CompetitiveRankRoleSync (
      PlayerId INT NOT NULL CONSTRAINT PK_CompetitiveRankRoleSync PRIMARY KEY,
      SeasonId INT NOT NULL,
      RequestedAtUtc DATETIME2(3) NOT NULL
        CONSTRAINT DF_CompetitiveRankRoleSync_RequestedAtUtc DEFAULT SYSUTCDATETIME(),
      Version ROWVERSION NOT NULL
    );
  IF COL_LENGTH(N'rocci121_toby.ExternalMatchReport', N'Player1Goals') IS NULL
    ALTER TABLE rocci121_toby.ExternalMatchReport ADD Player1Goals TINYINT NULL, Player2Goals TINYINT NULL;
`;

const SCHEMA_CHECK = sql`
  SELECT OBJECT_ID(N'rocci121_toby.CompetitiveRankRoleSync', 'U') AS rank_role_sync,
    COL_LENGTH(N'rocci121_toby.ExternalMatchReport', N'Player1Goals') AS player1_goals,
    COL_LENGTH(N'rocci121_toby.ExternalMatchReport', N'Player2Goals') AS player2_goals,
    (SELECT COUNT(*) FROM rocci121_toby.ExternalMatchReport) AS reports;
`;

interface SchemaCheck {
  rank_role_sync: number | null;
  player1_goals: number | null;
  player2_goals: number | null;
  reports: number;
}

await runOperation("ops:recharged-rating-switch", async ({ config, database, log }) => {
  if (step === "schema") {
    const before = await database.row<SchemaCheck>(SCHEMA_CHECK);
    const run = async (tx: Queries): Promise<SchemaCheck> => {
      await tx.execute(SCHEMA);
      const after = await tx.row<SchemaCheck>(SCHEMA_CHECK);
      if (!after?.rank_role_sync || after.player1_goals !== 1 || after.player2_goals !== 1) {
        throw new Error(`The schema is not as expected: ${JSON.stringify(after)}`);
      }
      if (after.reports !== before?.reports) throw new Error("The report count changed");
      return after;
    };
    const after = apply ? await database.transaction(run) : await rolledBack(database, run);
    return { step, applied: apply, before, after, ...(apply ? {} : { hint: "commit it with -- --apply" }) };
  }

  if (step === "dry-run") {
    const discordIds = [argument("--player1"), argument("--player2")];
    if (!discordIds.every((id) => /^\d{15,20}$/.test(id ?? "")) || discordIds[0] === discordIds[1]) {
      throw new Error("--player1 and --player2 need the Discord ids of two different existing profiles.");
    }
    const [player1, player2] = discordIds as [string, string];
    const settings = { guildId: config.discord.guildId || null, now: () => Date.now(), log };
    const result = await rolledBack(database, async (tx) => {
      const report = await tx.row<{ id: number }>(sql`
        INSERT INTO rocci121_toby.ExternalMatchReport
          (Source, Environment, ExternalMatchId, GameId, ModeCode, Player1DiscordId, Player1Score, Player1Goals,
           Player2DiscordId, Player2Score, Player2Goals, PlayedAtUtc, Status)
        OUTPUT INSERTED.Id AS id
        VALUES ('recharged', 'live', ${t.varchar(`dry-run-${String(Date.now())}`, 64)}, 1, '1v1',
          ${t.nvarchar(player1, 25)}, 1, 10, ${t.nvarchar(player2, 25)}, 0, 0,
          DATEADD(SECOND, -60, CAST(SYSUTCDATETIME() AS DATETIME2(0))), 'pending');
      `);
      if (!report) throw new Error("The synthetic report was not written");
      const rating = await rateReportInTransaction(tx, report.id, settings);
      if (rating.attempt.status !== "rated" || !rating.mirror) {
        throw new Error(`Not rated: ${JSON.stringify(rating.attempt)}`);
      }
      const mirror = await writeMirror(tx, rating.mirror);
      const ratedMatchId = rating.attempt.ratedMatchId;
      const [
        matches = [],
        changes = [],
        ratings = [],
        progress = [],
        roles = [],
        reports = [],
        syncs = [],
        legacy = [],
      ] = await tx.sets(sql`
          DECLARE @ratedMatchId INT = ${t.int(ratedMatchId)};
          SELECT Status, MatchNumber, SeasonMatchNumber, FirstTo, Team1Score, Team2Score, WinnerTeamNumber,
            CASE WHEN CompletedAtUtc IS NOT NULL AND ActivatedAtUtc = CompletedAtUtc THEN 1 ELSE 0 END AS times_ok,
            (SELECT COUNT(*) FROM rocci121_toby.RatedMatchParticipant WHERE RatedMatchId = @ratedMatchId) AS participants
          FROM rocci121_toby.RatedMatch WHERE Id = @ratedMatchId;
          SELECT TeamNumber, Outcome, EloBefore, EloAfter, EloDelta, RankBefore, RankAfter, PlacementBefore, PlacementAfter
          FROM rocci121_toby.CompetitiveRatingChange WHERE RatedMatchId = @ratedMatchId ORDER BY TeamNumber;
          SELECT rating.Elo, rating.RankNumber, rating.PlacementPlayed, rating.MatchWins, rating.MatchLosses
          FROM rocci121_toby.CompetitiveRatingChange change
          INNER JOIN rocci121_toby.CompetitivePlayerRating rating ON rating.SeasonId = change.SeasonId
            AND rating.PlayerId = change.PlayerId AND rating.GameId = change.GameId AND rating.ModeCode = change.ModeCode
          WHERE change.RatedMatchId = @ratedMatchId ORDER BY change.TeamNumber;
          SELECT COUNT(*) AS progress_rows
          FROM rocci121_toby.CompetitiveSeasonRewardProgress progress
          INNER JOIN rocci121_toby.CompetitiveRatingChange change ON change.RatedMatchId = @ratedMatchId
            AND progress.SeasonId = change.SeasonId AND progress.PlayerId = change.PlayerId
            AND progress.GameId = change.GameId AND progress.ModeCode = change.ModeCode;
          SELECT COUNT(*) AS role_requests
          FROM rocci121_toby.CompetitiveRankRoleSync role
          INNER JOIN rocci121_toby.CompetitiveRatingChange change ON change.RatedMatchId = @ratedMatchId
            AND role.PlayerId = change.PlayerId;
          SELECT Status, RatedMatchId FROM rocci121_toby.ExternalMatchReport WHERE Id = ${t.int(report.id)};
          SELECT SyncStatus, WhrRunnerStatus, LegacyMatchId,
            CASE WHEN LegacyStatsAppliedAtUtc IS NULL THEN 0 ELSE 1 END AS stats_applied
          FROM rocci121_toby.CompetitiveWhrSync WHERE RatedMatchId = @ratedMatchId;
          SELECT Score, P1Wins, P1Losses, Tournament, Stage, Channel, Notes
          FROM dbo.Match WHERE Notes = CONCAT(N'CompetitiveRatedMatch:', @ratedMatchId);
        `);
      return { attempt: rating.attempt, mirror, matches, changes, ratings, progress, roles, reports, syncs, legacy };
    });
    return { step, rolled_back: true, result };
  }

  throw new Error("Name a step: schema [--apply] or dry-run --player1 <discord id> --player2 <discord id>.");
});
