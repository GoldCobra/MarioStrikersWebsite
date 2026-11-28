// Discord OAuth2: the authorize URL, the code exchange, the user and, for a member of the server, the server
// nickname and roles. Every Discord account may log in (docs/adr/0017); one that is not on the server has neither.
// Login needs scopes "identify" and "guilds.members.read"; every call is bounded by a timeout. Another application's
// login (the Recharged WFC server, docs/adr/0016) is verified by asking Discord about its user's access token.

import { normalizeText } from "@ms/shared/text";
import type { DiscordConfig } from "../../config.ts";
import { toRoleIds } from "../../integrations/discord/members.ts";
import { discordApiUrl } from "../../integrations/discord/rest.ts";
import type { DiscordUser } from "./session.ts";

const DISCORD_OAUTH_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const DISCORD_OAUTH_SCOPES = ["identify", "guilds.members.read"];
const DISCORD_TIMEOUT_MS = 10_000;

export interface DiscordLogin {
  readonly user: DiscordUser;
  /** The member's nickname on the server at login; "" without one, and for an account that is not on the server. */
  readonly nick: string;
  /** The member's role ids on the server at login (the admin guard checks them again live); none off the server. */
  readonly roles: readonly string[];
}

export interface DiscordOAuthClient {
  authorizeUrl(state: string): string;
  /** The Discord user of an authorization code, with the nickname and roles a member has on the server. */
  completeLogin(code: string): Promise<DiscordLogin>;
}

export function createDiscordOAuthClient(discord: DiscordConfig, fetchFn: typeof fetch = fetch): DiscordOAuthClient {
  const request = (path: string, init: RequestInit): Promise<Response> =>
    fetchFn(discordApiUrl(path, discord.apiBase), { ...init, signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS) });
  const bearer = (token: string): Record<string, string> => ({
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  });

  return {
    authorizeUrl(state) {
      const url = new URL(DISCORD_OAUTH_AUTHORIZE_URL);
      url.searchParams.set("client_id", discord.clientId);
      url.searchParams.set("redirect_uri", discord.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", DISCORD_OAUTH_SCOPES.join(" "));
      url.searchParams.set("state", state);
      return url.href;
    },

    async completeLogin(code) {
      const body = new URLSearchParams({
        client_id: discord.clientId,
        client_secret: discord.clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: discord.redirectUri,
      });
      const tokenResponse = await request("/oauth2/token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!tokenResponse.ok) throw new Error("Discord token exchange failed.");
      const token = (await tokenResponse.json()) as { access_token?: string } | null;
      if (!token?.access_token) throw new Error("Discord token exchange returned no access token.");

      const [userResponse, memberResponse] = await Promise.all([
        request("/users/@me", { headers: bearer(token.access_token) }),
        request(`/users/@me/guilds/${encodeURIComponent(discord.guildId)}/member`, {
          headers: bearer(token.access_token),
        }),
      ]);
      if (!userResponse.ok) throw new Error("Discord user request failed.");
      const user = (await userResponse.json()) as DiscordUser | null;
      if (!user?.id) throw new Error("Discord user request returned no user id.");
      // Not on the server (403 or 404): the login goes on without a nickname and roles.
      if (memberResponse.status === 403 || memberResponse.status === 404) return { user, nick: "", roles: [] };
      if (!memberResponse.ok) throw new Error("Discord guild member request failed.");
      const member = (await memberResponse.json().catch(() => null)) as { nick?: unknown; roles?: unknown } | null;
      return { user, nick: normalizeText(member?.nick), roles: toRoleIds(member?.roles) };
    },
  };
}

/** The answer of Discord's GET /oauth2/@me: who issued the access token, and to whom. */
export interface DiscordAuthorization {
  /** The application (OAuth2 client) the token was issued to. */
  readonly applicationId: string;
  readonly scopes: readonly string[];
  /** The user who authorized the application; only with the identify scope. */
  readonly user: {
    readonly id: string;
    readonly username: string;
    readonly globalName: string;
    readonly bot: boolean;
  } | null;
}

/**
 * Discord could not be asked: no answer in time, or any answer but 200 and 401 (429, a server error, a block, a wrong
 * API base) or a 200 of another shape. `status` is Discord's (0 without an answer), for the log; never the token.
 */
export class DiscordUnavailableError extends Error {
  readonly status: number;

  constructor(status = 0) {
    super(`Discord could not be asked about the access token (status ${String(status)}).`);
    this.name = "DiscordUnavailableError";
    this.status = status;
  }
}

export interface DiscordAuthorizationOptions {
  readonly apiBase: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * Discord's own view of a user's access token (GET /oauth2/@me): the application it was issued to, its scopes and,
 * with identify, the user. Null when Discord refuses the token with 401 (invalid, expired or revoked);
 * DiscordUnavailableError for any other failure, so an outage is never mistaken for a bad token. The token goes to
 * Discord only, as the request's Bearer credential, and is never kept.
 */
export async function readDiscordAuthorization(
  accessToken: string,
  options: DiscordAuthorizationOptions,
): Promise<DiscordAuthorization | null> {
  let response: Response;
  try {
    response = await (options.fetchFn ?? fetch)(discordApiUrl("/oauth2/@me", options.apiBase), {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? DISCORD_TIMEOUT_MS),
    });
  } catch {
    throw new DiscordUnavailableError();
  }
  const body = (await response.json().catch(() => null)) as {
    application?: { id?: unknown };
    scopes?: unknown;
    user?: { id?: unknown; username?: unknown; global_name?: unknown; bot?: unknown } | null;
  } | null;
  if (response.status === 401) return null;
  if (response.status !== 200) throw new DiscordUnavailableError(response.status);
  const applicationId = normalizeText(body?.application?.id);
  if (!applicationId || !Array.isArray(body?.scopes)) throw new DiscordUnavailableError(response.status);
  const scopes = (body.scopes as unknown[]).filter((scope): scope is string => typeof scope === "string");
  const user = body.user;
  return {
    applicationId,
    scopes,
    user: user
      ? {
          id: normalizeText(user.id),
          username: normalizeText(user.username),
          globalName: normalizeText(user.global_name),
          bot: user.bot === true,
        }
      : null,
  };
}
