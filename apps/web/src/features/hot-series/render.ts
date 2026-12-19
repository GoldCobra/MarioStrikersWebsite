// Markup of the Hot Series page, rendered at build time: every event of content/hot-series.ts with its logo, date and time
// in one line, the texts Rules and Bracket below it (each opens a popup), and its placements in the leaderboards' rows.
// Pure, so the tests read it; hot-series.ts shows one event at a time, in the visitor's time zone, and opens the popups.

import { escapeHtml } from "@ms/shared/html";
import type { HotSeriesEvent, HotSeriesPicture, Placement } from "../../content/hot-series.ts";
import { profileButtonMarkup, rankedRowClass, rankMarkup, rowMarkup } from "../leaderboards/row.ts";
import { eventTime } from "./event-time.ts";

function pictureHtml(className: string, { src, width, height, alt }: HotSeriesPicture, lazy = false): string {
  return `<img class="${className}" src="${escapeHtml(src)}" width="${String(width)}" height="${String(height)}" alt="${escapeHtml(alt)}"${lazy ? ' loading="lazy"' : ""}>`;
}

/** The text that opens the popup with the event's `.hot-series-<part>`. */
function popupButtonHtml(part: "rules" | "bracket", text: string): string {
  return `<button type="button" class="hot-series-link cr-link" data-opens="${part}" aria-haspopup="dialog">${text}</button>`;
}

function placementHtml([place, player, playerId, record]: Placement): string {
  const name = escapeHtml(player);
  return rowMarkup(
    place === "FF" ? "lb-row" : rankedRowClass(place),
    [
      place === "FF" ? `<span class="lb-rank">${place}</span>` : rankMarkup(place),
      playerId ? profileButtonMarkup(playerId, name) : "",
      `<span class="lb-player"${playerId ? ' aria-hidden="true"' : ""}>${name}</span>`,
      record ? `<span class="lb-points">${record}</span>` : "",
    ].join(""),
  );
}

function eventHtml(event: HotSeriesEvent, index: number): string {
  const { rules, bracket, placements } = event;
  const name = escapeHtml(event.name);
  const [date, time] = eventTime(event.start, event.end, "UTC");
  const links = [rules ? popupButtonHtml("rules", "Rules") : "", bracket ? popupButtonHtml("bracket", "Bracket") : ""];
  return [
    `<article class="hot-series-event" data-event="${escapeHtml(event.key)}" data-name="${name}" aria-label="${name}"${index === 0 ? "" : " hidden"}>`,
    '<header class="hot-series-head">',
    pictureHtml("hot-series-logo", event.logo),
    `<p class="hot-series-time" data-start="${escapeHtml(event.start)}" data-end="${escapeHtml(event.end ?? "")}"><span>${date},</span> <span>${time}</span></p>`,
    "</header>",
    rules || bracket
      ? `<p class="hot-series-links">${links.filter(Boolean).join('<span aria-hidden="true">|</span>')}</p>`
      : "",
    rules
      ? `<ul class="hot-series-rules" hidden>${rules.map((rule) => `<li>${escapeHtml(rule)}</li>`).join("")}</ul>`
      : "",
    bracket
      ? `<div class="hot-series-bracket" hidden>${pictureHtml("hot-series-bracket-picture", bracket, true)}</div>`
      : "",
    placements
      ? `<div class="leaderboard-list" role="list" aria-label="${name} placements">${placements.map(placementHtml).join("")}</div>`
      : "",
    "</article>",
  ].join("");
}

/** Every event, the newest one shown. */
export function hotSeriesHtml(events: readonly HotSeriesEvent[]): string {
  return events.map(eventHtml).join("");
}
