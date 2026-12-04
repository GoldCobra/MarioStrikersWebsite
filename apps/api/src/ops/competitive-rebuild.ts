// npm run ops:competitive-rebuild -- <command> [--apply]: the engine's maintenance (docs/adr/0020), futbot's former
// scripts (rebuildRatingPartition, rebuildCompetitiveSeasonAwards, backfillLegacyReportsToCompetitive). Without --apply
// every write runs in a transaction that is rolled back at its end, so a dry run reports exactly what would change.
//
//   partition --season <id> --game <id> --mode <1v1|2v2>
//       replays the partition and rewrites its change, rating and reward rows (a completed season: earned tiers and
//       awards too), as a rollback does
//   awards --season <id>
//       writes a completed season's awards again, partition by partition
//   import-legacy [--season <id>] [--since <ISO date>] [--singles-only]
//       rates legacy results reported late with their real date (dbo.Match / dbo.MultiMatch rows of the season without
//       a rated match): every candidate is checked first, then in ONE transaction each becomes manual:<1|2>:<legacy id>
//       completed at its MatchDate, every affected partition is rebuilt and futbot is asked to set the 1v1 players'
//       rank roles (CompetitiveRankRoleSync); all of it or nothing.
//       ⚠ A rebuild takes each player's season start from their earliest change: a player whose only earlier changes
//       lie after an imported date gets the values of that later match as their start. Compare each affected player's
//       first change before and after; fix a wrong start in that one row and rebuild again.

import type { Queries, Row } from "../db/database.ts";
import { sql, t } from "../db/sql.ts";
import { rebuildAwardPartition } from "../modules/competitive/awards.ts";
import { SEASON_TRANSITION_LOCK, rebuildLockResource, takeAppLock } from "../modules/competitive/locks.ts";
import { RATING_LOCK_TIMEOUT_MS, type Partition } from "../modules/competitive/match-rating.ts";
import { createRatedMatch, type NewMatchPlayer } from "../modules/competitive/reports.ts";
import { ROLLBACK_LOCK_TIMEOUT_MS, rebuildPartitionInTransaction } from "../modules/competitive/rollback.ts";
import { runOperation } from "./run-operation.ts";

const argv = process.argv.slice(2);
const [command] = argv;
const apply = argv.includes("--apply");
const option = (name: string): string | null => {
  const index = argv.indexOf(name);
  return index >= 0 ? (argv[index + 1] ?? null) : null;
};
const integerOption = (name: string): number | null => {
  const value = option(name);
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`${name} needs a positive whole number`);
  return number;
};

/** Thrown at the end of a dry run's transaction so it rolls back; carries what the run did. */
class DryRun extends Error {
  readonly result: unknown;

  constructor(result: unknown) {
    super("dry run");
    this.result = result;
  }
}

async function seasonCompleted(tx: Queries, seasonId: number): Promise<boolean> {
  const season = await tx.row<{ is_completed: boolean }>(sql`
    SELECT TOP 1 IsCompleted AS is_completed FROM rocci121_toby.CompetitiveSeason WHERE Id = ${t.int(seasonId)};
  `);
  if (!season) throw new Error(`Competitive season ${String(seasonId)} does not exist`);
  return season.is_completed;
}

/** One partition rebuilt (futbot's rebuildRatingPartition): the season steps and ratings are kept out meanwhile. */
async function rebuildOne(tx: Queries, partition: Partition) {
  await takeAppLock(tx, SEASON_TRANSITION_LOCK, "Shared", RATING_LOCK_TIMEOUT_MS);
  await takeAppLock(
    tx,
    rebuildLockResource(partition.seasonId, partition.gameId, partition.mode),
    "Exclusive",
    ROLLBACK_LOCK_TIMEOUT_MS,
  );
  const completed = await seasonCompleted(tx, partition.seasonId);
  const counts = await rebuildPartitionInTransaction(tx, partition, { writeFinalRewards: completed });
  const awards = completed ? await rebuildAwardPartition(tx, partition) : 0;
  return { ...partition, ...counts, recalculatedAwardResultCount: awards };
}

interface Candidate extends Row {
  legacy_id: number;
  kind: "1v1" | "2v2";
  game_id: number;
  match_date: Date;
  team1_score: number;
  team2_score: number;
  server_id: string | null;
  players: string;
}

