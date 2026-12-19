// Markup of the Hot Series page, rendered at build time: every event of content/hot-series.ts with its logo and date, the
// row that opens its rules, and its results (a bracket, or a table in the leaderboards' rows). Pure, so the tests read it;
// hot-series.ts shows one event at a time and opens the rules.

import { escapeHtml } from "@ms/shared/html";
import type { BracketMatch, BracketResults, HotSeriesEvent, TableResults } from "../../content/hot-series.ts";
import { profileButtonMarkup, rankedRowClass, rankMarkup, rowMarkup } from "../leaderboards/row.ts";
import { gameBallIconUrl } from "../players/profile-data.ts";

const FORFEIT = "FF";

/** The winner of a match: the one who won more games, or the one who did not forfeit. */
export function matchWinner([upper, score, lower]: BracketMatch): string {
  const [upperWins = "", lowerWins = ""] = score.split("-");
  if (upperWins === FORFEIT) return lower;
  if (lowerWins === FORFEIT) return upper;
  return Number(upperWins) > Number(lowerWins) ? upper : lower;
}

function sideHtml(name: string, playerId: number | undefined, score: string, isWinner: boolean): string {
  const label = escapeHtml(name);
  const player = playerId
    ? `<button type="button" class="hot-series-player lb-player-trigger" data-player-id="${String(playerId)}" aria-haspopup="dialog" aria-controls="player-profile-popup">${label}</button>`
    : `<span class="hot-series-player">${label}</span>`;
  return `<p class="hot-series-side${isWinner ? " is-winner" : ""}">${player}<span class="hot-series-score">${escapeHtml(score)}</span></p>`;
}

function bracketHtml({ players, rounds }: BracketResults): string {
  const matchHtml = (match: BracketMatch): string => {
    const [upper, score, lower] = match;
    const [upperWins = "", lowerWins = ""] = score.split("-");
    const winner = matchWinner(match);
    return [
      '<li class="hot-series-match"><div class="hot-series-match-box">',
      sideHtml(upper, players[upper], upperWins, winner === upper),
      sideHtml(lower, players[lower], lowerWins, winner === lower),
      "</div></li>",
    ].join("");
  };
  const roundHtml = (round: BracketResults["rounds"][number]): string =>
    [
      '<section class="hot-series-round">',
      `<h3 class="hot-series-round-title">${escapeHtml(round.name.toUpperCase())}</h3>`,
      `<ol class="hot-series-matches">${round.matches.map(matchHtml).join("")}</ol>`,
      "</section>",
    ].join("");
  return `<div class="hot-series-bracket">${rounds.map(roundHtml).join("")}</div>`;
}

function tableHtml({ players, rows }: TableResults): string {
  const items = rows.map(([player, record], index) => {
    const place = index + 1;
    const name = escapeHtml(player);
    const playerId = players[player];
    return rowMarkup(
      rankedRowClass(place),
      [
        rankMarkup(place),
        playerId ? profileButtonMarkup(playerId, name) : "",
        `<span class="lb-player"${playerId ? ' aria-hidden="true"' : ""}>${name}</span>`,
        `<span class="lb-points">${escapeHtml(record)}</span>`,
      ].join(""),
    );
  });
  return `<div class="leaderboard-list" role="list" aria-label="Results">${items.join("")}</div>`;
}

function resultsHtml(results: HotSeriesEvent["results"]): string {
  if (!results) return '<p class="hot-series-note">The results appear here after the event.</p>';
  return results.kind === "bracket" ? bracketHtml(results) : tableHtml(results);
}

/** The row RULES, drawn like a row of the events list, and the rules it opens in the popup. */
function rulesHtml(event: HotSeriesEvent): string {
  if (!event.rules) return "";
  const ball = `<span class="lb-rank-slot"><img class="events-game-ball" src="${escapeHtml(gameBallIconUrl("msc"))}" width="128" height="128" alt="" aria-hidden="true" data-fallback-src="${escapeHtml(gameBallIconUrl("msc", "png"))}"></span>`;
  const row = rowMarkup(
    "lb-row",
    [
      `<button type="button" class="lb-row-action hot-series-rules-button" aria-haspopup="dialog" aria-label="${escapeHtml(event.name)} rules">${ball}</button>`,
      '<span class="lb-player" aria-hidden="true">RULES</span>',
    ].join(""),
  );
  return [
    `<div class="leaderboard-list" role="list" aria-label="Rules">${row}</div>`,
    `<ul class="hot-series-rules" hidden>${event.rules.map((rule) => `<li>${rule}</li>`).join("")}</ul>`,
  ].join("");
}

function eventHtml(event: HotSeriesEvent, index: number): string {
  const { logo } = event;
  return [
    `<article class="hot-series-event" data-event="${escapeHtml(event.key)}" data-name="${escapeHtml(event.name)}" aria-label="${escapeHtml(event.name)}"${index === 0 ? "" : " hidden"}>`,
    '<header class="hot-series-head">',
    `<img class="hot-series-logo" src="${escapeHtml(logo.src)}" width="${String(logo.width)}" height="${String(logo.height)}" alt="${escapeHtml(logo.alt)}">`,
    `<p class="hot-series-date">${escapeHtml(event.date)}</p>`,
    "</header>",
    rulesHtml(event),
    `<section class="hot-series-results" aria-label="${escapeHtml(event.name)} results">`,
    '<h2 class="hot-series-title">RESULTS</h2>',
    resultsHtml(event.results),
    "</section>",
    "</article>",
  ].join("");
}

/** Every event, the newest one shown. */
export function hotSeriesHtml(events: readonly HotSeriesEvent[]): string {
  return events.map(eventHtml).join("");
}
