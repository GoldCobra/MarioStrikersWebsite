// Discord login and the current account. Every Discord account may log in, on the server or not, and the login
// creates its player profile when it has none yet (docs/adr/0017); the profile itself is served by modules/profile.
// For a confirmed admin the account carries the admin page's link (docs/adr/0011); for everyone else the answer
// stays exactly as it was.

import type { FastifyInstance } from "fastify";
import { HttpError } from "../../http/errors.ts";
import { isCrossSiteRequest, rateLimit, sendNoStore, type RouteContext } from "../../http/route-context.ts";
import { createAdminGuard } from "../admin/guard.ts";
import { identityFromLogin } from "../profile/mappers.ts";
import type { DiscordLogin } from "./discord-oauth.ts";
import { SessionManager } from "./session.ts";
import { DEFAULT_RETURN_TO, appendQuery, normalizeReturnTo, serializeCookie } from "./tokens.ts";

export function registerAuthRoutes(app: FastifyInstance, { config, data }: RouteContext): void {
  const limit = rateLimit(config, 30);
  const sessions = data.login?.sessions ?? null;
  const adminGuard = createAdminGuard(data);

  app.get<{ Querystring: { returnTo?: unknown } }>("/api/auth/discord/start", limit, async (request, reply) => {
    const returnTo = normalizeReturnTo(request.query.returnTo);
    if (!data.login) return reply.redirect(appendQuery(returnTo, { auth: "unavailable" }), 302);
    const { state, cookie } = data.login.sessions.createOAuthState(returnTo);
    return reply.header("Set-Cookie", cookie).redirect(data.login.oauth.authorizeUrl(state), 302);
  });

  app.get<{ Querystring: { code?: unknown; state?: unknown } }>(
    "/api/auth/discord/callback",
    limit,
    async (request, reply) => {
      if (!data.login) return reply.redirect(appendQuery(DEFAULT_RETURN_TO, { auth: "unavailable" }), 302);
      const { oauth, sessions: manager } = data.login;
      const clearState = manager.clearOAuthStateCookie();
      const verified = manager.verifyOAuthState(request.query.state, request.headers.cookie);
      if (!verified) {
        return reply.header("Set-Cookie", clearState).redirect(appendQuery(DEFAULT_RETURN_TO, { auth: "failed" }), 302);
      }
      const code = typeof request.query.code === "string" ? request.query.code.trim() : "";
      if (!code) {
        return reply.header("Set-Cookie", clearState).redirect(appendQuery(verified.returnTo, { auth: "failed" }), 302);
      }
      let login: DiscordLogin;
      try {
        login = await oauth.completeLogin(code);
      } catch (err) {
        request.log.error({ err }, "[auth] Discord login failed");
        return reply.header("Set-Cookie", clearState).redirect(appendQuery(verified.returnTo, { auth: "failed" }), 302);
      }
      // An account without a player profile gets one now. A failure (database unavailable) does not stop
      // the login: the profile page asks for the profile again.
      try {
        await data.profiles.ensurePlayer(identityFromLogin(login), "website-login");
      } catch (err) {
        request.log.error({ err }, "[auth] Player profile could not be created at login");
      }
      return reply
        .header("Set-Cookie", [clearState, manager.createSessionCookie(login.user, login.nick)])
        .redirect(appendQuery(verified.returnTo, { auth: "success" }), 302);
    },
  );

  app.get("/api/auth/me", async (request, reply) => {
    const session = sessions?.readSession(request.headers.cookie) ?? null;
    // The member's own player, so the leaderboards and the players list can mark their row; like My Club's entry,
    // a failed lookup only leaves it out.
    const ownPlayer = session ? data.profiles.findPlayerId(session.discord_user_id).catch(() => null) : null;
    // The member's clubs, so the Striker Clubs list can mark theirs; a failed lookup only leaves them out.
    const ownClubs = session ? data.profiles.findClubIds(session.discord_user_id).catch(() => []) : [];
    const adminCheck = adminGuard ? await adminGuard.check(request.headers.cookie) : null;
    // My Club's menu entry while it is open for this member (mode "on", or "admins" and a confirmed admin).
    const myClub = session && data.clubs ? await data.clubs.isOpen(request.headers.cookie).catch(() => false) : false;
    const playerId = await ownPlayer;
    const clubIds = await ownClubs;
    return sendNoStore(reply, {
      ...SessionManager.toAuthMeResponse(session),
      ...(playerId ? { player_id: playerId } : {}),
      ...(clubIds.length ? { club_ids: clubIds } : {}),
      login_available: data.login !== null,
      // Only a confirmed admin gets the link; the menu renders whatever links the account carries.
      ...(adminGuard && adminCheck?.ok ? { account_links: [{ label: "Admin Panel", href: adminGuard.pagePath }] } : {}),
      ...(myClub ? { my_club: true } : {}),
    });
  });

  app.post("/api/auth/logout", limit, async (request, reply) => {
    if (isCrossSiteRequest(request)) throw new HttpError(403, "FORBIDDEN", "Cross-site request refused.");
    const clear =
      sessions?.clearSessionCookie() ??
      serializeCookie(config.session.cookieName, "", {
        maxAgeSeconds: 0,
        expires: new Date(0),
        path: "/",
        secure: config.session.cookieSecure,
      });
    return sendNoStore(reply.header("Set-Cookie", clear), { ok: true });
  });
}
