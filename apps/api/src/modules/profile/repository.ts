// The profile editor's store (ProfileStore of service.ts): SQL of the signed-in player's own profile. A new profile
// is created by dbo.EnsurePlayer (player-identity.ts, docs/adr/0017), the one routine that creates profiles: it locks
// the Discord id's key range, so parallel logins wait for each other and reuse the row the first one created, and it
// logs every creation in dbo.CommandLog. A save reads the profile under update locks, decides and writes in one
// transaction, and is logged too. The selected title, the player's unlocked titles, their temporary test unlocks, a
// title of shame and the XP behind their XP titles (docs/adr/0024) are read with the profile; the title catalog comes
// from its cache. A new title that Recharged shows, or none, becomes the player's Recharged title as well
// (dbo.PlayerRechargedTitle, docs/adr/0016); a new title ends a title of shame whose deadline has passed
// (titles/shame.ts, docs/adr/0021).

import { normalizeText } from "@ms/shared/text";
import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t, type Statement } from "../../db/sql.ts";
import { isUniqueViolation } from "../../lib/sql-errors.ts";
import { fetchClubIdsByDiscordId, fetchPlayerIdByDiscordId } from "../players/repository.ts";
import { changesRechargedTitle } from "../recharged/service.ts";
import { availableTitles, selectedTitle, toTitleOption, type CatalogTitle } from "../titles/availability.ts";
import type { TitleCatalog } from "../titles/repository.ts";
import { shameTitleOf, toShameTitleRow } from "../titles/shame.ts";
import { TITLE_XP, titleXpLevel } from "../xp/repository.ts";
import type {
  ChangePlan,
  CodeKey,
  CountryOption,
  EnsuredPlayer,
  PlayerSource,
  ProfileStore,
  StoredFriendCode,
  StoredProfile,
} from "./service.ts";

/** dbo.Enumeration rarely changes; the countries are read once an hour. */
const COUNTRIES_TTL_MS = 60 * 60 * 1000;

/** dbo.EnsurePlayer's answer: the Discord id's player and whether this call created it. */
interface EnsuredPlayerRecord {
  PlayerId: number | null;
  Created: boolean;
}

interface CountryRecord {
  Code: string;
  Description: string | null;
}

// The profile batch's rows extend Row: its result sets arrive as Row[][] and are read as ProfileSets.

interface PlayerRecord extends Row {
  country: string | null;
}

interface FriendCodeRecord extends Row {
  GameType: number;
  Region: string;
  LineSeq: number;
  Code: string;
}

interface TitleIdRecord extends Row {
  TitleId: number;
}

interface TakenCodeRecord extends Row {
  GameType: number;
  Code: string;
}

/** The profile batch's result sets in its order; the taken codes only when a save asks for some. */
type ProfileSets = [
  players: PlayerRecord[],
  codes: FriendCodeRecord[],
  activeTitles: TitleIdRecord[],
  unlocks: TitleIdRecord[],
  testUnlocks: TitleIdRecord[],
  shameTitles: Row[],
  titleXp: Row[],
  taken?: TakenCodeRecord[],
];

/** The Discord id's player; dbo.EnsurePlayer creates one with this name (and logs the source) when there is none. */
async function ensurePlayerOnce(
  db: Queries,
  discordId: string,
  name: string,
  source: PlayerSource,
): Promise<EnsuredPlayer> {
  const record = await db.row<EnsuredPlayerRecord>(sql`
    EXEC dbo.EnsurePlayer @DiscordId = ${t.nvarchar(discordId, 25)}, @Name = ${t.nvarchar(name, 100)},
      @Source = ${t.varchar(source, 32)};
  `);
  if (!record?.PlayerId) throw new Error("Player profile could not be created.");
  return { playerId: record.PlayerId, created: record.Created };
}

/** dbo.Enumeration's countries, the code in lower case; a row without a code is left out. */
async function fetchCountries(db: Queries): Promise<CountryOption[]> {
  const rows = await db.rows<CountryRecord>(sql`
    SELECT Code, Description FROM dbo.Enumeration WHERE Type = N'country';
  `);
  return rows
    .map((row) => ({ code: normalizeText(row.Code).toLowerCase(), name: normalizeText(row.Description) }))
    .filter((row) => row.code !== "");
}

