// The room a long page's scrollbar takes on this device, measured before the first paint.
//
// The page is laid out on the screen's width, so a long page's scrollbar lies over its right edge instead of
// narrowing it and pushing everything sideways (base.css). Content keeps clear of the scrollbar by
// --scrollbar-room: the width of a classic scrollbar here, 0 where scrollbars overlay the page anyway (phones,
// macOS, headless test browsers). It is a classic script in <head> (SiteLayout.astro), so the value is there
// before anything is drawn; zooming changes the scrollbar's width in CSS pixels, so a resize measures again.

import { createHash } from "node:crypto";

/** Runs in the browser: sets --scrollbar-room on <html> now and after every resize. */
export function installScrollbarRoom(): void {
  const root = document.documentElement;
  const measure = (): void => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;top:0;left:0;width:100px;height:100px;overflow:scroll;visibility:hidden";
    root.append(probe);
    root.style.setProperty("--scrollbar-room", `${String(probe.offsetWidth - probe.clientWidth)}px`);
    probe.remove();
  };
  measure();
  addEventListener("resize", measure);
}

/** The script as browsers get it, under a name from its content hash, so it may be cached forever. */
export const SCROLLBAR_ROOM_SCRIPT = `(${installScrollbarRoom.toString()})();\n`;
export const SCROLLBAR_ROOM_HASH = createHash("sha256").update(SCROLLBAR_ROOM_SCRIPT).digest("hex").slice(0, 12);
export const SCROLLBAR_ROOM_PATH = `/js/scrollbar-room.${SCROLLBAR_ROOM_HASH}.js`;
