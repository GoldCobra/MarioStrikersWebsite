import assert from "node:assert/strict";
import test from "node:test";
import type { ClubSettingsValue } from "@ms/shared/clubs";
import {
  backupTable,
  CLEANUP_BY,
  CLEANUP_REASON,
  cleanupCheck,
  cleanupPlan,
  sameAsBackup,
  utcStamp,
} from "./cleanup.ts";
import { DAY_MS, type ClubMember, type ClubState, type PlanStep } from "./rules.ts";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");

const SETTINGS: ClubSettingsValue = {
  isOpen: true,
  regions: [],
  clubCodes: [],
  firstUniform: "",
  secondUniform: "",
  stadium: "",
  discordUrl: "",
};

function member(playerId: number): ClubMember {
  return {
    playerId,
    discordId: `10${playerId}`,
    name: `P${playerId}`,
    country: "",
    isOfficer: true,
    joinedAt: null,
    absentSince: null,
    absenceExempt: false,
  };
}

/** Club 7 "Byte Cannon" [BC] with its captain alone, never active. */
function club(extra: Partial<ClubState> = {}): ClubState {
  return {
    clubId: 7,
    publicId: "Ab3dEf9h",
    name: "Byte Cannon",
    tag: "BC",
    ownerDiscordId: "101",
    settings: SETTINGS,
    createdAt: null,
    establishedAt: NOW - 300 * DAY_MS,
    streakSince: null,
    inactiveSince: null,
    inactiveWarnedAt: null,
    deletionWarnedAt: null,
    activity: null,
    members: [member(1)],
    ...extra,
  };
}

test("only an inactive club with exactly one member qualifies, by the club list's 90-day rule", () => {
  assert.deepEqual(cleanupCheck(club(), NOW), { eligible: true, reason: "inactive with one member" });
  assert.equal(cleanupCheck(club({ activity: NOW - 91 * DAY_MS }), NOW).eligible, true);
  assert.deepEqual(cleanupCheck(club({ activity: NOW - 10 * DAY_MS }), NOW), { eligible: false, reason: "active" });
  // Marked inactive by the new-club counter: inactive whatever its activity.
  assert.equal(cleanupCheck(club({ activity: NOW - DAY_MS, inactiveSince: NOW - 2 * DAY_MS }), NOW).eligible, true);
  assert.deepEqual(cleanupCheck(club({ members: [member(1), member(2)] }), NOW), {
    eligible: false,
    reason: "2 members",
  });
  assert.deepEqual(cleanupCheck(club({ members: [] }), NOW), { eligible: false, reason: "0 members" });
});

test("a qualifying club goes the website's way, without the DM, its tag off the member's nickname", () => {
  const steps = cleanupPlan({ now: NOW, invitations: [] }, club());
  const isEvent = (step: PlanStep): step is Extract<PlanStep, { kind: "event" }> => step.kind === "event";
  const isLog = (step: PlanStep): step is Extract<PlanStep, { kind: "log" }> => step.kind === "log";
  const event = steps.find(isEvent);
  assert.ok(event);
  assert.equal(event.event.type, "club.deleted");
  assert.deepEqual(event.event.payload.dm, []);
  assert.deepEqual(event.event.payload.nick, [{ discord_id: "101", old_tag: "BC" }]);
  assert.ok(steps.some((step) => step.kind === "deleteClub" && step.clubId === 7));
  const log = steps.find(isLog);
  assert.ok(log);
  assert.equal(log.command, "WebsiteClubDelete");
  assert.equal(log.parameters.by, CLEANUP_BY);
  assert.equal(log.parameters.reason, CLEANUP_REASON);
  assert.deepEqual(cleanupPlan({ now: NOW, invitations: [] }, club({ activity: NOW - DAY_MS })), []);
});

test("a club whose members or open invitations changed since the backup is not the backed-up club", () => {
  const invitation = {
    id: 41,
    clubId: 7,
    playerId: 9,
    invitedByPlayerId: 1,
    status: "open" as const,
    createdAt: NOW,
    expiresAt: NOW,
  };
  assert.equal(sameAsBackup({ invitations: [] }, club(), { members: [1], openInvitations: [] }), true);
  assert.equal(sameAsBackup({ invitations: [invitation] }, club(), { members: [1], openInvitations: [41] }), true);
  assert.equal(sameAsBackup({ invitations: [invitation] }, club(), { members: [1], openInvitations: [] }), false);
  assert.equal(
    sameAsBackup({ invitations: [] }, club({ members: [member(2)] }), { members: [1], openInvitations: [] }),
    false,
  );
});

test("backup tables are named by table and day", () => {
  assert.equal(utcStamp(new Date(NOW)), "20261130");
  assert.equal(backupTable("ClubRoster", "20261130"), "ClubRoster_Backup_20261130");
  assert.throws(() => backupTable("Club", "2026-11-30"));
});
