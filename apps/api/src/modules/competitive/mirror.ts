// The legacy mirror of rated matches (futbot's CompetitiveWhrSyncDao, statement for statement): the dbo.Match row of a
// 1v1 match or the dbo.MultiMatch row of a 2v2 match that robo's head to head, the PlayerStats records and the WHR runner
// read, and the CompetitiveWhrSync row that tracks it. It always runs in a transaction of its own after the rating, so
// the legacy tables' triggers can never hold a rating back; a failed mirror is marked 'failed' and written again later.
// A mirror's PlayerStats records are counted once, by applyPendingLegacyStats; a row ReportScore wrote (a manual report)
// is linked instead, because the procedure counted it already. A rollback takes the records back out and deletes the row.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t, type Statement } from "../../db/sql.ts";

/** A CompetitiveWhrSync row as futbot's normalizeSyncRow shapes it (the rollback summary carries it). */
export interface SyncRow {
  readonly id: number;
  readonly ratedMatchId: number;
  readonly syncStatus: string;
  readonly legacyMatchId: number | null;
  readonly legacyMultiMatchId: number | null;
  readonly whrRunnerStatus: string;
  readonly lastError: string | null;
}

interface StoredSync extends Row {
  Id: number;
  RatedMatchId: number;
  SeasonId: number;
  GameId: number;
  ModeCode: string;
  MatchNumber: number;
  SyncStatus: string;
  LegacyMatchId: number | null;
  LegacyMultiMatchId: number | null;
  WhrRunnerStatus: string;
  LastError: string | null;
  LegacyStatsAppliedAtUtc: Date | null;
}

interface CompletedMatch extends Row {
  Id: number;
  MatchCode: string;
  SeasonId: number;
  GameId: number;
  ModeCode: string;
  MatchNumber: number;
  Team1Score: number | null;
  Team2Score: number | null;
  CompletedAtUtc: Date | null;
  GuildId: string | null;
  ThreadUrl: string | null;
  GameCode: string;
  Status: string;
}

interface Participant extends Row {
  PlayerId: number;
  TeamNumber: number;
}

export function toSyncRow(row: StoredSync): SyncRow {
  return {
    id: row.Id,
    ratedMatchId: row.RatedMatchId,
    syncStatus: row.SyncStatus,
    legacyMatchId: row.LegacyMatchId ?? null,
    legacyMultiMatchId: row.LegacyMultiMatchId ?? null,
    whrRunnerStatus: row.WhrRunnerStatus,
    lastError: row.LastError ?? null,
  };
}

// futbot bound the completion time as a plain Date, which mssql sends as DATETIME; the lookups for an existing mirror
// compare it the same way.
function legacyChannel(match: CompletedMatch): string {
  return `Competitive Rated ${match.GameCode} ${match.ModeCode} #${String(match.MatchNumber)}`;
}

/** A team's player in participant order (team, representative first, id). */
function player(participants: readonly Participant[], teamNumber: number, index: number): Participant {
  const found = participants.filter((row) => row.TeamNumber === teamNumber)[index];
  if (!found) throw new Error(`Team ${String(teamNumber)} has no player ${String(index + 1)}`);
  return found;
}

function matchScore(score: number, opponentScore: number): number {
  if (score > opponentScore) return 1;
  return score < opponentScore ? 0 : 0.5;
}

/**
 * Adds (sign 1) or removes (sign -1) match and game records per player, the way ReportScore and ReportScore2 count
 * them. The legs query yields one row per player and result: GameType, Player, GamesWon, GamesLost.
 */
