// The Recharged API's store on the database (RechargedStore of service.ts, docs/adr/0016). Players, their MSC 1v1
// rating and their season reward progress in the active season come from the competitive tables, read here only. Their
// title in Recharged is dbo.PlayerRechargedTitle, read like the profile reads its own (players/repository.ts
// PROFILE_TITLES, titles/availability.ts decides what shows); a pick in Recharged writes it and the website's
// dbo.PlayerActiveTitle in one transaction that locks the player first, as the profile editor's save does
// (profile/repository.ts). A title of shame (dbo.PlayerShameTitle, titles/shame.ts, docs/adr/0021) shows in place of
// it; Recharged's moderators set and lift it, in one transaction that locks the player first as well, and a pick after
// its deadline ends it. The match reports live in rocci121_toby.ExternalMatchReport; the competitive module rates each
// in one transaction (competitive/repository.ts, docs/adr/0019) and closes it as rated or rejected (RejectReason,
// RatedMatchId), which the API reads back, with the rated match's rating changes (CompetitiveRatingChange) for the
// players' standings. The API writes and reads only its live reports (Environment 'live'); the test phase's reports
// (27-28 Nov 2026) stay there as 'test', which can never be rated. A report is stored in one batch that first locks its
// match id's key range (UPDLOCK, HOLDLOCK), so two deliveries of the same report wait for each other and the second
// finds the first; the unique constraint UQ_ExternalMatchReport_Match stays the last guard. A report that ends rated
// gets its players' XP right after (docs/adr/0022, modules/xp/).

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { toPositiveIntId } from "../../lib/numbers.ts";
import { isUniqueViolation } from "../../lib/sql-errors.ts";
import { rateRechargedReport, type RatingSettings } from "../competitive/repository.ts";
import type { RewardCounts } from "../competitive/rewards.ts";
import { availableTitles, selectedTitle, type CatalogTitle, type TitleHolder } from "../titles/availability.ts";
import { shameTitleOf, shameTitles, toShameTitleRow } from "../titles/shame.ts";
import { TITLE_XP, titleXpLevel } from "../xp/repository.ts";
import {
  decideShameTitle,
  decideTitlePick,
  rechargedTitleChoice,
  rechargedTitles,
  type MatchReport,
  type RankList,
  type RechargedPlayerRecord,
  type RechargedStore,
  type MatchStandings,
  type RatingChange,
  type RechargedTitleChoice,
  type ReportStatus,
  type ShameTitleChange,
  type ShameTitleHolder,
  type ShameTitleList,
  type ShameTitleOutcome,
  type StoredMatchReport,
  type TitleSelection,
} from "./service.ts";

/** dbo.CommandLog.Command of a pick in Recharged. */
export const TITLE_PICK_LOG_COMMAND = "RechargedTitleSelect";

/** dbo.CommandLog.Command of a moderator's change of a title of shame. */
export const SHAME_TITLE_LOG_COMMAND = "RechargedShameTitle";

const ACTIVE_SEASON = sql`season.IsActive = 1 AND season.LifecycleStatus = 'active'`;

const REPORT_COLUMNS = sql.raw(
  "Id AS id, ExternalMatchId AS match_id, PlayedAtUtc AS played_at, " +
    "Player1DiscordId AS player1_discord_id, Player1Score AS player1_score, Player1Goals AS player1_goals, " +
    "Player2DiscordId AS player2_discord_id, Player2Score AS player2_score, Player2Goals AS player2_goals, " +
    "Status AS status, ReceivedAtUtc AS received_at, ProcessedAtUtc AS processed_at, RejectReason AS reject_reason, " +
    "RatedMatchId AS rated_match_id, ForfeitTeam AS forfeit_team, DurationSeconds AS duration_seconds, Ruleset AS ruleset",
);

const REPORT_STATUSES: readonly ReportStatus[] = ["pending", "rated", "rejected"];

/** The title catalog (titles/repository.ts createTitleCatalog, cached). */
export type TitleCatalogSource = () => Promise<readonly CatalogTitle[]>;

interface PlayerRecord extends Row {
  player_id: number;
  name: string;
  hide_stats: boolean;
}

interface SeasonRecord extends Row {
  season_id: number;
  season_name: string;
  ends_at: Date | null;
}

