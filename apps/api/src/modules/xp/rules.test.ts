import assert from "node:assert/strict";
import test from "node:test";
import {
  RULES_V1,
  decideMatchXp,
  rulesFor,
  xpDayEndsAt,
  xpDayOf,
  type MatchFacts,
  type MatchHistory,
  type XpRules,
} from "./rules.ts";

const AT = Date.parse("2026-12-20T19:00:00.000Z");
const FRESH: MatchHistory = { slotsUsed: 3, sameOpponentBefore: 0, previousAt: null };

function facts(overrides: Partial<MatchFacts> = {}): MatchFacts {
  return { won: true, goals: 10, forfeited: false, durationSeconds: null, playedAt: AT, ...overrides };
}

function xp(match: Partial<MatchFacts>, history: Partial<MatchHistory> = {}): number {
  return decideMatchXp(facts(match), { ...FRESH, ...history }, RULES_V1).xp;
}

test("a match: 30, 10 per goal, 50 for the win", () => {
  assert.equal(xp({ won: true, goals: 10 }), 180);
  assert.equal(xp({ won: false, goals: 7 }), 100);
  assert.equal(xp({ won: false, goals: 0 }), 30);
  assert.equal(xp({ won: false, goals: 9 }), 120);
});

test("goals are counted up to 10 for the winner and 9 for the loser; none without goals", () => {
  assert.equal(xp({ won: true, goals: 12 }), 180);
  assert.equal(xp({ won: false, goals: 11 }), 120);
  assert.equal(xp({ won: true, goals: null }), 80);
  assert.equal(xp({ won: false, goals: null }), 30);
  assert.equal(decideMatchXp(facts({ goals: 12 }), FRESH, RULES_V1).goalsCounted, 10);
});

test("the day's first three matches count double; the first carries the daily bonus", () => {
  const first = decideMatchXp(facts(), { ...FRESH, slotsUsed: 0 }, RULES_V1);
  assert.deepEqual(first, {
    xp: 460,
    daySlot: 1,
    goalsCounted: 10,
    parts: { match: 30, goals: 100, win: 50, boost: 180, reduction: 0, dailyBonus: 100 },
    reducedBy: [],
    reason: null,
    rulesVersion: 1,
  });
  assert.equal(decideMatchXp(facts(), { ...FRESH, slotsUsed: 1 }, RULES_V1).daySlot, 2);
  assert.equal(xp({}, { slotsUsed: 1 }), 360);
  assert.equal(xp({ won: false, goals: 7 }, { slotsUsed: 2 }), 200);
  const fourth = decideMatchXp(facts(), { ...FRESH, slotsUsed: 3 }, RULES_V1);
  assert.equal(fourth.daySlot, null);
  assert.equal(fourth.xp, 180);
});

test("a forfeit gives the player who gave up nothing; the winner the usual", () => {
  const quitter = decideMatchXp(facts({ won: false, goals: 5, forfeited: true }), { ...FRESH, slotsUsed: 0 }, RULES_V1);
  assert.deepEqual(quitter, {
    xp: 0,
    daySlot: null,
    goalsCounted: 0,
    parts: null,
    reducedBy: [],
    reason: "forfeit",
    rulesVersion: 1,
  });
  assert.equal(xp({ won: true, goals: 3 }), 110);
});

test("a match under 60 seconds gives nothing; with a duration the quick-match rule is off", () => {
  assert.equal(decideMatchXp(facts({ durationSeconds: 59 }), FRESH, RULES_V1).reason, "too_short");
  assert.equal(xp({ durationSeconds: 59 }), 0);
  assert.equal(xp({ durationSeconds: 60 }), 180);
  assert.equal(xp({ durationSeconds: 300 }, { previousAt: AT - 60_000 }), 180);
});

test("half from the 5th match against the same opponent within 24 hours", () => {
  assert.equal(xp({}, { sameOpponentBefore: 3 }), 180);
  const fifth = decideMatchXp(facts(), { ...FRESH, sameOpponentBefore: 4 }, RULES_V1);
  assert.equal(fifth.xp, 90);
  assert.deepEqual(fifth.reducedBy, ["same_opponent"]);
  assert.equal(fifth.parts?.reduction, -90);
});

test("half for a match ending less than 3 minutes after the previous one, without a duration", () => {
  assert.equal(xp({}, { previousAt: AT - 3 * 60_000 }), 180);
  const quick = decideMatchXp(facts(), { ...FRESH, previousAt: AT - 3 * 60_000 + 1 }, RULES_V1);
  assert.equal(quick.xp, 90);
  assert.deepEqual(quick.reducedBy, ["quick_match"]);
});

test("both rules leave a quarter, rounded down; the parts always add up", () => {
  const both = decideMatchXp(
    facts({ won: false, goals: 0 }),
    { slotsUsed: 3, sameOpponentBefore: 9, previousAt: AT - 1_000 },
    RULES_V1,
  );
  assert.equal(both.xp, 7);
  assert.deepEqual(both.reducedBy, ["same_opponent", "quick_match"]);
  const parts = both.parts;
  assert.ok(parts);
  assert.equal(parts.match + parts.goals + parts.win + parts.boost + parts.reduction + parts.dailyBonus, both.xp);
});

test("a boosted match can be halved; the daily bonus stays whole", () => {
  const decision = decideMatchXp(facts(), { slotsUsed: 0, sameOpponentBefore: 4, previousAt: null }, RULES_V1);
  assert.equal(decision.xp, 280);
  assert.deepEqual(decision.parts, { match: 30, goals: 100, win: 50, boost: 180, reduction: -180, dailyBonus: 100 });
});

test("the rules version is chosen by when the match was played", () => {
  const v2: XpRules = { ...RULES_V1, version: 2, validFromUtc: "2027-01-01T00:00:00.000Z", winXp: 60 };
  const versions = [RULES_V1, v2];
  assert.equal(rulesFor(Date.parse("2026-11-01T00:00:00Z"), versions).version, 1);
  assert.equal(rulesFor(Date.parse("2026-12-31T23:59:59Z"), versions).version, 1);
  assert.equal(rulesFor(new Date("2027-01-01T00:00:00Z"), versions).version, 2);
  assert.equal(rulesFor(AT).version, 1);
});

test("the XP day is the UTC date and ends at the next 00:00 UTC", () => {
  assert.equal(xpDayOf(Date.parse("2026-12-20T23:59:59.999Z")), "2026-12-20");
  assert.equal(xpDayOf(new Date("2026-12-21T00:00:00.000Z")), "2026-12-21");
  assert.equal(xpDayEndsAt(Date.parse("2026-12-20T19:00:00.000Z")).toISOString(), "2026-12-21T00:00:00.000Z");
});
