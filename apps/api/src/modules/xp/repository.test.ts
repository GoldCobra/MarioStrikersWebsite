import assert from "node:assert/strict";
import test from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { decideMatchXp, RULES_V1 } from "./rules.ts";
import { sql } from "../../db/sql.ts";
import { createSqlXpStore, TITLE_XP, titleXpLevel } from "./repository.ts";
import type { AwardRequest } from "./store.ts";

const NOW = Date.parse("2026-12-20T19:00:00.000Z");
const STATE_ROW = {
  mode: "on",
  epoch: 1,
  epoch_started_at: new Date(NOW - 86_400_000),
  mode_changed_at: new Date(NOW - 86_400_000),
  updated_by: "900",
};

function request(overrides: Partial<AwardRequest> = {}): AwardRequest {
  return {
    kind: "match",
    sourceRef: "recharged:77",
    playerId: 11,
    opponentPlayerId: 22,
    occurredAt: new Date(NOW - 60_000),
    xpDay: "2026-12-20",
    processedAt: new Date(NOW - 59_000),
    sameOpponentSince: new Date(NOW - 60_000 - 86_400_000),
    createdBy: "rating",
    decide: (history) => {
      const decision = decideMatchXp(
        { won: true, goals: 10, forfeited: false, durationSeconds: null, playedAt: NOW - 60_000 },
        history,
        RULES_V1,
      );
      return { decision, detail: { match_id: "wfc-77", parts: decision.parts } };
    },
    ...overrides,
  };
}

function awardDatabase(
  options: { state?: object; testerSince?: Date | null; existing?: boolean; total?: string } = {},
) {
  return createFakeDatabase((statement: RecordedStatement) => {
    if (statement.text.includes("FROM dbo.XpSystemState WITH (HOLDLOCK, NOWAIT)")) {
      return [{ ...STATE_ROW, ...options.state, tester_since: options.testerSince ?? null }];
    }
    if (statement.text.includes("FROM dbo.PlayerXp WITH (UPDLOCK, HOLDLOCK)")) {
      return {
        sets: [
          [{ total_xp: options.total ?? "8300", level: 24 }],
          options.existing ? [{ found: 1 }] : [],
          [{ slots_used: 0, same_opponent: 0, previous_at: null }],
        ],
      };
    }
    return { affected: [1, 1] };
  });
}

test("an award reads the switch under a shared lock, then locks the player's total, in one transaction", async () => {
  const db = awardDatabase();
  const result = await createSqlXpStore(db).awardPlayer(request());
  assert.deepEqual(result, { kind: "awarded", xp: 460, levelBefore: 24, levelAfter: 25 });
  assert.deepEqual(db.transactions, ["begin", "commit"]);
  const [head, locked, write] = db.statements;
  assert.match(head?.text ?? "", /FROM dbo\.XpSystemState WITH \(HOLDLOCK, NOWAIT\)/);
  assert.match(locked?.text ?? "", /XpDay = CAST\(@p\d+ AS DATE\)\s+AND DaySlot IS NOT NULL\)/);
  assert.match(locked?.text ?? "", /SELECT 1 FROM dbo\.PlayerXp WITH \(UPDLOCK, HOLDLOCK\)/);
  assert.match(locked?.text ?? "", /INSERT INTO dbo\.PlayerXp/);
  assert.match(write?.text ?? "", /INSERT INTO dbo\.PlayerXpEntry/);
  assert.match(write?.text ?? "", /UPDATE dbo\.PlayerXp/);
  // epoch, player, kind, source, played at, day, opponent, slot, XP, total after, levels, rules version, detail, by
  assert.deepEqual(write?.values.slice(0, 13), [
    1,
    11,
    "match",
    "recharged:77",
    new Date(NOW - 60_000),
    "2026-12-20",
    22,
    1,
    460,
    8760,
    24,
    25,
    1,
  ]);
  assert.equal((JSON.parse(String(write.values[13])) as { match_id: string }).match_id, "wfc-77");
  assert.equal(write.values[14], "rating");
});

test("not eligible (off, no tester in test, a tester added later, rated before the switch): nothing written", async () => {
  const off = awardDatabase({ state: { mode: "off" } });
  assert.deepEqual(await createSqlXpStore(off).awardPlayer(request()), { kind: "not_eligible" });
  assert.equal(off.statements.length, 1);
  const test = awardDatabase({ state: { mode: "test" }, testerSince: null });
  assert.deepEqual(await createSqlXpStore(test).awardPlayer(request()), { kind: "not_eligible" });
  const tester = awardDatabase({ state: { mode: "test" }, testerSince: new Date(NOW - 86_400_000) });
  assert.equal((await createSqlXpStore(tester).awardPlayer(request())).kind, "awarded");
  // Added after the match was rated: adding a tester pays nothing retroactively.
  const later = awardDatabase({ state: { mode: "test" }, testerSince: new Date(NOW - 30_000) });
  assert.deepEqual(await createSqlXpStore(later).awardPlayer(request()), { kind: "not_eligible" });
  const late = awardDatabase({ state: { mode_changed_at: new Date(NOW) } });
  assert.deepEqual(await createSqlXpStore(late).awardPlayer(request()), { kind: "not_eligible" });
});

test("an entry the source already has is never written twice", async () => {
  const db = awardDatabase({ existing: true });
  assert.deepEqual(await createSqlXpStore(db).awardPlayer(request()), { kind: "already" });
  assert.equal(db.statements.length, 2);
});

