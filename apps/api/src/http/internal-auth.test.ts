import assert from "node:assert/strict";
import { test } from "node:test";
import { secretMatches } from "./internal-auth.ts";

test("only the exact configured secret as a bearer token matches; never an empty one", () => {
  const secret = "s".repeat(32);
  assert.equal(secretMatches(`Bearer ${secret}`, secret), true);
  assert.equal(secretMatches(`Bearer ${secret}x`, secret), false);
  assert.equal(secretMatches(secret, secret), false);
  assert.equal(secretMatches(undefined, secret), false);
  assert.equal(secretMatches("Bearer ", ""), false);
});
