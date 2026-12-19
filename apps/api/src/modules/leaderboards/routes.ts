import type { FastifyInstance } from "fastify";
import {
  PUBLIC_LEADERBOARD_LIMIT,
  isLiveLeaderboard,
  isPublicLeaderboardVariant,
  leaderboardCacheKey,
} from "../../cache/public-data-keys.ts";
import { LIVE_DATA_CACHE_CONTROL, PUBLIC_DATA_CACHE_CONTROL } from "../../http/cache-control.ts";
import { rateLimit, sendPublicData, type RouteContext } from "../../http/route-context.ts";
import { assertGameAndMode, parseLimit, parseOffset } from "./params.ts";
import type { LeaderboardRow } from "./service.ts";

interface LeaderboardRequest {
  Params: { game: string; mode: string };
  Querystring: { limit?: unknown; offset?: unknown };
}

/** The first rows of a ladder in the shared cache. */
function cachedRows(payload: unknown, limit: number): LeaderboardRow[] {
  const rows = (payload as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as LeaderboardRow[]).slice(0, limit) : [];
}

/** The MSC 1v1 ladder changes with every Recharged RANKED match, so browsers do not keep it. */
function cacheControlOf(game: string, mode: string): string {
  return isLiveLeaderboard(game, mode) ? LIVE_DATA_CACHE_CONTROL : PUBLIC_DATA_CACHE_CONTROL;
}

export function registerLeaderboardRoutes(app: FastifyInstance, { config, data }: RouteContext): void {
  // Every player goes by their name on the site (docs/adr/0015).
  const body = (game: string, mode: string, rows: readonly LeaderboardRow[]) => ({
    game,
    mode,
    count: rows.length,
    rows: rows.map((row) => ({ ...row, display_name: data.siteName(row.player_id, row.display_name) })),
  });

  // The first 100 rows of the public ladders come from the shared cache; other slices read the database.
  app.get<LeaderboardRequest>("/api/leaderboards/:game/:mode", rateLimit(config, 120), async (request, reply) => {
    const { game, mode } = assertGameAndMode(request.params.game, request.params.mode);
    const limit = parseLimit(request.query.limit, config.leaderboardDefaultLimit, config.leaderboardMaxLimit);
    const offset = parseOffset(request.query.offset);
    if (offset === 0 && limit <= PUBLIC_LEADERBOARD_LIMIT && isPublicLeaderboardVariant(game, mode)) {
      const cached = await data.publicData.get(leaderboardCacheKey(game, mode));
      const rows = cachedRows(cached.payload, limit);
      return sendPublicData(reply, cached, body(game, mode, rows), cacheControlOf(game, mode));
    }
    const rows = await data.getLeaderboardRows({
      gameCode: game,
      modeCode: mode,
      limit: request.query.limit,
      offset: request.query.offset,
    });
    return reply.send(body(game, mode, rows));
  });

  app.get<LeaderboardRequest>("/api/leaderboards/:game/:mode/top", rateLimit(config, 120), async (request, reply) => {
    const { game, mode } = assertGameAndMode(request.params.game, request.params.mode);
    const limit = parseLimit(request.query.limit, 25, config.leaderboardMaxLimit);
    if (isPublicLeaderboardVariant(game, mode)) {
      const cached = await data.publicData.get(leaderboardCacheKey(game, mode));
      const rows = cachedRows(cached.payload, Math.min(limit, PUBLIC_LEADERBOARD_LIMIT));
      return sendPublicData(reply, cached, body(game, mode, rows), cacheControlOf(game, mode));
    }
    const rows = await data.getLeaderboardRows({
      gameCode: game,
      modeCode: mode,
      limit: Math.min(limit, 100),
      offset: 0,
    });
    return reply.send(body(game, mode, rows));
  });
}
