// The XP system's tables (docs/adr/0022), added once by npm run ops:xp-schema and removed after it ran, as the club
// schema was. Additive only: four new tables and three nullable columns on rocci121_toby.ExternalMatchReport (who
// forfeited, the match's length, the RANKED rules), without foreign keys to the legacy tables. A dry run (the default)
// says what it would do; --apply runs every step in one transaction and checks the result before it commits. It
// refuses when only some of the objects exist, and changes nothing when all do.

import type { Database } from "../../db/database.ts";
import { render, sql, type Statement } from "../../db/sql.ts";

export interface SchemaStep {
  readonly name: string;
  readonly statement: Statement;
}

export const XP_SCHEMA_STEPS: readonly SchemaStep[] = [
  {
    name: "dbo.XpSystemState",
    statement: sql`
      CREATE TABLE dbo.XpSystemState (
        Id                 TINYINT      NOT NULL CONSTRAINT PK_XpSystemState PRIMARY KEY,
        Mode               VARCHAR(8)   NOT NULL CONSTRAINT DF_XpSystemState_Mode DEFAULT ('off'),
        Epoch              INT          NOT NULL CONSTRAINT DF_XpSystemState_Epoch DEFAULT (0),
        EpochStartedAtUtc  DATETIME2(3) NOT NULL,
        ModeChangedAtUtc   DATETIME2(3) NOT NULL,
        UpdatedByDiscordId VARCHAR(20)  NULL,
        CONSTRAINT CK_XpSystemState_Id CHECK (Id = 1),
        CONSTRAINT CK_XpSystemState_Mode CHECK (Mode IN ('off', 'test', 'on')),
        CONSTRAINT CK_XpSystemState_Epoch CHECK (Epoch >= 0)
      );`,
  },
  {
    name: "dbo.XpSystemState row (off, epoch 0)",
    statement: sql`
      INSERT INTO dbo.XpSystemState (Id, Mode, Epoch, EpochStartedAtUtc, ModeChangedAtUtc)
      VALUES (1, 'off', 0, SYSUTCDATETIME(), SYSUTCDATETIME());`,
  },
  {
    name: "dbo.XpTester",
    statement: sql`
      CREATE TABLE dbo.XpTester (
        PlayerId         INT          NOT NULL CONSTRAINT PK_XpTester PRIMARY KEY,
        AddedAtUtc       DATETIME2(0) NOT NULL CONSTRAINT DF_XpTester_AddedAtUtc DEFAULT (SYSUTCDATETIME()),
        AddedByDiscordId VARCHAR(20)  NOT NULL
      );`,
  },
  {
    name: "dbo.PlayerXp",
    statement: sql`
      CREATE TABLE dbo.PlayerXp (
        Epoch        INT          NOT NULL,
        PlayerId     INT          NOT NULL,
        TotalXp      BIGINT       NOT NULL,
        Level        INT          NOT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL,
        CONSTRAINT PK_PlayerXp PRIMARY KEY (Epoch, PlayerId),
        CONSTRAINT CK_PlayerXp_TotalXp CHECK (TotalXp >= 0),
        CONSTRAINT CK_PlayerXp_Level CHECK (Level >= 1)
      );`,
  },
  {
    name: "dbo.PlayerXpEntry",
    statement: sql`
      CREATE TABLE dbo.PlayerXpEntry (
        Id               BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_PlayerXpEntry PRIMARY KEY,
        Epoch            INT            NOT NULL,
        PlayerId         INT            NOT NULL,
        Kind             VARCHAR(24)    NOT NULL,
        SourceRef        VARCHAR(64)    NOT NULL,
        OccurredAtUtc    DATETIME2(0)   NOT NULL,
        XpDay            DATE           NOT NULL,
        OpponentPlayerId INT            NULL,
        DaySlot          TINYINT        NULL,
        Xp               INT            NOT NULL,
        TotalAfter       BIGINT         NOT NULL,
        LevelBefore      INT            NOT NULL,
        LevelAfter       INT            NOT NULL,
        RulesVersion     SMALLINT       NOT NULL,
        Detail           NVARCHAR(1000) NOT NULL,
        CreatedAtUtc     DATETIME2(3)   NOT NULL CONSTRAINT DF_PlayerXpEntry_CreatedAtUtc DEFAULT (SYSUTCDATETIME()),
        CreatedBy        VARCHAR(40)    NOT NULL,
        CONSTRAINT CK_PlayerXpEntry_Xp CHECK (Xp >= 0),
        CONSTRAINT CK_PlayerXpEntry_DaySlot CHECK (DaySlot >= 1),
        CONSTRAINT CK_PlayerXpEntry_Detail CHECK (ISJSON(Detail) = 1)
      );`,
  },
  {
    name: "UX_PlayerXpEntry_Source",
    statement: sql`CREATE UNIQUE INDEX UX_PlayerXpEntry_Source ON dbo.PlayerXpEntry (Epoch, PlayerId, Kind, SourceRef);`,
  },
  {
    name: "UX_PlayerXpEntry_DaySlot",
    statement: sql`
      CREATE UNIQUE INDEX UX_PlayerXpEntry_DaySlot ON dbo.PlayerXpEntry (Epoch, PlayerId, XpDay, DaySlot)
      WHERE DaySlot IS NOT NULL;`,
  },
  {
    name: "IX_PlayerXpEntry_Player",
    statement: sql`
      CREATE INDEX IX_PlayerXpEntry_Player ON dbo.PlayerXpEntry (Epoch, PlayerId, OccurredAtUtc)
      INCLUDE (OpponentPlayerId, Xp);`,
  },
  {
    name: "rocci121_toby.ExternalMatchReport: ForfeitTeam, DurationSeconds, Ruleset",
    statement: sql`
      ALTER TABLE rocci121_toby.ExternalMatchReport ADD
        ForfeitTeam     TINYINT     NULL CONSTRAINT CK_ExternalMatchReport_ForfeitTeam CHECK (ForfeitTeam IN (1, 2)),
        DurationSeconds INT         NULL
          CONSTRAINT CK_ExternalMatchReport_Duration CHECK (DurationSeconds BETWEEN 0 AND 7200),
        Ruleset         VARCHAR(64) NULL;`,
  },
];

