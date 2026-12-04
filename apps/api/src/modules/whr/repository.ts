// The legacy WHR tables (futbot's LegacyWhrDao) and the WHR runner's state in CompetitiveWhrSync (the runner part of
// futbot's CompetitiveWhrSyncDao), statement for statement. WHR works on UTC days, counted in SQL from 2000-01-01 (the
// literal in the statements) and written back as midnight datetimes. Input rule: every reported 1v1 result of the game
// (all tournaments and report paths), except FutureMatch rows and results without a single game.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t, type Statement } from "../../db/sql.ts";
import type { StoredDay, WhrDiff, WhrMatch } from "./math.ts";

/** dbo.Match.GameType and CompetitiveGame.Id share their ids: 1 MSC, 2 SMS, 3 MSBL. */
export const WHR_GAME_TYPES: readonly number[] = Object.freeze([1, 2, 3]);
export const WHR_GAME_CODES: Readonly<Record<number, string>> = Object.freeze({ 1: "MSC", 2: "SMS", 3: "MSBL" });
/** A 'running' row only counts as waiting again once it is clearly abandoned. */
const STALE_RUNNING_MINUTES = 30;

// Rows still waiting for a WHR recalculation.
const RUNNER_BACKLOG_PREDICATE = sql.raw(`SyncStatus IN ('synced','rolled_back')
  AND (
    WhrRunnerStatus IN ('pending_external_runner','failed','not_configured')
    OR (WhrRunnerStatus = 'running' AND LastAttemptAtUtc < DATEADD(minute, -${String(STALE_RUNNING_MINUTES)}, SYSUTCDATETIME()))
  )`);

const FINGERPRINT_SELECT = sql.raw(`
  SELECT COUNT_BIG(*) AS MatchCount,
    MAX([Match]) AS MaxMatchId,
    CHECKSUM_AGG(BINARY_CHECKSUM([Match], Player1, Player2, P1Wins, P1Losses, MatchDate, FutureMatch)) AS MatchChecksum
  FROM dbo.Match
  WHERE GameType = @gameType`);

interface FingerprintRow extends Row {
  MatchCount: string | number | null;
  MaxMatchId: number | null;
  MatchChecksum: number | null;
}

function toFingerprint(row: FingerprintRow | undefined): string {
  if (!row) return "0:0:0";
  return `${String(Number(row.MatchCount ?? 0))}:${String(row.MaxMatchId ?? 0)}:${String(row.MatchChecksum ?? 0)}`;
}

const gameVariable = (gameType: number): Statement => sql`DECLARE @gameType INT = ${t.int(gameType)};`;

/** One game's results as a cheap fingerprint: a change means the history needs a recalculation. */
export async function getMatchFingerprint(db: Queries, gameType: number): Promise<string> {
  return toFingerprint(await db.row<FingerprintRow>(sql`${gameVariable(gameType)} ${FINGERPRINT_SELECT};`));
}

export interface WhrGameState {
  readonly gameType: number;
  readonly fingerprint: string;
  /** The game's results in a stable order (MatchDate, Match id): the computation depends on it. */
  readonly matches: WhrMatch[];
  readonly history: StoredDay[];
  readonly ratings: { playerId: number; ratingElo: number }[];
}

