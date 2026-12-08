// The competitive rating rules for one rated match: expected score, K-factor, the floor at the default rating,
// placement, rank and peaks, ported number for number from futbot (src/utils/competitiveConstants.js and
// CompetitiveRatingDao.recordMatchCompletion), whose seasons up to Dusk 2026 they rate exactly as futbot did. The
// website is the only engine since engine phase 2 (docs/adr/0020). From Chill Season 2026 on, placement starts in
// the middle of the ladder and moves fast, like a modern ranked placement, in every game and mode (owner: MSC 1v1 on
// 2026-12-04 for Recharged, SMS, MSBL and 2v2 alike on 2026-12-05; PlacementRules below). Placed players' matches move
// less in MSC since 2026-12-08 (MSC_PLACED_K below). Pure functions: the repository loads the ratings and the rank
// thresholds and writes what these return.

/** futbot's PLACEMENT_GAMES_REQUIRED: rated matches of a season before a player has a rank. */
export const PLACEMENT_MATCHES = 5;
export const ELO_DIVISOR = 400;
/** K during placement, and by the rating before the match (futbot's K bands, independent of the rank thresholds). */
export const K_PLACEMENT = 100;
const K_BANDS: readonly { readonly below: number; readonly k: number }[] = [
  { below: 1250, k: 64 },
  { below: 1550, k: 52 },
  { below: 1750, k: 40 },
];
const K_TOP = 32;

export function kFactor(elo: number, isPlacement: boolean): number {
  if (isPlacement) return K_PLACEMENT;
  return K_BANDS.find((band) => elo < band.below)?.k ?? K_TOP;
}

/** The probability of a win by the ratings: 1 / (1 + 10^((opponent − mine) / 400)). */
export function expectedScore(myElo: number, opponentElo: number): number {
  return 1 / (1 + Math.pow(10, (opponentElo - myElo) / ELO_DIVISOR));
}

/** The change before the floor: K × (score − expected), score 1 for a win and 0 for a loss. */
export function eloDelta(myElo: number, opponentElo: number, won: boolean, isPlacement: boolean): number {
  return kFactor(myElo, isPlacement) * ((won ? 1 : 0) - expectedScore(myElo, opponentElo));
}

/** How a partition's unplaced players start and move until their placement matches are played. */
export interface PlacementRules {
  /** The rating of a player's first rating row in the partition; null for rank 0's minimum (the default rating). */
  readonly startElo: number | null;
  /** K of a placement match, by the placement matches played before it (0 to 4). */
  readonly k: (placementBefore: number) => number;
  /** The highest rating placement can reach; null for none. */
  readonly cap: number | null;
}

/** futbot's placement, every game and mode up to Dusk Season 2026: start at the default rating (500), K 100, no cap. */
export const STANDARD_PLACEMENT: PlacementRules = { startElo: null, k: () => K_PLACEMENT, cap: null };

/**
 * Placement from Chill Season 2026 on, in every game and mode (owner: MSC 1v1 on 2026-12-04, SMS, MSBL and 2v2 on
 * 2026-12-05): unranked starts in the middle of the ladder (1000, Gold I) instead of its floor, the first placement
 * match moves the most and each one less (K 200, 175, 150, 125, 100), and placement alone reaches at most 1500
 * (Diamond I), never high Diamond or Master. 5/5 against equal opponents places at Platinum I, 0/5 at Silver I. A
 * player carried over from the season before keeps their ELO and plays their placement from it. Older seasons keep
 * the rules they were rated with.
 */
export const CURRENT_PLACEMENT: PlacementRules = {
  startElo: 1000,
  k: (placementBefore) => 200 - 25 * placementBefore,
  cap: 1500,
};

export const MSC_GAME_ID = 1;
/** Chill Season 2026, the first season whose MSC 1v1 matches are Recharged RANKED matches. */
export const RECHARGED_FIRST_SEASON_ID = 4;
/** Chill Season 2026, the first season that places by CURRENT_PLACEMENT, in every game and mode. */
export const CURRENT_PLACEMENT_FIRST_SEASON_ID = 4;

