import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { digestApiKey, findApiKey, generateApiKey, parseApiKeys } from "./keys.ts";

const KEY = "rch_live_" + "a".repeat(43);
const NEXT_KEY = "rch_live_" + "b".repeat(43);
const hex = (key: string): string => crypto.createHash("sha256").update(key).digest("hex");

test("keys are read from live: entries of their SHA-256, two while a key is replaced", () => {
  const { keys, problems } = parseApiKeys([`live:${hex(KEY)}`, ` LIVE:${hex(NEXT_KEY).toUpperCase()} `]);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    keys.map((key) => key.digest.toString("hex")),
    [hex(KEY), hex(NEXT_KEY)],
  );
});

test("a wrong entry is reported by its position, never by its value", () => {
  const { keys, problems } = parseApiKeys([
    `live:${hex(KEY)}`,
    `test:${hex(NEXT_KEY)}`,
    `live:${hex(NEXT_KEY).slice(1)}`,
    KEY,
    `live:${hex(KEY)}`,
  ]);
  assert.equal(keys.length, 1);
  assert.deepEqual(problems, [
    "entry 2 is not live:<sha256 hex>",
    "entry 3 is not live:<sha256 hex>",
    "entry 4 is not live:<sha256 hex>",
    "entry 5 repeats a key",
  ]);
  assert.ok(problems.every((problem) => !problem.includes(hex(NEXT_KEY)) && !problem.includes(KEY)));
});

test("a request's Bearer key finds its configured key, anything else none", () => {
  const { keys } = parseApiKeys([`live:${hex(KEY)}`, `live:${hex(NEXT_KEY)}`]);
  const [first, second] = keys;
  assert.equal(findApiKey(`Bearer ${KEY}`, keys), first);
  assert.equal(findApiKey(`Bearer ${NEXT_KEY}`, keys), second);
  assert.equal(findApiKey(`bearer   ${NEXT_KEY} `, keys), second);
  for (const header of [
    undefined,
    "",
    KEY,
    `Basic ${KEY}`,
    `Bearer ${KEY}x`,
    `Bearer ${KEY} extra`,
    "Bearer ",
    ["Bearer", KEY],
  ]) {
    assert.equal(findApiKey(header, keys), null, String(header));
  }
  assert.equal(findApiKey(`Bearer ${KEY}`, []), null);
});

test("a generated key has 256 random bits and its entry is its digest", () => {
  const first = generateApiKey();
  const second = generateApiKey();
  assert.match(first.key, /^rch_live_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.key, second.key);
  assert.equal(first.entry, `live:${digestApiKey(first.key).toString("hex")}`);
  const { keys, problems } = parseApiKeys([first.entry, second.entry]);
  assert.deepEqual(problems, []);
  assert.equal(findApiKey(`Bearer ${second.key}`, keys), keys[1]);
});
