import assert from "node:assert/strict";
import { test } from "node:test";
import { PUBLIC_DATA_CACHE_CONTROL } from "../../http/cache-control.ts";
import { createTestApp } from "../../test-support/app.ts";
import type { SeasonRewards, SeasonSummary } from "./service.ts";

test("the season list holds the completed seasons, newest first, without their rewards", async () => {
  const { app } = await createTestApp();
  const response = await app.inject("/api/season-rewards");
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], PUBLIC_DATA_CACHE_CONTROL);
  const { seasons } = response.json<{ seasons: SeasonSummary[] }>();
  // The fixtures' running season (Dusk Season 2026) is not among them.
  assert.deepEqual(
    seasons.map((season) => [season.season_number, season.display_name]),
    [
      [1, "Burst Season 2026"],
      [0, "Chill Season 2025"],
    ],
  );
  assert.ok(seasons.every((season) => !("games" in season)));
});

test("a completed season answers with every game's rewards, any other number is not found", async () => {
  const { app } = await createTestApp();
  const response = await app.inject("/api/season-rewards/1");
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], PUBLIC_DATA_CACHE_CONTROL);
  const { season } = response.json<{ season: SeasonRewards }>();
  assert.equal(season.name, "Burst 2026");
  const [msbl, msc, sms] = season.games;
  assert.equal(msbl?.top_ten.length, 10);
  assert.equal(msbl.top_ten[0]?.rank_number, 19);
  assert.deepEqual(
    msbl.titans.map((player) => player.player_id),
    [1],
  );
  assert.deepEqual(
    msbl.awards.find((award) => award.code === "CLUTCH_PLAYER")?.winners.map((player) => player.player_id),
    [4, 6],
  );
  // The fixture player who hides their stats keeps the place, without id or name.
  assert.deepEqual(msc?.top_ten[5]?.player, { player_id: null, name: "", hidden: true });
  assert.deepEqual([sms?.top_ten, sms?.titans], [[], []]);
  assert.deepEqual(
    sms?.awards.map((award) => award.winners.length),
    [0, 0, 0, 0, 0, 0, 0],
  );

  for (const url of [
    "/api/season-rewards/2",
    "/api/season-rewards/9",
    "/api/season-rewards/abc",
    "/api/season-rewards/1x",
  ]) {
    const missing = await app.inject(url);
    assert.equal(missing.statusCode, 404, url);
    assert.equal(missing.headers["cache-control"], "no-store", url);
    assert.deepEqual(missing.json(), { error: "Season not found.", code: "NOT_FOUND" }, url);
  }
});
