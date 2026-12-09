// The admin page's XP card (docs/adr/0022) as markup: the switch (off, test, on) with the go-live of epoch 0, the
// testers, today's numbers with the counted matches still without XP, and one player's XP with their newest entries.
// Pure, so it is tested in Node; admin-page.ts loads GET /api/admin/xp and sends the changes.

import { escapeHtml } from "@ms/shared/html";

export type AdminXpMode = "off" | "test" | "on";

export interface AdminXpTester {
  readonly player_id: number;
  readonly name: string | null;
  readonly added_at: string;
  readonly added_by: string;
}

/** GET /api/admin/xp, and every change's answer. */
export interface AdminXpResponse {
  readonly state: {
    readonly mode: AdminXpMode;
    readonly epoch: number;
    readonly epoch_started_at: string;
    readonly mode_changed_at: string;
    readonly updated_by: string | null;
  };
  readonly testers: readonly AdminXpTester[];
  readonly xp_day: string;
  readonly today: { readonly entries: number; readonly xp: number; readonly players: number };
  readonly missing: number;
  readonly last_catch_up: {
    readonly at: string;
    readonly reports: number;
    readonly awarded: number;
    readonly failed: number;
  } | null;
  readonly go_live_confirmation: string;
}

export interface AdminXpEntry {
  readonly occurred_at: string;
  readonly match_id: string | null;
  readonly opponent_player_id: number | null;
  readonly day_slot: number | null;
  readonly xp: number;
  readonly level_before: number;
  readonly level_after: number;
  readonly parts: Readonly<Record<string, number>> | null;
  readonly reduced_by: readonly string[];
  readonly reason: string | null;
}

/** GET /api/admin/xp/players/:playerId */
export interface AdminXpPlayerResponse {
  readonly player: { readonly id: number; readonly name: string };
  readonly is_tester: boolean;
  readonly xp: {
    readonly level: number;
    readonly xp_in_level: number;
    readonly xp_for_level: number | null;
    readonly total_xp: number;
  };
  readonly entries: readonly AdminXpEntry[];
}

const MODE_LABELS: Readonly<Record<AdminXpMode, string>> = { off: "Off", test: "Test", on: "On" };

const time = (iso: string): string => iso.replace("T", " ").slice(0, 16) + " UTC";

const button = (action: string, label: string, extra = ""): string =>
  `<button class="profile-action-button my-club-line-button" type="button" data-admin-xp="${action}"${extra}>${escapeHtml(label)}</button>`;

function stateLine(response: AdminXpResponse): string {
  const { state } = response;
  const epoch =
    state.epoch === 0
      ? "epoch 0: the test phase, before the go-live"
      : `epoch ${String(state.epoch)}: live since ${time(state.epoch_started_at)}`;
  const changed = `mode changed ${time(state.mode_changed_at)}${state.updated_by ? ` by ${state.updated_by}` : ""}`;
  return `<p class="admin-xp-state"><strong>XP is ${escapeHtml(MODE_LABELS[state.mode].toUpperCase())}</strong> · ${escapeHtml(epoch)} · ${escapeHtml(changed)}</p>`;
}

function modeButtons(response: AdminXpResponse): string {
  const { state } = response;
  const modes: AdminXpMode[] = state.epoch === 0 ? ["off", "test"] : ["off", "test", "on"];
  return modes
    .map((mode) =>
      button(
        `mode-${mode}`,
        MODE_LABELS[mode],
        state.mode === mode ? ' disabled aria-pressed="true"' : ' aria-pressed="false"',
      ),
    )
    .join(" ");
}

function goLive(response: AdminXpResponse): string {
  if (response.state.epoch !== 0) return "";
  const confirmation = escapeHtml(response.go_live_confirmation);
  return [
    '<div class="admin-xp-go-live">',
    `<p><strong>Go live:</strong> XP goes on for everyone. Everyone, testers too, starts again at level 1 with 0 XP, and matches played before it never earn XP. This happens once and cannot be undone. Type ${confirmation} to confirm.</p>`,
    `<input class="profile-edit-text admin-club-input" type="text" data-admin-field="xp-confirm" placeholder="${confirmation}" aria-label="Type ${confirmation} to go live" autocomplete="off" spellcheck="false"> `,
    button("go-live", "Go live for everyone", " disabled"),
    "</div>",
  ].join("");
}

