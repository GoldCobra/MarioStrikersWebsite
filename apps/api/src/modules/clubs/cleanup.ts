// The one-off cleanup of inactive clubs with a single member (owner 2026-11-30, npm run ops:club-cleanup): which
// clubs qualify, their deletion, and the backup tables and checks around it. A club goes the way the website deletes
// one (deletionPlan: the club with everything attached, a club.deleted event whose nick entries make the bot take
// the tag off the member's nickname, a CommandLog line), without the member's DM (owner), and only while it is still
// inactive with exactly one member.

import { DEFAULT_ACTIVITY_WINDOW_DAYS, isActivityActive } from "../../lib/dates.ts";
import type { Database, Row } from "../../db/database.ts";
import { sql, t, type Statement } from "../../db/sql.ts";
import { deletionPlan, type ClubState, type LockedState, type PlanStep } from "./rules.ts";

export const CLEANUP_REASON = "cleanup: inactive with one member";
export const CLEANUP_BY = "ops:club-cleanup";

/** Whether a club qualifies: exactly one member and inactive, by the club list's rule (90 days, or marked inactive). */
export function cleanupCheck(
  club: ClubState,
  now: number,
  activityWindowDays = DEFAULT_ACTIVITY_WINDOW_DAYS,
): { readonly eligible: boolean; readonly reason: string } {
  if (club.members.length !== 1) return { eligible: false, reason: `${club.members.length} members` };
  if (club.inactiveSince === null && isActivityActive(club.activity, now, activityWindowDays)) {
    return { eligible: false, reason: "active" };
  }
  return { eligible: true, reason: "inactive with one member" };
}

/** The club's deletion when it qualifies, else nothing. */
export function cleanupPlan(
  state: Pick<LockedState, "now" | "invitations">,
  club: ClubState,
  activityWindowDays = DEFAULT_ACTIVITY_WINDOW_DAYS,
): PlanStep[] {
  if (!cleanupCheck(club, state.now, activityWindowDays).eligible) return [];
  return deletionPlan(state, club, CLEANUP_REASON, { by: CLEANUP_BY, notify: false });
}

/** The tables a deletion touches, by the column naming the club; their rows of the listed clubs are backed up. */
export const CLEANUP_TABLES: readonly { readonly table: string; readonly column: string }[] = [
  { table: "Club", column: "ID" },
  { table: "ClubRoster", column: "Club" },
  { table: "ClubInvitation", column: "ClubId" },
  { table: "ClubJoinBlock", column: "ClubId" },
  { table: "ClubLogo", column: "ClubId" },
  { table: "_PlayerLobby", column: "Club" },
];

/** The backup table of a table for a day, e.g. dbo.ClubRoster_Backup_20261130. */
export function backupTable(table: string, stamp: string): string {
  if (!/^\d{8}$/.test(stamp)) throw new Error(`Stamp '${stamp}' is not yyyymmdd.`);
  return `${table}_Backup_${stamp}`;
}

