// The MSBL clubs page: clubs with members, active ones first, then by size and name. Each club is a row of the players
// list's kind (features/leaderboards/row.ts) in the shape of the game's club ranking (styles/clubs.css): the logo box
// at the left end, the name above, tag, join condition, regions and members below. A row's button opens the club
// popup; a signed-in visitor's own club shows in the game's "MyClub" colours.

import { toPositiveInt, toText } from "@ms/shared/text";
import { escapeHtml } from "@ms/shared/html";
import { fetchJson } from "../../lib/api.ts";
import { ownClubIds } from "../../lib/auth.ts";
import { rowMarkup } from "../leaderboards/row.ts";
import {
  NO_CLUB_LOGO_URL,
  clubRegions,
  isClubActive,
  logoUrl,
  statusClass,
  statusHtml,
  type Club,
} from "./club-data.ts";
import { openClubPopup } from "./club-popup.ts";

const ACTIVE_MEMBERS_ICON_URL = "../assets/clubs/members.png";
const INACTIVE_MEMBERS_ICON_URL = "../assets/clubs/inactive-members.png";

/** The club's logo inside the logo box, or the faint stand-in for a club without one. */
function logoHtml(club: Club, label: string): string {
  const url = logoUrl(club);
  const image = url
    ? `<img class="msbl-club-logo-img" src="${escapeHtml(url)}" alt="${escapeHtml(label)} club logo" loading="lazy" referrerpolicy="no-referrer" data-fallback-src="${NO_CLUB_LOGO_URL}" data-fallback-alt="" data-fallback-class="msbl-club-logo-fallback">`
    : `<img class="msbl-club-logo-img msbl-club-logo-fallback" src="${NO_CLUB_LOGO_URL}" alt="" aria-hidden="true">`;
  return `<span class="msbl-club-logo">${image}</span>`;
}

/** The second line: tag, join condition, regions and member count, each in its own column. */
function statsHtml(club: Club, active: boolean): string {
  const tag = toText(club.tag).trim();
  const status = toText(club.status).trim();
  const regions = clubRegions(club);
  const memberIcon = active ? ACTIVE_MEMBERS_ICON_URL : INACTIVE_MEMBERS_ICON_URL;
  return [
    '<span class="msbl-club-stats">',
    `<span class="msbl-club-stat msbl-club-tag"><span class="msbl-club-stat-text">${escapeHtml(tag || "-")}</span></span>`,
    `<span class="${statusClass("msbl-club-stat msbl-club-status", status)}">${status ? statusHtml(status) : '<span class="msbl-club-status-text">-</span>'}</span>`,
    `<span class="msbl-club-stat msbl-club-regions"><span class="msbl-club-stat-text">${escapeHtml(regions.length ? regions.join(" | ") : "-")}</span></span>`,
    `<span class="msbl-club-stat msbl-club-members"><img class="msbl-club-members-icon" src="${memberIcon}" alt="" aria-hidden="true"><span class="msbl-club-stat-text">${escapeHtml(Number(club.member_count || 0))}</span></span>`,
    "</span>",
  ].join("");
}

function rowHtml(club: Club): string {
  const clubId = toPositiveInt(club.club_id);
  const tag = toText(club.tag).trim();
  const name = toText(club.name).trim();
  const active = isClubActive(club);
  const label = name || tag || "Club";
  const logo = logoHtml(club, label);
  // The logo sits in the button, so it opens the club too.
  const opener = clubId
    ? `<button type="button" class="lb-row-action msbl-club-trigger" data-club-id="${clubId}" aria-haspopup="dialog" aria-controls="club-profile-popup" aria-label="Open profile for ${escapeHtml(label)}">${logo}</button><span class="lb-player msbl-club-name" aria-hidden="true">${escapeHtml(name || "-")}</span>`
    : `${logo}<span class="lb-player msbl-club-name">${escapeHtml(name || "-")}</span>`;
  return rowMarkup(
    active ? "lb-row msbl-club-row" : "lb-row msbl-club-row is-inactive",
    opener + statsHtml(club, active),
  );
}

function compareClubs(a: Club, b: Club): number {
  const activeDiff = Number(isClubActive(b)) - Number(isClubActive(a));
  if (activeDiff !== 0) return activeDiff;
  const memberDiff = Number(b.member_count || 0) - Number(a.member_count || 0);
  if (memberDiff !== 0) return memberDiff;
  const nameA = toText(a.name).trim().toLowerCase();
  const nameB = toText(b.name).trim().toLowerCase();
  if (nameA !== nameB) return nameA < nameB ? -1 : 1;
  const tagA = toText(a.tag).trim().toLowerCase();
  const tagB = toText(b.tag).trim().toLowerCase();
  if (tagA === tagB) return 0;
  return tagA < tagB ? -1 : 1;
}

/** Gives the signed-in visitor's own clubs the game's "MyClub" look once the sign-in state is known. */
function markOwnClubsWhenKnown(mount: HTMLElement): void {
  void ownClubIds().then((ids) => {
    for (const id of ids) {
      mount.querySelector(`.msbl-club-trigger[data-club-id="${id}"]`)?.closest(".lb-row")?.classList.add("lb-row-me");
    }
  });
}

export async function initClubsList(mount: HTMLElement): Promise<void> {
  mount.innerHTML = '<p class="msbl-clubs-note loading-note">Loading...</p>';
  try {
    const payload = await fetchJson<{ rows?: unknown } | null>("/api/clubs/msbl");
    const clubs = (Array.isArray(payload?.rows) ? (payload.rows as Club[]) : [])
      .filter((club) => Number(club.member_count || 0) > 0)
      .sort(compareClubs);
    if (!clubs.length) {
      mount.innerHTML = '<p class="msbl-clubs-note">No clubs available.</p>';
      return;
    }
    mount.innerHTML = [
      '<section class="leaderboard-block msbl-clubs-block">',
      '<section class="leaderboard-list msbl-clubs-list" role="list" aria-label="MSBL clubs list">',
      clubs.map(rowHtml).join(""),
      "</section>",
      "</section>",
    ].join("");
    markOwnClubsWhenKnown(mount);

    mount.addEventListener("click", (event) => {
      const trigger =
        event.target instanceof Element ? event.target.closest<HTMLElement>(".msbl-club-trigger[data-club-id]") : null;
      const clubId = toPositiveInt(trigger?.getAttribute("data-club-id"));
      if (trigger && clubId) void openClubPopup(clubId, trigger);
    });
  } catch {
    mount.innerHTML = '<p class="msbl-clubs-note msbl-clubs-note-error">Failed to load clubs.</p>';
  }
}
