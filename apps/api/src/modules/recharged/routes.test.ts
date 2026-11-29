import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import pino from "pino";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { createFixtureDataSource } from "../../fixtures/data-source.ts";
import { TEST_NOW, createTestApp } from "../../test-support/app.ts";
import { DiscordUnavailableError, type DiscordAuthorization } from "../auth/discord-oauth.ts";
import type { ProfileService } from "../profile/service.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { TITLE_CATEGORY } from "../titles/catalog.ts";
import { digestApiKey } from "./keys.ts";
import { createMemoryRechargedStore, type RankRecord, type RechargedPlayerRecord } from "./service.ts";

const KEY = "rch_live_" + "k".repeat(43);
/** A second key, as while a key is being replaced. */
const NEXT_KEY = "rch_live_" + "n".repeat(43);
/** Recharged's Discord application, whose players' access tokens the login accepts. */
const RECHARGED_APP = "1444000000000000001";
const KEYS_ENV = {
  RECHARGED_API_KEYS: `live:${digestApiKey(KEY).toString("hex")},live:${digestApiKey(NEXT_KEY).toString("hex")}`,
  RECHARGED_DISCORD_CLIENT_IDS: RECHARGED_APP,
};
const AUTH = { authorization: `Bearer ${KEY}` };
const NEXT_AUTH = { authorization: `Bearer ${NEXT_KEY}` };
const BASE = "/api/recharged/v1";

const ALICE = "195905866527014912";
const BOB = "329703291980087296";
const LADDER: readonly RankRecord[] = [
  { rankNumber: 0, name: "Unranked", tier: "Unranked", minElo: 500 },
  { rankNumber: 1, name: "Bronze I", tier: "Bronze", minElo: 500 },
];
/** A title without a game, so Recharged shows it (service.ts rechargedTitle). */
const RECHARGED_DEV: CatalogTitle = {
  id: 271,
  code: "recharged-dev",
  name: "RECHARGED DEV",
  category: TITLE_CATEGORY.developer,
  categoryName: "Developer Titles",
  categorySort: 1,
  isGlobal: false,
  sortOrder: 1,
  ruleKind: "fixed-players",
  ruleParams: "",
  styleKey: "",
  exclusiveGroup: "",
  exclusiveLevel: 0,
  gameCode: "",
  isActive: true,
};
const ALICE_RECORD: RechargedPlayerRecord = {
  playerId: 223,
  name: "GoldCobra",
  hideStats: false,
  season: { id: 3, name: "Dusk Season 2026", endsAt: new Date("2026-12-02T08:00:00.000Z") },
  rating: {
    elo: 812.4,
    rankNumber: 5,
    rankName: "Silver II",
    placementPlayed: 5,
    placementComplete: true,
    wins: 12,
    losses: 7,
  },
  unranked: { elo: 500, name: "Unranked" },
  title: RECHARGED_DEV,
};

const REPORT = {
  match_id: "wfc-000123",
  played_at: "2026-09-13T11:00:00Z",
  player1: { discord_id: ALICE, score: 2 },
  player2: { discord_id: BOB, score: 1 },
};

async function createRechargedApp(env: Readonly<Record<string, string>> = KEYS_ENV) {
  const recharged = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? ALICE_RECORD : null),
    ranks: LADDER,
    now: () => Date.parse(TEST_NOW),
  });
  return (await createTestApp({ env, data: { recharged } })).app;
}

const ROUTES = [
  { method: "GET" as const, url: `${BASE}/players/${ALICE}` },
  { method: "GET" as const, url: `${BASE}/ranks` },
  { method: "POST" as const, url: `${BASE}/matches`, payload: REPORT },
  { method: "GET" as const, url: `${BASE}/matches/wfc-000123` },
  { method: "POST" as const, url: `${BASE}/players`, payload: { discord_access_token: "player-token" } },
];

test("without RECHARGED_API_KEYS, or with a wrong one, no route exists", async () => {
  const settings: readonly Readonly<Record<string, string>>[] = [
    {},
    { RECHARGED_API_KEYS: "live:abc" },
    // A retired test key's entry keeps the API off as well.
    { RECHARGED_API_KEYS: `test:${digestApiKey(KEY).toString("hex")}` },
    { RECHARGED_API_KEYS: `${KEYS_ENV.RECHARGED_API_KEYS},x` },
  ];
  for (const env of settings) {
    const app = await createRechargedApp(env);
    for (const route of ROUTES) {
      for (const headers of [{}, AUTH]) {
        const response = await app.inject({ ...route, headers });
        assert.equal(response.statusCode, 404, `${route.url} ${JSON.stringify(env)}`);
        assert.deepEqual(response.json(), { error: "Not found.", code: "NOT_FOUND" });
      }
    }
    await app.close();
  }
});

