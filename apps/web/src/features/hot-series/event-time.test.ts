import assert from "node:assert/strict";
import { test } from "node:test";
import { UTC_CLOCK, eventTime } from "./event-time.ts";

const START = "2026-12-19T19:30:00Z";
const END = "2026-12-19T21:00:00Z";

test("the page is built with UTC", () => {
  assert.deepEqual(eventTime(START, END, UTC_CLOCK), ["December 19, 2026", "19:30 – 21:00 UTC"]);
});

test("a visitor reads the event in their own time zone and clock, on their own day", () => {
  assert.deepEqual(eventTime(START, END, { timeZone: "Europe/Berlin", hourCycle: "h23" }), [
    "December 19, 2026",
    "20:30 – 22:00 GMT+1",
  ]);
  assert.deepEqual(eventTime(START, END, { timeZone: "America/New_York", hourCycle: "h12" }), [
    "December 19, 2026",
    "2:30 PM – 4:00 PM EST",
  ]);
  assert.deepEqual(eventTime(START, END, { timeZone: "Asia/Tokyo", hourCycle: "h23" }), [
    "December 20, 2026",
    "04:30 – 06:00 GMT+9",
  ]);
});

test("summer time counts by the event's date, and without an end only the start shows", () => {
  assert.deepEqual(eventTime("2026-07-04T18:00:00Z", null, { timeZone: "Europe/Berlin", hourCycle: "h23" }), [
    "July 4, 2026",
    "20:00 GMT+2",
  ]);
});
