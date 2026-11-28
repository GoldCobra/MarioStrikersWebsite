import assert from "node:assert/strict";
import test from "node:test";
import type { DiscordAuthorization } from "../auth/discord-oauth.ts";
import { accessTokenOf, checkAuthorization, loginSource, parseDiscordClientIds } from "./login.ts";

const RECHARGED_APP = "1444000000000000001";
const PLAYER = { id: "195905866527014912", username: "goldcobra", globalName: "GoldCobra", bot: false };
const AUTHORIZATION: DiscordAuthorization = { applicationId: RECHARGED_APP, scopes: ["identify"], user: PLAYER };

test("RECHARGED_DISCORD_CLIENT_IDS: Discord client ids, wrong entries named by position", () => {
  assert.deepEqual(parseDiscordClientIds([RECHARGED_APP, " 1444000000000000002 "]), {
    ids: [RECHARGED_APP, "1444000000000000002"],
    problems: [],
  });
  assert.deepEqual(parseDiscordClientIds(["abc", RECHARGED_APP, RECHARGED_APP, "12345678901234"]), {
    ids: [RECHARGED_APP],
    problems: [
      "entry 1 is not a Discord client id (15 to 20 digits)",
      "entry 3 repeats a client id",
      "entry 4 is not a Discord client id (15 to 20 digits)",
    ],
  });
  assert.deepEqual(parseDiscordClientIds([]), { ids: [], problems: [] });
});

test("the access token must look like an OAuth bearer token; nothing else is ever sent to Discord", () => {
  for (const token of ["6qrZcUqja7812RVdnEKjpzOL4CvHBFG", "a.b-c_d~e+f/g==", "x", "x".repeat(512)]) {
    assert.equal(accessTokenOf({ discord_access_token: token }), token, token);
  }
  for (const body of [
    { discord_access_token: "" },
    { discord_access_token: "x".repeat(513) },
    { discord_access_token: `a${"=".repeat(15999)}` },
    { discord_access_token: `${"x".repeat(510)}===` },
    { discord_access_token: "token\r\nX-Injected: 1" },
    { discord_access_token: "token with spaces" },
    { discord_access_token: "Bearer token" },
    { discord_access_token: "tok=en" },
    { discord_access_token: 12345 },
    { discord_access_token: ["token"] },
    { access_token: "token" },
    null,
    "token",
  ]) {
    assert.equal(accessTokenOf(body), null, JSON.stringify(body));
  }
});

test("only a token Discord confirms for Recharged's application, with identify, of a real user, logs in", () => {
  assert.deepEqual(checkAuthorization(AUTHORIZATION, [RECHARGED_APP]), {
    ok: true,
    user: { id: PLAYER.id, username: "goldcobra", globalName: "GoldCobra" },
  });
  const refusals: [DiscordAuthorization | null, number, string, RegExp][] = [
    [null, 401, "INVALID_DISCORD_TOKEN", /does not accept/],
    [{ ...AUTHORIZATION, applicationId: "1555144702150451320" }, 403, "WRONG_DISCORD_APPLICATION", /another Discord/],
    [{ ...AUTHORIZATION, scopes: ["guilds"] }, 401, "INVALID_DISCORD_TOKEN", /identify scope/],
    [{ ...AUTHORIZATION, user: null }, 401, "INVALID_DISCORD_TOKEN", /identify scope/],
    [
      { ...AUTHORIZATION, user: { ...PLAYER, bot: true } },
      401,
      "INVALID_DISCORD_TOKEN",
      /not belong to a Discord user/,
    ],
    [{ ...AUTHORIZATION, user: { ...PLAYER, id: "<@195905866527014912>" } }, 401, "INVALID_DISCORD_TOKEN", /user/],
  ];
  for (const [authorization, status, code, message] of refusals) {
    const verdict = checkAuthorization(authorization, [RECHARGED_APP]);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, status);
    assert.equal(verdict.code, code);
    assert.match(verdict.message, message);
  }
  // A token of another application is refused before anything else about it counts.
  const foreign = checkAuthorization({ applicationId: "1", scopes: [], user: null }, [RECHARGED_APP]);
  assert.equal(!foreign.ok && foreign.code, "WRONG_DISCORD_APPLICATION");
  assert.equal(checkAuthorization(AUTHORIZATION, []).ok, false, "without configured applications nothing logs in");
});

test("a test key's logins are logged under their own source", () => {
  assert.equal(loginSource("live"), "recharged-login");
  assert.equal(loginSource("test"), "recharged-login-test");
});
