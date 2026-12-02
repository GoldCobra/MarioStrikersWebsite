import assert from "node:assert/strict";
import { test } from "node:test";
import { seasonAddress, seasonFromSearch } from "./season-rewards.ts";
import {
  COPY_LINK_LABEL,
  HIDDEN_PLAYER_NAME,
  alignedGames,
  awardValue,
  noteHtml,
  readSeason,
  readSeasonList,
  seasonDates,
  seasonHtml,
  seasonLink,
  seasonOptions,
} from "./render.ts";

const burst = {
  season_number: 1,
  display_name: "Burst Season 2026",
  name: "Burst 2026",
  start_date_utc: "2026-06-02T08:00:00.000Z",
  end_date_utc: "2026-09-02T08:00:00.000Z",
  banner: "/assets/landing/comp-season-burst-banner.webp",
  banner_fallback: "/assets/landing/comp-season-burst-banner.png",
};

const player = (playerId: number, name: string) => ({ player_id: playerId, name, hidden: false });
const hidden = { player_id: null, name: "", hidden: true };
const unawarded = (code: string, name: string) => ({ code, name, metric_label: "", winners: [] });
const LINK = "https://mariostrikers.gg/season-rewards?season=1";

test("the season list keeps the API's order, leaves out what it cannot read and shows names only", () => {
  const seasons = readSeasonList([
    burst,
    { season_number: "x", display_name: "Broken" },
    { ...burst, season_number: 0 },
  ]);
  assert.deepEqual(
    seasons.map((season) => season.season_number),
    [1, 0],
  );
  assert.deepEqual(readSeasonList(null), []);
  assert.deepEqual(seasonOptions(seasons)[0], { value: "1", label: "Burst Season 2026" });
});

test("a season's dates name the year once, or both years over a new year", () => {
  assert.equal(seasonDates(burst.start_date_utc, burst.end_date_utc), "Jun 2 – Sep 2, 2026");
  assert.equal(seasonDates("2025-12-01T08:00:00.000Z", "2026-02-28T08:00:00.000Z"), "Dec 1, 2025 – Feb 28, 2026");
  assert.equal(seasonDates(null, burst.end_date_utc), "");
});

test("an award's value shows whole numbers", () => {
  assert.equal(awardValue("220.26 ELO underdog"), "220 ELO underdog");
  assert.equal(awardValue("212.50 ELO underdog"), "213 ELO underdog");
  assert.equal(awardValue("19 wins"), "19 wins");
  assert.equal(awardValue(""), "");
});

