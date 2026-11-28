// The Recharged login (docs/adr/0016, docs/adr/0017), without network or database code: the Recharged WFC server
// logs its players in with its own Discord application and sends us a player's access token; Discord tells us
// which application the token was issued to and whose it is (auth/discord-oauth.ts), and that Discord account gets
// its one profile, found or created by dbo.EnsurePlayer. Only a token Discord confirms for one of
// RECHARGED_DISCORD_CLIENT_IDS counts, so neither a key alone nor a bare Discord id can create a profile.

import type { DiscordAuthorization } from "../auth/discord-oauth.ts";
import type { PlayerSource } from "../profile/service.ts";
import type { KeyEnvironment } from "./keys.ts";
import { DISCORD_ID } from "./service.ts";

/**
 * An OAuth 2.0 bearer token as RFC 6750 writes it (b64token: token characters, then "=" padding only), at most
 * MAX_ACCESS_TOKEN_LENGTH characters in all: anything else never reaches Discord, so the token cannot carry a line
 * break or a second header.
 */
export const ACCESS_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
export const MAX_ACCESS_TOKEN_LENGTH = 512;

const CLIENT_ID = /^\d{15,20}$/;

/** RECHARGED_DISCORD_CLIENT_IDS: the client ids of Recharged's Discord applications, and what is wrong with them. */
export function parseDiscordClientIds(entries: readonly string[]): { ids: string[]; problems: string[] } {
  const ids: string[] = [];
  const problems: string[] = [];
  entries.forEach((entry, index) => {
    const id = entry.trim();
    if (!CLIENT_ID.test(id)) problems.push(`entry ${String(index + 1)} is not a Discord client id (15 to 20 digits)`);
    else if (ids.includes(id)) problems.push(`entry ${String(index + 1)} repeats a client id`);
    else ids.push(id);
  });
  return { ids, problems };
}

/** The access token of a login request ({ "discord_access_token": "…" }); null when it is missing or malformed. */
export function accessTokenOf(body: unknown): string | null {
  const token = (body as { discord_access_token?: unknown } | null)?.discord_access_token;
  return typeof token === "string" && token.length <= MAX_ACCESS_TOKEN_LENGTH && ACCESS_TOKEN.test(token)
    ? token
    : null;
}

export interface LoginUser {
  readonly id: string;
  readonly username: string;
  readonly globalName: string;
}

export type LoginVerdict =
  | { readonly ok: true; readonly user: LoginUser }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code: "INVALID_DISCORD_TOKEN" | "WRONG_DISCORD_APPLICATION";
      readonly message: string;
    };

const refuse = (
  status: 401 | 403,
  code: "INVALID_DISCORD_TOKEN" | "WRONG_DISCORD_APPLICATION",
  message: string,
): LoginVerdict => ({ ok: false, status, code, message });

/**
 * Whether Discord's answer about a token (null: refused) is a login of a Recharged player: issued to one of
 * `clientIds`, with the identify scope, by a user (not a bot) with a valid id.
 */
export function checkAuthorization(
  authorization: DiscordAuthorization | null,
  clientIds: readonly string[],
): LoginVerdict {
  if (!authorization) return refuse(401, "INVALID_DISCORD_TOKEN", "Discord does not accept this access token.");
  if (!clientIds.includes(authorization.applicationId)) {
    return refuse(403, "WRONG_DISCORD_APPLICATION", "The access token was issued to another Discord application.");
  }
  const { user } = authorization;
  if (!authorization.scopes.includes("identify") || !user) {
    return refuse(401, "INVALID_DISCORD_TOKEN", "The access token must carry the identify scope.");
  }
  if (!DISCORD_ID.test(user.id) || user.bot) {
    return refuse(401, "INVALID_DISCORD_TOKEN", "The access token does not belong to a Discord user.");
  }
  return { ok: true, user: { id: user.id, username: user.username, globalName: user.globalName } };
}

/** dbo.EnsurePlayer's source for a login with this key: a test key's logins stay recognisable in dbo.CommandLog. */
export function loginSource(environment: KeyEnvironment): PlayerSource {
  return environment === "live" ? "recharged-login" : "recharged-login-test";
}
