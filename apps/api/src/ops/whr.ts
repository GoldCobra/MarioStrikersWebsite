// npm run ops:whr -- <command> [--game <MSC|SMS|MSBL|1-3>] [--apply]: the legacy WHR's maintenance (docs/adr/0020),
// futbot's former whr:recalc and whr:status. Without --apply nothing is written. A writing run holds the WHR runner's
// lock, so it never overlaps the API's runner.
//
//   recalc [--game <code>] [--apply]
//       a full recalculation per game and what it would change (counts, deltas, the largest rating changes); --apply
//       writes the differences, as the runner does
//   rebuild [--game <code>] [--apply]
//       the same, but --apply replaces each game's whole history and sets every PlayerStats rating (one-time repairs)
//   legacy-stats [--apply]
//       the engine's mirrors not yet counted into PlayerStats; --apply counts them
//   status
//       sync rows, runner states, WHR freshness per game, the newest sync rows

import type { Database, Queries } from "../db/database.ts";
import { sql, t } from "../db/sql.ts";
import { CompetitiveLockBusyError, takeAppLock } from "../modules/competitive/locks.ts";
import { applyPendingLegacyStats } from "../modules/competitive/mirror.ts";
import { buildRebuildState, computeWholeHistoryRatings, diffWhrState } from "../modules/whr/math.ts";
import { WHR_GAME_CODES, WHR_GAME_TYPES, applyDiff, loadGameState, rebuildGame } from "../modules/whr/repository.ts";
import { WHR_RUNNER_LOCK } from "../modules/whr/runner.ts";
import { runOperation } from "./run-operation.ts";

const argv = process.argv.slice(2);
const [command] = argv;
const apply = argv.includes("--apply");

function gameTypes(): readonly number[] {
  const index = argv.indexOf("--game");
  if (index < 0) return WHR_GAME_TYPES;
  const value = (argv[index + 1] ?? "").toUpperCase();
  const byCode = Object.entries(WHR_GAME_CODES).find(([, code]) => code === value);
  const gameType = byCode ? Number(byCode[0]) : Number(value);
  if (!WHR_GAME_TYPES.includes(gameType)) throw new Error(`Unknown game '${value}' (MSC, SMS, MSBL or 1-3)`);
  return [gameType];
}

/** A writing run under the runner's lock, so the API's runner waits for the next minute meanwhile. */
async function underRunnerLock<T>(db: Database, work: () => Promise<T>): Promise<T> {
  return db.transaction(async (lock) => {
    try {
      await takeAppLock(lock, WHR_RUNNER_LOCK, "Exclusive", 0);
    } catch (error) {
      if (error instanceof CompetitiveLockBusyError) {
        throw new Error("The WHR runner is running right now; try again in a minute", { cause: error });
      }
      throw error;
    }
    return work();
  });
}

function quantile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
}

async function playerNames(db: Queries, playerIds: readonly number[]): Promise<Map<number, string>> {
  if (!playerIds.length) return new Map();
  const rows = await db.rows<{ ID: number; Name: string }>(sql`
    SELECT p.ID, p.Name
    FROM dbo.Player p
    INNER JOIN OPENJSON(${t.nvarcharMax(JSON.stringify(playerIds))}) WITH (Id INT '$') ids ON ids.Id = p.ID;
  `);
  return new Map(rows.map((row) => [row.ID, row.Name]));
}

