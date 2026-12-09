import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import pino from "pino";
import { buildApp } from "../../app.ts";
import { loadConfig } from "../../config.ts";
import { createFixtureDataSource } from "../../fixtures/data-source.ts";
import { RECHARGED_RATING_DATASET_KEYS } from "../../cache/public-data-keys.ts";
import { silentLogger } from "../../lib/logger.ts";
import { TEST_NOW, createTestApp } from "../../test-support/app.ts";
import { DiscordUnavailableError, type DiscordAuthorization } from "../auth/discord-oauth.ts";
import type { ProfileService } from "../profile/service.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { createXpService } from "../xp/service.ts";
import { createMemoryXpStore } from "../xp/store.ts";
import { TITLE_CATEGORY } from "../titles/catalog.ts";
import { digestApiKey } from "./keys.ts";
import {
  createMemoryRechargedStore,
  type MemoryRating,
  type RankRecord,
  type RechargedPlayerRecord,
  type StoredMatchReport,
} from "./service.ts";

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
/** An MSC title, which Recharged offers, and its MSBL variant, which it does not. */
const MSC_CHAMPION: CatalogTitle = {
  ...RECHARGED_DEV,
  id: 281,
  code: "msl-2026-spring-champion-msc",
  name: "MSL 2026 SPRING CHAMPION",
  category: TITLE_CATEGORY.msl,
  categoryName: "MSL Titles",
  categorySort: 2,
  ruleKind: "tournament-name",
  gameCode: "MSC",
};
const MSBL_CHAMPION: CatalogTitle = {
  ...MSC_CHAMPION,
  id: 280,
  code: "msl-2026-spring-champion-msbl",
  gameCode: "MSBL",
};
/** The titles Alice can select, as titles/availability.ts lists them. */
const ALICE_TITLES = [RECHARGED_DEV, MSBL_CHAMPION, MSC_CHAMPION];
/** A title of shame (docs/adr/0021): in nobody's list; Recharged's moderators force it. */
const SKILL_NOT_FOUND: CatalogTitle = {
  ...RECHARGED_DEV,
  id: 401,
  code: "skill-not-found",
  name: "SKILL NOT FOUND",
  category: TITLE_CATEGORY.shame,
  categoryName: "Titles of Shame",
  categorySort: 7,
  ruleKind: "shame",
};
const CATALOG = [RECHARGED_DEV, MSC_CHAMPION, MSBL_CHAMPION, SKILL_NOT_FOUND];
const MODERATOR = "300000000000000777";
/** A week after the tests' clock: a title of shame's deadline. */
const NEXT_WEEK = "2026-09-20T12:00:00Z";
const SEASON = { id: 4, name: "Chill Season 2026", endsAt: new Date("2027-03-03T08:00:00.000Z") };
const ALICE_RECORD: RechargedPlayerRecord = {
  playerId: 223,
  name: "GoldCobra",
  hideStats: false,
  season: SEASON,
  rating: {
    elo: 812.4,
    rankNumber: 5,
    rankName: "Silver II",
    placementPlayed: 5,
    placementComplete: true,
    wins: 12,
    losses: 7,
    reward: { highestEarnedTierOrder: 4, currentTargetTierOrder: 5, currentTargetWins: 2, requiredWins: 5 },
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

/** A report's season is not activated yet: the memory store leaves it pending. */
const WAITING: MemoryRating = { status: "waiting", reason: "season_not_active_yet" };

async function createRechargedApp(
  env: Readonly<Record<string, string>> = KEYS_ENV,
  rate: (report: StoredMatchReport) => MemoryRating | Promise<MemoryRating> = () => WAITING,
) {
  const recharged = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? ALICE_RECORD : null),
    titles: (discordId) => (discordId === ALICE ? ALICE_TITLES : []),
    catalog: CATALOG,
    ranks: LADDER,
    seasonId: SEASON.id,
    now: () => Date.parse(TEST_NOW),
    rate,
  });
  return (await createTestApp({ env, data: { recharged } })).app;
}

