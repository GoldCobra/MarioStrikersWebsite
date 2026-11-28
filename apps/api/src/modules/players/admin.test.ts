import assert from "node:assert/strict";
import test from "node:test";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { ADMIN_PLAYER_SEARCH_LIMIT, createPlayerAdmin, type PlayerAdminStore } from "./admin.ts";
import { containsPattern, createSqlPlayerAdminStore } from "./repository.ts";

/** A statement's text on one line, as the assertions read it. */
const flat = (text = ""): string => text.replace(/\s+/g, " ").trim();

const VIRT = { player_id: 1632, name: "Virtue", discord_id: "300000000000001632" };

test("a search sends the text, a player id only for a whole number of an INT, and at most 20 rows", async () => {
  const asked: [string, number | null, number][] = [];
  const store: PlayerAdminStore = {
    search: (text, playerId, limit) => {
      asked.push([text, playerId, limit]);
      return Promise.resolve([]);
    },
    rename: () => Promise.reject(new Error("unused")),
  };
  const admin = createPlayerAdmin({ store });
  for (const query of [" virt ", "1632", "195905866527014912", "12.5", "0", "", undefined]) await admin.search(query);
  assert.deepEqual(asked, [
    ["virt", null, ADMIN_PLAYER_SEARCH_LIMIT],
    ["1632", 1632, ADMIN_PLAYER_SEARCH_LIMIT],
    ["195905866527014912", null, ADMIN_PLAYER_SEARCH_LIMIT],
    ["12.5", null, ADMIN_PLAYER_SEARCH_LIMIT],
    ["0", null, ADMIN_PLAYER_SEARCH_LIMIT],
  ]);
  assert.equal(ADMIN_PLAYER_SEARCH_LIMIT, 20);
});

test("a rename refreshes the leaderboards only when it changed a name", async () => {
  let refreshes = 0;
  const names = new Map([[1632, "Virtue"]]);
  const admin = createPlayerAdmin({
    store: {
      search: () => Promise.resolve([]),
      rename: (playerId, name) => {
        const before = names.get(playerId);
        if (before === undefined) return Promise.resolve(null);
        names.set(playerId, name);
        return Promise.resolve({ before: { playerId, name: before, discordId: "1" }, changed: before !== name });
      },
    },
    onChange: () => {
      refreshes += 1;
    },
  });
  assert.deepEqual(await admin.rename(1632, " Virt "), {
    kind: "renamed",
    player: { playerId: 1632, name: "Virt", discordId: "1" },
    previousName: "Virtue",
    changed: true,
  });
  assert.equal((await admin.rename(1632, "Virt")).kind, "renamed");
  assert.deepEqual(await admin.rename(1632, "Vi"), {
    kind: "invalid",
    code: "LENGTH",
    message: "A name has 3–24 characters; this one has 2.",
  });
  assert.deepEqual(await admin.rename(7, "Nobody"), { kind: "not_found" });
  assert.equal(refreshes, 1);
});

test("the SQL search: any case, the text's wildcards taken literally, an exact id first", async () => {
  const database = createFakeDatabase(() => [VIRT]);
  const rows = await createSqlPlayerAdminStore(database).search("50%_[x]!", null, 20);
  assert.deepEqual(rows, [{ playerId: 1632, name: "Virtue", discordId: "300000000000001632" }]);
  const [statement] = database.statements;
  const text = flat(statement?.text);
  assert.match(text, /SELECT TOP \(@p2\) p\.ID AS player_id, p\.Name AS name, p\.DiscordID AS discord_id/);
  assert.match(text, /WHERE p\.Name COLLATE Latin1_General_100_CI_AS LIKE @p3 ESCAPE N'!'/);
  assert.match(text, /OR p\.DiscordID = @text OR p\.ID = @playerId/);
  assert.match(
    text,
    /ORDER BY CASE WHEN p\.ID = @playerId OR p\.DiscordID = @text THEN 0 ELSE 1 END, p\.Name, p\.ID;$/,
  );
  assert.deepEqual(statement?.values, ["50%_[x]!", null, 20, "%50!%!_![x]!!%"]);
  assert.equal(containsPattern("Virt"), "%Virt%");
});

test("the SQL rename: the player under an update lock, then the name and the log in the same transaction", async () => {
  const database = createFakeDatabase(({ text }) => (text.includes("UPDLOCK") ? [VIRT] : undefined));
  assert.deepEqual(await createSqlPlayerAdminStore(database).rename(1632, "Virt"), {
    before: { playerId: 1632, name: "Virtue", discordId: "300000000000001632" },
    changed: true,
  });
  assert.deepEqual(database.transactions, ["begin", "commit"]);
  const [read, write] = database.statements;
  assert.equal(
    flat(read?.text),
    "SELECT ID AS player_id, Name AS name, DiscordID AS discord_id FROM dbo.Player WITH (UPDLOCK, HOLDLOCK) WHERE ID = @p0;",
  );
  assert.equal(
    flat(write?.text),
    "UPDATE dbo.Player SET Name = @p0 WHERE ID = @p1; INSERT INTO dbo.CommandLog (Command, Parameters) " +
      "VALUES (N'WebsiteAdminPlayerRename', @p2);",
  );
  assert.deepEqual(write?.values.slice(0, 2), ["Virt", 1632]);
  // Only dbo.Player.Name changes: history keeps the old name (owner, 2026-11-14).
  assert.doesNotMatch(flat(write.text), /Match|ClubRoster|FriendCodes|Tournament/);
  assert.deepEqual(JSON.parse(String(write.values[2])), { player_id: 1632, old: "Virtue", new: "Virt" });
});

test("the SQL rename writes nothing for the same name, but a change of case is a rename", async () => {
  const same = createFakeDatabase(({ text }) => (text.includes("UPDLOCK") ? [VIRT] : undefined));
  assert.equal((await createSqlPlayerAdminStore(same).rename(1632, "Virtue"))?.changed, false);
  assert.equal(same.statements.length, 1);

  const recased = createFakeDatabase(({ text }) => (text.includes("UPDLOCK") ? [VIRT] : undefined));
  assert.equal((await createSqlPlayerAdminStore(recased).rename(1632, "VIRTUE"))?.changed, true);
  assert.equal(recased.statements.length, 2);

  const missing = createFakeDatabase(() => []);
  assert.equal(await createSqlPlayerAdminStore(missing).rename(7, "Nobody"), null);
  assert.equal(missing.statements.length, 1);
});
