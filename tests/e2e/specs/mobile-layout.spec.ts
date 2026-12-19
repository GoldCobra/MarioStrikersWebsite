import { expect, test } from "@playwright/test";
import { hideDevNotice, preparePage, settle } from "../lib/browser.ts";
import { PAGE_SLUGS, pagePath } from "../lib/site.ts";

// Every page fits a phone (owner, 2026-11-30: on mobile everything shows cleanly, nothing overlaps or is cut off):
// nothing scrolls sideways or reaches past the screen's edges outside a sideways scroller, no text runs into other
// text, and no text is cut off by a box that clips it (an ellipsis is a deliberate cut). Phones in portrait from 320
// to 430px wide and one in landscape, with touch, on each page's first view of the fixture data.
const PHONES = [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 393, height: 852 },
  { width: 430, height: 932 },
  { width: 844, height: 390 },
] as const;

test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

/** Runs in the page: what does not fit, one readable line each (empty when everything fits). */
function layoutProblems(): string[] {
  interface Rect {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }
  interface Clip extends Rect {
    scroller: boolean;
    hidden: boolean;
    fixed: boolean;
  }
  const problems: string[] = [];
  const root = document.documentElement;
  const screen = root.clientWidth;
  if (root.scrollWidth > screen) problems.push(`the page scrolls sideways by ${String(root.scrollWidth - screen)}px`);

  const label = (el: Element): string => {
    const text = el.textContent.trim().replace(/\s+/g, " ").slice(0, 32);
    const id = el.id ? `#${el.id}` : "";
    const first = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
    return `${el.tagName.toLowerCase()}${id}${first ? `.${first}` : ""}${text ? ` "${text}"` : ""}`;
  };
  const shown = (el: Element): boolean => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  /** What an element is seen through: the boxes of its ancestors (and its own, with `self`) that clip it. */
  const clipOf = (el: Element, self: boolean): Clip => {
    const clip: Clip = {
      left: -Infinity,
      right: Infinity,
      top: -Infinity,
      bottom: Infinity,
      scroller: false,
      hidden: false,
      fixed: false,
    };
    for (let node = self ? el : el.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.position === "fixed") {
        clip.fixed = true;
        break;
      }
      const clipsX = style.overflowX !== "visible";
      const clipsY = style.overflowY !== "visible";
      if (!clipsX && !clipsY) continue;
      const box = node.getBoundingClientRect();
      // A box of a pixel or two that clips is how content is hidden visually (visually-hidden).
      if (box.width < 3 || box.height < 3) {
        clip.hidden = true;
        break;
      }
      if (style.overflowX === "auto" || style.overflowX === "scroll") clip.scroller = true;
      if (clipsX) {
        clip.left = Math.max(clip.left, box.left);
        clip.right = Math.min(clip.right, box.right);
      }
      if (clipsY) {
        clip.top = Math.max(clip.top, box.top);
        clip.bottom = Math.min(clip.bottom, box.bottom);
      }
    }
    return clip;
  };
  const textRect = (node: Node): Rect | null => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    return box.width > 0 && box.height > 0 ? box : null;
  };

  for (const el of document.body.querySelectorAll("*")) {
    if (["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "BR"].includes(el.tagName) || !shown(el)) continue;
    const style = getComputedStyle(el);
    const clip = clipOf(el, false);
    // Hidden by its own tiny clipping box too (a visually hidden heading, a rank drawn as a badge).
    if (clip.fixed || clip.hidden || clipOf(el, true).hidden || style.position === "fixed") continue;
    const box = el.getBoundingClientRect();
    if (!clip.scroller) {
      const left = Math.max(box.left, clip.left);
      const right = Math.min(box.right, clip.right);
      if (right > left && (right > screen + 0.5 || left < -0.5)) {
        problems.push(
          `${label(el)} reaches past the screen (${String(Math.round(left))} to ${String(Math.round(right))} of ${String(screen)})`,
        );
      }
    }
    const ownText = [...el.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim(),
    );
    if (!ownText) continue;
    const clipsItself = style.overflowX !== "visible" || style.overflowY !== "visible";
    if (
      clipsItself &&
      style.textOverflow !== "ellipsis" &&
      (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
    ) {
      problems.push(`${label(el)} is cut off by its box`);
    }
    const text = clip.scroller ? null : textRect(el);
    if (
      text &&
      (text.right > clip.right + 1 ||
        text.left < clip.left - 1 ||
        text.bottom > clip.bottom + 1 ||
        text.top < clip.top - 1)
    ) {
      problems.push(`${label(el)} is cut off by a box around it`);
    }
  }

  // Text running into other text: every visible line of text, cut to what clips it.
  const runs: { el: Element; rect: Rect }[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !(node.textContent ?? "").trim() || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName) || !shown(el))
      continue;
    const clip = clipOf(el, true);
    if (clip.fixed || clip.hidden) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const line of range.getClientRects()) {
      const rect = {
        left: Math.max(line.left, clip.left),
        right: Math.min(line.right, clip.right),
        top: Math.max(line.top, clip.top),
        bottom: Math.min(line.bottom, clip.bottom),
      };
      if (rect.right - rect.left >= 2 && rect.bottom - rect.top >= 2) runs.push({ el, rect });
    }
  }
  for (const [i, a] of runs.entries()) {
    for (const b of runs.slice(i + 1)) {
      // Text and the text of an element inside it share their line. Lines of the same text are compared too, but not
      // the pieces of one line (a cut line and its ellipsis).
      if (a.el !== b.el && (a.el.contains(b.el) || b.el.contains(a.el))) continue;
      if (a.el === b.el && Math.abs(a.rect.top - b.rect.top) < 1 && Math.abs(a.rect.bottom - b.rect.bottom) < 1)
        continue;
      const across = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const down = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      const lower = Math.min(a.rect.bottom - a.rect.top, b.rect.bottom - b.rect.top);
      // More than a sliver both ways: neighbouring lines may touch.
      if (across > 3 && down > 0.35 * lower) problems.push(`${label(a.el)} runs into ${label(b.el)}`);
    }
  }
  return [...new Set(problems)];
}