interface RatingRecord extends Row {
  elo: number;
  rank_number: number;
  rank_name: string | null;
  placement_played: number;
  placement_complete: boolean;
  wins: number;
  losses: number;
  /** The reward progress (CompetitiveSeasonRewardProgress), all null without a row. */
  reward_earned: number | null;
  reward_target: number | null;
  reward_wins: number | null;
  reward_required: number | null;
}

interface UnrankedRecord extends Row {
  elo: number;
  name: string;
}

interface RankRow extends Row {
  rank_number: number;
  name: string;
  tier: string;
  min_elo: number;
}

interface ReportRecord extends Row {
  id: number;
  match_id: string;
  played_at: Date;
  player1_discord_id: string;
  player1_score: number;
  player1_goals: number | null;
  player2_discord_id: string;
  player2_score: number;
  player2_goals: number | null;
  status: string;
  received_at: Date;
  processed_at: Date | null;
  reject_reason: string | null;
  rated_match_id: number | null;
  forfeit_team: number | null;
  duration_seconds: number | null;
  ruleset: string | null;
}

interface ChangeRecord extends Row {
  team_number: number;
  elo_before: number;
  elo_after: number;
}

interface SavedReportRecord extends ReportRecord {
  created: boolean;
}

function toDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(value as string);
  if (!Number.isFinite(date.getTime())) throw new Error("A match report has an invalid time.");
  return date;
}

function toStatus(value: unknown): ReportStatus {
  const status = REPORT_STATUSES.find((candidate) => candidate === value);
  if (!status) throw new Error("A match report has an unknown status.");
  return status;
}

function toStoredReport(record: ReportRecord): StoredMatchReport {
  const status = toStatus(record.status);
  return {
    id: record.id,
    matchId: record.match_id,
    playedAt: toDate(record.played_at),
    player1: { discordId: record.player1_discord_id, score: record.player1_score, goals: record.player1_goals ?? null },
    player2: { discordId: record.player2_discord_id, score: record.player2_score, goals: record.player2_goals ?? null },
    status,
    receivedAt: toDate(record.received_at),
    processedAt: record.processed_at ? toDate(record.processed_at) : null,
    rejectReason: status === "rejected" ? (record.reject_reason ?? null) : null,
    ratedMatchId: status === "rated" ? toPositiveIntId(record.rated_match_id) : null,
    forfeit: record.forfeit_team === 1 || record.forfeit_team === 2 ? record.forfeit_team : null,
    durationSeconds: record.duration_seconds ?? null,
    ruleset: record.ruleset ?? null,
  };
}

const titleIds = (rows: readonly Row[]): number[] => rows.map((row) => Number(row.title_id));

/** A batch's player (@playerId): the regular unlocks and the test unlocks, as availableTitles takes them. */
const UNLOCKS = sql`
  SELECT unlock.TitleId AS title_id FROM dbo.PlayerTitleUnlock unlock WHERE unlock.PlayerId = @playerId;
  SELECT test.TitleId AS title_id FROM dbo.PlayerTitleTestUnlock test WHERE test.PlayerId = @playerId;
`;

/** Whose titles to offer, from the batch's test unlocks and TITLE_XP (the XP behind their XP titles). */
const titleHolder = (playerId: number, tests: readonly Row[], titleXp: readonly Row[]): TitleHolder => ({
  playerId,
  testUnlockedIds: titleIds(tests),
  xpLevel: titleXpLevel(titleXp),
});

/** Whether a title of shame's deadline is still ahead, by the database's clock. */
const SHAME_LOCKED = sql`CAST(CASE WHEN shame.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS BIT)`;

/**
 * A batch's player's (@playerId) title of shame, as toShameTitleRow reads it. With `lock` (a pick) the row, or the empty
 * key range of a player without one, stays under update locks until the transaction ends.
 */
function shameTitleQuery(lock = false) {
  const hint = lock ? sql` WITH (UPDLOCK, HOLDLOCK)` : sql``;
  return sql`
    SELECT shame.TitleId AS title_id, shame.LockedUntilUtc AS locked_until, ${SHAME_LOCKED} AS locked
    FROM dbo.PlayerShameTitle shame${hint} WHERE shame.PlayerId = @playerId;
  `;
}

/** The joined reward progress; null without a row (RequiredWins is never null in one). */
function rewardCounts(rating: RatingRecord): RewardCounts | null {
  if (!rating.reward_required) return null;
  return {
    highestEarnedTierOrder: rating.reward_earned ?? 0,
    currentTargetTierOrder: rating.reward_target,
    currentTargetWins: rating.reward_wins ?? 0,
    requiredWins: rating.reward_required,
  };
}

