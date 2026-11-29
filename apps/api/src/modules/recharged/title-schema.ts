// The player's title in Recharged (docs/adr/0016), created by npm run ops:recharged-titles: dbo.PlayerRechargedTitle,
// shaped like dbo.PlayerActiveTitle (one row per player, no foreign key to dbo.Player), filled with every selected title
// that Recharged shows (no game, or MSC; service.ts rechargedTitle), so no player's title in Recharged changes at the
// switch. One transaction, checked before it ends: the new objects must be exactly the table, its key, its foreign key
// and its default, no other object may disappear, the columns must be the expected ones, and the table must hold
// exactly the selected titles Recharged shows. The copy holds dbo.PlayerActiveTitle until the transaction ends, so no
// title changes between the copy and its check. Without --apply it is a dry run that does all of it and rolls back.
// When the table exists in full it changes nothing and reports the players whose two titles break the rule (none
// unless a title changed between the copy and the release). A one-off migration: deleted once applied (docs/adr/0014).

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql } from "../../db/sql.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { createTitleCatalog } from "../titles/repository.ts";
import { rechargedTitle } from "./service.ts";

export const RECHARGED_TITLE_TABLE = "dbo.PlayerRechargedTitle";

export const CREATE_RECHARGED_TITLE_TABLE_SQL = `CREATE TABLE dbo.PlayerRechargedTitle (
  PlayerId INT NOT NULL CONSTRAINT PK_PlayerRechargedTitle PRIMARY KEY,
  TitleId INT NOT NULL CONSTRAINT FK_PlayerRechargedTitle_Title REFERENCES dbo.PlayerTitle (Id),
  SelectedAtUtc DATETIME2 NOT NULL CONSTRAINT DF_PlayerRechargedTitle_SelectedAtUtc DEFAULT (SYSUTCDATETIME())
);`;

/** Every selected title Recharged shows, with the time it was selected; the website's rows stay as they are. */
export const COPY_SELECTED_TITLES_SQL = `INSERT INTO dbo.PlayerRechargedTitle (PlayerId, TitleId, SelectedAtUtc)
SELECT active.PlayerId, active.TitleId, active.SelectedAtUtc
FROM dbo.PlayerActiveTitle active WITH (TABLOCK, HOLDLOCK)
INNER JOIN dbo.PlayerTitle title ON title.Id = active.TitleId
WHERE title.GameCode IS NULL OR title.GameCode = 'MSC';`;

/** Every object the table brings, as sys.objects names it (schema.name). */
export const EXPECTED_OBJECTS: readonly string[] = [
  RECHARGED_TITLE_TABLE,
  "dbo.PK_PlayerRechargedTitle",
  "dbo.FK_PlayerRechargedTitle_Title",
  "dbo.DF_PlayerRechargedTitle_SelectedAtUtc",
];

/** The table's columns in order, as COLUMNS_QUERY describes them. */
export const EXPECTED_COLUMNS: readonly string[] = [
  "PlayerId int NOT NULL",
  "TitleId int NOT NULL",
  "SelectedAtUtc datetime2(7) NOT NULL",
];

const OBJECTS_QUERY = sql`
  SELECT SCHEMA_NAME(o.schema_id) + N'.' + o.name AS name FROM sys.objects o WHERE o.is_ms_shipped = 0;
`;

const COLUMNS_QUERY = sql`
  SELECT c.name + N' ' + TYPE_NAME(c.user_type_id)
    + CASE WHEN TYPE_NAME(c.user_type_id) = N'datetime2' THEN N'(' + CONVERT(NVARCHAR(10), c.scale) + N')' ELSE N'' END
    + CASE WHEN c.is_nullable = 1 THEN N' NULL' ELSE N' NOT NULL' END
    + CASE WHEN c.is_identity = 1 THEN N' IDENTITY' ELSE N'' END AS description
  FROM sys.columns c
  WHERE c.object_id = OBJECT_ID(N'dbo.PlayerRechargedTitle')
  ORDER BY c.column_id;
`;