/** Everything a from-scratch recalculation needs, in one batch so the fingerprint belongs to the matches. */
export async function loadGameState(db: Queries, gameType: number): Promise<WhrGameState> {
  const [fingerprintRows = [], matchRows = [], historyRows = [], ratingRows = []] = await db.sets(sql`
    ${gameVariable(gameType)}
    ${FINGERPRINT_SELECT};

    SELECT [Match] AS MatchId, Player1, Player2, P1Wins, P1Losses,
      DATEDIFF(day, '2000-01-01', CAST(MatchDate AS date)) AS DayNumber
    FROM dbo.Match
    WHERE GameType = @gameType AND FutureMatch = 0 AND P1Wins + P1Losses > 0
    ORDER BY MatchDate ASC, [Match] ASC;

    SELECT Player, DATEDIFF(day, '2000-01-01', CAST(MatchDate AS date)) AS DayNumber, RatingWHR
    FROM dbo.WhrRatingHistory
    WHERE GameType = @gameType;

    SELECT Player, RatingWHR
    FROM dbo.PlayerStats
    WHERE GameType = @gameType;
  `);
  return {
    gameType,
    fingerprint: toFingerprint(fingerprintRows[0] as FingerprintRow | undefined),
    matches: (
      matchRows as { Player1: number; Player2: number; P1Wins: number; P1Losses: number; DayNumber: number }[]
    ).map((row) => ({
      player1: row.Player1,
      player2: row.Player2,
      p1Wins: row.P1Wins,
      p1Losses: row.P1Losses,
      day: row.DayNumber,
    })),
    history: (historyRows as { Player: number; DayNumber: number; RatingWHR: number }[]).map((row) => ({
      playerId: row.Player,
      day: row.DayNumber,
      ratingElo: row.RatingWHR,
    })),
    // futbot read a missing rating with Number(), as 0.
    ratings: (ratingRows as { Player: number; RatingWHR: number | null }[]).map((row) => ({
      playerId: row.Player,
      ratingElo: row.RatingWHR ?? 0,
    })),
  };
}

/** What a write did, in futbot's counts. */
export interface WhrWriteCounts {
  readonly historyDeleted: number;
  readonly historyUpdated: number;
  readonly historyInserted: number;
  readonly statsInserted: number;
  readonly ratingsUpdated: number;
}

export const NOTHING_WRITTEN: WhrWriteCounts = Object.freeze({
  historyDeleted: 0,
  historyUpdated: 0,
  historyInserted: 0,
  statsInserted: 0,
  ratingsUpdated: 0,
});

interface CountsRow extends Row {
  HistoryDeleted: number;
  HistoryUpdated: number;
  HistoryInserted: number;
  StatsInserted: number;
  RatingsUpdated: number;
}

function toCounts(row: CountsRow | undefined): WhrWriteCounts {
  return {
    historyDeleted: row?.HistoryDeleted ?? 0,
    historyUpdated: row?.HistoryUpdated ?? 0,
    historyInserted: row?.HistoryInserted ?? 0,
    statsInserted: row?.StatsInserted ?? 0,
    ratingsUpdated: row?.RatingsUpdated ?? 0,
  };
}

// Both writers fill the same temp tables: #WhrHistory holds history rows, #WhrRatings the final ratings.
function loadTempTables(
  history: readonly StoredDay[],
  ratings: readonly { playerId: number; ratingElo: number }[],
): Statement {
  return sql`
    DECLARE @historyDeleted INT = 0, @historyUpdated INT = 0, @historyInserted INT = 0,
      @statsInserted INT = 0, @ratingsUpdated INT = 0;

    CREATE TABLE #WhrHistory (
      Player INT NOT NULL,
      MatchDate DATETIME2 NOT NULL,
      RatingWHR NUMERIC(19,9) NOT NULL,
      PRIMARY KEY (Player, MatchDate)
    );
    INSERT INTO #WhrHistory (Player, MatchDate, RatingWHR)
    SELECT Player, DATEADD(day, DayNumber, CAST('2000-01-01' AS DATETIME2)), RatingWHR
    FROM OPENJSON(${t.nvarcharMax(JSON.stringify(history.map((row) => [row.playerId, row.day, row.ratingElo])))})
      WITH (Player INT '$[0]', DayNumber INT '$[1]', RatingWHR NUMERIC(19,9) '$[2]');

    CREATE TABLE #WhrRatings (
      Player INT NOT NULL PRIMARY KEY,
      RatingWHR NUMERIC(19,9) NOT NULL
    );
    INSERT INTO #WhrRatings (Player, RatingWHR)
    SELECT Player, RatingWHR
    FROM OPENJSON(${t.nvarcharMax(JSON.stringify(ratings.map((row) => [row.playerId, row.ratingElo])))})
      WITH (Player INT '$[0]', RatingWHR NUMERIC(19,9) '$[1]');
  `;
}

