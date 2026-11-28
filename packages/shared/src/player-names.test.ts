import assert from "node:assert/strict";
import test from "node:test";
import { PLAYER_NAME_RULE, checkPlayerName } from "./player-names.ts";

test("a name has 3 to 24 characters; shorter and longer ones are refused, never cut", () => {
  assert.deepEqual(checkPlayerName("Vir"), { ok: true, name: "Vir" });
  assert.deepEqual(checkPlayerName("x".repeat(24)), { ok: true, name: "x".repeat(24) });
  assert.deepEqual(checkPlayerName("Vi"), {
    ok: false,
    code: "LENGTH",
    message: "A name has 3–24 characters; this one has 2.",
  });
  assert.deepEqual(checkPlayerName("x".repeat(25)), {
    ok: false,
    code: "LENGTH",
    message: "A name has 3–24 characters; this one has 25.",
  });
  assert.equal(PLAYER_NAME_RULE, "3–24 characters");
});

test("characters are counted as code points: an emoji is one", () => {
  assert.deepEqual(checkPlayerName("⚽🔥⚽"), { ok: true, name: "⚽🔥⚽" });
  assert.equal(checkPlayerName("🔥".repeat(24)).ok, true);
  assert.equal(checkPlayerName("🔥".repeat(25)).ok, false);
});

test("spaces around the name are trimmed and not counted", () => {
  assert.deepEqual(checkPlayerName("  Virt  "), { ok: true, name: "Virt" });
  assert.equal(checkPlayerName("   ").ok, false);
  assert.deepEqual(checkPlayerName(` ${"x".repeat(24)} `), { ok: true, name: "x".repeat(24) });
});

/** A character by its code point (lone surrogates by their code unit), so the test text shows which one it is. */
const char = (code: number): string =>
  code >= 0xd800 && code <= 0xdfff ? String.fromCharCode(code) : String.fromCodePoint(code);

test("line breaks, control characters and invisible formatting characters are refused", () => {
  const LINE_FEED = 0x0a;
  const TAB = 0x09;
  const NUL = 0x00;
  const NEXT_LINE = 0x85;
  const LINE_SEPARATOR = 0x2028;
  const ZERO_WIDTH_SPACE = 0x200b;
  const RIGHT_TO_LEFT_OVERRIDE = 0x202e;
  const LEFT_TO_RIGHT_ISOLATE = 0x2066;
  const BYTE_ORDER_MARK = 0xfeff;
  const LONE_SURROGATE = 0xd800;
  const names = [
    `Vir${char(LINE_FEED)}t`,
    `Vir${char(TAB)}t`,
    `Vir${char(NUL)}t`,
    `Vir${char(NEXT_LINE)}t`,
    `Vir${char(LINE_SEPARATOR)}t`,
    char(ZERO_WIDTH_SPACE).repeat(3),
    `Vir${char(ZERO_WIDTH_SPACE)}t`,
    `${char(RIGHT_TO_LEFT_OVERRIDE)}triV`,
    `Vir${char(LEFT_TO_RIGHT_ISOLATE)}t`,
    `Vir${char(BYTE_ORDER_MARK)}t`, // at either end, trimming removes it
    `Vir${char(LONE_SURROGATE)}t`,
  ];
  for (const name of names) {
    assert.deepEqual(
      checkPlayerName(name),
      {
        ok: false,
        code: "CHARACTERS",
        message: "A name cannot have line breaks, control characters or invisible formatting characters.",
      },
      JSON.stringify(name),
    );
  }
});

test("a name needs something visible; emoji joined by the zero-width joiner stay one family", () => {
  const ZERO_WIDTH_JOINER = 0x200d;
  const family = [0x1f468, ZERO_WIDTH_JOINER, 0x1f469, ZERO_WIDTH_JOINER, 0x1f467].map(char).join("");
  assert.deepEqual(checkPlayerName(char(ZERO_WIDTH_JOINER).repeat(3)), {
    ok: false,
    code: "CHARACTERS",
    message: "A name needs at least one letter, digit or symbol.",
  });
  assert.deepEqual(checkPlayerName(family), { ok: true, name: family });
  assert.equal(checkPlayerName("...").ok, true, "punctuation is visible");
});

test("anything but text is refused", () => {
  for (const value of [undefined, null, 42, ["Virt"], { name: "Virt" }]) {
    assert.deepEqual(checkPlayerName(value), { ok: false, code: "REQUIRED", message: "Enter the new name." });
  }
});
