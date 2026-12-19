// One name per player on the whole site (docs/adr/0015): whichever list, club or profile a page reads, the same player
// has the same name in it. The sample data has two players who share a name on the server (18 and 24; 24 is stored
// under another one), so the list tells them apart by username.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PUBLIC_LEADERBOARD_VARIANTS } from "../../cache/public-data-keys.ts";
import { cookiePair, createTestApp } from "../../test-support/app.ts";

/** The sample login whose profile is player 1 (fixtures/data-source.ts). */
const SAMPLE_LOGIN = { id: "900000000000000001", username: "sample_player" };

/** Calls `note` for every object of an answer that has a player's id and name. */
function eachPlayer(value: unknown, note: (playerId: number, name: string) => void, key = ""): void {
  if (Array.isArray(value)) {
    for (const entry of value) eachPlayer(entry, note);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const playerId = record.player_id ?? (key === "player" ? record.id : undefined);
  const name = record.display_name ?? record.name;
  if (typeof playerId === "number" && typeof name === "string" && name) note(playerId, name);
  for (const [entryKey, entry] of Object.entries(record)) eachPlayer(entry, note, entryKey);
}

test("a player has one name in every answer of the API", async () => {
  const { app, data } = await createTestApp();
  assert.ok(data.login);
  const cookie = cookiePair(data.login.sessions.createSessionCookie(SAMPLE_LOGIN, ""));
  const names = new Map<number, Map<string, string[]>>();
  const read = async (url: string): Promise<unknown> => {
    const response = await app.inject({ url, headers: { cookie } });
    assert.equal(response.statusCode, 200, url);
    const body = response.json<unknown>();
    eachPlayer(body, (playerId, name) => {
      const byName = names.get(playerId) ?? new Map<string, string[]>();
      byName.set(name, [...(byName.get(name) ?? []), url]);
      names.set(playerId, byName);
    });
    return body;
  };

  await read("/api/players");
  for (const { game, mode } of PUBLIC_LEADERBOARD_VARIANTS) {
    await read(`/api/leaderboards/${game}/${mode}?limit=100`);
    await read(`/api/leaderboards/${game}/${mode}?limit=100&offset=5`);
    await read(`/api/leaderboards/${game}/${mode}/top`);
  }
  for (const season of [0, 1]) await read(`/api/season-rewards/${String(season)}`);
  const { rows: clubs } = (await read("/api/clubs/msbl")) as { rows: { club_id: number }[] };
  for (const { club_id } of clubs) await read(`/api/clubs/msbl/${String(club_id)}/profile`);
  await read("/api/my-club");
  await read("/api/my-club/invite-candidates");
  await read("/api/profile/me");
  for (const playerId of [...names.keys()]) await read(`/api/players/${String(playerId)}/profile`);

  for (const [playerId, byName] of names) {
    assert.equal(byName.size, 1, `player ${String(playerId)}: ${JSON.stringify(Object.fromEntries(byName))}`);
  }
  const [[name, urls] = ["", []]] = names.get(24) ?? [];
  assert.equal(name, "Rocket Toad (@sand_tomb_sam)");
  assert.ok(urls.length >= 4, urls.join(" "));
  await app.close();
});
