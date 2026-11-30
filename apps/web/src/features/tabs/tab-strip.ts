// Tab strips (styles/tabs.css): shapes, lines and the band are CSS, so zoom and resizing cannot put them out of step.
// This module only tells the active tab where it stands in its strip (--active-left on the shell), so its share of the
// band's texture and of the line's colours meets the rest, and brings the active tab into view in a strip that has to
// be swiped. Used by the page tabs (nav.ts) and the leaderboard tabs (leaderboard.ts).

export interface TabStrip {
  /** Places and reveals the active tab again, e.g. after another tab became active. */
  update(): void;
}

export function initTabStrip(shell: HTMLElement | null): TabStrip | null {
  const list = shell?.querySelector<HTMLElement>(".global-tabs-list");
  if (!shell || !list) return null;
  const strip = shell;
  const tabs = list;
  const activeTab = (): HTMLElement | null => tabs.querySelector<HTMLElement>(".global-tab.is-active");

  /** The active tab's left edge from the shell's, in CSS pixels (fractions kept, so the texture meets exactly). */
  const place = (): void => {
    const active = activeTab();
    const left = active ? active.getBoundingClientRect().left - strip.getBoundingClientRect().left : 0;
    strip.style.setProperty("--active-left", `${left}px`);
  };

  /** Centres the active tab in a strip wider than the window, then places it. */
  const reveal = (): void => {
    const active = activeTab();
    if (active && tabs.scrollWidth > tabs.clientWidth) {
      tabs.scrollLeft = active.offsetLeft - (tabs.clientWidth - active.offsetWidth) / 2;
    }
    place();
  };

  reveal();
  tabs.addEventListener("scroll", place, { passive: true });
  window.addEventListener("resize", reveal);
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(tabs);
  }
  void document.fonts.ready.then(reveal);
  return { update: reveal };
}
