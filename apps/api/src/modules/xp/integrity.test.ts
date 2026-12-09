import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "../../lib/logger.ts";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { checkXpIntegrity } from "./integrity.ts";
import { createXpService } from "./service.ts";
import { createMemoryXpStore } from "./store.ts";

const ON = { mode: "on" as const, epoch: 1, epochStartedAt: new Date(0), modeChangedAt: new Date(0) };

function database(
  rows: { total: number; level: number; ledger: number }[],
  slots: object[] = [],
  orphans: object[] = [],
  ledgers: Record<number, number> = {},
) {
  return createFakeDatabase((statement) => {
    if (statement.text.includes("FROM dbo.PlayerXp p")) {
      return {
        sets: [
          rows.map((row, index) => ({
            player_id: index + 1,
            total_xp: row.total,
            level: row.level,
            ledger: row.ledger,
          })),
          orphans,
          slots,
          [{ entries: rows.length * 2 }],
        ],
      };
    }
    // One player's repair: the switch row (shared lock), the total locked or created, the ledger's sum under the lock.
    if (statement.text.includes("SELECT Mode FROM dbo.XpSystemState WITH (HOLDLOCK)")) {
      const playerId = Number(statement.values[1]);
      return { sets: [[{ mode: "on" }], [{ ledger: ledgers[playerId] ?? 0 }]] };
    }
    return { affected: [1] };
  });
}

test("the check reads only and names every wrong total, level and day", async () => {
  const store = createMemoryXpStore({ state: ON });
  const xp = createXpService({ store, log: silentLogger });
  const db = database(
    [
      { total: 460, level: 2, ledger: 460 },
      { total: 300, level: 1, ledger: 380 },
      { total: 9_050, level: 25, ledger: 9_050 },
    ],
    [{ player_id: 1, xp_day: "2026-12-20", slots: "1,3" }],
  );
  const report = await checkXpIntegrity(db, store, xp, false);
  assert.equal(report.status, "checked");
  assert.deepEqual(report.totalMismatches, [{ playerId: 2, stored: 300, ledger: 380 }]);
  assert.deepEqual(report.levelMismatches, [{ playerId: 3, stored: 25, curve: 26 }]);
  assert.deepEqual(report.daySlotProblems, [{ playerId: 1, xpDay: "2026-12-20", slots: "1,3" }]);
  assert.equal(report.missingAwards, 0);
  assert.ok(
    db.statements.every((statement) => !/UPDATE|INSERT|DELETE/.test(statement.text)),
    "read-only",
  );
});

test("--apply sets each wrong or missing total to the ledger under the awards' locks, one player at a time", async () => {
  const store = createMemoryXpStore({ state: ON });
  const xp = createXpService({ store, log: silentLogger });
  const db = database(
    [
      { total: 460, level: 2, ledger: 460 },
      { total: 300, level: 1, ledger: 380 },
    ],
    [],
    [{ player_id: 7 }],
    { 2: 380, 7: 120 },
  );
  const report = await checkXpIntegrity(db, store, xp, true);
  assert.equal(report.status, "repaired");
  assert.deepEqual(report.repaired, { awardsWritten: 0, awardsFailed: 0, totalsSet: 2 });
  assert.deepEqual(db.transactions, ["begin", "commit", "begin", "commit"]);
  const repairs = db.statements.filter((statement) => statement.text.includes("WITH (UPDLOCK, HOLDLOCK)"));
  assert.equal(repairs.length, 2);
  assert.match(repairs[0]?.text ?? "", /INSERT INTO dbo\.PlayerXp/, "a player without a total gets one");
  const updates = db.statements.filter((statement) => statement.text.includes("UPDATE dbo.PlayerXp"));
  assert.deepEqual(
    updates.map((statement) => statement.values),
    [
      [380, 2, 1, 2],
      [120, 1, 1, 7],
    ],
  );
});

test("--apply counts a report that cannot be awarded and goes on", async () => {
  const facts = {
    reportId: 5,
    matchId: "wfc-5",
    playedAt: new Date(1_000),
    processedAt: new Date(2_000),
    matchStatus: "completed",
    isMsc1v1: true,
    forfeitTeam: null,
    durationSeconds: 300,
    ruleset: null,
    sides: [
      { team: 1, playerId: 1, score: 1, goals: 10 },
      { team: 2, playerId: 2, score: 0, goals: 3 },
    ],
  };
  const store = createMemoryXpStore({ state: ON, reports: (id) => (id === 5 ? facts : null), reportIds: () => [5] });
  const failing = { ...store, awardPlayer: () => Promise.reject(new Error("database gone")) };
  const xp = createXpService({ store: failing, log: silentLogger });
  const report = await checkXpIntegrity(database([]), failing, xp, true);
  assert.deepEqual(report.repaired, { awardsWritten: 0, awardsFailed: 1, totalsSet: 0 });
});
