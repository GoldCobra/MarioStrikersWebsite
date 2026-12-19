// Markup of the Hot Series page, rendered at build time: every event of content/hot-series.ts with its logo, date and
// rules (the text Rules opens them in a popup), and its placements in the leaderboards' rows. Pure, so the tests read it;
// hot-series.ts shows one event at a time and opens the rules.

import { escapeHtml } from "@ms/shared/html";
import type { HotSeriesEvent, Placement } from "../../content/hot-series.ts";
import { profileButtonMarkup, rankedRowClass, rankMarkup, rowMarkup } from "../leaderboards/row.ts";

function placementHtml([place, player, playerId]: Placement): string {
  const name = escapeHtml(player);
  return rowMarkup(
    rankedRowClass(place),
    [
      rankMarkup(place),
      playerId ? profileButtonMarkup(playerId, name) : "",
      `<span class="lb-player"${playerId ? ' aria-hidden="true"' : ""}>${name}</span>`,
    ].join(""),
  );
}

function eventHtml(event: HotSeriesEvent, index: number): string {
  const { logo, rules, placements } = event;
  const name = escapeHtml(event.name);
  return [
    `<article class="hot-series-event" data-event="${escapeHtml(event.key)}" data-name="${name}" aria-label="${name}"${index === 0 ? "" : " hidden"}>`,
    '<header class="hot-series-head">',
    `<img class="hot-series-logo" src="${escapeHtml(logo.src)}" width="${String(logo.width)}" height="${String(logo.height)}" alt="${escapeHtml(logo.alt)}">`,
    `<p class="hot-series-date">${escapeHtml(event.date)}</p>`,
    rules ? '<button type="button" class="hot-series-rules-button cr-link" aria-haspopup="dialog">Rules</button>' : "",
    "</header>",
    rules
      ? `<ul class="hot-series-rules" hidden>${rules.map((rule) => `<li>${escapeHtml(rule)}</li>`).join("")}</ul>`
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
