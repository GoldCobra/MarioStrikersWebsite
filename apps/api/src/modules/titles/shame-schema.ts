// The titles of shame's table (docs/adr/0021), created by npm run ops:shame-title-schema: dbo.PlayerShameTitle, the
// title of shame a moderator forced on a player, until when the player cannot change their title, why and by whom
// (shame.ts). One row per player, shaped like dbo.PlayerActiveTitle (no foreign key to dbo.Player, no trigger: a
// moderator's change is no activity of the player). Additive only: one new table, nothing existing changes. One
// transaction, checked before it ends: the new objects must be exactly the expected ones (the table with its key,
// foreign key, check and default), no other object may disappear, and the table must have the expected columns and no
// row. Without --apply it is a dry run that does all of it and rolls back. When the table exists in full it changes
// nothing; when it exists otherwise it refuses. A one-off migration: deleted once applied (docs/adr/0014).

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql } from "../../db/sql.ts";

export const SHAME_TITLE_TABLE = "dbo.PlayerShameTitle";

export const CREATE_SHAME_TITLE_TABLE_SQL = `CREATE TABLE dbo.PlayerShameTitle (
  PlayerId INT NOT NULL CONSTRAINT PK_PlayerShameTitle PRIMARY KEY,
  TitleId INT NOT NULL CONSTRAINT FK_PlayerShameTitle_Title REFERENCES dbo.PlayerTitle (Id),
  LockedUntilUtc DATETIME2(0) NOT NULL,
  Reason NVARCHAR(200) NULL,
  ModeratorDiscordId VARCHAR(20) NOT NULL CONSTRAINT CK_PlayerShameTitle_ModeratorDiscordId CHECK (
    LEN(ModeratorDiscordId) BETWEEN 15 AND 20 AND ModeratorDiscordId NOT LIKE '%[^0-9]%'),
  AssignedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PlayerShameTitle_AssignedAtUtc DEFAULT (SYSUTCDATETIME())
);`;

/** Every object the table brings, as sys.objects names it (schema.name). */
export const EXPECTED_OBJECTS: readonly string[] = [
  SHAME_TITLE_TABLE,
  "dbo.PK_PlayerShameTitle",
  "dbo.FK_PlayerShameTitle_Title",
  "dbo.CK_PlayerShameTitle_ModeratorDiscordId",
  "dbo.DF_PlayerShameTitle_AssignedAtUtc",
];

/** The table's columns in order, as COLUMNS_QUERY describes them. */
export const EXPECTED_COLUMNS: readonly string[] = [
  "PlayerId int NOT NULL",
  "TitleId int NOT NULL",
  "LockedUntilUtc datetime2(0) NOT NULL",
  "Reason nvarchar(200) NULL COLLATE Latin1_General_100_CI_AS",
  "ModeratorDiscordId varchar(20) NOT NULL COLLATE Latin1_General_100_CI_AS",
  "AssignedAtUtc datetime2(3) NOT NULL",
];

const OBJECTS_QUERY = sql`
  SELECT SCHEMA_NAME(o.schema_id) + N'.' + o.name AS name FROM sys.objects o WHERE o.is_ms_shipped = 0;
`;

const COLUMNS_QUERY = sql`
  SELECT c.name + N' ' + TYPE_NAME(c.user_type_id)
    + CASE
        WHEN TYPE_NAME(c.user_type_id) = N'varchar' THEN N'(' + CONVERT(NVARCHAR(10), c.max_length) + N')'
        WHEN TYPE_NAME(c.user_type_id) = N'nvarchar' THEN N'(' + CONVERT(NVARCHAR(10), c.max_length / 2) + N')'
        WHEN TYPE_NAME(c.user_type_id) = N'datetime2' THEN N'(' + CONVERT(NVARCHAR(10), c.scale) + N')'
        ELSE N''
      END
    + CASE WHEN c.is_nullable = 1 THEN N' NULL' ELSE N' NOT NULL' END
    + CASE WHEN c.is_identity = 1 THEN N' IDENTITY' ELSE N'' END
    + ISNULL(N' COLLATE ' + c.collation_name, N'') AS description
  FROM sys.columns c
  WHERE c.object_id = OBJECT_ID(N'dbo.PlayerShameTitle')
  ORDER BY c.column_id;
`;

