import assert from "node:assert/strict";
import { test } from "node:test";
import { HOT_SERIES, type HotSeriesEvent } from "../../content/hot-series.ts";
import { hotSeriesHtml } from "./render.ts";

const sample: HotSeriesEvent = {
  key: "sample-1",
  name: "Sample #1",
  start: "2027-01-01T19:00:00Z",
  end: "2027-01-01T20:30:00Z",
  logo: { src: "/assets/events/hot-friday.webp", width: 407, height: 400, alt: "Sample" },
  rules: null,
  bracket: null,
  placements: null,
};

test("the events: newest first, each with its own key and times in UTC", () => {
  const starts = HOT_SERIES.map((event) => Date.parse(event.start));
  assert.deepEqual(
    starts,
    [...starts].sort((a, b) => b - a),
  );
  for (const { key, start, end } of HOT_SERIES) {
    for (const time of [start, end ?? start]) assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/, key);
    if (end) assert.ok(Date.parse(end) > Date.parse(start), key);
  }
  assert.equal(new Set(HOT_SERIES.map((event) => event.key)).size, HOT_SERIES.length);
  for (const { key } of HOT_SERIES) assert.match(key, /^[a-z0-9-]+$/);
});

test("placements count on after a shared place (3, 3, 5), forfeits stand at the end, nobody is listed twice", () => {
  for (const { key, placements } of HOT_SERIES) {
    let before: number | "FF" = 0;
    for (const [index, [place, player]] of (placements ?? []).entries()) {
      const counts = place === index + 1 || (index > 0 && place === before);
      assert.ok(place === "FF" || (before !== "FF" && counts), `${key}: ${player} at ${String(place)}`);
      before = place;
    }
    const names = (placements ?? []).map(([, player]) => player);
    const ids = (placements ?? []).map(([, , playerId]) => playerId).filter((id) => id !== null);
    assert.deepEqual([new Set(names).size, new Set(ids).size], [names.length, ids.length], key);
  }
});

test("a Ranked Rush's placements go by wins, then by fewer losses, and every match has one winner and one loser", () => {
  for (const { key, placements } of HOT_SERIES) {
    const rows = (placements ?? []).flatMap(([place, player, , record]) => {
      const [wins = NaN, losses = NaN] = record?.split("-").map(Number) ?? [];
      return record === undefined ? [] : [{ place, player, wins, losses }];
    });
    assert.ok(rows.length === 0 || rows.length === placements?.length, `${key}: every row or none has its record`);
    for (const [index, row] of rows.entries()) {
      const above = rows[index - 1];
      if (!above) continue;
      const behind = row.wins < above.wins || (row.wins === above.wins && row.losses > above.losses);
      const level = row.wins === above.wins && row.losses === above.losses;
      assert.ok(behind || level, `${key}: ${row.player} stands below ${above.player}`);
      if (row.place === above.place) assert.ok(level, `${key}: ${row.player} shares the place of ${above.player}`);
    }
    const sum = (part: "wins" | "losses"): number => rows.reduce((total, row) => total + row[part], 0);
    assert.equal(sum("wins"), sum("losses"), key);
  }
});

test("only the newest event shows at first", () => {
  const html = hotSeriesHtml([sample, { ...sample, key: "sample-0", name: "Sample #0" }]);
  assert.deepEqual(
    [...html.matchAll(/<article [^>]*data-event="([^"]+)"[^>]*?( hidden)?>/g)].map((match) => [match[1], match[2]]),
    [
      ["sample-1", undefined],
      ["sample-0", " hidden"],
    ],
  );
});

test("logo, date and time stand in one line, the time in UTC until the browser knows the visitor's zone", () => {
  const html = hotSeriesHtml([sample]);
  assert.match(html, /<header class="hot-series-head"><img class="hot-series-logo" [^>]*><p class="hot-series-time" /);
  assert.match(html, /data-start="2027-01-01T19:00:00Z" data-end="2027-01-01T20:30:00Z"/);
  assert.match(html, /<span>Jan 1, 2027,<\/span> <span>19:00 – 20:30 UTC<\/span>/);
});

test("the texts Rules and Bracket open what the event has, and nothing is shown for what it lacks", () => {
  const bracket = { src: "/assets/events/b.webp", width: 1920, height: 1080, alt: "Sample bracket" };
  const links = (event: Partial<HotSeriesEvent>): string[] =>
    [
      ...hotSeriesHtml([{ ...sample, ...event }]).matchAll(
        /data-opens="(\w+)"[^>]*>([^<]+)<|aria-hidden="true">(\|)</g,
      ),
    ].map((match) => match[3] ?? `${match[1] ?? ""}: ${match[2] ?? ""}`);
  assert.deepEqual(links({}), []);
  assert.deepEqual(links({ rules: ["Goals"] }), ["rules: Rules"]);
  assert.deepEqual(links({ bracket }), ["bracket: Bracket"]);
  assert.deepEqual(links({ rules: ["Goals"], bracket }), ["rules: Rules", "|", "bracket: Bracket"]);

  assert.doesNotMatch(hotSeriesHtml([sample]), /hot-series-links|hot-series-rules|hot-series-bracket|leaderboard-list/);
  const full = hotSeriesHtml([{ ...sample, rules: ["Goals: <7>"], bracket }]);
  assert.match(full, /<ul class="hot-series-rules" hidden><li>Goals: &lt;7&gt;<\/li><\/ul>/);
  assert.match(full, /<div class="hot-series-bracket" hidden><img [^>]*alt="Sample bracket" loading="lazy"><\/div>/);
});

test("placements show in the leaderboards' rows: place and name, the name opening the player's profile", () => {
  const html = hotSeriesHtml([
    {
      ...sample,
      placements: [
        [1, "<b>Ann</b>", 1],
        [2, "Bob", 2],
        [3, "Cid", 3],
        [3, "Dee", null],
        [5, "Eve", 5],
        ["FF", "Fay", 6],
      ],
    },
  ]);
  assert.deepEqual(
    [...html.matchAll(/<article class="(lb-row[^"]*)"/g)].map((match) => match[1]),
    [
      "lb-row lb-row-rank-1",
      "lb-row lb-row-rank-2",
      "lb-row lb-row-rank-3",
      "lb-row lb-row-rank-3",
      "lb-row",
      "lb-row",
    ],
  );
  assert.match(html, /data-player-id="1"[^>]*aria-label="Open profile for &lt;b&gt;Ann&lt;\/b&gt;"/);
  assert.match(html, /<span class="lb-rank">5<\/span>/);
  assert.match(html, /<span class="lb-rank">FF<\/span><button [^>]*data-player-id="6"/);
  assert.match(html, /<span class="lb-player">Dee<\/span>/);
  assert.doesNotMatch(html, /lb-points/);
});

test("a Ranked Rush's rows show the wins and losses at their right end", () => {
  const html = hotSeriesHtml([
    {
      ...sample,
      placements: [
        [1, "Ann", 1, "23-1"],
        [2, "Bob", null, "0-12"],
      ],
    },
  ]);
  assert.deepEqual(
    [...html.matchAll(/(\w+)<\/span><span class="lb-points">([^<]*)<\/span><span class="lb-select"/g)].map((match) => [
      match[1],
      match[2],
    ]),
    [
      ["Ann", "23-1"],
      ["Bob", "0-12"],
    ],
  );
});
