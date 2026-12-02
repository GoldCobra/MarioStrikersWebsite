// Markup of the season rewards page (docs/adr/0018): the season's banner and dates, then one column per game with its
// final top 10 (the leaderboards' rows), its season awards and its Strikers Titans. Pure, so the tests read it.

import { escapeHtml } from "@ms/shared/html";
import { RANK_ICON_ASSET_VERSION, SEASON_REWARD_LEVEL_BASE_URL, SEASON_REWARD_LEVEL_BY_ORDER } from "@ms/shared/ranks";
import { SECTION_MODELS } from "@ms/shared/site/navigation";
import { toPositiveInt, toText } from "@ms/shared/text";
import type { DropdownOption } from "../../lib/dropdown.ts";
import { rowsHtml } from "../leaderboards/leaderboard.ts";
import { gameBallIconUrl } from "../players/profile-data.ts";

export interface RewardPlayer {
  readonly player_id: number | null;
  readonly name: string;
  readonly hidden: boolean;
}

export interface TopTenEntry {
  readonly position: number;
  readonly player: RewardPlayer;
  readonly elo: number;
  readonly rank_number: number;
}

export interface SeasonAward {
  readonly code: string;
  readonly name: string;
  readonly metric_label: string;
  readonly winners: readonly RewardPlayer[];
}

export interface GameRewards {
  readonly game: string;
  readonly top_ten: readonly TopTenEntry[];
  readonly awards: readonly SeasonAward[];
  readonly titans: readonly RewardPlayer[];
}

export interface SeasonSummary {
  readonly season_number: number;
  readonly display_name: string;
  readonly start_date_utc: string | null;
  readonly end_date_utc: string | null;
  readonly banner: string;
  readonly banner_fallback: string;
}

export interface SeasonRewards extends SeasonSummary {
  readonly games: readonly GameRewards[];
}

/** A winner who hides their stats: their place shows, their name does not. */
export const HIDDEN_PLAYER_NAME = "Hidden player";

const TITAN_ORDER = 7;

// ---------------------------------------------------------------------------------------------------------------
// The API's answers, read defensively: anything unexpected is left out rather than drawn wrong.

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function seasonNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function rewardPlayer(value: unknown): RewardPlayer {
  const player = record(value);
  const playerId = toPositiveInt(player.player_id);
  const name = toText(player.name).trim();
  if (player.hidden === true || !playerId || !name) return { player_id: null, name: "", hidden: true };
  return { player_id: playerId, name, hidden: false };
}

function summary(value: unknown): SeasonSummary | null {
  const season = record(value);
  const number = seasonNumber(season.season_number);
  const displayName = toText(season.display_name).trim();
  if (number === null || !displayName) return null;
  return {
    season_number: number,
    display_name: displayName,
    start_date_utc: toText(season.start_date_utc) || null,
    end_date_utc: toText(season.end_date_utc) || null,
    banner: toText(season.banner),
    banner_fallback: toText(season.banner_fallback),
  };
}

/** The dropdown's seasons, in the API's order (newest first). */
export function readSeasonList(value: unknown): SeasonSummary[] {
  return list(value)
    .map(summary)
    .filter((season): season is SeasonSummary => season !== null);
}

export function readSeason(value: unknown): SeasonRewards | null {
  const base = summary(value);
  if (!base) return null;
  const games = list(record(value).games).map((entry): GameRewards => {
    const game = record(entry);
    return {
      game: toText(game.game).toLowerCase(),
      top_ten: list(game.top_ten).map((row) => {
        const top = record(row);
        return {
          position: toPositiveInt(top.position) ?? 0,
          player: rewardPlayer(top.player),
          elo: Number.isFinite(Number(top.elo)) ? Math.round(Number(top.elo)) : 0,
          rank_number: toPositiveInt(top.rank_number) ?? 0,
        };
      }),
      awards: list(game.awards).map((row) => {
        const award = record(row);
        return {
          code: toText(award.code),
          name: toText(award.name).trim(),
          metric_label: toText(award.metric_label).trim(),
          winners: list(award.winners).map(rewardPlayer),
        };
      }),
      titans: list(game.titans).map(rewardPlayer),
    };
  });
  return { ...base, games };
}

