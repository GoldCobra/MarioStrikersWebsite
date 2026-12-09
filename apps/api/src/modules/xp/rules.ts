// The XP rules (docs/adr/0022): what a RANKED match gives each player, as pure decisions. Every number is a field of
// a rules version; a version applies to matches played from its start (played_at), so a change is a new version with
// a start time, never an edit of one in force (the K-band discipline). Owner, 2026-12-09: XP only from RANKED
// matches, winners and losers both rewarded, no XP without a match (the daily bonus rides on the first match of the
// day), the XP day changes at 00:00 UTC (1:00/2:00 in Berlin, as in Splatoon 3), and XP is never taken back.

export interface XpRules {
  readonly version: number;
  /** Matches played from this moment on (played_at, ISO 8601 UTC) follow this version. */
  readonly validFromUtc: string;
  /** For playing the match (to the end, or winning it by the opponent's forfeit). */
  readonly matchXp: number;
  /** For each own goal, counted up to the cap of the winner or the loser. */
  readonly goalXp: number;
  readonly winnerGoalCap: number;
  readonly loserGoalCap: number;
  readonly winXp: number;
  /** The day's first XP-earning matches (day slots 1..n) count `boostFactor` times. */
  readonly boostedSlots: number;
  readonly boostFactor: number;
  /** Added to day slot 1, the day's first XP-earning match. */
  readonly dailyBonus: number;
  /** From this match against the same opponent within the window on, the factor applies. */
  readonly sameOpponentFrom: number;
  readonly sameOpponentWindowMs: number;
  readonly sameOpponentFactor: number;
  /** A report without a duration that ends this soon after the player's previous match counts with the factor. */
  readonly quickMatchMs: number;
  readonly quickMatchFactor: number;
  /** A report with a duration shorter than this gives nobody XP. */
  readonly minDurationSeconds: number;
}

const HOUR_MS = 60 * 60 * 1000;

export const RULES_V1: XpRules = {
  version: 1,
  validFromUtc: "2026-12-01T00:00:00.000Z",
  matchXp: 30,
  goalXp: 10,
  winnerGoalCap: 10,
  loserGoalCap: 9,
  winXp: 50,
  boostedSlots: 3,
  boostFactor: 2,
  dailyBonus: 100,
  sameOpponentFrom: 5,
  sameOpponentWindowMs: 24 * HOUR_MS,
  sameOpponentFactor: 0.5,
  quickMatchMs: 3 * 60 * 1000,
  quickMatchFactor: 0.5,
  minDurationSeconds: 60,
};

/** Every rules version, oldest first. */
export const RULES: readonly XpRules[] = [RULES_V1];

/** The rules version for a match played at `playedAt` (the oldest version for anything before all of them). */
export function rulesFor(playedAt: Date | number, versions: readonly XpRules[] = RULES): XpRules {
  const at = typeof playedAt === "number" ? playedAt : playedAt.getTime();
  let found = versions[0];
  for (const version of versions) {
    if (Date.parse(version.validFromUtc) <= at) found = version;
  }
  if (!found) throw new Error("There are no XP rules.");
  return found;
}

const DAY_MS = 24 * HOUR_MS;

/** The XP day of a moment: its UTC date, "yyyy-mm-dd". */
export function xpDayOf(at: Date | number): string {
  return new Date(typeof at === "number" ? at : at.getTime()).toISOString().slice(0, 10);
}

/** When the XP day of `now` ends: the next 00:00 UTC. */
export function xpDayEndsAt(now: number): Date {
  return new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS);
}

/** One player's side of a counted match. */
export interface MatchFacts {
  readonly won: boolean;
  /** The goals the report gives the player; null when the report has none. */
  readonly goals: number | null;
  /** This player forfeited the match. */
  readonly forfeited: boolean;
  /** The match's length, when the report has it. */
  readonly durationSeconds: number | null;
  /** When the match ended (played_at), ms. */
  readonly playedAt: number;
}

/** What the player's earlier entries say, read under the player's lock. */
export interface MatchHistory {
  /** The XP day's highest day slot taken so far (0: none). */
  readonly slotsUsed: number;
  /** Earlier matches against this opponent that ended within the window before this one. */
  readonly sameOpponentBefore: number;
  /** When the player's latest earlier match ended, ms; null without one. */
  readonly previousAt: number | null;
}

export type ReducedBy = "same_opponent" | "quick_match";
export type NoXpReason = "forfeit" | "too_short";

/** The parts of a match's XP; they add up to the XP. */
export interface MatchParts {
  readonly match: number;
  readonly goals: number;
  readonly win: number;
  /** The doubling of a boosted match; 0 otherwise. */
  readonly boost: number;
  /** What a half-XP rule took: 0 or negative. */
  readonly reduction: number;
  readonly dailyBonus: number;
}

export interface MatchDecision {
  readonly xp: number;
  /** The day slot the match takes (1..boostedSlots); null when it earns nothing or the boosted slots are taken. */
  readonly daySlot: number | null;
  readonly goalsCounted: number;
  /** Null when the match gives no XP. */
  readonly parts: MatchParts | null;
  readonly reducedBy: readonly ReducedBy[];
  readonly reason: NoXpReason | null;
  readonly rulesVersion: number;
}

function nothing(reason: NoXpReason, rules: XpRules): MatchDecision {
  return { xp: 0, daySlot: null, goalsCounted: 0, parts: null, reducedBy: [], reason, rulesVersion: rules.version };
}

/** What one counted RANKED match gives one player. */
export function decideMatchXp(facts: MatchFacts, history: MatchHistory, rules: XpRules): MatchDecision {
  if (facts.forfeited) return nothing("forfeit", rules);
  if (facts.durationSeconds !== null && facts.durationSeconds < rules.minDurationSeconds) {
    return nothing("too_short", rules);
  }
  const cap = facts.won ? rules.winnerGoalCap : rules.loserGoalCap;
  const goalsCounted = Math.max(0, Math.min(facts.goals ?? 0, cap));
  const goals = goalsCounted * rules.goalXp;
  const win = facts.won ? rules.winXp : 0;
  const base = rules.matchXp + goals + win;
  const daySlot = history.slotsUsed < rules.boostedSlots ? history.slotsUsed + 1 : null;
  const boost = daySlot === null ? 0 : base * (rules.boostFactor - 1);
  const reducedBy: ReducedBy[] = [];
  let factor = 1;
  if (history.sameOpponentBefore >= rules.sameOpponentFrom - 1) {
    factor *= rules.sameOpponentFactor;
    reducedBy.push("same_opponent");
  }
  if (
    facts.durationSeconds === null &&
    history.previousAt !== null &&
    facts.playedAt - history.previousAt < rules.quickMatchMs
  ) {
    factor *= rules.quickMatchFactor;
    reducedBy.push("quick_match");
  }
  const matchTotal = Math.floor((base + boost) * factor);
  const dailyBonus = daySlot === 1 ? rules.dailyBonus : 0;
  return {
    xp: matchTotal + dailyBonus,
    daySlot,
    goalsCounted,
    parts: {
      match: rules.matchXp,
      goals,
      win,
      boost,
      reduction: matchTotal - (base + boost),
      dailyBonus,
    },
    reducedBy,
    reason: null,
    rulesVersion: rules.version,
  };
}