const ROUTES = [
  { method: "GET" as const, url: `${BASE}/players/${ALICE}` },
  { method: "GET" as const, url: `${BASE}/ranks` },
  { method: "POST" as const, url: `${BASE}/matches`, payload: REPORT },
  { method: "GET" as const, url: `${BASE}/matches/wfc-000123` },
  { method: "POST" as const, url: `${BASE}/players`, payload: { discord_access_token: "player-token" } },
  { method: "GET" as const, url: `${BASE}/players/${ALICE}/titles` },
  { method: "GET" as const, url: `${BASE}/players/${ALICE}/xp` },
  {
    method: "PUT" as const,
    url: `${BASE}/players/title`,
    payload: { discord_access_token: "player-token", title: "" },
  },
  { method: "GET" as const, url: `${BASE}/shame-titles` },
  {
    method: "PUT" as const,
    url: `${BASE}/players/${ALICE}/shame-title`,
    payload: { title: "skill-not-found", locked_until: NEXT_WEEK, moderator_discord_id: MODERATOR },
  },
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
      title_locked_until: null,
      stats_hidden: false,
      msc_1v1: {
        season: { id: 4, name: "Chill Season 2026", ends_at: "2027-03-03T08:00:00.000Z" },
        elo: 812,
        rank: { number: 5, name: "Silver II" },
        placement: { played: 5, required: 5, complete: true },
        season_reward_level: { number: 5, name: "Diamond", wins: 2, required: 5 },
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

test("a player's Recharged titles by Discord id: the selectable ones Recharged shows, and the selected one", async () => {
  const app = await createRechargedApp();
  const found = await app.inject({ url: `${BASE}/players/${ALICE}/titles`, headers: AUTH });
  assert.equal(found.statusCode, 200);
  assert.equal(found.headers["cache-control"], "no-store");
  assert.deepEqual(found.json(), {
    selected: "recharged-dev",
    locked_until: null,
    titles: [
      { code: "recharged-dev", title: "RECHARGED DEV", title_style: "developer" },
      { code: "msl-2026-spring-champion-msc", title: "MSL 2026 SPRING CHAMPION", title_style: "msl" },
    ],
  });
  const unknown = await app.inject({ url: `${BASE}/players/${BOB}/titles`, headers: AUTH });
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), { error: "No player is linked to this Discord account.", code: "PLAYER_NOT_FOUND" });
  const invalid = await app.inject({ url: `${BASE}/players/12345/titles`, headers: AUTH });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json<{ code: string }>().code, "BAD_REQUEST");
  await app.close();
});

test("a player's XP by Discord id (docs/adr/0022): null while XP is off for them, the player's own when on", async () => {
  const off = await createRechargedApp();
  const hidden = await off.inject({ url: `${BASE}/players/${ALICE}/xp`, headers: AUTH });
  assert.equal(hidden.statusCode, 200);
  assert.equal(hidden.headers["cache-control"], "no-store");
  assert.deepEqual(hidden.json(), { xp: null });
  const unknown = await off.inject({ url: `${BASE}/players/300000000000009999/xp`, headers: AUTH });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json<{ code: string }>().code, "PLAYER_NOT_FOUND");
  const malformed = await off.inject({ url: `${BASE}/players/abc/xp`, headers: AUTH });
  assert.equal(malformed.statusCode, 400);
  await off.close();

  const now = Date.parse(TEST_NOW);
  const xp = createXpService({
    store: createMemoryXpStore({
      now: () => now,
      state: {
        mode: "on",
        epoch: 1,
        epochStartedAt: new Date(now - 86_400_000),
        modeChangedAt: new Date(now - 86_400_000),
      },
      playerIdOf: (discordId) => (discordId === ALICE ? 223 : null),
      seed: [{ playerId: 223, totalXp: 4_240 }],
    }),
    log: silentLogger,
    now: () => now,
  });
  const recharged = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? ALICE_RECORD : null),
    catalog: CATALOG,
    ranks: LADDER,
    seasonId: SEASON.id,
    now: () => now,
  });
  const { app } = await createTestApp({ env: KEYS_ENV, data: { recharged, xp } });
  const shown = await app.inject({ url: `${BASE}/players/${ALICE}/xp`, headers: AUTH });
  assert.deepEqual(shown.json(), {
    xp: {
      level: 13,
      max_level: 9999,
      xp_in_level: 40,
      xp_for_level: 350,
      total_xp: 4_240,
      daily_bonus_available: true,
      boosted_matches_left: 3,
      xp_day_ends_at: "2026-09-14T00:00:00.000Z",
    },
  });
  await app.close();
});

