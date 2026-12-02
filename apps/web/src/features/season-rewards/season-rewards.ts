// The season rewards page (docs/adr/0018): the season tab is the season picker, a dropdown of the completed seasons
// (newest first). Nothing loads until a season is chosen: the choice stands in the address (?season=<number>, history
// entries for back and forward), so the address bar holds the season's link, and an address with a season opens it at
// once. A running season is never listed: the API knows completed seasons only.

import { fetchJson } from "../../lib/api.ts";
import { createDropdown } from "../../lib/dropdown.ts";
import { markOwnRowWhenKnown } from "../leaderboards/row.ts";
import { initTabStrip, type TabStrip } from "../tabs/tab-strip.ts";
import { noteHtml, readSeason, readSeasonList, seasonHtml, seasonOptions, type SeasonSummary } from "./render.ts";

const SEASON_PARAM = "season";
const PICKER_ID = "season-rewards-season";
/** The season tab's text until a season is chosen; the page's static tab says the same. */
export const PICKER_PLACEHOLDER = "Select season";

/**
 * The rows the games share side by side (styles/season-rewards.css): their title, top 10, AWARDS heading, one row per
 * award (every game lists the same awards) and their Strikers Titans.
 */
export function shareRows(games: HTMLElement): void {
  const awardRows = games.querySelector(".season-rewards-awards")?.children.length ?? 0;
  games.style.setProperty("--season-award-rows", String(awardRows));
  games.style.setProperty("--season-award-block-rows", String(awardRows + 1));
  games.style.setProperty("--season-game-rows", String(awardRows + 4));
}

/** The season number the address asks for; null without a valid one. */
export function seasonFromSearch(search: string): number | null {
  const value = new URLSearchParams(search).get(SEASON_PARAM);
  return value !== null && /^\d{1,4}$/.test(value) ? Number(value) : null;
}

/** The address of a chosen season: always with its number, so it keeps opening that season. */
export function seasonAddress(pathname: string, season: SeasonSummary): string {
  return `${pathname}?${SEASON_PARAM}=${String(season.season_number)}`;
}

export async function initSeasonRewards(): Promise<void> {
  const root = document.getElementById("season-rewards-root");
  const shell = root?.querySelector<HTMLElement>(".season-rewards-band");
  const placeholder = shell?.querySelector<HTMLElement>(".season-rewards-tab");
  const content = document.getElementById("season-rewards-content");
  if (!root || !shell || !placeholder || !content) return;
  const panel: HTMLElement = content;
  const strip: TabStrip | null = initTabStrip(shell);

  let seasons: SeasonSummary[];
  try {
    seasons = readSeasonList((await fetchJson<{ seasons?: unknown } | null>("/api/season-rewards"))?.seasons);
  } catch {
    panel.innerHTML = noteHtml("Season rewards could not be loaded.", true);
    return;
  }
  if (!seasons.length) {
    panel.innerHTML = noteHtml("Season rewards appear here once the first season is finished.");
    return;
  }

  /** The completed season the address names; null when it names none. */
  const bySearch = (): SeasonSummary | null =>
    seasons.find((season) => season.season_number === seasonFromSearch(window.location.search)) ?? null;

  let request = 0;
  async function show(season: SeasonSummary | null): Promise<void> {
    const current = ++request;
    if (!season) {
      panel.innerHTML = "";
      panel.removeAttribute("aria-busy");
      return;
    }
    panel.setAttribute("aria-busy", "true");
    if (!panel.querySelector(".season-rewards-games")) panel.innerHTML = noteHtml("Loading...");
    let html: string;
    try {
      const payload = await fetchJson<{ season?: unknown } | null>(
        `/api/season-rewards/${String(season.season_number)}`,
      );
      const rewards = readSeason(payload?.season);
      html = rewards ? seasonHtml(rewards) : noteHtml("Season rewards could not be loaded.", true);
    } catch {
      html = noteHtml("Season rewards could not be loaded.", true);
    }
    if (current !== request) return;
    panel.innerHTML = html;
    panel.removeAttribute("aria-busy");
    const games = panel.querySelector<HTMLElement>(".season-rewards-games");
    if (games) shareRows(games);
    for (const top of panel.querySelectorAll<HTMLElement>(".season-rewards-top")) markOwnRowWhenKnown(top);
  }

  // The season tab: the dropdown in the place of the static tab, in its look (styles/season-rewards.css). Back and
  // forward build it anew with the season of the address, or with none.
  let tab: HTMLElement = placeholder;
  function mountPicker(season: SeasonSummary | null): void {
    const picker = createDropdown({
      id: PICKER_ID,
      labelledBy: "season-rewards-label",
      options: seasonOptions(seasons),
      value: season ? String(season.season_number) : "",
      placeholder: PICKER_PLACEHOLDER,
      className: "global-tab is-active season-rewards-tab",
      onChange: (value) => {
        const chosen = seasons.find((entry) => String(entry.season_number) === value);
        if (!chosen) return;
        window.history.pushState(null, "", seasonAddress(window.location.pathname, chosen));
        void show(chosen);
      },
    });
    tab.replaceWith(picker.element);
    tab = picker.element;
    strip?.update();
  }

  const first = bySearch();
  // A season the address names but that is no completed one gives way to the plain address, with nothing chosen.
  if (!first && new URLSearchParams(window.location.search).has(SEASON_PARAM)) {
    window.history.replaceState(null, "", window.location.pathname);
  }
  mountPicker(first);
  window.addEventListener("popstate", () => {
    const season = bySearch();
    mountPicker(season);
    void show(season);
  });
  await show(first);
}
