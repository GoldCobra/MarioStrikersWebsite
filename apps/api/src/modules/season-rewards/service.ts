// The season rewards page's data (docs/adr/0018): every completed season, newest first, with each game's final top 10,
// its season awards and its Strikers Titans, as futbot wrote them when it completed the season. repository.ts reads the
// rows into the public data cache; the routes pick a season out of it. Pure, so the fixtures map their rows with it.

import {
  competitiveSeasonArtworkLabel,
  competitiveSeasonBannerPath,
  competitiveSeasonLabel,
  competitiveSeasonLabelAt,
} from "@ms/shared/competitive-seasons";
import { normalizeText } from "@ms/shared/text";
import { toPositiveIntOrNull } from "../../lib/numbers.ts";
import {
  SEASON_AWARD_DISPLAY_ORDER,
  SEASON_AWARD_NAMES,
  formatSeasonAwardSeasonName,
} from "../players/season-awards.ts";
import type { SiteName } from "../players/server-names.ts";

type Row = Record<string, unknown>;

/** The rows of the season rewards batch (repository.ts), one list per result set. */
export interface SeasonRewardsRecordsets {
  /** Id, SeasonNumber, DisplayName, StartDateUtc, EndDateUtc: newest first. */
  readonly seasons: readonly Row[];
  /** One row per award winner, in display order; FinalRankNumber from the season's snapshot (null without one). */
  readonly awards: readonly Row[];
  /** SeasonId, GameId and the player of every Strikers Titan reward level, in any mode. */
  readonly titans: readonly Row[];
}

export type SeasonRewardsGame = "msbl" | "msc" | "sms";

/** The games in the site's order, MSBL, MSC, SMS, with their CompetitiveGame.Id (1 MSC, 2 SMS, 3 MSBL). */
export const SEASON_REWARDS_GAMES: readonly { readonly game: SeasonRewardsGame; readonly gameId: number }[] = [
  { game: "msbl", gameId: 3 },
  { game: "msc", gameId: 1 },
  { game: "sms", gameId: 2 },
];

const TOP_10 = "TOP_10";
const HIGHEST_RANK_NUMBER = 19;

/** Every 1v1 award besides the top 10, in the profile's order: each game lists all of them, so an award keeps its line. */
const ONE_VS_ONE_AWARDS = SEASON_AWARD_DISPLAY_ORDER.filter((code) => code !== TOP_10 && code !== "DUO_OF_THE_SEASON");

/** A winner. A player who hides their stats (dbo.Player.HideStats) has neither id nor name here. */
export interface RewardPlayer {
  readonly player_id: number | null;
  readonly name: string;
  readonly hidden: boolean;
}

export interface TopTenEntry {
  readonly position: number;
  readonly player: RewardPlayer;
  /** The final ELO, rounded like the leaderboards. */
  readonly elo: number;
  /** The final rank (1 Bronze I … 19 Strikers Titan); 0 when the season kept none. */
  readonly rank_number: number;
}

export interface SeasonAward {
  readonly code: string;
  readonly name: string;
  /** futbot's value, e.g. "34 wins" or "212.50 ELO underdog"; "" when nobody won the award. */
  readonly metric_label: string;
  /** Several on a tie; none when nobody won the award. */
  readonly winners: RewardPlayer[];
}

export interface GameRewards {
  readonly game: SeasonRewardsGame;
  readonly top_ten: TopTenEntry[];
  readonly awards: SeasonAward[];
  /** The Strikers Titan reward level in any mode (the season title's rule), by name. */
  readonly titans: RewardPlayer[];
}

export interface SeasonSummary {
  readonly season_number: number;
  readonly display_name: string;
  /** "Dusk 2026", as profiles name a season. */
  readonly name: string;
  readonly start_date_utc: string | null;
  readonly end_date_utc: string | null;
  /** The season's banner; a label without artwork shows the nearest earlier one's. */
  readonly banner: string;
  readonly banner_fallback: string;
}

export interface SeasonRewards extends SeasonSummary {
  readonly games: GameRewards[];
}

export interface SeasonRewardsData {
  readonly seasons: SeasonRewards[];
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function rewardPlayer(row: Row): RewardPlayer | null {
  const playerId = toPositiveIntOrNull(row.PlayerId);
  if (!playerId) return null;
  const name = normalizeText(row.PlayerName);
  const hideStats = row.HideStats === true || row.HideStats === 1 || row.HideStats === "1";
  if (hideStats || !name) return { player_id: null, name: "", hidden: true };
  return { player_id: playerId, name, hidden: false };
}

function rankNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= HIGHEST_RANK_NUMBER ? parsed : 0;
}

function awardOrder(code: string): number {
  const index = SEASON_AWARD_DISPLAY_ORDER.indexOf(code);
  return index === -1 ? SEASON_AWARD_DISPLAY_ORDER.length : index;
}

function byName(a: RewardPlayer, b: RewardPlayer): number {
  return Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name, "en", { sensitivity: "base" });
}

function topTen(rows: readonly Row[]): TopTenEntry[] {
  const entries: TopTenEntry[] = [];
  for (const row of rows) {
    if (normalizeText(row.AwardCode) !== TOP_10) continue;
    const position = toPositiveIntOrNull(row.RankPosition);
    const player = rewardPlayer(row);
    if (!position || position > 10 || !player) continue;
    const elo = Number(row.MetricValue);
    entries.push({
      position,
      player,
      elo: Number.isFinite(elo) ? Math.round(elo) : 0,
      rank_number: rankNumber(row.FinalRankNumber),
    });
  }
  return entries.sort((a, b) => a.position - b.position);
}

