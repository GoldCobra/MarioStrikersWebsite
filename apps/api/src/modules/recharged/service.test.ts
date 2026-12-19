import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../http/errors.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { TITLE_CATEGORY } from "../titles/catalog.ts";
import {
  changesRechargedTitle,
  createMemoryRechargedStore,
  decideShameTitle,
  decideTitlePick,
  parseMatchReport,
  parseShameTitleChange,
  rechargedTitleChoice,
  rechargedTitles,
  submitMatchReport,
  ignoredXpFields,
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

const SEASON = { id: 4, name: "Chill Season 2026", endsAt: new Date("2027-03-03T08:00:00.000Z") };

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
    player1: { discordId: ALICE, score: 2, goals: null },
    player2: { discordId: BOB, score: 1, goals: null },
    forfeit: null,
    durationSeconds: null,
    ruleset: null,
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

test("a forfeit names the loser and keeps the real goals; duration and ruleset are checked (docs/adr/0022)", () => {
  const forfeited = (forfeit: unknown, goals1 = 3, goals2 = 5) => ({
    ...VALID,
    player1: { discord_id: ALICE, score: 1, goals: goals1 },
    player2: { discord_id: BOB, score: 0, goals: goals2 },
    forfeit,
  });
  const report = parseMatchReport({ ...forfeited("player2"), duration_seconds: 312, ruleset: "ranked-ft10-bo1" }, NOW);
  assert.deepEqual([report.forfeit, report.durationSeconds, report.ruleset], [2, 312, "ranked-ft10-bo1"]);
  assert.equal(parseMatchReport(forfeited(null, 10, 0), NOW).forfeit, null);
  assert.equal(
    badRequestMessage(() => parseMatchReport(forfeited(null), NOW)),
    "The winner of a one-game match must have scored more goals.",
  );
  assert.equal(
    badRequestMessage(() => parseMatchReport(forfeited("player1"), NOW)),
    "forfeit must name the player who lost the match.",
  );
  for (const forfeit of ["both", 2, true, ""]) {
    assert.equal(
      badRequestMessage(() => parseMatchReport(forfeited(forfeit), NOW)),
      'forfeit must be "player1" or "player2".',
    );
  }
  // duration_seconds and ruleset serve XP only: a malformed one is left out and named for the log, never a 400.
  for (const duration of [-1, 7201, 1.5, "300"]) {
    const body = { ...VALID, duration_seconds: duration };
    assert.equal(parseMatchReport(body, NOW).durationSeconds, null);
    assert.deepEqual(ignoredXpFields(body), ["duration_seconds"]);
  }
  assert.equal(parseMatchReport({ ...VALID, duration_seconds: 0 }, NOW).durationSeconds, 0);
  for (const ruleset of ["", "has space", "x".repeat(65), 7]) {
    const body = { ...VALID, ruleset };
    assert.equal(parseMatchReport(body, NOW).ruleset, null);
    assert.deepEqual(ignoredXpFields(body), ["ruleset"]);
  }
  assert.deepEqual(ignoredXpFields({ ...VALID, duration_seconds: 312, ruleset: "ranked-ft10-bo1" }), []);
  assert.deepEqual(ignoredXpFields({ ...VALID, duration_seconds: null }), []);
});

test("another forfeit is another result (409); the duration and ruleset of the first delivery stay", async () => {
  const store = createMemoryRechargedStore({
    players: () => null,
    catalog: [],
    ranks: [],
    seasonId: 4,
    now: () => NOW,
  });
  const sent = {
    ...VALID,
    player1: { discord_id: ALICE, score: 1, goals: 3 },
    player2: { discord_id: BOB, score: 0, goals: 5 },
    forfeit: "player2",
    duration_seconds: 312,
    ruleset: "ranked-ft10-bo1",
  };
  const first = await submitMatchReport(store, sent, NOW);
  assert.equal(first.created, true);
  const repeat = await submitMatchReport(store, { ...sent, duration_seconds: 300, ruleset: "other" }, NOW);
  assert.equal(repeat.created, false);
  assert.deepEqual([repeat.report.durationSeconds, repeat.report.ruleset], [312, "ranked-ft10-bo1"]);
  await assert.rejects(
    submitMatchReport(store, { ...sent, forfeit: undefined, player1: { ...sent.player1, goals: 10 } }, NOW),
    (error: unknown) => error instanceof HttpError && error.statusCode === 409,
  );
  const echoed = toReportResponse(first.report);
  assert.deepEqual([echoed.forfeit, echoed.duration_seconds, echoed.ruleset], ["player2", 312, "ranked-ft10-bo1"]);
  // A report stored without forfeit (before the field existed) keeps that when a repeat names one: no 409.
  const old = {
    ...VALID,
    match_id: "wfc-old",
    player1: { discord_id: ALICE, score: 1 },
    player2: { discord_id: BOB, score: 0 },
  };
  assert.equal((await submitMatchReport(store, old, NOW)).created, true);
  const named = await submitMatchReport(store, { ...old, forfeit: "player2" }, NOW);
  assert.deepEqual([named.created, named.report.forfeit], [false, null]);
});

test("goals are optional, for both players or neither; in one game the winner scored more", () => {
  const ranked = (goals1: unknown, goals2: unknown) => ({
    ...VALID,
    player1: { discord_id: ALICE, score: 1, goals: goals1 },
    player2: { discord_id: BOB, score: 0, goals: goals2 },
  });
  const shutout = parseMatchReport(ranked(10, 0), NOW);
  assert.deepEqual([shutout.player1.goals, shutout.player2.goals], [10, 0]);
  assert.deepEqual(parseMatchReport(ranked(null, null), NOW).player1.goals, null);
  assert.equal(
    badRequestMessage(() => parseMatchReport(ranked(10, undefined), NOW)),
    "Send goals for both players or for neither.",
  );
  assert.equal(
    badRequestMessage(() => parseMatchReport(ranked(3, 10), NOW)),
    "The winner of a one-game match must have scored more goals.",
  );
  assert.equal(
    badRequestMessage(() => parseMatchReport(ranked(10, 10), NOW)),
    "The winner of a one-game match must have scored more goals.",
  );
  for (const goals of [-1, 100, 2.5, "10"]) {
    assert.equal(
      badRequestMessage(() => parseMatchReport(ranked(goals, 0), NOW)),
      "player1.goals must be a whole number from 0 to 99.",
    );
  }
  // Over several games the goals need not follow the games.
  assert.ok(
    parseMatchReport(
      { ...VALID, player1: { ...VALID.player1, goals: 12 }, player2: { ...VALID.player2, goals: 15 } },
      NOW,
    ),
  );
});

test("a report is stored once: the same again is answered with it, other values with 409", async () => {
  const store = createMemoryRechargedStore({ players: () => null, ranks: LADDER, seasonId: SEASON.id, now: () => NOW });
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
    { ...VALID, player1: { ...VALID.player1, goals: 10 }, player2: { ...VALID.player2, goals: 3 } },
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
      title_locked_until: null,
      stats_hidden: false,
      msc_1v1: {
        season: { id: 4, name: "Chill Season 2026", ends_at: "2027-03-03T08:00:00.000Z" },
        elo: 812,
        rank: { number: 5, name: "Silver II" },
        placement: { played: 5, required: 5, complete: true },
        season_reward_level: { number: 1, name: "Bronze", wins: 0, required: 5 },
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

test("the season reward level is the one the website's MSC card shows", () => {
  const levelOf = (rating: Partial<NonNullable<RechargedPlayerRecord["rating"]>>): unknown => {
    const base = player().rating;
    assert.ok(base);
    const answer = toPlayerResponse(ALICE, player({ rating: { ...base, ...rating } })).player as {
      msc_1v1: { season_reward_level: unknown };
    };
    return answer.msc_1v1.season_reward_level;
  };
  const reward = { highestEarnedTierOrder: 4, currentTargetTierOrder: 5, currentTargetWins: 3, requiredWins: 5 };
  assert.deepEqual(levelOf({ reward }), { number: 5, name: "Diamond", wins: 3, required: 5 });
  // Diamond earned: 5/5 until the first win toward Master.
  const earned = { ...reward, highestEarnedTierOrder: 5, currentTargetTierOrder: 6, currentTargetWins: 0 };
  assert.deepEqual(levelOf({ reward: earned }), { number: 5, name: "Diamond", wins: 5, required: 5 });
  assert.deepEqual(levelOf({ reward: { ...earned, currentTargetWins: 1 } }), {
    number: 6,
    name: "Master",
    wins: 1,
    required: 5,
  });
  const all = { highestEarnedTierOrder: 7, currentTargetTierOrder: null, currentTargetWins: 0, requiredWins: 5 };
  assert.deepEqual(levelOf({ reward: all }), { number: 7, name: "Strikers Titan", wins: 5, required: 5 });
  // In placement there is none yet, whatever was played (placement counts the matches).
  const placing = { placementPlayed: 3, placementComplete: false, rankNumber: 0, wins: 2, losses: 1, reward: null };
  assert.deepEqual(levelOf(placing), { number: 0, name: "Unranked", wins: 0, required: 5 });
});

test("a player without a rating this season is unranked at the MSC placement start", () => {
  const fresh = toPlayerResponse(BOB, player({ rating: null })).player as Record<string, unknown>;
  assert.deepEqual(fresh.msc_1v1, {
    season: { id: 4, name: "Chill Season 2026", ends_at: "2027-03-03T08:00:00.000Z" },
    elo: 1000,
    rank: { number: 0, name: "Unranked" },
    placement: { played: 0, required: 5, complete: false },
    season_reward_level: { number: 0, name: "Unranked", wins: 0, required: 5 },
    wins: 0,
    losses: 0,
  });
  const between = toPlayerResponse(ALICE, player({ season: null })).player as Record<string, unknown>;
  assert.equal(between.stats_hidden, false);
  assert.equal(between.msc_1v1, null);
  assert.throws(() => toPlayerResponse(BOB, player({ rating: null, unranked: null })), /no active rank 0/);
});

test("hidden statistics: Recharged's server gets the rating all the same, marked by stats_hidden", () => {
  const shown = toPlayerResponse(ALICE, player()).player as Record<string, unknown>;
  const hidden = toPlayerResponse(ALICE, player({ hideStats: true })).player as Record<string, unknown>;
  assert.ok(shown.msc_1v1);
  assert.deepEqual(hidden, { ...shown, stats_hidden: true });
  const between = toPlayerResponse(ALICE, player({ hideStats: true, season: null })).player as Record<string, unknown>;
  assert.deepEqual([between.stats_hidden, between.msc_1v1], [true, null]);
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
    lockedUntil: null,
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
    locked_until: null,
    titles: [
      { code: "msl-2026-spring-champion-msc", title: "MSL 2026 SPRING CHAMPION", title_style: "msl" },
      { code: "msc-is-so-back", title: "MSC IS SO BACK!", title_style: "free" },
    ],
  });
  assert.deepEqual(toTitlesResponse(rechargedTitleChoice(223, [], null)), {
    selected: "",
    locked_until: null,
    titles: [],
  });
});

test("the memory store's picks: refused, written, already held, and none", async () => {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player({ title: FREE }) : null),
    titles: () => AVAILABLE,
    ranks: LADDER,
    seasonId: SEASON.id,
    now: () => NOW,
  });
  assert.deepEqual(await store.findTitles(ALICE), {
    playerId: 223,
    titles: [MSC_SPRING, FREE],
    selected: FREE,
    lockedUntil: null,
  });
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
    seasonId: SEASON.id,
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
  assert.deepEqual(toRanksResponse({ ranks: LADDER, seasonId: SEASON.id }), {
    default_elo: 1000,
    placement_matches: 5,
    ranks: [
      { number: 0, name: "Unranked", tier: "Unranked", min_elo: 500 },
      { number: 1, name: "Bronze I", tier: "Bronze", min_elo: 500 },
      { number: 2, name: "Bronze II", tier: "Bronze", min_elo: 570 },
    ],
  });
  assert.throws(() => toRanksResponse({ ranks: LADDER.slice(1), seasonId: SEASON.id }), /no active rank 0/);

  const report = parseMatchReport(VALID, NOW);
  const pending = {
    ...report,
    id: 1,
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
    player1: { discord_id: ALICE, score: 2, goals: null },
    player2: { discord_id: BOB, score: 1, goals: null },
    forfeit: null,
    duration_seconds: null,
    ruleset: null,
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

test("a rated report's answer carries both players as GET /players sends them, with the match's ELO change", () => {
  const report = parseMatchReport(VALID, NOW);
  const rated: StoredMatchReport = {
    ...report,
    id: 1,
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
    // Both players may see the standings: hidden statistics stay out, the rating as well as the ELO before and change.
    player2: {
      player: { ...(toPlayerResponse(BOB, bob).player as object), msc_1v1: null },
      elo_before: null,
      elo_change: null,
    },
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
    assert.equal(toMatchResponse({ ...rated, status }, standings, { player1: null, player2: null }).xp, null, status);
  }
});

test("XP rides beside the standings, never inside them: each side only that player's (docs/adr/0022)", () => {
  const report = parseMatchReport(VALID, NOW);
  const rated: StoredMatchReport = {
    ...report,
    id: 1,
    status: "rated",
    receivedAt: new Date(NOW),
    processedAt: new Date(NOW + 900),
    rejectReason: null,
    ratedMatchId: 9,
  };
  const standings: MatchStandings = {
    player1: { discordId: ALICE, record: player(), change: { eloBefore: 500, eloAfter: 550 } },
    player2: { discordId: BOB, record: player({ playerId: 2441 }), change: { eloBefore: 500, eloAfter: 450 } },
  };
  const view = {
    level: 2,
    maxLevel: 9999,
    xpInLevel: 110,
    xpForLevel: 350,
    totalXp: 460,
    dailyBonusAvailable: false,
    boostedMatchesLeft: 2,
    xpDayEndsAt: new Date("2026-11-28T00:00:00.000Z"),
    status: "awarded" as const,
    gained: 460,
    parts: { match: 30, goals: 100, win: 50, boost: 180, reduction: 0, daily_bonus: 100 },
    reducedBy: [],
    reason: null,
    levelBefore: 1,
    levelAfter: 2,
  };
  const answer = toMatchResponse(rated, standings, { player1: view, player2: null });
  assert.equal(JSON.stringify(answer.standings).includes("xp"), false, "the public standings carry no XP");
  assert.deepEqual(answer.xp, {
    player1: {
      status: "awarded",
      gained: 460,
      parts: { match: 30, goals: 100, win: 50, boost: 180, reduction: 0, daily_bonus: 100 },
      reduced_by: [],
      reason: null,
      level_before: 1,
      level_after: 2,
      level: 2,
      max_level: 9999,
      xp_in_level: 110,
      xp_for_level: 350,
      total_xp: 460,
      daily_bonus_available: false,
      boosted_matches_left: 2,
      xp_day_ends_at: "2026-11-28T00:00:00.000Z",
    },
    player2: null,
  });
  assert.equal(toMatchResponse(rated, standings).xp, null, "XP that could not be read");
});

test("the memory store rates a report by the competitive rules, once", async () => {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player() : null),
    ranks: LADDER,
    seasonId: SEASON.id,
    now: () => NOW,
  });
  const { report } = await submitMatchReport(store, VALID, NOW);
  assert.deepEqual(await store.pendingReportIds(), [report.id]);
  assert.deepEqual(await store.rateReport(report.id), { status: "rated", ratedMatchId: 1 });
  assert.deepEqual(await store.rateReport(report.id), { status: "closed" }, "rated once");
  assert.deepEqual(await store.pendingReportIds(), []);
  const rated = await store.findReport(report.matchId);
  assert.equal(rated?.status, "rated");
  const standings = await store.findStandings(rated);
  const [alice, newcomer] = [standings.player1.change, standings.player2.change];
  assert.ok(alice && newcomer);
  // Alice (812.4567, placed) beats a new player, who starts at the MSC placement start.
  assert.equal(alice.eloBefore, 812.4567);
  assert.ok(alice.eloAfter > 812.4567);
  assert.equal(newcomer.eloBefore, 1000);
  assert.ok(newcomer.eloAfter < 1000);
});

