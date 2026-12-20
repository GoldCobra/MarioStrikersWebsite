import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger, type Logger } from "../../lib/logger.ts";
import { createXpService, toMatchXpResponse, toXpResponse, type MatchXpView } from "./service.ts";
import { createMemoryXpStore, type XpReportFacts, type XpState } from "./store.ts";

const NOW = Date.parse("2026-12-20T19:00:00.000Z");
const LIVE: Partial<XpState> = {
  mode: "on",
  epoch: 1,
  epochStartedAt: new Date(NOW - 10 * 86_400_000),
  modeChangedAt: new Date(NOW - 10 * 86_400_000),
};

function silentLog(): Logger & { warnings: string[]; infos: string[] } {
  const warnings: string[] = [];
  const infos: string[] = [];
  const into =
    (lines: string[]) =>
    (_details: unknown, message?: string): void => {
      lines.push(message ?? "");
    };
  return { ...silentLogger, warn: into(warnings), info: into(infos), warnings, infos };
}

function report(id: number, overrides: Partial<XpReportFacts> = {}): XpReportFacts {
  return {
    reportId: id,
    matchId: `wfc-${String(id)}`,
    playedAt: new Date(NOW - 60_000 * (100 - id)),
    processedAt: new Date(NOW - 60_000 * (100 - id) + 1_000),
    matchStatus: "completed",
    isMsc1v1: true,
    forfeitTeam: null,
    durationSeconds: 300,
    ruleset: "ranked-ft10-bo1",
    sides: [
      { team: 1, playerId: 11, score: 1, goals: 10 },
      { team: 2, playerId: 22, score: 0, goals: 7 },
    ],
    ...overrides,
  };
}

/** Makes a tester one since the day before NOW (testers count from when they were added). */
function backdateTester(store: ReturnType<typeof createMemoryXpStore>, playerId: number): void {
  const tester = store.testers.get(playerId);
  assert.ok(tester);
  store.testers.set(playerId, { ...tester, addedAt: new Date(NOW - 86_400_000) });
}

function setup(state: Partial<XpState> = LIVE, reports: XpReportFacts[] = [report(1)]) {
  const byId = new Map(reports.map((entry) => [entry.reportId, entry]));
  const names: Record<number, string> = { 11: "Cobra", 22: "Bowser", 33: "Daisy" };
  const store = createMemoryXpStore({
    now: () => NOW,
    state,
    reports: (id) => byId.get(id) ?? null,
    reportIds: () => [...byId.keys()],
    playerIdOf: (discordId) => (discordId === "111111111111111111" ? 11 : null),
    playerName: (playerId) => names[playerId] ?? null,
  });
  const log = silentLog();
  const xp = createXpService({ store, log, now: () => NOW });
  return { store, xp, log, byId };
}

test("off: no XP is written and none is shown", async () => {
  const { xp, store } = setup({ ...LIVE, mode: "off" });
  const summary = await xp.awardReport(1, "rating");
  assert.deepEqual(
    summary.players.map((player) => player.result.kind),
    ["not_eligible", "not_eligible"],
  );
  assert.equal(store.entries.length, 0);
  assert.deepEqual(await xp.matchViews({ id: 1 }, [11, 22]), [null, null]);
  assert.equal(await xp.stateView(11), null);
});