test("a wrong RECHARGED_API_KEYS is logged by its entries' positions, never their values", async () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const broken = `${KEYS_ENV.RECHARGED_API_KEYS},live:secret-looking-value`;
  const config = loadConfig({ NODE_ENV: "test", RECHARGED_API_KEYS: broken });
  const app = await buildApp({
    config,
    data: createFixtureDataSource({ fixedNow: TEST_NOW }),
    loggerInstance: pino({ level: "error" }, stream),
  });
  await app.ready();
  const logged = lines.join("");
  assert.match(logged, /RECHARGED_API_KEYS is set, but the Recharged API stays off/);
  assert.match(logged, /entry 3 is not live:<sha256 hex>/);
  assert.doesNotMatch(logged, /secret-looking-value/);
  assert.doesNotMatch(logged, new RegExp(digestApiKey(KEY).toString("hex")));
  assert.equal((await app.inject({ url: `${BASE}/ranks`, headers: AUTH })).statusCode, 404);
  await app.close();
});

test("every route needs a configured key", async () => {
  const app = await createRechargedApp();
  for (const route of ROUTES) {
    for (const authorization of [undefined, `Bearer ${KEY}x`, `Basic ${KEY}`, KEY]) {
      const response = await app.inject({ ...route, headers: authorization ? { authorization } : {} });
      assert.equal(response.statusCode, 401, `${route.url} ${String(authorization)}`);
      assert.deepEqual(response.json(), { error: "A valid API key is required.", code: "INVALID_API_KEY" });
      assert.equal(response.headers["www-authenticate"], 'Bearer realm="recharged"');
      assert.equal(response.headers["cache-control"], "no-store");
    }
  }
  await app.close();
});

test("a player's MSC 1v1 rating by Discord id", async () => {
  const app = await createRechargedApp();
  const found = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.equal(found.statusCode, 200);
  assert.equal(found.headers["cache-control"], "no-store");
  assert.deepEqual(found.json(), {
    player: {
      discord_id: ALICE,
      player_id: 223,
      name: "GoldCobra",
      title: "RECHARGED DEV",
      title_style: "developer",
      stats_hidden: false,
      msc_1v1: {
        season: { id: 3, name: "Dusk Season 2026", ends_at: "2026-12-02T08:00:00.000Z" },
        elo: 812,
        rank: { number: 5, name: "Silver II" },
        placement: { played: 5, required: 5, complete: true },
        wins: 12,
        losses: 7,
      },
    },
  });
  const unknown = await app.inject({ url: `${BASE}/players/${BOB}`, headers: NEXT_AUTH });
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), { error: "No player is linked to this Discord account.", code: "PLAYER_NOT_FOUND" });
  for (const id of ["abc", "12345", `<@${ALICE}>`]) {
    const invalid = await app.inject({ url: `${BASE}/players/${encodeURIComponent(id)}`, headers: AUTH });
    assert.equal(invalid.statusCode, 400, id);
    assert.equal(invalid.json<{ code: string }>().code, "BAD_REQUEST");
  }
  await app.close();
});

test("the rank ladder", async () => {
  const app = await createRechargedApp();
  const response = await app.inject({ url: `${BASE}/ranks`, headers: AUTH });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    default_elo: 500,
    placement_matches: 5,
    ranks: [
      { number: 0, name: "Unranked", tier: "Unranked", min_elo: 500 },
      { number: 1, name: "Bronze I", tier: "Bronze", min_elo: 500 },
    ],
  });
  await app.close();
});

test("a report is stored once: 201, the same again 200 (with either key), other values 409", async () => {
  const app = await createRechargedApp();
  const post = (payload: unknown, headers: Record<string, string> = AUTH) =>
    app.inject({ method: "POST", url: `${BASE}/matches`, headers, payload: payload as Record<string, unknown> });

  const created = await post(REPORT);
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers["cache-control"], "no-store");
  assert.deepEqual(created.json(), {
    created: true,
    report: {
      match_id: "wfc-000123",
      environment: "live",
      status: "pending",
      played_at: "2026-09-13T11:00:00.000Z",
      received_at: TEST_NOW,
      processed_at: null,
      player1: { discord_id: ALICE, score: 2 },
      player2: { discord_id: BOB, score: 1 },
    },
  });

  const again = await post(REPORT);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json<{ created: boolean }>().created, false);

  const conflict = await post({ ...REPORT, player1: { discord_id: ALICE, score: 3 } });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), {
    error: "This match_id was already reported with other values.",
    code: "MATCH_ID_CONFLICT",
  });

  const otherKey = await post(REPORT, NEXT_AUTH);
  assert.equal(otherKey.statusCode, 200, "every key sees the same reports");
  assert.equal(otherKey.json<{ created: boolean }>().created, false);

  const read = await app.inject({ url: `${BASE}/matches/wfc-000123`, headers: NEXT_AUTH });
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json(), { report: created.json<{ report: unknown }>().report });
  await app.close();
});

