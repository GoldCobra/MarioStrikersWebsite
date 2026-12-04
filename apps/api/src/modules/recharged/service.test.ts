import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../http/errors.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { TITLE_CATEGORY } from "../titles/catalog.ts";
import {
  changesRechargedTitle,
  createMemoryRechargedStore,
  decideTitlePick,
  parseMatchReport,
  rechargedTitleChoice,
  createRatingRefresher,
  isFreshlyRated,
  rechargedTitles,
  settleReport,
  submitMatchReport,
  titleCodeOf,
  toMatchResponse,
  toPlayerResponse,
  toRanksResponse,
  toReportResponse,
  toTitlesResponse,
  type MatchStandings,
  type RankRecord,
  type RechargedPlayerRecord,
  type StoredMatchReport,
} from "./service.ts";

const NOW = Date.parse("2026-11-27T18:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ALICE = "195905866527014912";
const BOB = "329703291980087296";

const VALID = {
  match_id: "wfc-2026-11-27:000123",
  played_at: "2026-11-27T17:54:11.875Z",
  player1: { discord_id: ALICE, score: 2 },
  player2: { discord_id: BOB, score: 1 },
};

const LADDER: readonly RankRecord[] = [
  { rankNumber: 0, name: "Unranked", tier: "Unranked", minElo: 500 },
  { rankNumber: 1, name: "Bronze I", tier: "Bronze", minElo: 500 },
  { rankNumber: 2, name: "Bronze II", tier: "Bronze", minElo: 570 },
];

const SEASON = { id: 3, name: "Dusk Season 2026", endsAt: new Date("2026-12-02T08:00:00.000Z") };

function player(overrides: Partial<RechargedPlayerRecord> = {}): RechargedPlayerRecord {
  return {
    playerId: 223,
    name: "GoldCobra",
    hideStats: false,
    season: SEASON,
    rating: {
      elo: 812.4567,
      rankNumber: 5,
      rankName: "Silver II",
      placementPlayed: 5,
      placementComplete: true,
      wins: 12,
      losses: 7,
    },
    unranked: { elo: 500, name: "Unranked" },
    title: null,
    ...overrides,
  };
}

function catalogTitle(name: string, overrides: Partial<CatalogTitle> = {}): CatalogTitle {
  return {
    id: 1,
    code: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name,
    category: TITLE_CATEGORY.free,
    categoryName: "",
    categorySort: 0,
    isGlobal: false,
    sortOrder: 1,
    ruleKind: "manual",
    ruleParams: "",
    styleKey: "",
    exclusiveGroup: "",
    exclusiveLevel: 0,
    gameCode: "",
    isActive: true,
    ...overrides,
  };
}

function badRequestMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof HttpError);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "BAD_REQUEST");
    return error.message;
  }
  assert.fail("expected a 400");
}

test("a valid report is read with its time in whole UTC seconds", () => {
  const report = parseMatchReport(VALID, NOW);
  assert.deepEqual(report, {
    matchId: "wfc-2026-11-27:000123",
    playedAt: new Date("2026-11-27T17:54:11.000Z"),
    player1: { discordId: ALICE, score: 2 },
    player2: { discordId: BOB, score: 1 },
  });
  const offset = parseMatchReport({ ...VALID, played_at: "2026-11-27T19:54:11+02:00" }, NOW);
  assert.equal(offset.playedAt.toISOString(), "2026-11-27T17:54:11.000Z");
});

test("played_at may lie up to 5 minutes ahead and up to 30 days back", () => {
  const at = (time: number): string => new Date(time).toISOString();
  assert.ok(parseMatchReport({ ...VALID, played_at: at(NOW + 5 * MINUTE) }, NOW));
  assert.ok(parseMatchReport({ ...VALID, played_at: at(NOW - 30 * DAY) }, NOW));
  assert.equal(
    badRequestMessage(() => parseMatchReport({ ...VALID, played_at: at(NOW + 5 * MINUTE + 1000) }, NOW)),
    "played_at lies in the future.",
  );
  assert.equal(
    badRequestMessage(() => parseMatchReport({ ...VALID, played_at: at(NOW - 30 * DAY - 1000) }, NOW)),
    "played_at is more than 30 days ago.",
  );
});

