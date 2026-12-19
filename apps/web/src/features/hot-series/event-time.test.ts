import assert from "node:assert/strict";
import { test } from "node:test";
import { eventTime } from "./event-time.ts";

const START = "2026-12-19T19:30:00Z";
const END = "2026-12-19T21:00:00Z";

test("an event reads in the visitor's time zone, on the 24 hour clock and on their own day", () => {
  assert.deepEqual(eventTime(START, END, "UTC"), ["December 19, 2026", "19:30 – 21:00 UTC"]);
  assert.deepEqual(eventTime(START, END, "Europe/Berlin"), ["December 19, 2026", "20:30 – 22:00 GMT+1"]);
  assert.deepEqual(eventTime(START, END, "America/New_York"), ["December 19, 2026", "14:30 – 16:00 EST"]);
  assert.deepEqual(eventTime(START, END, "Asia/Tokyo"), ["December 20, 2026", "04:30 – 06:00 GMT+9"]);
  assert.deepEqual(eventTime(START, END, "Asia/Karachi"), ["December 20, 2026", "00:30 – 02:00 GMT+5"]);
});

test("summer time counts by the event's date, and without an end only the start shows", () => {
  assert.deepEqual(eventTime("2026-07-04T18:00:00Z", null, "Europe/Berlin"), ["July 4, 2026", "20:00 GMT+2"]);
});