const TITLE_ROWS = sql`
  SELECT PlayerId AS player_id, TitleId AS title_id, SelectedAtUtc AS selected_at FROM dbo.PlayerActiveTitle;
  SELECT PlayerId AS player_id, TitleId AS title_id, SelectedAtUtc AS selected_at FROM dbo.PlayerRechargedTitle;
`;

/** A row of either title table. */
export interface TitleRow {
  readonly playerId: number;
  readonly titleId: number;
  readonly selectedAt: Date;
}

/** The players whose website and Recharged titles break the rule, by player id. */
export interface RechargedTitleDifferences {
  /** A website title Recharged shows, but another Recharged title or none. */
  readonly missing: readonly number[];
  /** A Recharged title that Recharged does not show (SMS, MSBL). */
  readonly notShown: readonly number[];
  /** A Recharged title without a website title. */
  readonly withoutWebsiteTitle: readonly number[];
}

export interface RechargedTitlesReport {
  readonly applied: boolean;
  readonly status: "created and filled" | "dry run: created, filled, checked and rolled back" | "nothing to change";
  readonly createdObjects: readonly string[];
  /** dbo.PlayerActiveTitle's rows. */
  readonly websiteTitles: number;
  /** dbo.PlayerRechargedTitle's rows: the copied ones after a change. */
  readonly rechargedTitles: number;
  readonly differences: RechargedTitleDifferences;
}

class DryRun extends Error {
  readonly report: RechargedTitlesReport;

  constructor(report: RechargedTitlesReport) {
    super("Dry run: rolled back.");
    this.name = "DryRun";
    this.report = report;
  }
}

interface NameRecord extends Row {
  name: string;
}

interface ColumnRecord extends Row {
  description: string;
}

interface TitleRecord extends Row {
  player_id: number;
  title_id: number;
  selected_at: Date;
}

const sameList = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

const sorted = (values: Iterable<string>): string[] => [...values].sort((a, b) => a.localeCompare(b));

const rowKey = (row: TitleRow): string =>
  `${String(row.playerId)}:${String(row.titleId)}:${row.selectedAt.toISOString()}`;

async function objectNames(db: Queries): Promise<Set<string>> {
  return new Set((await db.rows<NameRecord>(OBJECTS_QUERY)).map((row) => row.name));
}

async function tableColumns(db: Queries): Promise<string[]> {
  return (await db.rows<ColumnRecord>(COLUMNS_QUERY)).map((row) => row.description);
}

async function titleRows(db: Queries): Promise<{ website: TitleRow[]; recharged: TitleRow[] }> {
  const [website = [], recharged = []] = (await db.sets(TITLE_ROWS)) as TitleRecord[][];
  const toRow = (row: TitleRecord): TitleRow => ({
    playerId: row.player_id,
    titleId: row.title_id,
    selectedAt: row.selected_at,
  });
  return { website: website.map(toRow), recharged: recharged.map(toRow) };
}

/** Whether Recharged shows the title of this id (an id the catalog lacks: no). */
function showsIn(catalog: readonly CatalogTitle[]): (titleId: number) => boolean {
  const byId = new Map(catalog.map((title) => [title.id, title]));
  return (titleId) => rechargedTitle(byId.get(titleId) ?? null) !== null;
}

/** The rows the copy must leave: the website's rows whose title Recharged shows, unchanged. */
export function expectedCopy(catalog: readonly CatalogTitle[], website: readonly TitleRow[]): TitleRow[] {
  const shows = showsIn(catalog);
  return website.filter((row) => shows(row.titleId));
}

