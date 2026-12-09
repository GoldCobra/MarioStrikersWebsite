// The XP system (docs/adr/0022): XP for RANKED matches, computed from the Recharged reports the website rates, and
// shown only to the player it belongs to (in Recharged through its API, on the website in MY PROFILE). The rating
// writes it right after its commit (awardAfterRating, which never fails a rating); the catch-up job writes what a
// failed step left out. A match counts once its rated match is completed; XP is never taken back (owner, 2026-12-09),
// so a match staff roll back later keeps it. The answers' shapes are here too (snake_case), so the Recharged API, the
// profile and the Admin Panel send one object.

import type { Logger } from "../../lib/logger.ts";
import { progressOf } from "./curve.ts";
import { decideMatchXp, rulesFor, xpDayEndsAt, xpDayOf, type MatchDecision, type MatchFacts } from "./rules.ts";
import {
  isEligible,
  isVisible,
  sourceRefOf,
  XP_MODES,
  type AwardResult,
  type TesterChange,
  type XpDayStats,
  type XpEntry,
  type XpMode,
  type XpReportFacts,
  type XpSide,
  type XpState,
  type XpStore,
  type XpTester,
  type XpTotals,
} from "./store.ts";

/** The catch-up looks back this far (by when reports were rated); ops:xp-check writes anything older. */
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Reports per catch-up run. */
export const CATCH_UP_LIMIT = 200;
/** What the Admin Panel's go-live must be confirmed with. */
export const GO_LIVE_CONFIRMATION = "GO LIVE";
/** Entries the Admin Panel shows of one player. */
export const HISTORY_ENTRIES = 50;

/** A player's XP now. */
export interface XpStateView {
  readonly level: number;
  readonly maxLevel: number;
  readonly xpInLevel: number;
  /** Null at the max level. */
  readonly xpForLevel: number | null;
  readonly totalXp: number;
  /** The player's next RANKED match today still gets the daily bonus. */
  readonly dailyBonusAvailable: boolean;
  /** RANKED matches left today that count double. */
  readonly boostedMatchesLeft: number;
  readonly xpDayEndsAt: Date;
}

export type MatchXpStatus = "awarded" | "none" | "pending";

/** A player's XP now, and what one match gave them. */
export interface MatchXpView extends XpStateView {
  readonly status: MatchXpStatus;
  /** Null while pending. */
  readonly gained: number | null;
  readonly parts: Readonly<Record<string, number>> | null;
  readonly reducedBy: readonly string[];
  /** For "none": forfeit, too_short or not_counted. */
  readonly reason: string | null;
  readonly levelBefore: number | null;
  readonly levelAfter: number | null;
}

export interface AwardSummary {
  readonly reportId: number;
  readonly players: readonly { readonly playerId: number; readonly result: AwardResult }[];
}

export interface CatchUpReport {
  readonly at: Date;
  readonly reports: number;
  readonly awarded: number;
  readonly failed: number;
}

export interface XpAdminOverview {
  readonly state: XpState;
  readonly testers: readonly XpTester[];
  readonly xpDay: string;
  readonly today: XpDayStats;
  /** Counted matches since the last mode change that still miss an eligible player's XP (0 when all is well). */
  readonly missing: number;
  readonly lastCatchUp: CatchUpReport | null;
}

export interface XpAdminPlayer {
  readonly player: { readonly id: number; readonly name: string };
  readonly isTester: boolean;
  readonly xp: XpStateView;
  readonly entries: readonly XpEntry[];
}

export type XpAdminRefusal = "UNKNOWN_MODE" | "GO_LIVE_FIRST" | "ALREADY_LIVE" | "CONFIRM_REQUIRED";

export type XpAdminOutcome<T> =
  { readonly kind: "ok"; readonly value: T } | { readonly kind: "refused"; readonly code: XpAdminRefusal };