/**
 * The profile batch. With `lock` (a save), the player, the Switch code, the selected title and a title of shame stay
 * under update locks until the transaction ends, so nothing changes them between the decision and the writes. With
 * `taken`, it also reads which of these codes other players have in the same game.
 */
function profileStatement(playerId: number, lock: boolean, taken: readonly CodeKey[]): Statement {
  const hint = lock ? sql` WITH (UPDLOCK, HOLDLOCK)` : sql``;
  const pairs = taken.map((key) => sql`(fc.GameType = ${key.gameType} AND fc.Code = ${t.nvarchar(key.code, 17)})`);
  const takenCodes = pairs.length
    ? sql`
      SELECT fc.GameType, fc.Code
      FROM dbo.FriendCodes fc
      WHERE fc.Player <> @playerId AND (${sql.join(pairs, " OR ")});`
    : sql``;
  return sql`
    DECLARE @playerId INT = ${playerId};
    SELECT p.Country AS country FROM dbo.Player p${hint} WHERE p.ID = @playerId;
    SELECT fc.GameType, fc.Region, fc.LineSeq, fc.Code
    FROM dbo.FriendCodes fc${hint}
    WHERE fc.Player = @playerId AND fc.GameType = 3
    ORDER BY fc.LineSeq;
    SELECT a.TitleId FROM dbo.PlayerActiveTitle a${hint} WHERE a.PlayerId = @playerId;
    SELECT u.TitleId FROM dbo.PlayerTitleUnlock u WHERE u.PlayerId = @playerId;
    SELECT x.TitleId FROM dbo.PlayerTitleTestUnlock x WHERE x.PlayerId = @playerId;
    SELECT s.TitleId AS title_id, s.LockedUntilUtc AS locked_until,
      CAST(CASE WHEN s.LockedUntilUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS BIT) AS locked
    FROM dbo.PlayerShameTitle s${hint} WHERE s.PlayerId = @playerId;
    ${TITLE_XP}
    ${takenCodes}
  `;
}

async function fetchProfile(
  db: Queries,
  playerId: number,
  catalog: readonly CatalogTitle[],
  options: { readonly lock: boolean; readonly taken?: readonly CodeKey[] },
): Promise<{ profile: StoredProfile; taken: CodeKey[] }> {
  const [players, codes, activeTitles, unlocks, testUnlocks, shameTitles, titleXp, taken = []] = (await db.sets(
    profileStatement(playerId, options.lock, options.taken ?? []),
  )) as ProfileSets;
  const [player] = players;
  if (!player) throw new Error(`Player ${playerId} not found.`);
  const unlocked = unlocks.map((row) => row.TitleId);
  const holder = {
    playerId,
    testUnlockedIds: testUnlocks.map((row) => row.TitleId),
    xpLevel: titleXpLevel(titleXp),
  };
  const selected = selectedTitle(catalog, unlocked, activeTitles[0]?.TitleId ?? null, holder);
  // A title of shame shows in place of the selected one; the editor keeps the selection as it is underneath.
  const shame = shameTitleOf(catalog, toShameTitleRow(shameTitles));
  return {
    profile: {
      playerId,
      country: player.country?.trim() ?? "",
      codes: codes.map((row) => ({
        gameType: row.GameType,
        region: normalizeText(row.Region),
        lineSeq: row.LineSeq,
        code: normalizeText(row.Code),
      })),
      title: shame?.title.code ?? selected?.code ?? "",
      titles: availableTitles(catalog, unlocked, holder).map(toTitleOption),
      shameTitle: shame
        ? { ...toTitleOption(shame.title), lockedUntil: shame.lockedUntil, locked: shame.locked }
        : null,
    },
    taken: taken.map((row) => ({ gameType: row.GameType, code: normalizeText(row.Code) })),
  };
}

/**
 * The writes of a plan as one batch, in the plan's order (kept rows ascending, so no key collides), then the log. With
 * `recharged`, the title change is written to the player's Recharged title as well (changesRechargedTitle); with
 * `endsShame`, it ends the player's title of shame (its deadline has passed, as the service checked).
 */
