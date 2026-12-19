import assert from "node:assert/strict";
import { test } from "node:test";
import { eventTime } from "./event-time.ts";

const START = "2026-12-19T19:30:00Z";
const END = "2026-12-19T21:00:00Z";

test("an event reads in the visitor's time zone, on the 24 hour clock and on their own day", () => {
  assert.deepEqual(eventTime(START, END, "UTC"), ["Dec 19, 2026", "19:30 – 21:00 UTC"]);
  assert.deepEqual(eventTime(START, END, "Europe/Berlin"), ["Dec 19, 2026", "20:30 – 22:00 GMT+1"]);
  assert.deepEqual(eventTime(START, END, "America/New_York"), ["Dec 19, 2026", "14:30 – 16:00 EST"]);
  assert.deepEqual(eventTime(START, END, "Asia/Tokyo"), ["Dec 20, 2026", "04:30 – 06:00 GMT+9"]);
  assert.deepEqual(eventTime(START, END, "Asia/Karachi"), ["Dec 20, 2026", "00:30 – 02:00 GMT+5"]);
  const months = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"].map((month) =>
    eventTime(`2026-${month}-10T12:00:00Z`, null, "UTC")[0].slice(0, 4),
  );
  assert.equal(months.join(""), "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec ");
});

test("summer time counts by the event's date, and without an end only the start shows", () => {
  assert.deepEqual(eventTime("2026-07-04T18:00:00Z", null, "Europe/Berlin"), ["Jul 4, 2026", "20:00 GMT+2"]);
});
