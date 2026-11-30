// npm run ops:club-cleanup -- --ids=<id,…> <mode> [--stamp=yyyymmdd]: the one-off deletion of inactive clubs with a
// single member (owner 2026-11-30; modules/clubs/cleanup.ts). Modes, in this order:
//   --backup        copy the listed clubs' rows of every touched table into dbo.<Table>_Backup_<stamp>
//   (none)          dry run: which clubs qualify now, nothing written
//   --apply         delete each qualifying club in its own transaction (only with the day's backup holding them all)
//   --verify        what is left, the CommandLog lines and how far the bot is with the club.deleted events
//   --drop-backups  drop the day's backup tables once the deletion is verified

import { clubNameKey } from "@ms/shared/clubs";
import {
  backedUpPeople,
  backupClubs,
  backupDifferences,
  backupHoldsClubs,
  cleanupCheck,
  cleanupPlan,
  dropBackups,
  sameAsBackup,
  utcStamp,
  verifyCleanup,
} from "../modules/clubs/cleanup.ts";
import { createSqlClubStore } from "../modules/clubs/management-repository.ts";
import { runOperation } from "./run-operation.ts";

const args = process.argv.slice(2);
const value = (name: string): string => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
const ids = [
  ...new Set(
    value("--ids")
      .split(",")
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isInteger(id) && id > 0),
  ),
];
const stamp = value("--stamp") || utcStamp(new Date());

await runOperation("ops:club-cleanup", async ({ database }) => {
  if (args.includes("--drop-backups")) return { dropped: await dropBackups(database, stamp) };
  if (!ids.length) throw new Error("--ids=<id,…> is required.");
  if (args.includes("--backup")) return { stamp, backed_up_rows: await backupClubs(database, ids, stamp) };
  if (args.includes("--verify")) {
    const report = await verifyCleanup(database, ids);
    return {
      clubs_left: report.clubsLeft,
      roster_rows_left: report.rosterLeft,
      clubs_with_members: report.clubsWithMembers,
      command_log_lines: report.logs,
      events: report.events.length,
      events_processed: report.events.filter((event) => event.ProcessedAtUtc !== null).length,
      events_with_errors: report.events
        .filter((event) => event.LastError)
        .map((event) => ({ id: event.Id, club_id: event.ClubId, tag: event.ClubTag, error: event.LastError })),
      done_effects: report.events.map((event) => ({
        club_id: event.ClubId,
        tag: event.ClubTag,
        done: event.DoneEffects,
      })),
    };
  }

  const apply = args.includes("--apply");
  if (apply && !(await backupHoldsClubs(database, ids, stamp))) {
    throw new Error(`The backup of ${stamp} does not hold every listed club; run --backup first.`);
  }
  const store = createSqlClubStore(database, clubNameKey);
  const results: { club_id: number; tag?: string; name?: string; member?: string; result: string }[] = [];
  for (const id of ids) {
    // A club changed since --backup stays: every touched table is compared first, and the deletion's own locked read
    // of the members and open invitations is compared once more.
    if (apply) {
      const differing = await backupDifferences(database, id, stamp);
      if (differing.length) {
        results.push({ club_id: id, result: `skipped (changed since the backup: ${differing.join(", ")})` });
        continue;
      }
    }
    const backup = apply ? await backedUpPeople(database, id, stamp) : null;
    const now = Date.now();
    const seen: { current: { tag: string; name: string; member: string; reason: string; eligible: boolean } | null } = {
      current: null,
    };
    const changed = await store.changeClub(id, now, (state, club) => {
      const check = cleanupCheck(club, now);
      const unchanged = backup === null || sameAsBackup(state, club, backup);
      seen.current = {
        tag: club.tag,
        name: club.name,
        member: club.members[0]?.name ?? "",
        ...(check.eligible && !unchanged ? { eligible: false, reason: "changed since the backup" } : check),
      };
      return apply && unchanged ? cleanupPlan(state, club) : [];
    });
    const found = seen.current;
    if (!found) {
      results.push({ club_id: id, result: "not found" });
      continue;
    }
    const result = !found.eligible
      ? `skipped (${found.reason})`
      : apply
        ? changed
          ? "deleted"
          : "not deleted"
        : "would delete";
    results.push({ club_id: id, tag: found.tag, name: found.name, member: found.member, result });
  }
  const count = (result: string): number => results.filter((row) => row.result === result).length;
  return {
    applied: apply,
    stamp,
    listed: ids.length,
    ...(apply ? { deleted: count("deleted") } : { would_delete: count("would delete") }),
    skipped: results.filter((row) => row.result.startsWith("skipped") || row.result === "not found").length,
    clubs: results,
  };
});
