// The Recharged API's rules and answers (docs/adr/0016, 0019, 0021, docs/recharged-api.md), without database code: the
// fixtures use them too. A player's title, MSC 1v1 rating and season reward level of the active season, the titles they
// may pick in Recharged and the pick, the titles of shame Recharged's moderators force on players (titles/shame.ts), the
// rank ladder, and match reports: checked, stored once per match id, and rated in the same request
// (competitive/repository.ts), so the answer carries both players' new standings and Recharged shows the new ELO when
// the match ends. A report that cannot be rated yet (its season is not activated, a player has no profile, a lock futbot
// holds) stays pending and is rated as soon as it can be (rater.ts).

import { SEASON_REWARD_LEVEL_BY_ORDER } from "@ms/shared/ranks";
import { HttpError, badRequest } from "../../http/errors.ts";
import {
  CURRENT_PLACEMENT_FIRST_SEASON_ID,
  MSC_GAME_ID,
  PLACEMENT_MATCHES,
  placedKFor,
  placementRulesFor,
  rateOneVOne,
  startRating,
  type PlacementRules,
  type PlayerRating,
  type RankThreshold,
} from "../competitive/rating.ts";
import type { RatingAttempt } from "../competitive/repository.ts";
import { shownRewardLevel, type RewardCounts } from "../competitive/rewards.ts";
import { pickedTitleCode, titleLook, titleText, type CatalogTitle } from "../titles/availability.ts";
import { shameTitles as shameTitlesOf, type ShameTitle } from "../titles/shame.ts";
import { toMatchXpResponse, type MatchXpView } from "../xp/service.ts";
/** 1 to 64 characters, compared exactly (the column's collation is binary). */
export const MATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const DISCORD_ID = /^\d{15,20}$/;
/** A title code as dbo.PlayerTitle keeps it: lower-case letters, digits and "-". */
export const TITLE_CODE = /^[a-z0-9-]{1,64}$/;
const PLAYED_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const MAX_SCORE = 99;
const MAX_GOALS = 99;
/** A match's length from kick-off to the end, in whole seconds (two hours at most). */
export const MAX_DURATION_SECONDS = 7200;
/** The WFC server's name for the RANKED rules a match used. */
export const RULESET = /^[A-Za-z0-9._:-]{1,64}$/;
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A title of shame's deadline lies at most this far ahead. */
export const MAX_SHAME_DAYS = 366;
/** A moderator's reason, in UTF-16 code units as dbo.PlayerShameTitle.Reason (NVARCHAR(200)) counts them. */
export const MAX_SHAME_REASON_LENGTH = 200;

export type ReportStatus = "pending" | "rated" | "rejected";

export interface RechargedSeason {
  readonly id: number;
  readonly name: string;
  readonly endsAt: Date | null;
}

export interface RechargedRating {
  readonly elo: number;
  readonly rankNumber: number;
  readonly rankName: string;
  readonly placementPlayed: number;
  readonly placementComplete: boolean;
  readonly wins: number;
  readonly losses: number;
  /** The season reward progress in MSC 1v1; absent or null until the player is placed. */
  readonly reward?: RewardCounts | null;
}

/** A player with the MSC 1v1 rating of the active season, as the store reads them. */
export interface RechargedPlayerRecord {
  readonly playerId: number;
  readonly name: string;
  readonly hideStats: boolean;
  /** The active season; null between two seasons. */
  readonly season: RechargedSeason | null;
  /** Null until the player's first rated MSC 1v1 match of the season. */
  readonly rating: RechargedRating | null;
  /** Rank 0 of the ladder: what a player without a rating has. Null only if the ladder lacks it. */
  readonly unranked: { readonly elo: number; readonly name: string } | null;
  /**
   * The title the player shows in Recharged: a title of shame a moderator forced on them (titles/shame.ts), else their
   * Recharged title (dbo.PlayerRechargedTitle) while they can still select it (titles/availability.ts); null for none.
   */
  readonly title: CatalogTitle | null;
  /** Until when a title of shame keeps the player from changing their title; absent or null when they can. */
  readonly titleLockedUntil?: Date | null;
}

/** The titles a player may pick in Recharged, and the one they show there. */
export interface RechargedTitleChoice {
  readonly playerId: number;
  /** The titles they can select that Recharged shows (rechargedTitles), in the website's list order. */
  readonly titles: readonly CatalogTitle[];
  /** The title they show in Recharged: one of `titles`, or a title of shame (in no list); null for none. */
  readonly selected: CatalogTitle | null;
  /** Until when a title of shame keeps them from picking; absent or null when they can. */
  readonly lockedUntil?: Date | null;
}

/**
 * How a pick in Recharged ended: written, already held, refused (not one of the player's titles), locked (a title of
 * shame's deadline is ahead), or no player.
 */
export type TitleSelection = "selected" | "unchanged" | "unavailable" | "locked" | "no-player";

/** A moderator's change of a player's title of shame (PUT /players/{discord_id}/shame-title). */
export interface ShameTitleChange {
  /** The title of shame's code; "" lifts the player's title of shame. */
  readonly code: string;
  /** Until when the player cannot change their title, in whole seconds; null when lifting. */
  readonly lockedUntil: Date | null;
  /** The moderator's Discord id, for the log. */
  readonly moderatorDiscordId: string;
  /** Why, for the moderators; null for none. */
  readonly reason: string | null;
}

