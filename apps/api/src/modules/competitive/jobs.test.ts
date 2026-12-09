import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger } from "../../lib/logger.ts";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import type { WhrRunner, WhrRunReport } from "../whr/runner.ts";
import { createCompetitiveJobs } from "./jobs.ts";

function recordingLogger() {
  const lines: { level: string; message: string }[] = [];
  const at =
    (level: string) =>
    (_details: unknown, message?: string): void => {
      lines.push({ level, message: message ?? "" });
    };
  const log: Logger = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
  return { log, lines };
}

const IDLE: WhrRunReport = { status: "idle", games: [], tstRows: 0, legacyStats: null };

function whrRunner(report: () => Promise<WhrRunReport> = () => Promise.resolve(IDLE)) {
  const calls: number[] = [];
  const runner: WhrRunner = {
    run: () => {
      calls.push(Date.now());
      return report();
    },
  };
  return { runner, calls };
}

const events = (statements: readonly RecordedStatement[]) =>
  statements
    .filter((statement) => statement.text.includes("INSERT INTO rocci121_toby.CompetitiveDiscordEvent"))
    .map((statement) => [statement.values[0], JSON.parse(String(statement.values[3])) as unknown]);

/** Lets the jobs' promise chains run (the fake database answers at once). */
async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

test("no jobs listed: nothing starts; unknown names are warned about", () => {
  const { log, lines } = recordingLogger();
  const jobs = createCompetitiveJobs({ database: createFakeDatabase(), log, jobs: ["seasns"] });
  jobs.start();
  assert.deepEqual(jobs.enabled, []);
  assert.deepEqual(
    lines.map((line) => line.level),
    ["warn"],
  );
  jobs.stop();
});

test("a minute runs the season steps, then the mirror sweep, then the WHR runner", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("END AS due")) return [{ due: 0 }];
    return [];
  });
  const whr = whrRunner();
  const { log } = recordingLogger();
  const jobs = createCompetitiveJobs({
    database: db,
    log,
    jobs: ["whr", "mirror", "seasons"],
    whr: whr.runner,
    firstRunMs: 1000,
    intervalMs: 60_000,
  });
  jobs.start();
  assert.deepEqual(jobs.enabled, ["seasons", "mirror", "whr"]);
  context.mock.timers.tick(1000);
  await settle();
  const due = db.statements.findIndex((statement) => statement.text.includes("END AS due"));
  const sweep = db.statements.findIndex((statement) =>
    statement.text.includes("SELECT TOP (@p0) rm.Id AS RatedMatchId"),
  );
  const takeBack = db.statements.findIndex((statement) => statement.text.includes("sync.SyncStatus <> 'rolled_back'"));
  assert.ok(due === 0 && sweep > due && takeBack > sweep);
  assert.equal(whr.calls.length, 1);

  context.mock.timers.tick(60_000);
  await settle();
  assert.equal(whr.calls.length, 2, "the next minute runs again");
  jobs.stop();
});

test("a season step that ran reloads the lists", async () => {
  let changed = 0;
  const db = createFakeDatabase((statement) => {
    const { text } = statement;
    if (text.includes("END AS due")) return [{ due: 1 }];
    if (text.includes("sp_getapplock")) return [{ lock_result: 0 }];
    if (text.includes("SET LifecycleStatus = 'ending'")) return [{ Id: 3, DisplayName: "Chill" }];
    return [];
  });
  const jobs = createCompetitiveJobs({
    database: db,
    log: recordingLogger().log,
    jobs: ["seasons"],
    onSeasonChange: () => (changed += 1),
  });
  await jobs.run("seasons");
  assert.equal(changed, 1);
  assert.deepEqual(events(db.statements), [["season_ending", { season: 3 }]]);
});