test("on: both players earn once; a repeat changes nothing", async () => {
  const { xp, store } = setup();
  const first = await xp.awardReport(1, "rating");
  assert.deepEqual(
    first.players.map((player) => player.result),
    [
      { kind: "awarded", xp: 460, levelBefore: 1, levelAfter: 2 },
      { kind: "awarded", xp: 300, levelBefore: 1, levelAfter: 1 },
    ],
  );
  const again = await xp.awardReport(1, "catch-up");
  assert.deepEqual(
    again.players.map((player) => player.result.kind),
    ["already", "already"],
  );
  assert.equal(store.entries.length, 2);
  const [winner, loser] = await xp.matchViews({ id: 1 }, [11, 22]);
  assert.deepEqual(winner && toMatchXpResponse(winner), {
    status: "awarded",
    gained: 460,
    parts: { match: 30, goals: 100, win: 50, boost: 180, reduction: 0, daily_bonus: 100 },
    reduced_by: [],
    reason: null,
    level_before: 1,
    level_after: 2,
    level: 2,
    max_level: 999,
    xp_in_level: 110,
    xp_for_level: 350,
    total_xp: 460,
    daily_bonus_available: false,
    boosted_matches_left: 2,
    xp_day_ends_at: "2026-12-21T00:00:00.000Z",
  });
  assert.equal(loser?.gained, 300);
});

test("the state shows today's bonus and boosted matches by the XP day of now", async () => {
  const today = report(1, { playedAt: new Date(NOW - 60_000), processedAt: new Date(NOW - 59_000) });
  const { xp } = setup(LIVE, [today]);
  await xp.awardReport(1, "rating");
  const view = await xp.stateView(11);
  assert.deepEqual(view && toXpResponse(view), {
    level: 2,
    max_level: 999,
    xp_in_level: 110,
    xp_for_level: 350,
    total_xp: 460,
    daily_bonus_available: false,
    boosted_matches_left: 2,
    xp_day_ends_at: "2026-12-21T00:00:00.000Z",
  });
  assert.equal((await xp.stateViewByDiscordId("111111111111111111"))?.level, 2);
  assert.equal(await xp.stateViewByDiscordId("222222222222222222"), undefined);
});

test("test mode: only testers earn and see XP", async () => {
  const { xp, store } = setup({ ...LIVE, mode: "test", epoch: 0 });
  assert.equal(await xp.admin.addTester(11, "900"), "added");
  assert.equal(await xp.admin.addTester(11, "900"), "exists");
  assert.equal(await xp.admin.addTester(99, "900"), "no-player");
  // A tester earns only for matches rated after they were added: this one became a tester the day before.
  backdateTester(store, 11);
  const summary = await xp.awardReport(1, "rating");
  assert.deepEqual(
    summary.players.map((player) => player.result.kind),
    ["awarded", "not_eligible"],
  );
  assert.equal(store.entries.length, 1);
  const [tester, other] = await xp.matchViews({ id: 1 }, [11, 22]);
  assert.equal(tester?.status, "awarded");
  assert.equal(other, null);
});

test("off means off: a match rated before the last switch never earns, the catch-up leaves it", async () => {
  const before = report(1, { processedAt: new Date(NOW - 3_600_000) });
  const { xp, store } = setup({ ...LIVE, modeChangedAt: new Date(NOW - 60_000) }, [before]);
  const caught = await xp.catchUp();
  assert.equal(caught.reports, 0);
  assert.equal(store.entries.length, 0);
  const [view] = await xp.matchViews({ id: 1 }, [11]);
  assert.equal(view?.status, "none");
  assert.equal(view.reason, "not_counted");
});

test("no retroactive XP: a match played before the epoch started earns nothing", async () => {
  const early = report(1, { playedAt: new Date(NOW - 20 * 86_400_000), processedAt: new Date(NOW - 1_000) });
  const { xp } = setup(LIVE, [early]);
  const summary = await xp.awardReport(1, "rating");
  assert.deepEqual(
    summary.players.map((player) => player.result.kind),
    ["not_eligible", "not_eligible"],
  );
});

test("a match that no longer counts before its XP was written earns nothing; written XP stays", async () => {
  const { xp, store, byId } = setup(LIVE, [report(1), report(2, { matchStatus: "rolled_back" })]);
  assert.deepEqual((await xp.awardReport(2, "rating")).players, []);
  await xp.awardReport(1, "rating");
  byId.set(1, report(1, { matchStatus: "rolled_back" }));
  assert.equal(store.entries.length, 2);
  const [view] = await xp.matchViews({ id: 1 }, [11]);
  assert.equal(view?.status, "awarded");
});

