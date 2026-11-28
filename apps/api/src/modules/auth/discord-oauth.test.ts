import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../../config.ts";
import {
  DISCORD_TEST_ADMIN_ROLE,
  DISCORD_TEST_ENV,
  DISCORD_TEST_NICK,
  DISCORD_TEST_USER,
  createFakeDiscordFetch,
} from "../../test-support/fake-discord.ts";
import { createDiscordOAuthClient } from "./discord-oauth.ts";

const discord = loadConfig(DISCORD_TEST_ENV).discord;

test("authorize URL asks for identify and guild membership with the signed state", () => {
  const url = new URL(createDiscordOAuthClient(discord).authorizeUrl("state-token"));
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(url.searchParams.get("client_id"), "client-id");
  assert.equal(url.searchParams.get("redirect_uri"), DISCORD_TEST_ENV.DISCORD_REDIRECT_URI);
  assert.equal(url.searchParams.get("scope"), "identify guilds.members.read");
  assert.equal(url.searchParams.get("state"), "state-token");
});

test("completeLogin exchanges the code and returns server members with their nickname", async () => {
  const fake = createFakeDiscordFetch();
  assert.deepEqual(await createDiscordOAuthClient(discord, fake.fetch).completeLogin("abc"), {
    user: DISCORD_TEST_USER,
    nick: DISCORD_TEST_NICK,
    roles: [],
  });
  assert.deepEqual(fake.requests.sort(), [
    "GET /api/users/@me",
    "GET /api/users/@me/guilds/987654321/member",
    "POST /api/oauth2/token",
  ]);
});

test("completeLogin returns the member's role ids", async () => {
  const fake = createFakeDiscordFetch({ roles: [DISCORD_TEST_ADMIN_ROLE, "902508392227176489"] });
  const login = await createDiscordOAuthClient(discord, fake.fetch).completeLogin("abc");
  assert.deepEqual(login.roles, [DISCORD_TEST_ADMIN_ROLE, "902508392227176489"]);
});

test("completeLogin reports no nickname for members without one", async () => {
  const fake = createFakeDiscordFetch();
  const withoutNick = ((input: string | URL | Request, init?: RequestInit) =>
    fake.fetch(input, init).then(async (response) => {
      if (!String(input instanceof Request ? input.url : input).endsWith("/member")) return response;
      const member = (await response.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...member, nick: null }), { status: 200 });
    })) as typeof fetch;
  const login = await createDiscordOAuthClient(discord, withoutNick).completeLogin("abc");
  assert.equal(login.nick, "");
  assert.equal(login.user.id, DISCORD_TEST_USER.id);
});

/** The fake Discord, with the member check answered by `status`. */
function memberCheckAnswering(status: number): typeof fetch {
  const fake = createFakeDiscordFetch();
  return (input: string | URL | Request, init?: RequestInit) =>
    fake
      .fetch(input, init)
      .then((response) =>
        String(input instanceof Request ? input.url : input).endsWith("/member")
          ? new Response(JSON.stringify({ message: "refused" }), { status })
          : response,
      );
}

test("an account that is not on the server logs in too, without a nickname and roles (docs/adr/0017)", async () => {
  const notMember = { user: DISCORD_TEST_USER, nick: "", roles: [] };
  const unknownMember = createFakeDiscordFetch({ member: false }).fetch;
  assert.deepEqual(await createDiscordOAuthClient(discord, unknownMember).completeLogin("abc"), notMember);
  assert.deepEqual(await createDiscordOAuthClient(discord, memberCheckAnswering(403)).completeLogin("abc"), notMember);
});

test("completeLogin rejects failed exchanges and member checks that fail otherwise", async () => {
  const failing = (() => Promise.resolve(new Response("{}", { status: 401 }))) as typeof fetch;
  await assert.rejects(createDiscordOAuthClient(discord, failing).completeLogin("abc"), /token exchange failed/);
  await assert.rejects(
    createDiscordOAuthClient(discord, memberCheckAnswering(500)).completeLogin("abc"),
    /guild member request failed/,
  );
});
