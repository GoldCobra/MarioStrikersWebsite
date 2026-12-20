// What the XP system keeps (docs/adr/0022), as the store the service uses: the live store is SQL (repository.ts),
// fixtures and tests keep it in memory (below), without any database code. One row holds the switch (off, test, on)
// and the epoch; the ledger holds one entry per player and source, never changed; a total per epoch and player is the
// ledger's sum. The rules that keep a switch exact (eligibility) live here once, for both stores.

import { levelOf } from "./curve.ts";
import type { MatchDecision, MatchHistory } from "./rules.ts";

export type XpMode = "off" | "test" | "on";
export const XP_MODES: readonly XpMode[] = ["off", "test", "on"];

export interface XpState {
  readonly mode: XpMode;
  /** 0 before the go-live (the test phase), 1 after it. */
  readonly epoch: number;
  /** Matches played before it never earn XP in the epoch (no retroactive XP). */
  readonly epochStartedAt: Date;
  /** Matches rated before it never earn XP: off means off, and a switch never pays what came before it. */
  readonly modeChangedAt: Date;
  readonly updatedBy: string | null;
}

/** One side of a rated match (RatedMatchParticipant; team 1 is the report's player 1). */
export interface XpSide {
  readonly team: number;
  readonly playerId: number;
  /** Games won, as reported. */
  readonly score: number;
  /** Goals scored, when the report has them. */
  readonly goals: number | null;
}

/** What the XP of a rated Recharged report is made of. */
export interface XpReportFacts {
  readonly reportId: number;
  /** The WFC server's match id. */
  readonly matchId: string;
  /** When the match ended (played_at). */
  readonly playedAt: Date;
  /** When the report was rated (ExternalMatchReport.ProcessedAtUtc, set once); null while it is not. */
  readonly processedAt: Date | null;
  /** The status of its rated match (RatedMatch.Status); null without one. */
  readonly matchStatus: string | null;
  /** MSC 1v1, the only RANKED mode XP covers so far. */
  readonly isMsc1v1: boolean;
  /** The team that forfeited, when the report says so. */
  readonly forfeitTeam: number | null;
  readonly durationSeconds: number | null;
  readonly ruleset: string | null;
  readonly sides: readonly XpSide[];
}