test("a counted match without its XP yet shows pending; the catch-up writes it", async () => {
  const { xp, store } = setup();
  const [pending] = await xp.matchViews({ id: 1 }, [11]);
  assert.equal(pending?.status, "pending");
  assert.equal(pending.gained, null);
  assert.equal(await xp.admin.overview().then((overview) => overview.missing), 1);
  const caught = await xp.catchUp();
  assert.deepEqual(
    { reports: caught.reports, awarded: caught.awarded, failed: caught.failed },
    {
      reports: 1,
      awarded: 2,
      failed: 0,
    },
  );
  assert.equal(store.entries.length, 2);
  assert.equal(await xp.admin.overview().then((overview) => overview.missing), 0);
});

test("a forfeit: the player who gave up gets nothing, keeps the daily bonus for later", async () => {
  const forfeit = report(1, {
    forfeitTeam: 2,
    sides: [
      { team: 1, playerId: 11, score: 1, goals: 3 },
      { team: 2, playerId: 22, score: 0, goals: 5 },
    ],
  });
  const { xp } = setup(LIVE, [forfeit, report(2)]);
  await xp.awardReport(1, "rating");
  const [winner, quitter] = (await xp.matchViews({ id: 1 }, [11, 22])) as MatchXpView[];
  assert.equal(winner?.gained, (30 + 30 + 50) * 2 + 100);
  assert.deepEqual(
    { status: quitter?.status, gained: quitter?.gained, reason: quitter?.reason },
    { status: "none", gained: 0, reason: "forfeit" },
  );
  await xp.awardReport(2, "rating");
  const [, next] = await xp.matchViews({ id: 2 }, [11, 22]);
  assert.equal(next?.parts?.daily_bonus, 100);
});

test("the 5th match against the same opponent within 24 hours gives half", async () => {
  const reports = [1, 2, 3, 4, 5].map((id) => report(id));
  const { xp } = setup(LIVE, reports);
  for (const entry of reports) await xp.awardReport(entry.reportId, "rating");
  const [fourth] = await xp.matchViews({ id: 4 }, [11]);
  const [fifth] = await xp.matchViews({ id: 5 }, [11]);
  assert.equal(fourth?.gained, 180);
  assert.equal(fifth?.gained, 90);
  assert.deepEqual(fifth.reducedBy, ["same_opponent"]);
});

test("a failed step after a rating is logged, never thrown", async () => {
  const { store, log } = setup();
  const failing = { ...store, readReportFacts: () => Promise.reject(new Error("database gone")) };
  const xp = createXpService({ store: failing, log, now: () => NOW });
  await xp.awardAfterRating(1);
  assert.equal(log.warnings.length, 1);
});

test("the Admin Panel: on only after the go-live, which needs its confirmation and happens once", async () => {
  const { xp } = setup({ mode: "test", epoch: 0, epochStartedAt: new Date(0), modeChangedAt: new Date(0) });
  assert.deepEqual(await xp.admin.setMode("loud", "900"), { kind: "refused", code: "UNKNOWN_MODE" });
  assert.deepEqual(await xp.admin.setMode("on", "900"), { kind: "refused", code: "GO_LIVE_FIRST" });
  assert.deepEqual(await xp.admin.goLive("go live", "900"), { kind: "refused", code: "CONFIRM_REQUIRED" });
  const live = await xp.admin.goLive("GO LIVE", "900");
  assert.equal(live.kind, "ok");
  assert.equal(live.value.state.mode, "on");
  assert.equal(live.value.state.epoch, 1);
  assert.equal(live.value.state.epochStartedAt.getTime(), NOW);
  assert.deepEqual(await xp.admin.goLive("GO LIVE", "900"), { kind: "refused", code: "ALREADY_LIVE" });
  const off = await xp.admin.setMode("off", "900");
  assert.equal(off.kind === "ok" && off.value.state.mode, "off");
});

