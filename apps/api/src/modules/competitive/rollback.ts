// Rolling back a rated match and rebuilding its partition (futbot's rollbackMatchByNumber and rebuildRatingPartition,
// docs/adr/0020). One transaction, on a connection of its own with the player activity triggers paused (a rebuild
// rewrites every rating of the partition, which is no activity of those players):
// 1. the season transition lock (shared), the match row, the partition's rebuild lock (exclusive);
// 2. the rollback row and a snapshot of every change row of the partition (an audit record);
// 3. the match marked rolled back; its change rows stay, and the earliest of them can hold a player's season start;
// 4. the partition replayed (replay.ts) and every change, rating and reward row rewritten; a completed season also gets
//    its earned tiers and awards again.
// After the commit the match's legacy mirror is taken back (mirror.ts markRolledBack) and the state is read back.
// A match rolled back before is answered as it is: a rolled-back match stays rolled back.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t, type Statement } from "../../db/sql.ts";
import { rebuildAwardPartition } from "./awards.ts";
import { RollbackRefusedError } from "./errors.ts";
import { SEASON_TRANSITION_LOCK, rebuildLockResource, takeAppLock } from "./locks.ts";
import {
  RATING_LOCK_TIMEOUT_MS,
  partitionVariables,
  readThresholds,
  toEngineChange,
  type ChangeRow,
  type EngineChange,
  type Partition,
} from "./match-rating.ts";
import { markRolledBack, type SyncRow } from "./mirror.ts";
import { defaultRating } from "./rating.ts";
import {
  replayPartition,
  replayRewards,
  type CompletedMatch,
  type PartitionReplay,
  type RewardChangeRow,
  type StoredChange,
} from "./replay.ts";

/** Below the 15 s statement timeout, so a busy partition is refused instead of timing out. */
export const ROLLBACK_LOCK_TIMEOUT_MS = 10_000;
/** Change rows rewritten per round trip. */
const CHANGES_PER_BATCH = 50;

export interface RollbackRequest {
  readonly gameId: number;
  readonly mode: string;
  readonly matchNumber: number;
  readonly reason: string;
  readonly rolledBackByDiscordId: string;
}

export interface CurrentRating {
  readonly playerId: number;
  readonly discordId: string;
  readonly playerName: string;
  readonly teamNumber: number;
  readonly currentElo: number;
  readonly currentRankNumber: number;
}

/** futbot's rollback summary, with the mirror and the read-back check its service added. */
export interface RollbackSummary {
  readonly status: "rolled_back" | "already_rolled_back";
  readonly alreadyRolledBack: boolean;
  readonly rollbackId: number;
  readonly seasonId: number;
  readonly gameId: number;
  readonly gameCode: string;
  readonly mode: string;
  readonly matchId: number;
  readonly matchCode: string;
  readonly matchNumber: number;
  readonly threadId: string | null;
  readonly threadUrl: string | null;
  readonly reason: string;
  readonly rolledBackByDiscordId: string;
  readonly threadNoticeMessageId: string | null;
  readonly threadFinalizeStatus: string;
  readonly snapshotCount: number;
  readonly replayedMatchCount: number;
  readonly recalculatedChangeCount: number;
  readonly recalculatedRewardCount: number;
  readonly recalculatedAwardResultCount: number;
  /** The match's season was completed: its earned tiers and awards were written again. */
  readonly seasonCompleted: boolean;
  readonly changes: readonly EngineChange[];
  readonly currentRatings: readonly CurrentRating[];
  readonly whrSync: SyncRow | { readonly syncStatus: "failed"; readonly lastError: string } | null;
  readonly dbVerification: RollbackVerification;
}

export interface RollbackVerification {
  readonly verified: boolean;
  readonly errors: readonly string[];
  readonly matchId: number | null;
  readonly matchStatus: string | null;
  readonly rollbackId: number | null;
  readonly rollbackSnapshotCount: number;
  readonly currentChangeCount: number;
  readonly whrSyncId: number | null;
  readonly whrSyncStatus: string | null;
}

export { RollbackRefusedError };

