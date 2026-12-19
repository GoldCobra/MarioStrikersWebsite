// The own row: the signed-in visitor's row (the one whose button opens their profile) gets the own-rank look. And the
// rows of a built page take the players' names of today.

import assert from "node:assert/strict";
import test from "node:test";
import { markOwnRow, namePlayers } from "./row.ts";

/** A list that knows only which rows' buttons open which player and records the classes added to each row. */
function fakeList(playerIds: readonly number[]): { list: ParentNode; marked: number[] } {
  const marked: number[] = [];
  const list = {
    querySelector(selector: string) {
      const id = /data-player-id="(\d+)"/.exec(selector)?.[1];
      const playerId = playerIds.find((candidate) => String(candidate) === id);
      if (playerId === undefined || !selector.startsWith(".lb-row-action[")) return null;
      return {
        closest: (rowSelector: string) =>
          rowSelector === ".lb-row"
            ? { classList: { add: (name: string) => name === "lb-row-me" && marked.push(playerId) } }
            : null,
      };
    },
  } as unknown as ParentNode;
  return { list, marked };
}

test("the signed-in visitor's own row is marked, and no row without a sign-in or a profile", () => {
  const signedIn = fakeList([1, 223, 7]);
  markOwnRow(signedIn.list, 223);
  assert.deepEqual(signedIn.marked, [223]);

  const nobody = fakeList([1, 223, 7]);
  markOwnRow(nobody.list, null);
  assert.deepEqual(nobody.marked, []);

  const notListed = fakeList([1, 7]);
  markOwnRow(notListed.list, 223);
  assert.deepEqual(notListed.marked, []);
});

test("a built row takes the player's name of today, in its text and its button; one without keeps its own", () => {
  const rows = [
    { playerId: 2110, label: "Open profile for Batman", shown: { textContent: "Batman" } },
    { playerId: 2863, label: "Open profile for Mo", shown: { textContent: "Mo" } },
  ];
  const list = {
    querySelectorAll: () =>
      rows.map((row) => ({
        dataset: { playerId: String(row.playerId) },
        closest: () => ({ querySelector: () => row.shown }),
        setAttribute: (name: string, value: string) => {
          if (name === "aria-label") row.label = value;
        },
      })),
  } as unknown as ParentNode;
  namePlayers(list, new Map([[2110, "Kyle"]]));
  assert.deepEqual(
    rows.map((row) => [row.label, row.shown.textContent]),
    [
      ["Open profile for Kyle", "Kyle"],
      ["Open profile for Mo", "Mo"],
    ],
  );
});
