// npm run ops:competitive-parity: read only. Recomputes the stored rating changes (CompetitiveRatingChange) with the
// website's rating code (modules/competitive/rating.ts) and reports where the stored numbers differ, two ways:
// - per row, each change of a completed or rolled back match from its own stored rating before the match: the proof
//   that the website rates as futbot does;
// - chained, each partition as futbot's rollback rebuild replays it (competitiveRatingDao _rebuildRatingPartitionCore):
//   every player starts from their first change row, the completed matches follow in completion order, each from the
//   ratings the matches before it left: the proof that a rebuild would not move a stored rating.
// Each partition follows its placement rules (placementRulesFor, docs/adr/0019). Placement counts are compared while
// placement runs only: a finished placement keeps the count as stored. Ranks are compared in the active season only:
// the thresholds changed in the past without rewriting older rows.

import type { Row } from "../db/database.ts";
import { sql } from "../db/sql.ts";
import {
  PLACEMENT_MATCHES,
  placementRulesFor,
  ratePlayer,
  type PlayerRating,
  type RankThreshold,
} from "../modules/competitive/rating.ts";
import { runOperation } from "./run-operation.ts";

/** The decimal(10,4) columns round to 4 places; futbot's rebuild chains unrounded values, a little more. */
const ELO_TOLERANCE = 0.0002;
/** A chain carries the rounding of every stored step along; a broken chain is off by whole points. */
const CHAIN_TOLERANCE = 0.01;
const SAMPLES = 5;

interface ChangeRow extends Row {
  match_id: number;
  player_id: number;
  team: number;
  outcome: string;
  elo_before: number;
  elo_after: number;
  rank_before: number;
  rank_after: number;
  placement_before: number;
  placement_after: number;
  game_id: number;
  mode: string;
  season_id: number;
  status: string;
  active_season: boolean;
}

interface PartitionReport {
  rows: number;
  elo_mismatches: number;
  max_elo_difference: number;
  placement_mismatches: number;
  rank_mismatches: number;
  chain_mismatches: number;
  max_chain_difference: number;
  samples: string[];
}

function sample(report: PartitionReport, line: string): void {
  if (report.samples.length < SAMPLES) report.samples.push(line);
}

function rounded(value: number): number {
  return Number(value.toFixed(6));
}

/** Each change from its own stored rating before the match. */
function checkRows(rows: readonly ChangeRow[], thresholds: readonly RankThreshold[], report: PartitionReport): void {
  const byMatch = new Map<number, ChangeRow[]>();
  for (const row of rows) byMatch.set(row.match_id, [...(byMatch.get(row.match_id) ?? []), row]);
  for (const row of rows) {
    if (row.status !== "completed" && row.status !== "rolled_back") continue;
    report.rows += 1;
    const opponents = (byMatch.get(row.match_id) ?? []).filter((other) => other.team !== row.team);
    if (!opponents.length) {
      sample(report, `match ${String(row.match_id)}: no opponent rows`);
      continue;
    }
    const opponentElo = opponents.reduce((sum, other) => sum + other.elo_before, 0) / opponents.length;
    const result = ratePlayer(
      {
        elo: row.elo_before,
        rankNumber: 0,
        placementPlayed: row.placement_before,
        placementComplete: row.placement_before >= PLACEMENT_MATCHES,
        peakElo: row.elo_before,
        peakRankNumber: 0,
      },
      opponentElo,
      row.outcome === "win",
      thresholds,
      placementRulesFor(row.game_id, row.mode, row.season_id),
    );
    const difference = Math.abs(result.eloAfter - row.elo_after);
    report.max_elo_difference = Math.max(report.max_elo_difference, rounded(difference));
    const eloOff = difference > ELO_TOLERANCE;
    const placementOff = row.placement_before < PLACEMENT_MATCHES && result.placementAfter !== row.placement_after;
    const rankOff = row.active_season && result.rankAfter !== row.rank_after;
    report.elo_mismatches += eloOff ? 1 : 0;
    report.placement_mismatches += placementOff ? 1 : 0;
    report.rank_mismatches += rankOff ? 1 : 0;
    if (eloOff || placementOff || rankOff) {
      sample(
        report,
        `match ${String(row.match_id)} team ${String(row.team)}: stored ${String(row.elo_after)} rank ` +
          `${String(row.rank_after)}, computed ${result.eloAfter.toFixed(4)} rank ${String(result.rankAfter)}`,
      );
    }
  }
}