test("before the first Recharged season and between seasons, a new MSC player starts where the rating starts them", async () => {
  const dusk = { id: 3, name: "Dusk Season 2026", endsAt: new Date("2026-12-02T08:00:00.000Z") };
  const fresh = toPlayerResponse(BOB, player({ season: dusk, rating: null })).player as Record<string, unknown>;
  assert.equal((fresh.msc_1v1 as { elo: number }).elo, 500, "Dusk keeps the standard placement: rank 0's minimum");
  assert.equal(toRanksResponse({ ranks: LADDER, seasonId: dusk.id }).default_elo, 500);
  assert.equal(toRanksResponse({ ranks: LADDER, seasonId: null }).default_elo, 1000, "between seasons: the next one's");
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player({ season: dusk }) : null),
    ranks: LADDER,
    seasonId: dusk.id,
    now: () => NOW,
  });
  const { report } = await submitMatchReport(store, VALID, NOW);
  assert.deepEqual(await store.rateReport(report.id), { status: "rated", ratedMatchId: 1 });
  const rated = await store.findReport(report.matchId);
  assert.equal(rated?.status, "rated");
  const standings = await store.findStandings(rated);
  assert.equal(standings.player2.change?.eloBefore, 500, "the new player starts at Dusk's start");
});

test("the memory store's rating can be decided: waiting stays pending, rejected closes", async () => {
  const decisions = [
    { status: "waiting", reason: "season_not_active_yet" },
    { status: "rejected", reason: "season_closed" },
  ] as const;
  let call = 0;
  const store = createMemoryRechargedStore({
    players: () => null,
    ranks: LADDER,
    seasonId: SEASON.id,
    now: () => NOW,
    rate: () => decisions[call++] ?? assert.fail("rated more than twice"),
  });
  const { report } = await submitMatchReport(store, VALID, NOW);
  assert.deepEqual(await store.rateReport(report.id), { status: "waiting", reason: "season_not_active_yet" });
  assert.equal((await store.findReport(report.matchId))?.status, "pending");
  assert.deepEqual(await store.rateReport(report.id), { status: "rejected", reason: "season_closed" });
  const rejected = await store.findReport(report.matchId);
  assert.equal(rejected?.status, "rejected");
  assert.equal(rejected.rejectReason, "season_closed");
  assert.deepEqual(await store.rateReport(999), { status: "closed" });
});

