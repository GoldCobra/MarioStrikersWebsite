// The Recharged API's rules and answers (docs/adr/0016, docs/recharged-api.md), without database code: the fixtures
// use them too. A player's title and MSC 1v1 rating of the active season, the titles they may pick in Recharged and
// the pick, the rank ladder, and match reports: checked, stored once per match id as pending, and read back. futbot
// rates the pending reports (its services/rechargedReports.js) about a second after they arrive and closes each as
// rated or rejected, with a reason; a report's answer waits for that a few seconds and then carries both players'
// standings, so Recharged shows the new ELO when the match ends.

import { HttpError, badRequest } from "../../http/errors.ts";
import { titleLook, titleText, type CatalogTitle } from "../titles/availability.ts";

/** futbot's PLACEMENT_GAMES_REQUIRED (src/utils/competitiveConstants.js): rated matches before a player has a rank. */
export const PLACEMENT_MATCHES = 5;
/** 1 to 64 characters, compared exactly (the column's collation is binary). */
export const MATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const DISCORD_ID = /^\d{15,20}$/;
/** A title code as dbo.PlayerTitle keeps it: lower-case letters, digits and "-". */
export const TITLE_CODE = /^[a-z0-9-]{1,64}$/;
const PLAYED_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const MAX_SCORE = 99;
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a report's answer looks whether futbot has rated it. */
export const REPORT_POLL_MS = 200;
/**
 * A report rated this recently has just changed the MSC ladder and the players list, so an answer that shows it
 * reloads them; the public data cache's own minute refresh has caught up with anything older.
 */
export const FRESH_RATING_MS = 60_000;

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
   * The player's title in Recharged (dbo.PlayerRechargedTitle), while they can still select it
   * (titles/availability.ts); null for none.
   */
  readonly title: CatalogTitle | null;
}

/** The titles a player may pick in Recharged, and the one they show there. */
export interface RechargedTitleChoice {
  readonly playerId: number;
  /** The titles they can select that Recharged shows (rechargedTitles), in the website's list order. */
  readonly titles: readonly CatalogTitle[];
  /** Their title in Recharged, one of `titles`; null for none. */
  readonly selected: CatalogTitle | null;
}

/** How a pick in Recharged ended: written, already held, refused (not one of the player's titles), or no player. */
export type TitleSelection = "selected" | "unchanged" | "unavailable" | "no-player";

export interface RankRecord {
  readonly rankNumber: number;
  readonly name: string;
  readonly tier: string;
  readonly minElo: number;
}

export interface MatchSide {
  readonly discordId: string;
  readonly score: number;
}

export interface MatchReport {
  readonly matchId: string;
  /** Whole seconds, as stored. */
  readonly playedAt: Date;
  readonly player1: MatchSide;
  readonly player2: MatchSide;
}

export interface StoredMatchReport extends MatchReport {
  readonly status: ReportStatus;
  readonly receivedAt: Date;
  readonly processedAt: Date | null;
  /** Why a rejected report does not count (futbot's code, e.g. season_closed); null unless rejected. */
  readonly rejectReason: string | null;
  /** futbot's rated match of a rated report (RatedMatch.Id); never sent. */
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
   * title, or none, becomes their title on the website as well (dbo.PlayerActiveTitle), and the pick is logged.
   */
  selectTitle(discordId: string, code: string): Promise<TitleSelection>;
  /** The active ranks, rank 0 (Unranked) first. */
  listRanks(): Promise<RankRecord[]>;
  /** Stores the report as pending unless its match id is taken; answers with the stored report either way. */
  saveReport(report: MatchReport): Promise<{ created: boolean; report: StoredMatchReport }>;
  findReport(matchId: string): Promise<StoredMatchReport | null>;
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
  return { discordId, score };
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
  return { matchId, playedAt, player1, player2 };
}