async function recalculate(db: Database, gameType: number, rebuild: boolean) {
  const code = WHR_GAME_CODES[gameType] ?? String(gameType);
  const startedAt = Date.now();
  const state = await loadGameState(db, gameType);
  const computed = computeWholeHistoryRatings(state.matches);
  const computeMs = Date.now() - startedAt;
  const diff = diffWhrState({
    computed: computed.players,
    existingHistory: state.history,
    existingRatings: state.ratings,
  });

  const storedHistory = new Map(
    state.history.map((row) => [`${String(row.playerId)}:${String(row.day)}`, row.ratingElo]),
  );
  const deltas: number[] = [];
  for (const [playerId, days] of computed.players) {
    for (const { day, ratingElo } of days) {
      const stored = storedHistory.get(`${String(playerId)}:${String(day)}`);
      if (stored !== undefined) deltas.push(Math.abs(stored - ratingElo));
    }
  }
  deltas.sort((a, b) => a - b);
  const storedRatings = new Map(state.ratings.map((row) => [row.playerId, row.ratingElo]));
  const movers = diff.ratingUpdates
    .map((update) => {
      const before = storedRatings.get(update.playerId) ?? null;
      return { playerId: update.playerId, before, after: update.ratingElo, change: update.ratingElo - (before ?? 0) };
    })
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
    .slice(0, 10);
  const names = await playerNames(
    db,
    movers.map((row) => row.playerId),
  );

  const summary = {
    game: code,
    gameType,
    matches: computed.matchCount,
    games: computed.gameCount,
    players: computed.players.size,
    iterations: computed.iterations,
    converged: computed.converged,
    computeMs,
    historyRows: [...computed.players.values()].reduce((sum, days) => sum + days.length, 0),
    storedHistoryRows: state.history.length,
    inserts: diff.inserts,
    updates: diff.updates,
    deletes: diff.deletes.length,
    ratingUpdates: diff.ratingUpdates.length,
    medianDeltaElo: Number(quantile(deltas, 0.5).toFixed(3)),
    p95DeltaElo: Number(quantile(deltas, 0.95).toFixed(3)),
    maxDeltaElo: Number((deltas.at(-1) ?? 0).toFixed(3)),
    // Shown as the website shows WHR: 1000 + RatingWHR.
    largestChanges: movers.map((row) => ({
      player: names.get(row.playerId) ?? row.playerId,
      before: row.before === null ? null : Math.round(1000 + row.before),
      after: Math.round(1000 + row.after),
      change: Number(row.change.toFixed(1)),
    })),
  };
  if (!computed.converged) {
    throw new Error(`${code}: WHR did not converge after ${String(computed.iterations)} iterations; nothing written`);
  }
  if (!apply) return { ...summary, written: null };
  const written = rebuild
    ? await rebuildGame(db, gameType, buildRebuildState({ computed: computed.players, existingRatings: state.ratings }))
    : await applyDiff(db, gameType, diff);
  return { ...summary, written };
}

async function legacyStats(db: Database) {
  const pending = await db.rows(sql`
    SELECT sync.ModeCode,
      COUNT(*) AS PendingRows,
      SUM(CASE
        WHEN sync.ModeCode = '1v1' AND legacy.Notes = CONCAT('CompetitiveRatedMatch:', sync.RatedMatchId) THEN 1
        WHEN sync.ModeCode = '2v2' AND legacyMulti.Tournament = 'Competitive Rated'
          AND legacyMulti.Channel = CONCAT('Competitive Rated ', game.Code, ' ', sync.ModeCode, ' #', sync.MatchNumber) THEN 1
        ELSE 0
      END) AS MirrorsToCount
    FROM rocci121_toby.CompetitiveWhrSync sync
    INNER JOIN rocci121_toby.CompetitiveGame game ON game.Id = sync.GameId
    LEFT JOIN dbo.Match legacy ON legacy.[Match] = sync.LegacyMatchId
    LEFT JOIN dbo.MultiMatch legacyMulti ON legacyMulti.ID = sync.LegacyMultiMatchId
    WHERE sync.SyncStatus = 'synced' AND sync.LegacyStatsAppliedAtUtc IS NULL
    GROUP BY sync.ModeCode;
  `);
  if (!apply) return { pending, applied: null };
  return { pending, applied: await underRunnerLock(db, () => applyPendingLegacyStats(db)) };
}

