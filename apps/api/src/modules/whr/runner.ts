// The WHR runner (futbot's CompetitiveWhrRunner, docs/adr/0020) keeps dbo.WhrRatingHistory and dbo.PlayerStats.RatingWHR
// current. Every recalculation is a complete one: all reported 1v1 results of a game, all players, from scratch,
// computed in a worker thread (worker.ts) so the API never waits on it; only the differences are written. A game is
// recalculated when sync rows wait for it, once after the start, and when its dbo.Match fingerprint changed (checked every
// ten minutes, for results reported outside the rated queue). A run first marks the open 2v2 rows as not computed and
// counts the engine's own mirrors into PlayerStats, as futbot's run did. The app lock competitive-whr-runner, held by a
// transaction of its own for the whole run, keeps two runners (a release swaps API processes) from overlapping.

import { Worker } from "node:worker_threads";
import type { Database } from "../../db/database.ts";
import { applyPendingLegacyStats, type LegacyStatsResult } from "../competitive/mirror.ts";
import { CompetitiveLockBusyError, takeAppLock } from "../competitive/locks.ts";
import { diffWhrState, hasWhrChanges, type WhrResult } from "./math.ts";
import {
  NOTHING_WRITTEN,
  WHR_GAME_TYPES,
  applyDiff,
  getMatchFingerprint,
  getRunnerBacklogByGame,
  loadGameState,
  markGameRunnerComplete,
  markGameRunnerFailed,
  markGameRunnerRunning,
  markModeRunnerNotComputed,
  type WhrWriteCounts,
} from "./repository.ts";
import type { WhrAnswer, WhrJob } from "./worker.ts";

export const WHR_RUNNER_LOCK = "competitive-whr-runner";
export const DEFAULT_FINGERPRINT_CHECK_INTERVAL_MS = 10 * 60 * 1000;
export const TST_NOT_COMPUTED_REASON = "TST (2v2) is not recalculated. The match was mirrored to dbo.MultiMatch only.";

export type WhrDueReason = "backlog" | "startup" | "matches_changed";

/** One game's recalculation, in futbot's shape. */
export interface WhrGameRun extends WhrWriteCounts {
  readonly gameType: number;
  readonly reason: WhrDueReason;
  readonly matches: number;
  readonly games: number;
  readonly players: number;
  readonly iterations: number;
  readonly syncRows: number;
  readonly durationMs: number;
}

export interface WhrRunReport {
  /** complete: a game was recalculated; idle: none was due; busy: another runner holds the lock. */
  readonly status: "complete" | "idle" | "busy";
  readonly games: readonly WhrGameRun[];
  readonly tstRows: number;
  readonly legacyStats: LegacyStatsResult | null;
}

export interface WhrRunner {
  /** One run; a run already in flight is joined. Throws when a game failed (after the other games ran). */
  run(): Promise<WhrRunReport>;
}

export interface WhrRunnerOptions {
  readonly database: Database;
  /** The computation; a worker thread by default. */
  readonly compute?: (job: WhrJob) => Promise<WhrResult>;
  readonly gameTypes?: readonly number[];
  readonly fingerprintCheckIntervalMs?: number;
  readonly now?: () => number;
}

/** computeWholeHistoryRatings in a worker thread of its own, ended after its answer. */
export function computeInWorker(job: WhrJob): Promise<WhrResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url));
    worker.once("message", (answer: WhrAnswer) => {
      void worker.terminate();
      if (answer.ok) resolve(answer.result);
      else reject(new Error(answer.error));
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      reject(new Error(`The WHR worker stopped (exit code ${String(code)}) before it answered`));
    });
    worker.postMessage(job);
  });
}

