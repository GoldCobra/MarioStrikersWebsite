import assert from "node:assert/strict";
import { test } from "node:test";
import { seasonAddress, seasonFromSearch } from "./season-rewards.ts";
import {
  HIDDEN_PLAYER_NAME,
  noteHtml,
  readSeason,
  readSeasonList,
  seasonDates,
  seasonHtml,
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

test("the season list keeps the API's order and leaves out what it cannot read", () => {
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
  const [option] = seasonOptions(seasons);
  assert.equal(option?.value, "1");
  assert.equal(option.label, "Burst Season 2026");
  assert.match(
    option.html ?? "",
    /^<img class="season-rewards-option-banner" src="\/assets\/landing\/comp-season-burst-banner\.webp" width="939" height="400" alt="" aria-hidden="true" loading="lazy" data-fallback-src="\/assets\/landing\/comp-season-burst-banner\.png"><span class="dropdown-text">Burst Season 2026<\/span>$/,
  );
});

test("a season's dates name the year once, or both years over a new year", () => {
  assert.equal(seasonDates(burst.start_date_utc, burst.end_date_utc), "Jun 2 – Sep 2, 2026");
  assert.equal(seasonDates("2025-12-01T08:00:00.000Z", "2026-02-28T08:00:00.000Z"), "Dec 1, 2025 – Feb 28, 2026");
  assert.equal(seasonDates(null, burst.end_date_utc), "");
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
            code: "CLUTCH_PLAYER",
            name: "Clutch Player",
            metric_label: "9 clutch wins",
            winners: [player(4, "D"), hidden],
          },
        ],
        titans: [player(5, "A<b>")],
      },
      { game: "msc", top_ten: [], awards: [], titans: [] },
      {
        game: "sms",
        top_ten: [],
        awards: [{ code: "MOST_WINS", name: "Most Wins", metric_label: "5 wins", winners: [player(9, "I")] }],
        titans: [],
      },
    ],
  });
  assert.ok(season);
  const html = seasonHtml(season);
  assert.match(
    html,
    /^<header class="season-rewards-head"><img class="season-rewards-banner" src="\/assets\/landing\/comp-season-burst-banner\.webp" width="939" height="400" alt="Burst Season 2026" data-fallback-src="\/assets\/landing\/comp-season-burst-banner\.png"><p class="season-rewards-dates">Jun 2 – Sep 2, 2026<\/p><\/header>/,
  );
  // The games in the site's order, each named like its second-level link.
  assert.deepEqual(
    [...html.matchAll(/<section class="season-rewards-game" data-game="([a-z]+)"/g)].map((match) => match[1]),
    ["msbl", "msc", "sms"],
  );
  assert.match(html, /<span>STRIKERS: BATTLE LEAGUE<\/span>/);
  // Top 10: the leaderboards' row, a profile button for a named player, none for a hidden one.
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
  // Awards: name, value, winners; a tie lists every winner.
  assert.match(
    html,
    /<li class="season-rewards-award"><span class="season-rewards-award-head"><span class="season-rewards-award-name">CLUTCH PLAYER<\/span><span class="season-rewards-award-value">9 clutch wins<\/span><\/span><span class="season-rewards-award-winners"><button type="button" class="season-rewards-winner lb-player-trigger" data-player-id="4" aria-haspopup="dialog" aria-controls="player-profile-popup">D<\/button><span class="season-rewards-and" aria-hidden="true">,<\/span> <span class="season-rewards-winner is-hidden">Hidden player<\/span><\/span><\/li>/,
  );
  assert.match(
    html,
    /<span>STRIKERS TITAN<\/span><\/h3><p class="season-rewards-titan-list"><button[^>]*data-player-id="5"[^>]*>A&lt;b&gt;<\/button><\/p>/,
  );
  // A game without any reward says so; one with awards only shows them without an empty top 10.
  assert.match(
    html,
    /data-game="msc"(?:(?!<\/section><section class="season-rewards-game").)*No season rewards in this game\./,
  );
  const sms = html.slice(html.indexOf('data-game="sms"'));
  assert.doesNotMatch(sms, /TOP 10/);
  assert.match(sms, /MOST WINS/);
});

test("the address carries a season other than the newest, and only a plain number", () => {
  const dusk = { ...burst, season_number: 2, display_name: "Dusk Season 2026" };
  assert.equal(seasonAddress("/season-rewards", dusk, dusk), "/season-rewards");
  assert.equal(seasonAddress("/season-rewards", burst, dusk), "/season-rewards?season=1");
  assert.equal(seasonFromSearch("?season=1"), 1);
  assert.equal(seasonFromSearch("?season=0"), 0);
  assert.equal(seasonFromSearch("?season=-1"), null);
  assert.equal(seasonFromSearch("?season=1x"), null);
  assert.equal(seasonFromSearch(""), null);
  assert.equal(noteHtml("Loading..."), '<p class="season-rewards-note">Loading...</p>');
  assert.equal(noteHtml("Failed", true), '<p class="season-rewards-note is-error">Failed</p>');
});