test("the rank ladder", async () => {
  const app = await createRechargedApp();
  const response = await app.inject({ url: `${BASE}/ranks`, headers: AUTH });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    default_elo: 1000,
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
      reject_reason: null,
      player1: { discord_id: ALICE, score: 2, goals: null },
      player2: { discord_id: BOB, score: 1, goals: null },
      forfeit: null,
      duration_seconds: null,
      ruleset: null,
    },
    standings: null,
    xp: null,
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
  assert.deepEqual(read.json(), { report: created.json<{ report: unknown }>().report, standings: null, xp: null });
  await app.close();
});

async function createRatingApp(
  rate: (report: StoredMatchReport) => MemoryRating | Promise<MemoryRating>,
  invalidated: (readonly string[])[] = [],
) {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? ALICE_RECORD : null),
    titles: (discordId) => (discordId === ALICE ? ALICE_TITLES : []),
    ranks: LADDER,
    seasonId: SEASON.id,
    now: () => Date.parse(TEST_NOW),
    rate,
  });
  const { app } = await createTestApp({
    env: KEYS_ENV,
    data: {
      recharged: store,
      publicData: {
        get: () => Promise.reject(new Error("unused")),
        invalidate: (keys) => {
          invalidated.push(keys);
        },
      },
    },
  });
  return { app, store };
}

const RATED: MemoryRating = {
  status: "rated",
  changes: { player1: { eloBefore: 790.2, eloAfter: 812.4 }, player2: { eloBefore: 1000, eloAfter: 978 } },
};

test("a new report is rated in its own request: the answer carries both players' standings at once", async () => {
  const invalidated: (readonly string[])[] = [];
  const { app } = await createRatingApp(() => RATED, invalidated);
  const answer = await app.inject({ method: "POST", url: `${BASE}/matches`, headers: AUTH, payload: REPORT });

  assert.equal(answer.statusCode, 201);
  const body = answer.json<{ created: boolean; report: { status: string }; standings: unknown; xp: unknown }>();
  assert.equal(body.created, true);
  assert.equal(body.report.status, "rated");
  const alice = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.deepEqual(body.standings, {
    player1: { player: alice.json<{ player: unknown }>().player, elo_before: 790, elo_change: 22 },
    player2: null,
  });
  // XP beside the standings: off for Alice (no tester in the fixtures' test mode), no player for Bob.
  assert.deepEqual(body.xp, { player1: null, player2: null });
  assert.deepEqual(invalidated, [RECHARGED_RATING_DATASET_KEYS], "the rating reloads the MSC ladder and players");

  const again = await app.inject({ method: "POST", url: `${BASE}/matches`, headers: AUTH, payload: REPORT });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), { ...body, created: false }, "the same report again: the same answer");
  const read = await app.inject({ url: `${BASE}/matches/wfc-000123`, headers: AUTH });
  assert.deepEqual(read.json(), { report: body.report, standings: body.standings, xp: body.xp });
  assert.deepEqual(invalidated, [RECHARGED_RATING_DATASET_KEYS], "repeats and reads reload nothing more");
  await app.close();
});