test("a duplicate key on the source means done before", async () => {
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("FROM dbo.XpSystemState WITH (HOLDLOCK, NOWAIT)")) {
      return [{ ...STATE_ROW, tester_since: null }];
    }
    if (statement.text.includes("WITH (UPDLOCK, HOLDLOCK)")) {
      return { sets: [[{ total_xp: "0", level: 1 }], [], [{ slots_used: 0, same_opponent: 0, previous_at: null }]] };
    }
    const error = Object.assign(
      new Error(
        "Cannot insert duplicate key row in object 'dbo.PlayerXpEntry' with unique index 'UX_PlayerXpEntry_Source'.",
      ),
      { number: 2601 },
    );
    throw error;
  });
  assert.deepEqual(await createSqlXpStore(db).awardPlayer(request()), { kind: "already" });
});

test("the views of some players: state, testers, totals, today's slots, the source's entries", async () => {
  const db = createFakeDatabase(() => ({
    sets: [
      [STATE_ROW],
      [{ player_id: 22, added_at: new Date(NOW - 1_000) }],
      [{ player_id: 11, total_xp: "460", level: 2 }],
      [{ player_id: 11, slots: 1 }],
      [
        {
          player_id: 11,
          kind: "match",
          source_ref: "recharged:77",
          occurred_at: new Date(NOW),
          xp_day: "2026-12-20",
          opponent_player_id: 22,
          day_slot: 1,
          xp: 460,
          total_after: "460",
          level_before: 1,
          level_after: 2,
          rules_version: 1,
          detail: '{"reason":null}',
          created_at: new Date(NOW),
          created_by: "rating",
        },
      ],
    ],
  }));
  const views = await createSqlXpStore(db).readViews([11, 22, 11], "2026-12-20", "recharged:77");
  assert.equal(views.state.mode, "on");
  assert.deepEqual([...views.testers], [22]);
  assert.equal(views.testerSince.get(22)?.getTime(), NOW - 1_000);
  assert.deepEqual(views.totals.get(11), { totalXp: 460, level: 2 });
  assert.equal(views.slotsUsed.get(11), 1);
  assert.equal(views.entries.get(11)?.xp, 460);
  assert.deepEqual(views.entries.get(11)?.detail, { reason: null });
  assert.deepEqual(db.statements[0]?.values.slice(0, 2), [11, 22]);
});

test("a mode change moves the change time only when the mode changes, and never to on before the go-live", async () => {
  const db = createFakeDatabase(() => [{ ...STATE_ROW, mode: "test" }]);
  const state = await createSqlXpStore(db).setMode("test", "900");
  assert.equal(state.mode, "test");
  const text = db.statements[0]?.text ?? "";
  assert.match(text, /WHERE Id = 1 AND Mode <> @p\d+ AND NOT \(@p\d+ = 'on' AND Epoch = 0\)/);
  assert.match(text, /ModeChangedAtUtc = SYSUTCDATETIME\(\)/);
});

test("the XP behind a player's titles: the current epoch's, before the go-live only a tester's in test mode", async () => {
  const db = createFakeDatabase(() => []);
  await db.sets(sql`DECLARE @playerId INT = ${11}; ${TITLE_XP}`);
  const text = (db.statements[0]?.text ?? "").replace(/\s+/g, " ").trim();
  assert.equal(
    text,
    "DECLARE @playerId INT = @p0; SELECT total.TotalXp AS total_xp FROM dbo.PlayerXp total " +
      "INNER JOIN dbo.XpSystemState state ON state.Id = 1 AND state.Epoch = total.Epoch " +
      "WHERE total.PlayerId = @playerId AND total.TotalXp > 0 " +
      "AND (state.Epoch > 0 OR (state.Mode = 'test' " +
      "AND EXISTS (SELECT 1 FROM dbo.XpTester tester WHERE tester.PlayerId = total.PlayerId)));",
  );
  // BIGINT totals arrive as strings; no row is no level.
  assert.equal(titleXpLevel([{ total_xp: "4240" }]), 13);
  assert.equal(titleXpLevel([{ total_xp: "2647650" }]), 999);
  assert.equal(titleXpLevel([]), null);
});

test("the go-live happens once: epoch 1, on, both times now", async () => {
  const done = createFakeDatabase(() => [{ ...STATE_ROW, changed: 1 }]);
  assert.equal((await createSqlXpStore(done).goLive("900"))?.epoch, 1);
  assert.match(done.statements[0]?.text ?? "", /WHERE Id = 1 AND Epoch = 0/);
  const again = createFakeDatabase(() => [{ ...STATE_ROW, changed: 0 }]);
  assert.equal(await createSqlXpStore(again).goLive("900"), null);
});

test("the catch-up's reports: counted, rated since the window and the switch, missing an eligible player's entry", async () => {
  const db = createFakeDatabase(() => [{ report_id: 5 }, { report_id: 9 }]);
  assert.deepEqual(await createSqlXpStore(db).missingReportIds(new Date(NOW - 1000), 200), [5, 9]);
  const text = db.statements[0]?.text ?? "";
  assert.match(text, /rm\.Status = 'completed'/);
  assert.match(text, /r\.ProcessedAtUtc >= @since AND r\.PlayedAtUtc >= @epochStart/);
  assert.match(text, /@mode = 'on' OR EXISTS \(\s*SELECT 1 FROM dbo\.XpTester tester/);
  assert.match(text, /tester\.AddedAtUtc <= r\.ProcessedAtUtc/);
  assert.match(text, /e\.SourceRef = CONCAT\('recharged:', r\.Id\)/);
});
