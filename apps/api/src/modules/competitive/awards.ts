// A season partition's awards (CompetitiveSeasonAwardResult and its players), as futbot computed them
// (competitiveRatingDao _rebuildAwardPartition, the SQL statement for statement): rebuilt from scratch when a season is
// finalized and when a rollback changes a completed season. Every award needs a finished placement on the player's
// final rating row of the season; a tie for the best value gives every tied player the award.

import type { Queries, Row } from "../../db/database.ts";
import { sql, t, type Statement } from "../../db/sql.ts";
import { MSC_GAME_ID, RECHARGED_FIRST_SEASON_ID } from "./rating.ts";

export interface AwardPartition {
  readonly seasonId: number;
  readonly gameId: number;
  readonly mode: string;
}

const AWARD_NAMES: Readonly<Record<string, string>> = {
  TOP_10: "Top 10",
  MOST_WINS: "Most Wins",
  BIGGEST_UPSET: "Biggest Upset",
  CLUTCH_PLAYER: "Clutch Player",
  SWEEP_SPECIALIST: "Sweep Specialist",
  COMEBACK_KING: "Comeback King",
  MOST_ACTIVE: "Most Active",
  IRON_PLAYER: "Iron Player",
  DUO_OF_THE_SEASON: "Duo of the Season",
};

/** futbot's formatAwardMetric: whole numbers as they are, others with two decimals, then the unit. */
export function formatAwardMetric(value: unknown, suffix = ""): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return suffix.trim();
  const formatted = Number.isInteger(number) ? String(number) : number.toFixed(2);
  return `${formatted}${suffix ? ` ${suffix}` : ""}`;
}

/** The partition as the batch's variables: every award statement reads @seasonId, @gameId and @mode. */
function partitionVariables({ seasonId, gameId, mode }: AwardPartition): Statement {
  return sql`DECLARE @seasonId INT = ${t.int(seasonId)};
    DECLARE @gameId INT = ${t.int(gameId)};
    DECLARE @mode NVARCHAR(4000) = ${mode};`;
}

/** The player's final rating row of the season must have finished placement (futbot's placedPlayerFilter). */
function placedPlayer(column: string): Statement {
  return sql`EXISTS (
      SELECT 1
      FROM rocci121_toby.CompetitivePlayerRating placed
      WHERE placed.SeasonId = @seasonId
        AND placed.GameId = @gameId
        AND placed.ModeCode = @mode
        AND placed.PlayerId = ${sql.raw(column)}
        AND placed.PlacementComplete = 1
    )`;
}

async function insertAwardResult(
  tx: Queries,
  partition: AwardPartition,
  award: {
    readonly code: string;
    readonly rankPosition?: number;
    readonly metricValue: unknown;
    readonly metricLabel: string | null;
    readonly ratedMatchId?: number | null;
    readonly playerIds: readonly number[];
  },
): Promise<number> {
  if (!award.playerIds.length) return 0;
  const name = AWARD_NAMES[award.code];
  if (!name) throw new Error(`Unknown competitive season award code '${award.code}'`);
  const inserted = await tx.row<{ id: number }>(sql`
    ${partitionVariables(partition)}
    INSERT INTO rocci121_toby.CompetitiveSeasonAwardResult (
      SeasonId, GameId, ModeCode, AwardCode, AwardName, RankPosition, MetricValue, MetricLabel, RatedMatchId
    )
    OUTPUT INSERTED.Id AS id
    VALUES (
      @seasonId, @gameId, @mode, ${award.code}, ${name}, ${award.rankPosition ?? 1}, ${Number(award.metricValue ?? 0)},
      ${award.metricLabel}, ${award.ratedMatchId ?? null}
    );
  `);
  if (!inserted) throw new Error(`The ${award.code} award result was not written`);
  for (const [index, playerId] of award.playerIds.entries()) {
    await tx.execute(sql`
      INSERT INTO rocci121_toby.CompetitiveSeasonAwardResultPlayer (AwardResultId, PlayerId, SlotNumber)
      VALUES (${inserted.id}, ${playerId}, ${index + 1});
    `);
  }
  return 1;
}

interface MetricRow extends Row {
  PlayerId: number;
  MetricValue: number;
}

