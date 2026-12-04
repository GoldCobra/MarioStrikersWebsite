import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "../../lib/logger.ts";
import type { RatingAttempt } from "../competitive/repository.ts";
import {
  PROFILE_RECHECK_MS,
  RETRY_AFTER_FAILURE_MS,
  SEASON_RECHECK_MS,
  createReportRater,
  type ReportRaterOptions,
} from "./rater.ts";
import type { StoredMatchReport } from "./service.ts";

const REPORT = { id: 7, matchId: "wfc-7" } as StoredMatchReport;

/** Timers by hand: each one waits until the test fires it. */
function harness(outcomes: (RatingAttempt | Error)[], pending: number[][] = []) {
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const rated: number[] = [];
  let reloads = 0;
  let clock = 0;
  const options: ReportRaterOptions = {
    store: {
      rateReport: (reportId) => {
        rated.push(reportId);
        const next = outcomes.shift() ?? { status: "closed" };
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
      pendingReportIds: () => Promise.resolve(pending.shift() ?? []),
    },
    log: silentLogger,
    onRated: () => {
      reloads += 1;
    },
    now: () => clock,
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  const rater = createReportRater(options);
  const live = () => timers.filter((timer) => !timer.cleared);
  /** Fires the one live timer and waits for its sweep. */
  async function fire(): Promise<void> {
    const [timer] = live();
    assert.ok(timer, "a timer is set");
    timer.cleared = true;
    clock += timer.ms;
    timer.run();
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { rater, rated, live, fire, reloads: () => reloads };
}

test("a report rated at once reloads the lists and leaves no timer", async () => {
  const { rater, live, reloads } = harness([{ status: "rated", ratedMatchId: 1 }]);
  assert.deepEqual(await rater.rate(REPORT), { status: "rated", ratedMatchId: 1 });
  assert.equal(reloads(), 1);
  assert.deepEqual(live(), []);
});

test("a report whose season is not activated yet is looked at again every 15 seconds until it is rated", async () => {
  const { rater, rated, live, fire, reloads } = harness(
    [
      { status: "waiting", reason: "season_not_active_yet" },
      { status: "waiting", reason: "season_not_active_yet" },
      { status: "rated", ratedMatchId: 3 },
    ],
    [[7], [7]],
  );
  await rater.rate(REPORT);
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [SEASON_RECHECK_MS],
  );
  await fire();
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [SEASON_RECHECK_MS],
    "still waiting",
  );
  await fire();
  assert.deepEqual(rated, [7, 7, 7]);
  assert.equal(reloads(), 1);
  assert.deepEqual(live(), [], "nothing pending: no timer");
});

test("failures back off 5 s, 15 s, then every minute; a success resets that", async () => {
  const failure = new Error("Connection is closed.");
  const { rater, live, fire } = harness(
    [failure, failure, failure, failure, { status: "rated", ratedMatchId: 2 }],
    [[7], [7], [7], [7]],
  );
  await rater.rate(REPORT);
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [RETRY_AFTER_FAILURE_MS[0]],
  );
  await fire();
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [RETRY_AFTER_FAILURE_MS[1]],
  );
  await fire();
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [RETRY_AFTER_FAILURE_MS[2]],
  );
  await fire();
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [RETRY_AFTER_FAILURE_MS[2]],
    "a minute from then on",
  );
  await fire();
  assert.deepEqual(live(), []);
});

test("a missing profile is looked at every 5 minutes, and at once after a new profile", async () => {
  const { rater, live } = harness([{ status: "waiting", reason: "profile_missing" }]);
  await rater.rate(REPORT);
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [PROFILE_RECHECK_MS],
  );
  rater.sweepSoon();
  assert.deepEqual(
    live().map((timer) => timer.ms),
    [0],
    "the earlier look replaces the later one",
  );
  rater.sweepSoon();
  assert.equal(live().length, 1, "one timer at most");
});

test("the look at start rates what a restart left pending; stop ends every timer", async () => {
  const { rater, rated, live, fire, reloads } = harness(
    [
      { status: "rated", ratedMatchId: 8 },
      { status: "rejected", reason: "season_closed" },
    ],
    [[4, 5]],
  );
  rater.start();
  await fire();
  assert.deepEqual(rated, [4, 5]);
  assert.equal(reloads(), 1);
  assert.deepEqual(live(), []);
  rater.sweepSoon();
  rater.stop();
  assert.deepEqual(live(), []);
  rater.sweepSoon();
  assert.deepEqual(live(), [], "a stopped rater sets no timer");
});