test("the memory store lists the ranks in order and finds players through its lookup", async () => {
  const store = createMemoryRechargedStore({
    players: (discordId) => (discordId === ALICE ? player() : null),
    ranks: [...LADDER].reverse(),
    seasonId: SEASON.id,
    now: () => NOW,
  });
  const { ranks, seasonId } = await store.listRanks();
  assert.deepEqual(
    ranks.map((rank) => rank.rankNumber),
    [0, 1, 2],
  );
  assert.equal(seasonId, SEASON.id);
  assert.equal((await store.findPlayer(ALICE))?.playerId, 223);
  assert.equal(await store.findPlayer(BOB), null);
});

test("a title of shame: a pick waits for its deadline and then ends it, whatever it picks (docs/adr/0021)", () => {
  const titles = rechargedTitles(AVAILABLE);
  const held = { website: MSC_SPRING.id, recharged: MSC_SPRING.id };
  assert.deepEqual(decideTitlePick(titles, FREE.code, { ...held, shame: { locked: true } }), { kind: "locked" });
  assert.deepEqual(decideTitlePick(titles, "no-such-title", { ...held, shame: { locked: true } }), { kind: "locked" });
  // After the deadline even the pick both hold already is written, as it ends the title of shame.
  assert.deepEqual(decideTitlePick(titles, MSC_SPRING.code, { ...held, shame: { locked: false } }), {
    kind: "write",
    title: MSC_SPRING,
  });
  assert.deepEqual(decideTitlePick(titles, "", { ...held, shame: { locked: false } }), { kind: "write", title: null });
  assert.deepEqual(decideTitlePick(titles, "no-such-title", { ...held, shame: { locked: false } }), {
    kind: "unavailable",
  });
});