/** yyyymmdd of a date in UTC. */
export function utcStamp(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

const idList = (ids: readonly number[]): Statement => sql.list(ids.map((id) => t.int(id)));

interface CountRecord extends Row {
  n: number;
}

/** Copies the listed clubs' rows of every touched table into the day's backup tables; refuses if one exists. */
export async function backupClubs(
  database: Database,
  ids: readonly number[],
  stamp: string,
): Promise<Record<string, number>> {
  return database.transaction(async (tx) => {
    const copied: Record<string, number> = {};
    for (const { table, column } of CLEANUP_TABLES) {
      const backup = backupTable(table, stamp);
      const exists = await tx.row<CountRecord>(sql`
        SELECT COUNT(*) AS n FROM sys.tables WHERE name = ${t.nvarchar(backup, 128)} AND schema_id = SCHEMA_ID('dbo');
      `);
      if (Number(exists?.n) > 0) throw new Error(`dbo.${backup} exists already.`);
      await tx.execute(sql`
        SELECT * INTO dbo.${sql.raw(backup)} FROM dbo.${sql.raw(table)} WHERE ${sql.raw(column)} IN (${idList(ids)});
      `);
      const count = await tx.row<CountRecord>(sql`SELECT COUNT(*) AS n FROM dbo.${sql.raw(backup)};`);
      copied[table] = count?.n ?? 0;
    }
    return copied;
  });
}

/**
 * The tables whose rows of a club differ from the day's backup (EXCEPT both ways): a club changed since --backup is
 * not deleted, so the backup always holds what a deletion removes.
 */
export async function backupDifferences(database: Database, clubId: number, stamp: string): Promise<string[]> {
  const differing: string[] = [];
  for (const { table, column } of CLEANUP_TABLES) {
    const live = sql`SELECT * FROM dbo.${sql.raw(table)} WHERE ${sql.raw(column)} = ${t.int(clubId)}`;
    const kept = sql`SELECT * FROM dbo.${sql.raw(backupTable(table, stamp))} WHERE ${sql.raw(column)} = ${t.int(clubId)}`;
    const count = await database.row<CountRecord>(sql`
      SELECT (SELECT COUNT(*) FROM (${live} EXCEPT ${kept}) a) + (SELECT COUNT(*) FROM (${kept} EXCEPT ${live}) b) AS n;
    `);
    if (Number(count?.n) !== 0) differing.push(table);
  }
  return differing;
}

/** The backed-up members and open invitations of a club, to compare with the rows the deletion locks. */
export async function backedUpPeople(
  database: Database,
  clubId: number,
  stamp: string,
): Promise<{ readonly members: number[]; readonly openInvitations: number[] }> {
  const [members, invitations] = (await database.sets(sql`
    SELECT Player AS id FROM dbo.${sql.raw(backupTable("ClubRoster", stamp))} WHERE Club = ${t.int(clubId)};
    SELECT Id AS id FROM dbo.${sql.raw(backupTable("ClubInvitation", stamp))}
    WHERE ClubId = ${t.int(clubId)} AND Status = 'open';
  `)) as [IdRecord[], IdRecord[]];
  return { members: members.map((row) => row.id), openInvitations: invitations.map((row) => row.id) };
}

/** Whether the locked state still has exactly the backed-up members and open invitations. */
export function sameAsBackup(
  state: Pick<LockedState, "invitations">,
  club: ClubState,
  backup: { readonly members: readonly number[]; readonly openInvitations: readonly number[] },
): boolean {
  const same = (a: readonly number[], b: readonly number[]): boolean =>
    a.length === b.length &&
    [...a].sort((x, y) => x - y).every((id, index) => id === [...b].sort((x, y) => x - y)[index]);
  const open = state.invitations
    .filter((invitation) => invitation.clubId === club.clubId)
    .map((invitation) => invitation.id);
  return (
    same(
      club.members.map((member) => member.playerId),
      backup.members,
    ) && same(open, backup.openInvitations)
  );
}

interface IdRecord extends Row {
  id: number;
}

/** Whether the day's backup holds every listed club (the apply runs only then). */
export async function backupHoldsClubs(database: Database, ids: readonly number[], stamp: string): Promise<boolean> {
  for (const { table } of CLEANUP_TABLES) {
    const exists = await database.row<CountRecord>(sql`
      SELECT COUNT(*) AS n FROM sys.tables WHERE name = ${t.nvarchar(backupTable(table, stamp), 128)}
        AND schema_id = SCHEMA_ID('dbo');
    `);
    if (Number(exists?.n) !== 1) return false;
  }
  const clubs = await database.row<CountRecord>(sql`
    SELECT COUNT(DISTINCT ID) AS n FROM dbo.${sql.raw(backupTable("Club", stamp))} WHERE ID IN (${idList(ids)});
  `);
  return Number(clubs?.n) === ids.length;
}

/** Drops the day's backup tables (after the deletion is verified). */
export async function dropBackups(database: Database, stamp: string): Promise<string[]> {
  const dropped: string[] = [];
  for (const { table } of CLEANUP_TABLES) {
    const backup = backupTable(table, stamp);
    await database.execute(sql`DROP TABLE IF EXISTS dbo.${sql.raw(backup)};`);
    dropped.push(`dbo.${backup}`);
  }
  return dropped;
}

interface EventRecord extends Row {
  Id: number;
  ClubId: number;
  ClubTag: string | null;
  ProcessedAtUtc: Date | null;
  Attempts: number | null;
  LastError: string | null;
  DoneEffects: string | null;
}

/** What is left of the listed clubs, and how far the bot is with their club.deleted events. */
export async function verifyCleanup(
  database: Database,
  ids: readonly number[],
): Promise<{
  readonly clubsLeft: number;
  readonly rosterLeft: number;
  readonly clubsWithMembers: number;
  readonly logs: number;
  readonly events: readonly EventRecord[];
}> {
  const [clubs, roster, listed, logs, events] = (await database.sets(sql`
    SELECT COUNT(*) AS n FROM dbo.Club WHERE ID IN (${idList(ids)});
    SELECT COUNT(*) AS n FROM dbo.ClubRoster WHERE Club IN (${idList(ids)});
    SELECT COUNT(*) AS n FROM dbo.Club c WHERE EXISTS (SELECT 1 FROM dbo.ClubRoster cr WHERE cr.Club = c.ID);
    SELECT COUNT(*) AS n FROM dbo.CommandLog
    WHERE Command = N'WebsiteClubDelete' AND Parameters LIKE ${t.nvarchar(`%"by":"${CLEANUP_BY}"%`, 4000)};
    SELECT Id, ClubId, ClubTag, ProcessedAtUtc, Attempts, LastError, DoneEffects
    FROM dbo.ClubEvent WHERE Type = 'club.deleted' AND ClubId IN (${idList(ids)})
    ORDER BY Id;
  `)) as [CountRecord[], CountRecord[], CountRecord[], CountRecord[], EventRecord[]];
  return {
    clubsLeft: clubs[0]?.n ?? 0,
    rosterLeft: roster[0]?.n ?? 0,
    clubsWithMembers: listed[0]?.n ?? 0,
    logs: logs[0]?.n ?? 0,
    events,
  };
}