async function insertTop10(tx: Queries, partition: AwardPartition): Promise<number> {
  const rows = await tx.rows<MetricRow & { Position: number }>(sql`
    ${partitionVariables(partition)}
    WITH ranked AS (
      SELECT
        ROW_NUMBER() OVER (ORDER BY Elo DESC, MatchWins DESC, MatchLosses ASC, UpdatedAtUtc ASC, PlayerId ASC) AS Position,
        PlayerId,
        Elo
      FROM rocci121_toby.CompetitivePlayerRating
      WHERE SeasonId = @seasonId
        AND GameId = @gameId
        AND ModeCode = @mode
        AND PlacementComplete = 1
        AND MatchWins + MatchLosses > 0
    )
    SELECT Position, PlayerId, CAST(Elo AS DECIMAL(19,4)) AS MetricValue
    FROM ranked
    WHERE Position <= 10
    ORDER BY Position ASC;
  `);
  let count = 0;
  for (const row of rows) {
    count += await insertAwardResult(tx, partition, {
      code: "TOP_10",
      rankPosition: row.Position,
      metricValue: row.MetricValue,
      metricLabel: formatAwardMetric(row.MetricValue, "ELO"),
      playerIds: [row.PlayerId],
    });
  }
  return count;
}

async function insertRatingMetricAward(
  tx: Queries,
  partition: AwardPartition,
  award: { readonly code: string; readonly metric: string; readonly where: string; readonly suffix: string },
): Promise<number> {
  const rows = await tx.rows<MetricRow>(sql`
    ${partitionVariables(partition)}
    WITH candidates AS (
      SELECT PlayerId, CAST(${sql.raw(award.metric)} AS DECIMAL(19,4)) AS MetricValue
      FROM rocci121_toby.CompetitivePlayerRating
      WHERE SeasonId = @seasonId
        AND GameId = @gameId
        AND ModeCode = @mode
        AND PlacementComplete = 1
        AND ${sql.raw(award.where)}
    ),
    best AS (
      SELECT MAX(MetricValue) AS MetricValue FROM candidates
    )
    SELECT candidates.PlayerId, candidates.MetricValue
    FROM candidates
    CROSS JOIN best
    WHERE best.MetricValue IS NOT NULL
      AND candidates.MetricValue = best.MetricValue
    ORDER BY candidates.PlayerId ASC;
  `);
  let count = 0;
  for (const row of rows) {
    count += await insertAwardResult(tx, partition, {
      code: award.code,
      metricValue: row.MetricValue,
      metricLabel: formatAwardMetric(row.MetricValue, award.suffix),
      playerIds: [row.PlayerId],
    });
  }
  return count;
}

async function insertBiggestUpset(tx: Queries, partition: AwardPartition): Promise<number> {
  const rows = await tx.rows<MetricRow & { RatedMatchId: number }>(sql`
    ${partitionVariables(partition)}
    WITH teamAverages AS (
      SELECT RatedMatchId, TeamNumber, AVG(EloBefore) AS AverageEloBefore
      FROM rocci121_toby.CompetitiveRatingChange
      WHERE SeasonId = @seasonId
        AND GameId = @gameId
        AND ModeCode = @mode
      GROUP BY RatedMatchId, TeamNumber
    ),
    upsets AS (
      SELECT
        crc.PlayerId,
        rm.Id AS RatedMatchId,
        CAST(loser.AverageEloBefore - winner.AverageEloBefore AS DECIMAL(19,4)) AS MetricValue
      FROM rocci121_toby.RatedMatch rm
      INNER JOIN rocci121_toby.CompetitiveRatingChange crc
        ON crc.RatedMatchId = rm.Id
       AND crc.TeamNumber = rm.WinnerTeamNumber
       AND crc.Outcome = 'win'
      INNER JOIN teamAverages winner
        ON winner.RatedMatchId = rm.Id
       AND winner.TeamNumber = rm.WinnerTeamNumber
      INNER JOIN teamAverages loser
        ON loser.RatedMatchId = rm.Id
       AND loser.TeamNumber <> rm.WinnerTeamNumber
      WHERE rm.SeasonId = @seasonId
        AND rm.GameId = @gameId
        AND rm.ModeCode = @mode
        AND rm.Status = 'completed'
        AND loser.AverageEloBefore > winner.AverageEloBefore
        AND ${placedPlayer("crc.PlayerId")}
    ),
    best AS (
      SELECT MAX(MetricValue) AS MetricValue FROM upsets
    )
    SELECT upsets.PlayerId, upsets.RatedMatchId, upsets.MetricValue
    FROM upsets
    CROSS JOIN best
    WHERE best.MetricValue IS NOT NULL
      AND upsets.MetricValue = best.MetricValue
    ORDER BY upsets.RatedMatchId ASC, upsets.PlayerId ASC;
  `);
  let count = 0;
  for (const row of rows) {
    count += await insertAwardResult(tx, partition, {
      code: "BIGGEST_UPSET",
      metricValue: row.MetricValue,
      metricLabel: formatAwardMetric(row.MetricValue, "ELO underdog"),
      ratedMatchId: row.RatedMatchId,
      playerIds: [row.PlayerId],
    });
  }
  return count;
}