interface MatchRow extends Row {
  Id: number;
  MatchCode: string;
  SeasonId: number;
  GameId: number;
  ModeCode: string;
  MatchNumber: number;
  Status: string;
  ThreadId: string | null;
  ThreadUrl: string | null;
  GameCode: string;
}

interface RollbackRow extends Row {
  Id: number;
  Reason: string;
  RolledBackByDiscordId: string;
  ThreadNoticeMessageId: string | null;
  ThreadFinalizeStatus: string | null;
}

/** What a partition rebuild did, in futbot's counts. */
export interface RebuildCounts {
  readonly replayedMatchCount: number;
  readonly recalculatedChangeCount: number;
  readonly recalculatedRewardProgressCount: number;
  readonly recalculatedRewardEarnedCount: number;
  readonly recalculatedRewardCount: number;
}

function changeUpdate(change: ReturnType<typeof replayPartition>["changes"][number]): Statement {
  return sql`
    UPDATE rocci121_toby.CompetitiveRatingChange
    SET RatedMatchParticipantId = ${t.int(change.participantId)}, SeasonId = @seasonId, GameId = @gameId, ModeCode = @mode,
      TeamNumber = ${t.int(change.teamNumber)}, Outcome = ${change.outcome}, EloBefore = ${change.eloBefore},
      EloAfter = ${change.eloAfter}, EloDelta = ${change.eloDelta}, RankBefore = ${t.int(change.rankBefore)},
      RankAfter = ${t.int(change.rankAfter)}, PlacementBefore = ${t.int(change.placementBefore)},
      PlacementAfter = ${t.int(change.placementAfter)}
    WHERE RatedMatchId = ${t.int(change.ratedMatchId)} AND PlayerId = ${t.int(change.playerId)};
    IF @@ROWCOUNT <> 1
      THROW 51031, ${`Missing CompetitiveRatingChange for match ${String(change.ratedMatchId)}, player ${String(change.playerId)} during rating rebuild`}, 1;`;
}

/**
 * Replays a partition and writes everything it changes, inside the caller's transaction (futbot's
 * _rebuildRatingPartitionCore with _rebuildRewardPartition). The caller holds the partition's rebuild lock.
 */
