import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { formatAwardMetric, isRechargedPartition, rebuildAwardPartition } from "./awards.ts";

function database(rows: Readonly<Record<string, readonly object[]>> = {}) {
  let nextId = 1;
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text } = statement;
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonAwardResult (")) return [{ id: nextId++ }];
    for (const [needle, answer] of Object.entries(rows)) {
      if (text.includes(needle)) return answer;
    }
    if (/WITH (ranked|candidates|teamAverages|winningPairs) AS/.test(text)) return [];
    return { affected: [1] };
  });
}

const awardCodes = (statements: readonly RecordedStatement[]) =>
  statements
    .filter((statement) => statement.text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonAwardResult ("))
    .map((statement) => statement.values[3]);

test("the awards are deleted and written again: Top 10 by position, ties all get the award", async () => {
  const db = database({
    "WITH ranked AS": [
      { Position: 1, PlayerId: 11, MetricValue: 1234.5678 },
      { Position: 2, PlayerId: 22, MetricValue: 1100 },
    ],
    "SELECT PlayerId, CAST(MatchWins AS DECIMAL(19,4))": [
      { PlayerId: 11, MetricValue: 9 },
      { PlayerId: 22, MetricValue: 9 },
    ],
  });
  const written = await rebuildAwardPartition(db, { seasonId: 3, gameId: 2, mode: "1v1" });
  assert.ok(db.statements[0]?.text.includes("DELETE playerRows"));
  assert.deepEqual(awardCodes(db.statements), ["TOP_10", "TOP_10", "MOST_WINS", "MOST_WINS"]);
  assert.equal(written, 4);
  const top = db.statements.find((statement) =>
    statement.text.includes("INSERT INTO rocci121_toby.CompetitiveSeasonAwardResult ("),
  );
  assert.deepEqual(top?.values.slice(3), ["TOP_10", "Top 10", 1, 1234.5678, "1234.57 ELO", null]);
});

test("MSC 1v1 from season 4 has no Clutch Player and counts a sweep by the report's goals; the rest keep the game rules", async () => {
  assert.equal(isRechargedPartition({ seasonId: 4, gameId: 1, mode: "1v1" }), true);
  assert.equal(isRechargedPartition({ seasonId: 3, gameId: 1, mode: "1v1" }), false);
  assert.equal(isRechargedPartition({ seasonId: 4, gameId: 1, mode: "2v2" }), false);
  const recharged = database();
  await rebuildAwardPartition(recharged, { seasonId: 4, gameId: 1, mode: "1v1" });
  const texts = recharged.statements.map((statement) => statement.text).join("\n");
  assert.ok(!texts.includes("rm.FirstTo - 1"), "no Clutch Player");
  assert.ok(texts.includes("ExternalMatchReport report WITH (READCOMMITTEDLOCK)"));
  const classic = database();
  await rebuildAwardPartition(classic, { seasonId: 3, gameId: 1, mode: "1v1" });
  const classicTexts = classic.statements.map((statement) => statement.text).join("\n");
  assert.ok(classicTexts.includes("= rm.FirstTo - 1"));
  assert.ok(classicTexts.includes("<= rm.FirstTo - 2"));
  assert.ok(!classicTexts.includes("ExternalMatchReport"));
});

test("only 2v2 has a Duo of the Season, with both players in their slots", async () => {
  const db = database({ "WITH winningPairs AS": [{ PlayerId1: 1, PlayerId2: 2, MetricValue: 4 }] });
  await rebuildAwardPartition(db, { seasonId: 4, gameId: 3, mode: "2v2" });
  assert.deepEqual(awardCodes(db.statements), ["DUO_OF_THE_SEASON"]);
  const slots = db.statements.filter((statement) =>
    statement.text.includes("CompetitiveSeasonAwardResultPlayer (AwardResultId"),
  );
  assert.deepEqual(
    slots.map((statement) => statement.values),
    [
      [1, 1, 1],
      [1, 2, 2],
    ],
  );
  const singles = database();
  await rebuildAwardPartition(singles, { seasonId: 4, gameId: 2, mode: "1v1" });
  assert.ok(!singles.statements.some((statement) => statement.text.includes("winningPairs")));
});

test("award metrics read as futbot labelled them", () => {
  assert.equal(formatAwardMetric(5, "wins"), "5 wins");
  assert.equal(formatAwardMetric(1234.5678, "ELO"), "1234.57 ELO");
  assert.equal(formatAwardMetric("x", "sweeps"), "sweeps");
});
