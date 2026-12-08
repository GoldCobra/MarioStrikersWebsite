// A rated match rated in one transaction (docs/adr/0020), for every source but Recharged's reports (repository.ts): a
// queue match futbot completed in its thread, and a manual tournament report (reports.ts). The rules are rating.ts and
// rewards.ts, the only copy; the writes are futbot's recordMatchCompletion, value for value:
// - every player is rated against the other team's average rating before the match, all at once;
// - the change rows, the rating rows (one statement per player, in participant order, as futbot wrote them: the
//   season's Top 10 breaks ties on UpdatedAtUtc), and the season reward progress;
// - the match completed at the rating time (completion time is rating time: a rollback replays by it).
// A match is rated once: change rows that exist already are answered as they are. A cancelled match, or one whose
// season is over, is never rated.
//
// Locks, in the order of the lock protocol (docs/adr/0020): the season transition lock (shared), the match row, the
// partition's rebuild lock (shared), the number sequences (a new match only), the rating rows in player order, the
// change rows before the rating updates (their trigger locks dbo.Player), the reward progress rows last.

import type { Queries, Row } from "../../db/database.ts";
import { sql, t, type SqlValue, type Statement } from "../../db/sql.ts";
import { CompetitiveLockBusyError, SEASON_TRANSITION_LOCK, rebuildLockResource, takeAppLock } from "./locks.ts";
import {
  PLACEMENT_MATCHES,
  placementRulesFor,
  rateTeams,
  ratingRulesFor,
  startRating,
  type PlayerRating,
  type RankThreshold,
  type RatingResult,
} from "./rating.ts";
import {
  advanceRewardProgress,
  countsAsRewardWin,
  hasRewardProgress,
  initialRewardProgress,
  rewardTierOrderForRank,
  type RewardProgress,
} from "./rewards.ts";

/** How long a rating waits for a lock a season step or a rollback holds; then it answers busy and is tried again. */
export const RATING_LOCK_TIMEOUT_MS = 5_000;

export interface Threshold extends RankThreshold {
  readonly tier: string | null;
}

/** One player's rating change, in futbot's shape (normalizeChangeRow and recordMatchCompletion's answer). */
export interface EngineChange {
  readonly ratedMatchId: number;
  readonly playerId: number;
  readonly discordId: string;
  readonly teamNumber: number;
  readonly outcome: "win" | "loss";
  readonly eloBefore: number;
  readonly eloAfter: number;
  readonly eloDelta: number;
  readonly rankBefore: number;
  readonly rankAfter: number;
  readonly placementBefore: number;
  readonly placementAfter: number;
  readonly placementComplete: boolean;
  readonly placementGamesLeft: number;
}

/** The rated match a rating answers about. */
export interface RatedMatchInfo {
  readonly id: number;
  readonly seasonId: number;
  readonly seasonName: string;
  readonly gameId: number;
  readonly gameCode: string;
  readonly mode: string;
  readonly matchNumber: number;
}

/** The result futbot reports when the match reached its first-to. */
export interface MatchResult {
  readonly winnerTeamNumber: 1 | 2;
  readonly team1Score: number;
  readonly team2Score: number;
  readonly homeTeamNumber: number;
  readonly awayTeamNumber: number;
  /** The season futbot holds the match in; a match of another season is refused (futbot's check). */
  readonly seasonId?: number | null;
}

export type CompletionOutcome =
  | { readonly status: "rated"; readonly match: RatedMatchInfo; readonly changes: readonly EngineChange[] }
  | { readonly status: "already_rated"; readonly match: RatedMatchInfo; readonly changes: readonly EngineChange[] }
  | { readonly status: "not_found" | "cancelled" | "season_closed" | "not_ready" | "season_mismatch" };

/** A player of the match being rated. */
export interface RatingSide {
  readonly participantId: number;
  readonly playerId: number;
  readonly discordId: string;
  readonly teamNumber: number;
}

export interface RatingRow extends Row {
  id: number;
  player_id: number;
  elo: number;
  rank_number: number;
  placement_played: number;
  placement_complete: boolean;
  peak_elo: number;
  peak_rank_number: number;
}

export interface ProgressRow extends Row {
  player_id: number;
  highest_earned_tier: string | null;
  highest_earned_tier_order: number;
  current_target_tier: string | null;
  current_target_tier_order: number | null;
  current_target_wins: number;
  required_wins: number;
}

