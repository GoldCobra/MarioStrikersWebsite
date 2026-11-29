// The leaderboard rows' markup: the game's badges for places 1-3, one button per row with a profile, and the
// signed-in visitor's own row.

import assert from "node:assert/strict";
import test from "node:test";
import { rowsHtml, type Row } from "./leaderboard.ts";

function row(rank: number, overrides: Partial<Row> = {}): Row {
  return {
    rank,
    player_id: rank,
    discord_user_id: `90000000000000000${String(rank)}`,
    display_name: `Player ${String(rank)}`,
    rating: 1000 - rank,
    rank_number: 0,
    competitive_rank: "",
    ...overrides,
  };
}

test("places 1-3 show the game's badge and keep their rank for screen readers; later places show the rank", () => {
  const html = rowsHtml([row(1), row(3), row(4)], "");
  assert.match(
    html,
    /<article class="lb-row lb-row-rank-1" role="listitem">.*?<span class="lb-badge" aria-hidden="true"><\/span><span class="lb-rank visually-hidden">1<\/span>/,
  );
  assert.match(
    html,
    /<article class="lb-row lb-row-rank-3" role="listitem">.*?<span class="lb-rank visually-hidden">3<\/span>/,
  );
  assert.match(html, /<article class="lb-row" role="listitem">(?:(?!<\/article>).)*<span class="lb-rank">4<\/span>/);
  assert.equal(html.match(/class="lb-badge"/g)?.length, 2);
});

test("a row with a profile is one button named after the player; without a profile the name is read as text", () => {
  const html = rowsHtml([row(5, { display_name: 'A<b>&"' }), row(6, { player_id: null })], "");
  assert.match(
    html,
    /<button type="button" class="lb-row-action lb-player-trigger" data-player-id="5" aria-haspopup="dialog" aria-controls="player-profile-popup" aria-label="Open profile for A&lt;b&gt;&amp;&quot;"><\/button><span class="lb-player" aria-hidden="true">A&lt;b&gt;&amp;&quot;<\/span>/,
  );
  assert.match(html, /<span class="lb-player">Player 6<\/span>/);
  assert.equal(html.match(/<button/g)?.length, 1);
});

test("only the signed-in visitor's own row is marked, and nobody's without a sign-in", () => {
  const rows = [row(1), row(2), row(7, { discord_user_id: "" })];
  const html = rowsHtml(rows, "900000000000000002");
  assert.equal(html.match(/lb-row-me/g)?.length, 1);
  assert.match(html, /<article class="lb-row lb-row-rank-2 lb-row-me" role="listitem">/);
  assert.doesNotMatch(rowsHtml(rows, ""), /lb-row-me/);
});

test("every row is the game's box: rank field first, selection brackets last", () => {
  const html = rowsHtml([row(8)], "");
  assert.match(
    html,
    /^<article class="lb-row" role="listitem"><span class="lb-row-box" aria-hidden="true"><\/span><span class="lb-rank-field" aria-hidden="true"><\/span>.*<span class="lb-points">992<\/span><span class="lb-select" aria-hidden="true"><span><\/span><\/span><\/article>$/,
  );
});
