// The players list's balls (players-list.ts).

import assert from "node:assert/strict";
import test from "node:test";
import { ballsHtml } from "./players-list.ts";
import { GAME_BALL_TAG } from "./profile-data.ts";

const balls = (html: string): string[] => [...html.matchAll(/sub\/(\w+)ball\.webp/g)].map((match) => match[1] ?? "");
const classes = (html: string): string[] => [...html.matchAll(/<img class="([^"]*)"/g)].map((match) => match[1] ?? "");

test("a row's balls stand SMS, MSC, MSBL from the right, faint for a game not played in the active season", () => {
  const html = ballsHtml({ sms: "season", msbl: "earlier", msc: "season" });
  assert.deepEqual(balls(html), ["msbl", "msc", "sms"]);
  assert.deepEqual(classes(html), ["players-ball is-earlier", "players-ball", "players-ball"]);
  assert.ok(html.includes(`mscball.png${GAME_BALL_TAG}`));
});

test("only the games a player has played have a ball, packed to the right end", () => {
  assert.deepEqual(balls(ballsHtml({ msbl: "earlier", msc: "season" })), ["msbl", "msc"]);
  assert.deepEqual(balls(ballsHtml({ msc: "earlier" })), ["msc"]);
  for (const none of [{}, null, undefined, "msbl", { msbl: "never", wii: "season" }]) {
    assert.equal(ballsHtml(none), "");
  }
});
