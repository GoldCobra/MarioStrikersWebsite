// The season rewards page (docs/adr/0018): the season tab is the season picker, a dropdown of the completed seasons
// (newest first, the newest chosen at first); the chosen season stands in the address (?season=<number>, history
// entries for back and forward) and its rewards load below, with a button that copies the season's own link. A running
// season is never listed: the API knows completed seasons only.

import { fetchJson } from "../../lib/api.ts";
import { createDropdown } from "../../lib/dropdown.ts";
import { markOwnRowWhenKnown } from "../leaderboards/row.ts";
import { initTabStrip, type TabStrip } from "../tabs/tab-strip.ts";
import {
  COPY_LINK_LABEL,
  noteHtml,
  readSeason,
  readSeasonList,
  seasonHtml,
  seasonLink,
  seasonOptions,
  type SeasonSummary,
} from "./render.ts";

const COPY_FEEDBACK_MS = 2000;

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

/** The older way to copy, for a browser or frame that refuses the Clipboard API: a selected, hidden text field. */
function copyBySelection(text: string): boolean {
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.className = "season-rewards-copy-field";
  document.body.append(field);
  field.select();
  let copied: boolean;
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- still the one way to copy where the Clipboard API is refused
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  field.remove();
  return copied;
}

/** Copies the season's link; the button says whether it worked, then shows its label again. */
async function copySeasonLink(button: HTMLButtonElement): Promise<void> {
  const link = button.dataset.seasonLink ?? "";
  let copied: boolean;
  try {
    await navigator.clipboard.writeText(link);
    copied = true;
  } catch {
    copied = copyBySelection(link);
  }
  button.textContent = copied ? "Link copied" : "Copy failed";
  window.setTimeout(() => {
    button.textContent = COPY_LINK_LABEL;
  }, COPY_FEEDBACK_MS);
}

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
  panel.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest(".season-rewards-copy") : null;
    if (button instanceof HTMLButtonElement) void copySeasonLink(button);
  });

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
      const link = seasonLink(window.location.origin, window.location.pathname, season.season_number);
      html = rewards ? seasonHtml(rewards, link) : noteHtml("Season rewards could not be loaded.", true);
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
