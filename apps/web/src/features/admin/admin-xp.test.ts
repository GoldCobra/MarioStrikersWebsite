import assert from "node:assert/strict";
import test from "node:test";
import { adminXpHtml, adminXpPlayerHtml, type AdminXpPlayerResponse, type AdminXpResponse } from "./admin-xp.ts";

const TEST_PHASE: AdminXpResponse = {
  state: {
    mode: "test",
    epoch: 0,
    epoch_started_at: "2026-12-09T20:00:00.000Z",
    mode_changed_at: "2026-12-09T20:05:00.000Z",
    updated_by: "195905866527014912",
  },
  testers: [
    { player_id: 223, name: "GoldCobra <dev>", added_at: "2026-12-09T20:06:00.000Z", added_by: "195905866527014912" },
  ],
  xp_day: "2026-12-09",
  today: { entries: 4, xp: 1520, players: 2 },
  missing: 0,
  last_catch_up: { at: "2026-12-09T21:00:00.000Z", reports: 0, awarded: 0, failed: 0 },
  go_live_confirmation: "GO LIVE",
};

test("before the go-live: off and test, the go-live behind its typed confirmation", () => {
  const html = adminXpHtml(TEST_PHASE);
  assert.match(html, /<h3>XP<\/h3>/);
  assert.match(html, /<strong>XP is TEST<\/strong> · epoch 0: the test phase, before the go-live/);
  assert.match(html, /data-admin-xp="mode-off" aria-pressed="false">Off</);
  assert.match(html, /data-admin-xp="mode-test" disabled aria-pressed="true">Test</);
  assert.doesNotMatch(html, /data-admin-xp="mode-on"/, "on comes with the go-live");
  assert.match(html, /data-admin-xp="go-live" disabled>Go live for everyone</);
  assert.match(html, /starts again at level 1 with 0 XP/);
  assert.match(html, /placeholder="GO LIVE"/);
});

test("testers are listed escaped with a remove; today's numbers and the catch-up are shown", () => {
  const html = adminXpHtml(TEST_PHASE);
  assert.match(html, /<strong>GoldCobra &lt;dev&gt;<\/strong>/);
  assert.match(html, /data-admin-xp="tester-remove" data-player-id="223"/);
  assert.match(html, /data-admin-xp-tester/);
  assert.match(html, /4 entries, 1520 XP, 2 player\(s\)/);
  assert.match(html, /Every counted match has its XP\./);
  assert.match(html, /data-admin-xp-lookup/);
});

test("after the go-live: off, test and on; no go-live any more; missing XP is pointed out", () => {
  const html = adminXpHtml({
    ...TEST_PHASE,
    state: { ...TEST_PHASE.state, mode: "on", epoch: 1 },
    testers: [],
    missing: 3,
    last_catch_up: null,
  });
  assert.match(html, /<strong>XP is ON<\/strong> · epoch 1: live since 2026-12-09 20:00 UTC/);
  assert.match(html, /data-admin-xp="mode-on" disabled aria-pressed="true">On</);
  assert.doesNotMatch(html, /data-admin-xp="go-live"/);
  assert.match(html, /No testers yet\./);
  assert.match(html, /3 counted match\(es\) still miss XP/);
  assert.match(html, /no catch-up run since this server started/);
});

test("a player's XP: level, progress or MAX, and the newest entries with their parts and reasons", () => {
  const player: AdminXpPlayerResponse = {
    player: { id: 223, name: "GoldCobra" },
    is_tester: true,
    xp: { level: 14, xp_in_level: 150, xp_for_level: 350, total_xp: 4700 },
    entries: [
      {
        occurred_at: "2026-12-09T20:30:00.000Z",
        match_id: "wfc-000321",
        opponent_player_id: 2441,
        day_slot: 1,
        xp: 460,
        level_before: 13,
        level_after: 14,
        parts: { match: 30, goals: 100, win: 50, boost: 180, reduction: 0, daily_bonus: 100 },
        reduced_by: [],
        reason: null,
      },
      {
        occurred_at: "2026-12-09T20:20:00.000Z",
        match_id: "wfc-000320",
        opponent_player_id: 2441,
        day_slot: null,
        xp: 0,
        level_before: 13,
        level_after: 13,
        parts: null,
        reduced_by: [],
        reason: "forfeit",
      },
    ],
  };
  const html = adminXpPlayerHtml(player);
  assert.match(html, /GoldCobra \(ID 223\): XP level 14, 150\/350, 4700 XP in total, tester\./);
  assert.match(html, /<strong>460 XP<\/strong>/);
  assert.match(html, /match \+30, goals \+100, win \+50, boost \+180, daily_bonus \+100/);
  assert.match(html, /no XP: forfeit/);
  const top = adminXpPlayerHtml({ ...player, xp: { ...player.xp, level: 9999, xp_for_level: null }, entries: [] });
  assert.match(top, /XP level 9999, MAX/);
  assert.match(top, /No entries in this epoch yet\./);
});
