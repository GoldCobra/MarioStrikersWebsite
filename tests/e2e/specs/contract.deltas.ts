import type { ContractRecord } from "./contract.spec.ts";

// Intended API differences between the reference commit and the working tree.
// Each entry names the change and the phase that introduced it; the normalizer is applied to both sides.

// P2a (Fastify): errors gained a machine-readable code; the pre-existing codes stay compared.
const NEW_ERROR_CODES = new Set(["BAD_REQUEST", "NOT_FOUND", "INTERNAL", "FORBIDDEN", "UPSTREAM_UNAVAILABLE"]);
// P2a: the fixtures answer invalid ids with 400 like the live API always did (they answered 404).
const INVALID_ID_PATHS = new Set(["/api/players/abc/profile", "/api/players/0/profile", "/api/clubs/msbl/abc/profile"]);
// P2a: the login binds its OAuth state to the browser with this cookie (login CSRF protection).
const OAUTH_STATE_COOKIE = "msc_oauth_state=";

// P7: the season and Wiimmfi responses use snake_case keys like every other response (they had camelCase).
const SNAKE_CASED_PATHS = new Set(["/api/competitive-season/current", "/api/wiimmfi/msc-charged"]);

// Discord login: /api/auth/me also says whether the login is available (login_available), whether My Club
// is open for the member (my_club, docs/adr/0012), which player is the member's own (player_id, for their row
// in the leaderboards and the players list) and which clubs are theirs (club_ids, for the Striker Clubs list),
// and an account without a player profile, on the server or not (docs/adr/0017), gets one at login instead of
// the "not linked" answer of /api/profile/me.
const AUTH_ME_PATH = "/api/auth/me";
const UNLINKED_SAMPLE_ACCOUNT = "900000000000000002";

// Player titles: a profile names its player's selected title (player.title, player.title_style) and its
// game (player.title_game_code, since 2026-10-02).
const PLAYER_PROFILE_PATH = /^\/api\/players\/\d+\/profile$/;

// 2026-11-24 (docs/adr/0015): the player list holds the members of the Discord server only, by server name, with
// "(@username)" when two share one (rows: player_id, name, country, activity, is_active; since 2026-11-30 also games,
// the games each has played). Its body is new as a whole.
// The popup goes by the list's name: fixture players 18 and 24 share theirs.
const PLAYERS_LIST_PATH = "/api/players";
const SHARED_NAME_PROFILE_PATHS = new Set(["/api/players/18/profile", "/api/players/24/profile"]);
// 2026-12-19 (docs/adr/0015, amended): so do the ladders, where the same two go by another name than before.
const LEADERBOARD_PATH = /^\/api\/leaderboards\//i;
const SHARED_NAME_PLAYER_IDS = new Set<unknown>([18, 24]);

// 2026-12-04 (docs/adr/0016): the MSC 1v1 ladder changes with every Recharged RANKED match, so browsers ask for it each
// time (no-cache, answered 304 by its ETag) instead of keeping it for 30 s.
const LIVE_LEADERBOARD_PATH = /^\/api\/leaderboards\/msc\/elo1v1(\/top)?(\?|$)/i;
const LIVE_DATA_CACHE_CONTROL = "public, no-cache";
const PUBLIC_DATA_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=60";

// 2026-12-04: the rank and reward icons' cache tag (?v=, RANK_ICON_ASSET_VERSION) changes whenever an icon file does
// (the platinum icons' colour); tools/src/assets-lock.ts guards the tag, so it is not compared here.
const ICON_CACHE_TAG = /(\/assets\/(?:leaderboards\/rankicons|players\/rewardlevel)\/[^"?]+\.png)\?v=[^"&]+/g;

// 2026-12-12: /api/wiimmfi/msc-charged is gone with the MSC Wiimmfi page (the owner's decision), so the check no longer
// requests it; the reference still answers it.

function withoutIconCacheTag(value: unknown): unknown {
  if (typeof value === "string") return value.replace(ICON_CACHE_TAG, "$1?v=<tag>");
  if (Array.isArray(value)) return value.map(withoutIconCacheTag);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withoutIconCacheTag(entry)]));
}

function withoutPlayerName(profile: unknown): unknown {
  const player = (profile as { player?: unknown } | null)?.player;
  if (!player || typeof player !== "object") return profile;
  const rest = { ...(player as Record<string, unknown>) };
  delete rest.name;
  return { ...(profile as Record<string, unknown>), player: rest };
}

function withoutSharedNames(ladder: unknown): unknown {
  const rows = (ladder as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return ladder;
  return {
    ...(ladder as Record<string, unknown>),
    rows: (rows as Record<string, unknown>[]).map((row) =>
      SHARED_NAME_PLAYER_IDS.has(row.player_id) ? { ...row, display_name: "<name on the site>" } : row,
    ),
  };
}

// 2026-11-04: the MSC platform Dolphin became Recharged, and the fixtures' Dolphin codes with it.
function withRechargedPlatform(value: unknown): unknown {
  if (typeof value === "string")
    return value === "Dolphin" ? "Recharged" : value.replaceAll("(Dolphin)", "(Recharged)");
  if (Array.isArray(value)) return value.map(withRechargedPlatform);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withRechargedPlatform(entry)]));
}

