// Player profiles as the API sends them, and the readings the profile page and the player popup share.

import { toPositiveInt, toText } from "@ms/shared/text";
import type { Ratings } from "../rating-cards/rating-cards.ts";

/** The player's Switch friend code ("SW-1234-5678-9012"); MSC codes are no longer kept (docs/adr/0023). */
export interface FriendCodes {
  readonly switch?: unknown;
}

export interface SeasonAward {
  readonly game_code?: unknown;
  readonly season_name?: unknown;
  readonly award_name?: unknown;
}

export interface Accolade {
  readonly game_code?: unknown;
  readonly place_medal?: unknown;
  readonly tournament_name?: unknown;
  readonly start_date?: unknown;
  readonly is_winner?: unknown;
  readonly is_world_champion?: unknown;
}

export interface ProfilePlayer {
  readonly name?: unknown;
  readonly country?: unknown;
  readonly club_name?: unknown;
  readonly club_tag?: unknown;
  readonly results_url?: unknown;
  /** The selected player title, in FULL CAPS; "" for none. */
  readonly title?: unknown;
  /** Its look (colour and glow, titleLookClass); "" without a title. */
  readonly title_style?: unknown;
  /** Its game ("MSBL", "MSC", "SMS"), shown as that game's ball before it; "" for none. */
  readonly title_game_code?: unknown;
}

/** The names in the player list (GET /api/players), by player id: what every page calls these players (docs/adr/0015). */
export function listedPlayerNames(payload: unknown): ReadonlyMap<number, string> {
  const rows = (payload as { rows?: unknown } | null)?.rows;
  const names = new Map<number, string>();
  for (const row of Array.isArray(rows) ? (rows as { player_id?: unknown; name?: unknown }[]) : []) {
    const playerId = toPositiveInt(row.player_id);
    const name = toText(row.name).trim();
    if (playerId && name) names.set(playerId, name);
  }
  return names;
}

export interface PlayerProfile {
  readonly player?: ProfilePlayer | null;
  readonly friend_codes?: FriendCodes | null;
  readonly season_awards?: readonly SeasonAward[] | null;
  readonly accolades?: readonly Accolade[] | null;
  readonly ratings?: Ratings | null;
}

export function hasDisplayText(value: unknown): boolean {
  const trimmed = toText(value).trim();
  return trimmed !== "" && trimmed !== "-";
}

function lines(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

export function switchFriendCodeLines(data: FriendCodes): string[] {
  return lines(data.switch)
    .filter(hasDisplayText)
    .map((line) => toText(line).trim());
}

/** An ISO date's day ("2026-03-10"), or the text itself when it is no date. */
export function dateText(value: unknown): string {
  const raw = toText(value).trim();
  if (!raw) return "";
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw : date.toISOString().slice(0, 10);
}

/** The balls' cache tag (tools/src/assets-lock.ts): renewed when a ball's image changes, so browsers load the new one. */
export const GAME_BALL_TAG = "?v=20261130-msc-ball";

/** A game's ball (assets/nav-buttons/sub) as WebP, or as its PNG fallback; SMS's for an unknown game. */
export function gameBallIconUrl(gameCode: unknown, format: "webp" | "png" = "webp"): string {
  const code = toText(gameCode).trim().toLowerCase();
  const ball = code === "msbl" ? "msblball" : code === "msc" ? "mscball" : "smsball";
  return `../assets/nav-buttons/sub/${ball}.${format}${GAME_BALL_TAG}`;
}

const WINNER_GAMES = new Set(["msbl", "msc", "sms"]);

/** The ball of a title's game, as the accolades and season rewards show it; null for a title without a game. */
export function titleGameBall(gameCode: unknown): { src: string; fallback: string; alt: string } | null {
  const code = toText(gameCode).trim().toLowerCase();
  if (!WINNER_GAMES.has(code)) return null;
  return { src: gameBallIconUrl(code), fallback: gameBallIconUrl(code, "png"), alt: code.toUpperCase() };
}

/**
 * A world champion title keeps its gold glow; every other tournament win is tinted in that game's colour
 * instead. Anything below first place stays plain.
 */
export function accoladeNameClasses(baseClass: string, entry: Accolade | null | undefined): string {
  if (entry?.is_world_champion) return `${baseClass} is-world-champion`;
  const game = toText(entry?.game_code).toLowerCase();
  if (entry?.is_winner && WINNER_GAMES.has(game)) return `${baseClass} is-winner-${game}`;
  return baseClass;
}

/** At least one MSL World Championship win: the profile header turns gold and shows the MSL logo. */
export function isWorldChampion(accolades: readonly Accolade[] | null | undefined): boolean {
  return (accolades ?? []).some((entry) => Boolean(entry.is_world_champion));
}

/**
 * The classes of a player title: its type and look (the API's title_style, titles/availability.ts titleLook:
 * colour and glow), set once in styles/player-popup.css (.player-title) for every view that shows a title.
 */
export function titleLookClass(style: unknown): string {
  const look =
    toText(style)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "") || "plain";
  return `player-title is-look-${look}`;
}
