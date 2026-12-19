import assert from "node:assert/strict";
import { test } from "node:test";
import { HOT_SERIES, type HotSeriesEvent } from "../../content/hot-series.ts";
import { hotSeriesHtml } from "./render.ts";

const sample: HotSeriesEvent = {
  key: "sample-1",
  name: "Sample #1",
  date: "January 1, 2027",
  logo: { src: "/assets/events/hot-friday.webp", width: 407, height: 400, alt: "Sample" },
  rules: null,
  placements: null,
};

test("the events: newest first, each with its own key", () => {
  const dates = HOT_SERIES.map((event) => Date.parse(event.date));
  assert.ok(dates.every(Number.isFinite));
  assert.deepEqual(
    dates,
    [...dates].sort((a, b) => b - a),
  );
  assert.equal(new Set(HOT_SERIES.map((event) => event.key)).size, HOT_SERIES.length);
  for (const { key } of HOT_SERIES) assert.match(key, /^[a-z0-9-]+$/);
});

test("placements count on after a shared place (3, 3, 5), and nobody is listed twice", () => {
  for (const { key, placements } of HOT_SERIES) {
    let before = 0;
    for (const [index, [place, player]] of (placements ?? []).entries()) {
      assert.ok(place === index + 1 || (index > 0 && place === before), `${key}: ${player} at ${String(place)}`);
      before = place;
    }
    const names = (placements ?? []).map(([, player]) => player);
    const ids = (placements ?? []).map(([, , playerId]) => playerId).filter((id) => id !== null);
    assert.deepEqual([new Set(names).size, new Set(ids).size], [names.length, ids.length], key);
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

test("the text Rules opens an event's rules; without rules or placements there is neither text nor list", () => {
  const bare = hotSeriesHtml([sample]);
  assert.doesNotMatch(bare, /Rules|hot-series-rules|leaderboard-list/);
  const ruled = hotSeriesHtml([{ ...sample, rules: ["Goals: <7>"] }]);
  assert.match(
    ruled,
    /<button type="button" class="hot-series-rules-button cr-link" aria-haspopup="dialog">Rules<\/button>/,
  );
  assert.match(ruled, /<ul class="hot-series-rules" hidden><li>Goals: &lt;7&gt;<\/li><\/ul>/);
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
      ],
    },
  ]);
  assert.deepEqual(
    [...html.matchAll(/<article class="(lb-row[^"]*)"/g)].map((match) => match[1]),
    ["lb-row lb-row-rank-1", "lb-row lb-row-rank-2", "lb-row lb-row-rank-3", "lb-row lb-row-rank-3", "lb-row"],
  );
  assert.match(html, /data-player-id="1"[^>]*aria-label="Open profile for &lt;b&gt;Ann&lt;\/b&gt;"/);
  assert.match(html, /<span class="lb-rank">5<\/span>/);
  assert.match(html, /<span class="lb-player">Dee<\/span>/);
  assert.doesNotMatch(html, /lb-points/);
});