/** The partition replayed as futbot's rebuild replays it; rows in its order (completion time, match, change). */
function checkChain(rows: readonly ChangeRow[], thresholds: readonly RankThreshold[], report: PartitionReport): void {
  const [first] = rows;
  if (!first) return;
  const rules = placementRulesFor(first.game_id, first.mode, first.season_id);
  const states = new Map<number, PlayerRating>();
  for (const row of rows) {
    if (states.has(row.player_id)) continue;
    states.set(row.player_id, {
      elo: row.elo_before,
      rankNumber: row.rank_before,
      placementPlayed: row.placement_before,
      placementComplete: row.placement_before >= PLACEMENT_MATCHES,
      peakElo: row.elo_before,
      peakRankNumber: row.rank_before,
    });
  }
  const stateOf = (playerId: number): PlayerRating => {
    const state = states.get(playerId);
    if (!state) throw new Error(`Player ${String(playerId)} has no rating to replay from`);
    return state;
  };
  const matches = new Map<number, ChangeRow[]>();
  for (const row of rows) {
    if (row.status === "completed") matches.set(row.match_id, [...(matches.get(row.match_id) ?? []), row]);
  }
  for (const [matchId, sides] of matches) {
    const average = (team: number): number => {
      const members = sides.filter((side) => side.team === team);
      return members.reduce((sum, side) => sum + stateOf(side.player_id).elo, 0) / members.length;
    };
    const results = sides.map((side) => {
      const state = stateOf(side.player_id);
      const result = ratePlayer(state, average(side.team === 1 ? 2 : 1), side.outcome === "win", thresholds, rules);
      const difference = Math.abs(result.eloAfter - side.elo_after);
      report.max_chain_difference = Math.max(report.max_chain_difference, rounded(difference));
      const placementOff = state.placementPlayed < PLACEMENT_MATCHES && result.placementAfter !== side.placement_after;
      if (difference > CHAIN_TOLERANCE || placementOff) {
        report.chain_mismatches += 1;
        sample(
          report,
          `chain: match ${String(matchId)} player ${String(side.player_id)}: stored ${String(side.elo_after)}, ` +
            `rebuilt ${result.eloAfter.toFixed(4)}`,
        );
      }
      return { side, result };
    });
    for (const { side, result } of results) {
      states.set(side.player_id, {
        elo: result.eloAfter,
        rankNumber: result.rankAfter,
        placementPlayed: result.placementAfter,
        placementComplete: result.placementCompleteAfter,
        peakElo: result.peakEloAfter,
        peakRankNumber: result.peakRankAfter,
      });
    }
  }
}

await runOperation("ops:competitive-parity", async ({ database }) => {
  const thresholdRows = await database.rows<{ rank_number: number; min_elo: number }>(sql`
    SELECT RankNumber AS rank_number, MinElo AS min_elo
    FROM rocci121_toby.CompetitiveRankThreshold WHERE IsActive = 1 ORDER BY RankNumber;
  `);
  const thresholds: RankThreshold[] = thresholdRows.map((row) => ({
    rankNumber: row.rank_number,
    minElo: row.min_elo,
    isActive: true,
  }));
  const rows = await database.rows<ChangeRow>(sql`
    SELECT change.RatedMatchId AS match_id, change.PlayerId AS player_id, change.TeamNumber AS team,
      change.Outcome AS outcome, change.EloBefore AS elo_before, change.EloAfter AS elo_after,
      change.RankBefore AS rank_before, change.RankAfter AS rank_after, change.PlacementBefore AS placement_before,
      change.PlacementAfter AS placement_after, change.GameId AS game_id, change.ModeCode AS mode,
      change.SeasonId AS season_id, rated.Status AS status, season.IsActive AS active_season
    FROM rocci121_toby.CompetitiveRatingChange change
    INNER JOIN rocci121_toby.RatedMatch rated ON rated.Id = change.RatedMatchId
    INNER JOIN rocci121_toby.CompetitiveSeason season ON season.Id = change.SeasonId
    ORDER BY rated.CompletedAtUtc, rated.Id, change.Id;
  `);
  const byPartition = new Map<string, ChangeRow[]>();
  for (const row of rows) {
    const key = `season ${String(row.season_id)} game ${String(row.game_id)} ${row.mode}`;
    byPartition.set(key, [...(byPartition.get(key) ?? []), row]);
  }
  const partitions: Record<string, PartitionReport> = {};
  for (const [key, partitionRows] of byPartition) {
    const report: PartitionReport = {
      rows: 0,
      elo_mismatches: 0,
      max_elo_difference: 0,
      placement_mismatches: 0,
      rank_mismatches: 0,
      chain_mismatches: 0,
      max_chain_difference: 0,
      samples: [],
    };
    checkRows(partitionRows, thresholds, report);
    checkChain(partitionRows, thresholds, report);
    partitions[key] = report;
  }
  const reports = Object.values(partitions);
  return {
    rows: reports.reduce((sum, report) => sum + report.rows, 0),
    mismatches: reports.reduce(
      (sum, report) =>
        sum + report.elo_mismatches + report.placement_mismatches + report.rank_mismatches + report.chain_mismatches,
      0,
    ),
    partitions,
  };
});