/** A player's title of shame as the store holds it, for decideShameTitle. */
export interface HeldShameTitle {
  readonly titleId: number;
  readonly lockedUntil: Date;
  readonly reason: string | null;
}

/** A player who shows a title of shame, as GET /shame-titles lists them. */
export interface ShameTitleHolder {
  readonly discordId: string;
  readonly playerId: number;
  readonly name: string;
  readonly title: CatalogTitle;
  readonly lockedUntil: Date;
  /** The deadline is still ahead: the player cannot change their title. */
  readonly locked: boolean;
  readonly reason: string | null;
  readonly moderatorDiscordId: string;
  /** When the moderator set it (or last changed it). */
  readonly assignedAt: Date;
}

/** The titles of shame a moderator can force, and the players who show one, newest first. */
export interface ShameTitleList {
  readonly titles: readonly CatalogTitle[];
  readonly players: readonly ShameTitleHolder[];
}

/**
 * How a moderator's change ended: set (new, replaced, or a new deadline or reason), lifted, already so, refused (no
 * title of shame), or no player.
 */
export type ShameTitleOutcome = "set" | "lifted" | "unchanged" | "unavailable" | "no-player";

export interface RankRecord {
  readonly rankNumber: number;
  readonly name: string;
  readonly tier: string;
  readonly minElo: number;
}

/** The active ranks, rank 0 (Unranked) first, and the active season's id (null between two seasons). */
export interface RankList {
  readonly ranks: readonly RankRecord[];
  readonly seasonId: number | null;
}

export interface MatchSide {
  readonly discordId: string;
  /** Games won (RANKED is one game: 1 and 0). */
  readonly score: number;
  /** Goals scored in the match, when the report sends them (they make a 10-0 a sweep); null otherwise. */
  readonly goals: number | null;
}

export interface MatchReport {
  readonly matchId: string;
  /** Whole seconds, as stored. */
  readonly playedAt: Date;
  readonly player1: MatchSide;
  readonly player2: MatchSide;
  /** The player who gave up or left (1 or 2), always the loser; null when the match was played to the end. */
  readonly forfeit: 1 | 2 | null;
  /** The match's length, when the report sends it. */
  readonly durationSeconds: number | null;
  /** The RANKED rules the match used, when the report sends them. */
  readonly ruleset: string | null;
}

export interface StoredMatchReport extends MatchReport {
  /** ExternalMatchReport.Id; never sent. */
  readonly id: number;
  readonly status: ReportStatus;
  readonly receivedAt: Date;
  readonly processedAt: Date | null;
  /** Why a rejected report does not count (season_closed or player_not_found); null unless rejected. */
  readonly rejectReason: string | null;
  /** The rated match of a rated report (RatedMatch.Id); never sent. */
  readonly ratedMatchId: number | null;
}

/** A rated match's effect on one player's MSC 1v1 ELO (CompetitiveRatingChange). */
export interface RatingChange {
  readonly eloBefore: number;
  readonly eloAfter: number;
}

/** One side of a rated report: the player as GET /players reads them now, and what the match changed. */
export interface MatchStanding {
  readonly discordId: string;
  /** Null when no player is linked to the Discord account (any more). */
  readonly record: RechargedPlayerRecord | null;
  /** Null when the match no longer counts for the player (staff rolled it back). */
  readonly change: RatingChange | null;
}

export interface MatchStandings {
  readonly player1: MatchStanding;
  readonly player2: MatchStanding;
}