// Statistics show only for HideStats = 0, as on the profile (players/repository.ts); anything else counts as hidden,
// even a NULL the NOT NULL column cannot hold today. The title is a title of shame, else the player's Recharged title
// while the unlocks and test unlocks still offer it, as the profile treats its own; the catalog is read only for a
// player who has one.
async function findPlayer(
  db: Queries,
  titles: TitleCatalogSource,
  discordId: string,
): Promise<RechargedPlayerRecord | null> {
  const [
    players = [],
    seasons = [],
    ratings = [],
    unranked = [],
    selected = [],
    unlocked = [],
    tests = [],
    shames = [],
    titleXp = [],
  ] = await db.sets(sql`
    DECLARE @playerId INT = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(discordId, 25)});
    SELECT p.ID AS player_id, p.Name AS name, CAST(CASE WHEN p.HideStats = 0 THEN 0 ELSE 1 END AS BIT) AS hide_stats
    FROM dbo.Player p WHERE p.ID = @playerId;
    SELECT TOP 1 season.Id AS season_id, season.DisplayName AS season_name, season.EndDateUtc AS ends_at
    FROM rocci121_toby.CompetitiveSeason season
    WHERE ${ACTIVE_SEASON}
    ORDER BY season.Id DESC;
    SELECT TOP 1 rating.Elo AS elo, rating.RankNumber AS rank_number, threshold.Name AS rank_name,
      rating.PlacementPlayed AS placement_played, rating.PlacementComplete AS placement_complete,
      rating.MatchWins AS wins, rating.MatchLosses AS losses,
      progress.HighestEarnedTierOrder AS reward_earned, progress.CurrentTargetTierOrder AS reward_target,
      progress.CurrentTargetWins AS reward_wins, progress.RequiredWins AS reward_required
    FROM rocci121_toby.CompetitivePlayerRating rating
    INNER JOIN rocci121_toby.CompetitiveSeason season ON season.Id = rating.SeasonId
    LEFT JOIN rocci121_toby.CompetitiveRankThreshold threshold
      ON threshold.RankNumber = rating.RankNumber AND threshold.IsActive = 1
    LEFT JOIN rocci121_toby.CompetitiveSeasonRewardProgress progress
      ON progress.SeasonId = rating.SeasonId AND progress.PlayerId = rating.PlayerId
      AND progress.GameId = 1 AND progress.ModeCode = '1v1'
    WHERE ${ACTIVE_SEASON} AND rating.PlayerId = @playerId AND rating.GameId = 1 AND rating.ModeCode = '1v1'
    ORDER BY season.Id DESC;
    SELECT TOP 1 threshold.MinElo AS elo, threshold.Name AS name
    FROM rocci121_toby.CompetitiveRankThreshold threshold
    WHERE threshold.IsActive = 1 AND threshold.RankNumber = 0;
    SELECT recharged.TitleId AS title_id FROM dbo.PlayerRechargedTitle recharged WHERE recharged.PlayerId = @playerId;
    ${UNLOCKS}
    ${shameTitleQuery()}
    ${TITLE_XP}
  `);
  const player = players[0] as PlayerRecord | undefined;
  if (!player) return null;
  const season = seasons[0] as SeasonRecord | undefined;
  const rating = ratings[0] as RatingRecord | undefined;
  const rankZero = unranked[0] as UnrankedRecord | undefined;
  const selectedId = toPositiveIntId(selected[0]?.title_id);
  const shameRow = toShameTitleRow(shames);
  const catalog = selectedId === null && shameRow === null ? [] : await titles();
  const shame = shameTitleOf(catalog, shameRow);
  const title =
    shame?.title ??
    (selectedId === null
      ? null
      : selectedTitle(catalog, titleIds(unlocked), selectedId, titleHolder(player.player_id, tests, titleXp)));
  return {
    playerId: player.player_id,
    name: player.name,
    hideStats: player.hide_stats,
    season: season
      ? { id: season.season_id, name: season.season_name, endsAt: season.ends_at ? toDate(season.ends_at) : null }
      : null,
    rating:
      season && rating
        ? {
            elo: rating.elo,
            rankNumber: rating.rank_number,
            rankName: rating.rank_name ?? "",
            placementPlayed: rating.placement_played,
            placementComplete: rating.placement_complete,
            wins: rating.wins,
            losses: rating.losses,
            reward: rewardCounts(rating),
          }
        : null,
    unranked: rankZero ? { elo: rankZero.elo, name: rankZero.name } : null,
    title,
    titleLockedUntil: shame?.locked ? shame.lockedUntil : null,
  };
}

