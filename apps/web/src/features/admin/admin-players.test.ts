import assert from "node:assert/strict";
import test from "node:test";
import { adminPlayerListHtml, adminPlayersHtml, type AdminPlayerRow } from "./admin-players.ts";

const PLAYERS: AdminPlayerRow[] = [
  { player_id: 1632, name: "Virt", discord_id: "300000000000001632" },
  { player_id: 7, name: "Solo <Player>", discord_id: "300000000000000007" },
];

test("the section offers a search by name, Discord id or player id and says the name rule", () => {
  const html = adminPlayersHtml({ searched: false, players: [], form: null });
  assert.match(html, /<h3>Players<\/h3>/);
  assert.match(html, /A name has 3–24 characters; anything else is refused, never cut\./);
  assert.match(
    html,
    /<form class="admin-player-search" data-admin-player-search><input[^>]+data-admin-field="player-search"/,
  );
  assert.match(html, /<button class="profile-action-button my-club-line-button" type="submit">Search<\/button>/);
  assert.doesNotMatch(html, /No player matches/, "nothing searched yet");
});

test("each player shows the id and the Discord id and offers a rename; names are escaped", () => {
  const html = adminPlayerListHtml({ searched: true, players: PLAYERS, form: null });
  assert.match(
    html,
    /<strong>Virt<\/strong> <span class="admin-player-facts">ID 1632 · Discord 300000000000001632<\/span>/,
  );
  assert.match(html, /Solo &lt;Player&gt;/);
  assert.equal((html.match(/data-admin-player="rename"/g) ?? []).length, 2);
  assert.equal(
    adminPlayerListHtml({ searched: true, players: [], form: null }),
    "<p>No player matches this search.</p>",
  );
});

test("an open rename: the name as typed, no length limit on the field, the rule next to it", () => {
  const html = adminPlayerListHtml({
    searched: true,
    players: PLAYERS,
    form: { playerId: 1632, name: "Virt", error: "" },
  });
  assert.match(html, /data-admin-field="player-name" value="Virt" aria-label="New name of Virt"/);
  assert.doesNotMatch(html, /maxlength/, "the field never cuts a name");
  assert.match(html, /<p class="profile-row-hint" id="admin-player-rule-1632">3–24 characters<\/p>/);
  assert.match(html, /<p class="profile-edit-error" id="admin-player-error-1632" role="alert" hidden><\/p>/);
  assert.doesNotMatch(html, /aria-invalid/);
  assert.equal((html.match(/data-admin-player="rename-save"/g) ?? []).length, 1);
});

test("a refused name stays in the field as typed, with the refusal in place", () => {
  const typed = "x".repeat(30);
  const html = adminPlayerListHtml({
    searched: true,
    players: PLAYERS,
    form: { playerId: 1632, name: typed, error: "A name has 3–24 characters; this one has 30." },
  });
  assert.match(html, new RegExp(`value="${typed}"`));
  assert.match(html, /aria-invalid="true"/);
  assert.match(
    html,
    /<p class="profile-edit-error" id="admin-player-error-1632" role="alert">A name has 3–24 characters; this one has 30\.<\/p>/,
  );
});