/** The placement rules of a season: the same in every game and mode. */
export function placementRulesFor(seasonId: number): PlacementRules {
  return seasonId >= CURRENT_PLACEMENT_FIRST_SEASON_ID ? CURRENT_PLACEMENT : STANDARD_PLACEMENT;
}

/** K of a placed player, by the rating before the match. */
export type PlacedK = (elo: number) => number;

/** futbot's K bands (kFactor): SMS and MSBL, and MSC before MSC_PLACED_K_FROM. */
export const STANDARD_PLACED_K: PlacedK = (elo) => kFactor(elo, false);

/**
 * MSC since MSC_PLACED_K_FROM (owner, 2026-12-08): a Recharged RANKED match is a single game, not the queue's best of 3,
 * and there are many a day, so each one moves less: 20 instead of 32 against an equal opponent below 1250, 18 instead
 * of 26 below 1550, 16 instead of 20 below 1750, 12 instead of 16 above.
 */
export const MSC_PLACED_K: PlacedK = (elo) => (elo < 1250 ? 40 : elo < 1550 ? 36 : elo < 1750 ? 32 : 24);
export const MSC_PLACED_K_FROM = new Date("2026-12-08T09:00:00Z");

/**
 * K of a match's placed players, by its game and the time it was rated (RatedMatch.CompletedAtUtc): matches from before
 * a change keep the K they were rated with, also when a rollback replays them.
 */
export function placedKFor(gameId: number, completedAt: Date): PlacedK {
  return gameId === MSC_GAME_ID && completedAt >= MSC_PLACED_K_FROM ? MSC_PLACED_K : STANDARD_PLACED_K;
}

/** The rules one match is rated by: its season's placement and the K of its placed players. */
export interface RatingRules extends PlacementRules {
  readonly placedK: PlacedK;
}

const STANDARD_RULES: RatingRules = { ...STANDARD_PLACEMENT, placedK: STANDARD_PLACED_K };

export function ratingRulesFor(
  partition: { readonly seasonId: number; readonly gameId: number },
  completedAt: Date,
): RatingRules {
  return { ...placementRulesFor(partition.seasonId), placedK: placedKFor(partition.gameId, completedAt) };
}

export interface RankThreshold {
  readonly rankNumber: number;
  readonly minElo: number;
  readonly isActive: boolean;
}

/** The highest active rank above 0 whose minimum the rating reaches, at least rank 1 (futbot's rank rule). */
export function rankForElo(elo: number, thresholds: readonly RankThreshold[]): number {
  return thresholds
    .filter((row) => row.isActive && row.rankNumber > 0 && row.minElo <= elo)
    .reduce((highest, row) => Math.max(highest, row.rankNumber), 1);
}

/** The rating of rank 0 (Unranked): where every player starts and the floor no rating falls below. */
export function defaultRating(thresholds: readonly RankThreshold[]): number {
  const unranked = thresholds.find((row) => row.rankNumber === 0);
  if (!unranked || !Number.isFinite(unranked.minElo)) {
    throw new Error("CompetitiveRankThreshold has no rank 0, so there is no default rating");
  }
  return unranked.minElo;
}

/** A player's season rating as CompetitivePlayerRating keeps it, before the match. */
export interface PlayerRating {
  readonly elo: number;
  readonly rankNumber: number;
  readonly placementPlayed: number;
  readonly placementComplete: boolean;
  readonly peakElo: number;
  readonly peakRankNumber: number;
}

/** Where a partition's new players start: the rules' start, else the default rating. */
export function startRating(rules: PlacementRules, thresholds: readonly RankThreshold[]): number {
  return rules.startElo ?? defaultRating(thresholds);
}

/** A player's rating row as futbot inserts it before their first match of the season. */
export function newPlayerRating(startElo: number): PlayerRating {
  return {
    elo: startElo,
    rankNumber: 0,
    placementPlayed: 0,
    placementComplete: false,
    peakElo: startElo,
    peakRankNumber: 0,
  };
}

