// npm run ops:competitive-parity [-- --msc-rules-from <season id>]: recomputes every stored rating change
// (CompetitiveRatingChange of completed and rolled back matches) with the website's rating code
// (modules/competitive/rating.ts) from the stored ratings before each match, read only, and reports where the stored
// numbers differ: the proof that the website rates as futbot does, and that futbot's rollback rebuild, which recomputes
// a whole partition, would not move a rating the website wrote. MSC 1v1 of seasons from --msc-rules-from on follows the
// MSC 1v1 placement (docs/adr/0019); everything else futbot's standard placement. Ranks are compared in the active
// season only: the thresholds changed in the past without rewriting older rows.

import type { Row } from "../db/database.ts";
import { sql } from "../db/sql.ts";
import {
  MSC_GAME_ID,
  MSC_ONE_V_ONE_PLACEMENT,
  STANDARD_PLACEMENT,
  ratePlayer,
  type RankThreshold,
} from "../modules/competitive/rating.ts";
import { runOperation } from "./run-operation.ts";

/** The decimal(10,4) columns round to 4 places; futbot's rebuild chains unrounded values, a little more. */
const ELO_TOLERANCE = 0.0002;

interface ChangeRow extends Row {
  match_id: number;
  team: number;
  outcome: string;
  elo_before: number;
  elo_after: number;
  rank_after: number;
  placement_before: number;
  placement_after: number;
  game_id: number;
  mode: string;
  season_id: number;
  active_season: boolean;
}

interface PartitionReport {
  rows: number;
  elo_mismatches: number;
  max_elo_difference: number;
  placement_mismatches: number;
  rank_mismatches: number;
  samples: string[];
}

const argv = process.argv.slice(2);
const fromIndex = argv.indexOf("--msc-rules-from");
const mscRulesFrom = fromIndex >= 0 ? Number(argv[fromIndex + 1]) : Number.POSITIVE_INFINITY;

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
    SELECT change.RatedMatchId AS match_id, change.TeamNumber AS team, change.Outcome AS outcome,
      change.EloBefore AS elo_before, change.EloAfter AS elo_after, change.RankAfter AS rank_after,
      change.PlacementBefore AS placement_before, change.PlacementAfter AS placement_after,
      rated.GameId AS game_id, rated.ModeCode AS mode, rated.SeasonId AS season_id, season.IsActive AS active_season
    FROM rocci121_toby.CompetitiveRatingChange change
    INNER JOIN rocci121_toby.RatedMatch rated ON rated.Id = change.RatedMatchId
    INNER JOIN rocci121_toby.CompetitiveSeason season ON season.Id = rated.SeasonId
    WHERE rated.Status IN ('completed', 'rolled_back')
    ORDER BY change.RatedMatchId, change.TeamNumber;
  `);
  const byMatch = new Map<number, ChangeRow[]>();
  for (const row of rows) byMatch.set(row.match_id, [...(byMatch.get(row.match_id) ?? []), row]);
  const partitions = new Map<string, PartitionReport>();
  for (const row of rows) {
    const key = `season ${String(row.season_id)} game ${String(row.game_id)} ${row.mode}`;
    const report = partitions.get(key) ?? {
      rows: 0,
      elo_mismatches: 0,
      max_elo_difference: 0,
      placement_mismatches: 0,
      rank_mismatches: 0,
      samples: [],
    };
    partitions.set(key, report);
    report.rows += 1;
    const opponents = (byMatch.get(row.match_id) ?? []).filter((other) => other.team !== row.team);
    if (!opponents.length) {
      report.samples.push(`match ${String(row.match_id)}: no opponent rows`);
      continue;
    }
    const opponentElo = opponents.reduce((sum, other) => sum + other.elo_before, 0) / opponents.length;
    const rules =
      row.game_id === MSC_GAME_ID && row.mode === "1v1" && row.season_id >= mscRulesFrom
        ? MSC_ONE_V_ONE_PLACEMENT
        : STANDARD_PLACEMENT;
    const result = ratePlayer(
      {
        elo: row.elo_before,
        rankNumber: 0,
        placementPlayed: row.placement_before,
        placementComplete: row.placement_before >= 5,
        peakElo: row.elo_before,
        peakRankNumber: 0,
      },
      opponentElo,
      row.outcome === "win",
      thresholds,
      rules,
    );
    const difference = Math.abs(result.eloAfter - row.elo_after);
    report.max_elo_difference = Math.max(report.max_elo_difference, Number(difference.toFixed(6)));
    const eloOff = difference > ELO_TOLERANCE;
    const placementOff = result.placementAfter !== row.placement_after;
    const rankOff = row.active_season && result.rankAfter !== row.rank_after;
    report.elo_mismatches += eloOff ? 1 : 0;
    report.placement_mismatches += placementOff ? 1 : 0;
    report.rank_mismatches += rankOff ? 1 : 0;
    if ((eloOff || placementOff || rankOff) && report.samples.length < 5) {
      report.samples.push(
        `match ${String(row.match_id)} team ${String(row.team)}: stored ${String(row.elo_after)} rank ` +
          `${String(row.rank_after)}, computed ${result.eloAfter.toFixed(4)} rank ${String(result.rankAfter)}`,
      );
    }
  }
  const totals = [...partitions.values()].reduce(
    (sum, report) => ({
      rows: sum.rows + report.rows,
      mismatches: sum.mismatches + report.elo_mismatches + report.placement_mismatches + report.rank_mismatches,
    }),
    { rows: 0, mismatches: 0 },
  );
  return {
    msc_rules_from: Number.isFinite(mscRulesFrom) ? mscRulesFrom : null,
    ...totals,
    partitions: Object.fromEntries(partitions),
  };
});