/** The entry's decision, made from the player's history under the player's lock. */
export interface AwardDecision {
  readonly decision: MatchDecision;
  /** Kept with the entry (JSON): what support needs to explain it. */
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface AwardRequest {
  readonly kind: "match";
  /** The source of the entry, e.g. "recharged:<report id>"; one entry per player and source. */
  readonly sourceRef: string;
  readonly playerId: number;
  readonly opponentPlayerId: number | null;
  /** When the match ended (played_at). */
  readonly occurredAt: Date;
  /** The XP day of occurredAt. */
  readonly xpDay: string;
  /** When the source was rated: it counts only after the last mode change. */
  readonly processedAt: Date;
  /** Matches against the opponent that ended after this moment count for the same-opponent rule. */
  readonly sameOpponentSince: Date;
  readonly createdBy: "rating" | "catch-up";
  readonly decide: (history: MatchHistory) => AwardDecision;
}

export type AwardResult =
  | { readonly kind: "awarded"; readonly xp: number; readonly levelBefore: number; readonly levelAfter: number }
  | { readonly kind: "already" }
  | { readonly kind: "not_eligible" };

export interface XpEntry {
  readonly playerId: number;
  readonly kind: string;
  readonly sourceRef: string;
  readonly occurredAt: Date;
  readonly xpDay: string;
  readonly opponentPlayerId: number | null;
  readonly daySlot: number | null;
  readonly xp: number;
  readonly totalAfter: number;
  readonly levelBefore: number;
  readonly levelAfter: number;
  readonly rulesVersion: number;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly createdBy: string;
}

export interface XpTotals {
  readonly totalXp: number;
  readonly level: number;
}

/** What the answers need for some players, read together. */
export interface XpViewData {
  readonly state: XpState;
  /** The players asked for who are testers. */
  readonly testers: ReadonlySet<number>;
  /** Since when each of those testers is one (XpTester.AddedAtUtc). */
  readonly testerSince: ReadonlyMap<number, Date>;
  /** Their totals in the current epoch; a player without one has earned nothing yet. */
  readonly totals: ReadonlyMap<number, XpTotals>;
  /** The highest day slot each took on the XP day asked for. */
  readonly slotsUsed: ReadonlyMap<number, number>;
  /** The entry each has for the source asked for, in the current epoch. */
  readonly entries: ReadonlyMap<number, XpEntry>;
}

export interface XpTester {
  readonly playerId: number;
  /** Null when the player no longer exists. */
  readonly name: string | null;
  readonly addedAt: Date;
  readonly addedBy: string;
}

export interface XpDayStats {
  readonly entries: number;
  readonly xp: number;
  readonly players: number;
}

export interface XpPlayerHistory {
  readonly player: { readonly id: number; readonly name: string } | null;
  readonly totals: XpTotals | null;
  /** The newest first. */
  readonly entries: readonly XpEntry[];
}

export type TesterChange = "added" | "exists" | "no-player";

export interface XpStore {
  readState(): Promise<XpState>;
  /** Null unless it is a live Recharged report closed as rated. */
  readReportFacts(reportId: number): Promise<XpReportFacts | null>;
  /**
   * One player's entry for one source, in one transaction: the switch read under a shared lock (a switch waits for
   * running awards), the player's total locked (one award of a player at a time), then the decision and the writes.
   */
  awardPlayer(request: AwardRequest): Promise<AwardResult>;
  readViews(playerIds: readonly number[], xpDay: string, sourceRef: string | null): Promise<XpViewData>;
  playerIdByDiscordId(discordId: string): Promise<number | null>;
  /**
   * Live Recharged reports whose counted match misses an eligible player's entry, rated since `since` (null: since
   * the last mode change) and never before the last mode change, the oldest first.
   */
  missingReportIds(since: Date | null, limit: number): Promise<number[]>;
  /** How many such reports there are since the last mode change. */
  countMissing(): Promise<number>;
  /** Sets the mode; the change time moves only when the mode changes. "on" needs the go-live first (epoch 1). */
  setMode(mode: XpMode, by: string): Promise<XpState>;
  /** The go-live: epoch 1 and mode on, now. Null when it happened already. */
  goLive(by: string): Promise<XpState | null>;
  listTesters(): Promise<XpTester[]>;
  addTester(playerId: number, by: string): Promise<TesterChange>;
  removeTester(playerId: number): Promise<boolean>;
  /** The current epoch's entries of one XP day. */
  dayStats(xpDay: string): Promise<XpDayStats>;
  playerHistory(playerId: number, limit: number): Promise<XpPlayerHistory>;
}

/** The source of a Recharged report's entries (as RatedMatch.MatchCode names it). */
export function sourceRefOf(reportId: number): string {
  return `recharged:${String(reportId)}`;
}

/** XP is shown to a player while the mode is on, or in test for a tester. */
export function isVisible(state: XpState, isTester: boolean): boolean {
  return state.mode === "on" || (state.mode === "test" && isTester);
}

/**
 * Whether a player's XP gives them XP titles (docs/adr/0024): from the go-live on always, also while XP is switched
 * off, as a title stays earned; before it only while they are shown XP (a tester in test mode), so the titles of the
 * test phase end with it.
 */
export function givesTitles(state: XpState, isTester: boolean): boolean {
  return state.epoch > 0 || isVisible(state, isTester);
}

/**
 * A rated match earns a player XP when it is shown to them, it was rated after the last mode change (off means off)
 * and it was played after the epoch started (no retroactive XP). In test mode a tester earns only for matches rated
 * after they were added (`testerSince`, XpTester.AddedAtUtc, whole seconds), so adding one pays nothing retroactively.
 * The in-request step, the catch-up job and the answers all ask this one rule.
 */
export function isEligible(state: XpState, testerSince: Date | null, processedAt: Date, occurredAt: Date): boolean {
  const rated = processedAt.getTime();
  if (state.mode === "off") return false;
  if (state.mode === "test" && (testerSince === null || testerSince.getTime() > rated)) return false;
  return rated >= state.modeChangedAt.getTime() && occurredAt.getTime() >= state.epochStartedAt.getTime();
}

export interface MemoryXpStoreOptions {
  readonly now?: () => number;
  readonly state?: Partial<XpState>;
  /** The facts of a rated report, as the tables would give them. */
  readonly reports?: (reportId: number) => XpReportFacts | null;
  /** Report ids worth a look for the catch-up (they get their facts from `reports`). */
  readonly reportIds?: () => readonly number[];
  readonly playerIdOf?: (discordId: string) => number | null;
  readonly playerName?: (playerId: number) => string | null;
  /** Totals to start with (fixtures). */
  readonly seed?: readonly { readonly playerId: number; readonly totalXp: number }[];
  /** Testers to start with (fixtures). */
  readonly testers?: readonly number[];
}

/** The store of fixture mode and tests: kept in memory for the life of the process. */
export function createMemoryXpStore(options: MemoryXpStoreOptions = {}): XpStore & {
  readonly entries: XpEntry[];
  readonly testers: Map<number, XpTester>;
  /** The level behind a player's XP titles, as repository.ts TITLE_XP and titleXpLevel give it. */
  readonly titleXpLevel: (playerId: number) => number | null;
} {
  const now = options.now ?? Date.now;
  let state: XpState = {
    mode: "off",
    epoch: 0,
    epochStartedAt: new Date(0),
    modeChangedAt: new Date(0),
    updatedBy: null,
    ...options.state,
  };
  const entries: XpEntry[] = [];
  const totals = new Map<string, XpTotals>();
  const testers = new Map<number, XpTester>();
  const key = (epoch: number, playerId: number): string => `${String(epoch)}:${String(playerId)}`;
  for (const seeded of options.seed ?? []) {
    totals.set(key(state.epoch, seeded.playerId), { totalXp: seeded.totalXp, level: levelOf(seeded.totalXp) });
  }
  for (const playerId of options.testers ?? []) {
    testers.set(playerId, {
      playerId,
      name: options.playerName?.(playerId) ?? null,
      addedAt: new Date(now()),
      addedBy: "",
    });
  }
  const entryEpoch = new WeakMap<XpEntry, number>();
  const ofPlayer = (playerId: number): XpEntry[] =>
    entries.filter((entry) => entry.playerId === playerId && entryEpoch.get(entry) === state.epoch);
  const facts = (reportId: number): XpReportFacts | null => options.reports?.(reportId) ?? null;
  const testerSince = (playerId: number): Date | null => testers.get(playerId)?.addedAt ?? null;
  const needsEntry = (report: XpReportFacts): boolean =>
    report.matchStatus === "completed" &&
    report.isMsc1v1 &&
    report.processedAt !== null &&
    report.sides.some(
      (side) =>
        isEligible(state, testerSince(side.playerId), report.processedAt ?? new Date(0), report.playedAt) &&
        !ofPlayer(side.playerId).some(
          (entry) => entry.kind === "match" && entry.sourceRef === sourceRefOf(report.reportId),
        ),
    );

  return {
    entries,
    testers,
    titleXpLevel(playerId) {
      const total = totals.get(key(state.epoch, playerId));
      return total && total.totalXp > 0 && givesTitles(state, testers.has(playerId)) ? total.level : null;
    },
    readState: () => Promise.resolve(state),
    readReportFacts: (reportId) => Promise.resolve(facts(reportId)),
    awardPlayer(request) {
      if (!isEligible(state, testerSince(request.playerId), request.processedAt, request.occurredAt)) {
        return Promise.resolve({ kind: "not_eligible" } as const);
      }
      const mine = ofPlayer(request.playerId);
      if (mine.some((entry) => entry.kind === request.kind && entry.sourceRef === request.sourceRef)) {
        return Promise.resolve({ kind: "already" } as const);
      }
      const at = request.occurredAt.getTime();
      const matches = mine.filter((entry) => entry.kind === "match" && entry.occurredAt.getTime() <= at);
      const history: MatchHistory = {
        slotsUsed: Math.max(0, ...mine.filter((entry) => entry.xpDay === request.xpDay).map((e) => e.daySlot ?? 0)),
        sameOpponentBefore: matches.filter(
          (entry) =>
            request.opponentPlayerId !== null &&
            entry.opponentPlayerId === request.opponentPlayerId &&
            entry.occurredAt.getTime() > request.sameOpponentSince.getTime(),
        ).length,
        previousAt: matches.length ? Math.max(...matches.map((entry) => entry.occurredAt.getTime())) : null,
      };
      const { decision, detail } = request.decide(history);
      const before = totals.get(key(state.epoch, request.playerId))?.totalXp ?? 0;
      const totalAfter = before + decision.xp;
      const entry: XpEntry = {
        playerId: request.playerId,
        kind: request.kind,
        sourceRef: request.sourceRef,
        occurredAt: request.occurredAt,
        xpDay: request.xpDay,
        opponentPlayerId: request.opponentPlayerId,
        daySlot: decision.daySlot,
        xp: decision.xp,
        totalAfter,
        levelBefore: levelOf(before),
        levelAfter: levelOf(totalAfter),
        rulesVersion: decision.rulesVersion,
        detail,
        createdAt: new Date(now()),
        createdBy: request.createdBy,
      };
      entryEpoch.set(entry, state.epoch);
      entries.push(entry);
      totals.set(key(state.epoch, request.playerId), { totalXp: totalAfter, level: entry.levelAfter });
      return Promise.resolve({
        kind: "awarded",
        xp: decision.xp,
        levelBefore: entry.levelBefore,
        levelAfter: entry.levelAfter,
      } as const);
    },
    readViews(playerIds, xpDay, sourceRef) {
      const asked = new Set(playerIds);
      const viewTotals = new Map<number, XpTotals>();
      const slotsUsed = new Map<number, number>();
      const found = new Map<number, XpEntry>();
      for (const playerId of asked) {
        const total = totals.get(key(state.epoch, playerId));
        if (total) viewTotals.set(playerId, total);
        const mine = ofPlayer(playerId);
        const slots = Math.max(0, ...mine.filter((entry) => entry.xpDay === xpDay).map((e) => e.daySlot ?? 0));
        if (slots) slotsUsed.set(playerId, slots);
        const entry = sourceRef ? mine.find((e) => e.kind === "match" && e.sourceRef === sourceRef) : undefined;
        if (entry) found.set(playerId, entry);
      }
      return Promise.resolve({
        state,
        testers: new Set([...asked].filter((playerId) => testers.has(playerId))),
        testerSince: new Map(
          [...asked].flatMap((playerId) => {
            const since = testerSince(playerId);
            return since ? [[playerId, since] as const] : [];
          }),
        ),
        totals: viewTotals,
        slotsUsed,
        entries: found,
      });
    },
    playerIdByDiscordId: (discordId) => Promise.resolve(options.playerIdOf?.(discordId) ?? null),
    missingReportIds(since, limit) {
      const from = Math.max(since?.getTime() ?? 0, state.modeChangedAt.getTime());
      const ids = (options.reportIds?.() ?? [])
        .map(facts)
        .filter((report): report is XpReportFacts => report !== null)
        .filter((report) => (report.processedAt?.getTime() ?? -1) >= from && needsEntry(report))
        .sort((a, b) => (a.processedAt?.getTime() ?? 0) - (b.processedAt?.getTime() ?? 0) || a.reportId - b.reportId)
        .slice(0, limit)
        .map((report) => report.reportId);
      return Promise.resolve(ids);
    },
    countMissing() {
      const from = state.modeChangedAt.getTime();
      const count = (options.reportIds?.() ?? [])
        .map(facts)
        .filter((report): report is XpReportFacts => report !== null)
        .filter((report) => (report.processedAt?.getTime() ?? -1) >= from && needsEntry(report)).length;
      return Promise.resolve(count);
    },
    setMode(mode, by) {
      if (state.mode !== mode && !(mode === "on" && state.epoch === 0)) {
        state = { ...state, mode, modeChangedAt: new Date(now()), updatedBy: by };
      }
      return Promise.resolve(state);
    },
    goLive(by) {
      if (state.epoch !== 0) return Promise.resolve(null);
      const at = new Date(now());
      state = { mode: "on", epoch: 1, epochStartedAt: at, modeChangedAt: at, updatedBy: by };
      return Promise.resolve(state);
    },
    listTesters: () => Promise.resolve([...testers.values()].sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime())),
    addTester(playerId, by) {
      const name = options.playerName?.(playerId) ?? null;
      if (name === null) return Promise.resolve("no-player" as const);
      if (testers.has(playerId)) return Promise.resolve("exists" as const);
      testers.set(playerId, { playerId, name, addedAt: new Date(now()), addedBy: by });
      return Promise.resolve("added" as const);
    },
    removeTester: (playerId) => Promise.resolve(testers.delete(playerId)),
    dayStats(xpDay) {
      const day = entries.filter((entry) => entryEpoch.get(entry) === state.epoch && entry.xpDay === xpDay);
      return Promise.resolve({
        entries: day.length,
        xp: day.reduce((sum, entry) => sum + entry.xp, 0),
        players: new Set(day.map((entry) => entry.playerId)).size,
      });
    },
    playerHistory(playerId, limit) {
      const name = options.playerName?.(playerId) ?? null;
      return Promise.resolve({
        player: name === null ? null : { id: playerId, name },
        totals: totals.get(key(state.epoch, playerId)) ?? null,
        entries: ofPlayer(playerId).slice().reverse().slice(0, limit),
      });
    },
  };
}