test("a rated report whose standings cannot be read is answered without them, not with an error", async () => {
  const { app, store } = await createRatingApp(() => RATED);
  store.findStandings = () => Promise.reject(new Error("Connection is closed."));
  const answer = await app.inject({ method: "POST", url: `${BASE}/matches`, headers: AUTH, payload: REPORT });
  assert.equal(answer.statusCode, 201);
  const body = answer.json<{ report: { status: string }; standings: unknown }>();
  assert.equal(body.report.status, "rated");
  assert.equal(body.standings, null);
  await app.close();
});

test("a report that cannot be rated yet is answered pending; one that never counts, rejected with its reason", async () => {
  const waiting = await createRatingApp(() => WAITING);
  const pending = await waiting.app.inject({ method: "POST", url: `${BASE}/matches`, headers: AUTH, payload: REPORT });
  assert.equal(pending.statusCode, 201);
  assert.equal(pending.json<{ report: { status: string } }>().report.status, "pending");
  assert.equal(pending.json<{ standings: unknown }>().standings, null);
  await waiting.app.close();

  const invalidated: (readonly string[])[] = [];
  const closed = await createRatingApp(() => ({ status: "rejected", reason: "season_closed" }), invalidated);
  const rejected = await closed.app.inject({ method: "POST", url: `${BASE}/matches`, headers: AUTH, payload: REPORT });
  const body = rejected.json<{ report: { status: string; reject_reason: string }; standings: unknown }>();
  assert.equal(body.report.status, "rejected");
  assert.equal(body.report.reject_reason, "season_closed");
  assert.equal(body.standings, null);
  assert.deepEqual(invalidated, [], "a rejection changes no list");
  await closed.app.close();
});

test("a rating that fails leaves the report stored and pending: the answer is 201, not an error", async () => {
  const { app } = await createRatingApp(() => {
    throw new Error("Connection is closed.");
  });
  const answer = await app.inject({ method: "POST", url: `${BASE}/matches`, headers: AUTH, payload: REPORT });
  assert.equal(answer.statusCode, 201);
  assert.equal(answer.json<{ report: { status: string } }>().report.status, "pending");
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
  const titles = await app.inject({ url: `${BASE}/players/${ALICE}/titles`, headers: AUTH });
  assert.equal(titles.headers["x-ratelimit-limit"], "600");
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
  // The signed-in sample's titles: no SMS or MSBL one among them, and none selected.
  const titles = await app.inject({ url: `${BASE}/players/900000000000000001/titles`, headers: AUTH });
  const choice = titles.json<{ selected: string; titles: { code: string }[] }>();
  assert.equal(titles.statusCode, 200);
  assert.equal(choice.selected, "");
  const codes = choice.titles.map((title) => title.code);
  assert.ok(codes.includes("tournament-winner-msc") && codes.includes("legacy-megastriker"), codes.join());
  assert.ok(!codes.some((code) => code.endsWith("-msbl") || code.endsWith("-sms")), codes.join());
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
    titles: (discordId) => (discordId === ALICE ? ALICE_TITLES : []),
    catalog: CATALOG,
    ranks: LADDER,
    seasonId: SEASON.id,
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
    findPlayerId: () => Promise.resolve(null),
    findClubIds: () => Promise.resolve([]),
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
  const pick = (payload: unknown, headers: Record<string, string> = AUTH) =>
    app.inject({
      method: "PUT",
      url: `${BASE}/players/title`,
      headers: { ...headers, "content-type": "application/json" },
      payload: JSON.stringify(payload),
    });
  const shame = (payload: unknown, discordId = ALICE) =>
    app.inject({
      method: "PUT",
      url: `${BASE}/players/${discordId}/shame-title`,
      headers: { ...AUTH, "content-type": "application/json" },
      payload: JSON.stringify(payload),
    });
  return { app, login, pick, shame, asked, ensured };
}

/** Discord's answer about PLAYER_TOKEN when it is Alice's, who has a profile and titles. */
const ALICE_AUTHORIZATION: DiscordAuthorization = {
  ...CAROL_AUTHORIZATION,
  user: { id: ALICE, username: "goldcobra", globalName: "GoldCobra", bot: false },
};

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
      title_locked_until: null,
      stats_hidden: false,
      msc_1v1: {
        season: { id: 4, name: "Chill Season 2026", ends_at: "2027-03-03T08:00:00.000Z" },
        elo: 1000,
        rank: { number: 0, name: "Unranked" },
        placement: { played: 0, required: 5, complete: false },
        season_reward_level: { number: 0, name: "Unranked", wins: 0, required: 5 },
        wins: 0,
        losses: 0,
      },
    },
    xp: null,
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
  const { app, login } = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION));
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
    await app.inject({
      method: "PUT",
      url: `${BASE}/players/title`,
      headers: { ...AUTH, "content-type": "application/json" },
      payload: JSON.stringify({ discord_access_token: PLAYER_TOKEN, title: "" }),
    });
    await app.close();
  }
  const logged = lines.join("");
  assert.match(logged, /\[recharged\] Login/);
  assert.match(logged, /\[recharged\] Title pick/);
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