export interface ShameTitleSchemaReport {
  readonly applied: boolean;
  readonly status: "created" | "dry run: created, checked and rolled back" | "nothing to change";
  readonly createdObjects: readonly string[];
}

class DryRun extends Error {
  readonly report: ShameTitleSchemaReport;

  constructor(report: ShameTitleSchemaReport) {
    super("Dry run: rolled back.");
    this.name = "DryRun";
    this.report = report;
  }
}

async function objectNames(db: Queries): Promise<Set<string>> {
  const rows = await db.rows<Row & { name: string }>(OBJECTS_QUERY);
  return new Set(rows.map((row) => row.name));
}

async function tableColumns(db: Queries): Promise<string[]> {
  const rows = await db.rows<Row & { description: string }>(COLUMNS_QUERY);
  return rows.map((row) => row.description);
}

/** The new table's rows; null when the count could not be read (never 0 by mistake). */
async function shameRows(db: Queries): Promise<number | null> {
  const row = await db.row<Row & { shame_rows: number }>(sql`SELECT COUNT(*) AS shame_rows FROM dbo.PlayerShameTitle;`);
  return row ? row.shame_rows : null;
}

const sameList = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

const sorted = (values: Iterable<string>): string[] => [...values].sort((a, b) => a.localeCompare(b));

/** What keeps an existing table from being the expected one; empty when it is. */
function existingTableProblems(objects: ReadonlySet<string>, columns: readonly string[]): string[] {
  const problems: string[] = [];
  const missing = EXPECTED_OBJECTS.filter((name) => !objects.has(name));
  if (missing.length) problems.push(`missing ${missing.join(", ")}`);
  if (!sameList(columns, EXPECTED_COLUMNS)) problems.push("other columns");
  return problems;
}

export async function applyShameTitleSchema(
  database: Pick<Database, "transaction">,
  options: { readonly apply: boolean },
): Promise<ShameTitleSchemaReport> {
  try {
    return await database.transaction(async (tx) => {
      const before = await objectNames(tx);
      if (before.has(SHAME_TITLE_TABLE)) {
        const problems = existingTableProblems(before, await tableColumns(tx));
        if (problems.length) {
          throw new Error(`${SHAME_TITLE_TABLE} exists but differs (${problems.join("; ")}); nothing was changed.`);
        }
        return { applied: false, status: "nothing to change", createdObjects: [] };
      }

      await tx.execute(sql.raw(CREATE_SHAME_TITLE_TABLE_SQL));

      const after = await objectNames(tx);
      const created = sorted([...after].filter((name) => !before.has(name)));
      const removed = sorted([...before].filter((name) => !after.has(name)));
      const problems: string[] = [];
      if (removed.length) problems.push(`objects disappeared: ${removed.join(", ")}`);
      if (!sameList(created, sorted(EXPECTED_OBJECTS))) problems.push(`new objects: ${created.join(", ")}`);
      if (!sameList(await tableColumns(tx), EXPECTED_COLUMNS)) problems.push("the columns differ");
      if ((await shameRows(tx)) !== 0) problems.push("the new table is not empty");
      if (problems.length) throw new Error(`Shame title schema check failed (${problems.join("; ")}); rolled back.`);

      if (!options.apply) {
        throw new DryRun({
          applied: false,
          status: "dry run: created, checked and rolled back",
          createdObjects: created,
        });
      }
      return { applied: true, status: "created", createdObjects: created };
    });
  } catch (error) {
    if (error instanceof DryRun) return error.report;
    throw error;
  }
}
