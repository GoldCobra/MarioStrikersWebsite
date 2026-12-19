// The admin page's players (docs/adr/0017) as markup: a search by name, Discord id or player id, the players found
// (at most 20), and an admin's rename of one. A name has 3–24 characters; anything else is refused by the API, never
// cut, and the field says so and shows the refusal in place. Pure, so it is tested in Node; admin-page.ts sends the
// search (GET /api/admin/players) and the rename.

import { escapeHtml } from "@ms/shared/html";
import { PLAYER_NAME_RULE } from "@ms/shared/player-names";

export interface AdminPlayerRow {
  readonly player_id: number;
  readonly name: string;
  readonly discord_id: string;
}

/** GET /api/admin/players?query= */
export interface AdminPlayersResponse {
  readonly players: readonly AdminPlayerRow[];
}

/** What the section shows: the players found and one open rename, with the name as typed and its refusal. */
export interface AdminPlayersView {
  /** Whether a search has run, so an empty result says so. */
  readonly searched: boolean;
  readonly players: readonly AdminPlayerRow[];
  readonly form: { readonly playerId: number; readonly name: string; readonly error: string } | null;
}

const button = (action: string, label: string, playerId: number): string =>
  `<button class="profile-action-button my-club-line-button" type="button" data-admin-player="${action}" data-player-id="${String(playerId)}">${escapeHtml(label)}</button>`;

function playerLine(player: AdminPlayerRow, form: AdminPlayersView["form"]): string {
  const id = String(player.player_id);
  const facts = `ID ${id} · Discord ${player.discord_id}`;
  const open = form?.playerId === player.player_id ? form : null;
  let actions = button("rename", "Rename", player.player_id);
  let below = "";
  if (open) {
    const invalid = open.error ? ' aria-invalid="true"' : "";
    actions = [
      `<input class="profile-edit-text admin-player-input" type="text" data-admin-field="player-name" value="${escapeHtml(open.name)}" aria-label="New name of ${escapeHtml(player.name)}" aria-describedby="admin-player-rule-${id} admin-player-error-${id}"${invalid} autocomplete="off" spellcheck="false">`,
      button("rename-save", "Save", player.player_id),
      button("cancel", "Cancel", player.player_id),
    ].join(" ");
    below = [
      `<p class="profile-row-hint" id="admin-player-rule-${id}">${escapeHtml(PLAYER_NAME_RULE)}</p>`,
      `<p class="profile-edit-error" id="admin-player-error-${id}" role="alert"${open.error ? "" : " hidden"}>${escapeHtml(open.error)}</p>`,
    ].join("");
  }
  return `<li class="admin-player" data-player-row="${id}"><strong>${escapeHtml(player.name)}</strong> <span class="admin-player-facts">${escapeHtml(facts)}</span><span class="admin-player-actions">${actions}</span>${below}</li>`;
}

/** The players found alone: drawn again after a search or a rename, while the search keeps its field. */
export function adminPlayerListHtml(view: AdminPlayersView): string {
  if (!view.players.length) return view.searched ? "<p>No player matches this search.</p>" : "";
  return `<ul class="admin-players">${view.players.map((player) => playerLine(player, view.form)).join("")}</ul>`;
}

export function adminPlayersHtml(view: AdminPlayersView): string {
  return [
    "<h3>Players</h3>",
    `<p>Find a player by name, Discord id or player id and rename them (on a request made by hand). A name has ${escapeHtml(PLAYER_NAME_RULE)}; anything else is refused, never cut. Only the current name changes, history keeps the old one, and every rename is logged. A player on the Discord server goes by their server name on every page: change their nickname there instead.</p>`,
    '<form class="admin-player-search" data-admin-player-search><input class="profile-edit-text my-club-search" type="search" data-admin-field="player-search" placeholder="Search by name, Discord id or player id" aria-label="Search players" autocomplete="off" spellcheck="false"> <button class="profile-action-button my-club-line-button" type="submit">Search</button></form>',
    '<p class="admin-player-status" data-admin-player-status role="status"></p>',
    `<div data-admin-player-list>${adminPlayerListHtml(view)}</div>`,
  ].join("");
}