// ---------------------------------------------------------------------------------------------------
// The title pick in Recharged (owner, 2026-11-29)

const MSC_PICK = { discord_access_token: PLAYER_TOKEN, title: "msl-2026-spring-champion-msc" };

test("a pick: the player whose token Discord confirms picks one of their Recharged titles, or none", async () => {
  const { app, pick, asked } = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION));
  const titleOf = async () => {
    const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
    const { title, title_style } = read.json<{ player: { title: string; title_style: string } }>().player;
    return [title, title_style];
  };

  const picked = await pick(MSC_PICK);
  assert.equal(picked.statusCode, 200);
  assert.equal(picked.headers["cache-control"], "no-store");
  const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.deepEqual(picked.json(), read.json(), "the answer is GET /players'");
  assert.deepEqual(await titleOf(), ["MSL 2026 SPRING CHAMPION", "msl"]);
  const titles = await app.inject({ url: `${BASE}/players/${ALICE}/titles`, headers: AUTH });
  assert.equal(titles.json<{ selected: string }>().selected, "msl-2026-spring-champion-msc");

  const again = await pick(MSC_PICK, NEXT_AUTH);
  assert.equal(again.statusCode, 200, "the same pick again is answered the same");
  assert.deepEqual(again.json(), picked.json());

  const none = await pick({ discord_access_token: PLAYER_TOKEN, title: "" });
  assert.equal(none.statusCode, 200);
  assert.deepEqual(await titleOf(), ["", ""]);
  assert.deepEqual(asked, [PLAYER_TOKEN, PLAYER_TOKEN, PLAYER_TOKEN], "Discord is asked once per pick");
  await app.close();
});

test("a title the player cannot pick in Recharged is 422; a player without a profile 404, and none is created", async () => {
  const { app, pick } = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION));
  for (const title of ["msl-2026-spring-champion-msbl", "no-such-title"]) {
    const refused = await pick({ discord_access_token: PLAYER_TOKEN, title });
    assert.equal(refused.statusCode, 422, title);
    assert.deepEqual(refused.json(), {
      error: "The player cannot pick this title in Recharged.",
      code: "TITLE_NOT_AVAILABLE",
    });
  }
  const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.equal(
    read.json<{ player: { title: string } }>().player.title,
    "RECHARGED DEV",
    "a refused pick changes nothing",
  );
  await app.close();

  const carol = await createLoginApp(() => Promise.resolve(CAROL_AUTHORIZATION));
  const missing = await carol.pick({ discord_access_token: PLAYER_TOKEN, title: "" });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: "No player is linked to this Discord account.", code: "PLAYER_NOT_FOUND" });
  assert.deepEqual(carol.ensured, []);
  await carol.app.close();
});

