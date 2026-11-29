import assert from "node:assert/strict";
import test from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import {
  COPY_SELECTED_TITLES_SQL,
  CREATE_RECHARGED_TITLE_TABLE_SQL,
  EXPECTED_COLUMNS,
  EXPECTED_OBJECTS,
  RECHARGED_TITLE_TABLE,
  applyRechargedTitles,
  titleDifferences,
  type TitleRow,
} from "./title-schema.ts";

/** Objects of the database before the change, a few of each kind the bots and the website have. */
const EXISTING = [
  "dbo.Player",
  "dbo.PK_Player",
  "dbo.PlayerActiveTitle",
  "dbo.PlayerTitle",
  "rocci121_toby.RatedMatch",
];
const sorted = (values: readonly string[]): string[] => [...values].sort((a, b) => a.localeCompare(b));
const AT = new Date("2026-11-20T10:00:00.000Z");
const NO_DIFFERENCES = { missing: [], notShown: [], withoutWebsiteTitle: [] };

/** A Free Title, an MSC and an MSBL title. */
const TITLES: readonly CatalogTitle[] = [
  [272, "feeling-so-recharged", "", "free"],
  [281, "msl-2026-spring-champion-msc", "MSC", "msl"],
  [300, "msl-2026-spring-champion-msbl", "MSBL", "msl"],
].map(([id, code, gameCode, category]) => ({
  id: Number(id),
  code: String(code),
  name: String(code).toUpperCase(),
  category: String(category),
  categoryName: String(category),
  categorySort: 1,
  isGlobal: category === "free",
  sortOrder: 1,
  ruleKind: "manual",
  ruleParams: "",
  styleKey: "",
  exclusiveGroup: "",
  exclusiveLevel: 0,
  gameCode: gameCode as CatalogTitle["gameCode"],
  isActive: true,
}));
/** The catalog's rows as titles/repository.ts reads them. */
const CATALOG = TITLES.map((title) => ({
  Id: title.id,
  Code: title.code,
  Name: title.name,
  CategoryCode: title.category,
  SortOrder: title.sortOrder,
  RuleKind: title.ruleKind,
  RuleParams: null,
  StyleKey: null,
  ExclusiveGroup: null,
  ExclusiveLevel: null,
  GameCode: title.gameCode || null,
  IsActive: true,
  CategoryName: title.categoryName,
  CategorySort: title.categorySort,
  IsGlobal: title.isGlobal,
}));

const row = (playerId: number, titleId: number): TitleRow => ({ playerId, titleId, selectedAt: AT });
const record = ({ playerId, titleId, selectedAt }: TitleRow) => ({
  player_id: playerId,
  title_id: titleId,
  selected_at: selectedAt,
});
/** The website's titles: an MSC, an MSBL and a Free Title; the copy leaves the MSC and the Free one. */
const WEBSITE = [row(9, 281), row(17, 300), row(223, 272)];
const COPIED = [row(9, 281), row(223, 272)];

interface Simulation {
  /** sys.objects before the change (the first read) and after it. */
  readonly before?: readonly string[];
  readonly after?: readonly string[];
  readonly columns?: readonly string[];
  readonly website?: readonly TitleRow[];
  readonly recharged?: readonly TitleRow[];
}

function simulate({
  before = EXISTING,
  after = [...EXISTING, ...EXPECTED_OBJECTS],
  columns = EXPECTED_COLUMNS,
  website = WEBSITE,
  recharged = COPIED,
}: Simulation = {}) {
  let objectReads = 0;
  return createFakeDatabase((statement: RecordedStatement) => {
    if (statement.text.includes("FROM sys.objects")) {
      objectReads += 1;
      return (objectReads === 1 ? before : after).map((name) => ({ name }));
    }
    if (statement.text.includes("FROM sys.columns")) return columns.map((description) => ({ description }));
    if (statement.text.includes("INNER JOIN dbo.PlayerTitleCategory")) return CATALOG;
    if (statement.text.includes("FROM dbo.PlayerRechargedTitle;")) {
      return { sets: [website.map(record), recharged.map(record)] };
    }
    return undefined;
  });
}

