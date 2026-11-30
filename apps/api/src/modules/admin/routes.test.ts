import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { Config } from "../../config.ts";
import type { GuildMemberSnapshot } from "../../integrations/discord/guild-members.ts";
import { UNKNOWN_MEMBER, type GuildMember } from "../../integrations/discord/members.ts";
import { createFixtureDataSource } from "../../fixtures/data-source.ts";
import { TEST_NOW, cookiePair, createTestApp, setCookies, tamper } from "../../test-support/app.ts";
import type { ClubManagement } from "../clubs/management.ts";
import { createPlayerAdmin, type AdminPlayer, type PlayerAdmin } from "../players/admin.ts";
import {
  DISCORD_TEST_ADMIN_ROLE,
  DISCORD_TEST_ENV,
  DISCORD_TEST_USER,
  createFakeDiscordFetch,
} from "../../test-support/fake-discord.ts";
import { createDiscordOAuthClient } from "../auth/discord-oauth.ts";
import { OAUTH_STATE_COOKIE, SessionManager } from "../auth/session.ts";
import { createSignedToken } from "../auth/tokens.ts";
import { createMemoryAdminAuditStore } from "./audit.ts";
import type { AdminAccess } from "./guard.ts";
import { ADMIN_GATE_PATH } from "./routes.ts";

const TOKEN = "Zx9-kq_3VtLm0aB7cD1eF2";
const PAGE = `/_/${TOKEN}/`;
const ADMIN_MEMBER: GuildMember = {
  membership: "member",
  nick: "",
  username: "goldcobra",
  globalName: "GoldCobra",
  roles: [DISCORD_TEST_ADMIN_ROLE],
};

interface AdminApp {
  app: FastifyInstance;
  sessions: SessionManager;
  member: { value: GuildMember };
  lookups: string[];
  audit: ReturnType<typeof createMemoryAdminAuditStore>;
  /** The test user's roles in the server's member list (read in the background). */
  listed: { roles: readonly string[] };
  /** A session as the login issues it. */
  cookie: () => string;
}

async function createAdminApp({
  adminOn = true,
  loginRoles = [DISCORD_TEST_ADMIN_ROLE] as readonly string[],
  clubs = null as ClubManagement | null,
  playerAdmin = undefined as PlayerAdmin | undefined,
} = {}): Promise<AdminApp> {
  let sessions: SessionManager | undefined;
  const member = { value: ADMIN_MEMBER };
  const listed: { roles: readonly string[] } = { roles: [DISCORD_TEST_ADMIN_ROLE] };
  const lookups: string[] = [];
  const audit = createMemoryAdminAuditStore();
  const { app } = await createTestApp({
    // Rate limits on, so the tests also prove that admin routes never show their headers.
    env: { ...DISCORD_TEST_ENV, RATE_LIMIT_ENABLED: "true" },
    data: (config: Config) => {
      sessions = new SessionManager({ ...config.session, now: Date.now });
      const admin: AdminAccess = {
        settings: { roleIds: [DISCORD_TEST_ADMIN_ROLE], pathToken: TOKEN },
        memberList: {
          peek: (): GuildMemberSnapshot => {
            const { id, username, global_name: globalName } = DISCORD_TEST_USER;
            const entry = { id, username, globalName, nick: "", roles: [...listed.roles], joinedAt: null };
            return { takenAt: Date.now(), members: new Map([[id, entry]]) };
          },
        },
        members: {
          getMember: (id) => {
            lookups.push(id);
            return Promise.resolve(member.value);
          },
        },
        audit,
      };
      return {
        now: Date.now,
        login: {
          sessions,
          oauth: createDiscordOAuthClient(config.discord, createFakeDiscordFetch({ roles: loginRoles }).fetch),
        },
        admin: adminOn ? admin : null,
        // My Club's menu flag is the clubs module's (auth/routes.test.ts); the club tests pass their own.
        clubs,
        ...(playerAdmin ? { playerAdmin } : {}),
        profiles: {
          ensurePlayer: () => Promise.resolve({ playerId: 42, created: false }),
          // No profile, so /api/auth/me shows exactly the admin's additions (auth/routes.test.ts covers player_id).
          findPlayerId: () => Promise.resolve(null),
          findClubIds: () => Promise.resolve([]),
          getEditableProfile: () => Promise.resolve(null),
          saveEditableProfile: () => Promise.reject(new Error("unused")),
          ensureDiscordUser: () => Promise.reject(new Error("unused")),
        },
      };
    },
  });
  assert.ok(sessions);
  const manager = sessions;
  return {
    app,
    sessions: manager,
    member,
    lookups,
    audit,
    listed,
    cookie: () => cookiePair(manager.createSessionCookie(DISCORD_TEST_USER, "")),
  };
}