export function createWhrRunner(options: WhrRunnerOptions): WhrRunner {
  const db = options.database;
  const compute = options.compute ?? computeInWorker;
  const gameTypes = options.gameTypes ?? WHR_GAME_TYPES;
  const checkIntervalMs = options.fingerprintCheckIntervalMs ?? DEFAULT_FINGERPRINT_CHECK_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const fingerprints = new Map<number, string>();
  const lastFingerprintCheckAt = new Map<number, number>();
  let inFlight: Promise<WhrRunReport> | null = null;

  async function dueReason(gameType: number, backlog: number): Promise<WhrDueReason | null> {
    if (backlog > 0) return "backlog";
    if (!fingerprints.has(gameType)) return "startup";
    const at = now();
    if (at - (lastFingerprintCheckAt.get(gameType) ?? 0) < checkIntervalMs) return null;
    lastFingerprintCheckAt.set(gameType, at);
    const fingerprint = await getMatchFingerprint(db, gameType);
    return fingerprint === fingerprints.get(gameType) ? null : "matches_changed";
  }

  async function runGame(gameType: number, backlog: number): Promise<WhrGameRun | null> {
    const reason = await dueReason(gameType, backlog);
    if (!reason) return null;
    const startedAt = now();
    await markGameRunnerRunning(db, gameType, "1v1");
    try {
      const state = await loadGameState(db, gameType);
      const computed = await compute({ matches: state.matches });
      if (!computed.converged) {
        throw new Error(
          `WHR did not converge after ${String(computed.iterations)} iterations (last step ${computed.maxStepElo.toFixed(6)} Elo)`,
        );
      }
      const diff = diffWhrState({
        computed: computed.players,
        existingHistory: state.history,
        existingRatings: state.ratings,
      });
      const written = hasWhrChanges(diff) ? await applyDiff(db, gameType, diff) : NOTHING_WRITTEN;
      const syncRows = await markGameRunnerComplete(db, gameType, "1v1");
      fingerprints.set(gameType, state.fingerprint);
      lastFingerprintCheckAt.set(gameType, now());
      return {
        gameType,
        reason,
        matches: computed.matchCount,
        games: computed.gameCount,
        players: computed.players.size,
        iterations: computed.iterations,
        ...written,
        syncRows,
        durationMs: now() - startedAt,
      };
    } catch (error) {
      await markGameRunnerFailed(db, gameType, "1v1", error).catch(() => undefined);
      throw error;
    }
  }

  async function runUnderLock(): Promise<WhrRunReport> {
    const tstRows = await markModeRunnerNotComputed(db, "2v2", TST_NOT_COMPUTED_REASON);
    const legacyStats = await applyPendingLegacyStats(db);
    const backlogByGame = await getRunnerBacklogByGame(db, "1v1");
    const games: WhrGameRun[] = [];
    const failedGames: number[] = [];
    const failures: string[] = [];
    for (const gameType of gameTypes) {
      try {
        const result = await runGame(gameType, backlogByGame.get(gameType) ?? 0);
        if (result) games.push(result);
      } catch (error) {
        failedGames.push(gameType);
        failures.push(`${String(gameType)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failedGames.length) {
      throw new Error(`WHR recalculation failed for game type ${failedGames.join(", ")} (${failures.join("; ")})`);
    }
    return { status: games.length ? "complete" : "idle", games, tstRows, legacyStats };
  }

  async function runLocked(): Promise<WhrRunReport> {
    try {
      // The lock's transaction only holds the lock; the run's statements go over other connections.
      return await db.transaction(async (lock) => {
        await takeAppLock(lock, WHR_RUNNER_LOCK, "Exclusive", 0);
        return runUnderLock();
      });
    } catch (error) {
      if (error instanceof CompetitiveLockBusyError)
        return { status: "busy", games: [], tstRows: 0, legacyStats: null };
      throw error;
    }
  }

  return {
    run() {
      inFlight ??= runLocked().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}

/** futbot's whr.recalc_complete details, for the rated log threads; null when a run changed nothing worth a line. */
export function whrLogDetails(report: WhrRunReport): Record<string, string | number> | null {
  const changedGames = report.games.filter(
    (game) =>
      game.historyInserted + game.historyUpdated + game.historyDeleted + game.ratingsUpdated + game.syncRows > 0,
  );
  const legacyStatsRows = report.legacyStats?.stampedRows ?? 0;
  if (!changedGames.length && legacyStatsRows <= 0 && report.tstRows <= 0) return null;
  const summary = (game: WhrGameRun): string => {
    const written = game.historyInserted + game.historyUpdated + game.historyDeleted + game.ratingsUpdated;
    return `${String(game.gameType)}:${game.reason}:matches=${String(game.matches)}:players=${String(game.players)}:written=${String(written)}:sync=${String(game.syncRows)}:${String(game.durationMs)}ms`;
  };
  return {
    games: changedGames.map(summary).join(",") || "unchanged",
    legacyStats: `${String(legacyStatsRows)}:1v1=${String(report.legacyStats?.countedSingles ?? 0)}:2v2=${String(report.legacyStats?.countedDoubles ?? 0)}`,
    tstRows: report.tstRows,
  };
}
