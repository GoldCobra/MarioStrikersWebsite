// The Recharged API (docs/adr/0016, docs/recharged-api.md): MSC rated for the Recharged WFC server, behind its keys.
// Without RECHARGED_API_KEYS none of these routes exists (an unknown path's 404); a wrong setting is logged and keeps
// them off instead of stopping the API. With keys, every route needs one ("Authorization: Bearer <key>", 401
// otherwise), checked in the scope's first hook, so a route added later cannot skip it. Limits count per key, after
// that check. The routes that act for a player, the Recharged login (POST /players, docs/adr/0017) and the title pick
// (PUT /players/title), need that player's Discord access token as well and exist only with
// RECHARGED_DISCORD_CLIENT_IDS. Recharged's moderation (GET /shame-titles, PUT /players/:discordId/shame-title,
// docs/adr/0021) acts with the key and names its moderator, as the server's own decision. A new report is rated in its own request (docs/adr/0019), so its answer carries both
// players' new standings, and each rating reloads the MSC ladder and the players list at once; a report that cannot be
// rated yet stays pending and is rated as soon as it can be (rater.ts). Each player's XP (docs/adr/0022) rides on the
// answers that are theirs: the login, both sides of a rated report, and GET /players/:discordId/xp; null while XP is
// not shown to the player, and never a reason for an answer to fail.

import type { FastifyInstance, FastifyRequest } from "fastify";
import { RECHARGED_RATING_DATASET_KEYS } from "../../cache/public-data-keys.ts";
import type { Config } from "../../config.ts";
import { NO_STORE } from "../../http/cache-control.ts";
import { HttpError, badRequest } from "../../http/errors.ts";
import { sendNoStore, type RouteContext } from "../../http/route-context.ts";
import { DiscordUnavailableError, type DiscordAuthorization } from "../auth/discord-oauth.ts";
import { findApiKey, parseApiKeys, type ApiKey } from "./keys.ts";
import { toXpResponse } from "../xp/service.ts";
import { accessTokenOf, checkAuthorization, parseDiscordClientIds, type LoginUser } from "./login.ts";
import { createReportRater } from "./rater.ts";
import {
  DISCORD_ID,
  MATCH_ID,
  ignoredXpFields,
  parseShameTitleChange,
  submitMatchReport,
  titleCodeOf,
  toMatchResponse,
  toPlayerResponse,
  toRanksResponse,
  toShameTitlesResponse,
  toTitlesResponse,
  type MatchStandings,
  type MatchXp,
  type StoredMatchReport,
} from "./service.ts";

export const RECHARGED_API_PREFIX = "/api/recharged/v1";

