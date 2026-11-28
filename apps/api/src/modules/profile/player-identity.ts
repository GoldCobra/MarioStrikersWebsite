// The one routine that creates player profiles, dbo.EnsurePlayer, and the check CK_Player_DiscordID that keeps
// dbo.Player.DiscordID a bare Discord id (docs/adr/0017). The website owns both, because it owns profile editing;
// npm run ops:player-identity creates them (ops/player-identity.ts).
//
// It is permanent and can run again: the procedure is CREATE OR ALTER, and the check is added only when it is
// missing (one that exists must be the same rule, trusted and enabled). Without --apply it is a dry run in
// transactions that are all rolled back: the change itself; the procedure with the calls that write; and the
// procedure with each refused call alone, because a refusal ends the transaction it runs in. The change holds
// dbo.Player's schema lock, so it does nothing else; the calls only lock the ids they use. With --apply the change
// is committed alone, then checked with calls that write nothing or are rolled back, including two sessions that
// create the same new profile at once: another session cannot see a procedure before it is committed.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { sqlErrorNumber } from "../../lib/sql-errors.ts";

/** The check (15 to 20 digits, compared byte by byte: no collation-dependent ranges, no trailing spaces). */
export const ADD_DISCORD_ID_CHECK_SQL = `ALTER TABLE dbo.Player WITH CHECK ADD CONSTRAINT CK_Player_DiscordID
  CHECK (LEN(DiscordID) BETWEEN 15 AND 20 AND DiscordID COLLATE Latin1_General_100_BIN2 NOT LIKE N'%[^0-9]%');`;

/**
 * Find or create: it never changes a profile that exists. Its SET options end with the procedure, so the API's rule
 * that no statement changes a pooled connection's settings still holds (db/database.ts).
 */
export const ENSURE_PLAYER_SQL = `CREATE OR ALTER PROCEDURE dbo.EnsurePlayer
    @DiscordId NVARCHAR(25),   -- bare snowflake, 15–20 digits
    @Name      NVARCHAR(100),  -- the caller's name for a NEW profile (docs/adr/0017); ignored when the profile exists
    @Source    VARCHAR(32)     -- 'website-login', 'website-profile', 'futbot-queue', 'futbot-report', later 'recharged-login'
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    IF @DiscordId IS NULL OR LEN(@DiscordId) NOT BETWEEN 15 AND 20
       OR @DiscordId COLLATE Latin1_General_100_BIN2 LIKE N'%[^0-9]%'
        THROW 51100, N'EnsurePlayer: the Discord id must be 15 to 20 digits.', 1;
    IF NULLIF(LTRIM(RTRIM(@Source)), '') IS NULL
        THROW 51101, N'EnsurePlayer: a source is required.', 1;
    SET @Name = NULLIF(LTRIM(RTRIM(@Name)), N'');
    IF @Name IS NULL SET @Name = N'Player ' + @DiscordId;

    DECLARE @PlayerId INT, @Created BIT = 0;
    BEGIN TRANSACTION;
        SELECT @PlayerId = ID FROM dbo.Player WITH (UPDLOCK, HOLDLOCK) WHERE DiscordID = @DiscordId;
        IF @PlayerId IS NULL
        BEGIN
            INSERT INTO dbo.Player (Name, DiscordID) VALUES (@Name, @DiscordId);
            SET @PlayerId = CONVERT(INT, SCOPE_IDENTITY());
            SET @Created = 1;
            DECLARE @Log NVARCHAR(4000) =
                (SELECT @DiscordId AS discord_id, @Name AS name, @Source AS source FOR JSON PATH, WITHOUT_ARRAY_WRAPPER);
            INSERT INTO dbo.CommandLog (Command, Parameters) VALUES (N'EnsurePlayer', @Log);
        END;
    COMMIT TRANSACTION;
    SELECT @PlayerId AS PlayerId, @Created AS Created;
END;`;

/**
 * A check's rule as SQL Server keeps it (sys.check_constraints.definition), reduced to what decides it: without
 * brackets, parentheses, spaces, case and N prefixes. SQL Server writes BETWEEN as two comparisons and NOT LIKE as
 * NOT … like.
 */
