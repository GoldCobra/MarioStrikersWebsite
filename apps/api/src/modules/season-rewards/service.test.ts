import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { TITAN_TIER_ORDER, getSeasonRewards } from "./repository.ts";
import { buildSeasonRewards, findSeason, seasonList, withSiteNames } from "./service.ts";

const season = (id: number, seasonNumber: number, displayName: string, end: string) => ({
  Id: id,
  SeasonNumber: seasonNumber,
  DisplayName: displayName,
  StartDateUtc: new Date(`${end.slice(0, 4)}-01-01T00:00:00.000Z`),
  EndDateUtc: new Date(end),
});

const winner = (playerId: number, name: string, hideStats = false) => ({
  PlayerId: playerId,
  PlayerName: name,
  HideStats: hideStats,
});

test("the batch reads completed seasons only, 1v1 awards in the profile's order and Titans of any mode", async () => {
  const database = createFakeDatabase(() => ({ sets: [[], [], []] }));
  assert.deepEqual(await getSeasonRewards(database), { seasons: [] });
  const [statement] = database.statements;
  assert.ok(statement);
  assert.equal(statement.text.match(/season\.LifecycleStatus = 'completed'/g)?.length, 3);
  assert.match(statement.text, /result\.ModeCode = '1v1'/);
  assert.match(statement.text, /ORDER BY season\.EndDateUtc DESC, season\.Id DESC;/);
  assert.match(statement.text, /CASE result\.GameId WHEN 3 THEN 0 WHEN 1 THEN 1 WHEN 2 THEN 2 ELSE 3 END/);
  assert.match(statement.text, /CASE result\.AwardCode WHEN 'TOP_10' THEN 0 WHEN 'MOST_WINS' THEN 1/);
  assert.match(statement.text, /earned\.TierOrder = @p0;/);
  assert.doesNotMatch(statement.text, /earned\.ModeCode/);
  assert.deepEqual(statement.values, [TITAN_TIER_ORDER]);
});

test("seasons come newest first with their name, dates and banner", () => {
  const data = buildSeasonRewards({
    seasons: [
      season(2, 1, "Burst Season 2026", "2026-09-02T08:00:00.000Z"),
      season(3, 2, "Dusk Season 2026", "2026-11-30T08:00:00.000Z"),
      season(9, 7, "Rise Season 2027", "2027-05-31T08:00:00.000Z"),
      { Id: 4, SeasonNumber: 3, DisplayName: "" },
    ],
    awards: [],
    titans: [],
  });
  assert.deepEqual(
    seasonList(data).map(({ season_number, name, banner, banner_fallback }) => [
      season_number,
      name,
      banner,
      banner_fallback,
    ]),
    [
      // Rise has no artwork yet: the nearest earlier season's banner stands in.
      [7, "Rise 2027", "/assets/landing/comp-season-chill-banner.webp", "/assets/landing/comp-season-chill-banner.png"],
      [2, "Dusk 2026", "/assets/landing/comp-season-dusk-banner.webp", "/assets/landing/comp-season-dusk-banner.png"],
      [
        1,
        "Burst 2026",
        "/assets/landing/comp-season-burst-banner.webp",
        "/assets/landing/comp-season-burst-banner.png",
      ],
    ],
  );
  const [first] = seasonList(data);
  assert.equal(first?.display_name, "Rise Season 2027");
  assert.equal(first.end_date_utc, "2027-05-31T08:00:00.000Z");
  assert.equal(first.start_date_utc, "2027-01-01T00:00:00.000Z");
  assert.equal("games" in first, false);
});