export interface RechargedStore {
  /** Null when no player is linked to the Discord account. */
  findPlayer(discordId: string): Promise<RechargedPlayerRecord | null>;
  /** The titles the player may pick in Recharged; null when no player is linked to the Discord account. */
  findTitles(discordId: string): Promise<RechargedTitleChoice | null>;
  /**
   * Picks the player's title in Recharged (code "" for none) in one transaction, decided by decideTitlePick: the
   * title, or none, becomes their title on the website as well (dbo.PlayerActiveTitle), ends a title of shame whose
   * deadline has passed, and the pick is logged.
   */
  selectTitle(discordId: string, code: string): Promise<TitleSelection>;
  /** The titles of shame a moderator can force, and every player who shows one. */
  listShameTitles(): Promise<ShameTitleList>;
  /**
   * A moderator forces, changes or lifts (code "") a player's title of shame in one transaction, decided by
   * decideShameTitle and logged; the player's own titles stay as they are underneath.
   */
  setShameTitle(discordId: string, change: ShameTitleChange): Promise<ShameTitleOutcome>;
  /** The active ranks, rank 0 (Unranked) first, and the active season. */
  listRanks(): Promise<RankList>;
  /** Stores the report as pending unless its match id is taken; answers with the stored report either way. */
  saveReport(report: MatchReport): Promise<{ created: boolean; report: StoredMatchReport }>;
  findReport(matchId: string): Promise<StoredMatchReport | null>;
  /**
   * Rates a pending report in one transaction (competitive/repository.ts), or says why it waits; rejects the ones
   * that can never count. Throws when the database or a lock futbot holds says no, leaving the report pending.
   */
  rateReport(reportId: number): Promise<RatingAttempt>;
  /** The ids of the reports still pending, oldest match first. */
  pendingReportIds(): Promise<number[]>;
  /** Both players of a rated report: as GET /players reads them now, with the match's rating changes. */
  findStandings(report: StoredMatchReport): Promise<MatchStandings>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The instant of an ISO 8601 time with seconds and an offset, or NaN. Strict where Date.parse is not: it would read
 * 2026-02-30 as 2 March and 24:00 as the next day.
 */
function parseIsoTime(value: unknown): number {
  const match = typeof value === "string" ? PLAYED_AT.exec(value) : null;
  if (!match) return Number.NaN;
  const part = (index: number): number => Number(match[index] ?? "0");
  const year = part(1);
  const month = part(2);
  const day = part(3);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const offsetMinutes = (match[8] === "-" ? -1 : 1) * (part(9) * 60 + part(10));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return Number.NaN;
  if (part(4) > 23 || part(5) > 59 || part(6) > 59 || part(9) > 23 || part(10) > 59) return Number.NaN;
  const millis = Number((match[7] ?? "").padEnd(3, "0"));
  return Date.UTC(year, month - 1, day, part(4), part(5), part(6), millis) - offsetMinutes * 60_000;
}

function parsePlayedAt(value: unknown, now: number): Date {
  const time = parseIsoTime(value);
  if (!Number.isFinite(time)) {
    throw badRequest("played_at must be an ISO 8601 time with its offset, e.g. 2026-11-27T18:04:11Z.");
  }
  if (time > now + FUTURE_TOLERANCE_MS) throw badRequest("played_at lies in the future.");
  if (time < now - MAX_AGE_DAYS * DAY_MS) throw badRequest(`played_at is more than ${String(MAX_AGE_DAYS)} days ago.`);
  return new Date(Math.floor(time / 1000) * 1000);
}

function parseSide(value: unknown, field: "player1" | "player2"): MatchSide {
  const side = isRecord(value) ? value : {};
  const discordId = side.discord_id;
  if (typeof discordId !== "string" || !DISCORD_ID.test(discordId)) {
    throw badRequest(`${field}.discord_id must be a Discord user id: 15 to 20 digits, sent as a string.`);
  }
  const score = side.score;
  if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > MAX_SCORE) {
    throw badRequest(`${field}.score must be a whole number from 0 to ${String(MAX_SCORE)}.`);
  }
  const goals = side.goals;
  if (goals === undefined || goals === null) return { discordId, score, goals: null };
  if (typeof goals !== "number" || !Number.isInteger(goals) || goals < 0 || goals > MAX_GOALS) {
    throw badRequest(`${field}.goals must be a whole number from 0 to ${String(MAX_GOALS)}.`);
  }
  return { discordId, score, goals };
}

/** A report from the request body, checked; `now` limits played_at (at most 5 minutes ahead, 30 days back). */
export function parseMatchReport(body: unknown, now: number): MatchReport {
  if (!isRecord(body)) throw badRequest("Send the report as a JSON object.");
  const matchId = body.match_id;
  if (typeof matchId !== "string" || !MATCH_ID.test(matchId)) {
    throw badRequest("match_id must be 1 to 64 letters, digits or . _ : -, starting with a letter or digit.");
  }
  const playedAt = parsePlayedAt(body.played_at, now);
  const player1 = parseSide(body.player1, "player1");
  const player2 = parseSide(body.player2, "player2");
  if (player1.discordId === player2.discordId) throw badRequest("player1 and player2 must be different players.");
  if (player1.score === player2.score) throw badRequest("A rated match has a winner: the scores must differ.");
  if ((player1.goals === null) !== (player2.goals === null)) {
    throw badRequest("Send goals for both players or for neither.");
  }
  const forfeit = parseForfeit(body.forfeit, player1, player2);
  // In a match of one game played to the end the game's winner scored more goals; a forfeit keeps the real goals.
  if (forfeit === null && player1.goals !== null && player2.goals !== null && player1.score + player2.score === 1) {
    const firstWon = player1.score > player2.score;
    if (firstWon ? player1.goals <= player2.goals : player2.goals <= player1.goals) {
      throw badRequest("The winner of a one-game match must have scored more goals.");
    }
  }
  return {
    matchId,
    playedAt,
    player1,
    player2,
    forfeit,
    durationSeconds: parseDuration(body.duration_seconds),
    ruleset: parseRuleset(body.ruleset),
  };
}

/** Who forfeited: "player1" or "player2", always the loser; absent or null when the match was played to the end. */
function parseForfeit(value: unknown, player1: MatchSide, player2: MatchSide): 1 | 2 | null {
  if (value === undefined || value === null) return null;
  if (value !== "player1" && value !== "player2") throw badRequest('forfeit must be "player1" or "player2".');
  const side = value === "player1" ? 1 : 2;
  const [own, other] = side === 1 ? [player1, player2] : [player2, player1];
  if (own.score >= other.score) throw badRequest("forfeit must name the player who lost the match.");
  return side;
}

/**
 * The match's length, or null. duration_seconds and ruleset serve XP only (docs/adr/0022), so a malformed one never
 * costs a rating: it is left out (null in the report), and ignoredXpFields names it for the log.
 */
function parseDuration(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DURATION_SECONDS
    ? value
    : null;
}

function parseRuleset(value: unknown): string | null {
  return typeof value === "string" && RULESET.test(value) ? value : null;
}

/** The XP-only fields a report sent in a form that was left out (null), for a warning in the log. */
export function ignoredXpFields(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const sent = (name: string): boolean => body[name] !== undefined && body[name] !== null;
  return [
    ...(sent("duration_seconds") && parseDuration(body.duration_seconds) === null ? ["duration_seconds"] : []),
    ...(sent("ruleset") && parseRuleset(body.ruleset) === null ? ["ruleset"] : []),
  ];
}