function planStatement(
  playerId: number,
  plan: ChangePlan,
  audit: string,
  titles: { readonly recharged: boolean; readonly endsShame: boolean },
): Statement {
  // A friend code's key: the player's line in one game and region.
  const key = (row: StoredFriendCode): Statement =>
    sql`Player = @playerId AND GameType = ${row.gameType} AND Region = ${t.nvarchar(row.region, 4)}
      AND LineSeq = ${row.lineSeq}`;
  const statements = [sql`DECLARE @playerId INT = ${playerId};`];
  if (plan.country !== null) {
    statements.push(sql`UPDATE dbo.Player SET Country = ${t.nvarchar(plan.country, 25)} WHERE ID = @playerId;`);
  }
  for (const row of plan.deletes) {
    statements.push(sql`DELETE FROM dbo.FriendCodes WHERE ${key(row)};`);
  }
  for (const { row, lineSeq } of plan.updates) {
    statements.push(sql`UPDATE dbo.FriendCodes SET LineSeq = ${lineSeq} WHERE ${key(row)};`);
  }
  for (const row of plan.inserts) {
    statements.push(sql`INSERT INTO dbo.FriendCodes (Player, GameType, LineSeq, Region, Code)
      VALUES (@playerId, ${row.gameType}, ${row.lineSeq}, ${t.nvarchar(row.region, 4)}, ${t.nvarchar(row.code, 17)});`);
  }
  // A title of "" only removes the selected one; with `recharged`, the Recharged one goes the same way.
  if (plan.title !== null) {
    statements.push(sql`DELETE FROM dbo.PlayerActiveTitle WHERE PlayerId = @playerId;`);
    if (plan.title) {
      statements.push(sql`INSERT INTO dbo.PlayerActiveTitle (PlayerId, TitleId)
        SELECT @playerId, t.Id FROM dbo.PlayerTitle t WHERE t.Code = ${t.varchar(plan.title, 64)};`);
    }
    if (titles.endsShame) statements.push(sql`DELETE FROM dbo.PlayerShameTitle WHERE PlayerId = @playerId;`);
    if (titles.recharged) {
      statements.push(sql`DELETE FROM dbo.PlayerRechargedTitle WHERE PlayerId = @playerId;`);
      if (plan.title) {
        statements.push(sql`INSERT INTO dbo.PlayerRechargedTitle (PlayerId, TitleId)
          SELECT @playerId, t.Id FROM dbo.PlayerTitle t WHERE t.Code = ${t.varchar(plan.title, 64)};`);
      }
    }
  }
  statements.push(
    sql`INSERT INTO dbo.CommandLog (Command, Parameters) VALUES (N'WebsiteProfileSave', ${t.nvarchar(audit, 4000)});`,
  );
  return sql.join(statements, "\n");
}

export function createSqlProfileStore(database: Database, titles: Pick<TitleCatalog, "get">): ProfileStore {
  let countries: { readonly at: number; readonly rows: Promise<readonly CountryOption[]> } | null = null;

  return {
    async ensurePlayer(discordId, name, source) {
      try {
        return await ensurePlayerOnce(database, discordId, name, source);
      } catch (error) {
        // A bot's legacy procedure inserted the same Discord id at the same moment (they do not take the procedure's
        // lock): use its row.
        if (!isUniqueViolation(error)) throw error;
        return ensurePlayerOnce(database, discordId, name, source);
      }
    },

    findPlayerId(discordId) {
      return fetchPlayerIdByDiscordId(database, discordId);
    },

    findClubIds(discordId) {
      return fetchClubIdsByDiscordId(database, discordId);
    },

    async readProfile(playerId) {
      const catalog = await titles.get();
      return (await fetchProfile(database, playerId, catalog, { lock: false })).profile;
    },

    countries() {
      if (countries && Date.now() - countries.at < COUNTRIES_TTL_MS) return countries.rows;
      const rows = fetchCountries(database).catch((error: unknown) => {
        countries = null;
        throw error;
      });
      countries = { at: Date.now(), rows };
      return rows;
    },

    async saveProfile(playerId, codes, decide) {
      const catalog = await titles.get();
      return database.transaction(async (tx) => {
        const { profile, taken } = await fetchProfile(tx, playerId, catalog, { lock: true, taken: codes });
        const decision = decide(profile, taken);
        if (decision.plan) {
          const recharged = changesRechargedTitle(catalog, decision.plan.title);
          const endsShame = decision.plan.title !== null && profile.shameTitle !== null;
          await tx.execute(planStatement(playerId, decision.plan, decision.audit, { recharged, endsShame }));
        }
        return decision.result;
      });
    },
  };
}
