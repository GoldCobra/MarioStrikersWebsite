// SQL of the season rewards page (docs/adr/0018): what futbot wrote when it completed a season. Only completed seasons
// are read, so a running or ending season never reaches the page; only 1v1, as on player profiles (the players'
// repository builds the award and game order both use).

import type { Queries } from "../../db/database.ts";
import { sql } from "../../db/sql.ts";
import { buildSeasonAwardOrderCase, buildSeasonGameOrderCase } from "../players/repository.ts";
import { buildSeasonRewards, type SeasonRewardsData, type SeasonRewardsRecordsets } from "./service.ts";

/** CompetitiveSeasonRewardEarned.TierOrder of Strikers Titan (packages/shared/src/ranks.ts). */
export const TITAN_TIER_ORDER = 7;

const COMPLETED = sql`season.LifecycleStatus = 'completed'`;

/** Every completed season's rewards, for the public data cache. */
export async function getSeasonRewards(db: Queries): Promise<SeasonRewardsData> {
  return buildSeasonRewards(await fetchSeasonRewards(db));
}

export async function fetchSeasonRewards(db: Queries): Promise<SeasonRewardsRecordsets> {
  const [seasons = [], awards = [], titans = []] = await db.sets(sql`
    SELECT season.Id, season.SeasonNumber, season.DisplayName, season.StartDateUtc, season.EndDateUtc
    FROM rocci121_toby.CompetitiveSeason season
    WHERE ${COMPLETED}
    ORDER BY season.EndDateUtc DESC, season.Id DESC;

    SELECT result.SeasonId, result.GameId, result.AwardCode, result.AwardName, result.RankPosition,
      result.MetricValue, result.MetricLabel, player.ID AS PlayerId, player.Name AS PlayerName, player.HideStats,
      snapshot.FinalRankNumber
    FROM rocci121_toby.CompetitiveSeasonAwardResult result
    INNER JOIN rocci121_toby.CompetitiveSeason season ON season.Id = result.SeasonId
    INNER JOIN rocci121_toby.CompetitiveSeasonAwardResultPlayer resultPlayer ON resultPlayer.AwardResultId = result.Id
    INNER JOIN dbo.Player player ON player.ID = resultPlayer.PlayerId
    OUTER APPLY (
      SELECT TOP (1) snap.FinalRankNumber
      FROM rocci121_toby.CompetitiveSeasonSnapshot snap
      WHERE snap.SeasonId = result.SeasonId AND snap.PlayerId = resultPlayer.PlayerId
        AND snap.GameId = result.GameId AND snap.ModeCode = result.ModeCode
      ORDER BY snap.Id DESC
    ) snapshot
    WHERE ${COMPLETED}
      AND result.ModeCode = '1v1'
    ORDER BY result.SeasonId, ${buildSeasonGameOrderCase()}, ${buildSeasonAwardOrderCase()}, result.AwardCode,
      result.RankPosition, result.Id, resultPlayer.SlotNumber;

    SELECT DISTINCT earned.SeasonId, earned.GameId, player.ID AS PlayerId, player.Name AS PlayerName, player.HideStats
    FROM rocci121_toby.CompetitiveSeasonRewardEarned earned
    INNER JOIN rocci121_toby.CompetitiveSeason season ON season.Id = earned.SeasonId
    INNER JOIN dbo.Player player ON player.ID = earned.PlayerId
    WHERE ${COMPLETED}
      AND earned.TierOrder = ${TITAN_TIER_ORDER};
  `);
  return { seasons, awards, titans };
}
