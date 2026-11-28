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
import { DiscordUnavailableError, createDiscordOAuthClient, readDiscordAuthorization } from "./discord-oauth.ts";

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

/** Discord's GET /oauth2/@me as a fake: records the requests and answers with `status` and `body`. */
function authorizationDiscord(status: number, body: unknown) {
  const requests: { url: string; authorization: string | null; signal: boolean }[] = [];
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input instanceof Request ? input.url : input),
      authorization: new Headers(init?.headers).get("authorization"),
      signal: init?.signal instanceof AbortSignal,
    });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { fetchFn, requests };
}

const RECHARGED_AUTHORIZATION = {
  application: { id: "1444000000000000001", name: "Recharged" },
  scopes: ["identify"],
  expires: "2026-12-05T18:00:00.000000+00:00",
  user: { id: DISCORD_TEST_USER.id, username: "goldcobra", global_name: "GoldCobra", avatar: null },
};

test("Discord's view of an access token: the application, the scopes and the user, asked with that token", async () => {
  const discordFake = authorizationDiscord(200, RECHARGED_AUTHORIZATION);
  assert.deepEqual(
    await readDiscordAuthorization("player-token", { apiBase: discord.apiBase, fetchFn: discordFake.fetchFn }),
    {
      applicationId: "1444000000000000001",
      scopes: ["identify"],
      user: { id: DISCORD_TEST_USER.id, username: "goldcobra", globalName: "GoldCobra", bot: false },
    },
  );
  assert.deepEqual(discordFake.requests, [
    { url: "https://discord.test/api/oauth2/@me", authorization: "Bearer player-token", signal: true },
  ]);

  const withoutIdentify = authorizationDiscord(200, {
    ...RECHARGED_AUTHORIZATION,
    scopes: ["guilds"],
    user: undefined,
  });
  const read = await readDiscordAuthorization("t", { apiBase: discord.apiBase, fetchFn: withoutIdentify.fetchFn });
  assert.equal(read?.user, null, "without identify Discord names no user");
  const bot = authorizationDiscord(200, { ...RECHARGED_AUTHORIZATION, user: { id: "1", bot: true } });
  assert.equal(
    (await readDiscordAuthorization("t", { apiBase: discord.apiBase, fetchFn: bot.fetchFn }))?.user?.bot,
    true,
  );
});

test("a token Discord refuses (401) is null; any other failure is DiscordUnavailableError, never a bad token", async () => {
  const refused = authorizationDiscord(401, { message: "401: Unauthorized", code: 0 });
  assert.equal(await readDiscordAuthorization("t", { apiBase: discord.apiBase, fetchFn: refused.fetchFn }), null);
  const unavailable: [string, typeof fetch][] = [
    ["400", authorizationDiscord(400, {}).fetchFn],
    ["403 (a block in front of Discord)", authorizationDiscord(403, { message: "blocked" }).fetchFn],
    ["404 (a wrong API base)", authorizationDiscord(404, {}).fetchFn],
    ["429", authorizationDiscord(429, { retry_after: 1 }).fetchFn],
    ["500", authorizationDiscord(500, {}).fetchFn],
    ["502", authorizationDiscord(502, {}).fetchFn],
    ["another shape", authorizationDiscord(200, { scopes: ["identify"] }).fetchFn],
    ["no JSON", () => Promise.resolve(new Response("<html>", { status: 200 }))],
    ["no answer", () => Promise.reject(new TypeError("fetch failed"))],
  ];
  for (const [name, fetchFn] of unavailable) {
    await assert.rejects(
      readDiscordAuthorization("t", { apiBase: discord.apiBase, fetchFn }),
      DiscordUnavailableError,
      name,
    );
  }
  await assert.rejects(
    readDiscordAuthorization("t", { apiBase: discord.apiBase, fetchFn: authorizationDiscord(503, {}).fetchFn }),
    (error: unknown) => error instanceof DiscordUnavailableError && error.status === 503,
    "the status goes to the log",
  );
  // A Discord that does not answer in time counts as one that cannot answer.
  const silent = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation timed out.", "TimeoutError"));
      });
    })) as typeof fetch;
  await assert.rejects(
    readDiscordAuthorization("t", { apiBase: discord.apiBase, fetchFn: silent, timeoutMs: 20 }),
    DiscordUnavailableError,
  );
});