test("every rule of a report has its own message", () => {
  const cases: readonly [unknown, string][] = [
    [null, "Send the report as a JSON object."],
    [[VALID], "Send the report as a JSON object."],
    ["text", "Send the report as a JSON object."],
    ...["", "-starts-with-dash", "has space", "x".repeat(65), 12, "ümlaut"].map((matchId): [unknown, string] => [
      { ...VALID, match_id: matchId },
      "match_id must be 1 to 64 letters, digits or . _ : -, starting with a letter or digit.",
    ]),
    ...[
      "2026-11-27T17:54:11",
      "2026-11-27",
      "yesterday",
      "2026-02-30T10:00:00Z",
      "2026-02-29T10:00:00Z",
      "2026-11-27T24:00:00Z",
      "2026-11-27T17:60:11Z",
      "2026-11-27T17:54:11+24:00",
      "2026-11-27 17:54:11Z",
      1764266051000,
      null,
    ].map((playedAt): [unknown, string] => [
      { ...VALID, played_at: playedAt },
      "played_at must be an ISO 8601 time with its offset, e.g. 2026-11-27T18:04:11Z.",
    ]),
    ...[
      undefined,
      {},
      { discord_id: 195905866527014912 },
      { discord_id: "12345" },
      { discord_id: "1959x5866527014912" },
    ].map((side): [unknown, string] => [
      { ...VALID, player1: side },
      "player1.discord_id must be a Discord user id: 15 to 20 digits, sent as a string.",
    ]),
    ...[undefined, -1, 100, 1.5, "2"].map((score): [unknown, string] => [
      { ...VALID, player2: { discord_id: BOB, score } },
      "player2.score must be a whole number from 0 to 99.",
    ]),
    [{ ...VALID, player2: { discord_id: ALICE, score: 1 } }, "player1 and player2 must be different players."],
    [{ ...VALID, player2: { discord_id: BOB, score: 2 } }, "A rated match has a winner: the scores must differ."],
  ];
  for (const [body, message] of cases) {
    assert.equal(
      badRequestMessage(() => parseMatchReport(body, NOW)),
      message,
      JSON.stringify(body),
    );
  }
  assert.ok(parseMatchReport({ ...VALID, match_id: "x".repeat(64) }, NOW));
  assert.ok(parseMatchReport({ ...VALID, match_id: "A" }, NOW));
  assert.ok(parseMatchReport({ ...VALID, player1: { discord_id: ALICE, score: 99 } }, NOW));
});

test("a report is stored once: the same again is answered with it, other values with 409", async () => {
  const store = createMemoryRechargedStore({ players: () => null, ranks: LADDER, now: () => NOW });
  const first = await submitMatchReport(store, VALID, NOW);
  assert.equal(first.created, true);
  assert.equal(first.report.status, "pending");
  assert.equal(first.report.receivedAt.getTime(), NOW);

  const again = await submitMatchReport(store, { ...VALID, played_at: "2026-11-27T17:54:11.000Z" }, NOW + 1000);
  assert.equal(again.created, false);
  assert.deepEqual(again.report, first.report);

  for (const changed of [
    { ...VALID, played_at: "2026-11-27T17:54:12Z" },
    { ...VALID, player1: { discord_id: ALICE, score: 3 } },
    { ...VALID, player1: VALID.player2, player2: VALID.player1 },
  ]) {
    await assert.rejects(submitMatchReport(store, changed, NOW), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "MATCH_ID_CONFLICT");
      return true;
    });
  }

  assert.deepEqual(await store.findReport(VALID.match_id), first.report);
  assert.equal(await store.findReport("unknown"), null);
});