const changes = (db: { statements: RecordedStatement[] }): RecordedStatement[] =>
  db.statements.filter((statement) => /^(CREATE|INSERT)\b/.test(statement.text));

test("the dry run creates the table, copies the titles Recharged shows and checks it all, then rolls it back", async () => {
  const db = simulate();
  assert.deepEqual(await applyRechargedTitles(db, { apply: false }), {
    applied: false,
    status: "dry run: created, filled, checked and rolled back",
    createdObjects: sorted(EXPECTED_OBJECTS),
    websiteTitles: 3,
    rechargedTitles: 2,
    differences: NO_DIFFERENCES,
  });
  assert.deepEqual(db.transactions, ["begin", "rollback"]);
  assert.deepEqual(
    changes(db).map((statement) => [statement.text, statement.values]),
    [
      [CREATE_RECHARGED_TITLE_TABLE_SQL, []],
      [COPY_SELECTED_TITLES_SQL, []],
    ],
  );
});

test("--apply commits the same checked change", async () => {
  const db = simulate();
  assert.deepEqual(await applyRechargedTitles(db, { apply: true }), {
    applied: true,
    status: "created and filled",
    createdObjects: sorted(EXPECTED_OBJECTS),
    websiteTitles: 3,
    rechargedTitles: 2,
    differences: NO_DIFFERENCES,
  });
  assert.deepEqual(db.transactions, ["begin", "commit"]);
});

test("an existing complete table changes nothing and reports who breaks the rule; another one is refused", async () => {
  // Player 223's Free Title is missing in Recharged, 40 holds an MSBL title there and 41 a title without a website
  // title; 17 keeps the MSC title while the website shows an MSBL one, as the rule wants.
  const complete = simulate({
    before: [...EXISTING, ...EXPECTED_OBJECTS],
    recharged: [row(9, 281), row(17, 281), row(40, 300), row(41, 272)],
  });
  assert.deepEqual(await applyRechargedTitles(complete, { apply: true }), {
    applied: false,
    status: "nothing to change",
    createdObjects: [],
    websiteTitles: 3,
    rechargedTitles: 4,
    differences: { missing: [223], notShown: [40], withoutWebsiteTitle: [40, 41] },
  });
  assert.equal(changes(complete).length, 0);
  assert.deepEqual(complete.transactions, ["begin", "commit"]);

  const missingKey = simulate({ before: [...EXISTING, RECHARGED_TITLE_TABLE] });
  await assert.rejects(
    applyRechargedTitles(missingKey, { apply: true }),
    /exists but differs \(missing dbo\.PK_PlayerRechargedTitle, dbo\.FK_PlayerRechargedTitle_Title, dbo\.DF_PlayerRechargedTitle_SelectedAtUtc\); nothing was changed/,
  );
  const otherColumns = simulate({ before: [...EXISTING, ...EXPECTED_OBJECTS], columns: EXPECTED_COLUMNS.slice(1) });
  await assert.rejects(applyRechargedTitles(otherColumns, { apply: true }), /exists but differs \(other columns\)/);
  assert.equal(changes(missingKey).length + changes(otherColumns).length, 0);
});