test("a report must be JSON and valid; an unknown match id is 404", async () => {
  const app = await createRechargedApp();
  const text = await app.inject({
    method: "POST",
    url: `${BASE}/matches`,
    headers: { ...AUTH, "content-type": "text/plain" },
    payload: JSON.stringify(REPORT),
  });
  assert.equal(text.statusCode, 415);
  assert.equal(text.json<{ code: string }>().code, "UNSUPPORTED_MEDIA_TYPE");
  // A body Fastify has no parser for (a form, or a body without a type) is refused before the route, with Fastify's
  // code; docs/recharged-api.md lists both 415 codes.
  for (const type of [{ "content-type": "application/x-www-form-urlencoded" }, {}]) {
    const other = await app.inject({
      method: "POST",
      url: `${BASE}/matches`,
      headers: { ...AUTH, ...type },
      payload: "match_id=wfc-000123",
    });
    assert.equal(other.statusCode, 415, JSON.stringify(type));
    assert.equal(other.json<{ code: string }>().code, "FST_ERR_CTP_INVALID_MEDIA_TYPE");
  }

  const draw = await app.inject({
    method: "POST",
    url: `${BASE}/matches`,
    headers: AUTH,
    payload: { ...REPORT, player2: { discord_id: BOB, score: 2 } },
  });
  assert.equal(draw.statusCode, 400);
  assert.deepEqual(draw.json(), { error: "A rated match has a winner: the scores must differ.", code: "BAD_REQUEST" });

  const unknown = await app.inject({ url: `${BASE}/matches/wfc-999999`, headers: AUTH });
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), { error: "No report with this match_id.", code: "MATCH_NOT_FOUND" });

  const invalid = await app.inject({ url: `${BASE}/matches/${encodeURIComponent("-bad id")}`, headers: AUTH });
  assert.equal(invalid.statusCode, 400);
  await app.close();
});

test("limits count per key once rate limiting is on", async () => {
  const app = await createRechargedApp({ ...KEYS_ENV, RATE_LIMIT_ENABLED: "true" });
  const players = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.equal(players.statusCode, 200);
  assert.equal(players.headers["x-ratelimit-limit"], "600");
  const ranks = await app.inject({ url: `${BASE}/ranks`, headers: AUTH });
  assert.equal(ranks.headers["x-ratelimit-limit"], "60");
  await app.close();
});

test("the fixtures answer with their own players and ladder", async () => {
  const { app } = await createTestApp({ env: KEYS_ENV });
  const player = await app.inject({ url: `${BASE}/players/900000000000000001`, headers: AUTH });
  assert.equal(player.statusCode, 200);
  const msc = player.json<{ player: { msc_1v1: { season: { name: string }; placement: { complete: boolean } } } }>()
    .player.msc_1v1;
  assert.equal(msc.season.name, "Dusk Season 2026");
  assert.equal(msc.placement.complete, true);
  const ranks = await app.inject({ url: `${BASE}/ranks`, headers: AUTH });
  assert.equal(ranks.json<{ ranks: unknown[] }>().ranks.length, 20);
  await app.close();
});

// ---------------------------------------------------------------------------------------------------
// The Recharged login (docs/adr/0017)

const PLAYER_TOKEN = "6qrZcUqja7812RVdnEKjpzOL4CvHBFG";
const CAROL = "300000000000004242";

/** Discord's answer about PLAYER_TOKEN: issued to Recharged's application, for Carol, with identify. */
const CAROL_AUTHORIZATION: DiscordAuthorization = {
  applicationId: RECHARGED_APP,
  scopes: ["identify"],
  user: { id: CAROL, username: "carol", globalName: "Carol", bot: false },
};

/**
 * The login's world: Discord answers with `discord` (a function of the token), the profiles are created in memory
 * (as dbo.EnsurePlayer would) and the Recharged store reads them like GET /players does.
 */
