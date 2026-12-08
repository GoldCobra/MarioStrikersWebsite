// npm run ops:competitive-parity: read only. Recomputes the stored rating changes (CompetitiveRatingChange) with the
// website's rating code (modules/competitive/rating.ts) and reports where the stored numbers differ, two ways:
// - per row, each change of a completed or rolled back match from its own stored rating before the match: the proof
//   that the website rates as futbot does;
// - chained, each partition replayed exactly as a rollback rebuilds it (modules/competitive/replay.ts, futbot's
//   _rebuildRatingPartitionCore): every player starts from their first change row, the completed matches follow in
//   completion order, each from the ratings the matches before it left: the proof that a rebuild would not move a
//   stored rating.
// Each match follows the rules it was rated by (ratingRulesFor, docs/adr/0019): its season's placement, its time's K. Placement counts are compared while
// placement runs only: a finished placement keeps the count as stored. Ranks are compared in the active season only:
// the thresholds changed in the past without rewriting older rows.

import type { Row } from "../db/database.ts";
import { sql } from "../db/sql.ts";
import { PLACEMENT_MATCHES, ratePlayer, ratingRulesFor, type RankThreshold } from "../modules/competitive/rating.ts";
import { replayPartition, type CompletedMatch } from "../modules/competitive/replay.ts";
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
  completed_at: Date;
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
      ratingRulesFor({ seasonId: row.season_id, gameId: row.game_id }, row.completed_at),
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

/** The partition replayed as a rollback rebuilds it (replay.ts), against the stored change rows. */
function checkChain(
  rows: readonly ChangeRow[],
  matches: readonly CompletedMatch[],
  thresholds: readonly (RankThreshold & { tier: string | null })[],
  report: PartitionReport,
): void {
  const [first] = rows;
  if (!first) return;
  const replay = replayPartition({
    seasonId: first.season_id,
    gameId: first.game_id,
    mode: first.mode,
    thresholds,
    changes: rows.map((row) => ({
      ratedMatchId: row.match_id,
      playerId: row.player_id,
      eloBefore: row.elo_before,
      rankBefore: row.rank_before,
      placementBefore: row.placement_before,
    })),
    matches,
    writeFinalRewards: false,
  });
  const stored = new Map(rows.map((row) => [`${String(row.match_id)}:${String(row.player_id)}`, row]));
  for (const change of replay.changes) {
    const row = stored.get(`${String(change.ratedMatchId)}:${String(change.playerId)}`);
    if (!row) {
      report.chain_mismatches += 1;
      sample(
        report,
        `chain: match ${String(change.ratedMatchId)} player ${String(change.playerId)}: no stored change row`,
      );
      continue;
    }
    const difference = Math.abs(change.eloAfter - row.elo_after);
    report.max_chain_difference = Math.max(report.max_chain_difference, rounded(difference));
    const placementOff = change.placementBefore < PLACEMENT_MATCHES && change.placementAfter !== row.placement_after;
    if (difference > CHAIN_TOLERANCE || placementOff) {
      report.chain_mismatches += 1;
      sample(
        report,
        `chain: match ${String(change.ratedMatchId)} player ${String(change.playerId)}: stored ${String(row.elo_after)}, ` +
          `rebuilt ${change.eloAfter.toFixed(4)}`,
      );
    }
  }
}

await runOperation("ops:competitive-parity", async ({ database }) => {
  const thresholdRows = await database.rows<{ rank_number: number; min_elo: number; tier: string | null }>(sql`
    SELECT RankNumber AS rank_number, MinElo AS min_elo, Tier AS tier
    FROM rocci121_toby.CompetitiveRankThreshold WHERE IsActive = 1 ORDER BY RankNumber;
  `);
  const thresholds = thresholdRows.map((row) => ({
    rankNumber: row.rank_number,
    minElo: row.min_elo,
    tier: row.tier,
    isActive: true,
  }));
  const participantRows = await database.rows<{
    match_id: number;
    completed_at: Date;
    winner: number;
    season_id: number;
    game_id: number;
    mode: string;
    participant_id: number;
    player_id: number;
    team: number;
  }>(sql`
    SELECT rated.Id AS match_id, rated.CompletedAtUtc AS completed_at, rated.WinnerTeamNumber AS winner,
      rated.SeasonId AS season_id, rated.GameId AS game_id, rated.ModeCode AS mode, participant.Id AS participant_id,
      participant.PlayerId AS player_id, participant.TeamNumber AS team
    FROM rocci121_toby.RatedMatch rated
    INNER JOIN rocci121_toby.RatedMatchParticipant participant ON participant.RatedMatchId = rated.Id
    WHERE rated.Status = 'completed'
    ORDER BY rated.CompletedAtUtc, rated.Id, participant.TeamNumber, participant.Id;
  `);
  const matchesByPartition = new Map<string, CompletedMatch[]>();
  const matchById = new Map<
    number,
    { id: number; completedAt: Date; winnerTeamNumber: number; participants: CompletedMatch["participants"][number][] }
  >();
  for (const row of participantRows) {
    let match = matchById.get(row.match_id);
    if (!match) {
      match = { id: row.match_id, completedAt: row.completed_at, winnerTeamNumber: row.winner, participants: [] };
      matchById.set(row.match_id, match);
      const key = `season ${String(row.season_id)} game ${String(row.game_id)} ${row.mode}`;
      matchesByPartition.set(key, [...(matchesByPartition.get(key) ?? []), match]);
    }
    match.participants.push({ participantId: row.participant_id, playerId: row.player_id, teamNumber: row.team });
  }
  const rows = await database.rows<ChangeRow>(sql`
    SELECT change.RatedMatchId AS match_id, change.PlayerId AS player_id, change.TeamNumber AS team,
      change.Outcome AS outcome, change.EloBefore AS elo_before, change.EloAfter AS elo_after,
      change.RankBefore AS rank_before, change.RankAfter AS rank_after, change.PlacementBefore AS placement_before,
      change.PlacementAfter AS placement_after, change.GameId AS game_id, change.ModeCode AS mode,
      change.SeasonId AS season_id, rated.Status AS status, rated.CompletedAtUtc AS completed_at,
      season.IsActive AS active_season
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
    checkChain(partitionRows, matchesByPartition.get(key) ?? [], thresholds, report);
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