export interface XpService {
  /** Writes both players' XP of a rated report; throws when the database does (the catch-up repeats it). */
  awardReport(reportId: number, by: "rating" | "catch-up"): Promise<AwardSummary>;
  /** The step after a rating: the report's XP, a failure logged only, so it never fails the rating. */
  awardAfterRating(reportId: number): Promise<void>;
  /** What a report gave each of the players asked for (by player id; null for none), as their answers show it. */
  matchViews(report: { readonly id: number }, playerIds: readonly (number | null)[]): Promise<(MatchXpView | null)[]>;
  /** A player's XP now; null while it is not shown to them (off, or test and no tester). */
  stateView(playerId: number): Promise<XpStateView | null>;
  /** The same by Discord id; undefined when no player is linked to it. */
  stateViewByDiscordId(discordId: string): Promise<XpStateView | null | undefined>;
  /** One run of the catch-up job. */
  catchUp(): Promise<CatchUpReport>;
  readonly admin: {
    overview(): Promise<XpAdminOverview>;
    setMode(mode: unknown, by: string): Promise<XpAdminOutcome<XpAdminOverview>>;
    goLive(confirm: unknown, by: string): Promise<XpAdminOutcome<XpAdminOverview>>;
    addTester(playerId: number, by: string): Promise<TesterChange>;
    removeTester(playerId: number): Promise<boolean>;
    /** Null when no player has the id. */
    player(playerId: number): Promise<XpAdminPlayer | null>;
  };
}

export interface XpServiceOptions {
  readonly store: XpStore;
  readonly log: Logger;
  readonly now?: () => number;
}

/** The entry's detail: what support needs to explain an entry, in the answers' words. */
function detailOf(facts: XpReportFacts, side: XpSide, decision: MatchDecision, match: MatchFacts) {
  const parts = decision.parts;
  return {
    match_id: facts.matchId,
    won: match.won,
    goals: side.goals,
    goals_counted: decision.goalsCounted,
    forfeit: match.forfeited,
    duration_seconds: facts.durationSeconds,
    ruleset: facts.ruleset,
    parts: parts
      ? {
          match: parts.match,
          goals: parts.goals,
          win: parts.win,
          boost: parts.boost,
          reduction: parts.reduction,
          daily_bonus: parts.dailyBonus,
        }
      : null,
    reduced_by: decision.reducedBy,
    reason: decision.reason,
  };
}

function counts(facts: XpReportFacts | null): facts is XpReportFacts & { processedAt: Date } {
  return Boolean(facts?.processedAt && facts.matchStatus === "completed" && facts.isMsc1v1);
}

function partsOf(detail: Readonly<Record<string, unknown>>): Record<string, number> | null {
  const parts = detail.parts;
  if (!parts || typeof parts !== "object") return null;
  return Object.fromEntries(
    Object.entries(parts as Record<string, unknown>).map(([name, value]) => [name, Number(value) || 0]),
  );
}