function sameReport(stored: MatchReport, sent: MatchReport): boolean {
  return (
    stored.playedAt.getTime() === sent.playedAt.getTime() &&
    stored.player1.discordId === sent.player1.discordId &&
    stored.player1.score === sent.player1.score &&
    stored.player2.discordId === sent.player2.discordId &&
    stored.player2.score === sent.player2.score &&
    stored.player1.goals === sent.player1.goals &&
    stored.player2.goals === sent.player2.goals &&
    // Who forfeited is part of the result; the duration and the ruleset stay as the first delivery sent them. A report
    // stored without one (before the field existed, 2026-12-09) keeps that when a repeat names one.
    (stored.forfeit === null || stored.forfeit === sent.forfeit)
  );
}

/**
 * Checks and stores a report. Sending the same report again changes nothing and answers with the stored one
 * (created: false), so a delivery can be repeated safely; the same match id with other values is refused (409).
 */
export async function submitMatchReport(
  store: RechargedStore,
  body: unknown,
  now: number,
): Promise<{ created: boolean; report: StoredMatchReport }> {
  const report = parseMatchReport(body, now);
  const saved = await store.saveReport(report);
  if (!saved.created && !sameReport(saved.report, report)) {
    throw new HttpError(409, "MATCH_ID_CONFLICT", "This match_id was already reported with other values.");
  }
  return saved;
}

function toIso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

/**
 * A season's placement rules, as the rating applies them (competitive/rating.ts); between two seasons the next one's,
 * a season of the current placement.
 */
function mscPlacementRules(seasonId: number | null): PlacementRules {
  return placementRulesFor(seasonId ?? CURRENT_PLACEMENT_FIRST_SEASON_ID);
}

/** Where a new MSC 1v1 player starts in the season: its placement start, else rank 0's minimum. */
function startEloIn(seasonId: number | null, unrankedElo: number): number {
  return mscPlacementRules(seasonId).startElo ?? unrankedElo;
}

/** A player without a rating this season stands where every new MSC 1v1 player starts: unranked, nothing played. */
function newPlayerRating(seasonId: number, unranked: RechargedPlayerRecord["unranked"]): RechargedRating {
  if (!unranked) throw new Error("CompetitiveRankThreshold has no active rank 0; a new player has no ELO.");
  return {
    elo: startEloIn(seasonId, unranked.elo),
    rankNumber: 0,
    rankName: unranked.name,
    placementPlayed: 0,
    placementComplete: false,
    wins: 0,
    losses: 0,
  };
}

/** The profile's placement rule (players/mappers.ts, normalizePlacementProgress), so both show the same. */
function placementOf(rating: RechargedRating): { played: number; required: number; complete: boolean } {
  const played = Math.min(PLACEMENT_MATCHES, Math.max(rating.placementPlayed, rating.wins + rating.losses));
  const complete = rating.placementComplete || rating.placementPlayed >= PLACEMENT_MATCHES || rating.rankNumber > 0;
  return { played, required: PLACEMENT_MATCHES, complete };
}

/** The season reward level as the website's MSC card shows it (competitive/rewards.ts); 0 (Unranked) in placement. */
function rewardLevelOf(rating: RechargedRating): { number: number; name: string; wins: number; required: number } {
  const { order, wins, requiredWins } = shownRewardLevel(rating.reward ?? null, placementOf(rating).complete);
  return { number: order, name: SEASON_REWARD_LEVEL_BY_ORDER[order]?.name ?? "", wins, required: requiredWins };
}

function ratingResponse(season: RechargedSeason, record: RechargedPlayerRecord): Record<string, unknown> {
  const rating = record.rating ?? newPlayerRating(season.id, record.unranked);
  return {
    season: { id: season.id, name: season.name, ends_at: toIso(season.endsAt) },
    elo: Math.round(rating.elo),
    rank: { number: rating.rankNumber, name: rating.rankName },
    placement: placementOf(rating),
    season_reward_level: rewardLevelOf(rating),
    wins: rating.wins,
    losses: rating.losses,
  };
}

/**
 * The title, if Recharged shows it: one without a game or an MSC title; null otherwise. SMS and MSBL titles are never
 * sent or picked there; they show only on the website and on Discord (owner, 2026-11-10 and 2026-11-29).
 */
export function rechargedTitle(title: CatalogTitle | null): CatalogTitle | null {
  return title && (title.gameCode === "" || title.gameCode === "MSC") ? title : null;
}

/**
 * Whether a title change on the website (a code, "" for none; null: no change) is Recharged's as well: a title
 * Recharged shows, or none. An SMS or MSBL title leaves the player's Recharged title as it is (owner, 2026-11-29).
 */
export function changesRechargedTitle(catalog: readonly CatalogTitle[], title: string | null): boolean {
  if (title === null) return false;
  return title === "" || rechargedTitle(catalog.find((entry) => entry.code === title) ?? null) !== null;
}

/** The titles a player may pick in Recharged: of the titles they can select (`available`), those Recharged shows. */
export function rechargedTitles(available: readonly CatalogTitle[]): CatalogTitle[] {
  return available.filter((title) => rechargedTitle(title) !== null);
}

/**
 * A player's Recharged titles and the title they show there (`selected`: the Recharged slot's, as selectedTitle gives
 * it, null for none): a title of shame shows in place of it and keeps them from picking until its deadline.
 */
