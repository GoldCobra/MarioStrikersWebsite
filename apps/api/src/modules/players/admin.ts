// The Admin Panel's players (docs/adr/0011, docs/adr/0017): finding a player by name, Discord id or player id, and
// renaming one. A name follows packages/shared/src/player-names.ts: 3 to 24 characters, refused otherwise, never cut.
// A rename changes dbo.Player.Name only, what the website, the leaderboards and new records show from now on; history
// keeps the old name (owner, 2026-11-14). The admin route checks the admin and writes the audit row
// (modules/admin/routes.ts); the SQL is in repository.ts, so this file loads no database code (fixture mode).

import { checkPlayerName, type PlayerNameErrorCode } from "@ms/shared/player-names";
import { normalizeText } from "@ms/shared/text";

/** At most this many players answer a search. */
export const ADMIN_PLAYER_SEARCH_LIMIT = 20;

/** The largest dbo.Player.ID (INT): a larger id names no player. */
export const MAX_PLAYER_ID = 2_147_483_647;

export interface AdminPlayer {
  readonly playerId: number;
  readonly name: string;
  readonly discordId: string;
}

/** Where the Admin Panel's players are kept: the database (repository.ts) or the memory of the fixtures. */
export interface PlayerAdminStore {
  /**
   * Up to `limit` players whose name contains `text` (any case), whose Discord id is `text`, or whose id is `playerId`;
   * an exact id match first, then by name.
   */
  search(text: string, playerId: number | null, limit: number): Promise<AdminPlayer[]>;
  /**
   * One transaction: the player under an update lock, then the new name and a dbo.CommandLog row
   * (WebsiteAdminPlayerRename), unless the name is the same already. Null when there is no such player.
   */
  rename(playerId: number, name: string): Promise<{ readonly before: AdminPlayer; readonly changed: boolean } | null>;
}

export type RenameOutcome =
  | {
      readonly kind: "renamed";
      readonly player: AdminPlayer;
      readonly previousName: string;
      /** False when the player had this name already: nothing was written. */
      readonly changed: boolean;
    }
  | { readonly kind: "invalid"; readonly code: PlayerNameErrorCode; readonly message: string }
  | { readonly kind: "not_found" };

export interface PlayerAdmin {
  search(query: unknown): Promise<AdminPlayer[]>;
  rename(playerId: number, name: unknown): Promise<RenameOutcome>;
}

export interface PlayerAdminOptions {
  readonly store: PlayerAdminStore;
  /** Runs after a rename, e.g. to refresh the cached leaderboards. */
  readonly onChange?: () => void;
}

/** A player of the Admin Panel in the API's snake_case. */
export function toAdminPlayerResponse(player: AdminPlayer): Record<string, unknown> {
  return { player_id: player.playerId, name: player.name, discord_id: player.discordId };
}

export function createPlayerAdmin({ store, onChange }: PlayerAdminOptions): PlayerAdmin {
  return {
    async search(query) {
      const text = normalizeText(query).slice(0, 100);
      if (!text) return [];
      const id = /^\d{1,10}$/.test(text) ? Number(text) : 0;
      return store.search(text, id > 0 && id <= MAX_PLAYER_ID ? id : null, ADMIN_PLAYER_SEARCH_LIMIT);
    },

    async rename(playerId, name) {
      const checked = checkPlayerName(name);
      if (!checked.ok) return { kind: "invalid", code: checked.code, message: checked.message };
      const result = await store.rename(playerId, checked.name);
      if (!result) return { kind: "not_found" };
      if (result.changed) onChange?.();
      return {
        kind: "renamed",
        player: { ...result.before, name: checked.name },
        previousName: result.before.name,
        changed: result.changed,
      };
    },
  };
}
