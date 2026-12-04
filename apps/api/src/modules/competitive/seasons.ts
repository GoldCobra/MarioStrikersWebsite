// The season transitions (futbot's beginDueSeasonEnding, finalizeDueEndingSeason and activateDueSeason, statement for
// statement; docs/adr/0020). The seasons job runs them every minute, as futbot's tick did:
// 1. ending: an active season past its end date stops queueing; its running matches get the grace period;
// 2. finalization: after the grace period the running matches are cancelled, the ratings snapshotted, the final
//    rewards and the awards written for every partition, and the season completed;
// 3. activation: the next due season starts with the ladder carried over (its SoftResetFactor) and its number sequences.
// Each step is one READ COMMITTED transaction under the season transition app lock, exclusive and without waiting: a
// step that finds a rating or rollback in it runs again next minute. futbot's UPDLOCK/HOLDLOCK hints, plus HOLDLOCK on
// the cancel and the snapshot read, stand in for its SERIALIZABLE level. A step writes its Discord events (outbox.ts) in
// its own transaction, so they exist exactly when the step committed.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { rebuildAwardPartition } from "./awards.ts";
import { CompetitiveLockBusyError } from "./errors.ts";
import { SEASON_TRANSITION_LOCK, takeAppLock } from "./locks.ts";
import { readThresholds, type Partition } from "./match-rating.ts";
import { queueDiscordEvent } from "./outbox.ts";
import { PLACEMENT_MATCHES, defaultRating } from "./rating.ts";
import { rebuildRewardsInTransaction } from "./rollback.ts";

/** How long the running matches of an ended season may still finish before the finalization cancels them. */
export const SEASON_END_GRACE_MINUTES = 60;

export interface SeasonRef {
  readonly seasonId: number;
  readonly name: string;
}

/** A match the finalization cancelled: futbot posts the season-end notice in its thread. */
export interface SeasonEndCancelledMatch {
  readonly ratedMatchId: number;
  readonly matchCode: string;
  readonly gameCode: string;
  readonly mode: string;
  readonly matchNumber: number | null;
  readonly seasonMatchNumber: number | null;
  readonly threadId: string | null;
  readonly threadUrl: string | null;
}

export interface FinalizedSeason extends SeasonRef {
  readonly cancelledMatches: readonly SeasonEndCancelledMatch[];
  readonly snapshotRows: number;
  /** Per partition: reward progress rows touched and earned tiers written (futbot's counts), award results. */
  readonly partitions: readonly {
    readonly gameId: number;
    readonly mode: string;
    readonly progressRowsTouched: number;
    readonly earnedRowsInserted: number;
    readonly awardResults: number;
  }[];
}

export interface SeasonStepsReport {
  /** Whether the cheap check found a step due (nothing else ran without it). */
  readonly due: boolean;
  readonly ended: SeasonRef | null;
  readonly finalized: FinalizedSeason | null;
  readonly activated: SeasonRef | null;
  /** The steps that found the season transition lock taken; they run again next minute. */
  readonly busy: readonly SeasonStep[];
}

export type SeasonStep = "ending" | "finalization" | "activation";

interface SeasonRow extends Row {
  Id: number;
  DisplayName: string;
}

interface CancelledRow extends Row {
  Id: number;
  MatchCode: string;
  ModeCode: string;
  MatchNumber: number | null;
  SeasonMatchNumber: number | null;
  ThreadId: string | null;
  ThreadUrl: string | null;
  GameType: string;
}

const toRef = (row: SeasonRow): SeasonRef => ({ seasonId: row.Id, name: row.DisplayName });

/** One read: is any step due? The job runs the steps only then. */
export async function seasonStepsDue(db: Queries): Promise<boolean> {
  const row = await db.row<{ due: number }>(sql`
    SELECT CASE
      WHEN EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitiveSeason
        WHERE LifecycleStatus = 'active' AND IsActive = 1 AND EndDateUtc <= SYSUTCDATETIME()
      ) THEN 1
      WHEN EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitiveSeason
        WHERE LifecycleStatus = 'ending' AND FinalizeAfterUtc <= SYSUTCDATETIME()
      ) THEN 1
      WHEN NOT EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitiveSeason WHERE LifecycleStatus IN ('active','ending') OR IsActive = 1
      ) AND EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitiveSeason
        WHERE LifecycleStatus = 'scheduled' AND IsCompleted = 0 AND StartDateUtc <= SYSUTCDATETIME()
      ) THEN 1
      ELSE 0
    END AS due;
  `);
  return row?.due === 1;
}

