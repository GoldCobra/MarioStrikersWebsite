import assert from "node:assert/strict";
import test from "node:test";
import {
  FRIEND_CODE_PATTERN,
  formatFriendCode,
  friendCodeBlocks,
  friendCodeFromBlocks,
  pastedFriendCodeDigits,
  validateEditableProfile,
  type ValidationOptions,
} from "./friend-codes.ts";

const OPTIONS: ValidationOptions = {
  isAllowedCountry: (code) => ["de", "us", "scotland"].includes(code),
  isAvailableTitle: (code) => ["og-player", "legacy-legend"].includes(code),
};

const valid = { country: "de", switch_code: "0001-0020-0300" };

function errorsOf(input: unknown): string[] {
  const result = validateEditableProfile(input, OPTIONS);
  return result.ok ? [] : result.errors.map((error) => `${error.field}:${error.code}`);
}

test("codes keep their leading zeros from fields to storage and back", () => {
  assert.deepEqual(friendCodeFromBlocks(["0012", "0000", "0340"]), { kind: "complete", code: "0012-0000-0340" });
  assert.deepEqual(friendCodeBlocks("0012-0000-0340"), ["0012", "0000", "0340"]);
  assert.equal(formatFriendCode("000000000001"), "0000-0000-0001");
  assert.ok(FRIEND_CODE_PATTERN.test("0000-0000-0001"));
  assert.deepEqual(friendCodeBlocks("SW-1234-5678-9012"), ["", "", ""]);
});

test("three fields hold no code, a whole code or part of one", () => {
  assert.deepEqual(friendCodeFromBlocks(["", "", ""]), { kind: "empty" });
  assert.deepEqual(friendCodeFromBlocks(["1234", "5678", "901"]), { kind: "incomplete" });
  assert.deepEqual(friendCodeFromBlocks(["1", "", ""]), { kind: "incomplete" });
  assert.deepEqual(friendCodeFromBlocks(["1234", "5678", "9012"]), { kind: "complete", code: "1234-5678-9012" });
});

test("pasted codes keep only their digits, and only when nothing else is in them", () => {
  assert.equal(pastedFriendCodeDigits("SW-1234-5678-9012"), "123456789012");
  assert.equal(pastedFriendCodeDigits(" 1234 5678 9012 "), "123456789012");
  assert.equal(pastedFriendCodeDigits("0012.0000.0340"), "001200000340");
  assert.equal(pastedFriendCodeDigits("12/34"), "1234");
  assert.equal(pastedFriendCodeDigits("12a4"), null);
  assert.equal(pastedFriendCodeDigits("Code: 1234"), null);
  assert.equal(pastedFriendCodeDigits("１２３４"), null);
  assert.equal(pastedFriendCodeDigits(""), "");
});

test("a complete request passes and is normalised", () => {
  const result = validateEditableProfile({ country: " DE ", switch_code: "0001-0020-0300" }, OPTIONS);
  assert.deepEqual(result, { ok: true, value: { country: "de", switch_code: "0001-0020-0300" } });
  assert.deepEqual(errorsOf({ country: "", switch_code: "" }), []);
});

test("MSC friend codes are no longer saved: a page from before sends them, they are left out", () => {
  const result = validateEditableProfile(
    { ...valid, msc_codes: [{ region: "PAL", platform: "Wii", code: "1234-5678-9012" }] },
    OPTIONS,
  );
  assert.deepEqual(result, { ok: true, value: { country: "de", switch_code: "0001-0020-0300" } });
  assert.deepEqual(errorsOf({ ...valid, msc_codes: "PAL" }), []);
});

test("incomplete and malformed codes are refused", () => {
  assert.deepEqual(errorsOf({ ...valid, switch_code: "1234-5678-901" }), ["switch_code:INCOMPLETE"]);
  assert.deepEqual(errorsOf({ ...valid, switch_code: "123456789012" }), ["switch_code:INVALID"]);
  assert.deepEqual(errorsOf({ ...valid, switch_code: "SW-1234-5678-9012" }), ["switch_code:INVALID"]);
  assert.deepEqual(errorsOf({ ...valid, switch_code: "abcd-efgh-ijkl" }), ["switch_code:INCOMPLETE"]);
  assert.deepEqual(errorsOf({ ...valid, switch_code: 123456789012 }), ["switch_code:INVALID"]);
});

test("the country is one of the list, or the profile's current one", () => {
  assert.deepEqual(errorsOf({ ...valid, country: "fr" }), ["country:UNKNOWN_COUNTRY"]);
  assert.deepEqual(errorsOf({ ...valid, country: "Scotland" }), []);
  assert.deepEqual(errorsOf({ ...valid, country: 5 }), ["country:INVALID"]);
});

test("the title is one of the player's titles; without it in the request it stays as it is", () => {
  const result = validateEditableProfile({ ...valid, title: " OG-Player " }, OPTIONS);
  assert.deepEqual(result.ok && result.value.title, "og-player");
  assert.deepEqual(errorsOf({ ...valid, title: "" }), []);
  assert.deepEqual(errorsOf({ ...valid, title: null }), []);
  assert.deepEqual(errorsOf({ ...valid, title: "msl-2023-world-champion" }), ["title:UNKNOWN_TITLE"]);
  assert.deepEqual(errorsOf({ ...valid, title: 7 }), ["title:INVALID"]);
  const unchanged = validateEditableProfile(valid, OPTIONS);
  assert.ok(unchanged.ok && !("title" in unchanged.value));
});

test("requests that are no object are refused", () => {
  for (const input of [null, "text", [valid], 42]) assert.deepEqual(errorsOf(input), ["request:INVALID"]);
});