const WRITE_RATINGS = sql`
  INSERT INTO dbo.PlayerStats (Player, GameType)
  SELECT r.Player, @gameType
  FROM #WhrRatings r
  WHERE NOT EXISTS (SELECT 1 FROM dbo.PlayerStats ps WHERE ps.Player = r.Player AND ps.GameType = @gameType);
  SET @statsInserted = @@ROWCOUNT;

  UPDATE ps
  SET RatingWHR = r.RatingWHR
  FROM dbo.PlayerStats ps
  INNER JOIN #WhrRatings r ON r.Player = ps.Player
  WHERE ps.GameType = @gameType AND ps.RatingWHR <> r.RatingWHR;
  SET @ratingsUpdated = @@ROWCOUNT;

  SELECT @historyDeleted AS HistoryDeleted, @historyUpdated AS HistoryUpdated, @historyInserted AS HistoryInserted,
    @statsInserted AS StatsInserted, @ratingsUpdated AS RatingsUpdated;
`;

/** Writes only the differences of a full recalculation (the runner's automatic runs). */
export async function applyDiff(db: Database, gameType: number, diff: WhrDiff): Promise<WhrWriteCounts> {
  return db.transaction(async (tx) =>
    toCounts(
      await tx.row<CountsRow>(sql`
        ${gameVariable(gameType)}
        ${loadTempTables(diff.upserts, diff.ratingUpdates)}

        DELETE h
        FROM dbo.WhrRatingHistory h
        INNER JOIN OPENJSON(${t.nvarcharMax(JSON.stringify(diff.deletes.map((row) => [row.playerId, row.day])))})
          WITH (Player INT '$[0]', DayNumber INT '$[1]') d
          ON d.Player = h.Player
         AND h.MatchDate = DATEADD(day, d.DayNumber, CAST('2000-01-01' AS DATETIME2))
        WHERE h.GameType = @gameType;
        SET @historyDeleted = @@ROWCOUNT;

        UPDATE h
        SET RatingWHR = w.RatingWHR
        FROM dbo.WhrRatingHistory h
        INNER JOIN #WhrHistory w ON w.Player = h.Player AND w.MatchDate = h.MatchDate
        WHERE h.GameType = @gameType AND h.RatingWHR <> w.RatingWHR;
        SET @historyUpdated = @@ROWCOUNT;

        INSERT INTO dbo.WhrRatingHistory (Player, GameType, MatchDate, RatingWHR)
        SELECT w.Player, @gameType, w.MatchDate, w.RatingWHR
        FROM #WhrHistory w
        WHERE NOT EXISTS (
          SELECT 1 FROM dbo.WhrRatingHistory h
          WHERE h.Player = w.Player AND h.GameType = @gameType AND h.MatchDate = w.MatchDate
        );
        SET @historyInserted = @@ROWCOUNT;
        ${WRITE_RATINGS}
      `),
    ),
  );
}

/** Replaces a game's whole history and sets the rating of every PlayerStats row (a one-time rebuild). */
export async function rebuildGame(
  db: Database,
  gameType: number,
  rebuild: {
    readonly history: readonly StoredDay[];
    readonly ratings: readonly { playerId: number; ratingElo: number }[];
  },
): Promise<WhrWriteCounts> {
  return db.transaction(async (tx) =>
    toCounts(
      await tx.row<CountsRow>(sql`
        ${gameVariable(gameType)}
        ${loadTempTables(rebuild.history, rebuild.ratings)}

        DELETE FROM dbo.WhrRatingHistory WHERE GameType = @gameType;
        SET @historyDeleted = @@ROWCOUNT;

        INSERT INTO dbo.WhrRatingHistory (Player, GameType, MatchDate, RatingWHR)
        SELECT Player, @gameType, MatchDate, RatingWHR
        FROM #WhrHistory;
        SET @historyInserted = @@ROWCOUNT;
        ${WRITE_RATINGS}
      `),
    ),
  );
}