// ---------------------------------------------------------------------------------------------------------------
// Markup.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function utcDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** "Sep 3 – Nov 30, 2026"; a season over the turn of a year names both years: "Dec 1, 2025 – Feb 28, 2026". */
export function seasonDates(start: string | null, end: string | null): string {
  const from = utcDate(start);
  const to = utcDate(end);
  if (!from || !to) return "";
  const day = (date: Date): string => `${MONTHS[date.getUTCMonth()] ?? ""} ${String(date.getUTCDate())}`;
  return from.getUTCFullYear() === to.getUTCFullYear()
    ? `${day(from)} – ${day(to)}, ${String(to.getUTCFullYear())}`
    : `${day(from)}, ${String(from.getUTCFullYear())} – ${day(to)}, ${String(to.getUTCFullYear())}`;
}

/** The game's name as its second-level link shows it ("STRIKERS: BATTLE LEAGUE"). */
function gameTitle(game: string): string {
  const item = SECTION_MODELS.games.items.find((entry) => entry.key === game);
  return item?.subnavLabel ?? game.toUpperCase();
}

/** The seasons as the dropdown lists them: by name. */
export function seasonOptions(seasons: readonly SeasonSummary[]): DropdownOption[] {
  return seasons.map((season) => ({ value: String(season.season_number), label: season.display_name }));
}

/** An award's value with whole numbers: "220.26 ELO underdog" → "220 ELO underdog". */
export function awardValue(label: string): string {
  return label.replace(/^\d+\.\d+/, (number) => String(Math.round(Number(number))));
}

/** A winner's name: a button that opens the profile, or "Hidden player". */
function winnerHtml(player: RewardPlayer): string {
  if (player.hidden || !player.player_id) {
    return `<span class="season-rewards-winner is-hidden">${HIDDEN_PLAYER_NAME}</span>`;
  }
  const name = escapeHtml(player.name);
  return `<button type="button" class="season-rewards-winner lb-player-trigger" data-player-id="${String(player.player_id)}" aria-haspopup="dialog" aria-controls="player-profile-popup">${name}</button>`;
}

function winnersHtml(players: readonly RewardPlayer[]): string {
  return players.map(winnerHtml).join('<span class="season-rewards-and" aria-hidden="true">,</span> ');
}

const TOP_TEN_PLACES = 10;

/**
 * The top 10 in the leaderboards' rows: badge or place, name (opens the profile), final rank icon and ELO. Places
 * nobody reached keep their room (invisible rows), so the awards below stand at the same height in every game.
 */
function topTenHtml(game: string, entries: readonly TopTenEntry[]): string {
  const rows = entries
    .filter((entry) => entry.position > 0)
    .slice(0, TOP_TEN_PLACES)
    .map((entry) => ({
      rank: entry.position,
      player_id: entry.player.hidden ? null : entry.player.player_id,
      display_name: entry.player.hidden ? HIDDEN_PLAYER_NAME : entry.player.name,
      rating: entry.elo,
      rank_number: entry.rank_number,
      competitive_rank: "",
    }));
  const fillers = '<div class="lb-row season-rewards-filler" aria-hidden="true"></div>'.repeat(
    TOP_TEN_PLACES - rows.length,
  );
  return [
    '<section class="season-rewards-section season-rewards-top-section">',
    `<h3 class="season-rewards-section-title" id="season-rewards-${game}-top">TOP 10</h3>`,
    `<div class="leaderboard-list season-rewards-top" role="list" aria-labelledby="season-rewards-${game}-top">${rowsHtml(rows)}${fillers}</div>`,
    "</section>",
  ].join("");
}

/** Every award on its own line, the same line in every game; one nobody won shows a dash. */
function awardsHtml(awards: readonly SeasonAward[]): string {
  const items = awards
    .filter((award) => award.name)
    .map((award) =>
      [
        `<li class="season-rewards-award${award.winners.length ? "" : " is-unawarded"}">`,
        '<span class="season-rewards-award-head">',
        `<span class="season-rewards-award-name">${escapeHtml(award.name.toUpperCase())}</span>`,
        award.winners.length && award.metric_label
          ? `<span class="season-rewards-award-value">${escapeHtml(awardValue(award.metric_label))}</span>`
          : "",
        "</span>",
        `<span class="season-rewards-award-winners">${award.winners.length ? winnersHtml(award.winners) : "–"}</span>`,
        "</li>",
      ].join(""),
    );
  return [
    '<section class="season-rewards-section season-rewards-awards-section">',
    '<h3 class="season-rewards-section-title">AWARDS</h3>',
    `<ul class="season-rewards-awards">${items.join("")}</ul>`,
    "</section>",
  ].join("");
}