export function rechargedTitleChoice(
  playerId: number,
  available: readonly CatalogTitle[],
  selected: CatalogTitle | null,
  shame: ShameTitle | null = null,
): RechargedTitleChoice {
  const titles = rechargedTitles(available);
  if (shame) return { playerId, titles, selected: shame.title, lockedUntil: shame.locked ? shame.lockedUntil : null };
  return { playerId, titles, selected: rechargedTitle(selected), lockedUntil: null };
}

/**
 * What a pick does: nothing (refused, locked, or both hold it already), or `title` for both (null clears both), which
 * also ends a title of shame.
 */
export type TitlePick =
  | { readonly kind: "unavailable" | "unchanged" | "locked" }
  | { readonly kind: "write"; readonly title: CatalogTitle | null };

/**
 * A pick in Recharged (code "" for none), decided on the player's Recharged titles, the title ids the website and
 * Recharged hold now (null for none) and a title of shame: until its deadline nothing can be picked (docs/adr/0021); a
 * code not among the titles is refused; a pick both already hold changes nothing, so repeating it neither logs nor
 * counts as activity, unless it ends a title of shame whose deadline has passed; anything else sets both, as a title
 * picked in Recharged is the player's title everywhere (owner, 2026-11-29).
 */
export function decideTitlePick(
  titles: readonly CatalogTitle[],
  code: string,
  held: {
    readonly website: number | null;
    readonly recharged: number | null;
    readonly shame?: { readonly locked: boolean } | null;
  },
): TitlePick {
  if (held.shame?.locked) return { kind: "locked" };
  const picked = pickedTitleCode(titles, code);
  const title = picked === "" ? null : titles.find((entry) => entry.code === picked);
  if (title === undefined) return { kind: "unavailable" };
  const id = title?.id ?? null;
  if (held.shame) return { kind: "write", title };
  return held.website === id && held.recharged === id ? { kind: "unchanged" } : { kind: "write", title };
}

/**
 * A moderator's change from the request body, checked; `now` limits locked_until (ahead of it, at most MAX_SHAME_DAYS).
 * The reason is trimmed; "" counts as none.
 */
export function parseShameTitleChange(body: unknown, now: number): ShameTitleChange {
  if (!isRecord(body)) throw badRequest("Send the title of shame as a JSON object.");
  const code = body.title;
  if (typeof code !== "string" || !(code === "" || TITLE_CODE.test(code))) {
    throw badRequest('title must be the code of a title of shame, or "" to lift it.');
  }
  const moderatorDiscordId = body.moderator_discord_id;
  if (typeof moderatorDiscordId !== "string" || !DISCORD_ID.test(moderatorDiscordId)) {
    throw badRequest(
      "moderator_discord_id must be the moderator's Discord user id: 15 to 20 digits, sent as a string.",
    );
  }
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== "string") {
    throw badRequest("reason must be text.");
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length > MAX_SHAME_REASON_LENGTH) {
    throw badRequest(`reason must be at most ${String(MAX_SHAME_REASON_LENGTH)} characters.`);
  }
  if (code === "") return { code, lockedUntil: null, moderatorDiscordId, reason: reason || null };
  const time = parseIsoTime(body.locked_until);
  if (!Number.isFinite(time)) {
    throw badRequest("locked_until must be an ISO 8601 time with its offset, e.g. 2026-12-20T18:00:00Z.");
  }
  if (time <= now) throw badRequest("locked_until must lie in the future.");
  if (time > now + MAX_SHAME_DAYS * DAY_MS) {
    throw badRequest(`locked_until must lie at most ${String(MAX_SHAME_DAYS)} days ahead.`);
  }
  const lockedUntil = new Date(Math.floor(time / 1000) * 1000);
  return { code, lockedUntil, moderatorDiscordId, reason: reason || null };
}

/** What a moderator's change does: nothing (refused, or already so), lift the title of shame, or set it. */
export type ShameTitleDecision =
  | { readonly kind: "unavailable" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "lift" }
  | { readonly kind: "set"; readonly title: CatalogTitle; readonly lockedUntil: Date };

/**
 * A moderator's change, decided on the titles of shame (shameTitles) and the player's title of shame now (null for
 * none): a code that is no title of shame is refused; the same title, deadline and reason again changes nothing;
 * lifting needs a title of shame to lift.
 */
export function decideShameTitle(
  titles: readonly CatalogTitle[],
  change: ShameTitleChange,
  held: HeldShameTitle | null,
): ShameTitleDecision {
  if (change.code === "") return held ? { kind: "lift" } : { kind: "unchanged" };
  const title = titles.find((entry) => entry.code === change.code);
  if (!title || !change.lockedUntil) return { kind: "unavailable" };
  const same =
    held !== null &&
    held.titleId === title.id &&
    held.lockedUntil.getTime() === change.lockedUntil.getTime() &&
    held.reason === change.reason;
  return same ? { kind: "unchanged" } : { kind: "set", title, lockedUntil: change.lockedUntil };
}

/** The title of a pick ({ "title": "<code>" }, "" for none); null when it is missing or no title code. */
export function titleCodeOf(body: unknown): string | null {
  const title = (body as { title?: unknown } | null)?.title;
  return typeof title === "string" && (title === "" || TITLE_CODE.test(title)) ? title : null;
}

/** A title as the title lists send it: its code, its text as GET /players sends it, and its look. */
function titleEntry(title: CatalogTitle): Record<string, unknown> {
  return { code: title.code, title: titleText(title.name), title_style: titleLook(title) };
}

/**
 * The titles as GET /players/:discordId/titles answers: each as GET /players would send it, the shown one, and until
 * when a title of shame keeps the player from picking.
 */
