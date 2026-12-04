import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolvePageState } from "@ms/shared/site/page-state";
import { PAGES } from "@ms/shared/site/pages";
import { renderContentTabs, renderFooter, renderMainNav, renderSubNav } from "./site-shell.ts";

const PAGES_DIR = path.join(import.meta.dirname, "..", "pages");

test("every registered page has a page file and every page file is registered", () => {
  const files = [
    "index",
    ...readdirSync(path.join(PAGES_DIR, "pages"))
      .filter((file) => file.endsWith(".astro"))
      .map((file) => file.slice(0, -".astro".length)),
  ];
  assert.deepEqual(files.sort(), PAGES.map((page) => page.slug).sort());
});

test("the active section and page are marked in the navigation", () => {
  const state = resolvePageState("msbl-gear-builder");
  const nav = renderMainNav(state);
  assert.match(nav, /<a class="nav-top-link is-active" href="\/games" data-top-key="games" aria-label="Games">/);
  assert.match(nav, /nav-games-active\.webp/);
  assert.doesNotMatch(nav, /aria-current/);
  assert.match(
    renderMainNav(resolvePageState("index")),
    /href="\/" data-top-key="home" aria-label="Home" aria-current="page">/,
  );

  const subNav = renderSubNav(state);
  assert.match(subNav, /^<nav class="sub-nav sub-nav-level2" aria-label="Games navigation">/);
  assert.match(
    subNav,
    /<a class="sub-link sub-link-text is-active" href="\/msbl" aria-label="STRIKERS: BATTLE LEAGUE">/,
  );
  assert.equal(renderSubNav(resolvePageState("partners")), "");
});

test("content tabs list visible leaves and skip leaderboards", () => {
  const tabs = renderContentTabs(resolvePageState("msc-recharged"));
  assert.match(tabs, /aria-label="MSC tabs"/);
  assert.match(
    tabs,
    /<a class="global-tab is-active" href="\/msc-recharged" aria-label="Recharged" aria-current="page"><span class="global-tab-label">RECHARGED<\/span><\/a><a class="global-tab" href="\/msc-recharged-guide" aria-label="Recharged Guide"><span class="global-tab-label">RECHARGED GUIDE<\/span><\/a><\/div>/,
  );
  assert.match(
    renderContentTabs(resolvePageState("msc-recharged-guide")),
    /<a class="global-tab is-active" href="\/msc-recharged-guide" aria-label="Recharged Guide" aria-current="page">/,
  );
  // The Setup Guide, Save Editor and Wiimmfi pages exist but have no tab; on them no tab is active.
  assert.doesNotMatch(tabs, /setup-guide|save-editor|wiimmfi/);
  const hiddenPage = renderContentTabs(resolvePageState("msc-save-editor"));
  assert.match(hiddenPage, /href="\/msc-recharged"/);
  assert.doesNotMatch(hiddenPage, /is-active|save-editor/);
  assert.equal(renderContentTabs(resolvePageState("msbl-elo1v1")), "");
  assert.equal(renderContentTabs(resolvePageState("games")), "");
});

test("the login is the last button, active on the profile page only", () => {
  const login =
    /<a class="nav-top-link nav-top-login" href="\/api\/auth\/discord\/start\?returnTo=%2Fprofile" data-top-key="login" aria-label="Login" rel="nofollow"><img class="nav-top-icon" src="\.\/assets\/nav-buttons\/default\/nav-login\.webp\?v=20261001-login-v2" width="334" height="198" alt="Login" data-fallback-src="\.\/assets\/nav-buttons\/default\/nav-login\.png\?v=20261001-login-v2"><\/a><\/nav>/;
  assert.match(renderMainNav(resolvePageState("partners")), login);
  const profile = renderMainNav(resolvePageState("profile"));
  assert.match(profile, /<a class="nav-top-link nav-top-login is-active" href=/);
  assert.match(profile, /nav-buttons\/active\/nav-login-active\.webp\?v=20261001-login-v2"/);
  // Only the login carries a cache tag (its image changed); the page buttons keep their plain URLs.
  assert.match(profile, /nav-buttons\/default\/nav-home\.webp"/);
  // No other button is active there.
  assert.equal(profile.match(/is-active/g)?.length, 1);
});

test("the footer shows the community channels as brand icons in one group, then the legal pages", () => {
  const footer = renderFooter();
  const channels = [
    ["Discord", "https://discord.gg/de2YaWg"],
    ["X", "https://x.com/MarioStrikersGG"],
    ["YouTube", "https://www.youtube.com/@MarioStrikersGG"],
    ["Twitch", "https://twitch.tv/MarioStrikersGG"],
    ["Instagram", "https://www.instagram.com/mariostrikersgg"],
    ["TikTok", "https://www.tiktok.com/@mariostrikers"],
  ];
  const group =
    /<p class="global-footer-links"><span class="global-footer-icons">(.*?)<\/span><span class="global-footer-sep">/.exec(
      footer,
    )?.[1] ?? "";
  const icons = group.split("</a>").filter(Boolean);
  assert.equal(icons.length, channels.length);
  channels.forEach(([label = "", href = ""], index) => {
    const opening =
      `<a href="${href}" class="global-footer-link global-footer-icon-link" target="_blank" rel="noopener noreferrer" aria-label="${label}">` +
      '<svg class="global-footer-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="';
    assert.ok(icons[index]?.startsWith(opening), label);
    assert.ok(icons[index]?.endsWith('"/></svg>'), label);
  });
  assert.equal(footer.match(/class="global-footer-sep"/g)?.length, 2);
  assert.match(
    footer,
    /<\/span><span class="global-footer-sep">–<\/span><a href="\/about-us" class="global-footer-link">ABOUT US<\/a><span class="global-footer-sep">–<\/span><a href="\/privacy-policy" class="global-footer-link">PRIVACY POLICY<\/a><\/p><\/footer>$/,
  );
});
