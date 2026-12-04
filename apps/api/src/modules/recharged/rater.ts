// Every report rated as soon as it can be (docs/adr/0019). POST /matches rates a new report in its own request. One
// that cannot be rated yet stays pending, and this tries it again: its season is not activated yet, a player has no
// profile yet, a lock futbot holds, or the database failed. Nothing runs while nothing is pending: there is no timer
// then, and no query.
//
// When a pending report is tried again:
// - after a failure: 5 s, 15 s, then every minute, counted per report;
// - while its season is about to be activated (futbot's minute tick does that): every 15 s;
// - while a player's profile is missing: every 5 minutes, and at once after a Recharged login creates a profile;
// - at start, for whatever a restart left pending;
// - hourly while a half-done rated match of futbot's (from before 2026-12-04) holds it, logged once: nothing completes
//   such a match on its own, so staff have to look at it.
// Rating twice is impossible either way: the rating transaction closes a report once, under its row lock.

import type { Logger } from "../../lib/logger.ts";
import type { RatingAttempt } from "../competitive/repository.ts";
import type { RechargedStore, StoredMatchReport } from "./service.ts";

export const RETRY_AFTER_FAILURE_MS: readonly number[] = [5_000, 15_000, 60_000];
export const SEASON_RECHECK_MS = 15_000;
export const PROFILE_RECHECK_MS = 5 * 60_000;
export const IN_PROGRESS_RECHECK_MS = 60 * 60_000;

export interface ReportRater {
  /** Rates the report now if it can be; a report left pending is tried again later. Null after a failure. */
  rate(report: StoredMatchReport): Promise<RatingAttempt | null>;
  /** Looks at every pending report at once (a new profile can unblock one). */
  sweepSoon(): void;
  /** The look at start, for what a restart left pending. */
  start(): void;
  stop(): void;
}

export interface ReportRaterOptions {
  readonly store: Pick<RechargedStore, "rateReport" | "pendingReportIds">;
  readonly log: Logger;
  /** After each rating: the MSC ladder and the players list reload. */
  readonly onRated: () => void;
  /** A monotonic clock in ms (performance.now() by default), as the timers run: a wall clock jump moves no look. */
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/** When a report that was tried and stays pending is tried again; null when it is closed. */
function recheckDelay(attempt: RatingAttempt): number | null {
  if (attempt.status !== "waiting") return null;
  if (attempt.reason === "season_not_active_yet") return SEASON_RECHECK_MS;
  return attempt.reason === "profile_missing" ? PROFILE_RECHECK_MS : IN_PROGRESS_RECHECK_MS;
}

export function createReportRater(options: ReportRaterOptions): ReportRater {
  const { store, log, onRated } = options;
  const now = options.now ?? (() => performance.now());
  const setTimer =
    options.setTimer ??
    ((run: () => void, ms: number) => {
      const handle = setTimeout(run, ms);
      handle.unref();
      return handle;
    });
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => {
      clearTimeout(handle as NodeJS.Timeout);
    });
  let timer: unknown = null;
  let dueAt = Number.POSITIVE_INFINITY;
  /** Failures in a row, per report id; the list of pending reports counts on its own. */
  const failures = new Map<number, number>();
  let listFailures = 0;
  /** Reports held by a half-done match of futbot's, logged once each. */
  const reportedHeld = new Set<number>();
  let stopped = false;
  let running: Promise<void> | null = null;
  /** Sweeps asked for; one asked for during a sweep runs right after it. */
  let sweepsAsked = 0;

  function backoff(count: number): number {
    return RETRY_AFTER_FAILURE_MS[Math.min(count, RETRY_AFTER_FAILURE_MS.length) - 1] ?? 60_000;
  }

  /** One timer at most: the earliest look wins. */
  function schedule(delayMs: number): void {
    if (stopped) return;
    const at = now() + delayMs;
    if (timer !== null && at >= dueAt) return;
    if (timer !== null) clearTimer(timer);
    dueAt = at;
    timer = setTimer(() => {
      timer = null;
      dueAt = Number.POSITIVE_INFINITY;
      void sweep();
    }, delayMs);
  }

  /** Tries one report: the attempt (null after a failure) and when to look at it again (null: closed). */
  async function attempt(
    reportId: number,
    matchId?: string,
  ): Promise<{ result: RatingAttempt | null; delay: number | null }> {
    try {
      const result = await store.rateReport(reportId);
      failures.delete(reportId);
      if (result.status === "rated") onRated();
      if (result.status === "rejected") {
        log.info({ recharged: { report_id: reportId, reason: result.reason } }, "[recharged] Report rejected");
      }
      if (result.status === "waiting" && result.reason === "match_in_progress") {
        if (!reportedHeld.has(reportId)) {
          reportedHeld.add(reportId);
          log.error(
            { recharged: { report_id: reportId } },
            "[recharged] Report held by a half-done rated match of futbot's; looked at again hourly",
          );
        }
      } else {
        reportedHeld.delete(reportId);
      }
      return { result, delay: recheckDelay(result) };
    } catch (error) {
      const count = (failures.get(reportId) ?? 0) + 1;
      failures.set(reportId, count);
      log.warn(
        { err: error, recharged: { report_id: reportId, ...(matchId ? { match_id: matchId } : {}) } },
        "[recharged] Report not rated yet",
      );
      return { result: null, delay: backoff(count) };
    }
  }

  /** Drops what is kept for reports no longer pending, so nothing grows. */
  function forgetClosed(pending: ReadonlySet<number>): void {
    for (const id of failures.keys()) if (!pending.has(id)) failures.delete(id);
    for (const id of reportedHeld) if (!pending.has(id)) reportedHeld.delete(id);
  }

  async function sweepOnce(): Promise<void> {
    let ids: number[];
    try {
      ids = await store.pendingReportIds();
      listFailures = 0;
      forgetClosed(new Set(ids));
    } catch (error) {
      listFailures += 1;
      log.warn({ err: error }, "[recharged] Pending reports not read");
      schedule(backoff(listFailures));
      return;
    }
    let next: number | null = null;
    for (const id of ids) {
      if (stopped) return;
      const { delay } = await attempt(id);
      if (delay !== null) next = next === null ? delay : Math.min(next, delay);
    }
    if (next !== null) schedule(next);
  }

  /** One sweep at a time; a call during one runs another right after it. */
  function sweep(): Promise<void> {
    sweepsAsked += 1;
    if (running) return running;
    running = (async () => {
      let done = 0;
      while (done < sweepsAsked && !stopped) {
        done = sweepsAsked;
        await sweepOnce();
      }
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    async rate(report) {
      const { result, delay } = await attempt(report.id, report.matchId);
      if (delay !== null) schedule(delay);
      return result;
    },
    sweepSoon() {
      schedule(0);
    },
    start() {
      stopped = false;
      schedule(0);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      dueAt = Number.POSITIVE_INFINITY;
    },
  };
}