test("a player's MSC 1v1 rating of the season, and the profile's placement rule", () => {
  assert.deepEqual(toPlayerResponse(ALICE, player()), {
    player: {
      discord_id: ALICE,
      player_id: 223,
      name: "GoldCobra",
      title: "",
      title_style: "",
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
  const placing = player({
    rating: {
      elo: 640,
      rankNumber: 0,
      rankName: "Unranked",
      placementPlayed: 3,
      placementComplete: false,
      wins: 2,
      losses: 1,
    },
  });
  assert.deepEqual((toPlayerResponse(ALICE, placing).player as { msc_1v1: { placement: unknown } }).msc_1v1.placement, {
    played: 3,
    required: 5,
    complete: false,
  });
});

test("a player without a rating this season stands at rank 0, hidden statistics stay hidden", () => {
  const fresh = toPlayerResponse(BOB, player({ rating: null })).player as Record<string, unknown>;
  assert.deepEqual(fresh.msc_1v1, {
    season: { id: 3, name: "Dusk Season 2026", ends_at: "2026-12-02T08:00:00.000Z" },
    elo: 500,
    rank: { number: 0, name: "Unranked" },
    placement: { played: 0, required: 5, complete: false },
    wins: 0,
    losses: 0,
  });
  const hidden = toPlayerResponse(ALICE, player({ hideStats: true })).player as Record<string, unknown>;
  assert.equal(hidden.stats_hidden, true);
  assert.equal(hidden.msc_1v1, null);
  const between = toPlayerResponse(ALICE, player({ season: null })).player as Record<string, unknown>;
  assert.equal(between.stats_hidden, false);
  assert.equal(between.msc_1v1, null);
  assert.throws(() => toPlayerResponse(BOB, player({ rating: null, unranked: null })), /no active rank 0/);
});

test("the title Recharged shows: everything without a game or of MSC, nothing of SMS or MSBL (owner)", () => {
  const shown = (title: CatalogTitle | null): unknown[] => {
    const answer = toPlayerResponse(ALICE, player({ title })).player as Record<string, unknown>;
    return [answer.title, answer.title_style];
  };
  assert.deepEqual(shown(null), ["", ""]);
  const sent: [string, Partial<CatalogTitle>, string][] = [
    ["MSC IS SO BACK!", { category: TITLE_CATEGORY.free }, "free"],
    ["WFC FINAL SEASON LEADER", { category: TITLE_CATEGORY.special }, "special"],
    ["RECHARGED DEV", { category: TITLE_CATEGORY.developer }, "developer"],
    ["LEGACY LEGEND", { category: TITLE_CATEGORY.legacy }, "legacy"],
    ["MSL 2025 WORLD CHAMPION", { category: TITLE_CATEGORY.msl, gameCode: "MSC" }, "msl-world"],
    ["3-TIME WORLD CHAMPION", { category: TITLE_CATEGORY.msl, gameCode: "MSC" }, "msl-world"],
    ["MSL 2026 SPRING CHAMPION", { category: TITLE_CATEGORY.msl, gameCode: "MSC" }, "msl"],
    ["DUSK 2026 STRIKERS TITAN", { category: TITLE_CATEGORY.season, gameCode: "MSC" }, "season"],
    [
      "HOT FRIDAY #1 CHAMPION",
      { category: TITLE_CATEGORY.tournament, styleKey: "hot-friday", gameCode: "MSC" },
      "hot-friday",
    ],
    ["TOURNAMENT WINNER", { category: TITLE_CATEGORY.tournament, styleKey: "green", gameCode: "MSC" }, "tournament-x5"],
    ["TOURNAMENT WINNER", { category: TITLE_CATEGORY.tournament, gameCode: "MSC" }, "tournament"],
  ];
  for (const [name, overrides, style] of sent) {
    assert.deepEqual(shown(catalogTitle(name, overrides)), [name, style], `${name} (${style})`);
  }
  const notSent: [string, Partial<CatalogTitle>][] = [
    ["MSL 2025 WORLD CHAMPION", { category: TITLE_CATEGORY.msl, gameCode: "MSBL" }],
    ["MSL 2026 SPRING CHAMPION", { category: TITLE_CATEGORY.msl, gameCode: "SMS" }],
    ["BURST 2026 STRIKERS TITAN", { category: TITLE_CATEGORY.season, gameCode: "MSBL" }],
    ["TOURNAMENT WINNER", { category: TITLE_CATEGORY.tournament, styleKey: "green", gameCode: "SMS" }],
  ];
  for (const [name, overrides] of notSent) {
    assert.deepEqual(shown(catalogTitle(name, overrides)), ["", ""], `${name} (${String(overrides.gameCode)})`);
  }
});

// A player's selectable titles in the website's order: a Free Title, an MSBL and an MSC MSL title, an SMS season title.
const FREE = catalogTitle("MSC IS SO BACK!", { id: 273, code: "msc-is-so-back", isGlobal: true });
const MSBL_WORLD = catalogTitle("MSL 2025 WORLD CHAMPION", {
  id: 280,
  code: "msl-2025-world-champion-msbl",
  category: TITLE_CATEGORY.msl,
  gameCode: "MSBL",
});
const MSC_SPRING = catalogTitle("MSL 2026 SPRING CHAMPION", {
  id: 281,
  code: "msl-2026-spring-champion-msc",
  category: TITLE_CATEGORY.msl,
  gameCode: "MSC",
});
const SMS_TITAN = catalogTitle("DUSK 2026 STRIKERS TITAN", {
  id: 282,
  code: "season-titan-3-sms",
  category: TITLE_CATEGORY.season,
  gameCode: "SMS",
});
const AVAILABLE = [MSBL_WORLD, MSC_SPRING, SMS_TITAN, FREE];

test("Recharged offers the selectable titles it shows, in their order; a website pick reaches it the same way", () => {
  assert.deepEqual(rechargedTitles(AVAILABLE), [MSC_SPRING, FREE]);
  assert.deepEqual(rechargedTitleChoice(223, AVAILABLE, MSC_SPRING.id), {
    playerId: 223,
    titles: [MSC_SPRING, FREE],
    selected: MSC_SPRING,
  });
  // A Recharged title the player can no longer select, or one Recharged does not show, is none.
  assert.equal(rechargedTitleChoice(223, AVAILABLE, 999).selected, null);
  assert.equal(rechargedTitleChoice(223, AVAILABLE, MSBL_WORLD.id).selected, null);
  assert.equal(rechargedTitleChoice(223, AVAILABLE, null).selected, null);

  // On the website: a title Recharged shows, or none, is Recharged's too; an SMS or MSBL title, or no change, is not.
  assert.equal(changesRechargedTitle(AVAILABLE, MSC_SPRING.code), true);
  assert.equal(changesRechargedTitle(AVAILABLE, FREE.code), true);
  assert.equal(changesRechargedTitle(AVAILABLE, ""), true);
  assert.equal(changesRechargedTitle(AVAILABLE, MSBL_WORLD.code), false);
  assert.equal(changesRechargedTitle(AVAILABLE, SMS_TITAN.code), false);
  assert.equal(changesRechargedTitle(AVAILABLE, null), false);
  assert.equal(changesRechargedTitle(AVAILABLE, "not-in-the-catalog"), false);
});

test("a pick in Recharged: one of the player's Recharged titles or none; what both hold already changes nothing", () => {
  const titles = rechargedTitles(AVAILABLE);
  const none = { website: null, recharged: null };
  assert.deepEqual(decideTitlePick(titles, MSC_SPRING.code, none), { kind: "write", title: MSC_SPRING });
  // The website shows an MSBL title, Recharged the MSC one: picking it again sets it on the website too.
  assert.deepEqual(decideTitlePick(titles, MSC_SPRING.code, { website: MSBL_WORLD.id, recharged: MSC_SPRING.id }), {
    kind: "write",
    title: MSC_SPRING,
  });
  assert.deepEqual(decideTitlePick(titles, MSC_SPRING.code, { website: MSC_SPRING.id, recharged: MSC_SPRING.id }), {
    kind: "unchanged",
  });
  assert.deepEqual(decideTitlePick(titles, "", { website: MSBL_WORLD.id, recharged: null }), {
    kind: "write",
    title: null,
  });
  assert.deepEqual(decideTitlePick(titles, "", none), { kind: "unchanged" });
  for (const code of [MSBL_WORLD.code, SMS_TITAN.code, "not-in-the-catalog"]) {
    assert.deepEqual(decideTitlePick(titles, code, none), { kind: "unavailable" }, code);
  }
});

test("a pick's title is a title code or empty; the titles answer as GET /players sends a title", () => {
  assert.equal(titleCodeOf({ title: "msl-2026-spring-champion-msc" }), "msl-2026-spring-champion-msc");
  assert.equal(titleCodeOf({ title: "" }), "");
  for (const body of [
    {},
    null,
    { title: 7 },
    { title: "MSC-IS-SO-BACK" },
    { title: " a" },
    { title: "x".repeat(65) },
  ]) {
    assert.equal(titleCodeOf(body), null, JSON.stringify(body));
  }

  assert.deepEqual(toTitlesResponse(rechargedTitleChoice(223, AVAILABLE, FREE.id)), {
    selected: "msc-is-so-back",
    titles: [
      { code: "msl-2026-spring-champion-msc", title: "MSL 2026 SPRING CHAMPION", title_style: "msl" },
      { code: "msc-is-so-back", title: "MSC IS SO BACK!", title_style: "free" },
    ],
  });
  assert.deepEqual(toTitlesResponse(rechargedTitleChoice(223, [], null)), { selected: "", titles: [] });
});

test("the memory store's picks: refused, written, already held, and none", async () => {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player({ title: FREE }) : null),
    titles: () => AVAILABLE,
    ranks: LADDER,
    now: () => NOW,
  });
  assert.deepEqual(await store.findTitles(ALICE), { playerId: 223, titles: [MSC_SPRING, FREE], selected: FREE });
  assert.equal(await store.findTitles(BOB), null);
  assert.equal(await store.selectTitle(BOB, FREE.code), "no-player");
  assert.equal(await store.selectTitle(ALICE, MSBL_WORLD.code), "unavailable");
  assert.equal(await store.selectTitle(ALICE, FREE.code), "unchanged");
  assert.equal(await store.selectTitle(ALICE, MSC_SPRING.code), "selected");
  assert.equal((await store.findPlayer(ALICE))?.title, MSC_SPRING);
  assert.equal(await store.selectTitle(ALICE, ""), "selected");
  assert.equal((await store.findPlayer(ALICE))?.title, null);
  assert.equal((await store.findTitles(ALICE))?.selected, null);
  assert.equal(await store.selectTitle(ALICE, ""), "unchanged");
});