async function createLoginApp(
  discord: (token: string) => Promise<DiscordAuthorization | null>,
  env: Readonly<Record<string, string>> = KEYS_ENV,
) {
  const profiles = new Map<string, RechargedPlayerRecord>([[ALICE, ALICE_RECORD]]);
  const asked: string[] = [];
  const ensured: { user: unknown; source: string }[] = [];
  const recharged = createMemoryRechargedStore({
    players: (discordId) => profiles.get(discordId) ?? null,
    ranks: LADDER,
    now: () => Date.parse(TEST_NOW),
  });
  const profileService: ProfileService = {
    ensurePlayer: () => Promise.reject(new Error("unused")),
    ensureDiscordUser: (user, source) => {
      ensured.push({ user, source });
      const existing = profiles.get(user.id);
      if (existing) return Promise.resolve({ playerId: existing.playerId, created: false });
      profiles.set(user.id, { ...ALICE_RECORD, playerId: 2600, name: user.globalName, rating: null, title: null });
      return Promise.resolve({ playerId: 2600, created: true });
    },
    getEditableProfile: () => Promise.resolve(null),
    saveEditableProfile: () => Promise.reject(new Error("unused")),
  };
  const { app } = await createTestApp({
    env,
    data: {
      recharged,
      profiles: profileService,
      readDiscordAuthorization: (token) => {
        asked.push(token);
        return discord(token);
      },
    },
  });
  const login = (payload: unknown, headers: Record<string, string> = AUTH) =>
    app.inject({
      method: "POST",
      url: `${BASE}/players`,
      headers: { ...headers, "content-type": "application/json" },
      payload: JSON.stringify(payload),
    });
  return { app, login, asked, ensured };
}

test("the login gives a player's Discord account its profile: created once (201), then found (200)", async () => {
  const { app, login, asked, ensured } = await createLoginApp(() => Promise.resolve(CAROL_AUTHORIZATION));
  const first = await login({ discord_access_token: PLAYER_TOKEN });
  assert.equal(first.statusCode, 201);
  assert.equal(first.headers["cache-control"], "no-store");
  assert.deepEqual(first.json(), {
    created: true,
    player: {
      discord_id: CAROL,
      player_id: 2600,
      name: "Carol",
      title: "",
      title_style: "",
      stats_hidden: false,
      msc_1v1: {
        season: { id: 3, name: "Dusk Season 2026", ends_at: "2026-12-02T08:00:00.000Z" },
        elo: 500,
        rank: { number: 0, name: "Unranked" },
        placement: { played: 0, required: 5, complete: false },
        wins: 0,
        losses: 0,
      },
    },
  });
  const again = await login({ discord_access_token: PLAYER_TOKEN }, NEXT_AUTH);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json<{ created: boolean; player: { player_id: number } }>().created, false);
  assert.deepEqual(asked, [PLAYER_TOKEN, PLAYER_TOKEN], "Discord is asked about the token, once per login");
  assert.deepEqual(ensured, [
    { user: { id: CAROL, username: "carol", globalName: "Carol" }, source: "recharged-login" },
    { user: { id: CAROL, username: "carol", globalName: "Carol" }, source: "recharged-login" },
  ]);
  await app.close();
});

test("an existing profile is found, not created, and answered like GET /players", async () => {
  const alice: DiscordAuthorization = {
    ...CAROL_AUTHORIZATION,
    user: { id: ALICE, username: "goldcobra", globalName: "GoldCobra", bot: false },
  };
  const { app, login } = await createLoginApp(() => Promise.resolve(alice));
  const response = await login({ discord_access_token: PLAYER_TOKEN });
  assert.equal(response.statusCode, 200);
  const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.deepEqual(response.json<{ player: unknown }>().player, read.json<{ player: unknown }>().player);
  await app.close();
});

test("only Discord's word counts: a refused token, another application, no identify or a bot never log in", async () => {
  const answers: [DiscordAuthorization | null, number, string][] = [
    [null, 401, "INVALID_DISCORD_TOKEN"],
    [{ ...CAROL_AUTHORIZATION, applicationId: "1555144702150451320" }, 403, "WRONG_DISCORD_APPLICATION"],
    [{ ...CAROL_AUTHORIZATION, scopes: [] }, 401, "INVALID_DISCORD_TOKEN"],
    [{ ...CAROL_AUTHORIZATION, user: null }, 401, "INVALID_DISCORD_TOKEN"],
    [
      { ...CAROL_AUTHORIZATION, user: { id: CAROL, username: "b", globalName: "", bot: true } },
      401,
      "INVALID_DISCORD_TOKEN",
    ],
  ];
  for (const [answer, status, code] of answers) {
    const { app, login, ensured } = await createLoginApp(() => Promise.resolve(answer));
    const response = await login({ discord_access_token: PLAYER_TOKEN });
    assert.equal(response.statusCode, status, code);
    assert.equal(response.json<{ code: string }>().code, code);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(ensured, [], "no profile without a confirmed login");
    await app.close();
  }
});

