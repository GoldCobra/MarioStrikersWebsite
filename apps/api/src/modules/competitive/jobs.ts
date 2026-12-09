// The engine's background jobs (docs/adr/0020), every minute in the API, each switched on by its name in
// COMPETITIVE_JOBS (the code ships with none):
// - seasons: the due season steps (seasons.ts), which write their Discord events for futbot;
// - mirror: the legacy mirror fallback (mirror.ts): missing or failed mirrors written, rolled-back ones taken back;
// - whr: the WHR runner (modules/whr/runner.ts), which also counts the mirrors into PlayerStats;
// - xp: the XP catch-up (modules/xp/, docs/adr/0022): the XP of counted matches a failed step left out.
// A minute runs them in futbot's tick order: the season steps, then the mirror sweep, then the WHR runner and the XP
// catch-up beside them (the next minute does not wait for either, so neither can hold up a season step). Each job runs once at a time: a minute that finds the steps before still
// running skips them, and the WHR runner is joined while it runs. Everything they do is safe with a second API process
// (a release swaps them): the season transition lock, the mirror's row locks and the WHR runner lock keep the work
// single (the XP catch-up: its row locks and unique keys). A failure is logged here and, as futbot posted it, put in
// the rated log threads; the XP catch-up's failures are logged only.

import type { Database } from "../../db/database.ts";
import { isDatabaseUnavailable } from "../../lib/sql-errors.ts";
import type { Logger } from "../../lib/logger.ts";
import { createWhrRunner, whrLogDetails, type WhrRunner } from "../whr/runner.ts";
import { retryRolledBackMirrors, syncPendingCompletedMatches } from "./mirror.ts";
import { queueDiscordEvent } from "./outbox.ts";
import { runDueSeasonSteps, type SeasonStepsReport } from "./seasons.ts";

export const COMPETITIVE_JOB_NAMES = ["seasons", "mirror", "whr", "xp"] as const;
export type CompetitiveJobName = (typeof COMPETITIVE_JOB_NAMES)[number];

const JOB_INTERVAL_MS = 60_000;
const FIRST_RUN_MS = 15_000;

/** futbot's event names for a failed run, so the rated log threads read as before; null: logged only. */
const FAILURE_EVENTS: Readonly<Record<CompetitiveJobName, string | null>> = {
  seasons: "season.transition_failed",
  mirror: "whr.sync_recovery_failed",
  whr: "whr.runner_recovery_failed",
  xp: null,
};

export interface CompetitiveJobsOptions {
  readonly database: Database;
  readonly log: Logger;
  /** The names from COMPETITIVE_JOBS; unknown ones are warned about and ignored. */
  readonly jobs: readonly string[];
  /** After a season step committed, e.g. to reload the ladders and the season status. */
  readonly onSeasonChange?: () => void;
  readonly whr?: WhrRunner;
  /** The XP catch-up (modules/xp/service.ts); without it the job does nothing. */
  readonly xp?: { catchUp(): Promise<unknown> };
  readonly intervalMs?: number;
  readonly firstRunMs?: number;
}

export interface CompetitiveJobs {
  /** The jobs that run. */
  readonly enabled: readonly CompetitiveJobName[];
  start(): void;
  stop(): void;
  /** One run of a job (the timer calls it; tests and ops call it directly); joins a run in flight. */
  run(job: CompetitiveJobName): Promise<void>;
}

function isJobName(name: string): name is CompetitiveJobName {
  return (COMPETITIVE_JOB_NAMES as readonly string[]).includes(name);
}

function seasonLog(report: SeasonStepsReport): Record<string, unknown> {
  return {
    ended: report.ended?.seasonId ?? null,
    finalized: report.finalized
      ? {
          season: report.finalized.seasonId,
          cancelledMatches: report.finalized.cancelledMatches.length,
          snapshots: report.finalized.snapshotRows,
          partitions: report.finalized.partitions,
        }
      : null,
    activated: report.activated?.seasonId ?? null,
    busy: report.busy,
  };
}