function gate(app: FastifyInstance, uri: string, cookie?: string) {
  return app.inject({
    url: ADMIN_GATE_PATH,
    headers: { "x-original-uri": uri, ...(cookie ? { cookie } : {}) },
  });
}

/** Everything a client can see of a response: status, headers and body. */
function visible(response: LightMyRequestResponse) {
  const headers = Object.fromEntries(Object.entries(response.headers).filter(([name]) => name !== "date"));
  return { status: response.statusCode, headers, body: response.body };
}

test("a confirmed admin reads the overview; it shows no rate limit headers", async () => {
  const { app, cookie, audit } = await createAdminApp();
  await audit.record({ discordUserId: "1", action: "page.open", outcome: "allowed", ip: "203.0.113.9" });
  const response = await app.inject({ url: "/api/admin/overview", headers: { cookie: cookie() } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(
    Object.keys(response.headers).some((name) => name.startsWith("x-ratelimit")),
    false,
  );
  const body = response.json<{
    admin: Record<string, string>;
    audit: Record<string, string>[];
  }>();
  assert.deepEqual(body.admin, {
    discord_user_id: DISCORD_TEST_USER.id,
    username: "goldcobra",
    global_name: "GoldCobra",
  });
  assert.deepEqual(
    body.audit.map((entry) => ({ ...entry, at: Number.isNaN(Date.parse(entry.at ?? "")) ? "invalid" : "date" })),
    [{ at: "date", discord_user_id: "1", action: "page.open", target: "", outcome: "allowed" }],
  );
  // The audit list never carries the address.
  assert.equal(response.body.includes("203.0.113.9"), false);
});

test("every refused admin request looks exactly like an unknown path", async () => {
  const { app, cookie, member, sessions, listed } = await createAdminApp();
  const unknown = visible(await app.inject("/api/admin/does-not-exist"));
  assert.deepEqual(visible(await app.inject("/api/no-such-route")), unknown);
  assert.equal(unknown.status, 404);

  const signed = (issuedAt: number, expiresAt: number): string =>
    `msc_session=${createSignedToken(
      { discord_user_id: DISCORD_TEST_USER.id, issued_at: issuedAt, expires_at: expiresAt },
      DISCORD_TEST_ENV.SESSION_SECRET,
    )}`;
  const hour = 60 * 60 * 1000;
  assert.ok(sessions.readSession(signed(Date.now() - hour, Date.now() + hour)));
  // Admin access lasts as long as the login: a session from days ago still reads the overview.
  const daysOld = signed(Date.now() - 6 * 24 * hour, Date.now() + hour);
  assert.equal((await app.inject({ url: "/api/admin/overview", headers: { cookie: daysOld } })).statusCode, 200);
  const refusals: [string, () => Record<string, string>][] = [
    ["logged out", () => ({})],
    [
      "no admin role in the member list",
      () => {
        listed.roles = ["902508392227176489"];
        return { cookie: cookie() };
      },
    ],
    ["tampered session", () => ({ cookie: tamper(cookie()) })],
    ["expired session", () => ({ cookie: signed(Date.now() - 8 * 24 * hour, Date.now() - 1000) })],
    [
      "role removed",
      () => {
        listed.roles = [DISCORD_TEST_ADMIN_ROLE];
        member.value = { ...ADMIN_MEMBER, roles: ["902508392227176489"] };
        return { cookie: cookie() };
      },
    ],
    [
      "left the server",
      () => {
        member.value = { ...UNKNOWN_MEMBER, membership: "not_member" };
        return { cookie: cookie() };
      },
    ],
    [
      "Discord unreachable",
      () => {
        member.value = UNKNOWN_MEMBER;
        return { cookie: cookie() };
      },
    ],
  ];
  for (const [name, headers] of refusals) {
    for (const url of [
      "/api/admin/overview",
      "/API/ADMIN/OVERVIEW/",
      "/api/admin/clubs",
      "/api/admin/players?query=a",
    ]) {
      assert.deepEqual(visible(await app.inject({ url, headers: headers() })), unknown, `${name} GET ${url}`);
      // HEAD: the same status and headers; an HTTP server never sends a HEAD body (inject keeps the unknown
      // path's), so the body is not compared.
      const head = visible(await app.inject({ method: "HEAD", url, headers: headers() }));
      const unknownHead = visible(await app.inject({ method: "HEAD", url: "/api/no-such-route" }));
      assert.deepEqual({ ...head, body: "" }, { ...unknownHead, body: "" }, `${name} HEAD ${url}`);
    }
  }
});

test("without the admin page switched on nobody is an admin", async () => {
  const { app, cookie } = await createAdminApp({ adminOn: false });
  assert.deepEqual(
    visible(await app.inject({ url: "/api/admin/overview", headers: { cookie: cookie() } })),
    visible(await app.inject("/api/no-such-route")),
  );
  assert.equal((await gate(app, PAGE, cookie())).statusCode, 401);
  const me = (await app.inject({ url: "/api/auth/me", headers: { cookie: cookie() } })).json<object>();
  assert.equal(Object.hasOwn(me, "account_links"), false);
});

test("nginx's gate opens the page only for an admin with the exact path, and logs the opening once", async () => {
  const { app, cookie, member, audit, lookups, listed } = await createAdminApp();
  const session = cookie();
  const opened = await gate(app, PAGE, session);
  assert.equal(opened.statusCode, 204);
  assert.equal(opened.headers["cache-control"], "no-store");
  for (const file of ["index.html", "assets/admin.js"]) {
    assert.equal((await gate(app, PAGE + file, session)).statusCode, 204);
  }
  assert.equal((await gate(app, `${PAGE}?reload=1`, session)).statusCode, 204);
  // Once per session and day: the same session's reloads and files add nothing.
  assert.deepEqual(
    audit.events.map(({ discordUserId, action, outcome }) => ({ discordUserId, action, outcome })),
    [{ discordUserId: DISCORD_TEST_USER.id, action: "page.open", outcome: "allowed" }],
  );

  // A wrong or missing path is refused before the session is even read.
  const asked = lookups.length;
  for (const uri of ["", "/admin", "/_/", `/_/${TOKEN}`, `/_/${TOKEN}x/`, `/_/x/${TOKEN}/`]) {
    assert.equal((await gate(app, uri, cookie())).statusCode, 401, uri);
  }
  assert.equal(lookups.length, asked);
  assert.equal((await gate(app, PAGE)).statusCode, 401);
  listed.roles = [];
  assert.equal((await gate(app, PAGE, cookie())).statusCode, 401);
  listed.roles = [DISCORD_TEST_ADMIN_ROLE];
  member.value = { ...ADMIN_MEMBER, roles: [] };
  assert.equal((await gate(app, PAGE, cookie())).statusCode, 401);
  assert.equal(audit.events.length, 1);
});

test("only a confirmed admin's account carries the admin link", async () => {
  const { app, cookie, member, lookups, listed } = await createAdminApp();
  const me = async (sessionCookie?: string) =>
    (await app.inject({ url: "/api/auth/me", headers: sessionCookie ? { cookie: sessionCookie } : {} })).json<
      Record<string, unknown>
    >();
  assert.deepEqual((await me(cookie())).account_links, [{ label: "Admin Panel", href: PAGE }]);
  listed.roles = [];
  const plain = await me(cookie());
  assert.deepEqual(Object.keys(plain), ["authenticated", "user", "expires_at", "login_available"]);
  assert.deepEqual(await me(), { authenticated: false, login_available: true });
  // Members the member list shows without an admin role never cause a Discord lookup.
  assert.deepEqual(lookups, [DISCORD_TEST_USER.id]);
  listed.roles = [DISCORD_TEST_ADMIN_ROLE];
  member.value = { ...ADMIN_MEMBER, roles: [] };
  assert.equal(Object.hasOwn(await me(cookie()), "account_links"), false);
});

test("the login marks nothing: a role given in Discord later counts for the same session", async () => {
  const { app, sessions, listed } = await createAdminApp({ loginRoles: [] });
  listed.roles = [];
  const start = await app.inject("/api/auth/discord/start?returnTo=%2F");
  const state = new URL(String(start.headers.location)).searchParams.get("state") ?? "";
  const [stateCookie = ""] = setCookies(start.headers["set-cookie"]);
  assert.ok(stateCookie.startsWith(`${OAUTH_STATE_COOKIE}=`));
  const callback = await app.inject({
    url: `/api/auth/discord/callback?code=abc&state=${encodeURIComponent(state)}`,
    headers: { cookie: cookiePair(stateCookie) },
  });
  const session = cookiePair(
    setCookies(callback.headers["set-cookie"]).find((value) => value.startsWith("msc_session=")) ?? "",
  );
  assert.equal(Object.hasOwn(sessions.readSession(session) ?? {}, "adm"), false);
  const links = async () =>
    (await app.inject({ url: "/api/auth/me", headers: { cookie: session } })).json<Record<string, unknown>>()
      .account_links;
  assert.equal(await links(), undefined);
  listed.roles = [DISCORD_TEST_ADMIN_ROLE];
  assert.deepEqual(await links(), [{ label: "Admin Panel", href: PAGE }]);
});

test("B2: the Admin Panel lists every club with its backend id, and each club action is logged", async () => {
  const fixture = createFixtureDataSource({ fixedNow: TEST_NOW, clubMode: "admins" });
  const { app, cookie, audit } = await createAdminApp({ clubs: fixture.clubs });
  const session = cookie();
  // An admin acts as a player, and no club path creates a profile (docs/adr/0017): without one, an action is refused.
  const withoutProfile = await app.inject({
    method: "DELETE",
    url: "/api/admin/clubs/1/logo",
    headers: { cookie: session },
  });
  assert.equal(withoutProfile.statusCode, 409);
  assert.equal(withoutProfile.json<{ code: string }>().code, "PROFILE_REQUIRED");
  // The login creates the admin's profile.
  const { id, username, global_name: globalName } = DISCORD_TEST_USER;
  await fixture.profiles.ensurePlayer({ id, username, globalName, nick: "" }, "website-login");
  const list = await app.inject({ url: "/api/admin/clubs", headers: { cookie: session } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers["cache-control"], "no-store");
  const body = list.json<{
    mode: string;
    clubs: { club_id: number; public_id: string; name: string; tag: string }[];
  }>();
  assert.equal(body.mode, "admins");
  const club = body.clubs.find((entry) => entry.tag === "FIX");
  assert.ok(club);
  assert.match(club.public_id, /^[A-HJ-NP-Za-km-z2-9]{8}$/);

  const send = (method: "POST" | "DELETE", path: string, payload?: unknown, origin?: string) =>
    app.inject({
      method,
      url: `/api/admin/clubs/${String(club.club_id)}/${path}`,
      headers: {
        cookie: session,
        ...(payload ? { "content-type": "application/json" } : {}),
        ...(origin ? { origin } : {}),
      },
      ...(payload ? { payload: JSON.stringify(payload) } : {}),
    });
  assert.equal(
    (await send("POST", "rename", { name: "Elsewhere", tag: "FIX" }, "https://evil.example")).statusCode,
    403,
  );
  const renamed = await send("POST", "rename", { name: "Fixture Renamed", tag: "FIX" });
  assert.equal(renamed.statusCode, 200);
  assert.ok(renamed.json<{ clubs: { name: string }[] }>().clubs.some((entry) => entry.name === "Fixture Renamed"));
  assert.equal((await send("POST", "rename", { name: "Fixture Renamed", tag: "MOD" })).statusCode, 400);
  assert.equal((await send("POST", "delete", { confirm_tag: "fix" })).statusCode, 400);
  assert.equal((await send("DELETE", "logo")).statusCode, 200);
  const deleted = await send("POST", "delete", { confirm_tag: "FIX" });
  assert.equal(deleted.statusCode, 200);
  assert.equal(
    deleted.json<{ clubs: { tag: string }[] }>().clubs.some((entry) => entry.tag === "FIX"),
    false,
  );

  assert.deepEqual(
    audit.events
      .filter((event) => event.action.startsWith("club."))
      .map(({ action, target, outcome, details }) => [action, target, outcome, details ?? ""]),
    [
      ["club.logo.remove", "club 1", "denied", "profile_required"],
      ["club.rename", `club ${String(club.club_id)}`, "allowed", "to Fixture Renamed [FIX]"],
      ["club.rename", `club ${String(club.club_id)}`, "denied", "to Fixture Renamed [MOD] · invalid"],
      ["club.delete", `club ${String(club.club_id)}`, "denied", "CONFIRMATION_MISMATCH"],
      ["club.logo.remove", `club ${String(club.club_id)}`, "allowed", ""],
      ["club.delete", `club ${String(club.club_id)}`, "allowed", ""],
    ],
    "the cross-site request never reached the action",
  );
});

/** The Admin Panel's players over a list in memory, with the names the store was asked to save. */
function playersInMemory(rows: readonly AdminPlayer[]) {
  const players = new Map(rows.map((row) => [row.playerId, row]));
  const saved: string[] = [];
  const playerAdmin = createPlayerAdmin({
    store: {
      search: (text, playerId) =>
        Promise.resolve(
          [...players.values()].filter(
            (player) =>
              player.playerId === playerId ||
              player.discordId === text ||
              player.name.toLowerCase().includes(text.toLowerCase()),
          ),
        ),
      rename: (playerId, name) => {
        const before = players.get(playerId);
        if (!before) return Promise.resolve(null);
        saved.push(name);
        players.set(playerId, { ...before, name });
        return Promise.resolve({ before, changed: before.name !== name });
      },
    },
  });
  return { playerAdmin, saved };
}

test("the Admin Panel finds players by name, Discord id or player id", async () => {
  const { playerAdmin } = playersInMemory([
    { playerId: 223, name: "goldcobra111", discordId: "195905866527014912" },
    { playerId: 9, name: "einBirnenbaum", discordId: "125000000000000009" },
  ]);
  const { app, cookie } = await createAdminApp({ playerAdmin });
  const search = async (query: string) => {
    const response = await app.inject({
      url: `/api/admin/players?query=${encodeURIComponent(query)}`,
      headers: { cookie: cookie() },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    return response.json<{ players: { player_id: number; name: string; discord_id: string }[] }>().players;
  };
  assert.deepEqual(await search("GOLD"), [{ player_id: 223, name: "goldcobra111", discord_id: "195905866527014912" }]);
  assert.deepEqual(
    (await search("125000000000000009")).map((player) => player.player_id),
    [9],
  );
  assert.deepEqual(
    (await search("9")).map((player) => player.player_id),
    [9],
  );
  assert.deepEqual(await search("   "), []);
});

test("a rename has 3–24 characters: refused otherwise, never cut, trimmed, every outcome logged", async () => {
  const { playerAdmin, saved } = playersInMemory([{ playerId: 1632, name: "Virtue", discordId: "300000000000001632" }]);
  const { app, cookie, audit, lookups } = await createAdminApp({ playerAdmin });
  const rename = (name: unknown, options: { playerId?: string; origin?: string } = {}) =>
    app.inject({
      method: "POST",
      url: `/api/admin/players/${options.playerId ?? "1632"}/rename`,
      headers: {
        cookie: cookie(),
        "content-type": "application/json",
        ...(options.origin ? { origin: options.origin, host: "mariostrikers.gg" } : {}),
      },
      payload: JSON.stringify({ name }),
    });
  const refusal = async (name: unknown) => {
    const response = await rename(name);
    assert.equal(response.statusCode, 400, JSON.stringify(name));
    const body = response.json<{ code: string; fields: { field: string; code: string; message: string }[] }>();
    assert.equal(body.code, "VALIDATION_FAILED");
    return body.fields;
  };

  assert.deepEqual(await refusal("Vi"), [
    { field: "name", code: "LENGTH", message: "A name has 3–24 characters; this one has 2." },
  ]);
  assert.equal((await refusal("x".repeat(25)))[0]?.code, "LENGTH");
  assert.equal((await refusal("Vir\nt"))[0]?.code, "CHARACTERS");
  assert.equal((await refusal(undefined))[0]?.code, "REQUIRED");
  assert.deepEqual(saved, [], "a refused name never reaches the database, cut or not");

  const lookupsBefore = lookups.length;
  for (const [name, stored] of [
    ["Vir", "Vir"],
    ["x".repeat(24), "x".repeat(24)],
    ["⚽🔥⚽", "⚽🔥⚽"],
    ["  Virt  ", "Virt"],
  ] as const) {
    const response = await rename(name);
    assert.equal(response.statusCode, 200, name);
    assert.deepEqual(response.json(), {
      player: { player_id: 1632, name: stored, discord_id: "300000000000001632" },
      changed: true,
    });
  }
  assert.deepEqual(saved, ["Vir", "x".repeat(24), "⚽🔥⚽", "Virt"]);
  assert.ok(lookups.length > lookupsBefore, "a change asks Discord for the role without the cache");

  const unchanged = await rename("Virt");
  assert.equal(unchanged.json<{ changed: boolean }>().changed, false);
  const missing = await rename("Nobody", { playerId: "77" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json<{ code: string }>().code, "PLAYER_NOT_FOUND");
  assert.equal((await rename("Elsewhere", { origin: "https://evil.example" })).statusCode, 403);
  assert.equal((await rename("Bad Id", { playerId: "abc" })).statusCode, 400);
  assert.equal((await rename("Too Big", { playerId: "3000000000" })).statusCode, 400, "beyond an INT, no player");

  assert.deepEqual(
    audit.events
      .filter((event) => event.action === "player.rename")
      .map(({ target, outcome, details }) => [target, outcome, details ?? ""]),
    [
      ["player 1632", "denied", "to Vi · LENGTH"],
      ["player 1632", "denied", `to ${"x".repeat(25)} · LENGTH`],
      ["player 1632", "denied", "to Vir\nt · CHARACTERS"],
      ["player 1632", "denied", "to  · REQUIRED"],
      ["player 1632", "allowed", "from Virtue to Vir"],
      ["player 1632", "allowed", `from Vir to ${"x".repeat(24)}`],
      ["player 1632", "allowed", `from ${"x".repeat(24)} to ⚽🔥⚽`],
      ["player 1632", "allowed", "from ⚽🔥⚽ to Virt"],
      ["player 1632", "allowed", "unchanged: Virt"],
      ["player 77", "denied", "to Nobody · PLAYER_NOT_FOUND"],
    ],
    "the cross-site request and the bad ids never reached the rename",
  );
});
