import assert from "node:assert/strict";
import test from "node:test";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { applyXpSchema, XP_SCHEMA_STEPS } from "./schema.ts";

const NONE = {
  xp_system_state: null,
  xp_tester: null,
  player_xp: null,
  player_xp_entry: null,
  forfeit_team: null,
  duration_seconds: null,
  ruleset: null,
};
const ALL = {
  xp_system_state: 1,
  xp_tester: 2,
  player_xp: 3,
  player_xp_entry: 4,
  forfeit_team: 1,
  duration_seconds: 4,
  ruleset: 64,
};

test("the steps: four tables, the switch row off in epoch 0, the ledger's guards, three report columns", () => {
  const text = XP_SCHEMA_STEPS.map((step) => step.statement.strings.join("?")).join("\n");
  for (const fragment of [
    "CREATE TABLE dbo.XpSystemState",
    "VALUES (1, 'off', 0, SYSUTCDATETIME(), SYSUTCDATETIME())",
    "CREATE TABLE dbo.XpTester",
    "CREATE TABLE dbo.PlayerXp (",
    "CREATE TABLE dbo.PlayerXpEntry",
    "CONSTRAINT CK_PlayerXpEntry_Xp CHECK (Xp >= 0)",
    "CREATE UNIQUE INDEX UX_PlayerXpEntry_Source ON dbo.PlayerXpEntry (Epoch, PlayerId, Kind, SourceRef)",
    "WHERE DaySlot IS NOT NULL",
    "ALTER TABLE rocci121_toby.ExternalMatchReport ADD",
  ]) {
    assert.ok(text.includes(fragment), fragment);
  }
  assert.ok(!/REFERENCES/i.test(text), "no foreign keys to the legacy tables");
});

test("a dry run says what it would do and changes nothing", async () => {
  const db = createFakeDatabase(() => [NONE]);
  const report = await applyXpSchema(db, false);
  assert.equal(report.status, "dry-run");
  assert.equal(report.steps.length, XP_SCHEMA_STEPS.length);
  assert.equal(db.statements.length, 1);
  assert.deepEqual(db.transactions, []);
});

test("--apply runs every step in one transaction and checks the result before it commits", async () => {
  let created = false;
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("OBJECT_ID(N'dbo.XpSystemState'")) return [created ? ALL : NONE];
    if (statement.text.includes("COUNT(*) AS state_rows")) return [{ state_rows: 1, mode: "off", epoch: 0 }];
    if (statement.text.includes("ALTER TABLE rocci121_toby.ExternalMatchReport")) created = true;
    return { affected: [0] };
  });
  const report = await applyXpSchema(db, true);
  assert.deepEqual(report, {
    status: "applied",
    steps: XP_SCHEMA_STEPS.map((step) => step.name),
    state: { mode: "off", epoch: 0 },
  });
  assert.deepEqual(db.transactions, ["begin", "commit"]);
});

test("a failed check rolls everything back", async () => {
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("OBJECT_ID(N'dbo.XpSystemState'")) return [NONE];
    if (statement.text.includes("COUNT(*) AS state_rows")) return [{ state_rows: 1, mode: "off", epoch: 0 }];
    return { affected: [0] };
  });
  await assert.rejects(applyXpSchema(db, true), /did not check out/);
  assert.deepEqual(db.transactions, ["begin", "rollback"]);
});

test("nothing happens when the schema exists; a partial one is refused", async () => {
  assert.deepEqual(
    await applyXpSchema(
      createFakeDatabase(() => [ALL]),
      true,
    ),
    { status: "exists" },
  );
  const partial = createFakeDatabase(() => [{ ...NONE, xp_system_state: 1 }]);
  await assert.rejects(applyXpSchema(partial, true), /Part of the XP schema exists already \(xp_system_state\)/);
  assert.deepEqual(partial.transactions, []);
});