test("each game shows its top 10 as leaderboard rows, its awards and its Titans; a hidden player has no name", () => {
  const season = readSeason({
    ...burst,
    games: [
      {
        game: "msbl",
        top_ten: [
          { position: 1, player: player(5, "A<b>"), elo: 2031, rank_number: 19 },
          { position: 2, player: hidden, elo: 1990, rank_number: 18 },
        ],
        awards: [
          { code: "MOST_WINS", name: "Most Wins", metric_label: "61 wins", winners: [player(3, "C")] },
          {
            code: "BIGGEST_UPSET",
            name: "Biggest Upset",
            metric_label: "220.26 ELO underdog",
            winners: [player(4, "D"), hidden],
          },
        ],
        titans: [player(5, "A<b>")],
      },
      {
        game: "msc",
        top_ten: [],
        awards: [unawarded("MOST_WINS", "Most Wins"), unawarded("BIGGEST_UPSET", "Biggest Upset")],
        titans: [],
      },
      {
        game: "sms",
        top_ten: [],
        awards: [
          { code: "MOST_WINS", name: "Most Wins", metric_label: "5 wins", winners: [player(9, "I")] },
          unawarded("BIGGEST_UPSET", "Biggest Upset"),
        ],
        titans: [],
      },
    ],
  });
  assert.ok(season);
  const html = seasonHtml(season, LINK);
  assert.match(
    html,
    /^<header class="season-rewards-head"><img class="season-rewards-banner" src="\/assets\/landing\/comp-season-burst-banner\.webp" width="939" height="400" alt="Burst Season 2026" data-fallback-src="\/assets\/landing\/comp-season-burst-banner\.png"><p class="season-rewards-dates">Jun 2 – Sep 2, 2026<\/p><button type="button" class="season-rewards-copy" data-season-link="https:\/\/mariostrikers\.gg\/season-rewards\?season=1">Copy link<\/button><\/header>/,
  );
  // The games in the site's order, each named like its second-level link.
  assert.deepEqual(
    [...html.matchAll(/<section class="season-rewards-game" data-game="([a-z]+)"/g)].map((match) => match[1]),
    ["msbl", "msc", "sms"],
  );
  assert.match(html, /<span>STRIKERS: BATTLE LEAGUE<\/span>/);
  // Top 10: the leaderboards' row, a profile button for a named player, none for a hidden one; the places nobody
  // reached keep their room, so every game's top 10 is ten rows high.
  assert.match(
    html,
    /<article class="lb-row lb-row-rank-1" role="listitem">.*?data-player-id="5" aria-haspopup="dialog" aria-controls="player-profile-popup" aria-label="Open profile for A&lt;b&gt;"><\/button><span class="lb-player" aria-hidden="true">A&lt;b&gt;<\/span><img class="lb-rank-icon" src="\.\/assets\/leaderboards\/rankicons\/7-strikerstitan-b\.png\?v=[^"]+"[^>]*><span class="lb-points">2031<\/span>/,
  );
  assert.match(
    html,
    new RegExp(
      `<article class="lb-row lb-row-rank-2" role="listitem">(?:(?!</article>).)*<span class="lb-player">${HIDDEN_PLAYER_NAME}</span>`,
    ),
  );
  const msbl = html.slice(html.indexOf('data-game="msbl"'), html.indexOf('data-game="msc"'));
  assert.equal(msbl.match(/<div class="lb-row season-rewards-filler" aria-hidden="true"><\/div>/g)?.length, 8);
  // Awards: name, whole-number value, winners; a tie lists every winner.
  assert.match(
    html,
    /<li class="season-rewards-award"><span class="season-rewards-award-head"><span class="season-rewards-award-name">BIGGEST UPSET<\/span><span class="season-rewards-award-value">220 ELO underdog<\/span><\/span><span class="season-rewards-award-winners"><button type="button" class="season-rewards-winner lb-player-trigger" data-player-id="4" aria-haspopup="dialog" aria-controls="player-profile-popup">D<\/button><span class="season-rewards-and" aria-hidden="true">,<\/span> <span class="season-rewards-winner is-hidden">Hidden player<\/span><\/span><\/li>/,
  );
  assert.match(
    html,
    /<span>STRIKERS TITAN<\/span><\/h3><p class="season-rewards-titan-list"><button[^>]*data-player-id="5"[^>]*>A&lt;b&gt;<\/button><\/p>/,
  );
  // A game without any reward says so. One with awards only keeps an empty top 10 of ten rows, so its awards stand
  // where the others' do; an award nobody won keeps its line with a dash.
  assert.match(
    html,
    /data-game="msc"(?:(?!<\/section><section class="season-rewards-game").)*No season rewards in this game\./,
  );
  const sms = html.slice(html.indexOf('data-game="sms"'));
  assert.equal(sms.match(/season-rewards-filler/g)?.length, 10);
  assert.match(
    sms,
    /<li class="season-rewards-award is-unawarded"><span class="season-rewards-award-head"><span class="season-rewards-award-name">BIGGEST UPSET<\/span><\/span><span class="season-rewards-award-winners">–<\/span><\/li>/,
  );
  assert.equal(COPY_LINK_LABEL, "Copy link");
});

test("every game lists the same awards in the same order", () => {
  const extra = { code: "NEW_AWARD", name: "New Award", metric_label: "3 things", winners: [player(2, "B")] };
  const games = alignedGames([
    { game: "msbl", top_ten: [], awards: [unawarded("MOST_WINS", "Most Wins")], titans: [] },
    { game: "msc", top_ten: [], awards: [unawarded("MOST_WINS", "Most Wins"), extra], titans: [] },
  ]);
  assert.deepEqual(
    games.map((game) => game.awards.map((award) => [award.code, award.winners.length])),
    [
      [
        ["MOST_WINS", 0],
        ["NEW_AWARD", 0],
      ],
      [
        ["MOST_WINS", 0],
        ["NEW_AWARD", 1],
      ],
    ],
  );
});

test("the address carries a season other than the newest; the copied link always names its season", () => {
  const dusk = { ...burst, season_number: 2, display_name: "Dusk Season 2026" };
  assert.equal(seasonAddress("/season-rewards", dusk, dusk), "/season-rewards");
  assert.equal(seasonAddress("/season-rewards", burst, dusk), "/season-rewards?season=1");
  assert.equal(
    seasonLink("https://mariostrikers.gg", "/season-rewards", 2),
    "https://mariostrikers.gg/season-rewards?season=2",
  );
  assert.equal(seasonFromSearch("?season=1"), 1);
  assert.equal(seasonFromSearch("?season=0"), 0);
  assert.equal(seasonFromSearch("?season=-1"), null);
  assert.equal(seasonFromSearch("?season=1x"), null);
  assert.equal(seasonFromSearch(""), null);
  assert.equal(noteHtml("Loading..."), '<p class="season-rewards-note">Loading...</p>');
  assert.equal(noteHtml("Failed", true), '<p class="season-rewards-note is-error">Failed</p>');
});