async function findTitles(
  db: Queries,
  titles: TitleCatalogSource,
  discordId: string,
): Promise<RechargedTitleChoice | null> {
  const [players = [], picked = [], unlocked = [], tests = [], shames = [], titleXp = []] = await db.sets(sql`
    DECLARE @playerId INT = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(discordId, 25)});
    SELECT @playerId AS player_id WHERE @playerId IS NOT NULL;
    SELECT recharged.TitleId AS title_id FROM dbo.PlayerRechargedTitle recharged WHERE recharged.PlayerId = @playerId;
    ${UNLOCKS}
    ${shameTitleQuery()}
    ${TITLE_XP}
  `);
  const playerId = toPositiveIntId(players[0]?.player_id);
  if (playerId === null) return null;
  const catalog = await titles();
  const holder = titleHolder(playerId, tests, titleXp);
  const unlockedIds = titleIds(unlocked);
  return rechargedTitleChoice(
    playerId,
    availableTitles(catalog, unlockedIds, holder),
    selectedTitle(catalog, unlockedIds, toPositiveIntId(picked[0]?.title_id), holder),
    shameTitleOf(catalog, toShameTitleRow(shames)),
  );
}

/**
 * A pick in Recharged, decided (decideTitlePick) and written in one transaction. The player's row is locked first, as
 * the profile editor's save locks it, then both titles and a title of shame (UPDLOCK, HOLDLOCK): the saves of one
 * player wait for each other instead of deadlocking, and nothing changes between the decision and the writes. A pick
 * after a title of shame's deadline ends it. dbo.PlayerActiveTitle's trigger stamps the player's activity, as for a
 * pick on the website.
 */
async function selectTitle(
  db: Database,
  titles: TitleCatalogSource,
  discordId: string,
  code: string,
): Promise<TitleSelection> {
  const catalog = await titles();
  return db.transaction(async (tx) => {
    const [players = [], website = [], recharged = [], unlocked = [], tests = [], shames = [], titleXp = []] =
      await tx.sets(sql`
      DECLARE @playerId INT = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(discordId, 25)});
      SELECT p.ID AS player_id FROM dbo.Player p WITH (UPDLOCK, HOLDLOCK) WHERE p.ID = @playerId;
      SELECT active.TitleId AS title_id FROM dbo.PlayerActiveTitle active WITH (UPDLOCK, HOLDLOCK)
      WHERE active.PlayerId = @playerId;
      SELECT recharged.TitleId AS title_id FROM dbo.PlayerRechargedTitle recharged WITH (UPDLOCK, HOLDLOCK)
      WHERE recharged.PlayerId = @playerId;
      ${UNLOCKS}
      ${shameTitleQuery(true)}
      ${TITLE_XP}
    `);
    const playerId = toPositiveIntId(players[0]?.player_id);
    if (playerId === null) return "no-player";
    const available = availableTitles(catalog, titleIds(unlocked), titleHolder(playerId, tests, titleXp));
    const shame = shameTitleOf(catalog, toShameTitleRow(shames));
    const held = {
      website: toPositiveIntId(website[0]?.title_id),
      recharged: toPositiveIntId(recharged[0]?.title_id),
      shame,
    };
    const pick = decideTitlePick(rechargedTitles(available), code, held);
    if (pick.kind !== "write") return pick.kind;

    const codeOf = (id: number | null): string =>
      id === null ? "" : (catalog.find((title) => title.id === id)?.code ?? String(id));
    const to = pick.title?.code ?? "";
    const audit = JSON.stringify({
      player_id: playerId,
      discord_id: discordId,
      source: "recharged",
      title: { from: codeOf(held.website), to },
      recharged_title: { from: codeOf(held.recharged), to },
      shame_title_ended: shame?.title.code,
    });
    const statements = [
      sql`DECLARE @playerId INT = ${playerId};`,
      sql`DELETE FROM dbo.PlayerActiveTitle WHERE PlayerId = @playerId;`,
      sql`DELETE FROM dbo.PlayerRechargedTitle WHERE PlayerId = @playerId;`,
    ];
    if (shame) statements.push(sql`DELETE FROM dbo.PlayerShameTitle WHERE PlayerId = @playerId;`);
    if (pick.title) {
      const titleId = t.int(pick.title.id);
      statements.push(
        sql`INSERT INTO dbo.PlayerActiveTitle (PlayerId, TitleId) VALUES (@playerId, ${titleId});`,
        sql`INSERT INTO dbo.PlayerRechargedTitle (PlayerId, TitleId) VALUES (@playerId, ${titleId});`,
      );
    }
    statements.push(
      sql`INSERT INTO dbo.CommandLog (Command, Parameters)
        VALUES (${TITLE_PICK_LOG_COMMAND}, ${t.nvarchar(audit.slice(0, 4000), 4000)});`,
    );
    await tx.execute(sql.join(statements, "\n"));
    return "selected";
  });
}

