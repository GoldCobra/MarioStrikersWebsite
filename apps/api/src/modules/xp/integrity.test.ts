import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "../../lib/logger.ts";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { checkXpIntegrity } from "./integrity.ts";
import { createXpService } from "./service.ts";
import { createMemoryXpStore } from "./store.ts";

const ON = { mode: "on" as const, epoch: 1, epochStartedAt: new Date(0), modeChangedAt: new Date(0) };

function database(rows: { total: number; level: number; ledger: number }[], slots: object[] = []) {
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
          [],
          slots,
          [{ entries: rows.length * 2 }],
        ],
      };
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

test("--apply sets each wrong total and level to the ledger and the curve", async () => {
  const store = createMemoryXpStore({ state: ON });
  const xp = createXpService({ store, log: silentLogger });
  const db = database([
    { total: 460, level: 2, ledger: 460 },
    { total: 300, level: 1, ledger: 380 },
  ]);
  const report = await checkXpIntegrity(db, store, xp, true);
  assert.equal(report.status, "repaired");
  assert.deepEqual(report.repaired, { awardsWritten: 0, totalsSet: 1 });
  const updates = db.statements.filter((statement) => statement.text.includes("UPDATE dbo.PlayerXp"));
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0]?.values, [380, 2, 1, 2]);
});