export interface ChangeRow extends Row {
  PlayerId: number;
  DiscordId: string;
  TeamNumber: number;
  Outcome: "win" | "loss";
  EloBefore: number;
  EloAfter: number;
  EloDelta: number;
  RankBefore: number;
  RankAfter: number;
  PlacementBefore: number;
  PlacementAfter: number;
}

interface MatchRow extends Row {
  id: number;
  season_id: number;
  season_name: string;
  lifecycle_status: string;
  game_id: number;
  game_code: string;
  mode: string;
  match_number: number;
  status: string;
}

export interface Partition {
  readonly seasonId: number;
  readonly gameId: number;
  readonly mode: string;
}

/** The partition as the batch's variables (@seasonId, @gameId, @mode), the column types of the rating tables. */
export function partitionVariables({ seasonId, gameId, mode }: Partition): Statement {
  return sql`DECLARE @seasonId INT = ${t.int(seasonId)};
    DECLARE @gameId TINYINT = ${t.int(gameId)};
    DECLARE @mode VARCHAR(10) = ${t.varchar(mode, 10)};`;
}

export async function readThresholds(tx: Queries): Promise<Threshold[]> {
  const rows = await tx.rows<{ rank_number: number; min_elo: number; tier: string | null }>(sql`
    SELECT RankNumber AS rank_number, MinElo AS min_elo, Tier AS tier
    FROM rocci121_toby.CompetitiveRankThreshold
    WHERE IsActive = 1
    ORDER BY RankNumber;
  `);
  return rows.map((row) => ({ rankNumber: row.rank_number, minElo: row.min_elo, tier: row.tier, isActive: true }));
}

/** futbot's normalizeChangeRow: a stored change row as a rating's answer. */
export function toEngineChange(ratedMatchId: number, row: ChangeRow): EngineChange {
  const placementAfter = row.PlacementAfter;
  const placementComplete = placementAfter >= PLACEMENT_MATCHES;
  return {
    ratedMatchId,
    playerId: row.PlayerId,
    discordId: row.DiscordId,
    teamNumber: row.TeamNumber,
    outcome: row.Outcome,
    eloBefore: row.EloBefore,
    eloAfter: row.EloAfter,
    eloDelta: row.EloDelta,
    rankBefore: row.RankBefore,
    rankAfter: row.RankAfter,
    placementBefore: row.PlacementBefore,
    placementAfter,
    placementComplete,
    placementGamesLeft: placementComplete ? 0 : PLACEMENT_MATCHES - placementAfter,
  };
}

function toPlayerRating(row: RatingRow): PlayerRating {
  return {
    elo: row.elo,
    rankNumber: row.rank_number,
    placementPlayed: row.placement_played,
    placementComplete: row.placement_complete,
    peakElo: row.peak_elo,
    peakRankNumber: row.peak_rank_number,
  };
}

/**
 * The partition's rebuild lock (shared), then both new match numbers when asked (futbot's createMatchHeader), then the
 * players' rating rows, created at the partition's start rating when missing and locked in player order.
 */