/**
 * The awards besides the top 10, in the profile's order: every 1v1 award, one nobody won without winners, then any
 * award the order does not know yet. Tied winners share their award.
 */
function seasonAwards(rows: readonly Row[]): SeasonAward[] {
  const byCode = new Map<string, { code: string; name: string; metric_label: string; winners: RewardPlayer[] }>(
    ONE_VS_ONE_AWARDS.map((code) => [
      code,
      { code, name: SEASON_AWARD_NAMES[code] ?? code, metric_label: "", winners: [] },
    ]),
  );
  for (const row of rows) {
    const code = normalizeText(row.AwardCode);
    const player = rewardPlayer(row);
    if (!code || code === TOP_10 || !player) continue;
    let award = byCode.get(code);
    if (!award) {
      award = { code, name: code, metric_label: "", winners: [] };
      byCode.set(code, award);
    }
    if (!award.winners.length) {
      award.name = normalizeText(row.AwardName) || award.name;
      award.metric_label = normalizeText(row.MetricLabel);
    }
    award.winners.push(player);
  }
  return [...byCode.values()].sort((a, b) => awardOrder(a.code) - awardOrder(b.code) || a.code.localeCompare(b.code));
}

function titans(rows: readonly Row[]): RewardPlayer[] {
  const seen = new Set<number>();
  const players: RewardPlayer[] = [];
  for (const row of rows) {
    const playerId = toPositiveIntOrNull(row.PlayerId);
    const player = rewardPlayer(row);
    if (!playerId || !player || seen.has(playerId)) continue;
    seen.add(playerId);
    players.push(player);
  }
  return players.sort(byName);
}

function seasonSummary(row: Row): SeasonSummary | null {
  const displayName = normalizeText(row.DisplayName);
  const seasonNumber = Number(row.SeasonNumber);
  if (!toPositiveIntOrNull(row.Id) || !displayName || !Number.isInteger(seasonNumber) || seasonNumber < 0) return null;
  const startDateUtc = toIsoOrNull(row.StartDateUtc);
  const label =
    competitiveSeasonLabel(displayName) ?? competitiveSeasonLabelAt(startDateUtc ? Date.parse(startDateUtc) : 0);
  const artwork = competitiveSeasonArtworkLabel(label);
  return {
    season_number: seasonNumber,
    display_name: displayName,
    name: formatSeasonAwardSeasonName(displayName),
    start_date_utc: startDateUtc,
    end_date_utc: toIsoOrNull(row.EndDateUtc),
    banner: competitiveSeasonBannerPath(artwork),
    banner_fallback: competitiveSeasonBannerPath(artwork, "png"),
  };
}

export function buildSeasonRewards({ seasons, awards, titans: titanRows }: SeasonRewardsRecordsets): SeasonRewardsData {
  const built: SeasonRewards[] = [];
  for (const row of seasons) {
    const summary = seasonSummary(row);
    if (!summary) continue;
    const seasonId = Number(row.Id);
    const inGame = (gameId: number) => (entry: Row) =>
      Number(entry.SeasonId) === seasonId && Number(entry.GameId) === gameId;
    built.push({
      ...summary,
      games: SEASON_REWARDS_GAMES.map(({ game, gameId }) => {
        const gameAwards = awards.filter(inGame(gameId));
        return {
          game,
          top_ten: topTen(gameAwards),
          awards: seasonAwards(gameAwards),
          titans: titans(titanRows.filter(inGame(gameId))),
        };
      }),
    });
  }
  // Newest first: the query orders by end date already; this keeps it for any source.
  built.sort((a, b) => (b.end_date_utc ?? "").localeCompare(a.end_date_utc ?? "") || b.season_number - a.season_number);
  return { seasons: built };
}

function seasonsOf(data: unknown): readonly SeasonRewards[] {
  const seasons = (data as Partial<SeasonRewardsData> | null | undefined)?.seasons;
  return Array.isArray(seasons) ? seasons : [];
}

/** The dropdown's list: every completed season without its rewards, newest first. */
export function seasonList(data: unknown): SeasonSummary[] {
  return seasonsOf(data).map((season) => ({
    season_number: season.season_number,
    display_name: season.display_name,
    name: season.name,
    start_date_utc: season.start_date_utc,
    end_date_utc: season.end_date_utc,
    banner: season.banner,
    banner_fallback: season.banner_fallback,
  }));
}

/** A completed season by its number (the newest when two share it); null for any other number. */
export function findSeason(data: unknown, seasonNumber: number): SeasonRewards | null {
  return seasonsOf(data).find((season) => season.season_number === seasonNumber) ?? null;
}

/** The season with every winner under their name on the site (docs/adr/0015); a hidden one stays without a name. */
export function withSiteNames(season: SeasonRewards, siteName: SiteName): SeasonRewards {
  const named = (player: RewardPlayer): RewardPlayer =>
    player.hidden ? player : { ...player, name: siteName(player.player_id, player.name) };
  return {
    ...season,
    games: season.games.map((game) => ({
      ...game,
      top_ten: game.top_ten.map((entry) => ({ ...entry, player: named(entry.player) })),
      awards: game.awards.map((award) => ({ ...award, winners: award.winners.map(named) })),
      titans: game.titans.map(named).sort(byName),
    })),
  };
}
