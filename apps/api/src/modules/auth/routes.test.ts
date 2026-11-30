import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { Config } from "../../config.ts";
import { createFixtureDataSource } from "../../fixtures/data-source.ts";
import { TEST_NOW, cookiePair, createTestApp, setCookies, tamper } from "../../test-support/app.ts";
import {
  DISCORD_TEST_ENV,
  DISCORD_TEST_NICK,
  DISCORD_TEST_USER,
  createFakeDiscordFetch,
} from "../../test-support/fake-discord.ts";
import type { DiscordIdentity } from "../profile/mappers.ts";
import type { ProfileService } from "../profile/service.ts";
import { createDiscordOAuthClient } from "./discord-oauth.ts";
import { OAUTH_STATE_COOKIE, SessionManager } from "./session.ts";

interface LoginApp {
  app: FastifyInstance;
  sessions: SessionManager;
  ensured: { identity: DiscordIdentity; source: string }[];
}

async function createLoginApp({
  member = true,
  ensure = () => Promise.resolve({ playerId: 42, created: true }),
  findPlayerId = () => Promise.resolve(42),
  findClubIds = () => Promise.resolve([]),
}: {
  member?: boolean;
  ensure?: ProfileService["ensurePlayer"];
  findPlayerId?: ProfileService["findPlayerId"];
  findClubIds?: ProfileService["findClubIds"];
} = {}): Promise<LoginApp> {
  let sessions: SessionManager | undefined;
  const ensured: LoginApp["ensured"] = [];
  const { app } = await createTestApp({
    env: DISCORD_TEST_ENV,
    data: (config: Config) => {
      sessions = new SessionManager({ ...config.session, now: Date.now });
      return {
        login: { sessions, oauth: createDiscordOAuthClient(config.discord, createFakeDiscordFetch({ member }).fetch) },
        profiles: {
          ensurePlayer: (identity, source) => {
            ensured.push({ identity, source });
            return ensure(identity, source);
          },
          findPlayerId,
          findClubIds,
          getEditableProfile: () => Promise.resolve(null),
          saveEditableProfile: () => Promise.reject(new Error("unused")),
          ensureDiscordUser: () => Promise.reject(new Error("unused")),
        },
      };
    },
  });
  assert.ok(sessions);
  return { app, sessions, ensured };
}

/** Starts a login and returns the state from Discord's authorize URL with this browser's nonce cookie. */
async function startLogin(
  app: FastifyInstance,
  returnTo = "/profile",
): Promise<{ state: string; stateCookie: string }> {
  const response = await app.inject(`/api/auth/discord/start?returnTo=${encodeURIComponent(returnTo)}`);
  assert.equal(response.statusCode, 302);
  const location = new URL(String(response.headers.location));
  assert.equal(location.origin, "https://discord.com");
  const [stateCookie = ""] = setCookies(response.headers["set-cookie"]);
  assert.ok(stateCookie.startsWith(`${OAUTH_STATE_COOKIE}=`));
  return { state: location.searchParams.get("state") ?? "", stateCookie: cookiePair(stateCookie) };
}

function callback(app: FastifyInstance, state: string, cookie?: string) {
  return app.inject({
    url: `/api/auth/discord/callback?code=abc&state=${encodeURIComponent(state)}`,
    headers: cookie ? { cookie } : {},
  });
}

test("Discord callback creates a signed session for server members", async () => {
  const { app, sessions } = await createLoginApp();
  const { state, stateCookie } = await startLogin(app, "/players#top");
  const response = await callback(app, state, stateCookie);
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, "/players?auth=success#top");
  const [clearState, session] = setCookies(response.headers["set-cookie"]);
  assert.match(clearState ?? "", new RegExp(`^${OAUTH_STATE_COOKIE}=; Max-Age=0`));
  assert.match(session ?? "", /^msc_session=/);
  assert.equal(sessions.readSession(cookiePair(session ?? ""))?.guild_nick, DISCORD_TEST_NICK);

  const me = (await app.inject({ url: "/api/auth/me", headers: { cookie: cookiePair(session ?? "") } })).json<{
    authenticated: boolean;
    user: { id: string; global_name: string };
    login_available: boolean;
  }>();
  assert.equal(me.authenticated, true);
  assert.equal(me.user.id, DISCORD_TEST_USER.id);
  assert.equal(me.user.global_name, "GoldCobra");
  assert.equal(me.login_available, true);
});