function today(response: AdminXpResponse): string {
  const { today: day, last_catch_up: catchUp } = response;
  const run = catchUp
    ? `last catch-up ${time(catchUp.at)}: ${String(catchUp.reports)} report(s), ${String(catchUp.awarded)} entr${catchUp.awarded === 1 ? "y" : "ies"} written${catchUp.failed ? `, ${String(catchUp.failed)} failed` : ""}`
    : "no catch-up run since this server started (the job xp)";
  const missing =
    response.missing === 0
      ? "Every counted match has its XP."
      : `${String(response.missing)} counted match(es) still miss XP: the catch-up writes them within a minute; if the number stays, the job xp is off or failing.`;
  return [
    `<h4>Today (${escapeHtml(response.xp_day)}, UTC)</h4>`,
    `<p>${String(day.entries)} entr${day.entries === 1 ? "y" : "ies"}, ${String(day.xp)} XP, ${String(day.players)} player(s); ${escapeHtml(run)}.</p>`,
    `<p>${escapeHtml(missing)}</p>`,
  ].join("");
}

function testers(response: AdminXpResponse): string {
  const lines = response.testers.length
    ? `<ul class="admin-players">${response.testers
        .map(
          (tester) =>
            `<li class="admin-player"><strong>${escapeHtml(tester.name ?? "(player gone)")}</strong> <span class="admin-player-facts">${escapeHtml(`ID ${String(tester.player_id)} · added ${time(tester.added_at)} by ${tester.added_by}`)}</span><span class="admin-player-actions">${button("tester-remove", "Remove", ` data-player-id="${String(tester.player_id)}"`)}</span></li>`,
        )
        .join("")}</ul>`
    : "<p>No testers yet.</p>";
  return [
    "<h4>Testers</h4>",
    "<p>In test mode only these players earn and see XP. Find a player's id under Players.</p>",
    lines,
    '<form class="admin-player-search" data-admin-xp-tester><input class="profile-edit-text my-club-search" type="text" inputmode="numeric" data-admin-field="xp-tester" placeholder="Player id" aria-label="Player id of a new tester" autocomplete="off"> <button class="profile-action-button my-club-line-button" type="submit">Add tester</button></form>',
  ].join("");
}

function entryLine(entry: AdminXpEntry): string {
  const parts = entry.parts
    ? Object.entries(entry.parts)
        .filter(([, value]) => value !== 0)
        .map(([name, value]) => `${name} ${value > 0 ? "+" : ""}${String(value)}`)
        .join(", ")
    : "";
  const facts = [
    time(entry.occurred_at),
    entry.match_id ?? "",
    entry.opponent_player_id === null ? "" : `vs ID ${String(entry.opponent_player_id)}`,
    entry.day_slot === null ? "" : `day slot ${String(entry.day_slot)}`,
    parts,
    entry.reduced_by.length ? `halved: ${entry.reduced_by.join(", ")}` : "",
    entry.reason ? `no XP: ${entry.reason}` : "",
    `level ${String(entry.level_before)} → ${String(entry.level_after)}`,
  ].filter(Boolean);
  return `<li class="admin-player"><strong>${escapeHtml(`${String(entry.xp)} XP`)}</strong> <span class="admin-player-facts">${escapeHtml(facts.join(" · "))}</span></li>`;
}

/** One player's XP and newest entries, drawn under the lookup. */
export function adminXpPlayerHtml(response: AdminXpPlayerResponse): string {
  const { xp } = response;
  const progress = xp.xp_for_level === null ? "MAX" : `${String(xp.xp_in_level)}/${String(xp.xp_for_level)}`;
  const summary = `${response.player.name} (ID ${String(response.player.id)}): XP level ${String(xp.level)}, ${progress}, ${String(xp.total_xp)} XP in total${response.is_tester ? ", tester" : ""}.`;
  const entries = response.entries.length
    ? `<ul class="admin-players">${response.entries.map(entryLine).join("")}</ul>`
    : "<p>No entries in this epoch yet.</p>";
  return `<p>${escapeHtml(summary)}</p>${entries}`;
}

export function adminXpHtml(response: AdminXpResponse): string {
  return [
    "<h3>XP</h3>",
    "<p>XP for RANKED matches in Recharged, shown only to the player it belongs to. Off: nobody earns or sees XP. Test: only the testers below. On: everyone. Every change is in the admin log.</p>",
    stateLine(response),
    `<p class="admin-xp-modes">${modeButtons(response)}</p>`,
    goLive(response),
    '<p class="admin-player-status" data-admin-xp-status role="status"></p>',
    today(response),
    testers(response),
    "<h4>A player's XP</h4>",
    '<form class="admin-player-search" data-admin-xp-lookup><input class="profile-edit-text my-club-search" type="text" inputmode="numeric" data-admin-field="xp-player" placeholder="Player id" aria-label="Player id to look up" autocomplete="off"> <button class="profile-action-button my-club-line-button" type="submit">Show</button></form>',
    "<div data-admin-xp-player></div>",
  ].join("");
}
