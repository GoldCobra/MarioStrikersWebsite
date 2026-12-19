import assert from "node:assert/strict";
import { test } from "node:test";
import { HOT_SERIES, type BracketMatch, type HotSeriesEvent } from "../../content/hot-series.ts";
import { hotSeriesHtml, matchWinner } from "./render.ts";

const sample: HotSeriesEvent = {
  key: "sample-1",
  name: "Sample #1",
  date: "January 1, 2027",
  logo: { src: "/assets/events/hot-friday.webp", width: 407, height: 400, alt: "Sample" },
  rules: null,
  results: null,
};

const playersOf = (matches: readonly BracketMatch[]): string[] => matches.flatMap(([upper, , lower]) => [upper, lower]);

test("the events: newest first, each with its own key, and nobody in the results without a profile", () => {
  const dates = HOT_SERIES.map((event) => Date.parse(event.date));
  assert.ok(dates.every(Number.isFinite));
  assert.deepEqual(
    dates,
    [...dates].sort((a, b) => b - a),
  );
  assert.equal(new Set(HOT_SERIES.map((event) => event.key)).size, HOT_SERIES.length);
  for (const { key, results } of HOT_SERIES) {
    assert.match(key, /^[a-z0-9-]+$/);
    if (!results) continue;
    const shown =
      results.kind === "bracket"
        ? results.rounds.flatMap((round) => playersOf(round.matches))
        : results.rows.map(([player]) => player);
    for (const name of shown) assert.ok((results.players[name] ?? 0) > 0, `${key}: ${name} has no player id`);
    assert.deepEqual(Object.keys(results.players).sort(), [...new Set(shown)].sort(), `${key}: players never shown`);
  }
});

test("a bracket's winners meet in the next round, and one match is left at the end", () => {
  for (const { key, results } of HOT_SERIES) {
    if (results?.kind !== "bracket") continue;
    for (const { matches } of results.rounds) {
      for (const [, score] of matches) assert.match(score, /^(\d-\d|\d-FF|FF-\d)$/, key);
    }
    let winners: string[] | null = null;
    for (const round of results.rounds) {
      if (winners) assert.deepEqual(playersOf(round.matches), winners, `${key}: ${round.name}`);
      winners = round.matches.map(matchWinner);
    }
    assert.equal(results.rounds.at(-1)?.matches.length, 1, key);
  }
  assert.equal(matchWinner(["A", "2-3", "B"]), "B");
  assert.equal(matchWinner(["A", "2-FF", "B"]), "A");
  assert.equal(matchWinner(["A", "FF-2", "B"]), "B");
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

test("an event without rules has no RULES row, one without results says when they come", () => {
  const html = hotSeriesHtml([sample]);
  assert.doesNotMatch(html, /RULES/);
  assert.match(html, /The results appear here after the event\./);
  const ruled = hotSeriesHtml([{ ...sample, rules: ["First to <strong>7</strong> goals."] }]);
  assert.match(
    ruled,
    /<button type="button" class="lb-row-action hot-series-rules-button"[^>]*aria-label="Sample #1 rules">/,
  );
  assert.match(ruled, /<ul class="hot-series-rules" hidden><li>First to <strong>7<\/strong> goals\.<\/li><\/ul>/);
});

test("a bracket shows each round's matches, the winner's line marked and every name opening its profile", () => {
  const html = hotSeriesHtml([
    {
      ...sample,
      results: {
        kind: "bracket",
        players: { "<b>Ann</b>": 1, Bob: 2 },
        rounds: [{ name: "Grand Final", matches: [["<b>Ann</b>", "3-FF", "Bob"]] }],
      },
    },
  ]);
  assert.match(html, /<h3 class="hot-series-round-title">GRAND FINAL<\/h3>/);
  assert.match(
    html,
    /hot-series-side is-winner"><button [^>]*data-player-id="1"[^>]*>&lt;b&gt;Ann&lt;\/b&gt;<\/button>/,
  );
  assert.match(html, /hot-series-side"><button [^>]*data-player-id="2"[^>]*>Bob<\/button><span [^>]*>FF<\/span>/);
});

test("a table shows the places in the leaderboards' rows, with the wins and losses as points", () => {
  const players = { Ann: 1, Bob: 2, Cid: 3, Dee: 4 };
  const rows = [
    ["Ann", "9-2"],
    ["Bob", "8-1"],
    ["Cid", "8-3"],
    ["Dee", "0-4"],
  ] as const;
  const html = hotSeriesHtml([{ ...sample, results: { kind: "table", players, rows } }]);
  assert.deepEqual(
    [...html.matchAll(/<article class="(lb-row[^"]*)"/g)].map((match) => match[1]),
    ["lb-row lb-row-rank-1", "lb-row lb-row-rank-2", "lb-row lb-row-rank-3", "lb-row"],
  );
  assert.match(html, /<span class="lb-rank">4<\/span>/);
  assert.deepEqual(
    [...html.matchAll(/<span class="lb-points">([^<]+)<\/span>/g)].map((match) => match[1]),
    ["9-2", "8-1", "8-3", "0-4"],
  );
});