export async function lockPartitionRatings(
  tx: Queries,
  partition: Partition,
  playerIds: readonly number[],
  startElo: number,
  options: { readonly numbers: boolean },
): Promise<{ ratings: ReadonlyMap<number, RatingRow>; matchNumber: number | null; seasonMatchNumber: number | null }> {
  await takeAppLock(
    tx,
    rebuildLockResource(partition.seasonId, partition.gameId, partition.mode),
    "Shared",
    RATING_LOCK_TIMEOUT_MS,
  );
  let matchNumber: number | null = null;
  let seasonMatchNumber: number | null = null;
  if (options.numbers) {
    const numbers = await tx.row<{ match_number: number; season_match_number: number }>(sql`
      ${partitionVariables(partition)}
      DECLARE @matchNumber INT;
      UPDATE rocci121_toby.CompetitiveMatchSequence WITH (UPDLOCK, HOLDLOCK)
      SET @matchNumber = NextMatchNumber, NextMatchNumber = NextMatchNumber + 1, UpdatedAtUtc = SYSUTCDATETIME()
      WHERE GameId = @gameId AND ModeCode = @mode;
      IF @matchNumber IS NULL
      BEGIN
        INSERT INTO rocci121_toby.CompetitiveMatchSequence (GameId, ModeCode, NextMatchNumber) VALUES (@gameId, @mode, 2);
        SET @matchNumber = 1;
      END
      DECLARE @seasonMatchNumber INT;
      UPDATE rocci121_toby.CompetitiveSeasonMatchSequence WITH (UPDLOCK, HOLDLOCK)
      SET @seasonMatchNumber = NextSeasonMatchNumber, NextSeasonMatchNumber = NextSeasonMatchNumber + 1,
        UpdatedAtUtc = SYSUTCDATETIME()
      WHERE SeasonId = @seasonId AND GameId = @gameId AND ModeCode = @mode;
      IF @seasonMatchNumber IS NULL
      BEGIN
        INSERT INTO rocci121_toby.CompetitiveSeasonMatchSequence (SeasonId, GameId, ModeCode, NextSeasonMatchNumber)
        VALUES (@seasonId, @gameId, @mode, 2);
        SET @seasonMatchNumber = 1;
      END
      SELECT @matchNumber AS match_number, @seasonMatchNumber AS season_match_number;
    `);
    if (!numbers?.match_number || !numbers.season_match_number) {
      throw new Error(
        `No match number for season ${String(partition.seasonId)} game ${String(partition.gameId)} ${partition.mode}`,
      );
    }
    matchNumber = numbers.match_number;
    seasonMatchNumber = numbers.season_match_number;
  }
  const ordered = [...new Set(playerIds)].sort((a, b) => a - b);
  const ensure = ordered.map(
    (playerId) => sql`
      IF NOT EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitivePlayerRating WITH (UPDLOCK, HOLDLOCK)
        WHERE SeasonId = @seasonId AND PlayerId = ${t.int(playerId)} AND GameId = @gameId AND ModeCode = @mode
      )
        INSERT INTO rocci121_toby.CompetitivePlayerRating
          (SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber, PeakElo, PeakRankNumber)
        VALUES (@seasonId, ${t.int(playerId)}, @gameId, @mode, ${startElo}, 0, ${startElo}, 0);`,
  );
  const rows = await tx.rows<RatingRow>(sql`
    ${partitionVariables(partition)}
    ${sql.join(ensure, "\n")}
    SELECT rating.Id AS id, rating.PlayerId AS player_id, rating.Elo AS elo, rating.RankNumber AS rank_number,
      rating.PlacementPlayed AS placement_played, rating.PlacementComplete AS placement_complete,
      rating.PeakElo AS peak_elo, rating.PeakRankNumber AS peak_rank_number
    FROM rocci121_toby.CompetitivePlayerRating rating WITH (UPDLOCK, HOLDLOCK)
    WHERE rating.SeasonId = @seasonId AND rating.GameId = @gameId AND rating.ModeCode = @mode
      AND rating.PlayerId IN (${sql.list(ordered.map((id) => t.int(id)))})
    ORDER BY rating.PlayerId;
  `);
  return { ratings: new Map(rows.map((row) => [row.player_id, row])), matchNumber, seasonMatchNumber };
}

/**
 * The players rated: their rating rows and what the match does to each, in participant order, by the rules that apply
 * when the match is completed.
 */
export function rateSides(
  sides: readonly RatingSide[],
  ratings: ReadonlyMap<number, RatingRow>,
  winnerTeamNumber: number,
  thresholds: readonly Threshold[],
  partition: Partition,
  completedAt: Date,
): { readonly side: RatingSide; readonly ratingId: number; readonly result: RatingResult }[] {
  const entries = sides.map((side) => {
    const row = ratings.get(side.playerId);
    if (!row) throw new Error(`No rating row for player ${String(side.playerId)}`);
    return { side, row };
  });
  const results = rateTeams(
    entries.map(({ side, row }) => ({
      playerId: side.playerId,
      teamNumber: side.teamNumber,
      rating: toPlayerRating(row),
    })),
    winnerTeamNumber,
    thresholds,
    ratingRulesFor(partition, completedAt),
  );
  return entries.map(({ side, row }, index) => {
    const result = results[index];
    if (!result) throw new Error(`No rating result for player ${String(side.playerId)}`);
    return { side, ratingId: row.id, result };
  });
}