export async function rebuildPartitionInTransaction(
  tx: Queries,
  partition: Partition,
  options: { readonly writeFinalRewards: boolean },
): Promise<RebuildCounts> {
  const thresholds = await readThresholds(tx);
  defaultRating(thresholds);
  const [changeRows = [], matchRows = [], participantRows = []] = await tx.sets(sql`
    ${partitionVariables(partition)}
    SELECT crc.RatedMatchId AS rated_match_id, crc.PlayerId AS player_id, crc.EloBefore AS elo_before,
      crc.RankBefore AS rank_before, crc.PlacementBefore AS placement_before
    FROM rocci121_toby.CompetitiveRatingChange crc WITH (HOLDLOCK)
    INNER JOIN rocci121_toby.RatedMatch rm ON rm.Id = crc.RatedMatchId
    WHERE crc.SeasonId = @seasonId AND crc.GameId = @gameId AND crc.ModeCode = @mode
    ORDER BY rm.CompletedAtUtc ASC, rm.Id ASC, crc.Id ASC;
    SELECT Id AS id, CompletedAtUtc AS completed_at, WinnerTeamNumber AS winner_team_number
    FROM rocci121_toby.RatedMatch WITH (HOLDLOCK)
    WHERE SeasonId = @seasonId AND GameId = @gameId AND ModeCode = @mode AND Status = 'completed'
    ORDER BY CompletedAtUtc ASC, Id ASC;
    SELECT rmp.Id AS participant_id, rmp.RatedMatchId AS rated_match_id, rmp.PlayerId AS player_id,
      rmp.TeamNumber AS team_number
    FROM rocci121_toby.RatedMatchParticipant rmp
    INNER JOIN rocci121_toby.RatedMatch rm ON rm.Id = rmp.RatedMatchId
    WHERE rm.SeasonId = @seasonId AND rm.GameId = @gameId AND rm.ModeCode = @mode AND rm.Status = 'completed'
    ORDER BY rm.CompletedAtUtc ASC, rm.Id ASC, rmp.TeamNumber ASC, rmp.Id ASC;
  `);
  const changes: StoredChange[] = (
    changeRows as {
      rated_match_id: number;
      player_id: number;
      elo_before: number;
      rank_before: number;
      placement_before: number;
    }[]
  ).map((row) => ({
    ratedMatchId: row.rated_match_id,
    playerId: row.player_id,
    eloBefore: row.elo_before,
    rankBefore: row.rank_before,
    placementBefore: row.placement_before,
  }));
  const participantsByMatch = new Map<number, CompletedMatch["participants"][number][]>();
  for (const row of participantRows as {
    participant_id: number;
    rated_match_id: number;
    player_id: number;
    team_number: number;
  }[]) {
    const list = participantsByMatch.get(row.rated_match_id) ?? [];
    list.push({ participantId: row.participant_id, playerId: row.player_id, teamNumber: row.team_number });
    participantsByMatch.set(row.rated_match_id, list);
  }
  const matches: CompletedMatch[] = (matchRows as { id: number; completed_at: Date; winner_team_number: number }[]).map(
    (row) => {
      const participants = participantsByMatch.get(row.id) ?? [];
      if (!participants.length)
        throw new Error(`Completed match ${String(row.id)} has no participants during rating rebuild`);
      return { id: row.id, completedAt: row.completed_at, winnerTeamNumber: row.winner_team_number, participants };
    },
  );
  const replay = replayPartition({
    ...partition,
    thresholds,
    changes,
    matches,
    writeFinalRewards: options.writeFinalRewards,
  });

  for (let start = 0; start < replay.changes.length; start += CHANGES_PER_BATCH) {
    const batch = replay.changes.slice(start, start + CHANGES_PER_BATCH);
    await tx.execute(sql`
      ${partitionVariables(partition)}
      ${sql.join(batch.map(changeUpdate), "\n")}
    `);
  }
  // One statement per player, in futbot's order, so UpdatedAtUtc (the Top 10's last tie-breaker) follows it too.
  for (const rating of replay.ratings) {
    await tx.execute(sql`
      ${partitionVariables(partition)}
      DECLARE @playerId INT = ${t.int(rating.playerId)};
      IF EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitivePlayerRating
        WHERE SeasonId = @seasonId AND PlayerId = @playerId AND GameId = @gameId AND ModeCode = @mode
      )
        UPDATE rocci121_toby.CompetitivePlayerRating
        SET Elo = ${rating.elo}, RankNumber = ${t.int(rating.rank)}, MatchWins = ${t.int(rating.wins)},
          MatchLosses = ${t.int(rating.losses)}, PlacementPlayed = ${t.int(rating.placementPlayed)},
          PlacementComplete = ${t.bit(rating.placementComplete)}, PeakElo = ${rating.peakElo},
          PeakRankNumber = ${t.int(rating.peakRank)}, UpdatedAtUtc = SYSUTCDATETIME()
        WHERE SeasonId = @seasonId AND PlayerId = @playerId AND GameId = @gameId AND ModeCode = @mode;
      ELSE
        INSERT INTO rocci121_toby.CompetitivePlayerRating (
          SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber, MatchWins, MatchLosses, PlacementPlayed,
          PlacementComplete, PeakElo, PeakRankNumber
        ) VALUES (
          @seasonId, @playerId, @gameId, @mode, ${rating.elo}, ${t.int(rating.rank)}, ${t.int(rating.wins)},
          ${t.int(rating.losses)}, ${t.int(rating.placementPlayed)}, ${t.bit(rating.placementComplete)}, ${rating.peakElo},
          ${t.int(rating.peakRank)}
        );
    `);
  }
  // The season reward progress (and a completed season's earned tiers) of the partition, from the rewritten changes.
  await writeRewardRows(tx, partition, replay, options.writeFinalRewards);
  return {
    replayedMatchCount: matches.length,
    recalculatedChangeCount: replay.changes.length,
    recalculatedRewardProgressCount: replay.progressRowsTouched,
    recalculatedRewardEarnedCount: replay.earned.length,
    recalculatedRewardCount: options.writeFinalRewards ? replay.earned.length : replay.progressRowsTouched,
  };
}