test("with the fixtures' slots, a pick compares with the website's title and sets both there", async () => {
  // The website shows an MSBL title, Recharged the Free one; the slots are the fixtures' state.
  let website: number | null = MSBL_WORLD.id;
  let recharged: CatalogTitle | null = FREE;
  const picked: (CatalogTitle | null)[] = [];
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player({ title: recharged }) : null),
    titles: () => AVAILABLE,
    slots: {
      website: () => website,
      pick: (_discordId, title) => {
        picked.push(title);
        website = title?.id ?? null;
        recharged = title;
      },
    },
    ranks: LADDER,
    now: () => NOW,
  });
  // Recharged holds the Free Title already, the website does not: the pick sets it there too.
  assert.equal(await store.selectTitle(ALICE, FREE.code), "selected");
  assert.deepEqual(picked, [FREE]);
  assert.equal(website, FREE.id);
  assert.equal(await store.selectTitle(ALICE, FREE.code), "unchanged");
  assert.equal(await store.selectTitle(ALICE, ""), "selected");
  assert.deepEqual(picked, [FREE, null]);
  assert.equal((await store.findPlayer(ALICE))?.title, null, "the store reads the slots, keeping no pick of its own");
});

test("the ladder, and a report, as the routes answer them", () => {
  assert.deepEqual(toRanksResponse(LADDER), {
    default_elo: 500,
    placement_matches: 5,
    ranks: [
      { number: 0, name: "Unranked", tier: "Unranked", min_elo: 500 },
      { number: 1, name: "Bronze I", tier: "Bronze", min_elo: 500 },
      { number: 2, name: "Bronze II", tier: "Bronze", min_elo: 570 },
    ],
  });
  assert.throws(() => toRanksResponse(LADDER.slice(1)), /no active rank 0/);

  const report = parseMatchReport(VALID, NOW);
  const pending = {
    ...report,
    status: "pending" as const,
    receivedAt: new Date(NOW),
    processedAt: null,
    rejectReason: null,
    ratedMatchId: null,
  };
  assert.deepEqual(toReportResponse(pending), {
    match_id: "wfc-2026-11-27:000123",
    environment: "live",
    status: "pending",
    played_at: "2026-11-27T17:54:11.000Z",
    received_at: "2026-11-27T18:00:00.000Z",
    processed_at: null,
    reject_reason: null,
    player1: { discord_id: ALICE, score: 2 },
    player2: { discord_id: BOB, score: 1 },
  });
  const processedAt = new Date(NOW + 61_000);
  const rejected = toReportResponse({ ...pending, status: "rejected", processedAt, rejectReason: "player_not_found" });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.processed_at, "2026-11-27T18:01:01.000Z");
  assert.equal(rejected.reject_reason, "player_not_found");
  assert.equal(
    toReportResponse({ ...pending, status: "rated", processedAt, rejectReason: "stale" }).reject_reason,
    null,
  );
});