/** Step 1: the earliest active season past its end date starts ending. */
export async function beginDueSeasonEnding(tx: Queries): Promise<SeasonRef | null> {
  const season = await tx.row<SeasonRow>(sql`
    UPDATE rocci121_toby.CompetitiveSeason
    SET LifecycleStatus = 'ending',
      IsActive = 0,
      EndingStartedAtUtc = COALESCE(EndingStartedAtUtc, SYSUTCDATETIME()),
      FinalizeAfterUtc = COALESCE(FinalizeAfterUtc, DATEADD(minute, ${SEASON_END_GRACE_MINUTES}, EndDateUtc)),
      TransitionLastAttemptAtUtc = SYSUTCDATETIME(),
      TransitionAttemptCount = TransitionAttemptCount + 1,
      TransitionLastError = NULL
    OUTPUT INSERTED.Id, INSERTED.DisplayName
    WHERE Id = (
      SELECT TOP 1 Id
      FROM rocci121_toby.CompetitiveSeason WITH (UPDLOCK, HOLDLOCK)
      WHERE LifecycleStatus = 'active' AND IsActive = 1 AND EndDateUtc <= SYSUTCDATETIME()
      ORDER BY EndDateUtc ASC, Id ASC
    );
  `);
  if (!season) return null;
  await queueDiscordEvent(tx, "season_ending", { seasonId: season.Id, detail: { season: season.Id } });
  return toRef(season);
}

/** Step 2: the earliest ending season past its grace period is finalized and completed. */
export async function finalizeDueEndingSeason(tx: Queries): Promise<FinalizedSeason | null> {
  const season = await tx.row<SeasonRow>(sql`
    SELECT TOP 1 Id, DisplayName
    FROM rocci121_toby.CompetitiveSeason WITH (UPDLOCK, HOLDLOCK)
    WHERE LifecycleStatus = 'ending' AND FinalizeAfterUtc <= SYSUTCDATETIME()
    ORDER BY FinalizeAfterUtc ASC, Id ASC;
  `);
  if (!season) return null;
  const seasonId = t.int(season.Id);

  const cancelledRows = await tx.rows<CancelledRow>(sql`
    DECLARE @CancelledMatches TABLE (
      Id INT,
      MatchCode NVARCHAR(100),
      GameId TINYINT,
      ModeCode VARCHAR(10),
      MatchNumber INT,
      SeasonMatchNumber INT,
      ThreadId NVARCHAR(30),
      ThreadUrl NVARCHAR(300)
    );
    UPDATE rm
    SET Status = 'cancelled', CancelReason = 'season_end_cancelled', CancelledAtUtc = SYSUTCDATETIME()
    OUTPUT INSERTED.Id, INSERTED.MatchCode, INSERTED.GameId, INSERTED.ModeCode, INSERTED.MatchNumber,
      INSERTED.SeasonMatchNumber, INSERTED.ThreadId, INSERTED.ThreadUrl
    INTO @CancelledMatches
    FROM rocci121_toby.RatedMatch rm WITH (HOLDLOCK)
    WHERE rm.SeasonId = ${seasonId} AND rm.Status IN ('creating','active');
    SELECT cancelled.Id, cancelled.MatchCode, cancelled.ModeCode, cancelled.MatchNumber, cancelled.SeasonMatchNumber,
      cancelled.ThreadId, cancelled.ThreadUrl, game.Code AS GameType
    FROM @CancelledMatches cancelled
    INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = cancelled.GameId
    ORDER BY cancelled.Id ASC;
  `);

  const [snapshotRows = 0] = await tx.execute(sql`
    INSERT INTO rocci121_toby.CompetitiveSeasonSnapshot (
      SeasonId, PlayerId, GameId, ModeCode, FinalElo, FinalRankNumber, PeakElo, PeakRankNumber, TotalWins, TotalLosses
    )
    SELECT SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber, PeakElo, PeakRankNumber, MatchWins, MatchLosses
    FROM rocci121_toby.CompetitivePlayerRating rating WITH (HOLDLOCK)
    WHERE SeasonId = ${seasonId}
      AND NOT EXISTS (
        SELECT 1
        FROM rocci121_toby.CompetitiveSeasonSnapshot existing WITH (HOLDLOCK)
        WHERE existing.SeasonId = rating.SeasonId
          AND existing.PlayerId = rating.PlayerId
          AND existing.GameId = rating.GameId
          AND existing.ModeCode = rating.ModeCode
      );
  `);

  const partitionRows = await tx.rows<{ GameId: number; ModeCode: string }>(sql`
    SELECT game.Id AS GameId, mode.Code AS ModeCode
    FROM rocci121_toby.CompetitiveGame game
    CROSS JOIN rocci121_toby.CompetitiveMode mode
    WHERE game.IsActive = 1 AND mode.IsActive = 1
    ORDER BY game.SortOrder ASC, mode.SortOrder ASC;
  `);
  const partitions: FinalizedSeason["partitions"][number][] = [];
  for (const row of partitionRows) {
    const partition: Partition = { seasonId: season.Id, gameId: row.GameId, mode: row.ModeCode };
    const rewards = await rebuildRewardsInTransaction(tx, partition, { writeFinalRewards: true });
    const awardResults = await rebuildAwardPartition(tx, partition);
    partitions.push({ gameId: row.GameId, mode: row.ModeCode, ...rewards, awardResults });
  }

  await tx.execute(sql`
    UPDATE rocci121_toby.CompetitiveSeason
    SET LifecycleStatus = 'completed',
      IsActive = 0,
      IsCompleted = 1,
      FinalizedAtUtc = COALESCE(FinalizedAtUtc, SYSUTCDATETIME()),
      TransitionLastAttemptAtUtc = SYSUTCDATETIME(),
      TransitionAttemptCount = TransitionAttemptCount + 1,
      TransitionLastError = NULL
    WHERE Id = ${seasonId};
  `);

  const cancelledMatches = cancelledRows.map((row): SeasonEndCancelledMatch => ({
    ratedMatchId: row.Id,
    matchCode: row.MatchCode,
    gameCode: row.GameType,
    mode: row.ModeCode,
    matchNumber: row.MatchNumber,
    seasonMatchNumber: row.SeasonMatchNumber,
    threadId: row.ThreadId,
    threadUrl: row.ThreadUrl,
  }));
  for (const match of cancelledMatches) {
    const { ratedMatchId, ...detail } = match;
    await queueDiscordEvent(tx, "match_cancelled", { seasonId: season.Id, ratedMatchId, detail });
  }
  await queueDiscordEvent(tx, "season_finalized", {
    seasonId: season.Id,
    detail: { season: season.Id, cancelledMatches: cancelledMatches.length },
  });
  return { ...toRef(season), cancelledMatches, snapshotRows, partitions };
}