await runOperation("ops:competitive-rebuild", async ({ database }) => {
  /** Runs `work` in a transaction that commits only with --apply. */
  async function run<T>(work: (tx: Queries) => Promise<T>, options: { skipPlayerActivity?: boolean } = {}): Promise<T> {
    try {
      return await database.transaction(async (tx) => {
        const result = await work(tx);
        if (!apply) throw new DryRun(result);
        return result;
      }, options);
    } catch (error) {
      if (error instanceof DryRun) return error.result as T;
      throw error;
    }
  }

  if (command === "partition") {
    const seasonId = integerOption("--season");
    const gameId = integerOption("--game");
    const mode = option("--mode");
    if (!seasonId || !gameId || (mode !== "1v1" && mode !== "2v2")) {
      throw new Error("partition needs --season <id> --game <id> --mode <1v1|2v2>");
    }
    const result = await run((tx) => rebuildOne(tx, { seasonId, gameId, mode }), { skipPlayerActivity: true });
    return { applied: apply, rebuilt: result };
  }

  if (command === "awards") {
    const seasonId = integerOption("--season");
    if (!seasonId) throw new Error("awards needs --season <id>");
    const partitions = await database.rows<{ game_id: number; mode: string }>(sql`
      SELECT DISTINCT rm.GameId AS game_id, rm.ModeCode AS mode
      FROM rocci121_toby.RatedMatch rm
      WHERE rm.SeasonId = ${t.int(seasonId)} AND rm.Status = 'completed'
      ORDER BY rm.GameId, rm.ModeCode;
    `);
    const results = [];
    for (const { game_id: gameId, mode } of partitions) {
      results.push(
        await run(async (tx) => {
          if (!(await seasonCompleted(tx, seasonId))) {
            throw new Error(`Competitive season ${String(seasonId)} is not completed; its awards cannot be rebuilt`);
          }
          await takeAppLock(
            tx,
            `competitive-season-awards:${String(seasonId)}:${String(gameId)}:${mode}`,
            "Exclusive",
            15_000,
          );
          return { gameId, mode, insertedAwardResults: await rebuildAwardPartition(tx, { seasonId, gameId, mode }) };
        }),
      );
    }
    return { applied: apply, seasonId, partitions: results };
  }

  if (command === "import-legacy") {
    const seasonArg = integerOption("--season");
    const season = await database.row<{ id: number; name: string; start: Date; end: Date }>(sql`
      SELECT TOP 1 Id AS id, DisplayName AS name, StartDateUtc AS start, EndDateUtc AS [end]
      FROM rocci121_toby.CompetitiveSeason
      WHERE ${seasonArg ? sql`Id = ${t.int(seasonArg)}` : sql`IsActive = 1`}
      ORDER BY Id DESC;
    `);
    if (!season)
      throw new Error(
        seasonArg ? `CompetitiveSeason ${String(seasonArg)} not found.` : "No active CompetitiveSeason found.",
      );
    const sinceText = option("--since");
    const since = sinceText ? new Date(sinceText) : season.start;
    if (Number.isNaN(since.getTime())) throw new Error(`Invalid --since: ${String(sinceText)}`);
    const singlesOnly = argv.includes("--singles-only");
    // futbot's candidates: results of the season (from --since on) that no rated match covers and no mirror came from.
    const candidates = await database.rows<Candidate>(sql`
      DECLARE @since DATETIME2 = ${t.dateTime2(since)};
      DECLARE @start DATETIME2 = ${t.dateTime2(season.start)};
      DECLARE @end DATETIME2 = ${t.dateTime2(season.end)};
      SELECT legacy_id, kind, game_id, match_date, team1_score, team2_score, server_id, players FROM (
        SELECT m.[Match] AS legacy_id, '1v1' AS kind, m.GameType AS game_id, m.MatchDate AS match_date,
          m.P1Wins AS team1_score, m.P1Losses AS team2_score, m.ServerID AS server_id,
          CONCAT(m.Player1, ':', p1.DiscordID, ':1:1,', m.Player2, ':', p2.DiscordID, ':2:1') AS players
        FROM dbo.[Match] m
        INNER JOIN dbo.Player p1 ON p1.ID = m.Player1
        INNER JOIN dbo.Player p2 ON p2.ID = m.Player2
        LEFT JOIN rocci121_toby.CompetitiveWhrSync sync ON sync.LegacyMatchId = m.[Match]
        LEFT JOIN rocci121_toby.RatedMatch existing ON existing.MatchCode = CONCAT('manual:1:', CONVERT(VARCHAR(20), m.[Match]))
        WHERE m.MatchDate >= @since AND m.MatchDate >= @start AND m.MatchDate < @end AND m.GameType IN (1, 2, 3)
          AND ISNULL(m.FutureMatch, 0) = 0 AND sync.RatedMatchId IS NULL AND existing.Id IS NULL
          AND (m.Notes IS NULL OR m.Notes NOT LIKE 'CompetitiveRatedMatch:%')
        ${
          singlesOnly
            ? sql``
            : sql`UNION ALL
        SELECT mm.ID, '2v2', mm.GameType, mm.MatchDate, mm.Team1Wins, mm.Team1Losses, mm.ServerID,
          CONCAT(mm.Player1, ':', p1.DiscordID, ':1:1,', mm.Player2, ':', p2.DiscordID, ':1:0,',
            mm.Player5, ':', p5.DiscordID, ':2:1,', mm.Player6, ':', p6.DiscordID, ':2:0')
        FROM dbo.MultiMatch mm
        INNER JOIN dbo.Player p1 ON p1.ID = mm.Player1
        INNER JOIN dbo.Player p2 ON p2.ID = mm.Player2
        INNER JOIN dbo.Player p5 ON p5.ID = mm.Player5
        INNER JOIN dbo.Player p6 ON p6.ID = mm.Player6
        LEFT JOIN rocci121_toby.CompetitiveWhrSync sync ON sync.LegacyMultiMatchId = mm.ID
        LEFT JOIN rocci121_toby.RatedMatch existing ON existing.MatchCode = CONCAT('manual:2:', CONVERT(VARCHAR(20), mm.ID))
        WHERE mm.MatchDate >= @since AND mm.MatchDate >= @start AND mm.MatchDate < @end AND mm.GameType IN (1, 2, 3)
          AND ISNULL(mm.FutureMatch, 0) = 0 AND sync.RatedMatchId IS NULL AND existing.Id IS NULL`
        }
      ) candidates
      ORDER BY match_date ASC, legacy_id ASC;
    `);
    const listed = candidates.map((candidate) => ({
      legacyId: candidate.legacy_id,
      kind: candidate.kind,
      gameId: candidate.game_id,
      date: candidate.match_date.toISOString(),
      score: `${String(candidate.team1_score)}-${String(candidate.team2_score)}`,
    }));
    // Every candidate is checked before anything is written: a draw or a broken player list stops the whole import.
    const prepared = candidates.map((candidate) => {
      if (candidate.team1_score === candidate.team2_score) {
        throw new Error(`Legacy ${candidate.kind} ${String(candidate.legacy_id)} is a draw and cannot be imported.`);
      }
      const players: NewMatchPlayer[] = candidate.players.split(",").map((entry) => {
        const [playerId, discordId, teamNumber, representative] = entry.split(":");
        return {
          playerId: Number(playerId),
          discordId: discordId ?? "",
          teamNumber: Number(teamNumber),
          representative: representative === "1",
        };
      });
      if (
        new Set(players.map((player) => player.playerId)).size !== players.length ||
        players.some((p) => !p.discordId)
      ) {
        throw new Error(`Legacy ${candidate.kind} ${String(candidate.legacy_id)} has a missing or repeated player.`);
      }
      return {
        candidate,
        players,
        partition: { seasonId: season.id, gameId: candidate.game_id, mode: candidate.kind },
      };
    });
    // The imports, the rebuild of every partition they touch and the rank role requests in ONE transaction: all of it
    // or nothing. Without --apply it runs completely and is rolled back at its end.
    const result = await run(
      async (tx) => {
        await takeAppLock(tx, SEASON_TRANSITION_LOCK, "Shared", RATING_LOCK_TIMEOUT_MS);
        const imported = [];
        const partitions = new Map<string, Partition>();
        const oneVOnePlayers = new Set<number>();
        for (const { candidate, players, partition } of prepared) {
          const created = await createRatedMatch(tx, {
            partition,
            matchCode: `manual:${candidate.kind === "1v1" ? "1" : "2"}:${String(candidate.legacy_id)}`,
            players,
            team1Score: candidate.team1_score,
            team2Score: candidate.team2_score,
            guildId: candidate.server_id,
            channelId: null,
            completedAt: candidate.match_date,
            legacy:
              candidate.kind === "1v1"
                ? { legacyMatchId: candidate.legacy_id, legacyMultiMatchId: null }
                : { legacyMatchId: null, legacyMultiMatchId: candidate.legacy_id },
          });
          imported.push({
            legacyId: candidate.legacy_id,
            ratedMatchId: created.matchId,
            matchNumber: created.matchNumber,
          });
          partitions.set(`${String(partition.gameId)}:${partition.mode}`, partition);
          if (candidate.kind === "1v1") for (const player of players) oneVOnePlayers.add(player.playerId);
        }
        const rebuilds = [];
        for (const partition of partitions.values()) rebuilds.push(await rebuildOne(tx, partition));
        // futbot sets the rank roles of the players whose 1v1 ratings moved (its tick works the requests off).
        for (const playerId of oneVOnePlayers) {
          await tx.execute(sql`
            UPDATE rocci121_toby.CompetitiveRankRoleSync WITH (UPDLOCK, HOLDLOCK)
            SET SeasonId = ${t.int(season.id)}, RequestedAtUtc = SYSUTCDATETIME()
            WHERE PlayerId = ${t.int(playerId)};
            IF @@ROWCOUNT = 0
              INSERT INTO rocci121_toby.CompetitiveRankRoleSync (PlayerId, SeasonId) VALUES (${t.int(playerId)}, ${t.int(season.id)});
          `);
        }
        return { imported, rebuilds, rankRoleRequests: oneVOnePlayers.size };
      },
      { skipPlayerActivity: true },
    );
    return { applied: apply, season: season.name, since: since.toISOString(), candidates: listed, ...result };
  }

  throw new Error("Use: partition --season <id> --game <id> --mode <1v1|2v2> | awards --season <id> | import-legacy");
});