// 2026-12-12 (docs/adr/0023): MSC friend codes are no longer kept; a profile's friend_codes holds the Switch code only.
function withoutMscFriendCodes(profile: unknown): unknown {
  const codes = (profile as { friend_codes?: unknown } | null)?.friend_codes;
  if (!codes || typeof codes !== "object") return profile;
  return { ...(profile as Record<string, unknown>), friend_codes: { switch: (codes as { switch?: unknown }).switch } };
}

function withoutPlayerTitle(profile: unknown): unknown {
  const player = (profile as { player?: unknown } | null)?.player;
  if (!player || typeof player !== "object") return profile;
  const rest = { ...(player as Record<string, unknown>) };
  delete rest.title;
  delete rest.title_style;
  delete rest.title_game_code;
  return { ...(profile as Record<string, unknown>), player: rest };
}

function snakeCaseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeCaseKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      snakeCaseKeys(entry),
    ]),
  );
}

function normalizeCookie(cookie: string): string {
  // P2a: fixture cookies now come from the production session code: same attributes, with an Expires on
  // clearing and in the production order.
  const [pair = "", ...attributes] = cookie.split("; ");
  const kept = attributes.filter((attribute) => attribute !== "Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  return [pair, ...kept.sort()].join("; ");
}

export function normalizeContract(record: ContractRecord): ContractRecord {
  const headers = { ...record.headers };
  // P2a: ETags are weak hashes from @fastify/etag instead of Express; only their presence is compared.
  if (headers.etag?.startsWith("W/")) headers.etag = "W/<hash>";
  // P2a: error responses are never cached.
  if (record.status >= 400 && headers["cache-control"] === "no-store") delete headers["cache-control"];
  if (LIVE_LEADERBOARD_PATH.test(record.path) && headers["cache-control"] === LIVE_DATA_CACHE_CONTROL) {
    headers["cache-control"] = PUBLIC_DATA_CACHE_CONTROL;
  }

  let body = withoutIconCacheTag(SNAKE_CASED_PATHS.has(record.path) ? snakeCaseKeys(record.body) : record.body);
  if (record.status >= 400 && body && typeof body === "object" && "code" in body) {
    const { code, ...rest } = body as Record<string, unknown>;
    if (typeof code === "string" && NEW_ERROR_CODES.has(code)) body = rest;
  }
  if (PLAYER_PROFILE_PATH.test(record.path)) body = withoutPlayerTitle(body);
  if (SHARED_NAME_PROFILE_PATHS.has(record.path)) body = withoutPlayerName(body);
  if (LEADERBOARD_PATH.test(record.path)) body = withoutSharedNames(body);
  if (record.path === PLAYERS_LIST_PATH && record.status === 200) body = "player list: members by server name";
  if (record.path === "/api/profile/me" && body && typeof body === "object" && "profile" in body) {
    body = { ...body, profile: withoutPlayerTitle(body.profile) };
  }
  if (PLAYER_PROFILE_PATH.test(record.path) || record.path === "/api/profile/me") body = withRechargedPlatform(body);
  if (PLAYER_PROFILE_PATH.test(record.path)) body = withoutMscFriendCodes(body);
  if (record.path === "/api/profile/me" && body && typeof body === "object" && "profile" in body) {
    body = { ...body, profile: withoutMscFriendCodes(body.profile) };
  }
  if (record.path === AUTH_ME_PATH && body && typeof body === "object") {
    const rest = { ...(body as Record<string, unknown>) };
    delete rest.login_available;
    delete rest.my_club;
    delete rest.player_id;
    delete rest.club_ids;
    body = rest;
  }

  const setCookie = record.setCookie
    ?.split("\n")
    .filter((cookie) => !cookie.startsWith(OAUTH_STATE_COOKIE))
    .map(normalizeCookie)
    .join("\n");

  let normalized: ContractRecord = { ...record, headers, body, setCookie: setCookie || undefined };
  if (INVALID_ID_PATHS.has(record.path)) {
    normalized = { ...normalized, status: 0, body: "invalid id (fixtures now answer 400 like the live API)" };
  }
  // P2a: a callback whose state does not match this browser's login redirects to /profile?auth=failed,
  // like every other failed login, instead of answering a plain-text 400.
  const rejectedState =
    record.path.startsWith("/api/auth/discord/callback") &&
    ((record.status === 400 && record.body === "Invalid OAuth state.") ||
      (record.status === 302 && record.location === "/profile?auth=failed"));
  if (rejectedState) {
    normalized = { ...normalized, status: 0, headers: {}, location: undefined, body: "rejected OAuth state" };
  }
  const account = (record.body as { account?: { id?: unknown } } | null)?.account;
  if (record.path === "/api/profile/me" && account?.id === UNLINKED_SAMPLE_ACCOUNT) {
    normalized = { ...normalized, status: 0, headers: {}, body: "unlinked sample account (gets a profile at login)" };
  }
  return normalized;
}
