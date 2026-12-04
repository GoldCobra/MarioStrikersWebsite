// Whole History Rating (Rémi Coulom, 2008) for the legacy 1v1 match history in dbo.Match, number for number as futbot
// computed it (its wholeHistoryRating.js, docs/adr/0020), which reproduces the external tool that filled
// dbo.WhrRatingHistory until 2026-07-22:
// - every single game counts (P1Wins / P1Losses), not only the match result;
// - w² = 100 Elo² per day for the Wiener process between two playing days;
// - a player's first day carries one virtual win and one virtual loss against rating 0;
// - ratings are centred on 0 (the UI shows 1000 + RatingWHR) and iterated to convergence.
// Pure and synchronous: the runner calls it in a worker thread (worker.ts). futbot-whr-vectors.json holds futbot's own
// results, and the tests hold this file to them.

export const LN10_OVER_400 = Math.log(10) / 400;
const DIAGONAL_REGULARIZATION = 0.001;
const RATING_DECIMALS = 9;

export const WHR_DEFAULTS = Object.freeze({ w2Elo: 100, priorGames: 1, maxIterations: 10_000, tolerance: 1e-7 });
/** A stored rating closer than this to the computed one is left as it is. */
export const DIFF_TOLERANCE_ELO = 0.0005;

export interface WhrMatch {
  readonly player1: number;
  readonly player2: number;
  readonly p1Wins: number;
  readonly p1Losses: number;
  /** Days since 2000-01-01 (the DAO computes it in SQL). */
  readonly day: number;
}

export interface WhrOptions {
  readonly w2Elo?: number;
  readonly priorGames?: number;
  readonly maxIterations?: number;
  readonly tolerance?: number;
}

export interface RatedDay {
  readonly day: number;
  readonly ratingElo: number;
}

export interface WhrResult {
  readonly players: Map<number, RatedDay[]>;
  readonly iterations: number;
  readonly converged: boolean;
  readonly maxStepElo: number;
  readonly matchCount: number;
  readonly gameCount: number;
}

interface Day {
  readonly day: number;
  r: number;
  wins: number;
  readonly opponents: [Day, number][];
  isFirstDay: boolean;
}

interface Player {
  readonly days: Day[];
  readonly byDay: Map<number, Day>;
}

function roundRating(value: number): number {
  return Number(value.toFixed(RATING_DECIMALS));
}