/** Step 3: with no season active or ending, the earliest due scheduled season starts. */
export async function activateDueSeason(tx: Queries): Promise<SeasonRef | null> {
  const blocking = await tx.row<{ Id: number }>(sql`
    SELECT TOP 1 Id
    FROM rocci121_toby.CompetitiveSeason WITH (UPDLOCK, HOLDLOCK)
    WHERE LifecycleStatus IN ('active','ending') OR IsActive = 1;
  `);
  if (blocking) return null;
  const next = await tx.row<SeasonRow & { SoftResetFactor: number }>(sql`
    SELECT TOP 1 Id, DisplayName, SoftResetFactor
    FROM rocci121_toby.CompetitiveSeason WITH (UPDLOCK, HOLDLOCK)
    WHERE LifecycleStatus = 'scheduled' AND IsCompleted = 0 AND StartDateUtc <= SYSUTCDATETIME()
    ORDER BY StartDateUtc ASC, Id ASC;
  `);
  if (!next) return null;
  const newSeasonId = t.int(next.Id);

  const previous = await tx.row<{ Id: number }>(sql`
    SELECT TOP 1 Id
    FROM rocci121_toby.CompetitiveSeason
    WHERE LifecycleStatus = 'completed' AND IsCompleted = 1
    ORDER BY EndDateUtc DESC, Id DESC;
  `);
  if (previous) {
    // The ladder carries over: placed players keep their rank and stay placed, unplaced ones play their placement
    // again. SoftResetFactor sets how much ELO carries over (1.00 all, 0.70 the usual soft reset, 0.00 none). The
    // numbers are bound untyped, as futbot bound them, so the arithmetic is the same.
    const floor = defaultRating(await readThresholds(tx));
    await tx.execute(sql`
      INSERT INTO rocci121_toby.CompetitivePlayerRating (
        SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber, PlacementPlayed, PlacementComplete, PeakElo, PeakRankNumber
      )
      SELECT ${newSeasonId}, oldRating.PlayerId, oldRating.GameId, oldRating.ModeCode,
        carriedElo.Elo,
        CASE WHEN oldRating.PlacementComplete = 1 THEN carriedRank.RankNumber ELSE 0 END,
        CASE WHEN oldRating.PlacementComplete = 1 THEN ${PLACEMENT_MATCHES} ELSE 0 END,
        CASE WHEN oldRating.PlacementComplete = 1 THEN 1 ELSE 0 END,
        carriedElo.Elo,
        CASE WHEN oldRating.PlacementComplete = 1 THEN carriedRank.RankNumber ELSE 0 END
      FROM rocci121_toby.CompetitivePlayerRating oldRating
      CROSS APPLY (
        SELECT ${floor} + (oldRating.Elo - ${floor}) * ${next.SoftResetFactor} AS Elo
      ) AS carriedElo
      CROSS APPLY (
        SELECT ISNULL(MAX(threshold.RankNumber), 1) AS RankNumber
        FROM rocci121_toby.CompetitiveRankThreshold threshold
        WHERE threshold.IsActive = 1 AND threshold.RankNumber > 0 AND threshold.MinElo <= carriedElo.Elo
      ) AS carriedRank
      WHERE oldRating.SeasonId = ${t.int(previous.Id)}
        AND NOT EXISTS (
          SELECT 1
          FROM rocci121_toby.CompetitivePlayerRating newRating
          WHERE newRating.SeasonId = ${newSeasonId}
            AND newRating.PlayerId = oldRating.PlayerId
            AND newRating.GameId = oldRating.GameId
            AND newRating.ModeCode = oldRating.ModeCode
        );
    `);
  }

  await tx.execute(sql`
    INSERT INTO rocci121_toby.CompetitiveSeasonMatchSequence (SeasonId, GameId, ModeCode, NextSeasonMatchNumber)
    SELECT ${newSeasonId}, game.Id, mode.Code, 1
    FROM rocci121_toby.CompetitiveGame game
    CROSS JOIN rocci121_toby.CompetitiveMode mode
    WHERE game.IsActive = 1
      AND mode.IsActive = 1
      AND NOT EXISTS (
        SELECT 1
        FROM rocci121_toby.CompetitiveSeasonMatchSequence existing
        WHERE existing.SeasonId = ${newSeasonId} AND existing.GameId = game.Id AND existing.ModeCode = mode.Code
      );
  `);

  await tx.execute(sql`
    UPDATE rocci121_toby.CompetitiveSeason
    SET LifecycleStatus = 'active',
      IsActive = 1,
      IsCompleted = 0,
      ActivatedAtUtc = COALESCE(ActivatedAtUtc, SYSUTCDATETIME()),
      TransitionLastAttemptAtUtc = SYSUTCDATETIME(),
      TransitionAttemptCount = TransitionAttemptCount + 1,
      TransitionLastError = NULL
    WHERE Id = ${newSeasonId};
  `);
  await queueDiscordEvent(tx, "season_activated", { seasonId: next.Id, detail: { season: next.Id } });
  return toRef(next);
}