/** futbot's change row values of one player, in the column order of the INSERT. */
function changeValues(ratedMatchId: SqlValue, { side, result }: { side: RatingSide; result: RatingResult }) {
  return sql`(${ratedMatchId}, ${t.int(side.participantId)}, @seasonId, ${t.int(side.playerId)}, @gameId, @mode,
      ${t.int(side.teamNumber)}, ${result.won ? "win" : "loss"}, ${result.eloBefore}, ${result.eloAfter},
      ${result.eloAfter - result.eloBefore}, ${t.int(result.rankBefore)}, ${t.int(result.rankAfter)},
      ${t.int(result.placementBefore)}, ${t.int(result.placementAfter)})`;
}

/**
 * The change rows, then each rating row (one statement per player, in participant order, as futbot wrote them), then
 * the reward progress rows locked; answers those progress rows.
 */
export async function writeChangesAndRatings(
  tx: Queries,
  partition: Partition,
  ratedMatchId: number,
  rated: readonly { readonly side: RatingSide; readonly ratingId: number; readonly result: RatingResult }[],
): Promise<ReadonlyMap<number, ProgressRow>> {
  await tx.execute(sql`
    ${partitionVariables(partition)}
    INSERT INTO rocci121_toby.CompetitiveRatingChange (
      RatedMatchId, RatedMatchParticipantId, SeasonId, PlayerId, GameId, ModeCode, TeamNumber, Outcome,
      EloBefore, EloAfter, EloDelta, RankBefore, RankAfter, PlacementBefore, PlacementAfter
    )
    VALUES ${sql.join(rated.map((entry) => changeValues(t.int(ratedMatchId), entry)))};
  `);
  for (const { ratingId, result } of rated) {
    await tx.execute(sql`
      UPDATE rocci121_toby.CompetitivePlayerRating
      SET Elo = ${result.eloAfter}, RankNumber = ${t.int(result.rankAfter)},
        MatchWins = MatchWins + ${t.int(result.won ? 1 : 0)}, MatchLosses = MatchLosses + ${t.int(result.won ? 0 : 1)},
        PlacementPlayed = ${t.int(result.placementAfter)}, PlacementComplete = ${t.bit(result.placementCompleteAfter)},
        PeakElo = ${result.peakEloAfter}, PeakRankNumber = ${t.int(result.peakRankAfter)},
        UpdatedAtUtc = SYSUTCDATETIME()
      WHERE Id = ${t.int(ratingId)};
    `);
  }
  const playerIds = [...new Set(rated.map((entry) => entry.side.playerId))].sort((a, b) => a - b);
  const progress = await tx.rows<ProgressRow>(sql`
    ${partitionVariables(partition)}
    SELECT progress.PlayerId AS player_id, progress.HighestEarnedTier AS highest_earned_tier,
      progress.HighestEarnedTierOrder AS highest_earned_tier_order, progress.CurrentTargetTier AS current_target_tier,
      progress.CurrentTargetTierOrder AS current_target_tier_order, progress.CurrentTargetWins AS current_target_wins,
      progress.RequiredWins AS required_wins
    FROM rocci121_toby.CompetitiveSeasonRewardProgress progress WITH (UPDLOCK, HOLDLOCK)
    WHERE progress.SeasonId = @seasonId AND progress.GameId = @gameId AND progress.ModeCode = @mode
      AND progress.PlayerId IN (${sql.list(playerIds.map((id) => t.int(id)))})
    ORDER BY progress.PlayerId;
  `);
  return new Map(progress.map((row) => [row.player_id, row]));
}

function toProgress(row: ProgressRow | undefined): RewardProgress | null {
  if (!row) return null;
  return {
    highestEarnedTier: row.highest_earned_tier,
    highestEarnedTierOrder: row.highest_earned_tier_order,
    currentTargetTier: row.current_target_tier,
    currentTargetTierOrder: row.current_target_tier_order,
    currentTargetWins: row.current_target_wins,
    requiredWins: row.required_wins,
  };
}