export function createCompetitiveJobs(options: CompetitiveJobsOptions): CompetitiveJobs {
  const { database: db, log } = options;
  const unknown = options.jobs.filter((name) => !isJobName(name));
  const enabled = COMPETITIVE_JOB_NAMES.filter((name) => options.jobs.includes(name));
  const whr = options.whr ?? createWhrRunner({ database: db });
  const running = new Map<CompetitiveJobName, Promise<void>>();
  let minute: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  async function seasons(): Promise<void> {
    const report = await runDueSeasonSteps(db);
    if (report.ended || report.finalized || report.activated) {
      log.info(seasonLog(report), "[competitive] Season step done");
      options.onSeasonChange?.();
    } else if (report.busy.length) {
      log.info({ busy: report.busy }, "[competitive] Season step busy, it runs again next minute");
    }
  }

  async function mirror(): Promise<void> {
    const synced = await syncPendingCompletedMatches(db);
    const takenBack = await retryRolledBackMirrors(db);
    const failed = [...synced, ...takenBack].filter((result) => result.syncStatus === "failed");
    if (failed.length) {
      log.warn({ failed }, `[competitive] Mirror fallback failed for ${String(failed.length)} match(es)`);
    } else if (synced.length || takenBack.length) {
      log.info({ synced: synced.length, takenBack: takenBack.length }, "[competitive] Mirror fallback caught up");
    }
  }

  async function runWhr(): Promise<void> {
    const report = await whr.run();
    const details = whrLogDetails(report);
    if (!details) return;
    log.info({ ...details }, "[competitive] WHR recalculated");
    await queueDiscordEvent(db, "log_info", { detail: { event: "whr.recalc_complete", details } });
  }

  async function xp(): Promise<void> {
    await options.xp?.catchUp();
  }

  const work: Readonly<Record<CompetitiveJobName, () => Promise<void>>> = { seasons, mirror, whr: runWhr, xp };

  async function failed(job: CompetitiveJobName, error: unknown): Promise<void> {
    // futbot's logBackgroundJobError: an unreachable database is only logged here, it retries next minute anyway.
    if (isDatabaseUnavailable(error)) {
      log.warn({ err: error, job }, "[competitive] Job skipped: database unreachable");
      return;
    }
    log.error({ err: error, job }, "[competitive] Job failed");
    const event = FAILURE_EVENTS[job];
    if (!event) return;
    const message = error instanceof Error ? error.message : String(error);
    await queueDiscordEvent(db, "log_error", { detail: { event, error: message } }).catch((err: unknown) => {
      log.warn({ err, job }, "[competitive] The job's failure could not be queued for Discord");
    });
  }

  function run(job: CompetitiveJobName): Promise<void> {
    let current = running.get(job);
    if (!current) {
      current = work[job]()
        .catch((error: unknown) => failed(job, error))
        .finally(() => running.delete(job));
      running.set(job, current);
    }
    return current;
  }

  function tick(): void {
    if (minute) return;
    minute = (async () => {
      if (enabled.includes("seasons")) await run("seasons");
      if (enabled.includes("mirror")) await run("mirror");
      if (enabled.includes("whr")) void run("whr");
      if (enabled.includes("xp")) void run("xp");
    })().finally(() => {
      minute = null;
    });
  }

  function schedule(delayMs: number): void {
    timer = setTimeout(() => {
      tick();
      if (timer) schedule(options.intervalMs ?? JOB_INTERVAL_MS);
    }, delayMs);
    timer.unref();
  }

  return {
    enabled,
    start() {
      if (unknown.length) {
        log.warn({ unknown, known: COMPETITIVE_JOB_NAMES }, "[competitive] COMPETITIVE_JOBS names unknown jobs");
      }
      if (!enabled.length || timer) return;
      log.info({ jobs: enabled }, "[competitive] Background jobs on");
      schedule(options.firstRunMs ?? FIRST_RUN_MS);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    run,
  };
}