test("every check failure rolls the whole change back, even with --apply", async () => {
  const failures: readonly [Simulation, RegExp][] = [
    [{ after: [...EXISTING.slice(1), ...EXPECTED_OBJECTS] }, /objects disappeared: dbo\.Player/],
    [{ after: [...EXISTING, ...EXPECTED_OBJECTS, "dbo.TR_Surprise"] }, /new objects: .*TR_Surprise/],
    [{ after: [...EXISTING, ...EXPECTED_OBJECTS.slice(1)] }, /new objects:/],
    [{ columns: [...EXPECTED_COLUMNS.slice(0, -1), "SelectedAtUtc datetime2(3) NOT NULL"] }, /the columns differ/],
    [{ recharged: COPIED.slice(1) }, /the copied rows differ/],
    [{ recharged: [...COPIED, row(17, 300)] }, /the copied rows differ.*players break the rule/],
    [{ recharged: [row(9, 281), { ...row(223, 272), selectedAt: new Date() }] }, /the copied rows differ/],
  ];
  for (const [simulation, message] of failures) {
    const db = simulate(simulation);
    await assert.rejects(applyRechargedTitles(db, { apply: true }), message);
    assert.deepEqual(db.transactions, ["begin", "rollback"]);
  }
});

test("the rule's differences: what the website shows that Recharged shows must be Recharged's too", () => {
  assert.deepEqual(titleDifferences(TITLES, WEBSITE, COPIED), NO_DIFFERENCES);
  // An MSBL title on the website leaves Recharged's: no difference.
  assert.deepEqual(titleDifferences(TITLES, WEBSITE, [...COPIED, row(17, 281)]), NO_DIFFERENCES);
  assert.deepEqual(titleDifferences(TITLES, WEBSITE, [row(9, 272), row(223, 272)]), {
    missing: [9],
    notShown: [],
    withoutWebsiteTitle: [],
  });
  // A title id the catalog lacks counts as one Recharged does not show.
  assert.deepEqual(titleDifferences(TITLES, [row(5, 999)], [row(5, 999)]), {
    missing: [],
    notShown: [5],
    withoutWebsiteTitle: [],
  });
});

test("the statements only create the table and copy into it: no existing object or row can be touched", () => {
  assert.match(CREATE_RECHARGED_TITLE_TABLE_SQL, /^CREATE TABLE dbo\.PlayerRechargedTitle \(/);
  assert.equal(CREATE_RECHARGED_TITLE_TABLE_SQL.match(/\bCREATE\b/g)?.length, 1);
  assert.match(COPY_SELECTED_TITLES_SQL, /^INSERT INTO dbo\.PlayerRechargedTitle \(PlayerId, TitleId, SelectedAtUtc\)/);
  assert.equal(COPY_SELECTED_TITLES_SQL.match(/\bINSERT\b/g)?.length, 1);
  // Recharged's rule in SQL (service.ts rechargedTitle): no game, or MSC.
  assert.match(COPY_SELECTED_TITLES_SQL, /WHERE title\.GameCode IS NULL OR title\.GameCode = 'MSC';$/);
  for (const statement of [CREATE_RECHARGED_TITLE_TABLE_SQL, COPY_SELECTED_TITLES_SQL]) {
    assert.doesNotMatch(statement, /\b(DROP|ALTER|DELETE|UPDATE|TRUNCATE|MERGE|EXEC|GRANT|DENY)\b/i);
  }
});

test("the expected objects and columns are exactly those the statement declares, shaped like PlayerActiveTitle", () => {
  const constraints = [...CREATE_RECHARGED_TITLE_TABLE_SQL.matchAll(/CONSTRAINT (\w+)/g)].map(
    (match) => `dbo.${match[1] ?? ""}`,
  );
  assert.deepEqual(sorted([RECHARGED_TITLE_TABLE, ...constraints]), sorted(EXPECTED_OBJECTS));
  const declared = [...CREATE_RECHARGED_TITLE_TABLE_SQL.matchAll(/^ {2}(\w+) (?:INT|DATETIME2)\b/gm)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    declared,
    EXPECTED_COLUMNS.map((column) => column.split(" ")[0]),
  );
  // No foreign key to dbo.Player, as dbo.PlayerActiveTitle has none.
  assert.doesNotMatch(CREATE_RECHARGED_TITLE_TABLE_SQL, /REFERENCES dbo\.Player\b/);
  assert.match(CREATE_RECHARGED_TITLE_TABLE_SQL, /REFERENCES dbo\.PlayerTitle \(Id\)/);
});
