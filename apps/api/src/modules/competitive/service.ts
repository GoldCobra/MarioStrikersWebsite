// The competitive rating engine (docs/adr/0020): the only place that rates a match, rolls one back or rebuilds a
// partition. futbot runs the Discord side (its match threads, buttons, rank roles, notices) and calls this through the
// internal routes (routes.ts); Recharged reports are rated in their own request (modules/recharged). Each write is one
// transaction; the legacy mirror follows in a transaction of its own, and every change reloads the lists it touches.

import type { Database } from "../../db/database.ts";
import type { Logger } from "../../lib/logger.ts";
import {
  completeMatchInTransaction,
  type CompletionOutcome,
  type EngineChange,
  type MatchResult,
} from "./match-rating.ts";
import { syncCompletedMatch } from "./mirror.ts";
import { reportMatchInTransaction, type ManualReport, type ReportedMatch } from "./reports.ts";
import { rollbackMatch, type RollbackRequest, type RollbackSummary } from "./rollback.ts";

/** What a rating, a report or a rollback changed: the partition's ladder, the players list, the season pages. */
export interface CompetitiveChange {
  readonly gameCode: string;
  readonly mode: string;
  /** A completed season changed: its rewards and awards were written again. */
  readonly seasonCompleted?: boolean;
}

export interface CompetitiveEngine {
  /** Rates a queue match futbot completed in its thread (once: a rated match answers its changes again). */
  completeMatch(ratedMatchId: number, result: MatchResult): Promise<CompletionOutcome>;
  /** Stores and rates a manual tournament report, all or nothing. */
  reportMatch(report: ManualReport): Promise<{ match: ReportedMatch; changes: EngineChange[] }>;
  /** Rolls a match back and rebuilds its partition; null when no match has that number. */
  rollbackMatch(request: RollbackRequest): Promise<RollbackSummary | null>;
}

export interface CompetitiveEngineOptions {
  readonly database: Database;
  readonly log: Logger;
  /** After every write: the lists it changed reload. */
  readonly onChange: (change: CompetitiveChange) => void;
}

export function createCompetitiveEngine({ database, log, onChange }: CompetitiveEngineOptions): CompetitiveEngine {
  /** The mirror of a rated match; a failure is marked on its sync row and written again by the fallback. */
  async function mirror(ratedMatchId: number): Promise<void> {
    try {
      await syncCompletedMatch(database, ratedMatchId);
    } catch (error) {
      log.warn(
        { err: error, competitive: { rated_match_id: ratedMatchId } },
        "[competitive] Legacy mirror not written yet",
      );
    }
  }

  return {
    async completeMatch(ratedMatchId, result) {
      const outcome = await database.transaction((tx) => completeMatchInTransaction(tx, ratedMatchId, result), {
        retries: 2,
      });
      if (outcome.status === "rated" || outcome.status === "already_rated") {
        await mirror(ratedMatchId);
        if (outcome.status === "rated") onChange({ gameCode: outcome.match.gameCode, mode: outcome.match.mode });
      }
      return outcome;
    },

    async reportMatch(report) {
      const reported = await database.transaction((tx) => reportMatchInTransaction(tx, report), { retries: 2 });
      onChange({ gameCode: reported.match.gameCode, mode: reported.match.mode });
      return reported;
    },

    async rollbackMatch(request) {
      const summary = await rollbackMatch(database, request);
      if (!summary) return null;
      if (summary.whrSync?.syncStatus === "failed") {
        log.warn(
          {
            competitive: {
              rated_match_id: summary.matchId,
              error: "lastError" in summary.whrSync ? summary.whrSync.lastError : null,
            },
          },
          "[competitive] Rollback mirror not taken back",
        );
      }
      if (!summary.alreadyRolledBack) {
        onChange({ gameCode: summary.gameCode, mode: summary.mode, seasonCompleted: summary.seasonCompleted });
      }
      return summary;
    },
  };
}
