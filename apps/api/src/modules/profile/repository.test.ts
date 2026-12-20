import assert from "node:assert/strict";
import test from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { isUniqueViolation } from "../../lib/sql-errors.ts";
import { seededCatalog } from "../titles/catalog.ts";
import type { TitleCatalog } from "../titles/repository.ts";
import { createSqlProfileStore } from "./repository.ts";
import type { ChangePlan } from "./service.ts";

const DISCORD_ID = "709777875686916210";
const NO_TITLES = { get: () => Promise.resolve([]) };
const TITLES = seededCatalog();
const titleId = (code: string): number => TITLES.find((title) => title.code === code)?.id ?? 0;

/** The seven result sets of the profile batch: a player from Germany with one Switch code. */
const PROFILE_SETS = [
  [{ country: "de" }],
  [{ GameType: 3, Region: "SW", LineSeq: 1, Code: "0012-0000-0340" }],
  [],
  [],
  [],
  [],
  [],
];

/** A statement's text on one line, as the assertions read it. */
const flat = (text = ""): string => text.replace(/\s+/g, " ").trim();

function duplicateKeyError(): Error {
  return Object.assign(new Error("Cannot insert duplicate key row in object 'dbo.Player'."), { number: 2601 });
}

/** The batch a save of `plan` writes after reading the profile (`sets`) under update locks. */
async function writtenBatch(
  plan: ChangePlan,
  titles: Pick<TitleCatalog, "get"> = NO_TITLES,
  sets: readonly (readonly object[])[] = PROFILE_SETS,
): Promise<RecordedStatement> {
  const database = createFakeDatabase(({ text }) => (text.includes("UPDLOCK") ? { sets } : undefined));
  await createSqlProfileStore(database, titles).saveProfile(223, [], () => ({ plan, audit: "{}", result: "done" }));
  assert.equal(database.statements.length, 2);
  const [, written] = database.statements;
  return { text: flat(written?.text), values: written?.values ?? [] };
}

test("a profile is created by dbo.EnsurePlayer, with the source the website asks for (docs/adr/0017)", async () => {
  const database = createFakeDatabase(() => [{ PlayerId: 1124, Created: true }]);
  await createSqlProfileStore(database, NO_TITLES).ensurePlayer(DISCORD_ID, "GoldCobra", "website-login");
  const [statement] = database.statements;
  assert.equal(
    flat(statement?.text),
    "EXEC dbo.EnsurePlayer @DiscordId = @p0, @Name = @p1, @Source = @p2;",
    "one call, no SET: the procedure's own options end with it",
  );
  assert.deepEqual(statement?.values, [DISCORD_ID, "GoldCobra", "website-login"]);
});

test("ensurePlayer maps the procedure's (PlayerId, Created) for a new and a found profile", async () => {
  const created = createSqlProfileStore(
    createFakeDatabase(() => [{ PlayerId: 1124, Created: true }]),
    NO_TITLES,
  );
  assert.deepEqual(await created.ensurePlayer(DISCORD_ID, "GoldCobra", "website-login"), {
    playerId: 1124,
    created: true,
  });
  const found = createSqlProfileStore(
    createFakeDatabase(() => [{ PlayerId: 223, Created: false }]),
    NO_TITLES,
  );
  assert.deepEqual(await found.ensurePlayer(DISCORD_ID, "GoldCobra", "website-profile"), {
    playerId: 223,
    created: false,
  });
});

test("a legacy procedure's parallel insert of the same Discord id is answered with that row", async () => {
  let calls = 0;
  const database = createFakeDatabase(() => {
    calls += 1;
    if (calls === 1) throw duplicateKeyError();
    return [{ PlayerId: 223, Created: false }];
  });
  assert.deepEqual(
    await createSqlProfileStore(database, NO_TITLES).ensurePlayer(DISCORD_ID, "GoldCobra", "website-login"),
    { playerId: 223, created: false },
  );
  assert.equal(database.statements.length, 2);
  assert.equal(database.statements[1]?.text, database.statements[0]?.text);
});

test("the clubs of a Discord id's player come from the club rosters, by id", async () => {
  const database = createFakeDatabase(() => [{ club_id: 337 }, { club_id: 12 }]);
  assert.deepEqual(await createSqlProfileStore(database, NO_TITLES).findClubIds(DISCORD_ID), [337, 12]);
  assert.equal(
    flat(database.statements[0]?.text),
    "SELECT DISTINCT cr.Club AS club_id FROM dbo.ClubRoster cr INNER JOIN dbo.Player p ON p.ID = cr.Player WHERE p.DiscordID = @p0;",
  );
  assert.deepEqual(database.statements[0]?.values, [DISCORD_ID]);
  assert.deepEqual(
    await createSqlProfileStore(
      createFakeDatabase(() => []),
      NO_TITLES,
    ).findClubIds(DISCORD_ID),
    [],
  );
});