function toFiniteInteger(value: unknown): number | null {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function buildPlayerDays(matches: readonly WhrMatch[]): {
  players: Map<number, Player>;
  gameCount: number;
  matchCount: number;
} {
  const players = new Map<number, Player>();
  let gameCount = 0;
  let matchCount = 0;
  const getDay = (playerId: number, dayNumber: number): Day => {
    let player = players.get(playerId);
    if (!player) {
      player = { days: [], byDay: new Map() };
      players.set(playerId, player);
    }
    let day = player.byDay.get(dayNumber);
    if (!day) {
      day = { day: dayNumber, r: 0, wins: 0, opponents: [], isFirstDay: false };
      player.byDay.set(dayNumber, day);
      player.days.push(day);
    }
    return day;
  };
  for (const match of matches) {
    const player1 = toFiniteInteger(match.player1);
    const player2 = toFiniteInteger(match.player2);
    const dayNumber = toFiniteInteger(match.day);
    const p1Wins = match.p1Wins;
    const p1Losses = match.p1Losses;
    if (player1 == null || player2 == null || player1 === player2 || dayNumber == null) continue;
    if (!Number.isFinite(p1Wins) || !Number.isFinite(p1Losses) || p1Wins < 0 || p1Losses < 0) continue;
    const games = p1Wins + p1Losses;
    if (games <= 0) continue;
    const day1 = getDay(player1, dayNumber);
    const day2 = getDay(player2, dayNumber);
    day1.wins += p1Wins;
    day2.wins += p1Losses;
    day1.opponents.push([day2, games]);
    day2.opponents.push([day1, games]);
    gameCount += games;
    matchCount += 1;
  }
  for (const player of players.values()) {
    player.days.sort((a, b) => a.day - b.day);
    player.days.forEach((day, index) => {
      day.isFirstDay = index === 0;
    });
  }
  return { players, gameCount, matchCount };
}

/** First and second derivative of one playing day's log-likelihood with respect to its natural rating. */
function dayDerivatives(day: Day, priorGames: number): [number, number] {
  const gamma = Math.exp(day.r);
  let wins = day.wins;
  let firstSum = 0;
  let secondSum = 0;
  for (const [opponentDay, games] of day.opponents) {
    const opponentGamma = Math.exp(opponentDay.r);
    const denominator = gamma + opponentGamma;
    firstSum += games / denominator;
    secondSum += (games * opponentGamma) / (denominator * denominator);
  }
  if (day.isFirstDay && priorGames > 0) {
    wins += priorGames;
    firstSum += (2 * priorGames) / (gamma + 1);
    secondSum += (2 * priorGames) / ((gamma + 1) * (gamma + 1));
  }
  return [wins - gamma * firstSum, -gamma * secondSum];
}

/** An array element the loops below always have; reading past the end is a bug, never a value. */
function valueAt(values: readonly number[], index: number): number {
  const value = values[index];
  if (value === undefined) throw new Error(`WHR: no value at index ${String(index)}`);
  return value;
}

/** One Newton step over all playing days of a player; the Hessian is tridiagonal (Thomas algorithm). */
function updatePlayer(player: Player, w2: number, priorGames: number): number {
  const days = player.days;
  const count = days.length;
  const at = (index: number): Day => {
    const day = days[index];
    if (!day) throw new Error(`WHR: no playing day at index ${String(index)}`);
    return day;
  };
  if (count === 1) {
    const [first, second] = dayDerivatives(at(0), priorGames);
    const step = first / (second - DIAGONAL_REGULARIZATION);
    at(0).r -= step;
    return Math.abs(step);
  }
  const sigma2: number[] = new Array<number>(count - 1);
  for (let index = 0; index < count - 1; index += 1) {
    sigma2[index] = Math.max(1, Math.abs(at(index + 1).day - at(index).day)) * w2;
  }
  const diagonal: number[] = new Array<number>(count);
  const offDiagonal: number[] = new Array<number>(count - 1);
  const gradient: number[] = new Array<number>(count);
  for (let index = 0; index < count; index += 1) {
    const [first, second] = dayDerivatives(at(index), priorGames);
    let prior = 0;
    let priorGradient = 0;
    if (index < count - 1) {
      const s = valueAt(sigma2, index);
      prior -= 1 / s;
      priorGradient -= (at(index).r - at(index + 1).r) / s;
      offDiagonal[index] = 1 / s;
    }
    if (index > 0) {
      const s = valueAt(sigma2, index - 1);
      prior -= 1 / s;
      priorGradient -= (at(index).r - at(index - 1).r) / s;
    }
    diagonal[index] = second + prior - DIAGONAL_REGULARIZATION;
    gradient[index] = first + priorGradient;
  }
  const upper: number[] = new Array<number>(count);
  const solved: number[] = new Array<number>(count);
  upper[0] = valueAt(offDiagonal, 0) / valueAt(diagonal, 0);
  solved[0] = valueAt(gradient, 0) / valueAt(diagonal, 0);
  for (let index = 1; index < count; index += 1) {
    const off = valueAt(offDiagonal, index - 1);
    const denominator = valueAt(diagonal, index) - off * valueAt(upper, index - 1);
    upper[index] = index < count - 1 ? valueAt(offDiagonal, index) / denominator : 0;
    solved[index] = (valueAt(gradient, index) - off * valueAt(solved, index - 1)) / denominator;
  }
  let maxStep = 0;
  let next = 0;
  for (let index = count - 1; index >= 0; index -= 1) {
    const step = index === count - 1 ? valueAt(solved, index) : valueAt(solved, index) - valueAt(upper, index) * next;
    next = step;
    at(index).r -= step;
    maxStep = Math.max(maxStep, Math.abs(step));
  }
  return maxStep;
}

/** The full rating history of every player, from scratch; `matches` in a stable order (MatchDate, Match id). */
export function computeWholeHistoryRatings(matches: readonly WhrMatch[], options: WhrOptions = {}): WhrResult {
  const { w2Elo, priorGames, maxIterations, tolerance } = { ...WHR_DEFAULTS, ...options };
  const w2 = w2Elo * LN10_OVER_400 * LN10_OVER_400;
  const { players, gameCount, matchCount } = buildPlayerDays(matches);
  let iterations = 0;
  let maxStep = players.size ? Number.POSITIVE_INFINITY : 0;
  while (iterations < maxIterations && maxStep > tolerance) {
    maxStep = 0;
    for (const player of players.values()) {
      maxStep = Math.max(maxStep, updatePlayer(player, w2, priorGames));
    }
    iterations += 1;
  }
  const ratings = new Map<number, RatedDay[]>();
  for (const [playerId, player] of players) {
    ratings.set(
      playerId,
      player.days.map((day) => ({ day: day.day, ratingElo: roundRating(day.r / LN10_OVER_400) })),
    );
  }
  return {
    players: ratings,
    iterations,
    converged: maxStep <= tolerance,
    maxStepElo: maxStep / LN10_OVER_400,
    matchCount,
    gameCount,
  };
}

export interface StoredDay {
  readonly playerId: number;
  readonly day: number;
  readonly ratingElo: number;
}

export interface WhrDiff {
  readonly upserts: StoredDay[];
  readonly inserts: number;
  readonly updates: number;
  readonly deletes: { readonly playerId: number; readonly day: number }[];
  readonly ratingUpdates: { readonly playerId: number; readonly ratingElo: number }[];
}

const historyKey = (playerId: number, day: number): string => `${String(playerId)}:${String(day)}`;
const latestRating = (days: readonly RatedDay[]): number => days.at(-1)?.ratingElo ?? 0;

/**
 * The computed history against the stored one. Every stored PlayerStats row ends up with the rating of its player's
 * last playing day, or 0 when the player has no rated 1v1 result in this game.
 */
export function diffWhrState(input: {
  readonly computed: ReadonlyMap<number, readonly RatedDay[]>;
  readonly existingHistory?: readonly StoredDay[];
  readonly existingRatings?: readonly { readonly playerId: number; readonly ratingElo: number }[];
  readonly tolerance?: number;
}): WhrDiff {
  const { computed, existingHistory = [], existingRatings = [], tolerance = DIFF_TOLERANCE_ELO } = input;
  const stored = new Map<string, number>();
  for (const row of existingHistory) stored.set(historyKey(row.playerId, row.day), row.ratingElo);
  const upserts: StoredDay[] = [];
  let inserts = 0;
  let updates = 0;
  const seen = new Set<string>();
  for (const [playerId, days] of computed) {
    for (const { day, ratingElo } of days) {
      const key = historyKey(playerId, day);
      seen.add(key);
      const before = stored.get(key);
      if (before === undefined) {
        upserts.push({ playerId, day, ratingElo });
        inserts += 1;
      } else if (Math.abs(before - ratingElo) > tolerance) {
        upserts.push({ playerId, day, ratingElo });
        updates += 1;
      }
    }
  }
  const deletes = existingHistory
    .filter((row) => !seen.has(historyKey(row.playerId, row.day)))
    .map((row) => ({ playerId: row.playerId, day: row.day }));
  const ratingUpdates: { playerId: number; ratingElo: number }[] = [];
  const storedRatings = new Map(existingRatings.map((row) => [row.playerId, row.ratingElo]));
  for (const [playerId, storedRating] of storedRatings) {
    const target = latestRating(computed.get(playerId) ?? []);
    if (!Number.isFinite(storedRating) || Math.abs(storedRating - target) > tolerance) {
      ratingUpdates.push({ playerId, ratingElo: target });
    }
  }
  for (const [playerId, days] of computed) {
    if (!storedRatings.has(playerId)) ratingUpdates.push({ playerId, ratingElo: latestRating(days) });
  }
  return { upserts, inserts, updates, deletes, ratingUpdates };
}

export function hasWhrChanges(diff: WhrDiff): boolean {
  return diff.upserts.length > 0 || diff.deletes.length > 0 || diff.ratingUpdates.length > 0;
}

/** The full target state of a rebuild: every history row, and a rating for every stored or computed player. */
export function buildRebuildState(input: {
  readonly computed: ReadonlyMap<number, readonly RatedDay[]>;
  readonly existingRatings?: readonly { readonly playerId: number; readonly ratingElo: number }[];
}): { history: StoredDay[]; ratings: { playerId: number; ratingElo: number }[] } {
  const history: StoredDay[] = [];
  for (const [playerId, days] of input.computed) {
    for (const { day, ratingElo } of days) history.push({ playerId, day, ratingElo });
  }
  const ratings = new Map<number, number>();
  for (const row of input.existingRatings ?? []) ratings.set(row.playerId, 0);
  for (const [playerId, days] of input.computed) ratings.set(playerId, latestRating(days));
  return { history, ratings: [...ratings].map(([playerId, ratingElo]) => ({ playerId, ratingElo })) };
}