/** The most match wins of one kind (the condition reads the match as rm). */
async function insertMatchCountAward(
  tx: Queries,
  partition: AwardPartition,
  award: { readonly code: string; readonly condition: Statement; readonly suffix: string },
): Promise<number> {
  const rows = await tx.rows<MetricRow>(sql`
    ${partitionVariables(partition)}
    WITH candidates AS (
      SELECT crc.PlayerId, CAST(COUNT(*) AS DECIMAL(19,4)) AS MetricValue
      FROM rocci121_toby.RatedMatch rm
      INNER JOIN rocci121_toby.CompetitiveRatingChange crc
        ON crc.RatedMatchId = rm.Id
       AND crc.TeamNumber = rm.WinnerTeamNumber
       AND crc.Outcome = 'win'
      WHERE rm.SeasonId = @seasonId
        AND rm.GameId = @gameId
        AND rm.ModeCode = @mode
        AND rm.Status = 'completed'
        AND ${placedPlayer("crc.PlayerId")}
        AND ${award.condition}
      GROUP BY crc.PlayerId
    ),
    best AS (
      SELECT MAX(MetricValue) AS MetricValue FROM candidates
    )
    SELECT candidates.PlayerId, candidates.MetricValue
    FROM candidates
    CROSS JOIN best
    WHERE best.MetricValue IS NOT NULL
      AND candidates.MetricValue = best.MetricValue
    ORDER BY candidates.PlayerId ASC;
  `);
  let count = 0;
  for (const row of rows) {
    count += await insertAwardResult(tx, partition, {
      code: award.code,
      metricValue: row.MetricValue,
      metricLabel: formatAwardMetric(row.MetricValue, award.suffix),
      playerIds: [row.PlayerId],
    });
  }
  return count;
}

async function insertDuoOfTheSeason(tx: Queries, partition: AwardPartition): Promise<number> {
  const rows = await tx.rows<{ PlayerId1: number; PlayerId2: number; MetricValue: number }>(sql`
    ${partitionVariables(partition)}
    WITH winningPairs AS (
      SELECT
        CASE WHEN p1.PlayerId < p2.PlayerId THEN p1.PlayerId ELSE p2.PlayerId END AS PlayerId1,
        CASE WHEN p1.PlayerId < p2.PlayerId THEN p2.PlayerId ELSE p1.PlayerId END AS PlayerId2
      FROM rocci121_toby.RatedMatch rm
      INNER JOIN rocci121_toby.RatedMatchParticipant p1
        ON p1.RatedMatchId = rm.Id
       AND p1.TeamNumber = rm.WinnerTeamNumber
      INNER JOIN rocci121_toby.RatedMatchParticipant p2
        ON p2.RatedMatchId = rm.Id
       AND p2.TeamNumber = rm.WinnerTeamNumber
       AND p2.PlayerId <> p1.PlayerId
      WHERE rm.SeasonId = @seasonId
        AND rm.GameId = @gameId
        AND rm.ModeCode = @mode
        AND rm.Status = 'completed'
        AND rm.ModeCode = '2v2'
        AND ${placedPlayer("p1.PlayerId")}
        AND ${placedPlayer("p2.PlayerId")}
    ),
    candidates AS (
      SELECT PlayerId1, PlayerId2, CAST(COUNT(*) / 2 AS DECIMAL(19,4)) AS MetricValue
      FROM winningPairs
      GROUP BY PlayerId1, PlayerId2
    ),
    best AS (
      SELECT MAX(MetricValue) AS MetricValue FROM candidates
    )
    SELECT candidates.PlayerId1, candidates.PlayerId2, candidates.MetricValue
    FROM candidates
    CROSS JOIN best
    WHERE best.MetricValue IS NOT NULL
      AND candidates.MetricValue = best.MetricValue
      AND candidates.MetricValue > 0
    ORDER BY candidates.PlayerId1 ASC, candidates.PlayerId2 ASC;
  `);
  let count = 0;
  for (const row of rows) {
    count += await insertAwardResult(tx, partition, {
      code: "DUO_OF_THE_SEASON",
      metricValue: row.MetricValue,
      metricLabel: formatAwardMetric(row.MetricValue, "duo wins"),
      playerIds: [row.PlayerId1, row.PlayerId2],
    });
  }
  return count;
}

