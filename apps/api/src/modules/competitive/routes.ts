// The engine's internal routes for futbot (docs/adr/0020). Outside /api/: nginx proxies only /api/, so only containers on
// the Docker networks reach them, and only with COMPETITIVE_INTERNAL_SECRET; anything else (no secret configured, a
// wrong one) looks like a path that does not exist.
//
// Every answer futbot must act on carries an engine code: 409 MATCH_CANCELLED / SEASON_CLOSED (never rated: futbot drops
// the result), 404 MATCH_NOT_FOUND, 409 MATCH_NOT_READY, 422 REPORT_REFUSED / ROLLBACK_REFUSED and 500 ENGINE_ERROR
// (deterministic: futbot's failure path). 503 ENGINE_BUSY / DB_UNAVAILABLE mean "send it again later"; futbot treats any
// answer without an engine code the same way (a route that is off, a backend being replaced), so a misconfiguration
// can never lose a result.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendNotFound } from "../../http/errors.ts";
import { secretMatches } from "../../http/internal-auth.ts";
import { sendNoStore, type RouteContext } from "../../http/route-context.ts";
import { isDatabaseUnavailable, sqlErrorNumber } from "../../lib/sql-errors.ts";
import { CompetitiveLockBusyError, ReportRefusedError, RollbackRefusedError } from "./errors.ts";
import type { CompletionOutcome, EngineChange, MatchResult } from "./match-rating.ts";
import type { ManualReport, ReportPlayer } from "./reports.ts";
import type { RollbackSummary } from "./rollback.ts";

export const COMPETITIVE_INTERNAL_PREFIX = "/internal/competitive";
const DISCORD_ID = /^\d{15,20}$/;
const GAME_IDS = new Set([1, 2, 3]);

function answer(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return sendNoStore(reply, { error: message, code }, status);
}

/** A failure that is not the request's fault (a lock held, the database away): futbot sends it again later. */
function isUnavailable(error: unknown): boolean {
  return error instanceof CompetitiveLockBusyError || isDatabaseUnavailable(error);
}

function unavailable(reply: FastifyReply, error: unknown): FastifyReply {
  return error instanceof CompetitiveLockBusyError
    ? answer(reply, 503, "ENGINE_BUSY", "A season step or a rollback holds the rating; try again shortly.")
    : answer(reply, 503, "DB_UNAVAILABLE", "The database is not reachable right now.");
}

function toChangeBody(change: EngineChange) {
  return {
    rated_match_id: change.ratedMatchId,
    player_id: change.playerId,
    discord_id: change.discordId,
    team_number: change.teamNumber,
    outcome: change.outcome,
    elo_before: change.eloBefore,
    elo_after: change.eloAfter,
    elo_delta: change.eloDelta,
    rank_before: change.rankBefore,
    rank_after: change.rankAfter,
    placement_before: change.placementBefore,
    placement_after: change.placementAfter,
    placement_complete: change.placementComplete,
    placement_games_left: change.placementGamesLeft,
  };
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function parseResult(body: Record<string, unknown>): MatchResult | null {
  const winner = body.winner_team_number;
  const team1Score = nonNegativeInt(body.team1_score);
  const team2Score = nonNegativeInt(body.team2_score);
  const home = positiveInt(body.home_team_number);
  const away = positiveInt(body.away_team_number);
  if ((winner !== 1 && winner !== 2) || team1Score === null || team2Score === null || !home || !away) return null;
  return {
    winnerTeamNumber: winner,
    team1Score,
    team2Score,
    homeTeamNumber: home,
    awayTeamNumber: away,
    seasonId: positiveInt(body.season_id),
  };
}

function parsePlayers(value: unknown): ReportPlayer[] | null {
  if (!Array.isArray(value)) return null;
  const players: ReportPlayer[] = [];
  for (const entry of value as unknown[]) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const discordId = typeof record.discord_id === "string" ? record.discord_id : "";
    const name = text(record.name, 100);
    if (!DISCORD_ID.test(discordId) || name === null) return null;
    players.push({ discordId, name });
  }
  return players;
}

