// One Recharged report rated in one transaction (docs/adr/0019). The report's season and players are checked, the
// match gets its numbers, both players' MSC 1v1 ratings change by the competitive rules (rating.ts: futbot's numbers,
// with the MSC 1v1 placement), and everything a rating changes is written together: the completed rated match and its
// participants, the CompetitiveRatingChange rows and the rating rows, the season reward progress, the Discord rank role
// requests that futbot works off (CompetitiveRankRoleSync), and the report closed as rated. It commits or rolls back
// as a whole. A report that cannot be rated yet stays pending; one that never can be is closed as rejected, with
// futbot's reasons.
//
// After the commit, in a transaction of its own, the legacy mirror follows: the match in dbo.Match with the PlayerStats
// records it adds (robo's head to head and the WHR runner read it) and the CompetitiveWhrSync row that asks futbot's
// WHR runner to recalculate. It is kept out of the rating on purpose: the legacy tables' triggers can never hold a
// rating back. Should the mirror fail, futbot's tick writes it for every completed match that has none, within a
// minute.
//
// Locks, always in this order, keep it apart from futbot:
// - the season transition app lock, shared: futbot takes it exclusive to end, finalize or activate a season, and
//   skips that turn while a rating holds it;
// - the report row;
// - the partition's rebuild app lock, shared: futbot's rollback takes it exclusive;
// - the match sequences, so one Recharged rating runs at a time from here on;
// - the two rating rows, in player order;
// - the new rows; the change rows before the rating updates, whose trigger locks the player rows (futbot's order);
// - the reward progress rows, after the player rows (futbot's order again).
// The app locks wait 3 s at most: a request never waits long, and a report a lock holds back is rated a little later.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import type { Logger } from "../../lib/logger.ts";
import {
  MSC_GAME_ID,
  MSC_ONE_V_ONE_PLACEMENT,
  rateOneVOne,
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

const MODE = "1v1";
const SEASON_LOCK = "competitive-season-transition";
const LOCK_TIMEOUT_MS = 3_000;
/** futbot's grace for a report whose player has no profile yet; it is rejected as player_not_found after that. */
export const PROFILE_GRACE_MS = 24 * 60 * 60 * 1000;

export type RejectReason = "season_closed" | "player_not_found";
export type WaitReason = "season_not_active_yet" | "profile_missing" | "match_in_progress";

export type RatingAttempt =
  | { readonly status: "rated"; readonly ratedMatchId: number }
  | { readonly status: "rejected"; readonly reason: RejectReason }
  | { readonly status: "waiting"; readonly reason: WaitReason }
  /** The report is not pending (any more): rated or rejected before, or not a live Recharged report. */
  | { readonly status: "closed" };

/** A lock futbot holds right now (a season transition or a rollback): the report stays pending for another try. */
export class CompetitiveLockBusyError extends Error {
  readonly resource: string;

  constructor(resource: string) {
    super(`The app lock ${resource} was not granted in time`);
    this.name = "CompetitiveLockBusyError";
    this.resource = resource;
  }
}

/** futbot's idempotency key of a report's rated match (RatedMatch.MatchCode, NVARCHAR(24), unique). */
export function rechargedMatchCode(reportId: number): string {
  return `recharged:${String(reportId)}`;
}

/** futbot's rebuild app lock of a partition (competitiveRatingDao.js, _acquireRebuildLock); the name must match. */
export function partitionLockResource(seasonId: number): string {
  return `competitive-rating-rebuild:${String(seasonId)}:${String(MSC_GAME_ID)}:${MODE}`;
}

interface ReportRow extends Row {
  id: number;
  player1_discord_id: string;
  player1_score: number;
  player2_discord_id: string;
  player2_score: number;
  received_at: Date;
  played_at: Date;
  status: string;
}

interface PlayerRow extends Row {
  player_id: number;
  discord_id: string;
}

interface SeasonRow extends Row {
  season_id: number;
  lifecycle_status: string;
}

interface ExistingMatchRow extends Row {
  rated_match_id: number;
  status: string;
}

interface Context {
  readonly players: readonly PlayerRow[];
  readonly season: SeasonRow | undefined;
  readonly existing: ExistingMatchRow | undefined;
  readonly thresholds: readonly RankThreshold[];
  readonly tiers: readonly { rankNumber: number; tier: string | null }[];
  readonly gameCode: string;
}

interface RatingRow extends Row {
  id: number;
  player_id: number;
  elo: number;
  rank_number: number;
  placement_played: number;
  placement_complete: boolean;
  peak_elo: number;
  peak_rank_number: number;
}

interface ProgressRow extends Row {
  player_id: number;
  highest_earned_tier: string | null;
  highest_earned_tier_order: number;
  current_target_tier: string | null;
  current_target_tier_order: number | null;
  current_target_wins: number;
  required_wins: number;
}

/** A player of the match, team 1 being the report's player 1 (futbot's order). */
interface Side {
  readonly teamNumber: 1 | 2;
  readonly playerId: number;
  readonly discordId: string;
  readonly score: number;
}

/** One side with what the match did to it. */
interface Rated {
  readonly side: Side;
  readonly ratingId: number;
  readonly result: RatingResult;
}

export interface RatingSettings {
  /** RatedMatch.GuildId and the mirror's ServerID: the community's Discord server, as futbot writes them. */
  readonly guildId: string | null;
  /** The clock for the profile grace. */
  readonly now: () => number;
  /** Where a failed legacy mirror is reported. */
  readonly log: Logger;
}

/** What the legacy mirror needs of a rated match. */
export interface MirrorInput {
  readonly ratedMatchId: number;
  readonly seasonId: number;
  readonly matchNumber: number;
  readonly gameCode: string;
  readonly sides: readonly [Side, Side];
  readonly guildId: string | null;
}

/** Locks the season transitions out (shared) and the report row. */
async function lockReport(tx: Queries, reportId: number): Promise<ReportRow | undefined> {
  const [locks = [], reports = []] = await tx.sets(sql`
    DECLARE @lock INT;
    EXEC @lock = sp_getapplock @Resource = ${t.nvarchar(SEASON_LOCK, 255)}, @LockMode = 'Shared',
      @LockOwner = 'Transaction', @LockTimeout = ${t.int(LOCK_TIMEOUT_MS)};
    SELECT @lock AS lock_result;
    IF @lock >= 0
      SELECT report.Id AS id, report.Player1DiscordId AS player1_discord_id, report.Player1Score AS player1_score,
        report.Player2DiscordId AS player2_discord_id, report.Player2Score AS player2_score,
        report.PlayedAtUtc AS played_at, report.ReceivedAtUtc AS received_at, report.Status AS status
      FROM rocci121_toby.ExternalMatchReport report WITH (UPDLOCK)
      WHERE report.Id = ${t.int(reportId)} AND report.Source = 'recharged' AND report.Environment = 'live';
  `);
  if (Number(locks[0]?.lock_result ?? -1) < 0) throw new CompetitiveLockBusyError(SEASON_LOCK);
  return reports[0] as ReportRow | undefined;
}

/** The players, the season that held the match, an earlier rated match of the report, the thresholds and the game. */
async function readContext(tx: Queries, report: ReportRow): Promise<Context> {
  const [players = [], seasons = [], existing = [], thresholds = [], games = []] = await tx.sets(sql`
    SELECT player.ID AS player_id, player.DiscordID AS discord_id
    FROM dbo.Player player
    WHERE player.DiscordID IN (${t.nvarchar(report.player1_discord_id, 25)}, ${t.nvarchar(report.player2_discord_id, 25)});
    SELECT TOP 1 season.Id AS season_id, season.LifecycleStatus AS lifecycle_status
    FROM rocci121_toby.CompetitiveSeason season
    WHERE season.StartDateUtc <= ${t.dateTime2(report.played_at)} AND season.EndDateUtc > ${t.dateTime2(report.played_at)}
    ORDER BY season.StartDateUtc DESC, season.Id DESC;
    SELECT TOP 1 rated.Id AS rated_match_id, rated.Status AS status
    FROM rocci121_toby.RatedMatch rated
    WHERE rated.MatchCode = ${t.nvarchar(rechargedMatchCode(report.id), 24)};
    SELECT threshold.RankNumber AS rank_number, threshold.MinElo AS min_elo, threshold.Tier AS tier
    FROM rocci121_toby.CompetitiveRankThreshold threshold
    WHERE threshold.IsActive = 1
    ORDER BY threshold.RankNumber;
    SELECT game.Code AS code FROM rocci121_toby.CompetitiveGame game WHERE game.Id = ${MSC_GAME_ID};
  `);
  const rows = thresholds as { rank_number: number; min_elo: number; tier: string | null }[];
  const game = games[0] as { code: string } | undefined;
  return {
    players: players as PlayerRow[],
    season: seasons[0] as SeasonRow | undefined,
    existing: existing[0] as ExistingMatchRow | undefined,
    thresholds: rows.map((row) => ({ rankNumber: row.rank_number, minElo: row.min_elo, isActive: true })),
    tiers: rows.map((row) => ({ rankNumber: row.rank_number, tier: row.tier })),
    gameCode: game?.code ?? "MSC",
  };
}

async function closeAsRejected(tx: Queries, reportId: number, reason: RejectReason): Promise<RatingAttempt> {
  await tx.execute(sql`
    UPDATE rocci121_toby.ExternalMatchReport
    SET Status = 'rejected', RejectReason = ${reason}, ProcessedAtUtc = SYSUTCDATETIME()
    WHERE Id = ${t.int(reportId)} AND Environment = 'live' AND Status = 'pending';
  `);
  return { status: "rejected", reason };
}

async function closeAsRated(tx: Queries, reportId: number, ratedMatchId: number): Promise<RatingAttempt> {
  await tx.execute(sql`
    UPDATE rocci121_toby.ExternalMatchReport
    SET Status = 'rated', RatedMatchId = ${t.int(ratedMatchId)}, RejectReason = NULL, ProcessedAtUtc = SYSUTCDATETIME()
    WHERE Id = ${t.int(reportId)} AND Environment = 'live' AND Status = 'pending';
  `);
  return { status: "rated", ratedMatchId };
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

interface Partition {
  readonly matchNumber: number;
  readonly seasonMatchNumber: number;
  readonly ratings: ReadonlyMap<number, RatingRow>;
}

/**
 * The partition's rebuild lock (shared), the next match numbers (futbot's createMatchHeader), and both players' rating
 * rows, created at the partition's start rating when missing, locked in player order.
 */
async function lockPartition(
  tx: Queries,
  seasonId: number,
  playerIds: readonly [number, number],
  startElo: number,
): Promise<Partition> {
  const resource = partitionLockResource(seasonId);
  const ordered = [...playerIds].sort((a, b) => a - b);
  const ensureRatings = ordered.map(
    (playerId) => sql`
      IF NOT EXISTS (
        SELECT 1 FROM rocci121_toby.CompetitivePlayerRating WITH (UPDLOCK, HOLDLOCK)
        WHERE SeasonId = @seasonId AND PlayerId = ${t.int(playerId)} AND GameId = @gameId AND ModeCode = @mode
      )
        INSERT INTO rocci121_toby.CompetitivePlayerRating
          (SeasonId, PlayerId, GameId, ModeCode, Elo, RankNumber, PeakElo, PeakRankNumber)
        VALUES (@seasonId, ${t.int(playerId)}, @gameId, @mode, ${startElo}, 0, ${startElo}, 0);`,
  );
  const [locks = [], numbers = [], ratings = []] = await tx.sets(sql`
    DECLARE @seasonId INT = ${t.int(seasonId)};
    DECLARE @gameId TINYINT = ${MSC_GAME_ID};
    DECLARE @mode VARCHAR(10) = ${t.varchar(MODE, 10)};
    DECLARE @lock INT;
    EXEC @lock = sp_getapplock @Resource = ${t.nvarchar(resource, 255)}, @LockMode = 'Shared',
      @LockOwner = 'Transaction', @LockTimeout = ${t.int(LOCK_TIMEOUT_MS)};
    SELECT @lock AS lock_result;
    IF @lock >= 0
    BEGIN
      DECLARE @matchNumber INT;
      UPDATE rocci121_toby.CompetitiveMatchSequence WITH (UPDLOCK, HOLDLOCK)
      SET @matchNumber = NextMatchNumber, NextMatchNumber = NextMatchNumber + 1, UpdatedAtUtc = SYSUTCDATETIME()
      WHERE GameId = @gameId AND ModeCode = @mode;
      IF @matchNumber IS NULL
      BEGIN
        INSERT INTO rocci121_toby.CompetitiveMatchSequence (GameId, ModeCode, NextMatchNumber) VALUES (@gameId, @mode, 2);
        SELECT @matchNumber = 1;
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
        SELECT @seasonMatchNumber = 1;
      END
      SELECT @matchNumber AS match_number, @seasonMatchNumber AS season_match_number;
      ${sql.join(ensureRatings, "\n")}
      SELECT rating.Id AS id, rating.PlayerId AS player_id, rating.Elo AS elo, rating.RankNumber AS rank_number,
        rating.PlacementPlayed AS placement_played, rating.PlacementComplete AS placement_complete,
        rating.PeakElo AS peak_elo, rating.PeakRankNumber AS peak_rank_number
      FROM rocci121_toby.CompetitivePlayerRating rating WITH (UPDLOCK, HOLDLOCK)
      WHERE rating.SeasonId = @seasonId AND rating.GameId = @gameId AND rating.ModeCode = @mode
        AND rating.PlayerId IN (${sql.list(ordered.map((id) => t.int(id)))})
      ORDER BY rating.PlayerId;
    END
  `);
  if (Number(locks[0]?.lock_result ?? -1) < 0) throw new CompetitiveLockBusyError(resource);
  const numberRow = numbers[0] as { match_number: number | null; season_match_number: number | null } | undefined;
  if (!numberRow?.match_number || !numberRow.season_match_number) throw new Error(`No match number for ${resource}`);
  return {
    matchNumber: numberRow.match_number,
    seasonMatchNumber: numberRow.season_match_number,
    ratings: new Map((ratings as RatingRow[]).map((row) => [row.player_id, row])),
  };
}

function ratingUpdate({ ratingId, result }: Rated) {
  return sql`
    UPDATE rocci121_toby.CompetitivePlayerRating
    SET Elo = ${result.eloAfter}, RankNumber = ${t.int(result.rankAfter)},
      MatchWins = MatchWins + ${t.int(result.won ? 1 : 0)}, MatchLosses = MatchLosses + ${t.int(result.won ? 0 : 1)},
      PlacementPlayed = ${t.int(result.placementAfter)}, PlacementComplete = ${t.bit(result.placementCompleteAfter)},
      PeakElo = ${result.peakEloAfter}, PeakRankNumber = ${t.int(result.peakRankAfter)}, UpdatedAtUtc = @now
    WHERE Id = ${t.int(ratingId)};`;
}

function changeValues({ side, result }: Rated) {
  return sql`(${t.int(side.playerId)}, ${t.int(side.teamNumber)}, ${t.varchar(result.won ? "win" : "loss", 10)},
      ${result.eloBefore}, ${result.eloAfter}, ${result.eloDelta}, ${t.int(result.rankBefore)},
      ${t.int(result.rankAfter)}, ${t.int(result.placementBefore)}, ${t.int(result.placementAfter)})`;
}

/**
 * The rated match, its participants, the change rows and the rating updates, then the reward progress rows locked
 * (after the player rows the rating trigger locked); answers the new RatedMatch.Id and those progress rows.
 */
async function writeMatch(
  tx: Queries,
  input: {
    readonly reportId: number;
    readonly seasonId: number;
    readonly partition: Partition;
    readonly rated: readonly [Rated, Rated];
    readonly guildId: string | null;
  },
): Promise<{ ratedMatchId: number; progress: ReadonlyMap<number, ProgressRow> }> {
  const { reportId, seasonId, partition, rated, guildId } = input;
  const [one, two] = rated;
  const firstTo = Math.max(one.side.score, two.side.score);
  const byPlayer = [...rated].sort((a, b) => a.side.playerId - b.side.playerId);
  const [ids = [], progress = []] = await tx.sets(sql`
    DECLARE @now DATETIME2 = SYSUTCDATETIME();
    DECLARE @gameId TINYINT = ${MSC_GAME_ID};
    DECLARE @mode VARCHAR(10) = ${t.varchar(MODE, 10)};
    DECLARE @seasonId INT = ${t.int(seasonId)};
    DECLARE @match TABLE (Id INT NOT NULL);
    INSERT INTO rocci121_toby.RatedMatch (
      MatchCode, GameId, ModeCode, MatchNumber, SeasonId, SeasonMatchNumber, FirstTo, Status, Team1Score, Team2Score,
      HomeTeamNumber, AwayTeamNumber, WinnerTeamNumber, GuildId, ActivatedAtUtc, CompletedAtUtc
    )
    OUTPUT INSERTED.Id INTO @match
    VALUES (
      ${t.nvarchar(rechargedMatchCode(reportId), 24)}, @gameId, @mode, ${t.int(partition.matchNumber)}, @seasonId,
      ${t.int(partition.seasonMatchNumber)}, ${t.int(firstTo)}, 'completed', ${t.int(one.side.score)},
      ${t.int(two.side.score)}, 1, 2, ${t.int(one.result.won ? 1 : 2)}, ${t.nvarchar(guildId, 24)}, @now, @now
    );
    DECLARE @ratedMatchId INT = (SELECT Id FROM @match);
    DECLARE @participants TABLE (Id INT NOT NULL, TeamNumber TINYINT NOT NULL);
    INSERT INTO rocci121_toby.RatedMatchParticipant (RatedMatchId, PlayerId, DiscordId, TeamNumber, IsRepresentative)
    OUTPUT INSERTED.Id, INSERTED.TeamNumber INTO @participants
    VALUES (@ratedMatchId, ${t.int(one.side.playerId)}, ${t.nvarchar(one.side.discordId, 50)}, 1, 1),
      (@ratedMatchId, ${t.int(two.side.playerId)}, ${t.nvarchar(two.side.discordId, 50)}, 2, 1);
    INSERT INTO rocci121_toby.CompetitiveRatingChange (
      RatedMatchId, RatedMatchParticipantId, SeasonId, PlayerId, GameId, ModeCode, TeamNumber, Outcome,
      EloBefore, EloAfter, EloDelta, RankBefore, RankAfter, PlacementBefore, PlacementAfter
    )
    SELECT @ratedMatchId, participant.Id, @seasonId, change.PlayerId, @gameId, @mode, change.TeamNumber, change.Outcome,
      change.EloBefore, change.EloAfter, change.EloDelta, change.RankBefore, change.RankAfter, change.PlacementBefore,
      change.PlacementAfter
    FROM (VALUES ${changeValues(one)}, ${changeValues(two)})
      AS change (PlayerId, TeamNumber, Outcome, EloBefore, EloAfter, EloDelta, RankBefore, RankAfter, PlacementBefore,
        PlacementAfter)
    INNER JOIN @participants participant ON participant.TeamNumber = change.TeamNumber;
    ${sql.join(byPlayer.map(ratingUpdate), "\n")}
    SELECT @ratedMatchId AS rated_match_id;
    SELECT progress.PlayerId AS player_id, progress.HighestEarnedTier AS highest_earned_tier,
      progress.HighestEarnedTierOrder AS highest_earned_tier_order, progress.CurrentTargetTier AS current_target_tier,
      progress.CurrentTargetTierOrder AS current_target_tier_order, progress.CurrentTargetWins AS current_target_wins,
      progress.RequiredWins AS required_wins
    FROM rocci121_toby.CompetitiveSeasonRewardProgress progress WITH (UPDLOCK, HOLDLOCK)
    WHERE progress.SeasonId = @seasonId AND progress.GameId = @gameId AND progress.ModeCode = @mode
      AND progress.PlayerId IN (${sql.list(byPlayer.map((entry) => t.int(entry.side.playerId)))})
    ORDER BY progress.PlayerId;
  `);
  const ratedMatchId = (ids[0] as { rated_match_id: number | null } | undefined)?.rated_match_id;
  if (!ratedMatchId) throw new Error(`Report ${String(reportId)}: the rated match was not written`);
  return { ratedMatchId, progress: new Map((progress as ProgressRow[]).map((row) => [row.player_id, row])) };
}

/** One player's CompetitiveSeasonRewardProgress write after the match: none, the first row, or the advanced row. */
function progressWrite(
  { side, result }: Rated,
  existing: ProgressRow | undefined,
  tiers: Context["tiers"],
): { readonly playerId: number; readonly insert: boolean; readonly progress: RewardProgress } | null {
  const change = { won: result.won, placementBefore: result.placementBefore, placementAfter: result.placementAfter };
  if (!hasRewardProgress(change)) return null;
  const current = toProgress(existing) ?? initialRewardProgress();
  const advanced = countsAsRewardWin(change)
    ? advanceRewardProgress(current, rewardTierOrderForRank(result.rankAfter, tiers))
    : null;
  if (existing && !advanced) return null;
  return { playerId: side.playerId, insert: !existing, progress: advanced ?? current };
}

function progressStatement(write: { playerId: number; insert: boolean; progress: RewardProgress }) {
  const { progress } = write;
  const highestTier = t.nvarchar(progress.highestEarnedTier, 30);
  const highestOrder = t.int(progress.highestEarnedTierOrder);
  const targetTier = t.nvarchar(progress.currentTargetTier, 30);
  const targetOrder = t.int(progress.currentTargetTierOrder);
  const wins = t.int(progress.currentTargetWins);
  const required = t.int(progress.requiredWins);
  if (write.insert) {
    return sql`
    INSERT INTO rocci121_toby.CompetitiveSeasonRewardProgress (
      SeasonId, PlayerId, GameId, ModeCode, HighestEarnedTier, HighestEarnedTierOrder,
      CurrentTargetTier, CurrentTargetTierOrder, CurrentTargetWins, RequiredWins
    ) VALUES (
      @seasonId, ${t.int(write.playerId)}, @gameId, @mode, ${highestTier}, ${highestOrder},
      ${targetTier}, ${targetOrder}, ${wins}, ${required}
    );`;
  }
  return sql`
    UPDATE rocci121_toby.CompetitiveSeasonRewardProgress
    SET HighestEarnedTier = ${highestTier}, HighestEarnedTierOrder = ${highestOrder},
      CurrentTargetTier = ${targetTier}, CurrentTargetTierOrder = ${targetOrder},
      CurrentTargetWins = ${wins}, RequiredWins = ${required}, UpdatedAtUtc = SYSUTCDATETIME()
    WHERE SeasonId = @seasonId AND PlayerId = ${t.int(write.playerId)} AND GameId = @gameId AND ModeCode = @mode;`;
}

/** The reward progress, the rank role requests and the report closed as rated; throws unless it closed the report. */
async function finishRating(
  tx: Queries,
  input: {
    readonly reportId: number;
    readonly seasonId: number;
    readonly ratedMatchId: number;
    readonly rated: readonly [Rated, Rated];
    readonly progress: ReadonlyMap<number, ProgressRow>;
    readonly tiers: Context["tiers"];
  },
): Promise<void> {
  const { reportId, seasonId, ratedMatchId, rated, progress, tiers } = input;
  const byPlayer = [...rated].sort((a, b) => a.side.playerId - b.side.playerId);
  const progressWrites = byPlayer.flatMap((entry) => {
    const write = progressWrite(entry, progress.get(entry.side.playerId), tiers);
    return write ? [progressStatement(write)] : [];
  });
  const roleRequests = byPlayer.map(
    ({ side }) => sql`
    UPDATE rocci121_toby.CompetitiveRankRoleSync WITH (UPDLOCK, HOLDLOCK)
    SET SeasonId = @seasonId, RequestedAtUtc = SYSUTCDATETIME()
    WHERE PlayerId = ${t.int(side.playerId)};
    IF @@ROWCOUNT = 0
      INSERT INTO rocci121_toby.CompetitiveRankRoleSync (PlayerId, SeasonId) VALUES (${t.int(side.playerId)}, @seasonId);`,
  );
  const [closed = []] = await tx.sets(sql`
    DECLARE @gameId TINYINT = ${MSC_GAME_ID};
    DECLARE @mode VARCHAR(10) = ${t.varchar(MODE, 10)};
    DECLARE @seasonId INT = ${t.int(seasonId)};
    ${progressWrites.length ? sql.join(progressWrites, "\n") : sql``}
    ${sql.join(roleRequests, "\n")}
    UPDATE rocci121_toby.ExternalMatchReport
    SET Status = 'rated', RatedMatchId = ${t.int(ratedMatchId)}, RejectReason = NULL, ProcessedAtUtc = SYSUTCDATETIME()
    WHERE Id = ${t.int(reportId)} AND Environment = 'live' AND Status = 'pending';
    SELECT @@ROWCOUNT AS closed;
  `);
  if ((closed[0] as { closed: number } | undefined)?.closed !== 1) {
    throw new Error(`Report ${String(reportId)} was not closed as rated; nothing of its rating was kept`);
  }
}

/** futbot's buildMatchScore: 1 for the side with more games, 0.5 for a draw. */
function matchScore(score: number, opponentScore: number): number {
  if (score > opponentScore) return 1;
  return score < opponentScore ? 0 : 0.5;
}

/** The PlayerStats records the mirror adds (futbot's applyPendingLegacyStats, once per sync row). */
function statsValues(side: Side, opponent: Side) {
  const [won, lost] = [side.score, opponent.score];
  return sql`(${t.int(side.playerId)}, ${t.int(won > lost ? 1 : 0)}, ${t.int(won < lost ? 1 : 0)},
      ${t.int(won === lost ? 1 : 0)}, ${t.int(won)}, ${t.int(lost)})`;
}

/**
 * The legacy mirror of a rated match (futbot's CompetitiveWhrSyncDao.syncCompletedMatch, with the PlayerStats records
 * applied at once): the sync row first, so futbot's runner, which locks the synced range, never waits on this in the
 * middle; then dbo.Match and the records; nothing when futbot wrote the mirror already.
 */
export async function writeMirror(tx: Queries, input: MirrorInput): Promise<"mirrored" | "present"> {
  const { ratedMatchId, seasonId, matchNumber, gameCode, sides, guildId } = input;
  const [one, two] = sides;
  const label = `${gameCode} ${MODE} #${String(matchNumber)}`;
  const byPlayer = [...sides].sort((a, b) => a.playerId - b.playerId);
  const [outcome = []] = await tx.sets(sql`
    DECLARE @ratedMatchId INT = ${t.int(ratedMatchId)};
    DECLARE @gameId TINYINT = ${MSC_GAME_ID};
    IF EXISTS (SELECT 1 FROM rocci121_toby.CompetitiveWhrSync WITH (UPDLOCK, HOLDLOCK) WHERE RatedMatchId = @ratedMatchId)
    BEGIN
      SELECT CAST(0 AS BIT) AS mirrored;
      RETURN;
    END
    DECLARE @now DATETIME2 = (SELECT CompletedAtUtc FROM rocci121_toby.RatedMatch WHERE Id = @ratedMatchId);
    DECLARE @sync TABLE (Id INT NOT NULL);
    INSERT INTO rocci121_toby.CompetitiveWhrSync (
      RatedMatchId, SeasonId, GameId, ModeCode, MatchNumber, SyncStatus, WhrRunnerStatus, WhrRunnerRequestedAtUtc,
      SyncedAtUtc, LastAttemptAtUtc, AttemptCount, LegacyStatsAppliedAtUtc
    )
    OUTPUT INSERTED.Id INTO @sync
    VALUES (
      @ratedMatchId, ${t.int(seasonId)}, @gameId, ${t.varchar(MODE, 10)}, ${t.int(matchNumber)}, 'synced',
      'pending_external_runner', SYSUTCDATETIME(), SYSUTCDATETIME(), SYSUTCDATETIME(), 1, SYSUTCDATETIME()
    );
    ${sql.join(
      byPlayer.map(
        (side) => sql`
    INSERT INTO dbo.PlayerStats (Player, GameType)
    SELECT ${t.int(side.playerId)}, @gameId
    WHERE NOT EXISTS (
      SELECT 1 FROM dbo.PlayerStats WITH (UPDLOCK, HOLDLOCK) WHERE Player = ${t.int(side.playerId)} AND GameType = @gameId
    );`,
      ),
      "\n",
    )}
    DECLARE @p1Elo NUMERIC(19, 9) = 1000;
    DECLARE @p2Elo NUMERIC(19, 9) = 1000;
    SELECT @p1Elo = COALESCE(Elo, 1000) FROM dbo.PlayerStats WHERE Player = ${t.int(one.playerId)} AND GameType = @gameId;
    SELECT @p2Elo = COALESCE(Elo, 1000) FROM dbo.PlayerStats WHERE Player = ${t.int(two.playerId)} AND GameType = @gameId;
    DECLARE @legacy TABLE (Id INT NOT NULL);
    INSERT INTO dbo.Match (
      GameType, Player1, Player2, Score, P1Wins, P1Losses, MatchDate, P1MatchScore, P2MatchScore, Tournament, Stage,
      FutureMatch, Channel, ServerID, P1EloPre, P1EloPost, P2EloPre, P2EloPost, SetUri, Notes
    )
    OUTPUT INSERTED.[Match] INTO @legacy
    VALUES (
      @gameId, ${t.int(one.playerId)}, ${t.int(two.playerId)}, ${`${String(one.score)}-${String(two.score)}`},
      ${t.int(one.score)}, ${t.int(two.score)}, @now, ${matchScore(one.score, two.score)},
      ${matchScore(two.score, one.score)}, N'Competitive Rated', ${label}, 0, ${`Competitive Rated ${label}`},
      ${guildId ?? ""}, @p1Elo, @p1Elo, @p2Elo, @p2Elo, N'', CONCAT(N'CompetitiveRatedMatch:', @ratedMatchId)
    );
    UPDATE stats
    SET MatchWins = stats.MatchWins + delta.MatchWins, MatchLosses = stats.MatchLosses + delta.MatchLosses,
      MatchDraws = stats.MatchDraws + delta.MatchDraws, Wins = stats.Wins + delta.Wins,
      Losses = stats.Losses + delta.Losses
    FROM dbo.PlayerStats stats
    INNER JOIN (VALUES ${statsValues(one, two)}, ${statsValues(two, one)})
      AS delta (Player, MatchWins, MatchLosses, MatchDraws, Wins, Losses)
      ON delta.Player = stats.Player AND stats.GameType = @gameId;
    UPDATE rocci121_toby.CompetitiveWhrSync
    SET LegacyMatchId = (SELECT Id FROM @legacy), UpdatedAtUtc = SYSUTCDATETIME()
    WHERE Id = (SELECT Id FROM @sync);
    SELECT CAST(1 AS BIT) AS mirrored;
  `);
  return (outcome[0] as { mirrored: boolean } | undefined)?.mirrored ? "mirrored" : "present";
}

/** The legacy mirror in a transaction of its own, run again after a deadlock. */
export function mirrorRatedMatch(db: Database, input: MirrorInput): Promise<"mirrored" | "present"> {
  return db.transaction((tx) => writeMirror(tx, input), { retries: 2 });
}

/** The rating itself, inside the caller's transaction: the attempt, and what the mirror needs once it is committed. */
export async function rateReportInTransaction(
  tx: Queries,
  reportId: number,
  settings: RatingSettings,
): Promise<{ attempt: RatingAttempt; mirror: MirrorInput | null }> {
  const report = await lockReport(tx, reportId);
  if (report?.status !== "pending") return { attempt: { status: "closed" }, mirror: null };
  const context = await readContext(tx, report);
  const { existing } = context;
  if (existing) {
    // An earlier rating of the report: futbot's before the switch. A rolled back match stays rolled back.
    if (existing.status === "completed" || existing.status === "rolled_back") {
      return { attempt: await closeAsRated(tx, report.id, existing.rated_match_id), mirror: null };
    }
    if (existing.status === "cancelled") {
      return { attempt: await closeAsRejected(tx, report.id, "season_closed"), mirror: null };
    }
    return { attempt: { status: "waiting", reason: "match_in_progress" }, mirror: null };
  }
  const lifecycle = context.season?.lifecycle_status;
  if (lifecycle === "scheduled")
    return { attempt: { status: "waiting", reason: "season_not_active_yet" }, mirror: null };
  if (!context.season || (lifecycle !== "active" && lifecycle !== "ending")) {
    return { attempt: await closeAsRejected(tx, report.id, "season_closed"), mirror: null };
  }
  const playerOf = (discordId: string) => context.players.find((player) => player.discord_id === discordId);
  const player1 = playerOf(report.player1_discord_id);
  const player2 = playerOf(report.player2_discord_id);
  if (!player1 || !player2) {
    const waited = settings.now() - new Date(report.received_at).getTime();
    return waited >= PROFILE_GRACE_MS
      ? { attempt: await closeAsRejected(tx, report.id, "player_not_found"), mirror: null }
      : { attempt: { status: "waiting", reason: "profile_missing" }, mirror: null };
  }
  const seasonId = context.season.season_id;
  const sides: readonly [Side, Side] = [
    { teamNumber: 1, playerId: player1.player_id, discordId: player1.discord_id, score: report.player1_score },
    { teamNumber: 2, playerId: player2.player_id, discordId: player2.discord_id, score: report.player2_score },
  ];
  const partition = await lockPartition(
    tx,
    seasonId,
    [player1.player_id, player2.player_id],
    startRating(MSC_ONE_V_ONE_PLACEMENT, context.thresholds),
  );
  const ratingOf = (side: Side): RatingRow => {
    const row = partition.ratings.get(side.playerId);
    if (!row) throw new Error(`No rating row for player ${String(side.playerId)}`);
    return row;
  };
  const [first, second] = [ratingOf(sides[0]), ratingOf(sides[1])];
  const [result1, result2] = rateOneVOne(
    toPlayerRating(first),
    toPlayerRating(second),
    report.player1_score > report.player2_score,
    context.thresholds,
    MSC_ONE_V_ONE_PLACEMENT,
  );
  const rated: readonly [Rated, Rated] = [
    { side: sides[0], ratingId: first.id, result: result1 },
    { side: sides[1], ratingId: second.id, result: result2 },
  ];
  const { ratedMatchId, progress } = await writeMatch(tx, {
    reportId: report.id,
    seasonId,
    partition,
    rated,
    guildId: settings.guildId,
  });
  await finishRating(tx, { reportId: report.id, seasonId, ratedMatchId, rated, progress, tiers: context.tiers });
  return {
    attempt: { status: "rated", ratedMatchId },
    mirror: {
      ratedMatchId,
      seasonId,
      matchNumber: partition.matchNumber,
      gameCode: context.gameCode,
      sides,
      guildId: settings.guildId,
    },
  };
}

function rateInTransaction(
  db: Database,
  reportId: number,
  settings: RatingSettings,
): Promise<{ attempt: RatingAttempt; mirror: MirrorInput | null }> {
  return db.transaction((tx) => rateReportInTransaction(tx, reportId, settings), { retries: 2 });
}

/**
 * Rates one pending Recharged report, or says why not yet, then writes its legacy mirror. The rating runs again after
 * a deadlock; a lock futbot holds throws CompetitiveLockBusyError and any other error rolls the rating back, leaving
 * the report pending. A failed mirror is logged only: futbot writes it within a minute.
 */
export async function rateRechargedReport(
  db: Database,
  reportId: number,
  settings: RatingSettings,
): Promise<RatingAttempt> {
  const { attempt, mirror } = await rateInTransaction(db, reportId, settings);
  if (attempt.status === "waiting" && attempt.reason === "match_in_progress") {
    settings.log.error(
      { recharged: { report_id: reportId } },
      "[recharged] Report has a half-done rated match of futbot's; it waits until that is completed or cancelled",
    );
  }
  if (mirror) {
    try {
      await mirrorRatedMatch(db, mirror);
    } catch (error) {
      settings.log.warn(
        { err: error, recharged: { report_id: reportId, rated_match_id: mirror.ratedMatchId } },
        "[recharged] Legacy mirror not written; futbot's tick writes it",
      );
    }
  }
  return attempt;
}