export function toTitlesResponse(choice: RechargedTitleChoice): Record<string, unknown> {
  return {
    selected: choice.selected?.code ?? "",
    locked_until: toIso(choice.lockedUntil ?? null),
    titles: choice.titles.map(titleEntry),
  };
}

/** GET /shame-titles: the titles of shame, and the players who show one with the moderator's data. */
export function toShameTitlesResponse(list: ShameTitleList): Record<string, unknown> {
  return {
    titles: list.titles.map(titleEntry),
    players: list.players.map((holder) => ({
      discord_id: holder.discordId,
      player_id: holder.playerId,
      name: holder.name,
      ...titleEntry(holder.title),
      locked_until: holder.lockedUntil.toISOString(),
      locked: holder.locked,
      reason: holder.reason,
      moderator_discord_id: holder.moderatorDiscordId,
      assigned_at: holder.assignedAt.toISOString(),
    })),
  };
}

/**
 * A player with their title in Recharged as the website's profile sends a title (title_style is its look, the colour
 * and glow), "" for none, until when a title of shame keeps them from changing it, and their rating of the active
 * season if `withRating`.
 */
function playerObject(discordId: string, record: RechargedPlayerRecord, withRating: boolean): Record<string, unknown> {
  const title = rechargedTitle(record.title);
  return {
    discord_id: discordId,
    player_id: record.playerId,
    name: record.name,
    title: title ? titleText(title.name) : "",
    title_style: title ? titleLook(title) : "",
    title_locked_until: toIso(record.titleLockedUntil ?? null),
    stats_hidden: record.hideStats,
    msc_1v1: withRating && record.season ? ratingResponse(record.season, record) : null,
  };
}

/**
 * A player as GET /players/:discordId answers. The rating of a player who hides their statistics comes too, marked by
 * stats_hidden: Recharged's server counts with it (RANKED by skill, the opponents' average ELO of a Ranked Rush) and
 * shows it to nobody (docs/adr/0016).
 */
export function toPlayerResponse(discordId: string, record: RechargedPlayerRecord): Record<string, unknown> {
  return { player: playerObject(discordId, record, true) };
}

/**
 * One side of a rated report: the player as GET /players sends them now, and the match's ELO change as the whole
 * numbers shown (elo_change is the difference of the rounded values). Standings are public (Recharged may show them to
 * both players), so hidden statistics stay out of them: msc_1v1, elo_before and elo_change are null then.
 */
function standingResponse(standing: MatchStanding): Record<string, unknown> | null {
  const { record, change } = standing;
  if (!record) return null;
  const shown = change !== null && !record.hideStats;
  return {
    player: playerObject(standing.discordId, record, !record.hideStats),
    elo_before: shown ? Math.round(change.eloBefore) : null,
    elo_change: shown ? Math.round(change.eloAfter) - Math.round(change.eloBefore) : null,
  };
}

/** Both sides' XP of a rated report, in the order of the standings. */
export interface MatchXp {
  readonly player1: MatchXpView | null;
  readonly player2: MatchXpView | null;
}

/**
 * A report as POST and GET /matches answer it: the report, both players' standings once it is rated, and beside them
 * each player's XP (docs/adr/0022). The XP stays out of `standings`, which are public (Recharged may show them to both
 * players): `xp.player1` is only player 1's to see, `xp.player2` only player 2's. `xp` is null until the report is
 * rated (or while its XP could not be read); a side is null while XP is not shown to that player. Hidden statistics do
 * not hide XP: it is the player's own.
 */
export function toMatchResponse(
  report: StoredMatchReport,
  standings: MatchStandings | null,
  xp: MatchXp | null = null,
): Record<string, unknown> {
  const rated = report.status === "rated" && standings !== null;
  return {
    report: toReportResponse(report),
    standings: rated
      ? { player1: standingResponse(standings.player1), player2: standingResponse(standings.player2) }
      : null,
    xp:
      rated && xp
        ? {
            player1: xp.player1 ? toMatchXpResponse(xp.player1) : null,
            player2: xp.player2 ? toMatchXpResponse(xp.player2) : null,
          }
        : null,
  };
}

export function toRanksResponse({ ranks, seasonId }: RankList): Record<string, unknown> {
  const unranked = ranks.find((rank) => rank.rankNumber === 0);
  if (!unranked) throw new Error("CompetitiveRankThreshold has no active rank 0.");
  return {
    default_elo: startEloIn(seasonId, unranked.minElo),
    placement_matches: PLACEMENT_MATCHES,
    ranks: ranks.map((rank) => ({ number: rank.rankNumber, name: rank.name, tier: rank.tier, min_elo: rank.minElo })),
  };
}

export function toReportResponse(report: StoredMatchReport): Record<string, unknown> {
  return {
    match_id: report.matchId,
    // Every report is a live key's since the test keys went (2026-11-28); v1 keeps the field for its clients.
    environment: "live",
    status: report.status,
    played_at: report.playedAt.toISOString(),
    received_at: report.receivedAt.toISOString(),
    processed_at: toIso(report.processedAt),
    reject_reason: report.status === "rejected" ? report.rejectReason : null,
    player1: { discord_id: report.player1.discordId, score: report.player1.score, goals: report.player1.goals },
    player2: { discord_id: report.player2.discordId, score: report.player2.score, goals: report.player2.goals },
    forfeit: report.forfeit === null ? null : `player${String(report.forfeit)}`,
    duration_seconds: report.durationSeconds,
    ruleset: report.ruleset,
  };
}

