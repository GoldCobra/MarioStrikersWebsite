import assert from "node:assert/strict";
import test from "node:test";
import type { Database, Queries, Row } from "../../db/database.ts";
import { render, type Statement } from "../../db/sql.ts";
import {
  ADD_DISCORD_ID_CHECK_SQL,
  CHECK_IDS,
  CHECK_SOURCE,
  ENSURE_PLAYER_SQL,
  EXPECTED_CHECK_RULE,
  applyPlayerIdentity,
  checkRule,
  concurrencyCheck,
} from "./player-identity.ts";

// The SQL as docs/adr/0017 decided it. A change here is a change of the database: run ops:player-identity again.
const PINNED_CHECK = `ALTER TABLE dbo.Player WITH CHECK ADD CONSTRAINT CK_Player_DiscordID
  CHECK (LEN(DiscordID) BETWEEN 15 AND 20 AND DiscordID COLLATE Latin1_General_100_BIN2 NOT LIKE N'%[^0-9]%');`;

const PINNED_PROCEDURE = `CREATE OR ALTER PROCEDURE dbo.EnsurePlayer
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

/** The check as SQL Server keeps it (sys.check_constraints.definition, read on production 2026-11-28). */
const STORED_DEFINITION =
  "(len([DiscordID])>=(15) AND len([DiscordID])<=(20) AND NOT ([DiscordID]) collate Latin1_General_100_BIN2 like N'%[^0-9]%')";

const OWNER = { id: 223, discordId: "195905866527014912", name: "goldcobra111" };

interface StoredCheck {
  readonly definition: string;
  readonly notTrusted: boolean;
  readonly disabled: boolean;
}

interface ModelOptions {
  readonly procedure?: boolean;
  readonly check?: StoredCheck | null;
  /** The procedure as it would be with a fault, to see the checks catch it. */
  readonly fault?: "reuses-new-id" | "takes-mentions" | "renames";
  /** Without locks, a second session does not wait for the first. */
  readonly locks?: boolean;
}

/**
 * dbo.Player, dbo.CommandLog and the two objects in memory, with what the procedure does (pinned above): a statement
 * of a transaction is undone when it rolls back, and a profile a transaction created stays locked for the others
 * until it ends.
 */
function createModel(options: ModelOptions = {}) {
  const state = {
    procedure: options.procedure ?? false,
    check: options.check ?? null,
    players: new Map([[OWNER.discordId, { id: OWNER.id, name: OWNER.name }]]),
    logs: [] as { id: number; command: string; parameters: string }[],
  };
  let nextPlayerId = 2538;
  let nextLogId = 222300;
  const locks = new Map<string, Promise<void>>();
  const transactions: string[] = [];
  const statements: string[] = [];

  interface Transaction {
    readonly undo: (() => void)[];
    readonly held: Map<string, () => void>;
  }

  const sqlError = (number: number, message: string): Error => Object.assign(new Error(message), { number });

  async function answer(statement: Statement, tx: Transaction | null): Promise<Row[]> {
    const { text, parameters } = render(statement);
    statements.push(text);
    const values = parameters.map((parameter) => parameter.value);
    const change = (apply: () => void, undo: () => void): void => {
      apply();
      tx?.undo.push(undo);
    };
    if (text.includes("sys.check_constraints")) {
      return [
        {
          procedure_id: state.procedure ? 1234 : null,
          check_definition: state.check?.definition ?? null,
          check_not_trusted: state.check?.notTrusted ?? null,
          check_disabled: state.check?.disabled ?? null,
        },
      ];
    }
    if (text === ADD_DISCORD_ID_CHECK_SQL) {
      const before = state.check;
      change(
        () => {
          state.check = { definition: STORED_DEFINITION, notTrusted: false, disabled: false };
        },
        () => {
          state.check = before;
        },
      );
      return [];
    }
    if (text === ENSURE_PLAYER_SQL) {
      const before = state.procedure;
      change(
        () => {
          state.procedure = true;
        },
        () => {
          state.procedure = before;
        },
      );
      return [];
    }
    if (text.includes("SELECT MAX(Id) AS last_id")) return [{ last_id: state.logs.at(-1)?.id ?? 222299 }];
    if (text.includes("SELECT TOP 1 ID AS player_id")) {
      const lowest = [...state.players].sort((a, b) => a[1].id - b[1].id)[0];
      return lowest ? [{ player_id: lowest[1].id, discord_id: lowest[0], name: lowest[1].name }] : [];
    }
    if (text.includes("FROM dbo.Player") && text.includes("WHERE DiscordID =")) {
      const discordId = String(values[0]);
      const player = state.players.get(discordId);
      return player ? [{ player_id: player.id, discord_id: discordId, name: player.name }] : [];
    }
    if (text.includes("FROM dbo.CommandLog WITH (READPAST)")) {
      const mark = Number(values[0]);
      return state.logs
        .filter((log) => log.id > mark && log.command === "EnsurePlayer")
        .map((log) => ({ parameters: log.parameters }));
    }
    if (text.includes("EXEC dbo.EnsurePlayer")) {
      const [discordId, rawName, source] = values as [string | null, string, string];
      if (!state.procedure) throw sqlError(2812, "Could not find stored procedure 'dbo.EnsurePlayer'.");
      const mention = options.fault === "takes-mentions" && /^<@\d+>$/.test(discordId ?? "");
      if (!mention && !/^\d{15,20}$/.test(discordId ?? "")) {
        throw sqlError(51100, "EnsurePlayer: the Discord id must be 15 to 20 digits.");
      }
      if (!source.trim()) throw sqlError(51101, "EnsurePlayer: a source is required.");
      const id = discordId ?? "";
      const name = rawName.trim() || `Player ${id}`;
      while (options.locks !== false && locks.has(id) && !tx?.held.has(id)) await locks.get(id);
      const existing = state.players.get(id);
      if (existing && options.fault === "renames") existing.name = name;
      if (existing) return [{ PlayerId: existing.id, Created: options.fault === "reuses-new-id" }];
      const player = { id: nextPlayerId++, name };
      const log = {
        id: nextLogId++,
        command: "EnsurePlayer",
        parameters: JSON.stringify({ discord_id: id, name, source }),
      };
      change(
        () => {
          state.players.set(id, player);
          state.logs.push(log);
        },
        () => {
          state.players.delete(id);
          state.logs.splice(state.logs.indexOf(log), 1);
        },
      );
      if (tx) {
        let release = (): void => undefined;
        locks.set(
          id,
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        );
        tx.held.set(id, release);
      }
      return [{ PlayerId: player.id, Created: true }];
    }
    throw new Error(`Unexpected statement: ${text}`);
  }

  const queries = (tx: Transaction | null): Queries => ({
    rows: async <T>(statement: Statement) => (await answer(statement, tx)) as T[],
    row: async <T>(statement: Statement) => (await answer(statement, tx))[0] as T | undefined,
    sets: async (statement) => [await answer(statement, tx)],
    execute: async (statement) => {
      await answer(statement, tx);
      return [];
    },
  });

  const end = (tx: Transaction): void => {
    for (const [id, release] of tx.held) {
      locks.delete(id);
      release();
    }
  };

  const database: Database = {
    ...queries(null),
    async transaction<T>(work: (tx: Queries) => Promise<T>) {
      const tx: Transaction = { undo: [], held: new Map() };
      transactions.push("begin");
      try {
        const result = await work(queries(tx));
        transactions.push("commit");
        end(tx);
        return result;
      } catch (error) {
        for (const undo of tx.undo.reverse()) undo();
        transactions.push("rollback");
        end(tx);
        throw error;
      }
    },
    ping: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  return { database, state, transactions, statements };
}

const options = { existingDiscordId: OWNER.discordId, waitMs: 20 };

test("the SQL is the one decided: the check and the procedure", () => {
  assert.equal(ADD_DISCORD_ID_CHECK_SQL, PINNED_CHECK);
  assert.equal(ENSURE_PLAYER_SQL, PINNED_PROCEDURE);
});

test("an existing check is compared by its rule, however SQL Server writes it", () => {
  assert.equal(checkRule(STORED_DEFINITION), EXPECTED_CHECK_RULE);
  assert.equal(checkRule(STORED_DEFINITION.replace("N'%", "'%")), EXPECTED_CHECK_RULE);
  assert.notEqual(checkRule(STORED_DEFINITION.replace(">=(15)", ">=(16)")), EXPECTED_CHECK_RULE);
  assert.notEqual(checkRule(STORED_DEFINITION.replace("_BIN2", "_CI_AS")), EXPECTED_CHECK_RULE);
  assert.notEqual(checkRule(STORED_DEFINITION.replace("NOT ", "")), EXPECTED_CHECK_RULE);
});

test("the dry run creates, checks and rolls back everything: the database is as it was", async () => {
  const model = createModel();
  const report = await applyPlayerIdentity(model.database, { ...options, apply: false });
  assert.equal(report.applied, false);
  assert.equal(report.status, "dry run: created, checked and rolled back");
  assert.equal(report.constraint, "added");
  assert.equal(report.procedure, "created");
  assert.equal(report.definition, STORED_DEFINITION);
  assert.deepEqual(report.checks, [
    "CK_Player_DiscordID added, trusted and enabled; dbo.EnsurePlayer created",
    "an existing profile is found and left as it is: player 223, Created 0",
    `a new id creates one profile (name trimmed) and one CommandLog row {"discord_id":"${CHECK_IDS.created}","name":"Check Player","source":"${CHECK_SOURCE}"}`,
    "the same id again finds that profile: Created 0, no log row",
    'a blank name becomes "Player <id>"',
    "the calls rolled back with their transaction: none of their profiles and log rows is left",
    "refused before anything is written: letters (51100), a mention (51100), 14 digits (51100), 21 digits (51100), a trailing space (51100), no id (51100), a blank source (51101)",
    "the database is as it was before the dry run",
  ]);
  // The change, the calls, and each of the 7 refusals: every transaction rolled back, none committed.
  assert.equal(model.transactions.length, 18);
  assert.ok(model.transactions.every((entry, index) => entry === (index % 2 ? "rollback" : "begin")));
  assert.equal(model.state.procedure, false);
  assert.equal(model.state.check, null);
  assert.deepEqual([...model.state.players.keys()], [OWNER.discordId]);
  assert.deepEqual(model.state.logs, []);
});

test("the change holds dbo.Player's schema lock alone: the calls run in transactions of their own", async () => {
  const model = createModel();
  await applyPlayerIdentity(model.database, { ...options, apply: false });
  const changeEnds = model.statements.indexOf(ENSURE_PLAYER_SQL) + 2;
  const change = model.statements.slice(0, changeEnds);
  assert.equal(change.filter((text) => text === ADD_DISCORD_ID_CHECK_SQL).length, 1);
  assert.ok(!change.some((text) => text.includes("EXEC dbo.EnsurePlayer")));
  assert.equal(model.statements.filter((text) => text === ADD_DISCORD_ID_CHECK_SQL).length, 1);
});

test("--apply commits the change alone, then checks it with calls that leave nothing behind", async () => {
  const model = createModel();
  const report = await applyPlayerIdentity(model.database, { ...options, apply: true });
  assert.equal(report.applied, true);
  assert.equal(report.status, "applied and checked");
  assert.deepEqual(model.transactions.slice(0, 2), ["begin", "commit"]);
  assert.ok(!model.transactions.slice(2).includes("commit"), "every check is rolled back");
  assert.equal(model.state.procedure, true);
  assert.deepEqual(model.state.check, { definition: STORED_DEFINITION, notTrusted: false, disabled: false });
  assert.deepEqual([...model.state.players.keys()], [OWNER.discordId]);
  assert.deepEqual(model.state.logs, []);
  assert.ok(
    report.checks.includes(
      "two sessions, one new id: B waited while A held it and created it once A rolled back; both rolled back",
    ),
  );
});

test("a second run keeps the check and writes the procedure's text again", async () => {
  const check = { definition: STORED_DEFINITION, notTrusted: false, disabled: false };
  const model = createModel({ procedure: true, check });
  const report = await applyPlayerIdentity(model.database, { ...options, apply: true });
  assert.equal(report.constraint, "in place");
  assert.equal(report.procedure, "replaced");
  assert.equal(model.statements.filter((text) => text === ADD_DISCORD_ID_CHECK_SQL).length, 0);

  const dryRun = await applyPlayerIdentity(createModel({ procedure: true, check }).database, {
    ...options,
    apply: false,
  });
  assert.equal(dryRun.checks.at(-1), "the database is as it was before the dry run");
});

test("an existing check of another rule, untrusted or disabled, is refused and nothing changes", async () => {
  const cases: readonly [StoredCheck, RegExp][] = [
    [{ definition: "(len([DiscordID])>(0))", notTrusted: false, disabled: false }, /another rule/],
    [{ definition: STORED_DEFINITION, notTrusted: true, disabled: false }, /not trusted/],
    [{ definition: STORED_DEFINITION, notTrusted: false, disabled: true }, /disabled/],
  ];
  for (const [check, message] of cases) {
    const model = createModel({ check });
    await assert.rejects(applyPlayerIdentity(model.database, { ...options, apply: true }), message);
    assert.deepEqual(model.transactions, ["begin", "rollback"]);
    assert.equal(model.state.procedure, false);
  }
});

test("a fault of the procedure fails the checks; the dry run still leaves nothing behind", async () => {
  const faults: readonly [NonNullable<ModelOptions["fault"]>, RegExp][] = [
    ["renames", /the name of player 223 changed/],
    ["reuses-new-id", /player 223 answered/],
    ["takes-mentions", /a mention was not refused/],
  ];
  for (const [fault, message] of faults) {
    const model = createModel({ fault });
    await assert.rejects(applyPlayerIdentity(model.database, { ...options, apply: false }), message);
    assert.ok(!model.transactions.includes("commit"));
    assert.equal(model.state.procedure, false);
    assert.deepEqual(model.state.logs, []);
  }
});

test("a profile named by --player must exist", async () => {
  await assert.rejects(
    applyPlayerIdentity(createModel().database, { apply: false, existingDiscordId: "123456789012345678" }),
    /No profile has the Discord id 123456789012345678; nothing was changed/,
  );
  const lowest = await applyPlayerIdentity(createModel().database, { apply: false, waitMs: 20 });
  assert.equal(lowest.checks[1], "an existing profile is found and left as it is: player 223, Created 0");
});

test("two sessions: the second must wait for the first", async () => {
  const waiting = createModel({ procedure: true });
  assert.match(await concurrencyCheck(waiting.database, 20), /B waited while A held it/);
  assert.deepEqual(waiting.state.logs, []);

  const racing = createModel({ procedure: true, locks: false });
  await assert.rejects(concurrencyCheck(racing.database, 20), /session B did not wait for session A/);
  assert.deepEqual([...racing.state.players.keys()], [OWNER.discordId]);
});