/** What exists of the schema: one entry per table or column, null when it is missing. */
const PRESENT = sql`
  SELECT
    OBJECT_ID(N'dbo.XpSystemState', N'U') AS xp_system_state,
    OBJECT_ID(N'dbo.XpTester', N'U') AS xp_tester,
    OBJECT_ID(N'dbo.PlayerXp', N'U') AS player_xp,
    OBJECT_ID(N'dbo.PlayerXpEntry', N'U') AS player_xp_entry,
    COL_LENGTH(N'rocci121_toby.ExternalMatchReport', N'ForfeitTeam') AS forfeit_team,
    COL_LENGTH(N'rocci121_toby.ExternalMatchReport', N'DurationSeconds') AS duration_seconds,
    COL_LENGTH(N'rocci121_toby.ExternalMatchReport', N'Ruleset') AS ruleset;
`;

export type SchemaReport =
  | { readonly status: "exists" }
  | { readonly status: "dry-run"; readonly steps: readonly string[]; readonly statements: readonly string[] }
  | {
      readonly status: "applied";
      readonly steps: readonly string[];
      readonly state: { readonly mode: string; readonly epoch: number };
    };

async function present(db: Pick<Database, "row">): Promise<{ existing: string[]; missing: string[] }> {
  const row = (await db.row<Record<string, unknown>>(PRESENT)) ?? {};
  const names = [
    "xp_system_state",
    "xp_tester",
    "player_xp",
    "player_xp_entry",
    "forfeit_team",
    "duration_seconds",
    "ruleset",
  ];
  return {
    existing: names.filter((name) => row[name] !== null && row[name] !== undefined),
    missing: names.filter((name) => row[name] === null || row[name] === undefined),
  };
}

export async function applyXpSchema(db: Database, apply: boolean): Promise<SchemaReport> {
  const before = await present(db);
  if (!before.missing.length) return { status: "exists" };
  if (before.existing.length) {
    throw new Error(`Part of the XP schema exists already (${before.existing.join(", ")}); nothing was changed.`);
  }
  const steps = XP_SCHEMA_STEPS.map((step) => step.name);
  if (!apply) {
    return {
      status: "dry-run",
      steps,
      statements: XP_SCHEMA_STEPS.map((step) => render(step.statement).text.replace(/\s+/g, " ").trim()),
    };
  }
  const state = await db.transaction(async (tx) => {
    for (const step of XP_SCHEMA_STEPS) await tx.execute(step.statement);
    const after = await present(tx);
    const row = await tx.row<{ state_rows: number; mode: string; epoch: number }>(sql`
      SELECT COUNT(*) AS state_rows, MAX(Mode) AS mode, MAX(Epoch) AS epoch
      FROM dbo.XpSystemState;
    `);
    if (after.missing.length || row?.state_rows !== 1 || row.mode !== "off" || row.epoch !== 0) {
      throw new Error(`The XP schema did not check out (missing: ${after.missing.join(", ") || "none"}); rolled back.`);
    }
    return { mode: row.mode, epoch: row.epoch };
  });
  return { status: "applied", steps, state };
}