test("go-live starts everyone at level 1, testers too", async () => {
  const playedLater = report(2, { playedAt: new Date(NOW + 600_000), processedAt: new Date(NOW + 601_000) });
  const { xp, store } = setup({ mode: "test", epoch: 0, epochStartedAt: new Date(0), modeChangedAt: new Date(0) }, [
    report(1),
    playedLater,
  ]);
  await xp.admin.addTester(11, "900");
  backdateTester(store, 11);
  await xp.awardReport(1, "rating");
  assert.equal((await xp.stateView(11))?.totalXp, 460);
  await xp.admin.goLive("GO LIVE", "900");
  assert.equal((await xp.stateView(11))?.totalXp, 0);
  assert.equal((await xp.stateView(22))?.level, 1);
  await xp.awardReport(2, "rating");
  assert.equal(store.entries.length, 3);
  assert.equal((await xp.stateView(22))?.totalXp, 300);
});

test("XP gives titles from the go-live on, also while switched off; before it only a tester's in test mode", () => {
  const store = (mode: "off" | "test" | "on", epoch: number) =>
    createMemoryXpStore({
      state: { mode, epoch },
      testers: [11],
      seed: [
        { playerId: 11, totalXp: 4_240 },
        { playerId: 22, totalXp: 350 },
        { playerId: 33, totalXp: 0 },
      ],
    });
  const levels = (mode: "off" | "test" | "on", epoch: number) =>
    [11, 22, 33, 44].map((playerId) => store(mode, epoch).titleXpLevel(playerId));
  assert.deepEqual(levels("off", 0), [null, null, null, null]);
  assert.deepEqual(levels("test", 0), [13, null, null, null]);
  // Without XP yet (a total of 0, or none) there is no title.
  assert.deepEqual(levels("on", 1), [13, 2, null, null]);
  assert.deepEqual(levels("off", 1), [13, 2, null, null]);
  assert.deepEqual(levels("test", 1), [13, 2, null, null]);
});

test("the go-live ends the test phase's titles", async () => {
  const store = createMemoryXpStore({
    state: { mode: "test" },
    testers: [11],
    seed: [{ playerId: 11, totalXp: 4_240 }],
  });
  assert.equal(store.titleXpLevel(11), 13);
  await store.goLive("900");
  assert.equal(store.titleXpLevel(11), null);
});

test("the Admin Panel's player: XP, tester flag and the newest entries", async () => {
  const { xp } = setup();
  await xp.awardReport(1, "rating");
  const player = await xp.admin.player(11);
  assert.equal(player?.player.name, "Cobra");
  assert.equal(player.isTester, false);
  assert.equal(player.xp.totalXp, 460);
  assert.equal(player.entries.length, 1);
  assert.equal(await xp.admin.player(99), null);
});

test("a tester added later earns nothing for matches rated before: no retroactive XP, the catch-up leaves them", async () => {
  const later = report(2, { playedAt: new Date(NOW + 60_000), processedAt: new Date(NOW + 61_000) });
  const { xp, store } = setup({ mode: "test", epoch: 0, epochStartedAt: new Date(0), modeChangedAt: new Date(0) }, [
    report(1),
    later,
  ]);
  await xp.admin.addTester(11, "900");
  const caught = await xp.catchUp();
  assert.deepEqual([caught.reports, caught.awarded], [1, 1], "only report 2, rated after player 11 became a tester");
  assert.deepEqual(
    store.entries.map((entry) => entry.sourceRef),
    ["recharged:2"],
  );
  assert.deepEqual(
    (await xp.awardReport(1, "rating")).players.map((player) => player.result.kind),
    ["not_eligible", "not_eligible"],
  );
  const [old] = await xp.matchViews({ id: 1 }, [11]);
  assert.deepEqual([old?.status, old?.reason], ["none", "not_counted"]);
  assert.equal(await xp.admin.overview().then((overview) => overview.missing), 0);
});