test("the profile of a Discord id is found by one exact lookup", async () => {
  const database = createFakeDatabase(() => [{ player_id: 223 }]);
  assert.equal(await createSqlProfileStore(database, NO_TITLES).findPlayerId(DISCORD_ID), 223);
  assert.equal(flat(database.statements[0]?.text), "SELECT ID AS player_id FROM dbo.Player WHERE DiscordID = @p0;");
  assert.deepEqual(database.statements[0]?.values, [DISCORD_ID]);
  assert.equal(
    await createSqlProfileStore(
      createFakeDatabase(() => []),
      NO_TITLES,
    ).findPlayerId(DISCORD_ID),
    null,
  );
});

test("other database errors and empty answers are reported", async () => {
  const failing = createFakeDatabase(() => {
    throw new Error("Connection is closed.");
  });
  await assert.rejects(
    createSqlProfileStore(failing, NO_TITLES).ensurePlayer(DISCORD_ID, "GoldCobra", "website-login"),
    /Connection is closed/,
  );
  const empty = createFakeDatabase(() => []);
  await assert.rejects(
    createSqlProfileStore(empty, NO_TITLES).ensurePlayer(DISCORD_ID, "GoldCobra", "website-login"),
    /could not be created/,
  );
});

test("duplicate key errors are recognised in both forms mssql reports", () => {
  assert.equal(isUniqueViolation(duplicateKeyError()), true);
  assert.equal(isUniqueViolation({ originalError: { info: { number: 2627 } } }), true);
  assert.equal(isUniqueViolation(new Error("Timeout")), false);
  assert.equal(isUniqueViolation(null), false);
});

test("the editor reads the profile, under update locks when it saves", async () => {
  const database = createFakeDatabase(({ text }) =>
    text.includes("SELECT p.Country") ? { sets: PROFILE_SETS } : undefined,
  );
  const store = createSqlProfileStore(database, NO_TITLES);
  const unchanged = () => ({ plan: null, audit: "", result: "unchanged" });
  await store.readProfile(223);
  await store.saveProfile(223, [], unchanged);
  await store.saveProfile(223, [{ gameType: 3, code: "0001-0002-0003" }], unchanged);
  const [read, locked, withTaken] = database.statements.map((statement) => ({
    text: flat(statement.text),
    values: statement.values,
  }));
  assert.ok(read && locked && withTaken);

  assert.doesNotMatch(read.text, /UPDLOCK/);
  assert.deepEqual(read.values, [223]);
  assert.match(locked.text, /^DECLARE @playerId INT = @p0;/);
  assert.match(locked.text, /FROM dbo\.Player p WITH \(UPDLOCK, HOLDLOCK\) WHERE p\.ID = @playerId;/);
  // Only the Switch code: MSC codes are no longer read (docs/adr/0023), and the Label column is never named.
  assert.match(
    locked.text,
    /SELECT fc\.GameType, fc\.Region, fc\.LineSeq, fc\.Code FROM dbo\.FriendCodes fc WITH \(UPDLOCK, HOLDLOCK\) WHERE fc\.Player = @playerId AND fc\.GameType = 3 ORDER BY fc\.LineSeq;/,
  );
  assert.doesNotMatch(locked.text, /Label/);
  assert.match(
    locked.text,
    /SELECT a\.TitleId FROM dbo\.PlayerActiveTitle a WITH \(UPDLOCK, HOLDLOCK\) WHERE a\.PlayerId = @playerId;/,
  );
  // Without codes to check, the batch ends with the unlocks, read without locks, a title of shame under locks, and the
  // XP behind the XP titles (xp/repository.ts TITLE_XP), read without locks.
  assert.match(
    locked.text,
    /SELECT u\.TitleId FROM dbo\.PlayerTitleUnlock u WHERE u\.PlayerId = @playerId; SELECT x\.TitleId FROM dbo\.PlayerTitleTestUnlock x WHERE x\.PlayerId = @playerId; SELECT s\.TitleId AS title_id, s\.LockedUntilUtc AS locked_until, CAST\(CASE WHEN s\.LockedUntilUtc > SYSUTCDATETIME\(\) THEN 1 ELSE 0 END AS BIT\) AS locked FROM dbo\.PlayerShameTitle s WITH \(UPDLOCK, HOLDLOCK\) WHERE s\.PlayerId = @playerId; SELECT total\.TotalXp AS total_xp FROM dbo\.PlayerXp total INNER JOIN [^;]*;$/,
  );
  assert.match(
    read.text,
    /FROM dbo\.PlayerShameTitle s WHERE s\.PlayerId = @playerId; SELECT total\.TotalXp AS total_xp [^;]*;$/,
  );
  assert.deepEqual(locked.values, [223]);
  assert.ok(
    withTaken.text.endsWith(
      "SELECT fc.GameType, fc.Code FROM dbo.FriendCodes fc WHERE fc.Player <> @playerId AND " +
        "((fc.GameType = @p1 AND fc.Code = @p2));",
    ),
  );
  assert.deepEqual(withTaken.values, [223, 3, "0001-0002-0003"]);
});