/**
 * Replaces a partition's reward progress rows (and with writeFinalRewards its earned tiers) with replayed ones, inside
 * the caller's transaction.
 */
async function writeRewardRows(
  tx: Queries,
  partition: Partition,
  rewards: Pick<PartitionReplay, "progress" | "earned">,
  writeFinalRewards: boolean,
): Promise<void> {
  const progressRows = rewards.progress.map(
    ({ playerId, progress }) => sql`(@seasonId, ${t.int(playerId)}, @gameId, @mode,
      ${t.nvarchar(progress.highestEarnedTier, 30)}, ${t.int(progress.highestEarnedTierOrder)},
      ${t.nvarchar(progress.currentTargetTier, 30)}, ${t.int(progress.currentTargetTierOrder)},
      ${t.int(progress.currentTargetWins)}, ${t.int(progress.requiredWins)})`,
  );
  const earnedRows = rewards.earned.map(
    (earned) => sql`(@seasonId, ${t.int(earned.playerId)}, @gameId, @mode, ${t.nvarchar(earned.tier, 30)},
      ${t.int(earned.tierOrder)}, ${t.int(earned.ratedMatchId)}, ${t.int(earned.rankAfter)}, ${earned.eloAfter})`,
  );
  await tx.execute(sql`
    ${partitionVariables(partition)}
    ${
      writeFinalRewards
        ? sql`DELETE FROM rocci121_toby.CompetitiveSeasonRewardEarned
            WHERE SeasonId = @seasonId AND GameId = @gameId AND ModeCode = @mode;`
        : sql``
    }
    DELETE FROM rocci121_toby.CompetitiveSeasonRewardProgress
    WHERE SeasonId = @seasonId AND GameId = @gameId AND ModeCode = @mode;
    ${
      progressRows.length
        ? sql`INSERT INTO rocci121_toby.CompetitiveSeasonRewardProgress (
            SeasonId, PlayerId, GameId, ModeCode, HighestEarnedTier, HighestEarnedTierOrder, CurrentTargetTier,
            CurrentTargetTierOrder, CurrentTargetWins, RequiredWins
          ) VALUES ${sql.join(progressRows)};`
        : sql``
    }
    ${
      earnedRows.length
        ? sql`INSERT INTO rocci121_toby.CompetitiveSeasonRewardEarned (
            SeasonId, PlayerId, GameId, ModeCode, Tier, TierOrder, RatedMatchId, RankAfter, EloAfter
          ) VALUES ${sql.join(earnedRows)};`
        : sql``
    }
  `);
}

/** What a reward rebuild did, in futbot's counts. */
export interface RewardRebuildCounts {
  readonly progressRowsTouched: number;
  readonly earnedRowsInserted: number;
}

/**
 * A partition's season reward progress rebuilt from its stored change rows, inside the caller's transaction (futbot's
 * _rebuildRewardPartition); the season finalization writes the earned tiers with it. The caller holds the season
 * transition lock, which keeps every rating and rollback out.
 */
export async function rebuildRewardsInTransaction(
  tx: Queries,
  partition: Partition,
  options: { readonly writeFinalRewards: boolean },
): Promise<RewardRebuildCounts> {
  const thresholds = await readThresholds(tx);
  const rows = await tx.rows<{
    rated_match_id: number;
    player_id: number;
    outcome: string;
    rank_after: number | null;
    elo_after: number | null;
    placement_before: number | null;
    placement_after: number | null;
  }>(sql`
    ${partitionVariables(partition)}
    SELECT crc.RatedMatchId AS rated_match_id, crc.PlayerId AS player_id, crc.Outcome AS outcome,
      crc.RankAfter AS rank_after, crc.EloAfter AS elo_after, crc.PlacementBefore AS placement_before,
      crc.PlacementAfter AS placement_after
    FROM rocci121_toby.CompetitiveRatingChange crc
    INNER JOIN rocci121_toby.RatedMatch rm ON rm.Id = crc.RatedMatchId
    WHERE crc.SeasonId = @seasonId AND crc.GameId = @gameId AND crc.ModeCode = @mode AND rm.Status = 'completed'
    ORDER BY rm.CompletedAtUtc ASC, rm.Id ASC, crc.Id ASC;
  `);
  // futbot read the numbers with toNumber(): a missing one counted as 0.
  const changes: RewardChangeRow[] = rows.map((row) => ({
    ratedMatchId: row.rated_match_id,
    playerId: row.player_id,
    outcome: row.outcome === "win" ? "win" : "loss",
    rankAfter: row.rank_after ?? 0,
    eloAfter: row.elo_after ?? 0,
    placementBefore: row.placement_before ?? 0,
    placementAfter: row.placement_after ?? 0,
  }));
  const rewards = replayRewards(changes, thresholds, options.writeFinalRewards);
  await writeRewardRows(tx, partition, rewards, options.writeFinalRewards);
  return {
    progressRowsTouched: rewards.progressRowsTouched,
    earnedRowsInserted: options.writeFinalRewards ? rewards.earned.length : 0,
  };
}

