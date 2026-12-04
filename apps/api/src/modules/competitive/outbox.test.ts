import assert from "node:assert/strict";
import { test } from "node:test";
import mssql from "mssql";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { DETAIL_LIMIT, detailText, queueDiscordEvent } from "./outbox.ts";

test("an event is one row: its kind, season, match and the detail as JSON", async () => {
  const db = createFakeDatabase(() => ({ affected: [1] }));
  await queueDiscordEvent(db, "match_cancelled", { seasonId: 3, ratedMatchId: 501, detail: { matchCode: "q-501" } });
  await queueDiscordEvent(db, "season_activated", { seasonId: 4 });
  const [cancelled, activated] = db.statements;
  assert.deepEqual(cancelled?.values, ["match_cancelled", 3, 501, '{"matchCode":"q-501"}']);
  assert.deepEqual(cancelled.types, [mssql.VarChar(20), mssql.Int, mssql.Int, mssql.NVarChar(DETAIL_LIMIT)]);
  assert.deepEqual(activated?.values, ["season_activated", 4, null, null]);
});

test("a detail longer than the column has its texts cut and stays JSON, so an event never rolls its step back", () => {
  const text = detailText({ event: "whr.runner_recovery_failed", error: "x".repeat(2000) }) ?? "";
  assert.ok(text.length <= DETAIL_LIMIT);
  const parsed = JSON.parse(text) as { event: string; error: string };
  assert.equal(parsed.event, "whr.runner_recovery_failed");
  assert.equal(parsed.error.length, 500);
  assert.ok(parsed.error.endsWith("…"));
  assert.equal(detailText(null), null);
  assert.equal(detailText({ season: 3 }), '{"season":3}');
});
