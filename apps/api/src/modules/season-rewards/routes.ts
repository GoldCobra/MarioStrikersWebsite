import type { FastifyInstance } from "fastify";
import { SEASON_REWARDS_KEY } from "../../cache/public-data-keys.ts";
import { notFound } from "../../http/errors.ts";
import { rateLimit, sendPublicData, type RouteContext } from "../../http/route-context.ts";
import { findSeason, seasonList, withSiteNames } from "./service.ts";

/** A season number as the page's address carries it: digits only. */
function parseSeasonNumber(value: unknown): number | null {
  const text = typeof value === "string" ? value : "";
  if (!/^\d{1,4}$/.test(text)) return null;
  return Number(text);
}

export function registerSeasonRewardsRoutes(app: FastifyInstance, { config, data }: RouteContext): void {
  // The completed seasons for the page's dropdown, newest first; a running season is never among them.
  app.get("/api/season-rewards", rateLimit(config, 120), async (_request, reply) => {
    const cached = await data.publicData.get(SEASON_REWARDS_KEY);
    return sendPublicData(reply, cached, { seasons: seasonList(cached.payload) });
  });

  // One completed season's rewards per game. Any other number, a running season's too, is not found.
  app.get<{ Params: { season: string } }>(
    "/api/season-rewards/:season",
    rateLimit(config, 120),
    async (request, reply) => {
      const seasonNumber = parseSeasonNumber(request.params.season);
      const cached = await data.publicData.get(SEASON_REWARDS_KEY);
      const season = seasonNumber === null ? null : findSeason(cached.payload, seasonNumber);
      if (!season) throw notFound("Season not found.");
      return sendPublicData(reply, cached, { season: withSiteNames(season, data.siteName) });
    },
  );
}