async function matchChanges(tx: Queries, ratedMatchId: number): Promise<EngineChange[]> {
  const rows = await tx.rows<ChangeRow>(sql`
    SELECT crc.PlayerId, p.DiscordID AS DiscordId, crc.TeamNumber, crc.Outcome, crc.EloBefore, crc.EloAfter, crc.EloDelta,
      crc.RankBefore, crc.RankAfter, crc.PlacementBefore, crc.PlacementAfter
    FROM rocci121_toby.CompetitiveRatingChange crc
    INNER JOIN dbo.Player p ON p.Id = crc.PlayerId
    WHERE crc.RatedMatchId = ${t.int(ratedMatchId)}
    ORDER BY crc.TeamNumber ASC, crc.Id ASC;
  `);
  return rows.map((row) => toEngineChange(ratedMatchId, row));
}

async function currentRatings(tx: Queries, match: MatchRow, fallbackElo: number): Promise<CurrentRating[]> {
  const rows = await tx.rows<{
    PlayerId: number;
    DiscordId: string;
    TeamNumber: number;
    PlayerName: string;
    CurrentElo: number | null;
    CurrentRankNumber: number | null;
  }>(sql`
    SELECT rmp.PlayerId, rmp.DiscordId, rmp.TeamNumber, p.Name AS PlayerName, cpr.Elo AS CurrentElo,
      cpr.RankNumber AS CurrentRankNumber
    FROM rocci121_toby.RatedMatchParticipant rmp
    INNER JOIN dbo.Player p ON p.Id = rmp.PlayerId
    LEFT JOIN rocci121_toby.CompetitivePlayerRating cpr
      ON cpr.SeasonId = ${t.int(match.SeasonId)} AND cpr.PlayerId = rmp.PlayerId AND cpr.GameId = ${t.int(match.GameId)}
     AND cpr.ModeCode = ${t.varchar(match.ModeCode, 10)}
    WHERE rmp.RatedMatchId = ${t.int(match.Id)}
    ORDER BY rmp.TeamNumber ASC, rmp.Id ASC;
  `);
  return rows.map((row) => ({
    playerId: row.PlayerId,
    discordId: row.DiscordId,
    playerName: row.PlayerName,
    teamNumber: row.TeamNumber,
    currentElo: row.CurrentElo ?? fallbackElo,
    currentRankNumber: row.CurrentRankNumber ?? 0,
  }));
}

type TransactionSummary = Omit<RollbackSummary, "whrSync" | "dbVerification">;