export function statsDeltaUpdate(
  legs: Statement,
  options: { readonly doubles?: boolean; readonly sign?: 1 | -1 } = {},
): Statement {
  const suffix = options.doubles ? "2v2" : "";
  const columns: readonly [string, string][] = [
    [`MatchWins${suffix}`, "SUM(CASE WHEN GamesWon > GamesLost THEN 1 ELSE 0 END)"],
    [`MatchLosses${suffix}`, "SUM(CASE WHEN GamesWon < GamesLost THEN 1 ELSE 0 END)"],
    [`MatchDraws${suffix}`, "SUM(CASE WHEN GamesWon = GamesLost THEN 1 ELSE 0 END)"],
    [`Wins${suffix}`, "SUM(GamesWon)"],
    [`Losses${suffix}`, "SUM(GamesLost)"],
  ];
  const aggregates = columns.map(([column, expression]) => `${expression} AS ${column}`).join(", ");
  const assignments = columns
    .map(([column]) =>
      (options.sign ?? 1) > 0
        ? `${column} = ps.${column} + delta.${column}`
        : `${column} = CASE WHEN ps.${column} < delta.${column} THEN 0 ELSE ps.${column} - delta.${column} END`,
    )
    .join(", ");
  return sql`;WITH legs AS (${legs}
    ),
    delta AS (
      SELECT GameType, Player, ${sql.raw(aggregates)}
      FROM legs
      WHERE Player IS NOT NULL
      GROUP BY GameType, Player
    )
    UPDATE ps
    SET ${sql.raw(assignments)}
    FROM dbo.PlayerStats ps
    INNER JOIN delta ON delta.Player = ps.Player AND delta.GameType = ps.GameType;`;
}

async function syncForUpdate(tx: Queries, ratedMatchId: number): Promise<StoredSync | undefined> {
  return tx.row<StoredSync>(sql`
    SELECT TOP 1 * FROM rocci121_toby.CompetitiveWhrSync WITH (UPDLOCK, HOLDLOCK) WHERE RatedMatchId = ${ratedMatchId};
  `);
}

/** The completed match, locked; throws unless it is completed with its result. */
async function completedMatchForUpdate(tx: Queries, ratedMatchId: number): Promise<CompletedMatch | undefined> {
  const match = await tx.row<CompletedMatch>(sql`
    SELECT rm.*, game.Code AS GameCode
    FROM rocci121_toby.RatedMatch rm WITH (UPDLOCK, HOLDLOCK)
    INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = rm.GameId
    WHERE rm.Id = ${ratedMatchId};
  `);
  if (!match) return undefined;
  if (match.Status !== "completed") {
    throw new Error(`Cannot sync WHR/TST for RatedMatch ${String(ratedMatchId)}: status is '${match.Status}'`);
  }
  if (match.Team1Score == null || match.Team2Score == null || match.CompletedAtUtc == null) {
    throw new Error(`Cannot sync WHR/TST for RatedMatch ${String(ratedMatchId)}: completion data is incomplete`);
  }
  return match;
}

async function insertPendingSync(tx: Queries, match: CompletedMatch): Promise<StoredSync> {
  const row = await tx.row<StoredSync>(sql`
    INSERT INTO rocci121_toby.CompetitiveWhrSync (
      RatedMatchId, SeasonId, GameId, ModeCode, MatchNumber, SyncStatus, WhrRunnerStatus, WhrRunnerRequestedAtUtc
    )
    OUTPUT INSERTED.*
    VALUES (
      ${match.Id}, ${match.SeasonId}, ${match.GameId}, ${match.ModeCode}, ${match.MatchNumber}, 'pending',
      'pending_external_runner', SYSUTCDATETIME()
    );
  `);
  if (!row) throw new Error(`No CompetitiveWhrSync row was written for RatedMatch ${String(match.Id)}`);
  return row;
}