/** The active ranks and, in the same batch, the active season, whose placement rules give the default ELO. */
async function listRanks(db: Queries): Promise<RankList> {
  const [ranks = [], seasons = []] = await db.sets(sql`
    SELECT RankNumber AS rank_number, Name AS name, Tier AS tier, MinElo AS min_elo
    FROM rocci121_toby.CompetitiveRankThreshold
    WHERE IsActive = 1
    ORDER BY RankNumber;
    SELECT TOP 1 season.Id AS season_id
    FROM rocci121_toby.CompetitiveSeason season
    WHERE ${ACTIVE_SEASON}
    ORDER BY season.Id DESC;
  `);
  return {
    ranks: (ranks as RankRow[]).map((row) => ({
      rankNumber: row.rank_number,
      name: row.name,
      tier: row.tier,
      minElo: row.min_elo,
    })),
    seasonId: (seasons[0] as { season_id: number } | undefined)?.season_id ?? null,
  };
}

async function findReport(db: Queries, matchId: string): Promise<StoredMatchReport | null> {
  const record = await db.row<ReportRecord>(sql`
    SELECT ${REPORT_COLUMNS}
    FROM rocci121_toby.ExternalMatchReport
    WHERE Source = 'recharged' AND Environment = 'live' AND ExternalMatchId = ${t.varchar(matchId, 64)};
  `);
  return record ? toStoredReport(record) : null;
}

async function saveReport(db: Queries, report: MatchReport): Promise<{ created: boolean; report: StoredMatchReport }> {
  try {
    const record = await db.row<SavedReportRecord>(sql`
      BEGIN TRANSACTION;
      DECLARE @matchId VARCHAR(64) = ${t.varchar(report.matchId, 64)};
      DECLARE @created BIT = 0;
      IF NOT EXISTS (
        SELECT 1 FROM rocci121_toby.ExternalMatchReport WITH (UPDLOCK, HOLDLOCK)
        WHERE Source = 'recharged' AND Environment = 'live' AND ExternalMatchId = @matchId
      )
      BEGIN
        INSERT INTO rocci121_toby.ExternalMatchReport
          (Source, Environment, ExternalMatchId, GameId, ModeCode, Player1DiscordId, Player1Score, Player1Goals,
           Player2DiscordId, Player2Score, Player2Goals, PlayedAtUtc, Status, ForfeitTeam, DurationSeconds, Ruleset)
        VALUES ('recharged', 'live', @matchId, 1, '1v1',
          ${t.nvarchar(report.player1.discordId, 25)}, ${t.int(report.player1.score)}, ${t.int(report.player1.goals)},
          ${t.nvarchar(report.player2.discordId, 25)}, ${t.int(report.player2.score)}, ${t.int(report.player2.goals)},
          ${t.dateTime2(report.playedAt, 0)}, 'pending', ${t.tinyInt(report.forfeit)}, ${t.int(report.durationSeconds)},
          ${t.varchar(report.ruleset, 64)});
        SET @created = 1;
      END;
      COMMIT TRANSACTION;
      SELECT @created AS created, ${REPORT_COLUMNS}
      FROM rocci121_toby.ExternalMatchReport
      WHERE Source = 'recharged' AND Environment = 'live' AND ExternalMatchId = @matchId;
    `);
    if (!record) throw new Error("The match report was not stored.");
    return { created: record.created, report: toStoredReport(record) };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await findReport(db, report.matchId);
    if (!existing) throw error;
    return { created: false, report: existing };
  }
}