/** Where the two tables break the rule (service.ts rechargedTitle, changesRechargedTitle, decideTitlePick). */
export function titleDifferences(
  catalog: readonly CatalogTitle[],
  website: readonly TitleRow[],
  recharged: readonly TitleRow[],
): RechargedTitleDifferences {
  const shows = showsIn(catalog);
  const websiteTitle = new Map(website.map((row) => [row.playerId, row.titleId]));
  const rechargedTitleOf = new Map(recharged.map((row) => [row.playerId, row.titleId]));
  const ids = (rows: readonly TitleRow[]): number[] => rows.map((row) => row.playerId).sort((a, b) => a - b);
  return {
    missing: ids(website.filter((row) => shows(row.titleId) && rechargedTitleOf.get(row.playerId) !== row.titleId)),
    notShown: ids(recharged.filter((row) => !shows(row.titleId))),
    withoutWebsiteTitle: ids(recharged.filter((row) => !websiteTitle.has(row.playerId))),
  };
}

/** What keeps an existing table from being the expected one; empty when it is. */
function existingTableProblems(objects: ReadonlySet<string>, columns: readonly string[]): string[] {
  const problems: string[] = [];
  const missing = EXPECTED_OBJECTS.filter((name) => !objects.has(name));
  if (missing.length) problems.push(`missing ${missing.join(", ")}`);
  if (!sameList(columns, EXPECTED_COLUMNS)) problems.push("other columns");
  return problems;
}

export async function applyRechargedTitles(
  database: Pick<Database, "transaction">,
  options: { readonly apply: boolean },
): Promise<RechargedTitlesReport> {
  try {
    return await database.transaction(async (tx) => {
      const before = await objectNames(tx);
      if (before.has(RECHARGED_TITLE_TABLE)) {
        const problems = existingTableProblems(before, await tableColumns(tx));
        if (problems.length) {
          throw new Error(`${RECHARGED_TITLE_TABLE} exists but differs (${problems.join("; ")}); nothing was changed.`);
        }
        const catalog = await createTitleCatalog(tx).get();
        const { website, recharged } = await titleRows(tx);
        return {
          applied: false,
          status: "nothing to change",
          createdObjects: [],
          websiteTitles: website.length,
          rechargedTitles: recharged.length,
          differences: titleDifferences(catalog, website, recharged),
        };
      }

      await tx.execute(sql.raw(CREATE_RECHARGED_TITLE_TABLE_SQL));
      await tx.execute(sql.raw(COPY_SELECTED_TITLES_SQL));

      const after = await objectNames(tx);
      const created = sorted([...after].filter((name) => !before.has(name)));
      const removed = sorted([...before].filter((name) => !after.has(name)));
      const catalog = await createTitleCatalog(tx).get();
      const { website, recharged } = await titleRows(tx);
      const differences = titleDifferences(catalog, website, recharged);
      const problems: string[] = [];
      if (removed.length) problems.push(`objects disappeared: ${removed.join(", ")}`);
      if (!sameList(created, sorted(EXPECTED_OBJECTS))) problems.push(`new objects: ${created.join(", ")}`);
      if (!sameList(await tableColumns(tx), EXPECTED_COLUMNS)) problems.push("the columns differ");
      if (!sameList(sorted(recharged.map(rowKey)), sorted(expectedCopy(catalog, website).map(rowKey)))) {
        problems.push("the copied rows differ from the selected titles Recharged shows");
      }
      if (differences.missing.length || differences.notShown.length || differences.withoutWebsiteTitle.length) {
        problems.push(`players break the rule: ${JSON.stringify(differences)}`);
      }
      if (problems.length) throw new Error(`Recharged title check failed (${problems.join("; ")}); rolled back.`);

      const report = {
        createdObjects: created,
        websiteTitles: website.length,
        rechargedTitles: recharged.length,
        differences,
      };
      if (!options.apply) {
        throw new DryRun({ applied: false, status: "dry run: created, filled, checked and rolled back", ...report });
      }
      return { applied: true, status: "created and filled", ...report };
    });
  } catch (error) {
    if (error instanceof DryRun) return error.report;
    throw error;
  }
}