function titansHtml(titans: readonly RewardPlayer[]): string {
  if (!titans.length) return "";
  const level = SEASON_REWARD_LEVEL_BY_ORDER[TITAN_ORDER];
  const icon = level
    ? `<img class="season-rewards-titan-icon" src="${escapeHtml(`${SEASON_REWARD_LEVEL_BASE_URL}${level.image}?v=${RANK_ICON_ASSET_VERSION}`)}" alt="" aria-hidden="true" loading="lazy">`
    : "";
  return [
    '<section class="season-rewards-section season-rewards-titans">',
    `<h3 class="season-rewards-section-title">${icon}<span>STRIKERS TITAN</span></h3>`,
    `<p class="season-rewards-titan-list">${winnersHtml(titans)}</p>`,
    "</section>",
  ].join("");
}

function hasRewards(entry: GameRewards): boolean {
  return entry.top_ten.length > 0 || entry.titans.length > 0 || entry.awards.some((award) => award.winners.length);
}

function gameHtml(entry: GameRewards): string {
  const game = escapeHtml(entry.game);
  const content = hasRewards(entry)
    ? [topTenHtml(game, entry.top_ten), awardsHtml(entry.awards), titansHtml(entry.titans)].join("")
    : '<p class="season-rewards-empty">No season rewards in this game.</p>';
  return [
    `<section class="season-rewards-game" data-game="${game}" aria-labelledby="season-rewards-${game}-title">`,
    `<h2 class="season-rewards-game-title" id="season-rewards-${game}-title">`,
    `<img class="season-rewards-game-ball" src="${escapeHtml(gameBallIconUrl(entry.game))}" width="128" height="128" alt="" aria-hidden="true" data-fallback-src="${escapeHtml(gameBallIconUrl(entry.game, "png"))}">`,
    `<span>${escapeHtml(gameTitle(entry.game))}</span>`,
    "</h2>",
    content,
    "</section>",
  ].join("");
}

/**
 * Every game with the same awards in the same order (the API's, which lists every 1v1 award for each game), so an award
 * stands on the same line in every column; one a game lacks shows as unawarded there.
 */
export function alignedGames(games: readonly GameRewards[]): GameRewards[] {
  const names = new Map<string, string>();
  for (const game of games) {
    for (const award of game.awards) if (!names.has(award.code)) names.set(award.code, award.name);
  }
  return games.map((game) => ({
    ...game,
    awards: [...names].map(
      ([code, name]) =>
        game.awards.find((award) => award.code === code) ?? { code, name, metric_label: "", winners: [] },
    ),
  }));
}

/** The address that always opens this season, also once a newer one is finished. */
export function seasonLink(origin: string, pathname: string, seasonNumber: number): string {
  return `${origin}${pathname}?season=${String(seasonNumber)}`;
}

export const COPY_LINK_LABEL = "Copy link";

/**
 * The chosen season: its banner and dates with a button that copies the season's link, then the games side by side
 * (stacked on narrow screens).
 */
export function seasonHtml(season: SeasonRewards, link: string): string {
  const dates = seasonDates(season.start_date_utc, season.end_date_utc);
  return [
    '<header class="season-rewards-head">',
    season.banner
      ? `<img class="season-rewards-banner" src="${escapeHtml(season.banner)}" width="939" height="400" alt="${escapeHtml(season.display_name)}" data-fallback-src="${escapeHtml(season.banner_fallback)}">`
      : `<p class="season-rewards-season-name">${escapeHtml(season.display_name)}</p>`,
    dates ? `<p class="season-rewards-dates">${escapeHtml(dates)}</p>` : "",
    `<button type="button" class="season-rewards-copy" data-season-link="${escapeHtml(link)}">${COPY_LINK_LABEL}</button>`,
    "</header>",
    `<div class="season-rewards-games">${alignedGames(season.games).map(gameHtml).join("")}</div>`,
  ].join("");
}

/** A line in place of the season: loading, an error, or no completed season yet. */
export function noteHtml(text: string, isError = false): string {
  return `<p class="season-rewards-note${isError ? " is-error" : ""}">${escapeHtml(text)}</p>`;
}