/**
 * Both players of a rated report: each as GET /players reads them now, with what the report's rated match changed:
 * one CompetitiveRatingChange row per team (futbot's team 1 is the report's player 1), read only while the match is
 * completed, as a match staff rolled back keeps its rows but no longer counts.
 */
async function findStandings(
  db: Queries,
  titles: TitleCatalogSource,
  report: StoredMatchReport,
): Promise<MatchStandings> {
  const changes =
    report.ratedMatchId === null
      ? []
      : await db.rows<ChangeRecord>(sql`
          SELECT crc.TeamNumber AS team_number, crc.EloBefore AS elo_before, crc.EloAfter AS elo_after
          FROM rocci121_toby.CompetitiveRatingChange crc
          INNER JOIN rocci121_toby.RatedMatch rm ON rm.Id = crc.RatedMatchId AND rm.Status = 'completed'
          WHERE crc.RatedMatchId = ${t.int(report.ratedMatchId)};
        `);
  const changeOf = (team: number): RatingChange | null => {
    const row = changes.find((entry) => entry.team_number === team);
    return row ? { eloBefore: row.elo_before, eloAfter: row.elo_after } : null;
  };
  const [player1, player2] = await Promise.all([
    findPlayer(db, titles, report.player1.discordId),
    findPlayer(db, titles, report.player2.discordId),
  ]);
  return {
    player1: { discordId: report.player1.discordId, record: player1, change: changeOf(1) },
    player2: { discordId: report.player2.discordId, record: player2, change: changeOf(2) },
  };
}

interface ShameHolderRecord extends Row {
  discord_id: string | null;
  player_id: number;
  name: string;
  title_id: number;
  locked_until: Date;
  locked: boolean;
  reason: string | null;
  moderator_discord_id: string;
  assigned_at: Date;
}

/** The titles of shame and every player who shows one, the newest change first (a small table, read whole). */
async function listShameTitles(db: Queries, titles: TitleCatalogSource): Promise<ShameTitleList> {
  const [catalog, rows] = await Promise.all([
    titles(),
    db.rows<ShameHolderRecord>(sql`
      SELECT p.DiscordID AS discord_id, shame.PlayerId AS player_id, p.Name AS name, shame.TitleId AS title_id,
        shame.LockedUntilUtc AS locked_until, ${SHAME_LOCKED} AS locked, shame.Reason AS reason,
        shame.ModeratorDiscordId AS moderator_discord_id, shame.AssignedAtUtc AS assigned_at
      FROM dbo.PlayerShameTitle shame
      INNER JOIN dbo.Player p ON p.ID = shame.PlayerId
      ORDER BY shame.AssignedAtUtc DESC, shame.PlayerId;
    `),
  ]);
  const players = rows.flatMap((row): ShameTitleHolder[] => {
    const shame = shameTitleOf(catalog, toShameTitleRow([row]));
    if (!shame || !row.discord_id) return [];
    return [
      {
        discordId: row.discord_id,
        playerId: row.player_id,
        name: row.name,
        title: shame.title,
        lockedUntil: shame.lockedUntil,
        locked: shame.locked,
        reason: row.reason ?? null,
        moderatorDiscordId: row.moderator_discord_id,
        assignedAt: toDate(row.assigned_at),
      },
    ];
  });
  return { titles: shameTitles(catalog), players };
}

/**
 * A moderator's change of a player's title of shame, decided (decideShameTitle) and written in one transaction that
 * locks the player's row first, as a pick does, then the title of shame (UPDLOCK, HOLDLOCK): a pick and a moderator's
 * change of one player wait for each other. Setting replaces the row (AssignedAtUtc becomes now), lifting deletes it,
 * and each is logged; the player's own titles stay as they are.
 */