function sameReport(stored: MatchReport, sent: MatchReport): boolean {
  return (
    stored.playedAt.getTime() === sent.playedAt.getTime() &&
    stored.player1.discordId === sent.player1.discordId &&
    stored.player1.score === sent.player1.score &&
    stored.player2.discordId === sent.player2.discordId &&
    stored.player2.score === sent.player2.score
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

/**
 * The report once futbot has rated or rejected it: looks again every `pollMs` until it is no longer pending or the
 * `waitMs` deadline (on the monotonic clock `now`) would pass, then answers with the latest stored report: still
 * pending when futbot took longer, and the last one read when a look fails (the report is stored either way).
 */
export async function settleReport(
  store: Pick<RechargedStore, "findReport">,
  report: StoredMatchReport,
  options: {
    readonly waitMs: number;
    readonly pollMs: number;
    readonly sleep: (ms: number) => Promise<unknown>;
    readonly now: () => number;
    /** Told when a look fails, before the wait ends with the last report read. */
    readonly onLookFailed?: (error: unknown) => void;
  },
): Promise<StoredMatchReport> {
  let current = report;
  if (options.pollMs <= 0) return current;
  const deadline = options.now() + Math.max(0, options.waitMs);
  while (current.status === "pending" && options.now() + options.pollMs <= deadline) {
    await options.sleep(options.pollMs);
    try {
      current = (await store.findReport(report.matchId)) ?? current;
    } catch (error) {
      options.onLookFailed?.(error);
      return current;
    }
  }
  return current;
}

/** Whether a report was rated within FRESH_RATING_MS before `now`. */
export function isFreshlyRated(report: StoredMatchReport, now: number): boolean {
  return (
    report.status === "rated" && report.processedAt !== null && now - report.processedAt.getTime() <= FRESH_RATING_MS
  );
}

/**
 * The reload of the lists a rating changes, once per freshly rated report: the first answer that shows the rating
 * reloads them; later answers about the same report do not, as the lists hold that rating already. It remembers the
 * reports rated within FRESH_RATING_MS only.
 */
export function createRatingRefresher(reload: () => void, now: () => number): (report: StoredMatchReport) => void {
  const reloaded = new Map<string, number>();
  return (report) => {
    const at = now();
    for (const [matchId, processedAt] of reloaded) {
      if (at - processedAt > FRESH_RATING_MS) reloaded.delete(matchId);
    }
    if (!isFreshlyRated(report, at) || reloaded.has(report.matchId)) return;
    reloaded.set(report.matchId, report.processedAt?.getTime() ?? at);
    reload();
  };
}

function toIso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

/** A player without a rating this season stands where futbot starts everyone: rank 0, its ELO, nothing played. */
function newPlayerRating(unranked: RechargedPlayerRecord["unranked"]): RechargedRating {
  if (!unranked) throw new Error("CompetitiveRankThreshold has no active rank 0; a new player has no ELO.");
  const { elo, name } = unranked;
  return { elo, rankNumber: 0, rankName: name, placementPlayed: 0, placementComplete: false, wins: 0, losses: 0 };
}

/** The profile's placement rule (players/mappers.ts, normalizePlacementProgress), so both show the same. */
function placementOf(rating: RechargedRating): { played: number; required: number; complete: boolean } {
  const played = Math.min(PLACEMENT_MATCHES, Math.max(rating.placementPlayed, rating.wins + rating.losses));
  const complete = rating.placementComplete || rating.placementPlayed >= PLACEMENT_MATCHES || rating.rankNumber > 0;
  return { played, required: PLACEMENT_MATCHES, complete };
}

function ratingResponse(season: RechargedSeason, record: RechargedPlayerRecord): Record<string, unknown> {
  const rating = record.rating ?? newPlayerRating(record.unranked);
  return {
    season: { id: season.id, name: season.name, ends_at: toIso(season.endsAt) },
    elo: Math.round(rating.elo),
    rank: { number: rating.rankNumber, name: rating.rankName },
    placement: placementOf(rating),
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

/** A player's Recharged titles and their title there (`pickedId`: the Recharged slot's title, null for none). */
export function rechargedTitleChoice(
  playerId: number,
  available: readonly CatalogTitle[],
  pickedId: number | null,
): RechargedTitleChoice {
  const titles = rechargedTitles(available);
  return { playerId, titles, selected: titles.find((title) => title.id === pickedId) ?? null };
}

/** What a pick does: nothing (refused, or both hold it already), or `title` for both (null clears both). */
export type TitlePick =
  { readonly kind: "unavailable" | "unchanged" } | { readonly kind: "write"; readonly title: CatalogTitle | null };

/**
 * A pick in Recharged (code "" for none), decided on the player's Recharged titles and the title ids the website and
 * Recharged hold now (null for none): a code not among the titles is refused; a pick both already hold changes
 * nothing, so repeating it neither logs nor counts as activity; anything else sets both, as a title picked in
 * Recharged is the player's title everywhere (owner, 2026-11-29).
 */
export function decideTitlePick(
  titles: readonly CatalogTitle[],
  code: string,
  held: { readonly website: number | null; readonly recharged: number | null },
): TitlePick {
  const title = code === "" ? null : titles.find((entry) => entry.code === code);
  if (title === undefined) return { kind: "unavailable" };
  const id = title?.id ?? null;
  return held.website === id && held.recharged === id ? { kind: "unchanged" } : { kind: "write", title };
}

/** The title of a pick ({ "title": "<code>" }, "" for none); null when it is missing or no title code. */
export function titleCodeOf(body: unknown): string | null {
  const title = (body as { title?: unknown } | null)?.title;
  return typeof title === "string" && (title === "" || TITLE_CODE.test(title)) ? title : null;
}

/** The titles as GET /players/:discordId/titles answers: each as GET /players would send it, and the selected one. */
export function toTitlesResponse(choice: RechargedTitleChoice): Record<string, unknown> {
  return {
    selected: choice.selected?.code ?? "",
    titles: choice.titles.map((title) => ({
      code: title.code,
      title: titleText(title.name),
      title_style: titleLook(title),
    })),
  };
}

/**
 * A player as GET /players/:discordId answers. Their title in Recharged as the website's profile sends a title
 * (title_style is its look, the colour and glow), "" for none; hidden statistics stay hidden, as on the website.
 */
function playerObject(discordId: string, record: RechargedPlayerRecord): Record<string, unknown> {
  const title = rechargedTitle(record.title);
  return {
    discord_id: discordId,
    player_id: record.playerId,
    name: record.name,
    title: title ? titleText(title.name) : "",
    title_style: title ? titleLook(title) : "",
    stats_hidden: record.hideStats,
    msc_1v1: record.hideStats || !record.season ? null : ratingResponse(record.season, record),
  };
}

export function toPlayerResponse(discordId: string, record: RechargedPlayerRecord): Record<string, unknown> {
  return { player: playerObject(discordId, record) };
}

/**
 * One side of a rated report: the player exactly as GET /players sends them now, and the match's ELO change as the
 * whole numbers shown (elo_change is the difference of the rounded values); both null while statistics are hidden.
 */
function standingResponse(standing: MatchStanding): Record<string, unknown> | null {
  const { record, change } = standing;
  if (!record) return null;
  const shown = change !== null && !record.hideStats;
  return {
    player: playerObject(standing.discordId, record),
    elo_before: shown ? Math.round(change.eloBefore) : null,
    elo_change: shown ? Math.round(change.eloAfter) - Math.round(change.eloBefore) : null,
  };
}

/** A report as POST and GET /matches answer it: the report, and both players' standings once it is rated. */
export function toMatchResponse(report: StoredMatchReport, standings: MatchStandings | null): Record<string, unknown> {
  return {
    report: toReportResponse(report),
    standings:
      report.status === "rated" && standings
        ? { player1: standingResponse(standings.player1), player2: standingResponse(standings.player2) }
        : null,
  };
}

export function toRanksResponse(ranks: readonly RankRecord[]): Record<string, unknown> {
  const unranked = ranks.find((rank) => rank.rankNumber === 0);
  if (!unranked) throw new Error("CompetitiveRankThreshold has no active rank 0.");
  return {
    default_elo: unranked.minElo,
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
    player1: { discord_id: report.player1.discordId, score: report.player1.score },
    player2: { discord_id: report.player2.discordId, score: report.player2.score },
  };
}

/** How a test settles a report as futbot would: rated with the players' rating changes, or rejected. */
export interface ReportSettlement {
  readonly status: "rated" | "rejected";
  readonly rejectReason?: string;
  readonly changes?: { readonly player1?: RatingChange; readonly player2?: RatingChange };
}

export interface MemoryRechargedStore extends RechargedStore {
  /** Settles a pending report as futbot would; false when there is no such pending report. */
  settle(matchId: string, settlement: ReportSettlement): boolean;
}

/**
 * The store of local development and tests: reports and picks in memory, players, their selectable titles and ranks
 * given. A pick holds one title for the website and Recharged alike. Nothing rates its reports unless a test settles
 * one.
 */
export function createMemoryRechargedStore(options: {
  readonly players: (discordId: string) => RechargedPlayerRecord | null;
  /** The titles a player can select (titles/availability.ts), of every game; none when absent. */
  readonly titles?: (discordId: string) => readonly CatalogTitle[];
  /**
   * The fixtures' own title slots: the website's title id, which a pick compares with, and the pick, which sets the
   * website's and the Recharged title alike, as the SQL store does. Without them the store keeps its picks itself.
   */
  readonly slots?: {
    readonly website: (discordId: string) => number | null;
    readonly pick: (discordId: string, title: CatalogTitle | null) => void;
  };
  readonly ranks: readonly RankRecord[];
  readonly now: () => number;
}): MemoryRechargedStore {
  const reports = new Map<string, StoredMatchReport>();
  const changes = new Map<string, NonNullable<ReportSettlement["changes"]>>();
  let ratedMatchIds = 0;
  const picks = new Map<string, CatalogTitle | null>();
  const findPlayer = (discordId: string): RechargedPlayerRecord | null => {
    const record = options.players(discordId);
    return record && picks.has(discordId) ? { ...record, title: picks.get(discordId) ?? null } : record;
  };
  const choiceOf = (discordId: string, record: RechargedPlayerRecord): RechargedTitleChoice =>
    rechargedTitleChoice(record.playerId, options.titles?.(discordId) ?? [], record.title?.id ?? null);
  return {
    findPlayer: (discordId) => Promise.resolve(findPlayer(discordId)),
    findTitles: (discordId) => {
      const record = findPlayer(discordId);
      return Promise.resolve(record ? choiceOf(discordId, record) : null);
    },
    selectTitle: (discordId, code) => {
      const record = findPlayer(discordId);
      if (!record) return Promise.resolve("no-player");
      const recharged = record.title?.id ?? null;
      const website = options.slots ? options.slots.website(discordId) : recharged;
      const pick = decideTitlePick(choiceOf(discordId, record).titles, code, { website, recharged });
      if (pick.kind !== "write") return Promise.resolve(pick.kind);
      if (options.slots) options.slots.pick(discordId, pick.title);
      else picks.set(discordId, pick.title);
      return Promise.resolve("selected");
    },
    listRanks: () => Promise.resolve([...options.ranks].sort((a, b) => a.rankNumber - b.rankNumber)),
    saveReport: (report) => {
      const existing = reports.get(report.matchId);
      if (existing) return Promise.resolve({ created: false, report: existing });
      const stored: StoredMatchReport = {
        ...report,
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
    settle: (matchId, settlement) => {
      const report = reports.get(matchId);
      if (report?.status !== "pending") return false;
      const rated = settlement.status === "rated";
      ratedMatchIds += rated ? 1 : 0;
      reports.set(matchId, {
        ...report,
        status: settlement.status,
        processedAt: new Date(options.now()),
        rejectReason: rated ? null : (settlement.rejectReason ?? null),
        ratedMatchId: rated ? ratedMatchIds : null,
      });
      if (rated) changes.set(matchId, settlement.changes ?? {});
      return true;
    },
  };
}