test("/api/auth/me names the member's own player, and nothing when it has none or cannot tell", async () => {
  for (const [findPlayerId, expected] of [
    [() => Promise.resolve(42), 42],
    [() => Promise.resolve(null), undefined],
    [() => Promise.reject(new Error("database unavailable")), undefined],
  ] as const) {
    const { app } = await createLoginApp({ findPlayerId });
    const { state, stateCookie } = await startLogin(app);
    const response = await callback(app, state, stateCookie);
    const session = setCookies(response.headers["set-cookie"]).find((value) => value.startsWith("msc_session="));
    const me = await app.inject({ url: "/api/auth/me", headers: { cookie: cookiePair(session ?? "") } });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json<Record<string, unknown>>().player_id, expected);
    assert.deepEqual((await app.inject("/api/auth/me")).json(), { authenticated: false, login_available: true });
  }
});

test("/api/auth/me names the member's clubs, and nothing when there are none or it cannot tell", async () => {
  for (const [findClubIds, expected] of [
    [() => Promise.resolve([7, 9]), [7, 9]],
    [() => Promise.resolve([]), undefined],
    [() => Promise.reject(new Error("database unavailable")), undefined],
  ] as const) {
    const { app } = await createLoginApp({ findClubIds: () => findClubIds().then((ids) => [...ids]) });
    const { state, stateCookie } = await startLogin(app);
    const response = await callback(app, state, stateCookie);
    const session = setCookies(response.headers["set-cookie"]).find((value) => value.startsWith("msc_session="));
    const me = await app.inject({ url: "/api/auth/me", headers: { cookie: cookiePair(session ?? "") } });
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json<Record<string, unknown>>().club_ids, expected);
    assert.deepEqual((await app.inject("/api/auth/me")).json(), { authenticated: false, login_available: true });
  }
});

test("Discord callback creates the member's player profile, once per login", async () => {
  const { app, ensured } = await createLoginApp();
  const { state, stateCookie } = await startLogin(app);
  await callback(app, state, stateCookie);
  assert.deepEqual(ensured, [
    {
      identity: { id: DISCORD_TEST_USER.id, username: "goldcobra", globalName: "GoldCobra", nick: DISCORD_TEST_NICK },
      source: "website-login",
    },
  ]);
});

test("a failed profile creation does not stop the login", async () => {
  const { app } = await createLoginApp({ ensure: () => Promise.reject(new Error("database unavailable")) });
  const { state, stateCookie } = await startLogin(app);
  const response = await callback(app, state, stateCookie);
  assert.equal(response.headers.location, "/profile?auth=success");
  assert.ok(setCookies(response.headers["set-cookie"]).some((value) => value.startsWith("msc_session=")));
});

test("an account that is not on the server logs in and gets its profile, without a nickname (docs/adr/0017)", async () => {
  const { app, sessions, ensured } = await createLoginApp({ member: false });
  const { state, stateCookie } = await startLogin(app);
  const response = await callback(app, state, stateCookie);
  assert.equal(response.headers.location, "/profile?auth=success");
  const session = setCookies(response.headers["set-cookie"]).find((cookie) => cookie.startsWith("msc_session="));
  assert.ok(session);
  // The session is the one of a member without a nickname.
  const read = sessions.readSession(cookiePair(session));
  assert.ok(read);
  assert.equal(read.discord_user_id, DISCORD_TEST_USER.id);
  assert.equal(read.guild_nick, "");
  assert.deepEqual(ensured, [
    {
      identity: { id: DISCORD_TEST_USER.id, username: "goldcobra", globalName: "GoldCobra", nick: "" },
      source: "website-login",
    },
  ]);
});