function progressStatement(playerId: number, insert: boolean, progress: RewardProgress): Statement {
  const highestTier = t.nvarchar(progress.highestEarnedTier, 30);
  const highestOrder = t.int(progress.highestEarnedTierOrder);
  const targetTier = t.nvarchar(progress.currentTargetTier, 30);
  const targetOrder = t.int(progress.currentTargetTierOrder);
  const wins = t.int(progress.currentTargetWins);
  const required = t.int(progress.requiredWins);
  if (insert) {
    return sql`
      INSERT INTO rocci121_toby.CompetitiveSeasonRewardProgress (
        SeasonId, PlayerId, GameId, ModeCode, HighestEarnedTier, HighestEarnedTierOrder,
        CurrentTargetTier, CurrentTargetTierOrder, CurrentTargetWins, RequiredWins
      ) VALUES (
        @seasonId, ${t.int(playerId)}, @gameId, @mode, ${highestTier}, ${highestOrder}, ${targetTier}, ${targetOrder},
        ${wins}, ${required}
      );`;
  }
  return sql`
    UPDATE rocci121_toby.CompetitiveSeasonRewardProgress
    SET HighestEarnedTier = ${highestTier}, HighestEarnedTierOrder = ${highestOrder},
      CurrentTargetTier = ${targetTier}, CurrentTargetTierOrder = ${targetOrder},
      CurrentTargetWins = ${wins}, RequiredWins = ${required}, UpdatedAtUtc = SYSUTCDATETIME()
    WHERE SeasonId = @seasonId AND PlayerId = ${t.int(playerId)} AND GameId = @gameId AND ModeCode = @mode;`;
}

/**
 * The season reward progress after the match (futbot's _applySeasonRewardProgressForChanges, live): a player who is
 * placed after it has a row, created at the first target; a win of a player placed before it counts toward the target
 * when the rank after it belongs to that tier or a higher one.
 */
export async function writeRewardProgress(
  tx: Queries,
  partition: Partition,
  rated: readonly { readonly side: RatingSide; readonly result: RatingResult }[],
  stored: ReadonlyMap<number, ProgressRow>,
  thresholds: readonly Threshold[],
): Promise<void> {
  const current = new Map<number, { progress: RewardProgress; insert: boolean; changed: boolean }>();
  for (const [playerId, row] of stored) {
    const progress = toProgress(row);
    if (progress) current.set(playerId, { progress, insert: false, changed: false });
  }
  for (const { side, result } of rated) {
    const change = { won: result.won, placementBefore: result.placementBefore, placementAfter: result.placementAfter };
    if (!hasRewardProgress(change)) continue;
    const entry = current.get(side.playerId) ?? { progress: initialRewardProgress(), insert: true, changed: true };
    current.set(side.playerId, entry);
    const advanced = countsAsRewardWin(change)
      ? advanceRewardProgress(entry.progress, rewardTierOrderForRank(result.rankAfter, thresholds))
      : null;
    if (advanced) {
      entry.progress = advanced;
      entry.changed = true;
    }
  }
  const statements = [...current.entries()]
    .filter(([, entry]) => entry.changed)
    .sort(([a], [b]) => a - b)
    .map(([playerId, entry]) => progressStatement(playerId, entry.insert, entry.progress));
  if (!statements.length) return;
  await tx.execute(sql`
    ${partitionVariables(partition)}
    ${sql.join(statements, "\n")}
  `);
}

function toFreshChange(
  ratedMatchId: number,
  { side, result }: { side: RatingSide; result: RatingResult },
): EngineChange {
  return {
    ratedMatchId,
    playerId: side.playerId,
    discordId: side.discordId,
    teamNumber: side.teamNumber,
    outcome: result.won ? "win" : "loss",
    eloBefore: result.eloBefore,
    eloAfter: result.eloAfter,
    eloDelta: result.eloAfter - result.eloBefore,
    rankBefore: result.rankBefore,
    rankAfter: result.rankAfter,
    placementBefore: result.placementBefore,
    placementAfter: result.placementAfter,
    placementComplete: result.placementCompleteAfter,
    placementGamesLeft: result.placementCompleteAfter ? 0 : PLACEMENT_MATCHES - result.placementAfter,
  };
}

/** The changes a fresh rating answers, as futbot's recordMatchCompletion answered them. */
export function freshChanges(
  ratedMatchId: number,
  rated: readonly { readonly side: RatingSide; readonly result: RatingResult }[],
): EngineChange[] {
  return rated.map((entry) => toFreshChange(ratedMatchId, entry));
}

/**
 * Completes and rates a queue match futbot ran in its thread, inside the caller's transaction. Change rows that exist
 * already are the earlier rating and are answered as they are.
 */