test("a pick needs Discord's word like the login: a key alone, a refused token or another application never pick", async () => {
  const answers: [DiscordAuthorization | null, number, string][] = [
    [null, 401, "INVALID_DISCORD_TOKEN"],
    [{ ...ALICE_AUTHORIZATION, applicationId: "1555144702150451320" }, 403, "WRONG_DISCORD_APPLICATION"],
    [{ ...ALICE_AUTHORIZATION, scopes: [] }, 401, "INVALID_DISCORD_TOKEN"],
  ];
  for (const [answer, status, code] of answers) {
    const { app, pick } = await createLoginApp(() => Promise.resolve(answer));
    const response = await pick(MSC_PICK);
    assert.equal(response.statusCode, status, code);
    assert.equal(response.json<{ code: string }>().code, code);
    const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
    assert.equal(read.json<{ player: { title: string } }>().player.title, "RECHARGED DEV");
    await app.close();
  }

  const down = await createLoginApp(() => Promise.reject(new DiscordUnavailableError()));
  const unavailable = await down.pick(MSC_PICK);
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.json<{ code: string }>().code, "DISCORD_UNAVAILABLE");
  await down.app.close();
});

test("a pick takes JSON with a token and a title code; nothing else reaches Discord", async () => {
  const { app, pick, asked } = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION));
  for (const payload of [
    { title: "msl-2026-spring-champion-msc" },
    { discord_access_token: "token\r\nX-Injected: 1", title: "" },
    { discord_access_token: PLAYER_TOKEN },
    { discord_access_token: PLAYER_TOKEN, title: null },
    { discord_access_token: PLAYER_TOKEN, title: "MSL 2026 SPRING CHAMPION" },
    { discord_access_token: PLAYER_TOKEN, title: 281 },
  ]) {
    const response = await pick(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json<{ code: string }>().code, "BAD_REQUEST");
  }
  const notJson = await app.inject({
    method: "PUT",
    url: `${BASE}/players/title`,
    headers: { ...AUTH, "content-type": "text/plain" },
    payload: JSON.stringify(MSC_PICK),
  });
  assert.equal(notJson.statusCode, 415);
  assert.equal(notJson.json<{ code: string }>().code, "UNSUPPORTED_MEDIA_TYPE");
  assert.deepEqual(asked, []);
  await app.close();
});

test("with the fixtures, a pick in Recharged is the website's title too", async () => {
  // The fixtures' signed-in sample (Discord id 900000000000000001, player 1) has TOURNAMENT WINNER of MSC unlocked.
  const sample: DiscordAuthorization = {
    ...CAROL_AUTHORIZATION,
    user: { id: "900000000000000001", username: "sample_player", globalName: "Sample Player", bot: false },
  };
  const { app } = await createTestApp({
    env: KEYS_ENV,
    data: { readDiscordAuthorization: () => Promise.resolve(sample) },
  });
  const websiteTitle = async () =>
    (await app.inject({ url: "/api/players/1/profile" })).json<{ player: { title: string } }>().player.title;
  assert.equal(await websiteTitle(), "");

  const picked = await app.inject({
    method: "PUT",
    url: `${BASE}/players/title`,
    headers: { ...AUTH, "content-type": "application/json" },
    payload: JSON.stringify({ discord_access_token: PLAYER_TOKEN, title: "tournament-winner-msc" }),
  });
  assert.equal(picked.statusCode, 200);
  assert.equal(picked.json<{ player: { title: string } }>().player.title, "TOURNAMENT WINNER");
  assert.equal(await websiteTitle(), "TOURNAMENT WINNER");
  const titles = await app.inject({ url: `${BASE}/players/900000000000000001/titles`, headers: AUTH });
  assert.equal(titles.json<{ selected: string }>().selected, "tournament-winner-msc");
  await app.close();
});

test("without RECHARGED_DISCORD_CLIENT_IDS there is no pick; its limit counts per key", async () => {
  const off = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION), {
    RECHARGED_API_KEYS: KEYS_ENV.RECHARGED_API_KEYS,
  });
  const missing = await off.pick(MSC_PICK);
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: "Not found.", code: "NOT_FOUND" });
  assert.deepEqual(off.asked, []);
  assert.equal((await off.app.inject({ url: `${BASE}/players/${ALICE}/titles`, headers: AUTH })).statusCode, 200);
  await off.app.close();

  const limited = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION), {
    ...KEYS_ENV,
    RATE_LIMIT_ENABLED: "true",
  });
  assert.equal((await limited.pick(MSC_PICK)).headers["x-ratelimit-limit"], "120");
  await limited.app.close();
});