test("each game lists its top 10 by place, its awards in the profile's order and its Titans", () => {
  const top = (place: number, playerId: number, elo: number, rank: number | null, hidden = false) => ({
    SeasonId: 3,
    GameId: 1,
    AwardCode: "TOP_10",
    AwardName: "Top 10",
    RankPosition: place,
    MetricValue: elo,
    MetricLabel: `${elo} ELO`,
    ...winner(playerId, `Player ${playerId}`, hidden),
    FinalRankNumber: rank,
  });
  const other = (code: string, name: string, label: string, playerId: number, hidden = false) => ({
    SeasonId: 3,
    GameId: 1,
    AwardCode: code,
    AwardName: name,
    RankPosition: 1,
    MetricValue: Number.parseFloat(label),
    MetricLabel: label,
    ...winner(playerId, `Player ${playerId}`, hidden),
    FinalRankNumber: null,
  });
  const data = buildSeasonRewards({
    seasons: [season(3, 2, "Dusk Season 2026", "2026-11-30T08:00:00.000Z")],
    awards: [
      top(2, 8, 1840.5, 18),
      other("MOST_ACTIVE", "Most Active", "90 matches", 4),
      top(1, 5, 1901.49, 19),
      other("CLUTCH_PLAYER", "Clutch Player", "9 clutch wins", 6),
      top(3, 11, 1790, null, true),
      other("CLUTCH_PLAYER", "Clutch Player", "9 clutch wins", 7, true),
      other("MOST_WINS", "Most Wins", "61 wins", 5),
      other("NEW_AWARD", "New Award", "3 things", 9),
      // Another season's and another game's rows stay out.
      { ...top(1, 30, 2000, 19), SeasonId: 2 },
      { ...top(1, 31, 2000, 19), GameId: 3 },
    ],
    titans: [
      { SeasonId: 3, GameId: 1, ...winner(5, "Zed") },
      { SeasonId: 3, GameId: 1, ...winner(5, "Zed") },
      { SeasonId: 3, GameId: 1, ...winner(6, "abby") },
      { SeasonId: 3, GameId: 1, ...winner(12, "Hidden", true) },
      { SeasonId: 3, GameId: 2, ...winner(13, "Other game") },
    ],
  });
  const dusk = findSeason(data, 2);
  assert.ok(dusk);
  assert.deepEqual(
    dusk.games.map(({ game }) => game),
    ["msbl", "msc", "sms"],
  );
  const [msbl, msc, sms] = dusk.games;
  assert.deepEqual(
    msbl?.top_ten.map((entry) => entry.player.player_id),
    [31],
  );
  // Every game lists all seven 1v1 awards, so each keeps its line; one nobody won has no winners and no value.
  assert.deepEqual(
    msbl.awards.map(({ code, name, metric_label, winners }) => [code, name, metric_label, winners.length]),
    [
      ["MOST_WINS", "Most Wins", "", 0],
      ["SWEEP_SPECIALIST", "Sweep Specialist", "", 0],
      ["BIGGEST_UPSET", "Biggest Upset", "", 0],
      ["CLUTCH_PLAYER", "Clutch Player", "", 0],
      ["COMEBACK_KING", "Comeback King", "", 0],
      ["IRON_PLAYER", "Iron Player", "", 0],
      ["MOST_ACTIVE", "Most Active", "", 0],
    ],
  );
  assert.deepEqual(sms?.top_ten, []);
  assert.deepEqual(sms.titans, [{ player_id: 13, name: "Other game", hidden: false }]);
  assert.deepEqual(msc?.top_ten, [
    { position: 1, player: { player_id: 5, name: "Player 5", hidden: false }, elo: 1901, rank_number: 19 },
    { position: 2, player: { player_id: 8, name: "Player 8", hidden: false }, elo: 1841, rank_number: 18 },
    // A player who hides their stats keeps the place, without id or name.
    { position: 3, player: { player_id: null, name: "", hidden: true }, elo: 1790, rank_number: 0 },
  ]);
  assert.deepEqual(
    msc.awards.map(({ code, metric_label, winners }) => [code, metric_label, winners.map((w) => w.player_id)]),
    [
      ["MOST_WINS", "61 wins", [5]],
      ["SWEEP_SPECIALIST", "", []],
      ["BIGGEST_UPSET", "", []],
      ["CLUTCH_PLAYER", "9 clutch wins", [6, null]],
      ["COMEBACK_KING", "", []],
      ["IRON_PLAYER", "", []],
      ["MOST_ACTIVE", "90 matches", [4]],
      // An award the profile's order does not know yet still shows, last.
      ["NEW_AWARD", "3 things", [9]],
    ],
  );
  assert.deepEqual(msc.titans, [
    { player_id: 6, name: "abby", hidden: false },
    { player_id: 5, name: "Zed", hidden: false },
    { player_id: null, name: "", hidden: true },
  ]);
});

test("winners go by their names on the site, the Titans in the order of those; a hidden one stays without", () => {
  const entry = { SeasonId: 2, GameId: 1 };
  const data = buildSeasonRewards({
    seasons: [season(2, 1, "Burst Season 2026", "2026-09-02T08:00:00.000Z")],
    awards: [
      { ...entry, AwardCode: "TOP_10", RankPosition: 1, MetricValue: 1900, ...winner(1, "stored_one") },
      { ...entry, AwardCode: "TOP_10", RankPosition: 2, MetricValue: 1800, ...winner(2, "Two", true) },
      { ...entry, AwardCode: "MOST_WINS", AwardName: "MOST WINS", MetricLabel: "9 wins", ...winner(1, "stored_one") },
    ],
    titans: [
      { ...entry, ...winner(1, "stored_one") },
      { ...entry, ...winner(3, "Three") },
    ],
  });
  const found = findSeason(data, 1);
  assert.ok(found);
  const msc = withSiteNames(found, (playerId, storedName) => (playerId === 1 ? "Zoe" : storedName)).games.find(
    ({ game }) => game === "msc",
  );
  assert.deepEqual(
    msc?.top_ten.map(({ player }) => player.name),
    ["Zoe", ""],
  );
  assert.deepEqual(
    msc.awards.find(({ code }) => code === "MOST_WINS")?.winners.map((player) => player.name),
    ["Zoe"],
  );
  assert.deepEqual(
    msc.titans.map((player) => player.name),
    ["Three", "Zoe"],
  );
});

test("a season is found by its number only when it is completed", () => {
  const data = buildSeasonRewards({
    seasons: [season(2, 1, "Burst Season 2026", "2026-09-02T08:00:00.000Z")],
    awards: [],
    titans: [],
  });
  assert.equal(findSeason(data, 1)?.name, "Burst 2026");
  assert.equal(findSeason(data, 3), null);
  assert.equal(findSeason(null, 1), null);
  assert.deepEqual(seasonList({ seasons: "nothing" }), []);
});