// The pages, and what a page shows only on an address of its own.
for (const slug of [...PAGE_SLUGS, "hot-series?event=hot-friday-1"]) {
  test(`fits phones: ${slug}`, async ({ page }) => {
    await preparePage(page);
    for (const phone of PHONES) {
      await page.setViewportSize(phone);
      await page.goto(pagePath(slug));
      await settle(page, { eagerImages: true });
      await hideDevNotice(page);
      // Sections that draw only when scrolled to (content-visibility) are drawn whole for the check.
      await page.addStyleTag({ content: "*, *::before, *::after { content-visibility: visible !important; }" });
      expect(await page.evaluate(layoutProblems), `${slug} at ${String(phone.width)}x${String(phone.height)}`).toEqual(
        [],
      );
    }
  });
}

// The home page's two boxes keep one fixed space at every size, phones to the owner's 2048px screen: on wider screens
// the second box's picture starts where the first one's ends, so the space between the frames is its logo area; up to
// 600px (mobile.css) there are 10px more, so the ball stands clear of the box above. Never a gap or an overlap that
// depends on the window.
const HOME_SIZES = [
  ...PHONES,
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
  { width: 1366, height: 768 },
  { width: 1920, height: 1080 },
  { width: 2048, height: 1152 },
] as const;

test("home page boxes keep their fixed space", async ({ page }) => {
  await preparePage(page);
  for (const size of HOME_SIZES) {
    await page.setViewportSize(size);
    await page.goto(pagePath("index"));
    await settle(page, { eagerImages: true });
    const gap = await page.evaluate(() => {
      const pictures = [...document.querySelectorAll(".landing-club-image")].map((image) =>
        image.getBoundingClientRect(),
      );
      return (pictures[1]?.top ?? Number.NaN) - (pictures[0]?.bottom ?? Number.NaN);
    });
    const expected = size.width <= 600 ? 10 : 0;
    expect(Math.abs(gap - expected), `index at ${String(size.width)}x${String(size.height)}`).toBeLessThan(1);
  }
});
