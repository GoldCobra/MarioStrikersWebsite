// Markup of a leaderboard row (styles/leaderboards.css): the game's box and rank field, the row's own parts
// (rank or image, a button or link over the whole row, name, points) and the selection brackets. The
// leaderboards, the players list, the events list and the Hot Series placements draw their rows with it.

import { escapeHtml } from "@ms/shared/html";
import { ownPlayerId } from "../../lib/auth.ts";

/** One row: an <article> with the given classes, its parts between the box and the selection brackets. */
export function rowMarkup(className: string, parts: string): string {
  return [
    `<article class="${className}" role="listitem">`,
    '<span class="lb-row-box" aria-hidden="true"></span>',
    '<span class="lb-rank-field" aria-hidden="true"></span>',
    parts,
    '<span class="lb-select" aria-hidden="true"><span></span></span>',
    "</article>",
  ].join("");
}

/** The classes of a row at this place: places 1-3 get the game's badge. */
export function rankedRowClass(rank: number): string {
  return rank >= 1 && rank <= 3 ? `lb-row lb-row-rank-${String(rank)}` : "lb-row";
}

/** Places 1-3 show the game's badge, its digit included; their rank stays there for screen readers. */
export function rankMarkup(rank: number): string {
  if (rank > 3) return `<span class="lb-rank">${escapeHtml(rank)}</span>`;
  return `<span class="lb-badge" aria-hidden="true"></span><span class="lb-rank visually-hidden">${escapeHtml(rank)}</span>`;
}

const profileLabel = (name: string): string => `Open profile for ${name}`;

/** The button over a whole row that opens the player's profile. */
export function profileButtonMarkup(playerId: number, escapedName: string): string {
  return `<button type="button" class="lb-row-action lb-player-trigger" data-player-id="${String(playerId)}" aria-haspopup="dialog" aria-controls="player-profile-popup" aria-label="${profileLabel(escapedName)}"></button>`;
}

/** Writes the players' names into the rows that open their profiles; a player without one in `names` keeps the row's. */
export function namePlayers(list: ParentNode, names: ReadonlyMap<number, string>): void {
  for (const button of list.querySelectorAll<HTMLElement>(".lb-player-trigger[data-player-id]")) {
    const name = names.get(Number(button.dataset.playerId));
    const shown = button.closest(".lb-row")?.querySelector(".lb-player");
    if (!name || !shown) continue;
    button.setAttribute("aria-label", profileLabel(name));
    shown.textContent = name;
  }
}

/** Gives the row of this player (the one whose button opens their profile) the game's own-rank look. */
export function markOwnRow(list: ParentNode, playerId: number | null): void {
  if (!playerId) return;
  list
    .querySelector(`.lb-row-action[data-player-id="${String(playerId)}"]`)
    ?.closest(".lb-row")
    ?.classList.add("lb-row-me");
}

/**
 * Marks the signed-in visitor's own row among the rows the list shows once the sign-in state is known; the rows never
 * wait for it.
 */
export function markOwnRowWhenKnown(list: ParentNode): void {
  void ownPlayerId().then((playerId) => {
    markOwnRow(list, playerId);
  });
}
