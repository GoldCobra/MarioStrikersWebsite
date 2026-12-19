// Profile helpers shared by the player popup and the profile page.

import assert from "node:assert/strict";
import test from "node:test";
import {
  GAME_BALL_TAG,
  gameBallIconUrl,
  isWorldChampion,
  listedPlayerNames,
  titleGameBall,
  titleLookClass,
} from "./profile-data.ts";

test("the player list gives each player's name by id; a broken or missing list gives none", () => {
  const rows = [{ player_id: 2110, name: "Kyle" }, { player_id: 3, name: " BKXO " }, { player_id: 4 }, { name: "Mo" }];
  assert.deepEqual(
    [...listedPlayerNames({ count: 4, rows })],
    [
      [2110, "Kyle"],
      [3, "BKXO"],
    ],
  );
  for (const broken of [null, {}, { rows: "none" }]) assert.equal(listedPlayerNames(broken).size, 0);
});

test("a profile is a world champion's once any accolade is an MSL World Championship win", () => {
  assert.equal(isWorldChampion([{ is_winner: true }, { is_world_champion: true }]), true);
  assert.equal(isWorldChampion([{ is_winner: true, is_world_champion: false }]), false);
  assert.equal(isWorldChampion([]), false);
  assert.equal(isWorldChampion(null), false);
  assert.equal(isWorldChampion(undefined), false);
});

test("a title's look is one class per group, plain when unknown or empty", () => {
  const looks = [
    "free",
    "season",
    "special",
    "developer",
    "msl-world",
    "msl",
    "tournament",
    "tournament-x5",
    "hot-friday",
    "legacy",
    "shame",
  ];
  for (const look of looks) {
    assert.equal(titleLookClass(look), `player-title is-look-${look}`);
  }
  assert.equal(titleLookClass(" MSL-World "), "player-title is-look-msl-world");
  assert.equal(titleLookClass(""), "player-title is-look-plain");
  assert.equal(titleLookClass(undefined), "player-title is-look-plain");
  assert.equal(titleLookClass('x" onclick="y'), "player-title is-look-xonclicky");
});

test("a title's game ball is the accolades' ball of that game, and none for a title without a game", () => {
  assert.deepEqual(titleGameBall("MSBL"), {
    src: `../assets/nav-buttons/sub/msblball.webp${GAME_BALL_TAG}`,
    fallback: `../assets/nav-buttons/sub/msblball.png${GAME_BALL_TAG}`,
    alt: "MSBL",
  });
  assert.equal(titleGameBall(" msc ")?.src, gameBallIconUrl("MSC"));
  assert.equal(titleGameBall("SMS")?.alt, "SMS");
  // Unlike the accolades (which fall back to the SMS ball), an unknown or missing game shows no ball.
  for (const none of ["", "?", undefined, null, "wii"]) assert.equal(titleGameBall(none), null);
});
