// The season rewards page (docs/adr/0018): the season tab is the season picker, a dropdown of the completed seasons
// (newest first, the newest chosen at first); the chosen season stands in the address (?season=<number>, history
// entries for back and forward) and its rewards load below. A running season is never listed: the API knows
// completed seasons only.

import { fetchJson } from "../../lib/api.ts";
import { createDropdown } from "../../lib/dropdown.ts";
import { markOwnRowWhenKnown } from "../leaderboards/row.ts";
import { initTabStrip, type TabStrip } from "../tabs/tab-strip.ts";
import { noteHtml, readSeason, readSeasonList, seasonHtml, seasonOptions, type SeasonSummary } from "./render.ts";

const SEASON_PARAM = "season";
const PICKER_ID = "season-rewards-season";

/** The season number the address asks for; null without a valid one. */
export function seasonFromSearch(search: string): number | null {
  const value = new URLSearchParams(search).get(SEASON_PARAM);
  return value !== null && /^\d{1,4}$/.test(value) ? Number(value) : null;
}

/** The address of a season: the newest has the plain page address, any other its number. */
export function seasonAddress(pathname: string, season: SeasonSummary, newest: SeasonSummary): string {
  return season.season_number === newest.season_number
    ? pathname
    : `${pathname}?${SEASON_PARAM}=${String(season.season_number)}`;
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
  const latest = seasons[0];
  if (!latest) {
    panel.innerHTML = noteHtml("Season rewards appear here once the first season is finished.");
    return;
  }
  const newest: SeasonSummary = latest;

  const bySearch = (): SeasonSummary =>
    seasons.find((season) => season.season_number === seasonFromSearch(window.location.search)) ?? newest;

  let request = 0;
  async function show(season: SeasonSummary): Promise<void> {
    const current = ++request;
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
    for (const top of panel.querySelectorAll<HTMLElement>(".season-rewards-top")) markOwnRowWhenKnown(top);
  }

  // The season tab: the dropdown in the place of the static tab, in its look (styles/season-rewards.css). Back and
  // forward build it anew with the season of the address.
  let tab: HTMLElement = placeholder;
  function mountPicker(season: SeasonSummary): void {
    const picker = createDropdown({
      id: PICKER_ID,
      labelledBy: "season-rewards-label",
      options: seasonOptions(seasons),
      value: String(season.season_number),
      className: "global-tab is-active season-rewards-tab",
      onChange: (value) => {
        const chosen = seasons.find((entry) => String(entry.season_number) === value);
        if (!chosen) return;
        window.history.pushState(null, "", seasonAddress(window.location.pathname, chosen, newest));
        void show(chosen);
      },
    });
    tab.replaceWith(picker.element);
    tab = picker.element;
    strip?.update();
  }

  const first = bySearch();
  // An unknown number in the address gives way to the newest season, also in the address.
  if (seasonFromSearch(window.location.search) !== null && first === newest) {
    window.history.replaceState(null, "", seasonAddress(window.location.pathname, newest, newest));
  }
  mountPicker(first);
  window.addEventListener("popstate", () => {
    const season = bySearch();
    mountPicker(season);
    void show(season);
  });
  await show(first);
}