// Titles of shame (docs/adr/0021) ---------------------------------------------------------------------------------

const SHAME = { title: "skill-not-found", locked_until: NEXT_WEEK, moderator_discord_id: MODERATOR };

test("a moderator forces a title of shame: the player shows it and cannot pick until the deadline; lifting ends it", async () => {
  const { app, pick, shame } = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION));
  const player = async () =>
    (await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH })).json<{
      player: { title: string; title_style: string; title_locked_until: string | null };
    }>().player;

  const set = await shame({ ...SHAME, reason: "  Boo deke goals  " });
  assert.equal(set.statusCode, 200);
  assert.equal(set.headers["cache-control"], "no-store");
  const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.deepEqual(set.json(), read.json(), "the answer is GET /players'");
  const shown = await player();
  assert.deepEqual(
    [shown.title, shown.title_style, shown.title_locked_until],
    ["SKILL NOT FOUND", "shame", "2026-09-20T12:00:00.000Z"],
  );
  const titles = await app.inject({ url: `${BASE}/players/${ALICE}/titles`, headers: AUTH });
  assert.deepEqual(titles.json<{ selected: string; locked_until: string | null; titles: { code: string }[] }>(), {
    selected: "skill-not-found",
    locked_until: "2026-09-20T12:00:00.000Z",
    titles: [
      { code: "recharged-dev", title: "RECHARGED DEV", title_style: "developer" },
      { code: "msl-2026-spring-champion-msc", title: "MSL 2026 SPRING CHAMPION", title_style: "msl" },
    ],
  });

  const list = await app.inject({ url: `${BASE}/shame-titles`, headers: AUTH });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json(), {
    titles: [{ code: "skill-not-found", title: "SKILL NOT FOUND", title_style: "shame" }],
    players: [
      {
        discord_id: ALICE,
        player_id: 223,
        name: "GoldCobra",
        code: "skill-not-found",
        title: "SKILL NOT FOUND",
        title_style: "shame",
        locked_until: "2026-09-20T12:00:00.000Z",
        locked: true,
        reason: "Boo deke goals",
        moderator_discord_id: MODERATOR,
        assigned_at: TEST_NOW,
      },
    ],
  });

  const locked = await pick(MSC_PICK);
  assert.equal(locked.statusCode, 409);
  assert.deepEqual(locked.json(), {
    error: "A moderator has locked the player's title: GET /players shows until when (title_locked_until).",
    code: "TITLE_LOCKED",
  });
  assert.equal((await player()).title, "SKILL NOT FOUND", "a locked pick changes nothing");

  // The same again changes nothing; a later deadline moves it.
  assert.equal((await shame({ ...SHAME, reason: "Boo deke goals" })).statusCode, 200);
  const moved = await shame({ ...SHAME, locked_until: "2026-09-27T12:00:00+02:00" });
  assert.equal(
    moved.json<{ player: { title_locked_until: string } }>().player.title_locked_until,
    "2026-09-27T10:00:00.000Z",
  );

  const lifted = await shame({ title: "", moderator_discord_id: MODERATOR });
  assert.equal(lifted.statusCode, 200);
  assert.deepEqual(
    [(await player()).title, (await player()).title_locked_until],
    ["RECHARGED DEV", null],
    "the player's own title shows again",
  );
  assert.deepEqual(
    (await app.inject({ url: `${BASE}/shame-titles`, headers: AUTH })).json<{ players: [] }>().players,
    [],
  );
  assert.equal((await pick(MSC_PICK)).statusCode, 200);
  await app.close();
});