function parseReport(body: Record<string, unknown>): ManualReport | null {
  const gameId = positiveInt(body.game_id);
  const mode = body.mode;
  const team1 = parsePlayers(body.team1);
  const team2 = parsePlayers(body.team2);
  const team1Score = nonNegativeInt(body.team1_score);
  const team2Score = nonNegativeInt(body.team2_score);
  const channelName = text(body.channel_name, 255);
  const channelId = body.channel_id === null || body.channel_id === undefined ? null : text(body.channel_id, 50);
  const guildId = body.guild_id === null || body.guild_id === undefined ? null : text(body.guild_id, 50);
  const tournament = text(body.tournament ?? "", 100);
  const stage = text(body.stage ?? "", 100);
  const setUri = text(body.set_uri ?? "", 256);
  if (
    !gameId ||
    !GAME_IDS.has(gameId) ||
    (mode !== "1v1" && mode !== "2v2") ||
    !team1 ||
    !team2 ||
    team1Score === null ||
    team2Score === null ||
    channelName === null ||
    (body.channel_id != null && channelId === null) ||
    (body.guild_id != null && guildId === null) ||
    tournament === null ||
    stage === null ||
    setUri === null
  ) {
    return null;
  }
  return {
    gameId,
    mode,
    team1,
    team2,
    team1Score,
    team2Score,
    channelName,
    channelId,
    guildId,
    tournament,
    stage,
    setUri,
  };
}

function toRollbackBody(summary: RollbackSummary) {
  return {
    status: summary.status,
    already_rolled_back: summary.alreadyRolledBack,
    rollback_id: summary.rollbackId,
    season_id: summary.seasonId,
    game_id: summary.gameId,
    game_code: summary.gameCode,
    mode: summary.mode,
    match_id: summary.matchId,
    match_code: summary.matchCode,
    match_number: summary.matchNumber,
    thread_id: summary.threadId,
    thread_url: summary.threadUrl,
    reason: summary.reason,
    rolled_back_by_discord_id: summary.rolledBackByDiscordId,
    thread_notice_message_id: summary.threadNoticeMessageId,
    thread_finalize_status: summary.threadFinalizeStatus,
    snapshot_count: summary.snapshotCount,
    replayed_match_count: summary.replayedMatchCount,
    recalculated_change_count: summary.recalculatedChangeCount,
    recalculated_reward_count: summary.recalculatedRewardCount,
    recalculated_award_result_count: summary.recalculatedAwardResultCount,
    changes: summary.changes.map(toChangeBody),
    current_ratings: summary.currentRatings.map((rating) => ({
      player_id: rating.playerId,
      discord_id: rating.discordId,
      player_name: rating.playerName,
      team_number: rating.teamNumber,
      current_elo: rating.currentElo,
      current_rank_number: rating.currentRankNumber,
    })),
    whr_sync: summary.whrSync && {
      sync_status: summary.whrSync.syncStatus,
      legacy_match_id: "legacyMatchId" in summary.whrSync ? summary.whrSync.legacyMatchId : null,
      legacy_multi_match_id: "legacyMultiMatchId" in summary.whrSync ? summary.whrSync.legacyMultiMatchId : null,
      last_error: summary.whrSync.lastError ?? null,
    },
    db_verification: {
      verified: summary.dbVerification.verified,
      errors: summary.dbVerification.errors,
      match_status: summary.dbVerification.matchStatus,
      rollback_snapshot_count: summary.dbVerification.rollbackSnapshotCount,
      current_change_count: summary.dbVerification.currentChangeCount,
      whr_sync_status: summary.dbVerification.whrSyncStatus,
    },
  };
}

function completionReply(reply: FastifyReply, outcome: CompletionOutcome): FastifyReply {
  switch (outcome.status) {
    case "rated":
    case "already_rated":
      return sendNoStore(reply, {
        status: outcome.status,
        season_id: outcome.match.seasonId,
        season_name: outcome.match.seasonName,
        match: {
          id: outcome.match.id,
          game_id: outcome.match.gameId,
          game_code: outcome.match.gameCode,
          mode: outcome.match.mode,
          match_number: outcome.match.matchNumber,
        },
        changes: outcome.changes.map(toChangeBody),
      });
    case "not_found":
      return answer(reply, 404, "MATCH_NOT_FOUND", "No rated match has this id.");
    case "cancelled":
      return answer(reply, 409, "MATCH_CANCELLED", "The rated match is cancelled; its result is not rated.");
    case "season_closed":
      return answer(reply, 409, "SEASON_CLOSED", "The rated match's season is over; its result is not rated.");
    case "not_ready":
      return answer(reply, 409, "MATCH_NOT_READY", "The rated match has no participants yet.");
    case "season_mismatch":
      return answer(reply, 409, "SEASON_MISMATCH", "The rated match belongs to another season.");
  }
}

