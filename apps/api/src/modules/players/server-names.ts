// Players by the name they carry on the Mario Strikers Discord server (docs/adr/0015). The player list shows every
// profile whose Discord account is on the server now, and nobody else: the profile of someone who left stays in the
// database and keeps its own pages. The Discord id is the key (dbo.Player.DiscordID, unique); the name is the
// server's: the nickname, else the global display name, else the username, without the club tags Robotic Nightmare
// puts in front ("[KFC] Virt" -> "Virt"). Players who share a name get their Discord username after it
// ("Spiky (@spiky123)"); usernames are unique on Discord. Every other page calls a player by the list's name too
// (SiteName), so one player never goes by two names.

import { normalizeText } from "@ms/shared/text";
import type { PlayerProfile } from "./mappers.ts";

/** A member's names as the server's member list has them (integrations/discord/guild-members.ts). */
export interface MemberNames {
  readonly username: string;
  readonly globalName: string;
  /** The server nickname; "" without one. */
  readonly nick: string;
}

/**
 * A game a player has played, as the list shows its ball: "season" with a completed rated match in the active
 * competitive season, else "earlier". A game never played is not listed.
 */
export type PlayedGame = "season" | "earlier";

/** The games a player has played, by game code. */
export type PlayerGames = Readonly<Partial<Record<"msbl" | "msc" | "sms", PlayedGame>>>;

/** A profile as the player list reads it. */
export interface ListProfile {
  readonly playerId: number;
  /** dbo.Player.DiscordID: plain digits, one profile per account. */
  readonly discordId: string;
  /** The flag code (normalizeCountryCode), "" without one. */
  readonly country: string;
  /** Player.Activity as an ISO string; null without one. */
  readonly activity: string | null;
  readonly isActive: boolean;
  readonly games: PlayerGames;
}

/** One player of GET /api/players. */
export interface PlayerListRow {
  readonly player_id: number;
  /** The server name, with " (@username)" when another listed player has the same one. */
  readonly name: string;
  readonly country: string;
  readonly activity: string | null;
  readonly is_active: boolean;
  /** The games the player has played: the balls of their row. */
  readonly games: PlayerGames;
}

/** The club tags, each once (any case), longest first, so that a longer tag wins over a shorter one. */
export function clubTagList(tags: readonly unknown[]): string[] {
  const byUpper = new Map<string, string>();
  for (const tag of tags) {
    const text = normalizeText(tag);
    if (text && !byUpper.has(text.toUpperCase())) byUpper.set(text.toUpperCase(), text);
  }
  return [...byUpper.values()].sort((a, b) => b.length - a.length);
}

/**
 * The name without the club tags in front of it ("[KFC] Virt" -> "Virt", doubled ones too). A tag is recognized by
 * the club tags themselves, never by its shape: older clubs have tags like "]IB[" or "H.O.F", and a bracket the
 * member writes ("[TTV] Name") stays. The same rule as the bot's (robotic_nightmare clubTagNickname.js).
 */
export function withoutClubTags(name: string, tags: readonly string[]): string {
  let rest = name.trim();
  for (;;) {
    const tag = tags.find((candidate) => {
      const bracketed = `[${candidate}]`;
      return rest.slice(0, bracketed.length).toUpperCase() === bracketed.toUpperCase();
    });
    if (tag === undefined) return rest;
    rest = rest.slice(tag.length + 2).trim();
  }
}

/** The member's name on the server: the nickname, else the global display name, else the username, without tags. */
export function serverName(member: MemberNames, tags: readonly string[]): string {
  for (const name of [member.nick, member.globalName, member.username]) {
    const shown = withoutClubTags(normalizeText(name), tags);
    if (shown) return shown;
  }
  return "";
}

const nameKey = (name: string): string => name.toLowerCase();

/**
 * The player list: every profile whose Discord account is on the server, by server name. Players who share a name
 * (in any case) are told apart by their username. Sorted by name, then player id.
 */
export function buildPlayerList(
  profiles: readonly ListProfile[],
  members: ReadonlyMap<string, MemberNames>,
  tags: readonly string[],
): PlayerListRow[] {
  const listed: { profile: ListProfile; member: MemberNames; name: string }[] = [];
  for (const profile of profiles) {
    const member = members.get(profile.discordId);
    const name = member ? serverName(member, tags) : "";
    if (member && name) listed.push({ profile, member, name });
  }
  const counts = new Map<string, number>();
  for (const { name } of listed) counts.set(nameKey(name), (counts.get(nameKey(name)) ?? 0) + 1);
  return listed
    .map(({ profile, member, name }): PlayerListRow => {
      const shared = (counts.get(nameKey(name)) ?? 0) > 1 && member.username;
      return {
        player_id: profile.playerId,
        name: shared ? `${name} (@${member.username})` : name,
        country: profile.country,
        activity: profile.activity,
        is_active: profile.isActive,
        games: profile.games,
      };
    })
    .sort((a, b) => {
      const left = nameKey(a.name);
      const right = nameKey(b.name);
      if (left !== right) return left < right ? -1 : 1;
      return a.player_id - b.player_id;
    });
}

/**
 * What the site calls a player, on every page: the name in the player list; a player who is not listed (not on the
 * server) keeps the stored one.
 */
export type SiteName = (playerId: number | null, storedName: string) => string;

/** The names in the player list (payload of GET /api/players), by player id. */
function listedNames(payload: unknown): ReadonlyMap<number, string> {
  const rows = (payload as { rows?: unknown } | null)?.rows;
  const names = new Map<number, string>();
  for (const row of Array.isArray(rows) ? (rows as { player_id?: unknown; name?: unknown }[]) : []) {
    const name = normalizeText(row.name);
    if (typeof row.player_id === "number" && name) names.set(row.player_id, name);
  }
  return names;
}

/**
 * The site's names, from the player list as `readList` has it in memory at that moment (null before its first read):
 * every page changes with the list, and nobody waits for it or for Discord.
 */
export function createSiteName(readList: () => unknown): SiteName {
  let list: unknown = null;
  let names = listedNames(list);
  return (playerId, storedName) => {
    const current = readList();
    if (current !== list) {
      list = current;
      names = listedNames(current);
    }
    return (playerId === null ? undefined : names.get(playerId)) ?? storedName;
  };
}

/** A profile under its player's name on the site. */
export function withSiteName(profile: PlayerProfile, siteName: SiteName): PlayerProfile {
  return { ...profile, player: { ...profile.player, name: siteName(profile.player.id, profile.player.name) } };
}