test("a plan becomes deletes, ascending updates, inserts and the audit row, all parameterised", async () => {
  const row = (lineSeq: number, code: string) => ({ gameType: 3, region: "SW", lineSeq, code });
  const { text, values } = await writtenBatch({
    country: "us",
    title: null,
    deletes: [row(1, "1111-1111-1111")],
    updates: [{ row: row(3, "2222-2222-2222"), lineSeq: 1 }],
    inserts: [row(2, "0001-0002-0003")],
  });
  const statements = text.split(/;\s*/).filter(Boolean);
  assert.deepEqual(
    statements.map((statement) => statement.split(" ").slice(0, 2).join(" ")),
    ["DECLARE @playerId", "UPDATE dbo.Player", "DELETE FROM", "UPDATE dbo.FriendCodes", "INSERT INTO", "INSERT INTO"],
  );
  assert.match(
    text,
    /DELETE FROM dbo\.FriendCodes WHERE Player = @playerId AND GameType = @p2 AND Region = @p3 AND LineSeq = @p4;/,
  );
  // A kept row is found by its old LineSeq and gets the new one.
  assert.match(
    text,
    /UPDATE dbo\.FriendCodes SET LineSeq = @p5 WHERE Player = @playerId AND GameType = @p6 AND Region = @p7 AND LineSeq = @p8;/,
  );
  // A new row names no Label: the column goes (docs/adr/0023), and until then its default fills it.
  assert.match(
    text,
    /INSERT INTO dbo\.FriendCodes \(Player, GameType, LineSeq, Region, Code\) VALUES \(@playerId, @p9, @p10, @p11, @p12\);/,
  );
  assert.match(text, /INSERT INTO dbo\.CommandLog \(Command, Parameters\) VALUES \(N'WebsiteProfileSave', @p13\);$/);
  assert.deepEqual(values, [223, "us", 3, "SW", 1, 1, 3, "SW", 3, 3, 2, "SW", "0001-0002-0003", "{}"]);
  assert.doesNotMatch(text, /0001-0002-0003|Label/);
});

test("a save reads, decides and writes in one transaction; a failure rolls it back", async () => {
  const database = createFakeDatabase(({ text }) => (text.includes("UPDLOCK") ? { sets: PROFILE_SETS } : undefined));
  const store = createSqlProfileStore(database, NO_TITLES);
  const result = await store.saveProfile(223, [{ gameType: 3, code: "0001-0002-0003" }], (current, taken) => {
    assert.deepEqual(current, {
      playerId: 223,
      country: "de",
      codes: [{ gameType: 3, region: "SW", lineSeq: 1, code: "0012-0000-0340" }],
      title: "",
      titles: [],
      shameTitle: null,
    });
    assert.deepEqual(taken, []);
    return {
      plan: { country: "us", title: null, deletes: [], updates: [], inserts: [] },
      audit: "{}",
      result: "done",
    };
  });
  assert.equal(result, "done");
  assert.deepEqual(database.transactions, ["begin", "commit"]);
  assert.equal(database.statements.length, 2);
  assert.deepEqual(database.statements[0]?.values, [223, 3, "0001-0002-0003"]);

  const failing = createFakeDatabase(({ text }) => {
    if (text.includes("UPDLOCK")) return { sets: PROFILE_SETS };
    throw Object.assign(new Error("duplicate key"), { number: 2601 });
  });
  await assert.rejects(
    createSqlProfileStore(failing, NO_TITLES).saveProfile(223, [], () => ({
      plan: { country: "us", title: null, deletes: [], updates: [], inserts: [] },
      audit: "{}",
      result: "done",
    })),
    /duplicate key/,
  );
  assert.deepEqual(failing.transactions, ["begin", "rollback"]);
});