export function registerCompetitiveRoutes(app: FastifyInstance, { config, data }: RouteContext): void {
  const engine = data.competitive;
  /** Only with the secret, and only when the engine exists; otherwise an unknown path. */
  const allowed = (request: FastifyRequest): boolean =>
    Boolean(engine) && secretMatches(request.headers.authorization, config.competitive.internalSecret);

  app.post<{ Params: { ratedMatchId: string } }>(
    `${COMPETITIVE_INTERNAL_PREFIX}/matches/:ratedMatchId/complete`,
    async (request, reply) => {
      if (!engine || !allowed(request)) return sendNotFound(reply);
      const ratedMatchId = /^\d{1,10}$/.test(request.params.ratedMatchId) ? Number(request.params.ratedMatchId) : 0;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const result = parseResult(body);
      if (!ratedMatchId || !result) {
        return answer(
          reply,
          400,
          "BAD_REQUEST",
          "Send winner_team_number, team1_score, team2_score, home_team_number, away_team_number.",
        );
      }
      let outcome: CompletionOutcome;
      try {
        outcome = await engine.completeMatch(ratedMatchId, result);
      } catch (error) {
        if (isUnavailable(error)) return unavailable(reply, error);
        request.log.error(
          { err: error, competitive: { rated_match_id: ratedMatchId } },
          "[competitive] Match completion failed",
        );
        return answer(reply, 500, "ENGINE_ERROR", "The match could not be rated.");
      }
      request.log.info(
        { competitive: { rated_match_id: ratedMatchId, status: outcome.status } },
        "[competitive] Match completion",
      );
      return completionReply(reply, outcome);
    },
  );

  app.post(`${COMPETITIVE_INTERNAL_PREFIX}/reports`, async (request, reply) => {
    if (!engine || !allowed(request)) return sendNotFound(reply);
    const report = parseReport((request.body ?? {}) as Record<string, unknown>);
    if (!report) return answer(reply, 400, "BAD_REQUEST", "The report is incomplete.");
    let reported: Awaited<ReturnType<typeof engine.reportMatch>>;
    try {
      reported = await engine.reportMatch(report);
    } catch (error) {
      if (error instanceof ReportRefusedError) return answer(reply, 422, "REPORT_REFUSED", error.message);
      if (isUnavailable(error)) return unavailable(reply, error);
      // The legacy procedures THROW their own messages (a player missing, a duplicate player); futbot shows them.
      const number = sqlErrorNumber(error);
      if (number !== null && number >= 50000 && error instanceof Error) {
        return answer(reply, 422, "REPORT_REFUSED", error.message);
      }
      request.log.error({ err: error }, "[competitive] Report failed");
      return answer(reply, 500, "ENGINE_ERROR", "The report could not be stored.");
    }
    const { match, changes } = reported;
    request.log.info({ competitive: { rated_match_id: match.id, report: true } }, "[competitive] Report rated");
    return sendNoStore(reply, {
      season_id: match.seasonId,
      season_name: match.seasonName,
      match: {
        id: match.id,
        game_id: match.gameId,
        game_code: match.gameCode,
        mode: match.mode,
        match_number: match.matchNumber,
        season_match_number: match.seasonMatchNumber,
        legacy_match_id: match.legacyMatchId,
        legacy_multi_match_id: match.legacyMultiMatchId,
      },
      changes: changes.map(toChangeBody),
    });
  });

  app.post(`${COMPETITIVE_INTERNAL_PREFIX}/rollbacks`, async (request, reply) => {
    if (!engine || !allowed(request)) return sendNotFound(reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const gameId = positiveInt(body.game_id);
    const matchNumber = positiveInt(body.match_number);
    const mode = body.mode;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const staff = typeof body.rolled_back_by_discord_id === "string" ? body.rolled_back_by_discord_id : "";
    if (
      !gameId ||
      !GAME_IDS.has(gameId) ||
      !matchNumber ||
      (mode !== "1v1" && mode !== "2v2") ||
      reason.length < 3 ||
      reason.length > 500 ||
      !DISCORD_ID.test(staff)
    ) {
      return answer(
        reply,
        400,
        "BAD_REQUEST",
        "Send game_id, mode, match_number, reason and rolled_back_by_discord_id.",
      );
    }
    let summary: RollbackSummary | null;
    try {
      summary = await engine.rollbackMatch({ gameId, mode, matchNumber, reason, rolledBackByDiscordId: staff });
    } catch (error) {
      if (error instanceof RollbackRefusedError) return answer(reply, 422, "ROLLBACK_REFUSED", error.message);
      if (isUnavailable(error)) return unavailable(reply, error);
      request.log.error({ err: error }, "[competitive] Rollback failed");
      return answer(reply, 500, "ENGINE_ERROR", "The rollback could not be done.");
    }
    if (!summary) return answer(reply, 404, "MATCH_NOT_FOUND", "No rated match has this number.");
    request.log.info(
      { competitive: { rated_match_id: summary.matchId, rollback_id: summary.rollbackId, status: summary.status } },
      "[competitive] Rollback",
    );
    return sendNoStore(reply, toRollbackBody(summary));
  });
}