test("a Discord that cannot be asked answers 503; other failures stay errors of the API", async () => {
  const down = await createLoginApp(() => Promise.reject(new DiscordUnavailableError()));
  const response = await down.login({ discord_access_token: PLAYER_TOKEN });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), {
    error: "Discord could not be asked right now. Please try again.",
    code: "DISCORD_UNAVAILABLE",
  });
  assert.deepEqual(down.ensured, []);
  await down.app.close();

  const broken = await createLoginApp(() => Promise.reject(new Error("bug")));
  assert.equal((await broken.login({ discord_access_token: PLAYER_TOKEN })).statusCode, 500);
  await broken.app.close();
});

test("the login takes JSON with a well-formed token; nothing else reaches Discord", async () => {
  const { app, login, asked } = await createLoginApp(() => Promise.resolve(CAROL_AUTHORIZATION));
  for (const payload of [
    {},
    { discord_access_token: "" },
    { discord_access_token: "token\r\nX-Injected: 1" },
    { discord_access_token: "x".repeat(513) },
    { discord_access_token: 42 },
    { discord_id: CAROL },
  ]) {
    const response = await login(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json<{ code: string }>().code, "BAD_REQUEST");
  }
  const notJson = await app.inject({
    method: "POST",
    url: `${BASE}/players`,
    headers: { ...AUTH, "content-type": "text/plain" },
    payload: PLAYER_TOKEN,
  });
  assert.equal(notJson.statusCode, 415);
  assert.deepEqual(asked, [], "a bare Discord id, or anything that is no token, never reaches Discord");
  await app.close();
});

test("without RECHARGED_DISCORD_CLIENT_IDS, or with a wrong one, the login does not exist; the rest stays", async () => {
  for (const env of [
    { RECHARGED_API_KEYS: KEYS_ENV.RECHARGED_API_KEYS },
    { ...KEYS_ENV, RECHARGED_DISCORD_CLIENT_IDS: "not-an-id" },
  ]) {
    const { app, login, asked } = await createLoginApp(() => Promise.resolve(CAROL_AUTHORIZATION), env);
    const response = await login({ discord_access_token: PLAYER_TOKEN });
    assert.equal(response.statusCode, 404, JSON.stringify(env));
    assert.deepEqual(response.json(), { error: "Not found.", code: "NOT_FOUND" });
    assert.equal((await app.inject({ url: `${BASE}/ranks`, headers: AUTH })).statusCode, 200);
    assert.deepEqual(asked, []);
    await app.close();
  }
});

test("the access token never reaches a log line, whatever Discord answers", async () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  // The fixtures' linked player (Discord id 900000000000000001) is known to their profiles and their Recharged store.
  const fixturePlayer: DiscordAuthorization = {
    ...CAROL_AUTHORIZATION,
    user: { id: "900000000000000001", username: "sample_player", globalName: "Sample Player", bot: false },
  };
  for (const discord of [
    () => Promise.resolve(fixturePlayer),
    () => Promise.resolve(null),
    () => Promise.reject(new DiscordUnavailableError()),
    () => Promise.reject(new Error("bug")),
  ]) {
    const config = loadConfig({ NODE_ENV: "test", ...KEYS_ENV });
    const data = createFixtureDataSource({ fixedNow: TEST_NOW });
    const app = await buildApp({
      config,
      data: { ...data, readDiscordAuthorization: discord },
      loggerInstance: pino({ level: "trace" }, stream),
    });
    await app.inject({
      method: "POST",
      url: `${BASE}/players`,
      headers: { ...AUTH, "content-type": "application/json" },
      payload: JSON.stringify({ discord_access_token: PLAYER_TOKEN }),
    });
    await app.close();
  }
  const logged = lines.join("");
  assert.match(logged, /\[recharged\] Login/);
  assert.match(logged, /\[recharged\] Discord could not be asked/);
  assert.doesNotMatch(logged, new RegExp(PLAYER_TOKEN));
  assert.doesNotMatch(logged, new RegExp(KEY));
});

test("the login's limit counts per key", async () => {
  const { app, login } = await createLoginApp(() => Promise.resolve(CAROL_AUTHORIZATION), {
    ...KEYS_ENV,
    RATE_LIMIT_ENABLED: "true",
  });
  const response = await login({ discord_access_token: PLAYER_TOKEN });
  assert.equal(response.headers["x-ratelimit-limit"], "120");
  await app.close();
});
