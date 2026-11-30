// Player list and profiles from the database; the list's players and names from the server's member list.

import { normalizeCountryCode } from "@ms/shared/countries";
import type { Queries } from "../../db/database.ts";
import { HttpError } from "../../http/errors.ts";
import type { GuildMemberSnapshot } from "../../integrations/discord/guild-members.ts";
import { isActivityActive, toActivityIso } from "../../lib/dates.ts";
import { normalizeDiscordId } from "../../lib/discord-id.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { buildPlayerProfileFromRecordsets, type PlayerProfile } from "./mappers.ts";
import {
  fetchPlayerIdByDiscordId,
  fetchPlayerListSource,
  fetchPlayerProfileRecordsets,
  type PlayerGameRecord,
} from "./repository.ts";
import { buildPlayerList, clubTagList, type PlayedGame, type PlayerGames, type PlayerListRow } from "./server-names.ts";

/** The title catalog (titles/repository.ts, cached); without one, profiles show no title. */
export type TitleCatalogSource = () => Promise<readonly CatalogTitle[]>;

const NO_TITLES: TitleCatalogSource = () => Promise.resolve([]);

// GameType in the database: 1 = MSC, 2 = SMS, 3 = MSBL.
const GAME_BY_TYPE: Readonly<Record<number, keyof PlayerGames>> = { 1: "msc", 2: "sms", 3: "msbl" };

/** The games each player has played (fetchPlayerListSource), by player id; "season" wins over "earlier". */
export function gamesByPlayer(rows: readonly PlayerGameRecord[]): Map<number, PlayerGames> {
  const byPlayer = new Map<number, Partial<Record<keyof PlayerGames, PlayedGame>>>();
  for (const row of rows) {
    const game = GAME_BY_TYPE[row.game_type];
    if (!game) continue;
    const games = byPlayer.get(row.player_id) ?? {};
    if (games[game] !== "season") games[game] = row.this_season ? "season" : "earlier";
    byPlayer.set(row.player_id, games);
  }
  return byPlayer;
}

/**
 * The player list (docs/adr/0015): every profile whose Discord account is on the server now, by server name, with
 * the games each has played. It is never built without the member list: a list that cannot tell who is on the
 * server would show those who left.
 */
export async function getPlayersList(
  db: Queries,
  memberList: { get(): Promise<GuildMemberSnapshot | null> },
  options: { now?: Date; activityWindowDays?: number } = {},
): Promise<PlayerListRow[]> {
  const [source, snapshot] = await Promise.all([fetchPlayerListSource(db), memberList.get()]);
  if (!snapshot) {
    throw new HttpError(503, "UPSTREAM_UNAVAILABLE", "The player list is not available right now.");
  }
  const games = gamesByPlayer(source.games);
  const profiles = source.profiles.map((row) => ({
    playerId: row.player_id,
    // All ids are plain digits today; a mention form ("<@!id>") a bot might write still finds its member.
    discordId: normalizeDiscordId(row.discord_id),
    country: normalizeCountryCode(row.country),
    activity: toActivityIso(row.activity),
    isActive: isActivityActive(row.activity, options.now, options.activityWindowDays),
    games: games.get(row.player_id) ?? {},
  }));
  return buildPlayerList(profiles, snapshot.members, clubTagList(source.clubTags));
}

async function loadProfile(db: Queries, playerId: number, titles: TitleCatalogSource): Promise<PlayerProfile | null> {
  const catalog = await titles();
  return buildPlayerProfileFromRecordsets(await fetchPlayerProfileRecordsets(db, playerId), catalog);
}

/** The profile of a player id (already validated as a positive integer); null when there is none. */
export function getPlayerProfile(
  db: Queries,
  playerId: number,
  titles: TitleCatalogSource = NO_TITLES,
): Promise<PlayerProfile | null> {
  return loadProfile(db, playerId, titles);
}

/**
 * The id of the player of a Discord account (one exact lookup, docs/adr/0017); null when the account has no profile.
 */
export async function findPlayerIdByDiscordId(db: Queries, discordIdRaw: unknown): Promise<number | null> {
  const discordId = normalizeDiscordId(discordIdRaw);
  if (!discordId) throw new HttpError(400, "BAD_REQUEST", "Invalid Discord user id.");
  return fetchPlayerIdByDiscordId(db, discordId);
}

/** The profile of a Discord account; null when the account has no profile. */
export async function getPlayerProfileByDiscordId(
  db: Queries,
  discordIdRaw: unknown,
  titles: TitleCatalogSource = NO_TITLES,
): Promise<PlayerProfile | null> {
  const playerId = await findPlayerIdByDiscordId(db, discordIdRaw);
  if (playerId === null) return null;
  const profile = await loadProfile(db, playerId, titles);
  if (!profile) throw new HttpError(404, "NOT_FOUND", "Player not found.");
  return profile;
}
