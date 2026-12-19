// One line of a club's roster.

import assert from "node:assert/strict";
import test from "node:test";
import { rosterItemHtml } from "./club-profile-view.ts";

const texts = (html: string): string[] =>
  [...html.matchAll(/<span class="club-popup-roster-(?:discord-)?name">([^<]*)<\/span>/g)].map(
    (match) => match[1] ?? "",
  );

test("a roster line shows the name and the Discord username, which a shared name carries already", () => {
  assert.deepEqual(texts(rosterItemHtml({ name: "Virt", discord_name: "virt_01" })), ["Virt", "virt_01"]);
  assert.deepEqual(texts(rosterItemHtml({ name: "Frank (@francis___)", discord_name: "francis___" })), [
    "Frank (@francis___)",
  ]);
  assert.deepEqual(texts(rosterItemHtml({ name: "Left", discord_name: "" })), ["Left"]);
  assert.deepEqual(texts(rosterItemHtml({ name: "<b>", discord_name: "a&b" })), ["&lt;b&gt;", "a&amp;b"]);
});
