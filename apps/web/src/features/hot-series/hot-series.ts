// The Hot Series page in the browser: the dropdown of the events (newest first), which shows one of the events in the page
// (render.ts), and the popup with its rules. The newest event shows first; a chosen one stands in the address
// (?event=<key>, history entries for back and forward), so the address bar holds its link.

import { createDropdown } from "../../lib/dropdown.ts";
import { TemplatePopup } from "../../lib/popup.ts";
import { markOwnRowWhenKnown } from "../leaderboards/row.ts";
import rulesPopupTemplate from "./rules-popup.html?raw";

const EVENT_PARAM = "event";

const rulesPopup = new TemplatePopup({
  template: rulesPopupTemplate,
  openClass: "popup-open",
  closeButtonSelector: ".popup-close",
});

/** Opens the popup with the rules the page holds for the event. */
function openRules(event: HTMLElement, opener: HTMLElement): void {
  const rules = event.querySelector<HTMLElement>(".hot-series-rules")?.cloneNode(true) as HTMLElement | undefined;
  if (!rules) return;
  rules.hidden = false;
  rulesPopup.ensure();
  rulesPopup.setText("title", `${event.dataset.name ?? ""} Rules`);
  rulesPopup.slots.rules?.replaceChildren(rules);
  rulesPopup.open(opener);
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

  for (const event of events) markOwnRowWhenKnown(event);

  root.addEventListener("click", (click) => {
    const button =
      click.target instanceof Element ? click.target.closest<HTMLElement>(".hot-series-rules-button") : null;
    const event = button?.closest<HTMLElement>("[data-event]");
    if (button && event) openRules(event, button);
  });
}