async function setShameTitle(
  db: Database,
  titles: TitleCatalogSource,
  discordId: string,
  change: ShameTitleChange,
): Promise<ShameTitleOutcome> {
  const catalog = await titles();
  return db.transaction(async (tx) => {
    const [players = [], current = []] = await tx.sets(sql`
      DECLARE @playerId INT = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(discordId, 25)});
      SELECT p.ID AS player_id FROM dbo.Player p WITH (UPDLOCK, HOLDLOCK) WHERE p.ID = @playerId;
      SELECT shame.TitleId AS title_id, shame.LockedUntilUtc AS locked_until, shame.Reason AS reason
      FROM dbo.PlayerShameTitle shame WITH (UPDLOCK, HOLDLOCK) WHERE shame.PlayerId = @playerId;
    `);
    const playerId = toPositiveIntId(players[0]?.player_id);
    if (playerId === null) return "no-player";
    const row = current[0];
    const heldId = toPositiveIntId(row?.title_id);
    const held =
      row && heldId !== null
        ? { titleId: heldId, lockedUntil: toDate(row.locked_until), reason: (row.reason as string | null) ?? null }
        : null;
    const decision = decideShameTitle(shameTitles(catalog), change, held);
    if (decision.kind === "unavailable" || decision.kind === "unchanged") return decision.kind;

    const codeOf = (id: number | null): string =>
      id === null ? "" : (catalog.find((title) => title.id === id)?.code ?? String(id));
    const set = decision.kind === "set" ? decision : null;
    const audit = JSON.stringify({
      player_id: playerId,
      discord_id: discordId,
      moderator_discord_id: change.moderatorDiscordId,
      action: set ? "set" : "lifted",
      title: { from: codeOf(held?.titleId ?? null), to: set?.title.code ?? "" },
      locked_until: { from: held?.lockedUntil.toISOString() ?? null, to: set?.lockedUntil.toISOString() ?? null },
      reason: change.reason,
    });
    const statements = [
      sql`DECLARE @playerId INT = ${playerId};`,
      sql`DELETE FROM dbo.PlayerShameTitle WHERE PlayerId = @playerId;`,
    ];
    if (set) {
      statements.push(sql`INSERT INTO dbo.PlayerShameTitle (PlayerId, TitleId, LockedUntilUtc, Reason, ModeratorDiscordId)
        VALUES (@playerId, ${t.int(set.title.id)}, ${t.dateTime2(set.lockedUntil, 0)},
          ${t.nvarchar(change.reason, 200)}, ${t.varchar(change.moderatorDiscordId, 20)});`);
    }
    statements.push(
      sql`INSERT INTO dbo.CommandLog (Command, Parameters)
        VALUES (${SHAME_TITLE_LOG_COMMAND}, ${t.nvarchar(audit.slice(0, 4000), 4000)});`,
    );
    await tx.execute(sql.join(statements, "\n"));
    return set ? "set" : "lifted";
  });
}

/** The live reports still pending, oldest match first (IX_ExternalMatchReport_Status keeps it a seek). */
async function pendingReportIds(db: Queries): Promise<number[]> {
  const rows = await db.rows<{ id: number }>(sql`
    SELECT Id AS id
    FROM rocci121_toby.ExternalMatchReport
    WHERE Status = 'pending' AND Source = 'recharged' AND Environment = 'live'
    ORDER BY PlayedAtUtc, Id;
  `);
  return rows.map((row) => row.id);
}

/**
 * The store; `afterRated` runs after every rating that ends rated (the XP step, docs/adr/0022). It must not throw:
 * the rating is committed by then, and the XP service logs its own failures for the catch-up.
 */
export function createSqlRechargedStore(
  db: Database,
  titles: TitleCatalogSource,
  rating: RatingSettings,
  afterRated: (reportId: number) => Promise<void> = () => Promise.resolve(),
): RechargedStore {
  return {
    findPlayer: (discordId) => findPlayer(db, titles, discordId),
    findTitles: (discordId) => findTitles(db, titles, discordId),
    selectTitle: (discordId, code) => selectTitle(db, titles, discordId, code),
    listShameTitles: () => listShameTitles(db, titles),
    setShameTitle: (discordId, change) => setShameTitle(db, titles, discordId, change),
    listRanks: () => listRanks(db),
    saveReport: (report) => saveReport(db, report),
    findReport: (matchId) => findReport(db, matchId),
    async rateReport(reportId) {
      const attempt = await rateRechargedReport(db, reportId, rating);
      if (attempt.status === "rated") {
        // The rating is committed: nothing after it may turn the answer into a failure.
        await afterRated(reportId).catch((error: unknown) => {
          rating.log.warn(
            { err: error, recharged: { report_id: reportId } },
            "[recharged] Step after the rating failed",
          );
        });
      }
      return attempt;
    },
    pendingReportIds: () => pendingReportIds(db),
    findStandings: (report) => findStandings(db, titles, report),
  };
}