/** The waiting sync rows per game (the runner recalculates a game with any). */
export async function getRunnerBacklogByGame(db: Queries, mode: string): Promise<Map<number, number>> {
  const rows = await db.rows<{ GameId: number; BacklogCount: number }>(sql`
    SELECT GameId, COUNT(*) AS BacklogCount
    FROM rocci121_toby.CompetitiveWhrSync
    WHERE ModeCode = ${t.varchar(mode, 10)} AND ${RUNNER_BACKLOG_PREDICATE}
    GROUP BY GameId;
  `);
  return new Map(rows.map((row) => [row.GameId, row.BacklogCount]));
}

// futbot's truncateError.
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1000);
  return typeof error === "string" ? error.slice(0, 1000) : "Unknown WHR/TST runner failure";
}

async function updateGameRunnerStatus(
  db: Queries,
  gameId: number,
  mode: string,
  set: Statement,
  predicate: Statement,
): Promise<number> {
  const [updatedRows = 0] = await db.execute(sql`
    UPDATE rocci121_toby.CompetitiveWhrSync
    SET ${set},
      LastAttemptAtUtc = SYSUTCDATETIME(),
      UpdatedAtUtc = SYSUTCDATETIME()
    WHERE GameId = ${t.tinyInt(gameId)} AND ModeCode = ${t.varchar(mode, 10)} AND ${predicate};
  `);
  return updatedRows;
}

export function markGameRunnerRunning(db: Queries, gameId: number, mode: string): Promise<number> {
  return updateGameRunnerStatus(
    db,
    gameId,
    mode,
    sql`WhrRunnerStatus = 'running', AttemptCount = AttemptCount + 1, LastError = NULL`,
    RUNNER_BACKLOG_PREDICATE,
  );
}

export function markGameRunnerComplete(db: Queries, gameId: number, mode: string): Promise<number> {
  return updateGameRunnerStatus(
    db,
    gameId,
    mode,
    sql`WhrRunnerStatus = 'complete', LastError = NULL`,
    sql`SyncStatus IN ('synced','rolled_back') AND WhrRunnerStatus = 'running'`,
  );
}

export function markGameRunnerFailed(db: Queries, gameId: number, mode: string, error: unknown): Promise<number> {
  return updateGameRunnerStatus(
    db,
    gameId,
    mode,
    sql`WhrRunnerStatus = 'failed', LastError = ${t.nvarchar(errorText(error), 1000)}`,
    sql`SyncStatus IN ('synced','rolled_back') AND WhrRunnerStatus = 'running'`,
  );
}

/** Marks every open row of a mode without a rating calculation (2v2, TST) with the reason. */
export async function markModeRunnerNotComputed(db: Queries, mode: string, reason: string): Promise<number> {
  const lastError = t.nvarchar(errorText(reason), 1000);
  const [updatedRows = 0] = await db.execute(sql`
    UPDATE rocci121_toby.CompetitiveWhrSync
    SET WhrRunnerStatus = 'not_configured',
      LastError = ${lastError},
      LastAttemptAtUtc = SYSUTCDATETIME(),
      UpdatedAtUtc = SYSUTCDATETIME()
    WHERE ModeCode = ${t.varchar(mode, 10)}
      AND SyncStatus IN ('synced','rolled_back')
      AND (
        WhrRunnerStatus IN ('pending_external_runner','failed','running')
        OR (WhrRunnerStatus = 'not_configured' AND ISNULL(LastError, N'') <> ${lastError})
      );
  `);
  return updatedRows;
}