test("a failed job is logged and put in the rated log threads under futbot's event name", async () => {
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("END AS due")) throw new Error("Invalid object name");
    return { affected: [1] };
  });
  const { log, lines } = recordingLogger();
  const jobs = createCompetitiveJobs({ database: db, log, jobs: ["seasons"] });
  await jobs.run("seasons");
  assert.deepEqual(events(db.statements), [
    ["log_error", { event: "season.transition_failed", error: "Invalid object name" }],
  ]);
  assert.ok(lines.some((line) => line.level === "error"));
});

test("an unreachable database is only logged: no line for Discord", async () => {
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("SELECT TOP (@p0) rm.Id AS RatedMatchId")) {
      throw Object.assign(new Error("Connection lost"), { code: "ESOCKET" });
    }
    return { affected: [1] };
  });
  const { log, lines } = recordingLogger();
  const jobs = createCompetitiveJobs({ database: db, log, jobs: ["mirror"] });
  await jobs.run("mirror");
  assert.deepEqual(events(db.statements), []);
  assert.deepEqual(
    lines.map((line) => line.level),
    ["warn"],
  );
});

test("a WHR run that changed something leaves futbot's whr.recalc_complete line", async () => {
  const db = createFakeDatabase(() => ({ affected: [1] }));
  const whr = whrRunner(() =>
    Promise.resolve({
      status: "idle",
      games: [],
      tstRows: 0,
      legacyStats: { stampedRows: 2, countedSingles: 2, countedDoubles: 0 },
    }),
  );
  const jobs = createCompetitiveJobs({ database: db, log: recordingLogger().log, jobs: ["whr"], whr: whr.runner });
  await jobs.run("whr");
  assert.deepEqual(events(db.statements), [
    [
      "log_info",
      { event: "whr.recalc_complete", details: { games: "unchanged", legacyStats: "2:1v1=2:2v2=0", tstRows: 0 } },
    ],
  ]);
});

test("a WHR failure leaves futbot's whr.runner_recovery_failed line", async () => {
  const db = createFakeDatabase(() => ({ affected: [1] }));
  const whr = whrRunner(() => Promise.reject(new Error("WHR recalculation failed for game type 1 (1: boom)")));
  const jobs = createCompetitiveJobs({ database: db, log: recordingLogger().log, jobs: ["whr"], whr: whr.runner });
  await jobs.run("whr");
  assert.deepEqual(events(db.statements), [
    ["log_error", { event: "whr.runner_recovery_failed", error: "WHR recalculation failed for game type 1 (1: boom)" }],
  ]);
});

test("a job still running is joined, not started again", async () => {
  let release: (report: WhrRunReport) => void = () => undefined;
  const whr = whrRunner(
    () =>
      new Promise<WhrRunReport>((resolve) => {
        release = resolve;
      }),
  );
  const jobs = createCompetitiveJobs({
    database: createFakeDatabase(() => ({ affected: [1] })),
    log: recordingLogger().log,
    jobs: ["whr"],
    whr: whr.runner,
  });
  const first = jobs.run("whr");
  const second = jobs.run("whr");
  assert.equal(first, second);
  release(IDLE);
  await first;
  assert.equal(whr.calls.length, 1);
});

test("the XP catch-up runs as the job xp; its failure is logged only, never put in the rated log threads", async () => {
  const db = createFakeDatabase();
  const { log, lines } = recordingLogger();
  let runs = 0;
  const jobs = createCompetitiveJobs({
    database: db,
    log,
    jobs: ["xp"],
    xp: {
      catchUp: () => {
        runs += 1;
        return runs === 1 ? Promise.resolve({ reports: 0 }) : Promise.reject(new Error("XP table missing"));
      },
    },
  });
  assert.deepEqual(jobs.enabled, ["xp"]);
  await jobs.run("xp");
  assert.equal(runs, 1);
  await jobs.run("xp");
  assert.equal(runs, 2);
  assert.deepEqual(
    lines.map((line) => [line.level, line.message]),
    [["error", "[competitive] Job failed"]],
  );
  assert.deepEqual(events(db.statements), []);
});