async function summary(
  tx: Queries,
  match: MatchRow,
  rollback: RollbackRow,
  stats: Partial<RebuildCounts> & {
    readonly alreadyRolledBack: boolean;
    readonly snapshotCount: number;
    readonly recalculatedAwardResultCount?: number;
    readonly seasonCompleted?: boolean;
    readonly changes?: EngineChange[];
  },
): Promise<TransactionSummary> {
  const thresholds = await readThresholds(tx);
  return {
    status: stats.alreadyRolledBack ? "already_rolled_back" : "rolled_back",
    alreadyRolledBack: stats.alreadyRolledBack,
    rollbackId: rollback.Id,
    seasonId: match.SeasonId,
    gameId: match.GameId,
    gameCode: match.GameCode,
    mode: match.ModeCode,
    matchId: match.Id,
    matchCode: match.MatchCode,
    matchNumber: match.MatchNumber,
    threadId: match.ThreadId,
    threadUrl: match.ThreadUrl,
    reason: rollback.Reason,
    rolledBackByDiscordId: rollback.RolledBackByDiscordId,
    threadNoticeMessageId: rollback.ThreadNoticeMessageId ?? null,
    threadFinalizeStatus: rollback.ThreadFinalizeStatus ?? "pending",
    snapshotCount: stats.snapshotCount,
    replayedMatchCount: stats.replayedMatchCount ?? 0,
    recalculatedChangeCount: stats.recalculatedChangeCount ?? 0,
    recalculatedRewardCount: stats.recalculatedRewardCount ?? 0,
    recalculatedAwardResultCount: stats.recalculatedAwardResultCount ?? 0,
    seasonCompleted: stats.seasonCompleted ?? false,
    changes: stats.changes ?? (await matchChanges(tx, match.Id)),
    currentRatings: await currentRatings(tx, match, defaultRating(thresholds)),
  };
}

/** The rollback itself, inside the caller's transaction; null when no match has that number. */
export async function rollbackMatchInTransaction(
  tx: Queries,
  request: RollbackRequest,
): Promise<TransactionSummary | null> {
  await takeAppLock(tx, SEASON_TRANSITION_LOCK, "Shared", RATING_LOCK_TIMEOUT_MS);
  const match = await tx.row<MatchRow>(sql`
    SELECT TOP 1 rm.Id, rm.MatchCode, rm.SeasonId, rm.GameId, rm.ModeCode, rm.MatchNumber, rm.Status, rm.ThreadId,
      rm.ThreadUrl, game.Code AS GameCode
    FROM rocci121_toby.RatedMatch rm WITH (UPDLOCK, HOLDLOCK)
    INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = rm.GameId
    WHERE rm.GameId = ${t.int(request.gameId)} AND rm.ModeCode = ${t.varchar(request.mode, 10)}
      AND rm.MatchNumber = ${t.int(request.matchNumber)};
  `);
  if (!match) return null;
  const partition: Partition = { seasonId: match.SeasonId, gameId: match.GameId, mode: match.ModeCode };
  await takeAppLock(
    tx,
    rebuildLockResource(partition.seasonId, partition.gameId, partition.mode),
    "Exclusive",
    ROLLBACK_LOCK_TIMEOUT_MS,
  );
  const label = `${match.GameCode} ${match.ModeCode} #${String(match.MatchNumber)}`;
  if (match.Status === "rolled_back") {
    const rollback = await tx.row<RollbackRow>(sql`
      SELECT TOP 1 * FROM rocci121_toby.CompetitiveMatchRollback WHERE RatedMatchId = ${t.int(match.Id)};
    `);
    if (!rollback) throw new RollbackRefusedError(`Match ${label} is rolled back but has no rollback audit row`);
    return summary(tx, match, rollback, { alreadyRolledBack: true, snapshotCount: 0 });
  }
  if (match.Status !== "completed") {
    throw new RollbackRefusedError(`Match ${label} cannot be rolled back because its status is '${match.Status}'`);
  }
  const originalChanges = await matchChanges(tx, match.Id);
  if (!originalChanges.length) throw new RollbackRefusedError(`Match ${label} has no rating changes to roll back`);
  const rollback = await tx.row<RollbackRow>(sql`
    INSERT INTO rocci121_toby.CompetitiveMatchRollback (
      RatedMatchId, SeasonId, GameId, ModeCode, MatchNumber, RolledBackByDiscordId, Reason
    )
    OUTPUT INSERTED.*
    VALUES (
      ${t.int(match.Id)}, ${t.int(match.SeasonId)}, ${t.int(match.GameId)}, ${match.ModeCode}, ${t.int(match.MatchNumber)},
      ${request.rolledBackByDiscordId}, ${request.reason}
    );
  `);
  if (!rollback) throw new Error(`No rollback row was written for ${label}`);
  const snapshot = await tx.row<{ snapshot_count: number }>(sql`
    ${partitionVariables(partition)}
    DECLARE @rollbackId INT = ${t.int(rollback.Id)};
    INSERT INTO rocci121_toby.CompetitiveMatchRollbackChangeSnapshot (
      RollbackId, CompetitiveRatingChangeId, RatedMatchId, RatedMatchParticipantId, SeasonId, PlayerId, GameId, ModeCode,
      TeamNumber, Outcome, EloBefore, EloAfter, EloDelta, RankBefore, RankAfter, PlacementBefore, PlacementAfter,
      OriginalCreatedAtUtc
    )
    SELECT @rollbackId, crc.Id, crc.RatedMatchId, crc.RatedMatchParticipantId, crc.SeasonId, crc.PlayerId, crc.GameId,
      crc.ModeCode, crc.TeamNumber, crc.Outcome, crc.EloBefore, crc.EloAfter, crc.EloDelta, crc.RankBefore, crc.RankAfter,
      crc.PlacementBefore, crc.PlacementAfter, crc.CreatedAtUtc
    FROM rocci121_toby.CompetitiveRatingChange crc
    WHERE crc.SeasonId = @seasonId AND crc.GameId = @gameId AND crc.ModeCode = @mode
      AND NOT EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitiveMatchRollbackChangeSnapshot existing
        WHERE existing.RollbackId = @rollbackId AND existing.CompetitiveRatingChangeId = crc.Id
      );
    SELECT @@ROWCOUNT AS snapshot_count;
    UPDATE rocci121_toby.RatedMatch SET Status = 'rolled_back' WHERE Id = ${t.int(match.Id)};
  `);
  const season = await tx.row<{ is_completed: boolean }>(sql`
    SELECT TOP 1 IsCompleted AS is_completed FROM rocci121_toby.CompetitiveSeason WHERE Id = ${t.int(match.SeasonId)};
  `);
  const seasonCompleted = season?.is_completed ?? false;
  const rebuild = await rebuildPartitionInTransaction(tx, partition, { writeFinalRewards: seasonCompleted });
  const awards = seasonCompleted ? await rebuildAwardPartition(tx, partition) : 0;
  return summary(tx, { ...match, Status: "rolled_back" }, rollback, {
    alreadyRolledBack: false,
    snapshotCount: snapshot?.snapshot_count ?? 0,
    ...rebuild,
    recalculatedAwardResultCount: awards,
    seasonCompleted,
    changes: originalChanges,
  });
}

