// The own row: the signed-in visitor's row (the one whose button opens their profile) gets the own-rank look.

import assert from "node:assert/strict";
import test from "node:test";
import { markOwnRow } from "./row.ts";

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