export function checkRule(definition: string): string {
  return definition
    .toLowerCase()
    .replace(/n'/g, "'")
    .replace(/[\s()[\]]/g, "");
}

export const EXPECTED_CHECK_RULE =
  "lendiscordid>=15andlendiscordid<=20andnotdiscordidcollatelatin1_general_100_bin2like'%^0-9%'";

/** The source the checks' own calls log (rolled back with them). */
export const CHECK_SOURCE = "ops:player-identity";

/** Discord ids no profile has (checked before they are used): the checks' new profiles, never committed. */
export const CHECK_IDS = {
  created: "100000000000000001",
  blankName: "100000000000000002",
  concurrent: "100000000000000003",
} as const;

export interface RefusedCall {
  readonly label: string;
  readonly discordId: string | null;
  readonly source: string;
  /** The error number the procedure must end with, before it writes anything. */
  readonly number: number;
}

export function refusedCalls(existingDiscordId: string): readonly RefusedCall[] {
  return [
    { label: "letters", discordId: "abc", source: CHECK_SOURCE, number: 51100 },
    { label: "a mention", discordId: `<@${existingDiscordId}>`, source: CHECK_SOURCE, number: 51100 },
    { label: "14 digits", discordId: "10000000000000", source: CHECK_SOURCE, number: 51100 },
    { label: "21 digits", discordId: "100000000000000000000", source: CHECK_SOURCE, number: 51100 },
    { label: "a trailing space", discordId: `${CHECK_IDS.created} `, source: CHECK_SOURCE, number: 51100 },
    { label: "no id", discordId: null, source: CHECK_SOURCE, number: 51100 },
    { label: "a blank source", discordId: CHECK_IDS.created, source: "  ", number: 51101 },
  ];
}

export interface PlayerIdentityReport {
  readonly applied: boolean;
  readonly status: "applied and checked" | "dry run: created, checked and rolled back";
  /** Whether the run added the check or found it in place. */
  readonly constraint: "added" | "in place";
  /** Whether the procedure was new or its text replaced. */
  readonly procedure: "created" | "replaced";
  /** The check as SQL Server keeps it. */
  readonly definition: string;
  readonly checks: readonly string[];
}

export interface PlayerIdentityOptions {
  readonly apply: boolean;
  /** The Discord id of an existing profile for the "finds, never changes" check; default the lowest player id's. */
  readonly existingDiscordId?: string;
  /** How long the second session must wait for the first in the concurrency check (default 1 s). */
  readonly waitMs?: number;
}

interface StateRecord extends Row {
  procedure_id: number | null;
  check_definition: string | null;
  check_not_trusted: boolean | null;
  check_disabled: boolean | null;
}

interface PlayerRecord extends Row {
  player_id: number;
  discord_id: string;
  name: string;
}

interface EnsureRecord extends Row {
  PlayerId: number | null;
  Created: boolean | null;
}

interface LogRecord extends Row {
  parameters: string;
}

interface MarkRecord extends Row {
  last_id: number | null;
}

const NO_STATE: StateRecord = {
  procedure_id: null,
  check_definition: null,
  check_not_trusted: null,
  check_disabled: null,
};

const STATE_QUERY = sql`
  SELECT OBJECT_ID(N'dbo.EnsurePlayer', N'P') AS procedure_id, cc.definition AS check_definition,
    cc.is_not_trusted AS check_not_trusted, cc.is_disabled AS check_disabled
  FROM (SELECT 1 AS one) AS base
  LEFT JOIN sys.check_constraints cc
    ON cc.name = N'CK_Player_DiscordID' AND cc.parent_object_id = OBJECT_ID(N'dbo.Player');
`;

const fail = (message: string): never => {
  throw new Error(`EnsurePlayer check failed: ${message}`);
};

/** Thrown to roll a transaction back on purpose; carries what the work found. */
class Rollback<T> extends Error {
  readonly value: T;

  constructor(value: T) {
    super("Rolled back on purpose.");
    this.name = "Rollback";
    this.value = value;
  }
}

/** `work` in a transaction that is always rolled back; its result survives the rollback. */
async function rolledBack<T>(database: Pick<Database, "transaction">, work: (tx: Queries) => Promise<T>): Promise<T> {
  try {
    await database.transaction(async (tx) => {
      throw new Rollback(await work(tx));
    });
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    throw error;
  }
  throw new Error("The transaction was not rolled back.");
}

const ensure = (
  db: Queries,
  discordId: string | null,
  name: string,
  source: string,
): Promise<EnsureRecord | undefined> =>
  db.row<EnsureRecord>(sql`
    EXEC dbo.EnsurePlayer @DiscordId = ${t.nvarchar(discordId, 25)}, @Name = ${t.nvarchar(name, 100)},
      @Source = ${t.varchar(source, 32)};
  `);

const readState = async (db: Queries): Promise<StateRecord> => (await db.row<StateRecord>(STATE_QUERY)) ?? NO_STATE;

function playerOf(db: Queries, discordId: string): Promise<PlayerRecord | undefined> {
  return db.row<PlayerRecord>(sql`
    SELECT ID AS player_id, DiscordID AS discord_id, Name AS name FROM dbo.Player
    WHERE DiscordID = ${t.nvarchar(discordId, 25)};
  `);
}

/** The profile the "finds, never changes" check uses: the given Discord id's, else the lowest player id's. */
async function existingPlayer(db: Queries, discordId: string | undefined): Promise<PlayerRecord> {
  const player = discordId
    ? await playerOf(db, discordId)
    : await db.row<PlayerRecord>(sql`
        SELECT TOP 1 ID AS player_id, DiscordID AS discord_id, Name AS name FROM dbo.Player ORDER BY ID;
      `);
  if (!player) throw new Error(`No profile has the Discord id ${discordId ?? "(any)"}; nothing was changed.`);
  return player;
}

// dbo.CommandLog is read past the rows other sessions are still writing (READPAST), so a check never waits for them.

/** The newest dbo.CommandLog id: the procedure's log rows of a check come after it. */
async function logMark(db: Queries): Promise<number> {
  return (await db.row<MarkRecord>(sql`SELECT MAX(Id) AS last_id FROM dbo.CommandLog WITH (READPAST);`))?.last_id ?? 0;
}

async function ensureLogsSince(db: Queries, mark: number): Promise<Record<string, unknown>[]> {
  const rows = await db.rows<LogRecord>(sql`
    SELECT Parameters AS parameters FROM dbo.CommandLog WITH (READPAST)
    WHERE Id > ${mark} AND Command = N'EnsurePlayer'
    ORDER BY Id;
  `);
  return rows.map((row) => JSON.parse(row.parameters) as Record<string, unknown>);
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The calls that write, in a transaction the caller rolls back; the description of each one that passed. */
async function callChecks(tx: Queries, existing: PlayerRecord): Promise<string[]> {
  for (const id of Object.values(CHECK_IDS)) {
    if (await playerOf(tx, id)) fail(`the check id ${id} belongs to a profile.`);
  }

  let mark = await logMark(tx);
  const found = await ensure(tx, existing.discord_id, "Another Name", CHECK_SOURCE);
  if (found?.PlayerId !== existing.player_id || found.Created !== false) {
    fail(`player ${String(existing.player_id)} answered ${JSON.stringify(found)}.`);
  }
  if ((await playerOf(tx, existing.discord_id))?.name !== existing.name) {
    fail(`the name of player ${String(existing.player_id)} changed.`);
  }
  if ((await ensureLogsSince(tx, mark)).length) fail("finding a profile wrote a log row.");
  const checks = [`an existing profile is found and left as it is: player ${String(existing.player_id)}, Created 0`];

  mark = await logMark(tx);
  const created = await ensure(tx, CHECK_IDS.created, "  Check Player  ", CHECK_SOURCE);
  const row = await playerOf(tx, CHECK_IDS.created);
  if (!created?.PlayerId || created.Created !== true || row?.player_id !== created.PlayerId) {
    fail(`the new id answered ${JSON.stringify(created)}.`);
  }
  if (row?.name !== "Check Player") fail(`the new profile is named ${JSON.stringify(row?.name)}.`);
  const logs = await ensureLogsSince(tx, mark);
  const expectedLog = { discord_id: CHECK_IDS.created, name: "Check Player", source: CHECK_SOURCE };
  if (logs.length !== 1 || !sameJson(logs[0], expectedLog)) fail(`the log rows were ${JSON.stringify(logs)}.`);
  checks.push(`a new id creates one profile (name trimmed) and one CommandLog row ${JSON.stringify(expectedLog)}`);

  mark = await logMark(tx);
  const again = await ensure(tx, CHECK_IDS.created, "Other Name", CHECK_SOURCE);
  if (again?.PlayerId !== created?.PlayerId || again?.Created !== false) {
    fail(`the second call answered ${JSON.stringify(again)}.`);
  }
  if ((await ensureLogsSince(tx, mark)).length) fail("the second call wrote a log row.");
  checks.push("the same id again finds that profile: Created 0, no log row");

  const blank = await ensure(tx, CHECK_IDS.blankName, "   ", CHECK_SOURCE);
  const named = await playerOf(tx, CHECK_IDS.blankName);
  if (blank?.Created !== true || named?.name !== `Player ${CHECK_IDS.blankName}`) {
    fail(`a blank name gave ${JSON.stringify(named)}.`);
  }
  checks.push('a blank name becomes "Player <id>"');
  return checks;
}

/** After the rolled-back calls: none of their profiles or log rows is left. */
async function nothingLeft(db: Queries, mark: number): Promise<string> {
  for (const id of Object.values(CHECK_IDS)) {
    if (await playerOf(db, id)) fail(`the profile of ${id} is still there.`);
  }
  const left = (await ensureLogsSince(db, mark)).filter((log) => log.source === CHECK_SOURCE);
  if (left.length) fail(`${String(left.length)} of its log rows are still there.`);
  return "the calls rolled back with their transaction: none of their profiles and log rows is left";
}

/** Each refused call ends with its error number; `run` runs one (alone, or with the procedure in a transaction). */
async function refusalChecks(
  calls: readonly RefusedCall[],
  run: (call: RefusedCall) => Promise<unknown>,
): Promise<string> {
  for (const call of calls) {
    let answered: unknown;
    try {
      answered = await run(call);
    } catch (error) {
      if (sqlErrorNumber(error) === call.number) continue;
      fail(`${call.label} ended with ${String(sqlErrorNumber(error) ?? error)}.`);
    }
    fail(`${call.label} was not refused (${JSON.stringify(answered)}).`);
  }
  return `refused before anything is written: ${calls.map((call) => `${call.label} (${String(call.number)})`).join(", ")}`;
}

type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );

const delay = (ms: number): Promise<"waited"> =>
  new Promise((resolve) => {
    setTimeout(() => {
      resolve("waited");
    }, ms);
  });

/**
 * Two sessions create the same new profile: B waits while A's transaction holds the id, creates the profile once A
 * rolls back, and is rolled back as well. Both end rolled back, so nothing is left.
 */
export async function concurrencyCheck(database: Pick<Database, "transaction">, waitMs: number): Promise<string> {
  let releaseA = (): void => undefined;
  const aMayEnd = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let markHeld = (): void => undefined;
  const aHolds = new Promise<void>((resolve) => {
    markHeld = resolve;
  });

  const sessionA = settle(
    rolledBack(database, async (tx) => {
      let answer: EnsureRecord | undefined;
      try {
        answer = await ensure(tx, CHECK_IDS.concurrent, "Session A", CHECK_SOURCE);
      } finally {
        // Also after a failure, so B is never left waiting for it.
        markHeld();
      }
      await aMayEnd;
      return answer;
    }),
  );
  await aHolds;
  const sessionB = settle(rolledBack(database, (tx) => ensure(tx, CHECK_IDS.concurrent, "Session B", CHECK_SOURCE)));
  const first = await Promise.race([sessionB.then(() => "answered" as const), delay(waitMs)]);
  releaseA();
  const [a, b] = await Promise.all([sessionA, sessionB]);
  if (!a.ok) throw a.error;
  if (!b.ok) throw b.error;
  if (a.value?.Created !== true) fail(`session A answered ${JSON.stringify(a.value)}.`);
  if (first !== "waited") fail("session B did not wait for session A.");
  if (b.value?.Created !== true) fail(`session B answered ${JSON.stringify(b.value)} after A rolled back.`);
  return "two sessions, one new id: B waited while A held it and created it once A rolled back; both rolled back";
}

/** What keeps an existing check from being CK_Player_DiscordID's rule, trusted and enabled; empty when nothing does. */
function checkProblems(state: StateRecord): string[] {
  if (state.check_definition === null) return ["CK_Player_DiscordID is missing"];
  const problems: string[] = [];
  if (checkRule(state.check_definition) !== EXPECTED_CHECK_RULE) {
    problems.push(`CK_Player_DiscordID is another rule (${state.check_definition})`);
  }
  if (state.check_not_trusted !== false) problems.push("CK_Player_DiscordID is not trusted");
  if (state.check_disabled !== false) problems.push("CK_Player_DiscordID is disabled");
  return problems;
}

/** The change in `tx`: the check when it is missing, then the procedure; refused when an existing check differs. */
async function change(tx: Queries): Promise<Pick<PlayerIdentityReport, "constraint" | "procedure" | "definition">> {
  const before = await readState(tx);
  if (before.check_definition === null) {
    await tx.execute(sql.raw(ADD_DISCORD_ID_CHECK_SQL));
  } else {
    const problems = checkProblems(before);
    if (problems.length) throw new Error(`${problems.join("; ")}; nothing was changed.`);
  }
  await tx.execute(sql.raw(ENSURE_PLAYER_SQL));
  const after = await readState(tx);
  const problems = [...checkProblems(after), ...(after.procedure_id ? [] : ["dbo.EnsurePlayer is missing"])];
  if (problems.length) throw new Error(`Player identity check failed (${problems.join("; ")}); rolled back.`);
  return {
    constraint: before.check_definition === null ? "added" : "in place",
    procedure: before.procedure_id ? "replaced" : "created",
    definition: after.check_definition ?? "",
  };
}

const describe = (changed: Pick<PlayerIdentityReport, "constraint" | "procedure">): string =>
  `CK_Player_DiscordID ${changed.constraint}, trusted and enabled; dbo.EnsurePlayer ${changed.procedure}`;

export async function applyPlayerIdentity(
  database: Database,
  options: PlayerIdentityOptions,
): Promise<PlayerIdentityReport> {
  const mark = await logMark(database);
  const existing = await existingPlayer(database, options.existingDiscordId);
  const refused = refusedCalls(existing.discord_id);

  if (!options.apply) {
    const changed = await rolledBack(database, change);
    const calls = await rolledBack(database, async (tx) => {
      await tx.execute(sql.raw(ENSURE_PLAYER_SQL));
      return callChecks(tx, existing);
    });
    const refusals = await refusalChecks(refused, (call) =>
      rolledBack(database, async (tx) => {
        await tx.execute(sql.raw(ENSURE_PLAYER_SQL));
        return ensure(tx, call.discordId, "Refused", call.source);
      }),
    );
    const left = await nothingLeft(database, mark);
    const after = await readState(database);
    if (
      (changed.procedure === "created" && after.procedure_id) ||
      (changed.constraint === "added" && after.check_definition)
    ) {
      throw new Error("Dry run check failed: the procedure or the check is still there after the rollback.");
    }
    return {
      applied: false,
      status: "dry run: created, checked and rolled back",
      ...changed,
      checks: [describe(changed), ...calls, left, refusals, "the database is as it was before the dry run"],
    };
  }

  const changed = await database.transaction(change);
  const checks = [
    describe(changed),
    ...(await rolledBack(database, (tx) => callChecks(tx, existing))),
    await nothingLeft(database, mark),
    await refusalChecks(refused, (call) => ensure(database, call.discordId, "Refused", call.source)),
    await concurrencyCheck(database, options.waitMs ?? 1000),
    await nothingLeft(database, mark),
  ];
  return { applied: true, status: "applied and checked", ...changed, checks };
}