test("countries come from dbo.Enumeration in lower case and are read once an hour", async () => {
  const database = createFakeDatabase(() => [
    { Code: "DE", Description: "Germany " },
    { Code: "", Description: "nothing" },
  ]);
  const store = createSqlProfileStore(database, NO_TITLES);
  assert.deepEqual(await store.countries(), [{ code: "de", name: "Germany" }]);
  await store.countries();
  assert.equal(database.statements.length, 1);
  assert.match(flat(database.statements[0]?.text), /FROM dbo\.Enumeration WHERE Type = N'country';/);
});

test("a title change replaces the selected title; none removes it; the code is a parameter", async () => {
  const plan = { country: null, deletes: [], updates: [], inserts: [] };
  const set = await writtenBatch({ ...plan, title: "og-player" });
  assert.match(
    set.text,
    /DELETE FROM dbo\.PlayerActiveTitle WHERE PlayerId = @playerId; INSERT INTO dbo\.PlayerActiveTitle \(PlayerId, TitleId\) SELECT @playerId, t\.Id FROM dbo\.PlayerTitle t WHERE t\.Code = @p1;/,
  );
  assert.equal(set.values[1], "og-player");
  assert.doesNotMatch(set.text, /og-player/);
  const removed = await writtenBatch({ ...plan, title: "" });
  assert.match(removed.text, /DELETE FROM dbo\.PlayerActiveTitle WHERE PlayerId = @playerId;/);
  assert.doesNotMatch(removed.text, /INSERT INTO dbo\.PlayerActiveTitle/);
  assert.doesNotMatch((await writtenBatch({ ...plan, title: null, country: "de" })).text, /PlayerActiveTitle/);
});

test("a title Recharged shows, or none, is the Recharged title too; an SMS or MSBL title leaves it (docs/adr/0016)", async () => {
  const plan = { country: null, deletes: [], updates: [], inserts: [] };
  const catalog = { get: () => Promise.resolve(TITLES) };
  const msc = await writtenBatch({ ...plan, title: "msl-3-time-world-champion-msc" }, catalog);
  assert.match(
    msc.text,
    /DELETE FROM dbo\.PlayerActiveTitle WHERE PlayerId = @playerId; INSERT INTO dbo\.PlayerActiveTitle \(PlayerId, TitleId\) SELECT @playerId, t\.Id FROM dbo\.PlayerTitle t WHERE t\.Code = @p1; DELETE FROM dbo\.PlayerRechargedTitle WHERE PlayerId = @playerId; INSERT INTO dbo\.PlayerRechargedTitle \(PlayerId, TitleId\) SELECT @playerId, t\.Id FROM dbo\.PlayerTitle t WHERE t\.Code = @p2; INSERT INTO dbo\.CommandLog/,
  );
  assert.deepEqual(msc.values.slice(1, 3), ["msl-3-time-world-champion-msc", "msl-3-time-world-champion-msc"]);
  for (const title of ["og-player", "legacy-rookie"]) {
    assert.match(
      (await writtenBatch({ ...plan, title }, catalog)).text,
      /INSERT INTO dbo\.PlayerRechargedTitle/,
      title,
    );
  }
  for (const title of ["tournament-winner-sms", "tournament-winner-msbl"]) {
    const other = await writtenBatch({ ...plan, title }, catalog);
    assert.match(other.text, /INSERT INTO dbo\.PlayerActiveTitle/, title);
    assert.doesNotMatch(other.text, /PlayerRechargedTitle/, title);
  }
  const none = await writtenBatch({ ...plan, title: "" }, catalog);
  assert.match(
    none.text,
    /DELETE FROM dbo\.PlayerActiveTitle WHERE PlayerId = @playerId; DELETE FROM dbo\.PlayerRechargedTitle WHERE PlayerId = @playerId; INSERT INTO dbo\.CommandLog/,
  );
  assert.doesNotMatch(
    (await writtenBatch({ ...plan, title: null, country: "de" }, catalog)).text,
    /PlayerRechargedTitle/,
  );
});