/** futbot's buildRollbackVerification over the state read back after the commit. */
export async function verifyRollback(
  db: Queries,
  rollback: TransactionSummary,
  whrSync: RollbackSummary["whrSync"],
): Promise<RollbackVerification> {
  const state = await db.row<{
    MatchId: number;
    MatchStatus: string;
    RollbackId: number | null;
    RollbackRatedMatchId: number | null;
    RollbackSnapshotCount: number;
    CurrentChangeCount: number;
    WhrSyncId: number | null;
    WhrSyncStatus: string | null;
  }>(sql`
    SELECT TOP 1 rm.Id AS MatchId, rm.Status AS MatchStatus, lastRollback.Id AS RollbackId,
      lastRollback.RatedMatchId AS RollbackRatedMatchId, ISNULL(snapshotStats.SnapshotCount, 0) AS RollbackSnapshotCount,
      ISNULL(changeStats.ChangeCount, 0) AS CurrentChangeCount, whr.Id AS WhrSyncId, whr.SyncStatus AS WhrSyncStatus
    FROM rocci121_toby.RatedMatch rm
    OUTER APPLY (
      SELECT TOP 1 rb.Id, rb.RatedMatchId FROM rocci121_toby.CompetitiveMatchRollback rb WHERE rb.RatedMatchId = rm.Id ORDER BY rb.Id DESC
    ) lastRollback
    OUTER APPLY (
      SELECT COUNT(1) AS SnapshotCount FROM rocci121_toby.CompetitiveMatchRollbackChangeSnapshot snapshot
      WHERE snapshot.RollbackId = lastRollback.Id
    ) snapshotStats
    OUTER APPLY (
      SELECT COUNT(1) AS ChangeCount FROM rocci121_toby.CompetitiveRatingChange crc WHERE crc.RatedMatchId = rm.Id
    ) changeStats
    OUTER APPLY (
      SELECT TOP 1 sync.Id, sync.SyncStatus FROM rocci121_toby.CompetitiveWhrSync sync WHERE sync.RatedMatchId = rm.Id ORDER BY sync.Id DESC
    ) whr
    WHERE rm.GameId = ${t.int(rollback.gameId)} AND rm.ModeCode = ${t.varchar(rollback.mode, 10)}
      AND rm.MatchNumber = ${t.int(rollback.matchNumber)};
  `);
  const errors: string[] = [];
  if (!state) {
    errors.push("match readback returned no row");
  } else {
    if (state.MatchId !== rollback.matchId) {
      errors.push(
        `readback match id ${String(state.MatchId)} did not match rollback match id ${String(rollback.matchId)}`,
      );
    }
    if (state.MatchStatus !== "rolled_back")
      errors.push(`RatedMatch status is '${state.MatchStatus}', expected 'rolled_back'`);
    if (!state.RollbackId) {
      errors.push("rollback audit row is missing");
    } else if (state.RollbackId !== rollback.rollbackId) {
      errors.push(`rollback audit row is #${String(state.RollbackId)}, expected #${String(rollback.rollbackId)}`);
    }
    if (!state.RollbackRatedMatchId) {
      errors.push("rollback audit row is not linked to a RatedMatch");
    } else if (state.RollbackRatedMatchId !== rollback.matchId) {
      errors.push(
        `rollback audit row points to RatedMatch ${String(state.RollbackRatedMatchId)}, expected ${String(rollback.matchId)}`,
      );
    }
    if (!rollback.alreadyRolledBack && state.RollbackSnapshotCount < rollback.snapshotCount) {
      errors.push(
        `rollback snapshot count is ${String(state.RollbackSnapshotCount)}, expected at least ${String(rollback.snapshotCount)}`,
      );
    }
    if (whrSync?.syncStatus === "rolled_back" && state.WhrSyncStatus !== "rolled_back") {
      errors.push(`WHR/TST sync status is '${state.WhrSyncStatus ?? "missing"}', expected 'rolled_back'`);
    }
  }
  return {
    verified: errors.length === 0,
    errors,
    matchId: state?.MatchId ?? null,
    matchStatus: state?.MatchStatus ?? null,
    rollbackId: state?.RollbackId ?? null,
    rollbackSnapshotCount: state?.RollbackSnapshotCount ?? 0,
    currentChangeCount: state?.CurrentChangeCount ?? 0,
    whrSyncId: state?.WhrSyncId ?? null,
    whrSyncStatus: state?.WhrSyncStatus ?? null,
  };
}

