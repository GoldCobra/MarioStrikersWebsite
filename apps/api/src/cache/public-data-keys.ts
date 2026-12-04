// Keys of the datasets every visitor shares; the public data cache refreshes them in the background.

export const PLAYERS_LIST_KEY = "players:list";
export const MSBL_CLUBS_KEY = "clubs:msbl";
export const COMPETITIVE_SEASON_KEY = "competitive-season:current";
/** Every completed season's rewards (the season rewards page, docs/adr/0018). */
export const SEASON_REWARDS_KEY = "season-rewards";
/** The cached leaderboards hold the first 100 rows; longer or offset requests read the database. */
export const PUBLIC_LEADERBOARD_LIMIT = 100;

export const PUBLIC_LEADERBOARD_VARIANTS: readonly { readonly game: string; readonly mode: string }[] = Object.freeze([
  { game: "msbl", mode: "elo1v1" },
  { game: "msbl", mode: "elo2v2" },
  { game: "msbl", mode: "whr" },
  { game: "msc", mode: "elo1v1" },
  { game: "msc", mode: "whr" },
  { game: "sms", mode: "elo1v1" },
  { game: "sms", mode: "whr" },
]);

export function leaderboardCacheKey(game: string, mode: string): string {
  return `leaderboard:${game.toLowerCase()}:${mode.toLowerCase()}`;
}

/**
 * What a rated Recharged RANKED match changes: the MSC 1v1 ladder and the players list (its game balls). The Recharged
 * API reloads them as soon as it sees a report rated (docs/adr/0016).
 */
export const RECHARGED_RATING_DATASET_KEYS: readonly string[] = Object.freeze([
  leaderboardCacheKey("msc", "elo1v1"),
  PLAYERS_LIST_KEY,
]);

/** The ladder every Recharged RANKED match changes: browsers ask for it each time instead of keeping it. */
export function isLiveLeaderboard(game: string, mode: string): boolean {
  return leaderboardCacheKey(game, mode) === leaderboardCacheKey("msc", "elo1v1");
}

export function isPublicLeaderboardVariant(game: string, mode: string): boolean {
  const key = leaderboardCacheKey(game, mode);
  return PUBLIC_LEADERBOARD_VARIANTS.some((variant) => leaderboardCacheKey(variant.game, variant.mode) === key);
}