test("a report's answer waits for futbot's rating, looking again at each poll, until its deadline", async () => {
  const report = parseMatchReport(VALID, NOW);
  const pending: StoredMatchReport = {
    ...report,
    status: "pending",
    receivedAt: new Date(NOW),
    processedAt: null,
    rejectReason: null,
    ratedMatchId: null,
  };
  const rated: StoredMatchReport = { ...pending, status: "rated", processedAt: new Date(NOW + 900), ratedMatchId: 9 };
  const clock = { now: 0 };
  const slept: number[] = [];
  const options = (waitMs: number, readMs = 0) => ({
    waitMs,
    pollMs: 200,
    now: () => clock.now,
    sleep: (ms: number) => {
      slept.push(ms);
      clock.now += ms + readMs;
      return Promise.resolve();
    },
  });

  let reads = 0;
  const ratedOnThirdRead = {
    findReport: () => {
      reads += 1;
      return Promise.resolve(reads >= 3 ? rated : pending);
    },
  };
  assert.equal(await settleReport(ratedOnThirdRead, pending, options(5000)), rated);
  assert.deepEqual(slept, [200, 200, 200]);

  slept.length = 0;
  clock.now = 0;
  const neverRated = { findReport: () => Promise.resolve(pending) };
  assert.equal(await settleReport(neverRated, pending, options(1000)), pending);
  assert.equal(slept.length, 5);

  slept.length = 0;
  clock.now = 0;
  assert.equal(await settleReport(neverRated, pending, options(1000, 300)), pending);
  assert.equal(slept.length, 2, "slow reads use up the same deadline");

  slept.length = 0;
  assert.equal(await settleReport(neverRated, rated, options(5000)), rated, "settled: no wait");
  assert.equal(await settleReport(neverRated, pending, options(0)), pending, "no wait");
  assert.deepEqual(slept, []);

  clock.now = 0;
  const failing = { findReport: () => Promise.reject(new Error("Connection is closed.")) };
  assert.equal(await settleReport(failing, pending, options(5000)), pending, "a failed look answers the stored report");
  const failures: unknown[] = [];
  await settleReport(failing, pending, { ...options(5000), onLookFailed: (error) => failures.push(error) });
  assert.equal(failures.length, 1, "the failed look is reported once");
});

