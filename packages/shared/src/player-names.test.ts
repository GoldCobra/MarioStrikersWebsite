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

test("line breaks and control characters are refused", () => {
  for (const name of ["Vir\nt", "Vir\r\nt", "Vir\tt", "Vir\u0000t", "Vir t", "Vir\u0085t"]) {
    assert.deepEqual(checkPlayerName(name), {
      ok: false,
      code: "CHARACTERS",
      message: "A name cannot have line breaks or control characters.",
    });
  }
});

test("anything but text is refused", () => {
  for (const value of [undefined, null, 42, ["Virt"], { name: "Virt" }]) {
    assert.deepEqual(checkPlayerName(value), { ok: false, code: "REQUIRED", message: "Enter the new name." });
  }
});