test("a moderator's change is checked strictly and decided on the title of shame held now", () => {
  const now = Date.parse("2026-12-06T12:00:00.000Z");
  assert.deepEqual(
    parseShameTitleChange(
      {
        title: "skill-not-found",
        locked_until: "2026-12-20T19:00:00.750+01:00",
        moderator_discord_id: "300000000000000777",
        reason: "  cheap goals ",
      },
      now,
    ),
    {
      code: "skill-not-found",
      lockedUntil: new Date("2026-12-20T18:00:00.000Z"),
      moderatorDiscordId: "300000000000000777",
      reason: "cheap goals",
    },
  );
  // Lifting needs no deadline; an empty reason is none.
  assert.deepEqual(parseShameTitleChange({ title: "", moderator_discord_id: "300000000000000777", reason: " " }, now), {
    code: "",
    lockedUntil: null,
    moderatorDiscordId: "300000000000000777",
    reason: null,
  });
  assert.equal(
    badRequestMessage(() =>
      parseShameTitleChange(
        { title: "skill-not-found", locked_until: "2026-12-06T12:00:00Z", moderator_discord_id: "300000000000000777" },
        now,
      ),
    ),
    "locked_until must lie in the future.",
  );

  const shame = catalogTitle("SKILL NOT FOUND", { id: 401, category: TITLE_CATEGORY.shame, ruleKind: "shame" });
  const until = new Date("2026-12-20T18:00:00.000Z");
  const change = { code: shame.code, lockedUntil: until, moderatorDiscordId: "300000000000000777", reason: null };
  assert.deepEqual(decideShameTitle([shame], change, null), { kind: "set", title: shame, lockedUntil: until });
  assert.deepEqual(decideShameTitle([shame], change, { titleId: 401, lockedUntil: until, reason: null }), {
    kind: "unchanged",
  });
  const later = new Date("2026-12-27T18:00:00.000Z");
  assert.deepEqual(decideShameTitle([shame], change, { titleId: 401, lockedUntil: later, reason: null }), {
    kind: "set",
    title: shame,
    lockedUntil: until,
  });
  assert.deepEqual(
    decideShameTitle([shame], { ...change, reason: "why" }, { titleId: 401, lockedUntil: until, reason: null }),
    {
      kind: "set",
      title: shame,
      lockedUntil: until,
    },
  );
  assert.deepEqual(decideShameTitle([shame], { ...change, code: FREE.code }, null), { kind: "unavailable" });
  const lift = { ...change, code: "", lockedUntil: null };
  assert.deepEqual(decideShameTitle([shame], lift, { titleId: 401, lockedUntil: until, reason: null }), {
    kind: "lift",
  });
  assert.deepEqual(decideShameTitle([shame], lift, null), { kind: "unchanged" });
});