/** What one match does to one player's rating: the CompetitiveRatingChange row and the new rating row. */
export interface RatingResult {
  readonly won: boolean;
  readonly eloBefore: number;
  readonly eloAfter: number;
  readonly eloDelta: number;
  readonly rankBefore: number;
  readonly rankAfter: number;
  readonly placementBefore: number;
  readonly placementAfter: number;
  readonly placementCompleteAfter: boolean;
  readonly peakEloAfter: number;
  readonly peakRankAfter: number;
}

/**
 * The placement counter counts a player's rated matches until placement is done and then stays (futbot's
 * nextPlacementPlayed: the TINYINT columns would overflow otherwise); wins and losses keep counting elsewhere.
 */
export function nextPlacementPlayed(placementBefore: number): number {
  return placementBefore < PLACEMENT_MATCHES ? placementBefore + 1 : placementBefore;
}

/**
 * One player's result: opponentElo is the opposing team's average rating before the match (the opponent's
 * rating in 1v1). Placement K applies until placement is complete, so also in the match that completes it; no
 * rating falls below the default rating, and a placement match never lifts a rating above the rules' cap (a rating
 * already above it is not lowered by the cap).
 */
export function ratePlayer(
  rating: PlayerRating,
  opponentElo: number,
  won: boolean,
  thresholds: readonly RankThreshold[],
  rules: RatingRules = STANDARD_RULES,
): RatingResult {
  const floor = defaultRating(thresholds);
  const eloBefore = rating.elo;
  const isPlacement = !rating.placementComplete;
  const k = isPlacement ? rules.k(rating.placementPlayed) : rules.placedK(eloBefore);
  const floored = Math.max(eloBefore + k * ((won ? 1 : 0) - expectedScore(eloBefore, opponentElo)), floor);
  const eloAfter = isPlacement && rules.cap !== null ? Math.min(floored, Math.max(rules.cap, eloBefore)) : floored;
  const placementAfter = nextPlacementPlayed(rating.placementPlayed);
  const placementCompleteAfter = rating.placementComplete || placementAfter >= PLACEMENT_MATCHES;
  const rankAfter = placementCompleteAfter ? rankForElo(eloAfter, thresholds) : 0;
  const newPeak = eloAfter > rating.peakElo;
  return {
    won,
    eloBefore,
    eloAfter,
    eloDelta: eloAfter - eloBefore,
    rankBefore: rating.rankNumber,
    rankAfter,
    placementBefore: rating.placementPlayed,
    placementAfter,
    placementCompleteAfter,
    peakEloAfter: newPeak ? eloAfter : rating.peakElo,
    peakRankAfter: newPeak ? rankAfter : rating.peakRankNumber,
  };
}

/** A player of a match: their team and their rating before it. */
export interface MatchPlayer {
  readonly playerId: number;
  readonly teamNumber: number;
  readonly rating: PlayerRating;
}

/**
 * Every player of a match, in the given order: each against the other team's average rating before the match, all at
 * once (futbot's team averages; a 1v1 team has one player). Throws when a team has nobody.
 */
export function rateTeams(
  players: readonly MatchPlayer[],
  winnerTeamNumber: number,
  thresholds: readonly RankThreshold[],
  rules: RatingRules = STANDARD_RULES,
): RatingResult[] {
  const average = (teamNumber: number): number => {
    const team = players.filter((player) => player.teamNumber === teamNumber);
    if (!team.length) throw new Error(`The match has no team ${String(teamNumber)} players`);
    return team.reduce((sum, player) => sum + player.rating.elo, 0) / team.length;
  };
  const averages = [average(1), average(2)] as const;
  return players.map((player) =>
    ratePlayer(
      player.rating,
      player.teamNumber === 1 ? averages[1] : averages[0],
      player.teamNumber === winnerTeamNumber,
      thresholds,
      rules,
    ),
  );
}

/** Both players of a 1v1 match, each rated against the other's rating before the match. */
export function rateOneVOne(
  first: PlayerRating,
  second: PlayerRating,
  firstWon: boolean,
  thresholds: readonly RankThreshold[],
  rules: RatingRules = STANDARD_RULES,
): readonly [RatingResult, RatingResult] {
  return [
    ratePlayer(first, second.elo, firstWon, thresholds, rules),
    ratePlayer(second, first.elo, !firstWon, thresholds, rules),
  ];
}