async function mirrorSingles(
  tx: Queries,
  match: CompletedMatch,
  participants: readonly Participant[],
): Promise<number> {
  const team1 = player(participants, 1, 0);
  const team2 = player(participants, 2, 0);
  const channel = legacyChannel(match);
  const notes = `CompetitiveRatedMatch:${String(match.Id)}`;
  const existing = await tx.row<{ LegacyMatchId: number }>(sql`
    SELECT TOP 1 [Match] AS LegacyMatchId
    FROM dbo.Match WITH (UPDLOCK, HOLDLOCK)
    WHERE GameType = ${match.GameId}
      AND Player1 = ${team1.PlayerId}
      AND Player2 = ${team2.PlayerId}
      AND MatchDate = ${t.dateTime(match.CompletedAtUtc)}
      AND Channel = ${channel}
      AND Notes = ${notes}
    ORDER BY [Match] DESC;
  `);
  if (existing) return existing.LegacyMatchId;
  const team1Score = Number(match.Team1Score);
  const team2Score = Number(match.Team2Score);
  const p1MatchScore = matchScore(team1Score, team2Score);
  const inserted = await tx.row<{ LegacyMatchId: number }>(sql`
    DECLARE @p1Elo NUMERIC(19,9) = 1000;
    DECLARE @p2Elo NUMERIC(19,9) = 1000;
    DECLARE @Inserted TABLE (LegacyMatchId INT);
    DECLARE @gameId INT = ${match.GameId};
    SELECT @p1Elo = COALESCE(Elo, 1000) FROM dbo.PlayerStats WHERE Player = ${team1.PlayerId} AND GameType = @gameId;
    SELECT @p2Elo = COALESCE(Elo, 1000) FROM dbo.PlayerStats WHERE Player = ${team2.PlayerId} AND GameType = @gameId;
    INSERT INTO dbo.Match (
      GameType, Player1, Player2, Score, P1Wins, P1Losses, MatchDate, P1MatchScore, P2MatchScore, Tournament, Stage,
      FutureMatch, Channel, ServerID, P1EloPre, P1EloPost, P2EloPre, P2EloPost, SetUri, Notes
    )
    OUTPUT INSERTED.[Match] INTO @Inserted
    VALUES (
      @gameId, ${team1.PlayerId}, ${team2.PlayerId}, ${`${String(team1Score)}-${String(team2Score)}`}, ${team1Score},
      ${team2Score}, ${t.dateTime(match.CompletedAtUtc)}, ${p1MatchScore}, ${Math.abs(p1MatchScore - 1)}, ${"Competitive Rated"},
      ${`${match.GameCode} ${match.ModeCode} #${String(match.MatchNumber)}`}, 0, ${channel}, ${match.GuildId ?? ""},
      @p1Elo, @p1Elo, @p2Elo, @p2Elo, ${match.ThreadUrl ?? ""}, ${notes}
    );
    SELECT TOP 1 LegacyMatchId FROM @Inserted;
  `);
  if (!inserted) throw new Error(`The legacy mirror of RatedMatch ${String(match.Id)} was not written`);
  return inserted.LegacyMatchId;
}

async function mirrorDoubles(
  tx: Queries,
  match: CompletedMatch,
  participants: readonly Participant[],
): Promise<number> {
  const p1 = player(participants, 1, 0);
  const p2 = player(participants, 1, 1);
  const p5 = player(participants, 2, 0);
  const p6 = player(participants, 2, 1);
  const channel = legacyChannel(match);
  const existing = await tx.row<{ LegacyMultiMatchId: number }>(sql`
    SELECT TOP 1 ID AS LegacyMultiMatchId
    FROM dbo.MultiMatch WITH (UPDLOCK, HOLDLOCK)
    WHERE GameType = ${match.GameId}
      AND Player1 = ${p1.PlayerId}
      AND Player2 = ${p2.PlayerId}
      AND Player5 = ${p5.PlayerId}
      AND Player6 = ${p6.PlayerId}
      AND MatchDate = ${t.dateTime(match.CompletedAtUtc)}
      AND Channel = ${channel}
    ORDER BY ID DESC;
  `);
  if (existing) return existing.LegacyMultiMatchId;
  const team1Score = Number(match.Team1Score);
  const team2Score = Number(match.Team2Score);
  const team1MatchScore = matchScore(team1Score, team2Score);
  const inserted = await tx.row<{ LegacyMultiMatchId: number }>(sql`
    DECLARE @p1Elo NUMERIC(19,9) = 1000;
    DECLARE @p2Elo NUMERIC(19,9) = 1000;
    DECLARE @p5Elo NUMERIC(19,9) = 1000;
    DECLARE @p6Elo NUMERIC(19,9) = 1000;
    DECLARE @Inserted TABLE (LegacyMultiMatchId INT);
    DECLARE @gameId INT = ${match.GameId};
    SELECT @p1Elo = COALESCE(Elo2, 1000) FROM dbo.PlayerStats WHERE Player = ${p1.PlayerId} AND GameType = @gameId;
    SELECT @p2Elo = COALESCE(Elo2, 1000) FROM dbo.PlayerStats WHERE Player = ${p2.PlayerId} AND GameType = @gameId;
    SELECT @p5Elo = COALESCE(Elo2, 1000) FROM dbo.PlayerStats WHERE Player = ${p5.PlayerId} AND GameType = @gameId;
    SELECT @p6Elo = COALESCE(Elo2, 1000) FROM dbo.PlayerStats WHERE Player = ${p6.PlayerId} AND GameType = @gameId;
    INSERT INTO dbo.MultiMatch (
      GameType, Player1, Player2, Player5, Player6, Score, Team1Wins, Team1Losses, MatchDate, Team1MatchScore,
      Team2MatchScore, Tournament, Stage, FutureMatch, Channel, ServerID, P1EloPre, P2EloPre, P5EloPre, P6EloPre,
      P1EloPost, P2EloPost, P5EloPost, P6EloPost
    )
    OUTPUT INSERTED.ID INTO @Inserted
    VALUES (
      @gameId, ${p1.PlayerId}, ${p2.PlayerId}, ${p5.PlayerId}, ${p6.PlayerId},
      ${`${String(team1Score)}-${String(team2Score)}`}, ${team1Score}, ${team2Score}, ${t.dateTime(match.CompletedAtUtc)},
      ${team1MatchScore}, ${Math.abs(team1MatchScore - 1)}, ${"Competitive Rated"},
      ${`${match.GameCode} ${match.ModeCode} #${String(match.MatchNumber)}`}, 0, ${channel}, ${match.GuildId ?? ""},
      @p1Elo, @p2Elo, @p5Elo, @p6Elo, @p1Elo, @p2Elo, @p5Elo, @p6Elo
    );
    SELECT TOP 1 LegacyMultiMatchId FROM @Inserted;
  `);
  if (!inserted) throw new Error(`The legacy mirror of RatedMatch ${String(match.Id)} was not written`);
  return inserted.LegacyMultiMatchId;
}

/** A failed mirror is marked, so the fallback writes it again (futbot's _markFailed). */
export async function markMirrorFailed(db: Queries, ratedMatchId: number, error: unknown): Promise<void> {
  const text =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown WHR/TST sync failure";
  const message = text.slice(0, 1000);
  await db.execute(sql`
    MERGE rocci121_toby.CompetitiveWhrSync AS target
    USING (
      SELECT Id, SeasonId, GameId, ModeCode, MatchNumber FROM rocci121_toby.RatedMatch WHERE Id = ${ratedMatchId}
    ) AS source
    ON target.RatedMatchId = source.Id
    WHEN MATCHED THEN
      UPDATE SET SyncStatus = 'failed', LastAttemptAtUtc = SYSUTCDATETIME(), AttemptCount = target.AttemptCount + 1,
        LastError = ${t.nvarchar(message, 1000)}, UpdatedAtUtc = SYSUTCDATETIME()
    WHEN NOT MATCHED BY TARGET THEN
      INSERT (RatedMatchId, SeasonId, GameId, ModeCode, MatchNumber, SyncStatus, LastAttemptAtUtc, AttemptCount, LastError)
      VALUES (source.Id, source.SeasonId, source.GameId, source.ModeCode, source.MatchNumber, 'failed', SYSUTCDATETIME(), 1,
        ${t.nvarchar(message, 1000)});
  `);
}

/**
 * Writes the legacy mirror of a completed match once (futbot's syncCompletedMatch): nothing when it is synced or
 * rolled back already, the existing row when an identical one is there. A failure is marked and thrown.
 */
export async function syncCompletedMatch(db: Database, ratedMatchId: number): Promise<SyncRow | null> {
  try {
    return await db.transaction(async (tx) => {
      const match = await completedMatchForUpdate(tx, ratedMatchId);
      if (!match) return null;
      const existing = await syncForUpdate(tx, ratedMatchId);
      if (existing?.SyncStatus === "synced" || existing?.SyncStatus === "rolled_back") return toSyncRow(existing);
      const participants = await tx.rows<Participant>(sql`
        SELECT rmp.PlayerId, rmp.TeamNumber
        FROM rocci121_toby.RatedMatchParticipant rmp
        INNER JOIN dbo.Player p ON p.Id = rmp.PlayerId
        WHERE rmp.RatedMatchId = ${ratedMatchId}
        ORDER BY rmp.TeamNumber ASC, rmp.IsRepresentative DESC, rmp.Id ASC;
      `);
      const teamSize = match.ModeCode === "2v2" ? 2 : 1;
      if (participants.length !== teamSize * 2) {
        throw new Error(
          `Cannot sync WHR/TST for ${match.MatchCode}: expected ${String(teamSize * 2)} participants, found ${String(participants.length)}`,
        );
      }
      for (const teamNumber of [1, 2]) {
        const size = participants.filter((row) => row.TeamNumber === teamNumber).length;
        if (size !== teamSize) {
          throw new Error(
            `Cannot sync WHR/TST for ${match.MatchCode}: team ${String(teamNumber)} has ${String(size)} participants`,
          );
        }
      }
      const sync = existing ?? (await insertPendingSync(tx, match));
      for (const participant of participants) {
        await tx.execute(sql`
          INSERT INTO dbo.PlayerStats (Player, GameType)
          SELECT ${participant.PlayerId}, ${match.GameId}
          WHERE NOT EXISTS (
            SELECT 1 FROM dbo.PlayerStats WHERE Player = ${participant.PlayerId} AND GameType = ${match.GameId}
          );
        `);
      }
      const legacyMatchId = match.ModeCode === "2v2" ? null : await mirrorSingles(tx, match, participants);
      const legacyMultiMatchId = match.ModeCode === "2v2" ? await mirrorDoubles(tx, match, participants) : null;
      const updated = await tx.row<StoredSync>(sql`
        UPDATE rocci121_toby.CompetitiveWhrSync
        SET SyncStatus = 'synced',
          LegacyMatchId = COALESCE(${legacyMatchId}, LegacyMatchId),
          LegacyMultiMatchId = COALESCE(${legacyMultiMatchId}, LegacyMultiMatchId),
          WhrRunnerStatus = 'pending_external_runner',
          WhrRunnerRequestedAtUtc = SYSUTCDATETIME(),
          SyncedAtUtc = COALESCE(SyncedAtUtc, SYSUTCDATETIME()),
          LastAttemptAtUtc = SYSUTCDATETIME(),
          AttemptCount = AttemptCount + 1,
          LastError = NULL,
          UpdatedAtUtc = SYSUTCDATETIME()
        OUTPUT INSERTED.*
        WHERE Id = ${sync.Id};
      `);
      return updated ? toSyncRow(updated) : null;
    });
  } catch (error) {
    await markMirrorFailed(db, ratedMatchId, error).catch(() => undefined);
    throw error;
  }
}

/**
 * Links the row ReportScore or ReportScore2 wrote to its rated match, inside the caller's transaction (futbot's
 * linkExistingLegacyMirror): the procedure counted its records, so it is synced as it is.
 */
export async function linkLegacyRow(
  tx: Queries,
  link: {
    readonly ratedMatchId: number;
    readonly legacyMatchId: number | null;
    readonly legacyMultiMatchId: number | null;
  },
): Promise<SyncRow | null> {
  if (!link.legacyMatchId && !link.legacyMultiMatchId) {
    throw new Error(
      `Cannot link WHR/TST sync for RatedMatch ${String(link.ratedMatchId)}: no legacy match id provided`,
    );
  }
  const match = await completedMatchForUpdate(tx, link.ratedMatchId);
  if (!match) return null;
  const sync = (await syncForUpdate(tx, link.ratedMatchId)) ?? (await insertPendingSync(tx, match));
  if (sync.SyncStatus === "rolled_back") return toSyncRow(sync);
  const updated = await tx.row<StoredSync>(sql`
    UPDATE rocci121_toby.CompetitiveWhrSync
    SET SyncStatus = 'synced',
      LegacyMatchId = COALESCE(LegacyMatchId, ${link.legacyMatchId}),
      LegacyMultiMatchId = COALESCE(LegacyMultiMatchId, ${link.legacyMultiMatchId}),
      WhrRunnerStatus = 'pending_external_runner',
      WhrRunnerRequestedAtUtc = SYSUTCDATETIME(),
      SyncedAtUtc = COALESCE(SyncedAtUtc, SYSUTCDATETIME()),
      LastAttemptAtUtc = SYSUTCDATETIME(),
      AttemptCount = AttemptCount + 1,
      LastError = NULL,
      UpdatedAtUtc = SYSUTCDATETIME()
    OUTPUT INSERTED.*
    WHERE Id = ${sync.Id};
  `);
  return updated ? toSyncRow(updated) : null;
}

/** Takes a legacy row's records back out of PlayerStats before a rollback deletes it (futbot's _reverseLegacyStats). */
async function reverseLegacyStats(tx: Queries, sync: StoredSync): Promise<void> {
  const statsApplied = sync.LegacyStatsAppliedAtUtc ? 1 : 0;
  if (sync.LegacyMatchId) {
    const filter = sql`m.[Match] = ${t.int(sync.LegacyMatchId)}
      AND (${t.int(statsApplied)} = 1 OR ISNULL(m.Notes, N'') <> ${t.nvarchar(`CompetitiveRatedMatch:${String(sync.RatedMatchId)}`, 200)})`;
    await tx.execute(
      statsDeltaUpdate(
        sql`
        SELECT m.GameType, m.Player1 AS Player, m.P1Wins AS GamesWon, m.P1Losses AS GamesLost
        FROM dbo.Match m WHERE ${filter}
        UNION ALL
        SELECT m.GameType, m.Player2, m.P1Losses, m.P1Wins
        FROM dbo.Match m WHERE ${filter}`,
        { sign: -1 },
      ),
    );
  }
  if (sync.LegacyMultiMatchId) {
    const filter = sql`mm.ID = ${t.int(sync.LegacyMultiMatchId)}
      AND (${t.int(statsApplied)} = 1 OR NOT (
        ISNULL(mm.Tournament, N'') = 'Competitive Rated'
        AND ISNULL(mm.Channel, N'') = CONCAT('Competitive Rated ', game.Code, ' ', ${t.varchar(sync.ModeCode, 10)}, ' #', ${t.int(sync.MatchNumber)})
      ))`;
    await tx.execute(
      statsDeltaUpdate(
        sql`
        SELECT mm.GameType, team.Player, mm.Team1Wins AS GamesWon, mm.Team1Losses AS GamesLost
        FROM dbo.MultiMatch mm
        INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = ${sync.GameId}
        CROSS APPLY (VALUES (mm.Player1), (mm.Player2)) team(Player)
        WHERE ${filter}
        UNION ALL
        SELECT mm.GameType, team.Player, mm.Team1Losses, mm.Team1Wins
        FROM dbo.MultiMatch mm
        INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = ${sync.GameId}
        CROSS APPLY (VALUES (mm.Player5), (mm.Player6)) team(Player)
        WHERE ${filter}`,
        { doubles: true, sign: -1 },
      ),
    );
  }
}

/**
 * The mirror of a rolled-back match taken back (futbot's markRolledBack): records out of PlayerStats, the legacy row
 * deleted (a manual report's too), the sync row rolled back, so WHR recalculates without it. A failure is marked and
 * thrown.
 */
export async function markRolledBack(db: Database, ratedMatchId: number): Promise<SyncRow | null> {
  try {
    return await db.transaction(async (tx) => {
      const sync = await syncForUpdate(tx, ratedMatchId);
      if (!sync) return null;
      if (sync.SyncStatus !== "rolled_back") await reverseLegacyStats(tx, sync);
      if (sync.LegacyMatchId) await tx.execute(sql`DELETE FROM dbo.Match WHERE [Match] = ${sync.LegacyMatchId};`);
      if (sync.LegacyMultiMatchId)
        await tx.execute(sql`DELETE FROM dbo.MultiMatch WHERE ID = ${sync.LegacyMultiMatchId};`);
      const updated = await tx.row<StoredSync>(sql`
        UPDATE rocci121_toby.CompetitiveWhrSync
        SET SyncStatus = 'rolled_back',
          WhrRunnerStatus = 'pending_external_runner',
          WhrRunnerRequestedAtUtc = SYSUTCDATETIME(),
          RolledBackAtUtc = COALESCE(RolledBackAtUtc, SYSUTCDATETIME()),
          LastAttemptAtUtc = SYSUTCDATETIME(),
          AttemptCount = AttemptCount + 1,
          LastError = NULL,
          UpdatedAtUtc = SYSUTCDATETIME()
        OUTPUT INSERTED.*
        WHERE Id = ${sync.Id};
      `);
      return updated ? toSyncRow(updated) : null;
    });
  } catch (error) {
    await markMirrorFailed(db, ratedMatchId, error).catch(() => undefined);
    throw error;
  }
}

/** What a mirror sweep did with one match. */
export interface MirrorSweepResult {
  readonly ratedMatchId: number;
  readonly syncStatus: string;
  readonly error?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The mirror fallback (futbot's syncPendingCompletedMatches): completed matches without a mirror, or with a pending or
 * failed one, are mirrored now, oldest first, at most `limit` per run.
 */
export async function syncPendingCompletedMatches(db: Database, limit = 50): Promise<MirrorSweepResult[]> {
  const pending = await db.rows<{ RatedMatchId: number }>(sql`
    SELECT TOP (${t.int(limit)}) rm.Id AS RatedMatchId
    FROM rocci121_toby.RatedMatch rm
    LEFT JOIN rocci121_toby.CompetitiveWhrSync sync ON sync.RatedMatchId = rm.Id
    WHERE rm.Status = 'completed'
      AND rm.CompletedAtUtc IS NOT NULL
      AND (sync.Id IS NULL OR sync.SyncStatus IN ('pending','failed'))
    ORDER BY rm.CompletedAtUtc ASC, rm.Id ASC;
  `);
  const results: MirrorSweepResult[] = [];
  for (const { RatedMatchId } of pending) {
    try {
      const sync = await syncCompletedMatch(db, RatedMatchId);
      results.push({ ratedMatchId: RatedMatchId, syncStatus: sync?.syncStatus ?? "skipped" });
    } catch (error) {
      results.push({ ratedMatchId: RatedMatchId, syncStatus: "failed", error: errorText(error) });
    }
  }
  return results;
}

/**
 * The mirror of a rolled-back match that was not taken back, because its removal failed or the process stopped right
 * after the rollback, is taken back now (markRolledBack), at most `limit` per run.
 */
export async function retryRolledBackMirrors(db: Database, limit = 50): Promise<MirrorSweepResult[]> {
  const pending = await db.rows<{ RatedMatchId: number }>(sql`
    SELECT TOP (${t.int(limit)}) sync.RatedMatchId
    FROM rocci121_toby.CompetitiveWhrSync sync
    INNER JOIN rocci121_toby.RatedMatch rm ON rm.Id = sync.RatedMatchId
    WHERE rm.Status = 'rolled_back' AND sync.SyncStatus <> 'rolled_back'
    ORDER BY sync.RatedMatchId ASC;
  `);
  const results: MirrorSweepResult[] = [];
  for (const { RatedMatchId } of pending) {
    try {
      const sync = await markRolledBack(db, RatedMatchId);
      results.push({ ratedMatchId: RatedMatchId, syncStatus: sync?.syncStatus ?? "skipped" });
    } catch (error) {
      results.push({ ratedMatchId: RatedMatchId, syncStatus: "failed", error: errorText(error) });
    }
  }
  return results;
}

/** futbot's applyPendingLegacyStats counts: sync rows stamped, of them mirrors counted (1v1, 2v2). */
export interface LegacyStatsResult {
  readonly stampedRows: number;
  readonly countedSingles: number;
  readonly countedDoubles: number;
}

/**
 * Adds the engine's own legacy mirrors to the PlayerStats match and game records, exactly once per sync row (futbot's
 * applyPendingLegacyStats). Rows linked to a ReportScore or ReportScore2 result are only stamped: the procedures
 * counted them already.
 */
export async function applyPendingLegacyStats(db: Database): Promise<LegacyStatsResult> {
  return db.transaction(async (tx) => {
    const row = await tx.row<{ StampedRows: number; CountedSingles: number; CountedDoubles: number }>(sql`
      DECLARE @appliedAtUtc DATETIME2 = SYSUTCDATETIME();

      CREATE TABLE #PendingLegacyStats (
        SyncId INT NOT NULL PRIMARY KEY,
        ModeCode VARCHAR(10) NOT NULL,
        IsMirror BIT NOT NULL,
        LegacyMatchId INT NULL,
        LegacyMultiMatchId INT NULL
      );

      INSERT INTO #PendingLegacyStats (SyncId, ModeCode, IsMirror, LegacyMatchId, LegacyMultiMatchId)
      SELECT sync.Id,
        sync.ModeCode,
        CASE
          WHEN sync.ModeCode = '1v1'
            AND legacy.Notes = CONCAT('CompetitiveRatedMatch:', sync.RatedMatchId) THEN 1
          WHEN sync.ModeCode = '2v2'
            AND legacyMulti.Tournament = 'Competitive Rated'
            AND legacyMulti.Channel = CONCAT('Competitive Rated ', game.Code, ' ', sync.ModeCode, ' #', sync.MatchNumber) THEN 1
          ELSE 0
        END,
        sync.LegacyMatchId,
        sync.LegacyMultiMatchId
      FROM rocci121_toby.CompetitiveWhrSync sync WITH (UPDLOCK, HOLDLOCK)
      INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = sync.GameId
      LEFT JOIN dbo.Match legacy ON legacy.[Match] = sync.LegacyMatchId
      LEFT JOIN dbo.MultiMatch legacyMulti ON legacyMulti.ID = sync.LegacyMultiMatchId
      WHERE sync.SyncStatus = 'synced'
        AND sync.LegacyStatsAppliedAtUtc IS NULL;

      ${statsDeltaUpdate(sql`
        SELECT m.GameType, m.Player1 AS Player, m.P1Wins AS GamesWon, m.P1Losses AS GamesLost
        FROM #PendingLegacyStats p INNER JOIN dbo.Match m ON m.[Match] = p.LegacyMatchId
        WHERE p.IsMirror = 1 AND p.ModeCode = '1v1'
        UNION ALL
        SELECT m.GameType, m.Player2, m.P1Losses, m.P1Wins
        FROM #PendingLegacyStats p INNER JOIN dbo.Match m ON m.[Match] = p.LegacyMatchId
        WHERE p.IsMirror = 1 AND p.ModeCode = '1v1'`)}

      ${statsDeltaUpdate(
        sql`
        SELECT mm.GameType, team.Player, mm.Team1Wins AS GamesWon, mm.Team1Losses AS GamesLost
        FROM #PendingLegacyStats p INNER JOIN dbo.MultiMatch mm ON mm.ID = p.LegacyMultiMatchId
        CROSS APPLY (VALUES (mm.Player1), (mm.Player2)) team(Player)
        WHERE p.IsMirror = 1 AND p.ModeCode = '2v2'
        UNION ALL
        SELECT mm.GameType, team.Player, mm.Team1Losses, mm.Team1Wins
        FROM #PendingLegacyStats p INNER JOIN dbo.MultiMatch mm ON mm.ID = p.LegacyMultiMatchId
        CROSS APPLY (VALUES (mm.Player5), (mm.Player6)) team(Player)
        WHERE p.IsMirror = 1 AND p.ModeCode = '2v2'`,
        { doubles: true },
      )}

      UPDATE sync
      SET LegacyStatsAppliedAtUtc = @appliedAtUtc,
        UpdatedAtUtc = @appliedAtUtc
      FROM rocci121_toby.CompetitiveWhrSync sync
      INNER JOIN #PendingLegacyStats p ON p.SyncId = sync.Id;

      SELECT COUNT(*) AS StampedRows,
        COALESCE(SUM(CASE WHEN IsMirror = 1 AND ModeCode = '1v1' THEN 1 ELSE 0 END), 0) AS CountedSingles,
        COALESCE(SUM(CASE WHEN IsMirror = 1 AND ModeCode = '2v2' THEN 1 ELSE 0 END), 0) AS CountedDoubles
      FROM #PendingLegacyStats;
    `);
    return {
      stampedRows: row?.StampedRows ?? 0,
      countedSingles: row?.CountedSingles ?? 0,
      countedDoubles: row?.CountedDoubles ?? 0,
    };
  });
}