test("invalid, forged and cross-browser OAuth states are rejected", async () => {
  const { app, ensured } = await createLoginApp();
  const { state, stateCookie } = await startLogin(app);
  const other = await startLogin(app);
  for (const [attempt, cookie] of [
    ["bad", stateCookie],
    [tamper(state), stateCookie],
    // Login CSRF: a state from another browser's login does not match this browser's nonce.
    [state, undefined],
    [state, other.stateCookie],
  ] as const) {
    const response = await callback(app, attempt, cookie);
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, "/profile?auth=failed");
    assert.ok(!setCookies(response.headers["set-cookie"]).some((value) => value.startsWith("msc_session=")));
  }
  assert.deepEqual(ensured, []);
});

test("login reports unavailable when Discord is not configured", async () => {
  const { app } = await createTestApp({ data: { login: null } });
  const start = await app.inject("/api/auth/discord/start?returnTo=%2Fplayers");
  assert.equal(start.headers.location, "/players?auth=unavailable");
  const callbackResponse = await app.inject("/api/auth/discord/callback?code=abc&state=x");
  assert.equal(callbackResponse.headers.location, "/profile?auth=unavailable");
  assert.deepEqual((await app.inject("/api/auth/me")).json(), { authenticated: false, login_available: false });
});

test("/api/auth/me names My Club to a signed-in member while it is open", async () => {
  for (const [mode, shown] of [
    ["on", true],
    ["off", false],
  ] as const) {
    let sessions: SessionManager | undefined;
    const { app } = await createTestApp({
      env: DISCORD_TEST_ENV,
      data: (config: Config) => {
        sessions = new SessionManager({ ...config.session, now: Date.now });
        return {
          login: { sessions, oauth: createDiscordOAuthClient(config.discord, createFakeDiscordFetch({}).fetch) },
          clubs: createFixtureDataSource({ fixedNow: TEST_NOW, clubMode: mode }).clubs,
        };
      },
    });
    assert.ok(sessions);
    const cookie = cookiePair(sessions.createSessionCookie({ id: "123", username: "tester" }));
    const me = (await app.inject({ url: "/api/auth/me", headers: { cookie } })).json<Record<string, unknown>>();
    assert.equal(me.my_club, shown ? true : undefined, mode);
    assert.deepEqual((await app.inject("/api/auth/me")).json(), { authenticated: false, login_available: true });
  }
});

test("tampered and malformed session cookies are treated as logged out", async () => {
  const { app, sessions } = await createLoginApp();
  const cookie = cookiePair(sessions.createSessionCookie({ id: "123", username: "tester" }));
  for (const value of [tamper(cookie), "msc_session=%", "msc_session=%E0%A4%A", "msc_session=invalid"]) {
    const response = await app.inject({ url: "/api/auth/me", headers: { cookie: value } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { authenticated: false, login_available: true });
  }
  // Undecodable cookies of other applications do not invalidate a valid session.
  for (const value of [`unrelated=%; ${cookie}`, `${cookie}; unrelated=%E0%A4%A`]) {
    const me = (await app.inject({ url: "/api/auth/me", headers: { cookie: value } })).json<{
      authenticated: boolean;
    }>();
    assert.equal(me.authenticated, true);
  }
});

test("logout clears the session and refuses cross-site requests", async () => {
  const { app, sessions } = await createLoginApp();
  const cookie = cookiePair(sessions.createSessionCookie({ id: "123", username: "tester" }));
  const crossSite = await app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { cookie, host: "mariostrikers.gg", origin: "https://evil.example" },
  });
  assert.equal(crossSite.statusCode, 403);
  assert.equal(crossSite.json<{ code: string }>().code, "FORBIDDEN");
  assert.equal(crossSite.headers["set-cookie"], undefined);

  for (const headers of [
    { cookie },
    { cookie, host: "mariostrikers.gg", origin: "https://mariostrikers.gg" },
    { cookie, host: "127.0.0.1", origin: "http://127.0.0.1:8080" },
  ]) {
    const response = await app.inject({ method: "POST", url: "/api/auth/logout", headers });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true });
    assert.match(String(response.headers["set-cookie"]), /^msc_session=; Max-Age=0; Expires=Thu, 01 Jan 1970/);
  }
});