/**
 * Rolls a match back and rebuilds its partition, then takes back its legacy mirror and reads the state back (futbot's
 * rollbackCompetitiveMatch). Null when no match has that number; RollbackRefusedError when it cannot be rolled back or
 * the read-back does not match.
 */
export async function rollbackMatch(db: Database, request: RollbackRequest): Promise<RollbackSummary | null> {
  const rolledBack = await db.transaction((tx) => rollbackMatchInTransaction(tx, request), {
    skipPlayerActivity: true,
    retries: 1,
  });
  if (!rolledBack) return null;
  let whrSync: RollbackSummary["whrSync"];
  try {
    whrSync = await markRolledBack(db, rolledBack.matchId);
  } catch (error) {
    whrSync = {
      syncStatus: "failed",
      lastError: error instanceof Error ? error.message : "Unknown WHR/TST sync failure",
    };
  }
  const dbVerification = await verifyRollback(db, rolledBack, whrSync);
  if (!dbVerification.verified) {
    throw new RollbackRefusedError(
      `Rollback DB verification failed for ${rolledBack.gameCode} ${rolledBack.mode} #${String(rolledBack.matchNumber)}: ${dbVerification.errors.join("; ")}`,
    );
  }
  return { ...rolledBack, whrSync, dbVerification };
}