test("a rated report's answer carries both players as GET /players sends them, with the match's ELO change", () => {
  const report = parseMatchReport(VALID, NOW);
  const rated: StoredMatchReport = {
    ...report,
    status: "rated",
    receivedAt: new Date(NOW),
    processedAt: new Date(NOW + 900),
    rejectReason: null,
    ratedMatchId: 9,
  };
  const alice = player({
    rating: {
      elo: 550.4,
      rankNumber: 0,
      rankName: "Unranked",
      placementPlayed: 1,
      placementComplete: false,
      wins: 1,
      losses: 0,
    },
  });
  const bob = player({ playerId: 2441, name: "goldenpalazzo", hideStats: true });
  const standings: MatchStandings = {
    player1: { discordId: ALICE, record: alice, change: { eloBefore: 500, eloAfter: 550.4 } },
    player2: { discordId: BOB, record: bob, change: { eloBefore: 500, eloAfter: 450 } },
  };

  const answer = toMatchResponse(rated, standings);
  assert.deepEqual(answer.report, toReportResponse(rated));
  assert.deepEqual(answer.standings, {
    player1: { player: toPlayerResponse(ALICE, alice).player, elo_before: 500, elo_change: 50 },
    // Hidden statistics stay hidden: no ELO before or change either.
    player2: { player: toPlayerResponse(BOB, bob).player, elo_before: null, elo_change: null },
  });

  const unknownAndRolledBack = toMatchResponse(rated, {
    player1: { discordId: ALICE, record: null, change: null },
    player2: { discordId: BOB, record: alice, change: null },
  });
  assert.deepEqual(unknownAndRolledBack.standings, {
    player1: null,
    player2: { player: toPlayerResponse(BOB, alice).player, elo_before: null, elo_change: null },
  });

  for (const status of ["pending", "rejected"] as const) {
    assert.equal(toMatchResponse({ ...rated, status }, standings).standings, null, status);
  }
});