async function status(db: Database) {
  const [
    summary = [],
    syncStatuses = [],
    runnerStatuses = [],
    whrFreshness = [],
    legacyStatsPending = [],
    recentRows = [],
  ] = await db.sets(sql`
      SELECT 'completed_rated_matches' AS Metric, COUNT(*) AS [Count]
      FROM rocci121_toby.RatedMatch WHERE Status = 'completed' AND CompletedAtUtc IS NOT NULL
      UNION ALL
      SELECT 'whr_sync_rows', COUNT(*) FROM rocci121_toby.CompetitiveWhrSync
      UNION ALL
      SELECT 'completed_without_sync', COUNT(*)
      FROM rocci121_toby.RatedMatch rm
      LEFT JOIN rocci121_toby.CompetitiveWhrSync sync ON sync.RatedMatchId = rm.Id
      WHERE rm.Status = 'completed' AND rm.CompletedAtUtc IS NOT NULL AND sync.Id IS NULL;

      SELECT SyncStatus, COUNT(*) AS [Count] FROM rocci121_toby.CompetitiveWhrSync GROUP BY SyncStatus ORDER BY SyncStatus;

      SELECT WhrRunnerStatus, COUNT(*) AS [Count]
      FROM rocci121_toby.CompetitiveWhrSync GROUP BY WhrRunnerStatus ORDER BY WhrRunnerStatus;

      -- Every (player, day) with a counted 1v1 result needs exactly one history row.
      WITH resultDays AS (
        SELECT GameType, Player1 AS Player, CAST(MatchDate AS date) AS MatchDay
        FROM dbo.Match WHERE FutureMatch = 0 AND P1Wins + P1Losses > 0
        UNION
        SELECT GameType, Player2, CAST(MatchDate AS date)
        FROM dbo.Match WHERE FutureMatch = 0 AND P1Wins + P1Losses > 0
      ),
      historyDays AS (
        SELECT GameType, Player, CAST(MatchDate AS date) AS MatchDay FROM dbo.WhrRatingHistory
      )
      SELECT games.GameType,
        (SELECT MAX(MatchDay) FROM resultDays r WHERE r.GameType = games.GameType) AS LastResultDay,
        (SELECT MAX(MatchDay) FROM historyDays h WHERE h.GameType = games.GameType) AS LastWhrDay,
        (SELECT COUNT(*) FROM resultDays r WHERE r.GameType = games.GameType
          AND NOT EXISTS (
            SELECT 1 FROM historyDays h WHERE h.GameType = r.GameType AND h.Player = r.Player AND h.MatchDay = r.MatchDay
          )) AS ResultDaysWithoutWhr,
        (SELECT COUNT(*) FROM historyDays h WHERE h.GameType = games.GameType
          AND NOT EXISTS (
            SELECT 1 FROM resultDays r WHERE r.GameType = h.GameType AND r.Player = h.Player AND r.MatchDay = h.MatchDay
          )) AS WhrDaysWithoutResult
      FROM (SELECT DISTINCT GameType FROM dbo.Match) games
      ORDER BY games.GameType;

      SELECT ModeCode, COUNT(*) AS [Count]
      FROM rocci121_toby.CompetitiveWhrSync
      WHERE SyncStatus = 'synced' AND LegacyStatsAppliedAtUtc IS NULL
      GROUP BY ModeCode;

      SELECT TOP 20 Id, RatedMatchId, GameId, ModeCode, MatchNumber, SyncStatus, WhrRunnerStatus, AttemptCount, LastError,
        UpdatedAtUtc
      FROM rocci121_toby.CompetitiveWhrSync
      ORDER BY UpdatedAtUtc DESC, Id DESC;
    `);
  return { summary, syncStatuses, runnerStatuses, whrFreshness, legacyStatsPending, recentRows };
}

await runOperation("ops:whr", async ({ database }) => {
  switch (command) {
    case "recalc":
    case "rebuild": {
      const games = gameTypes();
      const run = async () => {
        const results = [];
        for (const gameType of games) results.push(await recalculate(database, gameType, command === "rebuild"));
        return results;
      };
      const results = apply ? await underRunnerLock(database, run) : await run();
      return { command, apply, games: results, note: apply ? null : "Dry run. Re-run with --apply to write." };
    }
    case "legacy-stats":
      return { command, apply, ...(await legacyStats(database)) };
    case "status":
      return status(database);
    default:
      throw new Error("Usage: npm run ops:whr -- <recalc|rebuild|legacy-stats|status> [--game <code>] [--apply]");
  }
});
