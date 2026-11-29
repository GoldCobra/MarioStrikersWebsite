// The community tournaments page: current events from /api/events/community, each linking to its
// Discord channel.

import { escapeHtml } from "@ms/shared/html";
import { toText } from "@ms/shared/text";
import { fetchJson } from "../../lib/api.ts";
import { rowMarkup } from "../leaderboards/row.ts";

interface CommunityEvent {
  readonly display_name?: unknown;
  readonly name?: unknown;
  readonly url?: unknown;
  readonly image_url?: unknown;
}

/** A row of the list: the game's ball where the rank stands, the event's name; the row links to its channel. */
function rowHtml(event: CommunityEvent | null | undefined): string {
  const url = toText(event?.url).trim();
  if (!url) return "";
  const name = escapeHtml(toText(event?.display_name || event?.name).trim() || "EVENT");
  const imageUrl = toText(event?.image_url).trim();
  const ball = imageUrl
    ? `<span class="lb-rank-slot"><img class="events-game-ball" src="${escapeHtml(imageUrl)}" alt="" aria-hidden="true" data-on-error="remove"></span>`
    : "";
  return rowMarkup(
    "lb-row players-row events-row",
    [
      `<a class="lb-row-action events-row-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" aria-label="Open Discord channel for ${name}">${ball}</a>`,
      `<span class="lb-player" aria-hidden="true">${name}</span>`,
    ].join(""),
  );
}

export async function initEventsList(mount: HTMLElement): Promise<void> {
  mount.innerHTML = '<p class="events-note loading-note">Loading...</p>';
  try {
    const payload = await fetchJson<{ rows?: unknown } | null>("/api/events/community");
    const events = Array.isArray(payload?.rows) ? (payload.rows as CommunityEvent[]) : [];
    if (!events.length) {
      mount.innerHTML = '<p class="events-note">No events are currently listed.</p>';
      return;
    }
    mount.innerHTML = [
      '<section class="leaderboard-block players-list-block events-list-block">',
      '<section class="leaderboard-list players-list events-list" role="list" aria-label="Current tournaments">',
      events.map(rowHtml).join(""),
      "</section>",
      "</section>",
    ].join("");
  } catch {
    mount.innerHTML = '<p class="events-note events-note-error">Events could not be loaded.</p>';
  }
}