/**
 * MSC 1v1 from the first Recharged season on is Recharged's RANKED, one game per match (owner, 2026-12-04): no Clutch
 * Player, as every win would count, and a sweep is a win without a goal against (10-0), by the goals of the match's
 * Recharged report. Older seasons, MSC 2v2 and the other games keep the game-based rules.
 */
export function isRechargedPartition({ seasonId, gameId, mode }: AwardPartition): boolean {
  return gameId === MSC_GAME_ID && mode === "1v1" && seasonId >= RECHARGED_FIRST_SEASON_ID;
}

/** Deletes the partition's awards and writes them again; answers how many award results it wrote. */
export async function rebuildAwardPartition(tx: Queries, partition: AwardPartition): Promise<number> {
  await tx.execute(sql`
    ${partitionVariables(partition)}
    DELETE playerRows
    FROM rocci121_toby.CompetitiveSeasonAwardResultPlayer playerRows
    INNER JOIN rocci121_toby.CompetitiveSeasonAwardResult result ON result.Id = playerRows.AwardResultId
    WHERE result.SeasonId = @seasonId AND result.GameId = @gameId AND result.ModeCode = @mode;
    DELETE FROM rocci121_toby.CompetitiveSeasonAwardResult
    WHERE SeasonId = @seasonId AND GameId = @gameId AND ModeCode = @mode;
  `);
  const recharged = isRechargedPartition(partition);
  let count = 0;
  count += await insertTop10(tx, partition);
  count += await insertRatingMetricAward(tx, partition, {
    code: "MOST_WINS",
    metric: "MatchWins",
    where: "MatchWins > 0",
    suffix: "wins",
  });
  count += await insertBiggestUpset(tx, partition);
  if (!recharged) {
    count += await insertMatchCountAward(tx, partition, {
      code: "CLUTCH_PLAYER",
      condition: sql`(CASE WHEN rm.WinnerTeamNumber = 1 THEN rm.Team2Score ELSE rm.Team1Score END) = rm.FirstTo - 1`,
      suffix: "clutch wins",
    });
  }
  count += await insertMatchCountAward(tx, partition, {
    code: "SWEEP_SPECIALIST",
    // The report is read without range locks: a rated report never changes, so reports stored meanwhile are not held up.
    condition: recharged
      ? sql`EXISTS (
          SELECT 1
          FROM rocci121_toby.ExternalMatchReport report WITH (READCOMMITTEDLOCK)
          WHERE report.RatedMatchId = rm.Id
            AND (CASE WHEN rm.WinnerTeamNumber = 1 THEN report.Player2Goals ELSE report.Player1Goals END) = 0
            AND (CASE WHEN rm.WinnerTeamNumber = 1 THEN report.Player1Goals ELSE report.Player2Goals END) > 0
        )`
      : sql`rm.FirstTo > 1
          AND (CASE WHEN rm.WinnerTeamNumber = 1 THEN rm.Team2Score ELSE rm.Team1Score END) <= rm.FirstTo - 2`,
    suffix: "sweeps",
  });
  count += await insertMatchCountAward(tx, partition, {
    code: "COMEBACK_KING",
    condition: sql`EXISTS (
        SELECT 1
        FROM rocci121_toby.RatedMatchGame firstGame
        WHERE firstGame.RatedMatchId = rm.Id
          AND firstGame.GameNumber = 1
          AND firstGame.WinnerTeamNumber <> rm.WinnerTeamNumber
      )`,
    suffix: "comeback wins",
  });
  count += await insertRatingMetricAward(tx, partition, {
    code: "MOST_ACTIVE",
    metric: "MatchWins + MatchLosses",
    where: "MatchWins + MatchLosses > 0",
    suffix: "matches",
  });
  count += await insertRatingMetricAward(tx, partition, {
    code: "IRON_PLAYER",
    metric: "MatchWins + MatchLosses",
    where: "MatchWins + MatchLosses > 0 AND MatchWins * 2 >= MatchWins + MatchLosses",
    suffix: "matches",
  });
  if (partition.mode === "2v2") count += await insertDuoOfTheSeason(tx, partition);
  return count;
}
