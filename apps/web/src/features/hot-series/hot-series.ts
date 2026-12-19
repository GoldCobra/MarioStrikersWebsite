// The Hot Series page in the browser: the dropdown of the events (newest first), which shows one of the events in the page
// (render.ts) with its time in the visitor's time zone, and the popup with its rules or its bracket. The newest event shows
// first; a chosen one stands in the address (?event=<key>, history entries for back and forward), so the address bar holds
// its link.

import { createDropdown } from "../../lib/dropdown.ts";
import { TemplatePopup } from "../../lib/popup.ts";
import { markOwnRowWhenKnown } from "../leaderboards/row.ts";
import { eventTime, visitorClock } from "./event-time.ts";
import popupTemplate from "./popup.html?raw";

const EVENT_PARAM = "event";

const popup = new TemplatePopup({
  template: popupTemplate,
  openClass: "popup-open",
  closeButtonSelector: ".popup-close",
});

/** Opens the popup with what the page holds for the event: its rules or its bracket (the link's data-opens). */
function openPopup(event: HTMLElement, link: HTMLElement): void {
  const part = link.dataset.opens ?? "";
  const content = event.querySelector<HTMLElement>(`.hot-series-${part}`)?.cloneNode(true) as HTMLElement | undefined;
  if (!content) return;
  content.hidden = false;
  popup.ensure().classList.toggle("is-bracket", part === "bracket");
  popup.setText("title", `${event.dataset.name ?? ""} ${link.textContent.trim()}`);
  popup.slots.content?.replaceChildren(content);
  popup.open(link);
}

/** The event's date and time as this visitor's clock shows them; the page was built with UTC. */
function showLocalTime(event: HTMLElement): void {
  const line = event.querySelector<HTMLElement>(".hot-series-time");
  const [dateText, timeText] = line?.querySelectorAll("span") ?? [];
  if (!line?.dataset.start || !dateText || !timeText) return;
  const [date, time] = eventTime(line.dataset.start, line.dataset.end || null, visitorClock());
  dateText.textContent = `${date},`;
  timeText.textContent = time;
}

export function initHotSeries(): void {
  const root = document.getElementById("hot-series-root");
  const placeholder = root?.querySelector<HTMLElement>(".hot-series-picker");
  const events = Array.from(root?.querySelectorAll<HTMLElement>("[data-event]") ?? []);
  const newest = events[0];
  if (!root || !placeholder || !newest) return;

  const eventOf = (key: string | null): HTMLElement | undefined => events.find((event) => event.dataset.event === key);
  const askedKey = (): string | null => new URLSearchParams(window.location.search).get(EVENT_PARAM);

  function showEvent(chosen: HTMLElement): void {
    for (const event of events) event.hidden = event !== chosen;
  }

  // Back and forward build the dropdown anew with the event of the address.
  let picker: HTMLElement = placeholder;
  function showAsked(chosen: HTMLElement): void {
    const dropdown = createDropdown({
      id: "hot-series-event",
      labelledBy: "hot-series-label",
      options: events.map((event) => ({ value: event.dataset.event ?? "", label: event.dataset.name ?? "" })),
      value: chosen.dataset.event ?? "",
      className: "hot-series-picker",
      onChange: (key) => {
        const next = eventOf(key);
        if (!next) return;
        window.history.pushState(null, "", `${window.location.pathname}?${EVENT_PARAM}=${key}`);
        showEvent(next);
      },
    });
    picker.replaceWith(dropdown.element);
    picker = dropdown.element;
    showEvent(chosen);
  }

  // An address that names no event of the list gives way to the plain one, with the newest event.
  if (askedKey() !== null && !eventOf(askedKey())) window.history.replaceState(null, "", window.location.pathname);
  showAsked(eventOf(askedKey()) ?? newest);
  window.addEventListener("popstate", () => {
    showAsked(eventOf(askedKey()) ?? newest);
  });

  for (const event of events) {
    showLocalTime(event);
    markOwnRowWhenKnown(event);
  }

  root.addEventListener("click", (click) => {
    const link = click.target instanceof Element ? click.target.closest<HTMLElement>(".hot-series-link") : null;
    const event = link?.closest<HTMLElement>("[data-event]");
    if (link && event) openPopup(event, link);
  });
}