test("a title of shame's change is JSON and valid; no title of shame is 422, a player without a profile 404", async () => {
  const { app, shame } = await createLoginApp(() => Promise.resolve(ALICE_AUTHORIZATION));
  const notJson = await app.inject({
    method: "PUT",
    url: `${BASE}/players/${ALICE}/shame-title`,
    headers: { ...AUTH, "content-type": "text/plain" },
    payload: "skill-not-found",
  });
  assert.equal(notJson.statusCode, 415);
  assert.equal(notJson.json<{ code: string }>().code, "UNSUPPORTED_MEDIA_TYPE");

  const invalid: [unknown, string][] = [
    [[], "Send the title of shame as a JSON object."],
    [{ ...SHAME, title: "SKILL NOT FOUND" }, 'title must be the code of a title of shame, or "" to lift it.'],
    [
      { ...SHAME, moderator_discord_id: 300000000000000 },
      "moderator_discord_id must be the moderator's Discord user id: 15 to 20 digits, sent as a string.",
    ],
    [
      { ...SHAME, moderator_discord_id: undefined },
      "moderator_discord_id must be the moderator's Discord user id: 15 to 20 digits, sent as a string.",
    ],
    [{ ...SHAME, reason: 7 }, "reason must be text."],
    [{ ...SHAME, reason: "x".repeat(201) }, "reason must be at most 200 characters."],
    [
      { ...SHAME, locked_until: undefined },
      "locked_until must be an ISO 8601 time with its offset, e.g. 2026-12-20T18:00:00Z.",
    ],
    [
      { ...SHAME, locked_until: "2026-09-20" },
      "locked_until must be an ISO 8601 time with its offset, e.g. 2026-12-20T18:00:00Z.",
    ],
    [{ ...SHAME, locked_until: TEST_NOW }, "locked_until must lie in the future."],
    [{ ...SHAME, locked_until: "2027-09-15T12:00:00Z" }, "locked_until must lie at most 366 days ahead."],
  ];
  for (const [payload, message] of invalid) {
    const response = await shame(payload);
    assert.equal(response.statusCode, 400, message);
    assert.deepEqual(response.json(), { error: message, code: "BAD_REQUEST" });
  }
  const badId = await shame(SHAME, "12345");
  assert.equal(badId.statusCode, 400);

  const notShame = await shame({ ...SHAME, title: "msl-2026-spring-champion-msc" });
  assert.equal(notShame.statusCode, 422);
  assert.deepEqual(notShame.json(), {
    error: "This is no title of shame (GET /shame-titles).",
    code: "TITLE_NOT_AVAILABLE",
  });
  const missing = await shame(SHAME, BOB);
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json<{ code: string }>().code, "PLAYER_NOT_FOUND");
  const read = await app.inject({ url: `${BASE}/players/${ALICE}`, headers: AUTH });
  assert.equal(read.json<{ player: { title: string } }>().player.title, "RECHARGED DEV", "nothing changed");
  await app.close();
});

test("with the fixtures, a title of shame shows on the website too, until it is lifted", async () => {
  const { app } = await createTestApp({ env: KEYS_ENV });
  // Fixture player 3 has a Discord id (910000000000000003) and no title selected.
  const websiteTitle = async () =>
    (await app.inject({ url: "/api/players/3/profile" })).json<{ player: { title: string; title_style: string } }>()
      .player;
  const before = await websiteTitle();
  assert.equal(before.title, "");

  const change = (payload: unknown) =>
    app.inject({
      method: "PUT",
      url: `${BASE}/players/910000000000000003/shame-title`,
      headers: { ...AUTH, "content-type": "application/json" },
      payload: JSON.stringify(payload),
    });
  const set = await change({
    title: "allergic-to-fair-play",
    locked_until: NEXT_WEEK,
    moderator_discord_id: MODERATOR,
  });
  assert.equal(set.statusCode, 200);
  assert.deepEqual(await websiteTitle(), { ...before, title: "ALLERGIC TO FAIR PLAY", title_style: "shame" });
  assert.equal((await change({ title: "", moderator_discord_id: MODERATOR })).statusCode, 200);
  assert.deepEqual(await websiteTitle(), before);
  await app.close();
});
