// The players page: every player on the Discord server, by server name (docs/adr/0015), active ones first, then by
// name. A player's row opens the profile popup; the signed-in visitor's own row has the game's own-rank look.

import { toPositiveInt, toText } from "@ms/shared/text";
import { escapeHtml } from "@ms/shared/html";
import { fetchJson } from "../../lib/api.ts";
import { flagTitleAttribute, flagUrl, normalizeCountryCode } from "../../lib/countries.ts";
import { markOwnRowWhenKnown, rowMarkup } from "../leaderboards/row.ts";

interface PlayerRow {
  readonly player_id?: unknown;
  /** The server name; "Name (@username)" when two players share it. */
  readonly name?: unknown;
  readonly country?: unknown;
  readonly is_active?: unknown;
}

function isActive(row: PlayerRow | null | undefined): boolean {
  return row?.is_active === true;
}

function sortName(row: PlayerRow | null | undefined): string {
  return toText(row?.name).trim().toLowerCase();
}

function comparePlayers(a: PlayerRow, b: PlayerRow): number {
  const activeDiff = Number(isActive(b)) - Number(isActive(a));
  if (activeDiff !== 0) return activeDiff;
  const nameA = sortName(a);
  const nameB = sortName(b);
  if (nameA !== nameB) return nameA < nameB ? -1 : 1;
  return (toPositiveInt(a.player_id) ?? 0) - (toPositiveInt(b.player_id) ?? 0);
}

/** A row of the list: the flag where the rank stands, the name; with a profile one button opens it. */
function rowHtml(row: PlayerRow): string {
  const name = escapeHtml(toText(row.name).trim() || "-");
  const playerId = toPositiveInt(row.player_id);
  const countryCode = normalizeCountryCode(row.country);
  const flag = countryCode
    ? `<span class="lb-rank-slot"><img class="players-flag" src="${escapeHtml(flagUrl(countryCode))}" alt="" aria-hidden="true"${flagTitleAttribute(countryCode)} loading="lazy" data-on-error="remove"></span>`
    : "";
  // The flag sits in the button, so it opens the profile too and still shows its country on hover.
  const parts = playerId
    ? `<button type="button" class="lb-row-action players-name-trigger" data-player-id="${playerId}" aria-haspopup="dialog" aria-controls="player-profile-popup" aria-label="Open profile for ${name}">${flag}</button><span class="lb-player" aria-hidden="true">${name}</span>`
    : `${flag}<span class="lb-player">${name}</span>`;
  return rowMarkup(isActive(row) ? "lb-row players-row" : "lb-row players-row is-inactive", parts);
}

export async function initPlayersList(mount: HTMLElement): Promise<void> {
  mount.innerHTML = '<p class="players-note loading-note">Loading...</p>';
  try {
    const payload = await fetchJson<{ rows?: unknown } | null>("/api/players");
    const rows = (Array.isArray(payload?.rows) ? (payload.rows as PlayerRow[]) : []).slice().sort(comparePlayers);
    if (!rows.length) {
      mount.innerHTML = '<p class="players-note">No players available.</p>';
      return;
    }
    mount.innerHTML = [
      '<section class="leaderboard-block players-list-block">',
      '<section class="leaderboard-list players-list" role="list" aria-label="Players list">',
      rows.map(rowHtml).join(""),
      "</section>",
      "</section>",
    ].join("");
    markOwnRowWhenKnown(mount);
  } catch {
    mount.innerHTML = '<p class="players-note players-note-error">Failed to load players.</p>';
  }
}