test("a report counts as freshly rated for a minute after futbot rated it", () => {
  const report = parseMatchReport(VALID, NOW);
  const rated: StoredMatchReport = {
    ...report,
    status: "rated",
    receivedAt: new Date(NOW),
    processedAt: new Date(NOW),
    rejectReason: null,
    ratedMatchId: 9,
  };
  assert.equal(isFreshlyRated(rated, NOW + 60_000), true);
  assert.equal(isFreshlyRated(rated, NOW + 60_001), false);
  assert.equal(isFreshlyRated({ ...rated, status: "rejected" }, NOW), false);
  assert.equal(isFreshlyRated({ ...rated, status: "pending", processedAt: null }, NOW), false);
});

test("the lists reload once per freshly rated report, however often it is read", () => {
  const report = parseMatchReport(VALID, NOW);
  const rated: StoredMatchReport = {
    ...report,
    status: "rated",
    receivedAt: new Date(NOW),
    processedAt: new Date(NOW),
    rejectReason: null,
    ratedMatchId: 9,
  };
  const clock = { now: NOW };
  let reloads = 0;
  const refresh = createRatingRefresher(
    () => {
      reloads += 1;
    },
    () => clock.now,
  );

  refresh({ ...rated, status: "pending", processedAt: null });
  assert.equal(reloads, 0, "pending: nothing changed yet");
  for (let read = 0; read < 30; read += 1) {
    clock.now = NOW + read * 2000;
    refresh(rated);
  }
  assert.equal(reloads, 1, "thirty reads of one rated report reload once");
  refresh({ ...rated, matchId: "wfc-other" });
  assert.equal(reloads, 2, "another rated report reloads again");
  clock.now = NOW + 61_000;
  refresh(rated);
  assert.equal(reloads, 2, "a rating older than a minute is in the lists already");
});

test("the memory store settles a report as futbot would, once", async () => {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player() : null),
    ranks: LADDER,
    now: () => NOW,
  });
  const { report } = await submitMatchReport(store, VALID, NOW);
  assert.equal(store.settle("unknown", { status: "rated" }), false);
  assert.equal(
    store.settle(report.matchId, { status: "rated", changes: { player1: { eloBefore: 500, eloAfter: 550 } } }),
    true,
  );
  assert.equal(store.settle(report.matchId, { status: "rejected", rejectReason: "season_closed" }), false);
  const settled = await store.findReport(report.matchId);
  assert.equal(settled?.status, "rated");
  assert.equal(settled.ratedMatchId, 1);
  assert.deepEqual(await store.findStandings(settled), {
    player1: { discordId: ALICE, record: player(), change: { eloBefore: 500, eloAfter: 550 } },
    player2: { discordId: BOB, record: null, change: null },
  });
});

test("the memory store lists the ranks in order and finds players through its lookup", async () => {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player() : null),
    ranks: [...LADDER].reverse(),
    now: () => NOW,
  });
  assert.deepEqual(
    (await store.listRanks()).map((rank) => rank.rankNumber),
    [0, 1, 2],
  );
  assert.equal((await store.findPlayer(ALICE))?.playerId, 223);
  assert.equal(await store.findPlayer(BOB), null);
});