const BUSY = Symbol("busy");

/** One step in its own transaction, under the season transition lock (exclusive, no wait). */
async function step<T>(db: Database, work: (tx: Queries) => Promise<T>): Promise<T | typeof BUSY> {
  try {
    return await db.transaction(async (tx) => {
      await takeAppLock(tx, SEASON_TRANSITION_LOCK, "Exclusive", 0);
      return work(tx);
    });
  } catch (error) {
    if (error instanceof CompetitiveLockBusyError) return BUSY;
    throw error;
  }
}

/** The seasons job: the due steps in futbot's order (ending, finalization, activation), each its own transaction. */
export async function runDueSeasonSteps(db: Database): Promise<SeasonStepsReport> {
  if (!(await seasonStepsDue(db))) return { due: false, ended: null, finalized: null, activated: null, busy: [] };
  const busy: SeasonStep[] = [];
  const ended = await step(db, beginDueSeasonEnding);
  if (ended === BUSY) busy.push("ending");
  const finalized = await step(db, finalizeDueEndingSeason);
  if (finalized === BUSY) busy.push("finalization");
  const activated = await step(db, activateDueSeason);
  if (activated === BUSY) busy.push("activation");
  return {
    due: true,
    ended: ended === BUSY ? null : ended,
    finalized: finalized === BUSY ? null : finalized,
    activated: activated === BUSY ? null : activated,
    busy,
  };
}