test("the stored profile has the selected title only while the player can select it", async () => {
  const sets = (selected: string, unlocked: readonly string[], tests: readonly string[], totalXp: string | null) => [
    [{ country: "" }],
    [],
    selected ? [{ TitleId: titleId(selected) }] : [],
    unlocked.map((code) => ({ TitleId: titleId(code) })),
    tests.map((code) => ({ TitleId: titleId(code) })),
    [],
    totalXp === null ? [] : [{ total_xp: totalXp }],
  ];
  const read = async (
    selected: string,
    unlocked: readonly string[],
    tests: readonly string[] = [],
    totalXp: string | null = null,
  ) =>
    createSqlProfileStore(
      createFakeDatabase(() => ({ sets: sets(selected, unlocked, tests, totalXp) })),
      {
        get: () => Promise.resolve(TITLES),
      },
    ).readProfile(223);

  const champion = await read("msl-3-time-world-champion-msc", [
    "msl-3-time-world-champion-msc",
    "legacy-rookie",
    "legacy-legend",
  ]);
  assert.equal(champion.title, "msl-3-time-world-champion-msc");
  const codes = champion.titles.map((title) => title.code);
  assert.deepEqual(codes.slice(0, 2), ["msl-3-time-world-champion-msc", "legacy-legend"]);
  assert.ok(codes.includes("og-player"));
  assert.ok(!codes.includes("legacy-rookie"), "only the highest legacy rank is offered");
  assert.deepEqual(champion.titles[0], {
    code: "msl-3-time-world-champion-msc",
    name: "3-TIME WORLD CHAMPION",
    category: "msl",
    categoryName: "MSL Titles",
    style: "msl-world",
    gameCode: "MSC",
  });
  // Test unlocks (player 223) add titles on top, also another player's fixed one; regular ones stay as they are.
  const tester = await read(
    "wfc-5012-daily-points-world-record",
    ["legacy-rookie"],
    ["wfc-5012-daily-points-world-record"],
  );
  assert.equal(tester.title, "wfc-5012-daily-points-world-record");
  assert.ok(tester.titles.some((title) => title.code === "legacy-rookie"));

  assert.equal((await read("og-player", [])).title, "og-player");
  assert.equal(
    (await read("msl-2023-world-champion", ["msl-2023-world-champion"])).title,
    "",
    "a template is never selected",
  );
  assert.equal((await read("tournament-winner-sms", [])).title, "", "a title no longer unlocked is not selected");
  assert.equal((await read("legacy-rookie", ["legacy-rookie", "legacy-legend"])).title, "");

  // An XP title needs no unlock: the player's XP gives it, and a selected one moves up with it (docs/adr/0024).
  const climber = await read("xp-level-1", [], [], "83400");
  assert.equal(climber.title, "xp-level-100");
  assert.deepEqual(climber.titles[0], {
    code: "xp-level-100",
    name: "STARTING LINEUP",
    category: "xp",
    categoryName: "XP Titles",
    style: "plain",
    gameCode: "",
  });
  assert.ok(!climber.titles.some((title) => title.code === "xp-level-1"), "only the one reached is offered");
  assert.equal((await read("xp-level-1", [])).title, "", "no XP, no XP title");
});

test("a title of shame shows in place of the selected title; a new title ends it (docs/adr/0021)", async () => {
  const shame = { title_id: titleId("respect-level-0"), locked_until: new Date("2026-12-20T18:00:00Z"), locked: true };
  const sets = [[{ country: "" }], [], [{ TitleId: titleId("og-player") }], [], [], [shame], []];
  const catalog = { get: () => Promise.resolve(TITLES) };
  const profile = await createSqlProfileStore(
    createFakeDatabase(() => ({ sets })),
    catalog,
  ).readProfile(223);
  assert.equal(profile.title, "respect-level-0");
  assert.deepEqual(profile.shameTitle, {
    code: "respect-level-0",
    name: "RESPECT LEVEL: 0",
    category: "shame",
    categoryName: "Titles of Shame",
    style: "shame",
    gameCode: "",
    lockedUntil: new Date("2026-12-20T18:00:00Z"),
    locked: true,
  });
  assert.ok(!profile.titles.some((title) => title.category === "shame"), "nobody selects a title of shame");

  const plan = { country: null, deletes: [], updates: [], inserts: [] };
  const ended = await writtenBatch({ ...plan, title: "og-player" }, catalog, sets);
  assert.match(
    ended.text,
    /INSERT INTO dbo\.PlayerActiveTitle \(PlayerId, TitleId\) SELECT @playerId, t\.Id FROM dbo\.PlayerTitle t WHERE t\.Code = @p1; DELETE FROM dbo\.PlayerShameTitle WHERE PlayerId = @playerId; DELETE FROM dbo\.PlayerRechargedTitle/,
  );
  // Without a title change, and for a player without one, nothing touches the titles of shame.
  assert.doesNotMatch((await writtenBatch({ ...plan, country: "de", title: null }, catalog, sets)).text, /Shame/);
  assert.doesNotMatch((await writtenBatch({ ...plan, title: "og-player" }, catalog)).text, /Shame/);
});
