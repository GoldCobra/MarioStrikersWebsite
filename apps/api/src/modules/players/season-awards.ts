// How season awards are shown, on player profiles and on the season rewards page (docs/adr/0018). Pure, so the
// fixtures use it too without loading database code.

import { normalizeText } from "@ms/shared/text";

// Display order for season awards, most prestigious first.
// This order is a product decision and DELIBERATELY DIFFERS from futbot's
// SEASON_AWARD_DEFINITIONS (futbot/src/utils/competitiveSeasonAwards.js), which is
// the definition order used when awards are computed - do not "resync" the two.
// What must stay in sync is the SET of codes: an award added there needs adding here.
// Codes missing from this list sort last (then alphabetically), so a newly added
// award still shows up instead of silently vanishing.
export const SEASON_AWARD_DISPLAY_ORDER: readonly string[] = [
  "TOP_10",
  "MOST_WINS",
  "SWEEP_SPECIALIST",
  "BIGGEST_UPSET",
  "CLUTCH_PLAYER",
  "COMEBACK_KING",
  "IRON_PLAYER",
  "MOST_ACTIVE",
  "DUO_OF_THE_SEASON",
];

// futbot's award names (SEASON_AWARD_DEFINITIONS), for an award nobody won: the database names only the awarded ones.
export const SEASON_AWARD_NAMES: Readonly<Record<string, string>> = {
  TOP_10: "Top 10",
  MOST_WINS: "Most Wins",
  SWEEP_SPECIALIST: "Sweep Specialist",
  BIGGEST_UPSET: "Biggest Upset",
  CLUTCH_PLAYER: "Clutch Player",
  COMEBACK_KING: "Comeback King",
  IRON_PLAYER: "Iron Player",
  MOST_ACTIVE: "Most Active",
  DUO_OF_THE_SEASON: "Duo of the Season",
};

// Games are shown MSBL -> MSC -> SMS, which is deliberately NOT GameId order
// (1 = MSC, 2 = SMS, 3 = MSBL). Unknown ids sort last.
export const SEASON_AWARD_GAME_ORDER: readonly number[] = [3, 1, 2];

// Season display names are stored as "<Name> Season <Year>"; profiles show "<Name> <Year>".
// Only the standalone middle word is dropped, so a name without it survives untouched.
export function formatSeasonAwardSeasonName(value: unknown): string {
  return normalizeText(value).replace(/^(.*\S)\s+Season\s+(\S.*)$/i, "$1 $2");
}