/**
 * What the memory store's rating does with a report: rated with both players' rating changes (the default computes
 * them by the competitive rules from the players' ratings), rejected, or waiting. A test can decide, or throw.
 */
export type MemoryRating =
  | { readonly status: "rated"; readonly changes: { readonly player1: RatingChange; readonly player2: RatingChange } }
  | { readonly status: "rejected"; readonly reason: "season_closed" | "player_not_found" }
  | { readonly status: "waiting"; readonly reason: "season_not_active_yet" | "profile_missing" };

function memoryPlayerRating(record: RechargedPlayerRecord | null, start: number): PlayerRating {
  const rating = record?.rating;
  if (!rating) {
    return {
      elo: start,
      rankNumber: 0,
      placementPlayed: 0,
      placementComplete: false,
      peakElo: start,
      peakRankNumber: 0,
    };
  }
  return {
    elo: rating.elo,
    rankNumber: rating.rankNumber,
    placementPlayed: rating.placementPlayed,
    placementComplete: rating.placementComplete,
    peakElo: rating.elo,
    peakRankNumber: rating.rankNumber,
  };
}

/** A title of shame as the memory store keeps it. */
export interface MemoryShameTitle {
  readonly title: CatalogTitle;
  readonly lockedUntil: Date;
  readonly reason: string | null;
  readonly moderatorDiscordId: string;
  readonly assignedAt: Date;
}

/**
 * The store of local development and tests: reports, picks and titles of shame in memory, players, their selectable
 * titles, ranks and the active season given. A pick holds one title for the website and Recharged alike. A report is
 * rated by the competitive rules of that season against the players' given ratings (which stay as given), unless
 * options.rate decides otherwise.
 */