export function registerRechargedRoutes(app: FastifyInstance, { config, data }: RouteContext): void {
  const { keys, problems } = parseApiKeys(config.recharged.apiKeys);
  if (problems.length) {
    app.log.error({ settings: problems }, "[recharged] RECHARGED_API_KEYS is set, but the Recharged API stays off");
    return;
  }
  if (!keys.length) return;
  const login = parseDiscordClientIds(config.recharged.discordClientIds);
  if (login.problems.length) {
    app.log.error(
      { settings: login.problems },
      "[recharged] RECHARGED_DISCORD_CLIENT_IDS is set, but the Recharged login stays off",
    );
  }
  const clientIds = login.problems.length ? [] : login.ids;
  const store = data.recharged;
  const presented = new WeakMap<FastifyRequest, ApiKey>();
  const playerNotFound = (): HttpError =>
    new HttpError(404, "PLAYER_NOT_FOUND", "No player is linked to this Discord account.");
  /** Each rating has changed the MSC ladder and the players list: they reload at once. */
  const rater = createReportRater({
    store,
    log: app.log,
    onRated: () => {
      data.publicData.invalidate(RECHARGED_RATING_DATASET_KEYS);
    },
  });
  app.addHook("onReady", (done) => {
    rater.start();
    done();
  });
  app.addHook("onClose", (_instance, done) => {
    rater.stop();
    done();
  });
  /**
   * A report's answer: the report, and both players' standings once it is rated. The report is stored and rated
   * either way, so standings that cannot be read are left out (logged) rather than failing the answer.
   */
  const matchAnswer = async (request: FastifyRequest, report: StoredMatchReport): Promise<Record<string, unknown>> => {
    if (report.status !== "rated") return toMatchResponse(report, null);
    let standings: MatchStandings;
    try {
      standings = await store.findStandings(report);
    } catch (error) {
      request.log.warn({ err: error, recharged: { match_id: report.matchId } }, "[recharged] Standings not read");
      return toMatchResponse(report, null);
    }
    return toMatchResponse(report, standings, await matchXp(request, report, standings));
  };
  /** Both sides' XP of a rated report; null for both when it cannot be read (logged), never a failed answer. */
  const matchXp = async (
    request: FastifyRequest,
    report: StoredMatchReport,
    standings: MatchStandings,
  ): Promise<MatchXp | null> => {
    try {
      const [player1 = null, player2 = null] = await data.xp.matchViews(report, [
        standings.player1.record?.playerId ?? null,
        standings.player2.record?.playerId ?? null,
      ]);
      return { player1, player2 };
    } catch (error) {
      request.log.warn({ err: error, recharged: { match_id: report.matchId } }, "[recharged] XP not read");
      return null;
    }
  };
  /** A player's XP for their own answer: null while it is not shown to them, or when it cannot be read (logged). */
  const playerXp = async (request: FastifyRequest, playerId: number): Promise<Record<string, unknown> | null> => {
    try {
      const view = await data.xp.stateView(playerId);
      return view ? toXpResponse(view) : null;
    } catch (error) {
      request.log.warn({ err: error, recharged: { player_id: playerId } }, "[recharged] XP not read");
      return null;
    }
  };

  /**
   * The Discord user an access token belongs to, as Discord confirms it for one of Recharged's applications (login.ts
   * checkAuthorization); Discord is asked once, and the token is never stored or logged.
   */
  async function confirmedUser(request: FastifyRequest, token: string): Promise<LoginUser> {
    let authorization: DiscordAuthorization | null;
    try {
      authorization = await data.readDiscordAuthorization(token);
    } catch (error) {
      if (!(error instanceof DiscordUnavailableError)) throw error;
      request.log.warn({ recharged: { discord_status: error.status } }, "[recharged] Discord could not be asked");
      throw new HttpError(503, "DISCORD_UNAVAILABLE", "Discord could not be asked right now. Please try again.");
    }
    const verdict = checkAuthorization(authorization, clientIds);
    if (!verdict.ok) throw new HttpError(verdict.status, verdict.code, verdict.message);
    return verdict.user;
  }

  /** Per key (not per address), after the key check. */
  function keyRateLimit(settings: Config, max: number) {
    if (!settings.rateLimitEnabled) return {};
    return {
      config: {
        rateLimit: {
          max,
          timeWindow: 60_000,
          hook: "preHandler" as const,
          keyGenerator: (request: FastifyRequest) => {
            const key = presented.get(request);
            return key ? `recharged:${key.digest.toString("hex", 0, 8)}` : request.ip;
          },
        },
      },
    };
  }

  app.register(
    (recharged, _options, done) => {
      recharged.addHook("onRequest", async (request, reply) => {
        const key = findApiKey(request.headers.authorization, keys);
        if (!key) {
          return reply
            .code(401)
            .header("WWW-Authenticate", 'Bearer realm="recharged"')
            .header("Cache-Control", NO_STORE)
            .send({ error: "A valid API key is required.", code: "INVALID_API_KEY" });
        }
        presented.set(request, key);
      });

      recharged.get<{ Params: { discordId: string } }>(
        "/players/:discordId",
        keyRateLimit(config, 600),
        async (request, reply) => {
          const { discordId } = request.params;
          if (!DISCORD_ID.test(discordId)) throw badRequest("The Discord user id must be 15 to 20 digits.");
          const record = await store.findPlayer(discordId);
          if (!record) throw playerNotFound();
          return sendNoStore(reply, toPlayerResponse(discordId, record));
        },
      );

      // The player's XP (docs/adr/0022), for the WFC server to refresh what it shows that player; null while XP is
      // not shown to them. Only the player it belongs to may see it: the contract says so.
      recharged.get<{ Params: { discordId: string } }>(
        "/players/:discordId/xp",
        keyRateLimit(config, 600),
        async (request, reply) => {
          const { discordId } = request.params;
          if (!DISCORD_ID.test(discordId)) throw badRequest("The Discord user id must be 15 to 20 digits.");
          const record = await store.findPlayer(discordId);
          if (!record) throw playerNotFound();
          // Its own route: a failed read is an error the server can retry, not "XP off".
          const view = await data.xp.stateView(record.playerId);
          return sendNoStore(reply, { xp: view ? toXpResponse(view) : null });
        },
      );

      recharged.get<{ Params: { discordId: string } }>(
        "/players/:discordId/titles",
        keyRateLimit(config, 600),
        async (request, reply) => {
          const { discordId } = request.params;
          if (!DISCORD_ID.test(discordId)) throw badRequest("The Discord user id must be 15 to 20 digits.");
          const choice = await store.findTitles(discordId);
          if (!choice) throw playerNotFound();
          return sendNoStore(reply, toTitlesResponse(choice));
        },
      );

      recharged.get("/ranks", keyRateLimit(config, 60), async (_request, reply) =>
        sendNoStore(reply, toRanksResponse(await store.listRanks())),
      );

      // Recharged's moderation (docs/adr/0021): the titles of shame a moderator can force, and who shows one.
      recharged.get("/shame-titles", keyRateLimit(config, 60), async (_request, reply) =>
        sendNoStore(reply, toShameTitlesResponse(await store.listShameTitles())),
      );

      // A moderator forces a title of shame on a player until a deadline, changes it, or lifts it (title ""). The
      // player's own title stays underneath; the answer is GET /players' player, with the title they show now.
      recharged.put<{ Params: { discordId: string } }>(
        "/players/:discordId/shame-title",
        keyRateLimit(config, 120),
        async (request, reply) => {
          if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
            throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Send the title of shame as JSON.");
          }
          const { discordId } = request.params;
          if (!DISCORD_ID.test(discordId)) throw badRequest("The Discord user id must be 15 to 20 digits.");
          const change = parseShameTitleChange(request.body, data.now());
          const outcome = await store.setShameTitle(discordId, change);
          if (outcome === "no-player") throw playerNotFound();
          if (outcome === "unavailable") {
            throw new HttpError(422, "TITLE_NOT_AVAILABLE", "This is no title of shame (GET /shame-titles).");
          }
          const record = await store.findPlayer(discordId);
          if (!record) throw new Error("The profile is missing right after the title of shame.");
          request.log.info(
            { recharged: { player_id: record.playerId, shame_title: change.code, outcome } },
            "[recharged] Title of shame",
          );
          return sendNoStore(reply, toPlayerResponse(discordId, record));
        },
      );

      recharged.post("/matches", keyRateLimit(config, 120), async (request, reply) => {
        if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
          throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Send the report as JSON.");
        }
        const outcome = await submitMatchReport(store, request.body, data.now());
        const ignored = ignoredXpFields(request.body);
        if (ignored.length) {
          request.log.warn(
            { recharged: { match_id: outcome.report.matchId, ignored } },
            "[recharged] Report fields for XP left out: not in the documented form",
          );
        }
        let report = outcome.report;
        // A new report (or one a repeat finds still pending) is rated now; the answer shows the report as stored then.
        const attempt = report.status === "pending" ? await rater.rate(report) : null;
        if (attempt && attempt.status !== "waiting") {
          try {
            report = (await store.findReport(report.matchId)) ?? report;
          } catch (error) {
            request.log.warn({ err: error, recharged: { match_id: report.matchId } }, "[recharged] Report not read");
          }
        }
        request.log.info(
          { recharged: { match_id: report.matchId, created: outcome.created, status: report.status } },
          "[recharged] Match report",
        );
        return sendNoStore(
          reply,
          { created: outcome.created, ...(await matchAnswer(request, report)) },
          outcome.created ? 201 : 200,
        );
      });

      recharged.get<{ Params: { matchId: string } }>(
        "/matches/:matchId",
        keyRateLimit(config, 600),
        async (request, reply) => {
          const { matchId } = request.params;
          if (!MATCH_ID.test(matchId)) {
            throw badRequest("match_id must be 1 to 64 letters, digits or . _ : -, starting with a letter or digit.");
          }
          const report = await store.findReport(matchId);
          if (!report) throw new HttpError(404, "MATCH_NOT_FOUND", "No report with this match_id.");
          return sendNoStore(reply, await matchAnswer(request, report));
        },
      );

      // The Recharged login: a player's Discord access token, which Discord confirms for one of Recharged's
      // applications, gives that account its one profile, found or created. The token is asked about once and never
      // stored or logged (it travels in the body, which is never logged); the answer is GET /players' player.
      if (clientIds.length) {
        recharged.post("/players", keyRateLimit(config, 120), async (request, reply) => {
          if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
            throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Send the login as JSON.");
          }
          const token = accessTokenOf(request.body);
          if (!token) throw badRequest("discord_access_token must be the player's Discord access token.");
          const user = await confirmedUser(request, token);
          const ensured = await data.profiles.ensureDiscordUser(user, "recharged-login");
          // A new profile can be what a pending report waited for.
          if (ensured.created) rater.sweepSoon();
          const record = await store.findPlayer(user.id);
          if (!record) throw new Error("The profile is missing right after the Recharged login.");
          request.log.info(
            { recharged: { player_id: ensured.playerId, created: ensured.created } },
            "[recharged] Login",
          );
          return sendNoStore(
            reply,
            {
              created: ensured.created,
              ...toPlayerResponse(user.id, record),
              xp: await playerXp(request, record.playerId),
            },
            ensured.created ? 201 : 200,
          );
        });

        // The title pick: the player whose access token Discord confirms picks one of their Recharged titles (GET
        // /players/:discordId/titles), or none; it becomes their title on the website and Discord too. A key alone
        // never changes a title. The answer is GET /players' player.
        recharged.put("/players/title", keyRateLimit(config, 120), async (request, reply) => {
          if (!(request.headers["content-type"] ?? "").startsWith("application/json")) {
            throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Send the title as JSON.");
          }
          const token = accessTokenOf(request.body);
          if (!token) throw badRequest("discord_access_token must be the player's Discord access token.");
          const code = titleCodeOf(request.body);
          if (code === null) {
            throw badRequest('title must be the code of one of the player\'s titles, or "" for none.');
          }
          const user = await confirmedUser(request, token);
          const outcome = await store.selectTitle(user.id, code);
          if (outcome === "no-player") throw playerNotFound();
          if (outcome === "unavailable") {
            throw new HttpError(422, "TITLE_NOT_AVAILABLE", "The player cannot pick this title in Recharged.");
          }
          if (outcome === "locked") {
            throw new HttpError(
              409,
              "TITLE_LOCKED",
              "A moderator has locked the player's title: GET /players shows until when (title_locked_until).",
            );
          }
          const record = await store.findPlayer(user.id);
          if (!record) throw new Error("The profile is missing right after the title pick.");
          request.log.info(
            { recharged: { player_id: record.playerId, changed: outcome === "selected" } },
            "[recharged] Title pick",
          );
          return sendNoStore(reply, toPlayerResponse(user.id, record));
        });
      }
      done();
    },
    { prefix: RECHARGED_API_PREFIX },
  );
}