export function createXpService(options: XpServiceOptions): XpService {
  const { store, log } = options;
  const now = options.now ?? Date.now;
  let lastCatchUp: CatchUpReport | null = null;

  function stateViewOf(totals: XpTotals | undefined, slotsUsed: number, at: number): XpStateView {
    const progress = progressOf(totals?.totalXp ?? 0);
    const rules = rulesFor(at);
    return {
      level: progress.level,
      maxLevel: progress.maxLevel,
      xpInLevel: progress.xpInLevel,
      xpForLevel: progress.xpForLevel,
      totalXp: progress.totalXp,
      dailyBonusAvailable: rules.dailyBonus > 0 && slotsUsed < 1,
      boostedMatchesLeft: Math.max(0, rules.boostedSlots - slotsUsed),
      xpDayEndsAt: xpDayEndsAt(at),
    };
  }

  async function awardReport(reportId: number, by: "rating" | "catch-up"): Promise<AwardSummary> {
    const facts = await store.readReportFacts(reportId);
    // Rules version 1 covers MSC 1v1 RANKED only (isMsc1v1, by the report's mode). A ranked 2v2 gets rules of its own,
    // keyed on the mode, never on the number of participants: a local guest has no participant row, so two pairs can
    // leave two rows.
    if (!counts(facts) || facts.sides.length !== 2) return { reportId, players: [] };
    const processedAt = facts.processedAt;
    const rules = rulesFor(facts.playedAt);
    const sides = [...facts.sides].sort((a, b) => a.playerId - b.playerId);
    const players: { playerId: number; result: AwardResult }[] = [];
    for (const side of sides) {
      const opponent = sides.find((other) => other !== side) ?? null;
      const match: MatchFacts = {
        won: opponent !== null && side.score > opponent.score,
        goals: side.goals,
        forfeited: facts.forfeitTeam === side.team,
        durationSeconds: facts.durationSeconds,
        playedAt: facts.playedAt.getTime(),
      };
      const result = await store.awardPlayer({
        kind: "match",
        sourceRef: sourceRefOf(reportId),
        playerId: side.playerId,
        opponentPlayerId: opponent?.playerId ?? null,
        occurredAt: facts.playedAt,
        xpDay: xpDayOf(facts.playedAt),
        processedAt,
        sameOpponentSince: new Date(facts.playedAt.getTime() - rules.sameOpponentWindowMs),
        createdBy: by,
        decide: (history) => {
          const decision = decideMatchXp(match, history, rules);
          return { decision, detail: detailOf(facts, side, decision, match) };
        },
      });
      players.push({ playerId: side.playerId, result });
    }
    const awarded = players.filter((player) => player.result.kind === "awarded");
    if (awarded.length) {
      log.info(
        {
          xp: {
            report_id: reportId,
            by,
            players: awarded.map(({ playerId, result }) => ({
              player_id: playerId,
              xp: result.kind === "awarded" ? result.xp : 0,
              level: result.kind === "awarded" ? result.levelAfter : null,
            })),
          },
        },
        "[xp] Awarded",
      );
    }
    return { reportId, players };
  }

  async function matchViews(
    report: { readonly id: number },
    playerIds: readonly (number | null)[],
  ): Promise<(MatchXpView | null)[]> {
    const ids = playerIds.filter((id): id is number => id !== null);
    if (!ids.length) return playerIds.map(() => null);
    const at = now();
    const data = await store.readViews(ids, xpDayOf(at), sourceRefOf(report.id));
    let facts: XpReportFacts | null | undefined;
    const views: (MatchXpView | null)[] = [];
    for (const playerId of playerIds) {
      if (playerId === null || !isVisible(data.state, data.testers.has(playerId))) {
        views.push(null);
        continue;
      }
      const base = stateViewOf(data.totals.get(playerId), data.slotsUsed.get(playerId) ?? 0, at);
      const entry = data.entries.get(playerId);
      if (entry) {
        const awarded = entry.xp > 0;
        views.push({
          ...base,
          status: awarded ? "awarded" : "none",
          gained: entry.xp,
          parts: awarded ? partsOf(entry.detail) : null,
          reducedBy: Array.isArray(entry.detail.reduced_by) ? entry.detail.reduced_by.map(String) : [],
          reason: awarded ? null : typeof entry.detail.reason === "string" ? entry.detail.reason : "not_counted",
          levelBefore: entry.levelBefore,
          levelAfter: entry.levelAfter,
        });
        continue;
      }
      // No entry: one is still coming when the match counts for the player (the catch-up writes it).
      facts ??= await store.readReportFacts(report.id);
      const pending =
        counts(facts) &&
        isEligible(data.state, data.testerSince.get(playerId) ?? null, facts.processedAt, facts.playedAt);
      views.push({
        ...base,
        status: pending ? "pending" : "none",
        gained: pending ? null : 0,
        parts: null,
        reducedBy: [],
        reason: pending ? null : "not_counted",
        levelBefore: pending ? null : base.level,
        levelAfter: pending ? null : base.level,
      });
    }
    return views;
  }

  async function stateView(playerId: number): Promise<XpStateView | null> {
    const at = now();
    const data = await store.readViews([playerId], xpDayOf(at), null);
    if (!isVisible(data.state, data.testers.has(playerId))) return null;
    return stateViewOf(data.totals.get(playerId), data.slotsUsed.get(playerId) ?? 0, at);
  }

  async function catchUp(): Promise<CatchUpReport> {
    const state = await store.readState();
    const at = now();
    if (state.mode === "off") {
      lastCatchUp = { at: new Date(at), reports: 0, awarded: 0, failed: 0 };
      return lastCatchUp;
    }
    const ids = await store.missingReportIds(new Date(at - CATCH_UP_WINDOW_MS), CATCH_UP_LIMIT);
    let awarded = 0;
    let failed = 0;
    for (const reportId of ids) {
      try {
        const summary = await awardReport(reportId, "catch-up");
        awarded += summary.players.filter((player) => player.result.kind === "awarded").length;
      } catch (error) {
        failed += 1;
        log.warn(
          { err: error, xp: { report_id: reportId } },
          "[xp] Catch-up of a report failed; the next run tries again",
        );
      }
    }
    lastCatchUp = { at: new Date(at), reports: ids.length, awarded, failed };
    if (awarded || failed) log.info({ xp: { ...lastCatchUp, at: undefined } }, "[xp] Catch-up");
    return lastCatchUp;
  }

  async function overview(): Promise<XpAdminOverview> {
    const xpDay = xpDayOf(now());
    const [state, testers, today, missing] = await Promise.all([
      store.readState(),
      store.listTesters(),
      store.dayStats(xpDay),
      store.countMissing(),
    ]);
    return { state, testers, xpDay, today, missing, lastCatchUp };
  }

  return {
    awardReport,
    async awardAfterRating(reportId) {
      try {
        await awardReport(reportId, "rating");
      } catch (error) {
        log.warn({ err: error, xp: { report_id: reportId } }, "[xp] Not awarded; the catch-up job writes it");
      }
    },
    matchViews,
    stateView,
    async stateViewByDiscordId(discordId) {
      const playerId = await store.playerIdByDiscordId(discordId);
      return playerId === null ? undefined : stateView(playerId);
    },
    catchUp,
    admin: {
      overview,
      async setMode(mode, by) {
        const wanted = XP_MODES.find((candidate) => candidate === mode);
        if (!wanted) return { kind: "refused", code: "UNKNOWN_MODE" };
        const state = await store.readState();
        if (wanted === "on" && state.epoch === 0) return { kind: "refused", code: "GO_LIVE_FIRST" };
        await store.setMode(wanted satisfies XpMode, by);
        return { kind: "ok", value: await overview() };
      },
      async goLive(confirm, by) {
        if (confirm !== GO_LIVE_CONFIRMATION) return { kind: "refused", code: "CONFIRM_REQUIRED" };
        const live = await store.goLive(by);
        if (!live) return { kind: "refused", code: "ALREADY_LIVE" };
        log.info({ xp: { epoch: live.epoch, by } }, "[xp] Live for everyone");
        return { kind: "ok", value: await overview() };
      },
      addTester: (playerId, by) => store.addTester(playerId, by),
      removeTester: (playerId) => store.removeTester(playerId),
      async player(playerId) {
        const at = now();
        const [history, data] = await Promise.all([
          store.playerHistory(playerId, HISTORY_ENTRIES),
          store.readViews([playerId], xpDayOf(at), null),
        ]);
        if (!history.player) return null;
        return {
          player: history.player,
          isTester: data.testers.has(playerId),
          xp: stateViewOf(data.totals.get(playerId), data.slotsUsed.get(playerId) ?? 0, at),
          entries: history.entries,
        };
      },
    },
  };
}

/** The XP object of the answers (Recharged API, MY PROFILE). */
export function toXpResponse(view: XpStateView): Record<string, unknown> {
  return {
    level: view.level,
    max_level: view.maxLevel,
    xp_in_level: view.xpInLevel,
    xp_for_level: view.xpForLevel,
    total_xp: view.totalXp,
    daily_bonus_available: view.dailyBonusAvailable,
    boosted_matches_left: view.boostedMatchesLeft,
    xp_day_ends_at: view.xpDayEndsAt.toISOString(),
  };
}

/** A match side's XP: what the match gave, then the player's XP now. */
export function toMatchXpResponse(view: MatchXpView): Record<string, unknown> {
  return {
    status: view.status,
    gained: view.gained,
    parts: view.parts,
    reduced_by: view.reducedBy,
    reason: view.reason,
    level_before: view.levelBefore,
    level_after: view.levelAfter,
    ...toXpResponse(view),
  };
}