export function createMemoryRechargedStore(options: {
  readonly players: (discordId: string) => RechargedPlayerRecord | null;
  /** The titles a player can select (titles/availability.ts), of every game; none when absent. */
  readonly titles?: (discordId: string) => readonly CatalogTitle[];
  /** The title catalog, whose titles of shame a moderator can force (titles/shame.ts); none when absent. */
  readonly catalog?: readonly CatalogTitle[];
  /**
   * The fixtures' titles of shame by Discord id, so the website's fixtures show them as well. Without them the store
   * keeps them itself.
   */
  readonly shames?: {
    readonly get: (discordId: string) => MemoryShameTitle | null;
    readonly set: (discordId: string, shame: MemoryShameTitle | null) => void;
    readonly list: () => readonly (readonly [discordId: string, shame: MemoryShameTitle])[];
  };
  /**
   * The fixtures' own title slots: the website's title id, which a pick compares with, and the pick, which sets the
   * website's and the Recharged title alike, as the SQL store does. Without them the store keeps its picks itself.
   */
  readonly slots?: {
    readonly website: (discordId: string) => number | null;
    readonly pick: (discordId: string, title: CatalogTitle | null) => void;
  };
  readonly ranks: readonly RankRecord[];
  /** The active season's id (its placement rules and the ranks' default_elo); null between two seasons. */
  readonly seasonId: number | null;
  readonly now: () => number;
  /** How a pending report is rated; the default rates it as described above. */
  readonly rate?: (report: StoredMatchReport) => MemoryRating | Promise<MemoryRating>;
}): RechargedStore {
  const reports = new Map<string, StoredMatchReport>();
  const changes = new Map<string, { readonly player1: RatingChange; readonly player2: RatingChange }>();
  let reportIds = 0;
  let ratedMatchIds = 0;
  const picks = new Map<string, CatalogTitle | null>();
  const kept = new Map<string, MemoryShameTitle>();
  const shames = options.shames ?? {
    get: (discordId: string) => kept.get(discordId) ?? null,
    set: (discordId: string, shame: MemoryShameTitle | null) => {
      if (shame) kept.set(discordId, shame);
      else kept.delete(discordId);
    },
    list: () => [...kept.entries()],
  };
  const forcible = shameTitlesOf(options.catalog ?? []);
  const isLocked = (shame: MemoryShameTitle): boolean => shame.lockedUntil.getTime() > options.now();
  const shameOf = (discordId: string): ShameTitle | null => {
    const shame = shames.get(discordId);
    return shame ? { title: shame.title, lockedUntil: shame.lockedUntil, locked: isLocked(shame) } : null;
  };
  /** The player with their own Recharged title (the pick underneath a title of shame). */
  const ownRecord = (discordId: string): RechargedPlayerRecord | null => {
    const record = options.players(discordId);
    return record && picks.has(discordId) ? { ...record, title: picks.get(discordId) ?? null } : record;
  };
  /** The player as GET /players shows them: a title of shame in place of their own title. */
  const findPlayer = (discordId: string): RechargedPlayerRecord | null => {
    const record = ownRecord(discordId);
    const shame = record ? shameOf(discordId) : null;
    if (!record || !shame) return record;
    return { ...record, title: shame.title, titleLockedUntil: shame.locked ? shame.lockedUntil : null };
  };
  const choiceOf = (discordId: string, record: RechargedPlayerRecord): RechargedTitleChoice =>
    rechargedTitleChoice(record.playerId, options.titles?.(discordId) ?? [], record.title, shameOf(discordId));
  const thresholds: RankThreshold[] = options.ranks.map((rank) => ({
    rankNumber: rank.rankNumber,
    minElo: rank.minElo,
    isActive: true,
  }));
  const rateByRules = (report: StoredMatchReport): MemoryRating => {
    const rules = mscPlacementRules(options.seasonId);
    const start = startRating(rules, thresholds);
    const [one, two] = rateOneVOne(
      memoryPlayerRating(findPlayer(report.player1.discordId), start),
      memoryPlayerRating(findPlayer(report.player2.discordId), start),
      report.player1.score > report.player2.score,
      thresholds,
      { ...rules, placedK: placedKFor(MSC_GAME_ID, new Date(options.now())) },
    );
    return {
      status: "rated",
      changes: {
        player1: { eloBefore: one.eloBefore, eloAfter: one.eloAfter },
        player2: { eloBefore: two.eloBefore, eloAfter: two.eloAfter },
      },
    };
  };
  const byId = (reportId: number): StoredMatchReport | undefined =>
    [...reports.values()].find((report) => report.id === reportId);
  return {
    findPlayer: (discordId) => Promise.resolve(findPlayer(discordId)),
    findTitles: (discordId) => {
      const record = ownRecord(discordId);
      return Promise.resolve(record ? choiceOf(discordId, record) : null);
    },
    selectTitle: (discordId, code) => {
      const record = ownRecord(discordId);
      if (!record) return Promise.resolve("no-player");
      const recharged = record.title?.id ?? null;
      const website = options.slots ? options.slots.website(discordId) : recharged;
      const shame = shameOf(discordId);
      const pick = decideTitlePick(choiceOf(discordId, record).titles, code, { website, recharged, shame });
      if (pick.kind !== "write") return Promise.resolve(pick.kind);
      if (shame) shames.set(discordId, null);
      if (options.slots) options.slots.pick(discordId, pick.title);
      else picks.set(discordId, pick.title);
      return Promise.resolve("selected");
    },
    listShameTitles: () => {
      const players = shames
        .list()
        .flatMap(([discordId, shame]): ShameTitleHolder[] => {
          const record = options.players(discordId);
          if (!record) return [];
          const { title, lockedUntil, reason, moderatorDiscordId, assignedAt } = shame;
          const locked = isLocked(shame);
          const { playerId, name } = record;
          return [{ discordId, playerId, name, title, lockedUntil, locked, reason, moderatorDiscordId, assignedAt }];
        })
        .sort((a, b) => b.assignedAt.getTime() - a.assignedAt.getTime() || a.playerId - b.playerId);
      return Promise.resolve({ titles: forcible, players });
    },
    setShameTitle: (discordId, change) => {
      if (!options.players(discordId)) return Promise.resolve("no-player");
      const current = shames.get(discordId);
      const held = current
        ? { titleId: current.title.id, lockedUntil: current.lockedUntil, reason: current.reason }
        : null;
      const decision = decideShameTitle(forcible, change, held);
      if (decision.kind === "unavailable" || decision.kind === "unchanged") return Promise.resolve(decision.kind);
      if (decision.kind === "lift") {
        shames.set(discordId, null);
        return Promise.resolve("lifted");
      }
      shames.set(discordId, {
        title: decision.title,
        lockedUntil: decision.lockedUntil,
        reason: change.reason,
        moderatorDiscordId: change.moderatorDiscordId,
        assignedAt: new Date(options.now()),
      });
      return Promise.resolve("set");
    },
    listRanks: () =>
      Promise.resolve({
        ranks: [...options.ranks].sort((a, b) => a.rankNumber - b.rankNumber),
        seasonId: options.seasonId,
      }),
    saveReport: (report) => {
      const existing = reports.get(report.matchId);
      if (existing) return Promise.resolve({ created: false, report: existing });
      reportIds += 1;
      const stored: StoredMatchReport = {
        ...report,
        id: reportIds,
        status: "pending",
        receivedAt: new Date(options.now()),
        processedAt: null,
        rejectReason: null,
        ratedMatchId: null,
      };
      reports.set(report.matchId, stored);
      return Promise.resolve({ created: true, report: stored });
    },
    findReport: (matchId) => Promise.resolve(reports.get(matchId) ?? null),
    rateReport: async (reportId) => {
      const report = byId(reportId);
      if (report?.status !== "pending") return { status: "closed" };
      const outcome = await (options.rate ?? rateByRules)(report);
      if (outcome.status === "waiting") return outcome;
      const rated = outcome.status === "rated";
      ratedMatchIds += rated ? 1 : 0;
      reports.set(report.matchId, {
        ...report,
        status: outcome.status,
        processedAt: new Date(options.now()),
        rejectReason: rated ? null : outcome.reason,
        ratedMatchId: rated ? ratedMatchIds : null,
      });
      if (!rated) return outcome;
      changes.set(report.matchId, outcome.changes);
      return { status: "rated", ratedMatchId: ratedMatchIds };
    },
    pendingReportIds: () =>
      Promise.resolve(
        [...reports.values()]
          .filter((report) => report.status === "pending")
          .sort((a, b) => a.playedAt.getTime() - b.playedAt.getTime() || a.id - b.id)
          .map((report) => report.id),
      ),
    findStandings: (report) => {
      const settled = changes.get(report.matchId);
      const side = (discordId: string, change: RatingChange | undefined): MatchStanding => ({
        discordId,
        record: findPlayer(discordId),
        change: change ?? null,
      });
      return Promise.resolve({
        player1: side(report.player1.discordId, settled?.player1),
        player2: side(report.player2.discordId, settled?.player2),
      });
    },
  };
}