export async function completeMatchInTransaction(
  tx: Queries,
  ratedMatchId: number,
  result: MatchResult,
  completedAt?: Date,
): Promise<CompletionOutcome> {
  await takeAppLock(tx, SEASON_TRANSITION_LOCK, "Shared", RATING_LOCK_TIMEOUT_MS);
  const [matches = [], participantRows = [], existingRows = []] = await tx.sets(sql`
    DECLARE @matchId INT = ${t.int(ratedMatchId)};
    SELECT rated.Id AS id, rated.SeasonId AS season_id, season.DisplayName AS season_name,
      season.LifecycleStatus AS lifecycle_status, rated.GameId AS game_id, game.Code AS game_code,
      rated.ModeCode AS mode, rated.MatchNumber AS match_number, rated.Status AS status
    FROM rocci121_toby.RatedMatch rated WITH (UPDLOCK, HOLDLOCK)
    INNER JOIN rocci121_toby.CompetitiveSeason season ON season.Id = rated.SeasonId
    INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = rated.GameId
    WHERE rated.Id = @matchId;
    SELECT participant.Id AS participant_id, participant.PlayerId AS player_id, participant.DiscordId AS discord_id,
      participant.TeamNumber AS team_number
    FROM rocci121_toby.RatedMatchParticipant participant
    WHERE participant.RatedMatchId = @matchId
    ORDER BY participant.Id;
    SELECT change.PlayerId, player.DiscordID AS DiscordId, change.TeamNumber, change.Outcome, change.EloBefore,
      change.EloAfter, change.EloDelta, change.RankBefore, change.RankAfter, change.PlacementBefore, change.PlacementAfter
    FROM rocci121_toby.CompetitiveRatingChange change WITH (HOLDLOCK)
    INNER JOIN dbo.Player player ON player.ID = change.PlayerId
    WHERE change.RatedMatchId = @matchId
    ORDER BY change.Id;
  `);
  const match = matches[0] as MatchRow | undefined;
  if (!match) return { status: "not_found" };
  if (result.seasonId && result.seasonId !== match.season_id) return { status: "season_mismatch" };
  const info: RatedMatchInfo = {
    id: match.id,
    seasonId: match.season_id,
    seasonName: match.season_name,
    gameId: match.game_id,
    gameCode: match.game_code,
    mode: match.mode,
    matchNumber: match.match_number,
  };
  const participants = participantRows as {
    participant_id: number;
    player_id: number;
    discord_id: string;
    team_number: number;
  }[];
  if (!participants.length) return { status: "not_ready" };
  const existing = existingRows as ChangeRow[];
  if (existing.length) {
    if (existing.length !== participants.length) {
      throw new Error(`Partial CompetitiveRatingChange rows found for RatedMatch ${String(ratedMatchId)}`);
    }
    return { status: "already_rated", match: info, changes: existing.map((row) => toEngineChange(match.id, row)) };
  }
  if (match.status === "cancelled") return { status: "cancelled" };
  if (match.lifecycle_status === "completed") return { status: "season_closed" };
  const partition: Partition = { seasonId: match.season_id, gameId: match.game_id, mode: match.mode };
  const thresholds = await readThresholds(tx);
  const sides: RatingSide[] = participants.map((row) => ({
    participantId: row.participant_id,
    playerId: row.player_id,
    discordId: row.discord_id,
    teamNumber: row.team_number,
  }));
  const { ratings } = await lockPartitionRatings(
    tx,
    partition,
    sides.map((side) => side.playerId),
    startRating(placementRulesFor(partition.seasonId), thresholds),
    { numbers: false },
  );
  const rated = rateSides(sides, ratings, result.winnerTeamNumber, thresholds, partition, completedAt ?? new Date());
  const progress = await writeChangesAndRatings(tx, partition, match.id, rated);
  await writeRewardProgress(tx, partition, rated, progress, thresholds);
  await tx.execute(sql`
    UPDATE rocci121_toby.RatedMatch
    SET Status = 'completed', Team1Score = ${t.int(result.team1Score)}, Team2Score = ${t.int(result.team2Score)},
      HomeTeamNumber = ${t.int(result.homeTeamNumber)}, AwayTeamNumber = ${t.int(result.awayTeamNumber)},
      WinnerTeamNumber = ${t.int(result.winnerTeamNumber)}, CompletedAtUtc = SYSUTCDATETIME(), CancelledAtUtc = NULL,
      CancelReason = NULL
    WHERE Id = ${t.int(match.id)};
  `);
  return { status: "rated", match: info, changes: freshChanges(match.id, rated) };
}

export { CompetitiveLockBusyError };
