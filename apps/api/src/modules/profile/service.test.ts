import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { SnapshotMember } from "../../integrations/discord/guild-members.ts";
import { UNKNOWN_MEMBER, type GuildMember } from "../../integrations/discord/members.ts";
import type { DiscordIdentity } from "./mappers.ts";
import {
  applyPlan,
  createProfileService,
  offeredCountries,
  planChanges,
  profileVersion,
  type CodeKey,
  type ProfileServiceOptions,
  type ProfileStore,
  type StoredFriendCode,
  type StoredProfile,
} from "./service.ts";

const IDENTITY: DiscordIdentity = {
  id: "709777875686916210",
  username: "goldcobra",
  globalName: "GoldCobra",
  nick: "Cobra",
};
const COUNTRIES = [
  { code: "de", name: "Germany" },
  { code: "us", name: "United States" },
  { code: "eu", name: "Europe is NOT a Country" },
  { code: "rocci", name: "Arg Matey!" },
  { code: "scotland", name: "Scotland" },
];

const sw = (code: string, lineSeq = 1): StoredFriendCode => ({ gameType: 3, region: "SW", lineSeq, code });

const TITLES: StoredProfile["titles"] = [
  {
    code: "legacy-legend",
    name: "LEGACY LEGEND",
    category: "legacy-rank",
    categoryName: "Legacy Ranks",
    style: "legacy",
    gameCode: "",
  },
  {
    code: "og-player",
    name: "OG PLAYER",
    category: "free",
    categoryName: "Free Titles",
    style: "free",
    gameCode: "",
  },
];

const PROFILE: StoredProfile = {
  playerId: 223,
  country: "de",
  codes: [sw("0012-0000-0340")],
  title: "",
  titles: TITLES,
  shameTitle: null,
};

/**
 * A title of shame a moderator forced on the player (docs/adr/0021): the store shows it in place of their own title,
 * and the titles to pick from never hold it.
 */
function shamed(locked: boolean): StoredProfile {
  const shameTitle = {
    code: "skill-not-found",
    name: "SKILL NOT FOUND",
    category: "shame",
    categoryName: "Titles of Shame",
    style: "shame",
    gameCode: "" as const,
    lockedUntil: new Date("2026-12-20T18:00:00Z"),
    locked,
  };
  return { ...PROFILE, title: shameTitle.code, shameTitle };
}

interface Harness {
  store: ProfileStore & { saved: StoredProfile; writes: number; audits: string[]; sources: string[]; names: string[] };
  service: ReturnType<typeof createProfileService>;
  changes: number;
  /** Live member lookups (the member list answers without one). */
  lookups: number;
}

function harness({
  profile = PROFILE,
  taken = [] as CodeKey[],
  member = { membership: "member", nick: "[CE] Cobra", username: "goldcobra", globalName: "GoldCobra", roles: [] },
  memberList,
  failApply,
}: {
  profile?: StoredProfile;
  taken?: CodeKey[];
  member?: GuildMember;
  memberList?: ProfileServiceOptions["memberList"];
  failApply?: Error;
} = {}): Harness {
  const state = { changes: 0, lookups: 0 };
  const store = {
    saved: profile,
    writes: 0,
    audits: [] as string[],
    sources: [] as string[],
    names: [] as string[],
    ensurePlayer(_discordId: string, name: string, source: string) {
      store.sources.push(source);
      store.names.push(name);
      return Promise.resolve({ playerId: 223, created: false });
    },
    findPlayerId: () => Promise.resolve(223),
    findClubIds: () => Promise.resolve([]),
    readProfile() {
      return Promise.resolve(store.saved);
    },
    countries: () => Promise.resolve(COUNTRIES),
    saveProfile<T>(
      _playerId: number,
      codes: readonly CodeKey[],
      decide: (
        current: StoredProfile,
        taken: readonly CodeKey[],
      ) => { plan: Parameters<typeof applyPlan>[1] | null; audit: string; result: T },
    ) {
      const decision = decide(
        store.saved,
        taken.filter((key) => codes.some((code) => code.code === key.code)),
      );
      if (decision.plan) {
        if (failApply) return Promise.reject(failApply);
        store.saved = applyPlan(store.saved, decision.plan);
        store.writes += 1;
        store.audits.push(decision.audit);
      }
      return Promise.resolve(decision.result);
    },
  };
  const service = createProfileService({
    store,
    memberList,
    members: {
      getMember: () => {
        state.lookups += 1;
        return Promise.resolve(member);
      },
    },
    onChange: () => {
      state.changes += 1;
    },
  });
  return {
    store,
    service,
    get changes() {
      return state.changes;
    },
    get lookups() {
      return state.lookups;
    },
  };
}

function auditOf(h: Harness, index: number): { title?: unknown; added?: unknown } {
  return JSON.parse(h.store.audits[index] ?? "{}") as { title?: unknown; added?: unknown };
}

async function editable(h: Harness) {
  const profile = await h.service.getEditableProfile(IDENTITY);
  assert.ok(profile);
  return profile;
}

function request(h: { version: string }, overrides: Record<string, unknown> = {}) {
  return {
    version: h.version,
    country: "de",
    switch_code: "0012-0000-0340",
    ...overrides,
  };
}

test("the editor shows the profile with current server names, the Switch code and offered countries", async () => {
  const profile = await editable(harness());
  assert.deepEqual(profile.discord, {
    id: IDENTITY.id,
    serverName: "[CE] Cobra",
    username: "goldcobra",
    globalName: "GoldCobra",
    nick: "[CE] Cobra",
    source: "live",
  });
  assert.equal(profile.switchCode, "0012-0000-0340");
  assert.equal("mscCodes" in profile, false);
  assert.deepEqual(
    profile.countries.map((country) => country.code),
    ["de", "us", "scotland"],
  );
  assert.equal(profile.version, profileVersion(PROFILE));
});

test("names fall back to the login when Discord cannot be asked or the account is not on the server", async () => {
  const unknown = await editable(harness({ member: UNKNOWN_MEMBER }));
  assert.equal(unknown.discord.source, "login");
  assert.equal(unknown.discord.serverName, "Cobra");
  const noNick = await editable(
    harness({ member: { membership: "member", nick: "", username: "goldcobra", globalName: "", roles: [] } }),
  );
  assert.equal(noNick.discord.serverName, "goldcobra");
  const left = await editable(harness({ member: { ...UNKNOWN_MEMBER, membership: "not_member" } }));
  assert.equal(left.discord.source, "login");
});

test("the names come from the server's member list; only a member it lacks is asked live", async () => {
  const listed: SnapshotMember = {
    id: IDENTITY.id,
    username: "goldcobra",
    globalName: "GoldCobra",
    nick: "[CE] Listed",
    roles: [],
    joinedAt: null,
  };
  const members = new Map([[IDENTITY.id, listed]]);
  const withList = harness({ memberList: { get: () => Promise.resolve({ members, takenAt: 0 }) } });
  const fromList = await editable(withList);
  assert.equal(fromList.discord.serverName, "[CE] Listed");
  assert.equal(fromList.discord.source, "live");
  assert.equal(withList.lookups, 0);

  const notListed = harness({ memberList: { get: () => Promise.resolve({ members: new Map(), takenAt: 0 }) } });
  assert.equal((await editable(notListed)).discord.serverName, "[CE] Cobra");
  assert.equal(notListed.lookups, 1);

  const unreadable = harness({ memberList: { get: () => Promise.reject(new Error("Discord is down")) } });
  assert.equal((await editable(unreadable)).discord.serverName, "[CE] Cobra");
  assert.equal(unreadable.lookups, 1);
});

test("a country that is no longer offered stays selectable while the profile has it", () => {
  assert.deepEqual(
    offeredCountries(COUNTRIES, "rocci").map((country) => country.code),
    ["de", "us", "scotland", "rocci"],
  );
  assert.deepEqual(offeredCountries(COUNTRIES, "xx").at(-1), { code: "xx", name: "xx" });
});

test("a save writes only what changed and keeps the bot's LineSeq numbering", async () => {
  const h = harness();
  const profile = await editable(h);
  const outcome = await h.service.saveEditableProfile(
    IDENTITY,
    request(profile, { country: "us", switch_code: "0000-0000-0001" }),
  );
  assert.ok(outcome.kind === "saved");
  assert.equal(outcome.changed, true);
  assert.equal(h.changes, 1);
  assert.equal(h.store.saved.country, "us");
  assert.deepEqual(
    h.store.saved.codes.map((row) => `${row.gameType}:${row.region}:${row.lineSeq}:${row.code}`),
    ["3:SW:1:0000-0000-0001"],
  );
  // The saved profile comes back with its new version; leading zeros are kept.
  assert.equal(outcome.profile.switchCode, "0000-0000-0001");
  assert.notEqual(outcome.profile.version, profile.version);
});

test("saving what is saved already writes nothing, even with an old version (double click)", async () => {
  const h = harness();
  const profile = await editable(h);
  const first = await h.service.saveEditableProfile(IDENTITY, request(profile, { country: "us" }));
  assert.ok(first.kind === "saved" && first.changed);
  const again = await h.service.saveEditableProfile(IDENTITY, request(profile, { country: "us" }));
  assert.ok(again.kind === "saved");
  assert.equal(again.changed, false);
  assert.equal(h.store.writes, 1);
  assert.equal(h.changes, 1);
});

test("a profile changed elsewhere since it was loaded is not overwritten", async () => {
  const h = harness();
  const profile = await editable(h);
  // Meanwhile the bot replaces the code.
  h.store.saved = { ...h.store.saved, codes: [sw("7777-8888-9999")] };
  const outcome = await h.service.saveEditableProfile(IDENTITY, request(profile, { country: "us" }));
  assert.ok(outcome.kind === "conflict");
  assert.equal(outcome.current.switchCode, "7777-8888-9999");
  assert.equal(h.store.writes, 0);
});

test("codes other profiles have are refused, also when the race reaches the unique index", async () => {
  const taken = harness({ taken: [{ gameType: 3, code: "5555-5555-5555" }] });
  const profile = await editable(taken);
  const outcome = await taken.service.saveEditableProfile(
    IDENTITY,
    request(profile, { switch_code: "5555-5555-5555" }),
  );
  assert.deepEqual(outcome.kind === "taken" && outcome.errors.map((error) => `${error.field}:${error.code}`), [
    "switch_code:TAKEN",
  ]);

  const race = harness({ failApply: Object.assign(new Error("duplicate key"), { number: 2601 }) });
  const raced = await race.service.saveEditableProfile(
    IDENTITY,
    request(await editable(race), { switch_code: "5555-5555-5555" }),
  );
  assert.deepEqual(raced.kind === "taken" && raced.errors.map((error) => error.field), ["switch_code"]);
  const broken = harness({ failApply: new Error("Connection is closed.") });
  await assert.rejects(
    broken.service.saveEditableProfile(IDENTITY, request(await editable(broken), { country: "us" })),
    /Connection is closed/,
  );
});

test("invalid requests and former members change nothing", async () => {
  const h = harness();
  const profile = await editable(h);
  const invalid = await h.service.saveEditableProfile(IDENTITY, request(profile, { switch_code: "0012-0000-034" }));
  assert.deepEqual(invalid.kind === "invalid" && invalid.errors.map((error) => error.code), ["INCOMPLETE"]);
  const hidden = await h.service.saveEditableProfile(IDENTITY, request(profile, { country: "eu" }));
  assert.deepEqual(hidden.kind === "invalid" && hidden.errors.map((error) => error.code), ["UNKNOWN_COUNTRY"]);
  assert.equal(h.store.writes, 0);
});

test("an account that is not on the server saves its profile like anyone (docs/adr/0017)", async () => {
  const guest = harness({ member: { ...UNKNOWN_MEMBER, membership: "not_member" } });
  const profile = await editable(guest);
  assert.equal(profile.discord.source, "login");
  const saved = await guest.service.saveEditableProfile(IDENTITY, request(profile, { country: "us" }));
  assert.ok(saved.kind === "saved" && saved.changed);
  assert.equal(guest.store.saved.country, "us");
  assert.equal(guest.store.writes, 1);
  // The save finds the profile through dbo.EnsurePlayer, the login's safety net, as My Profile.
  assert.deepEqual(guest.store.sources, ["website-profile"]);
});

test("MSC codes a page from before the change still sends are left out (docs/adr/0023)", async () => {
  const h = harness();
  const mscCodes = [{ region: "PAL", platform: "Wii", code: "1111-2222-3333" }];
  const unchanged = await h.service.saveEditableProfile(IDENTITY, request(await editable(h), { msc_codes: mscCodes }));
  assert.ok(unchanged.kind === "saved" && !unchanged.changed);
  assert.equal(h.store.writes, 0);
  const saved = await h.service.saveEditableProfile(
    IDENTITY,
    request(await editable(h), { country: "us", msc_codes: mscCodes }),
  );
  assert.ok(saved.kind === "saved" && saved.changed);
  assert.deepEqual(h.store.saved.codes, [sw("0012-0000-0340")]);
  assert.deepEqual(auditOf(h, 0).added, []);
});

test("the plan keeps rows of unchanged codes and renumbers the rest from 1", () => {
  const current: StoredProfile = {
    playerId: 1,
    country: "",
    codes: [sw("1111-1111-1111", 1), sw("2222-2222-2222", 2), sw("3333-3333-3333", 3)],
    title: "",
    titles: [],
    shameTitle: null,
  };
  const plan = planChanges(current, "", [sw("3333-3333-3333", 0), sw("4444-4444-4444", 0)]);
  assert.ok(plan);
  assert.deepEqual(plan.deletes, [current.codes[0], current.codes[1]]);
  assert.deepEqual(
    plan.updates.map((update) => [update.row.lineSeq, update.lineSeq]),
    [[3, 1]],
  );
  assert.deepEqual(plan.inserts, [sw("4444-4444-4444", 2)]);
  assert.equal(plan.country, null);
  assert.equal(planChanges(current, "", current.codes), null);
  assert.equal(planChanges({ ...current, country: "DE" }, "de", current.codes), null);
});

test("applying a plan leaves exactly the requested rows", () => {
  const plan = planChanges(PROFILE, "", [sw("9999-0000-0001")]);
  assert.ok(plan);
  assert.deepEqual(applyPlan(PROFILE, plan), { ...PROFILE, country: "", codes: [sw("9999-0000-0001")] });
});

test("the editor offers the player's titles; one of them is selected and saved, none removes it", async () => {
  const h = harness();
  const profile = await editable(h);
  assert.equal(profile.title, "");
  assert.deepEqual(
    profile.titles.map((title) => title.code),
    ["legacy-legend", "og-player"],
  );
  const selected = await h.service.saveEditableProfile(IDENTITY, request(profile, { title: "LEGACY-LEGEND" }));
  assert.ok(selected.kind === "saved" && selected.changed);
  assert.equal(h.store.saved.title, "legacy-legend");
  assert.equal(selected.profile.title, "legacy-legend");
  assert.deepEqual(auditOf(h, 0).title, { from: "", to: "legacy-legend" });
  // The selected title is part of the version, so a save from an older page is refused.
  assert.notEqual(selected.profile.version, profile.version);

  const removed = await h.service.saveEditableProfile(IDENTITY, request(selected.profile, { title: "" }));
  assert.ok(removed.kind === "saved" && removed.changed);
  assert.equal(h.store.saved.title, "");
});

test("the version has the title only when one is selected, so versions from before titles stay valid", () => {
  const rows = PROFILE.codes.map((row) => JSON.stringify([row.gameType, row.region, row.lineSeq, row.code])).sort();
  const before = createHash("sha256")
    .update(JSON.stringify(["de", rows]))
    .digest("base64url");
  assert.equal(profileVersion(PROFILE), before);
  assert.notEqual(profileVersion({ ...PROFILE, title: "og-player" }), before);
});

test("a request without a title leaves it; a title the player cannot select is refused", async () => {
  const h = harness({ profile: { ...PROFILE, title: "og-player" } });
  const profile = await editable(h);
  const other = await h.service.saveEditableProfile(IDENTITY, request(profile, { country: "us" }));
  assert.ok(other.kind === "saved" && other.changed);
  assert.equal(h.store.saved.title, "og-player");
  assert.equal(auditOf(h, 0).title, undefined);

  const refused = await h.service.saveEditableProfile(
    IDENTITY,
    request(await editable(h), { title: "msl-2023-world-champion" }),
  );
  assert.deepEqual(refused.kind === "invalid" && refused.errors.map((error) => `${error.field}:${error.code}`), [
    "title:UNKNOWN_TITLE",
  ]);
  assert.equal(h.store.writes, 1);
});

test("an editor opened before the XP title moved up: the old one picked there means the new one", async () => {
  const xpTitle = (code: string, name: string): StoredProfile["titles"][number] => ({
    code,
    name,
    category: "xp",
    categoryName: "XP Titles",
    style: "plain",
    gameCode: "",
  });
  // Meanwhile a match brought level 50 (docs/adr/0024): WARMED UP has taken the place of AMATEUR.
  const reached = { ...PROFILE, titles: [xpTitle("xp-level-50", "WARMED UP"), ...PROFILE.titles] };
  const picked = harness({ profile: reached });
  const outcome = await picked.service.saveEditableProfile(
    IDENTITY,
    request(await editable(picked), { title: "xp-level-1" }),
  );
  assert.ok(outcome.kind === "saved" && outcome.changed);
  assert.equal(picked.store.saved.title, "xp-level-50");

  // Selected before and after: the page is out of date, so it gets the profile as it is now, without an error.
  const before = { ...PROFILE, title: "xp-level-1", titles: [xpTitle("xp-level-1", "AMATEUR"), ...PROFILE.titles] };
  const opened = await editable(harness({ profile: before }));
  const selected = harness({ profile: { ...reached, title: "xp-level-50" } });
  const late = await selected.service.saveEditableProfile(
    IDENTITY,
    request(opened, { country: "us", title: opened.title }),
  );
  assert.ok(late.kind === "conflict");
  assert.equal(late.current.title, "xp-level-50");
  assert.equal(selected.store.writes, 0);

  // One still ahead is not theirs.
  const ahead = await selected.service.saveEditableProfile(
    IDENTITY,
    request(await editable(selected), { title: "xp-level-100" }),
  );
  assert.deepEqual(ahead.kind === "invalid" && ahead.errors.map((error) => error.code), ["UNKNOWN_TITLE"]);
});

test("while a title of shame is locked the title cannot change, but the rest of the profile can", async () => {
  const h = harness({ profile: shamed(true) });
  const profile = await editable(h);
  assert.equal(profile.title, "skill-not-found");
  assert.equal(profile.shameTitle?.locked, true);
  // The titles to pick from never hold a title of shame.
  assert.deepEqual(
    profile.titles.map((title) => title.code),
    ["legacy-legend", "og-player"],
  );

  const refused = await h.service.saveEditableProfile(IDENTITY, request(profile, { title: "og-player" }));
  assert.deepEqual(refused.kind === "invalid" && refused.errors.map((error) => `${error.field}:${error.code}`), [
    "title:TITLE_LOCKED",
  ]);
  const none = await h.service.saveEditableProfile(IDENTITY, request(profile, { title: "" }));
  assert.equal(none.kind, "invalid");
  assert.equal(h.store.writes, 0);

  // Sending the title of shame as it is keeps it: the country still saves.
  const country = await h.service.saveEditableProfile(
    IDENTITY,
    request(profile, { title: "skill-not-found", country: "us" }),
  );
  assert.ok(country.kind === "saved" && country.changed);
  assert.equal(h.store.saved.country, "us");
  assert.equal(h.store.saved.shameTitle?.code, "skill-not-found");
  assert.equal(auditOf(h, 0).title, undefined);
});

test("after a title of shame's deadline the next title ends it", async () => {
  const h = harness({ profile: shamed(false) });
  const profile = await editable(h);
  const changed = await h.service.saveEditableProfile(IDENTITY, request(profile, { title: "og-player" }));
  assert.ok(changed.kind === "saved" && changed.changed);
  assert.equal(h.store.saved.title, "og-player");
  assert.equal(h.store.saved.shameTitle, null);
  const audit = JSON.parse(h.store.audits[0] ?? "{}") as Record<string, unknown>;
  assert.deepEqual(audit.title, { from: "skill-not-found", to: "og-player" });
  assert.equal(audit.shame_title_ended, "skill-not-found");

  // Keeping it after the deadline changes nothing; no title at all ends it as well.
  assert.equal(planChanges(shamed(false), "de", PROFILE.codes, "skill-not-found"), null);
  const cleared = harness({ profile: shamed(false) });
  const removed = await cleared.service.saveEditableProfile(IDENTITY, request(await editable(cleared), { title: "" }));
  assert.ok(removed.kind === "saved" && removed.changed);
  assert.equal(cleared.store.saved.title, "");
  assert.equal(cleared.store.saved.shameTitle, null);
});

test("the plan changes the title only when asked for another one", () => {
  const withTitle = { ...PROFILE, title: "og-player" };
  assert.equal(planChanges(withTitle, "de", withTitle.codes), null);
  assert.equal(planChanges(withTitle, "de", withTitle.codes, "og-player"), null);
  assert.equal(planChanges(withTitle, "de", withTitle.codes, "")?.title, "");
  assert.equal(planChanges(PROFILE, "de", PROFILE.codes, "og-player")?.title, "og-player");
});

test("another application's login is named like the website's: the member list's nickname, else the global name", async () => {
  const listed: SnapshotMember = {
    id: IDENTITY.id,
    username: "goldcobra",
    globalName: "GoldCobra",
    nick: "[CE] Cobra",
    roles: [],
    joinedAt: null,
  };
  const memberList = { get: () => Promise.resolve({ takenAt: 0, members: new Map([[IDENTITY.id, listed]]) }) };
  const member = harness({ memberList });
  const user = { id: IDENTITY.id, username: "goldcobra", globalName: "GoldCobra" };
  assert.deepEqual(await member.service.ensureDiscordUser(user, "recharged-login"), { playerId: 223, created: false });
  assert.deepEqual(member.store.names, ["Cobra"], "the nickname without its club tag");
  assert.deepEqual(member.store.sources, ["recharged-login"]);
  assert.equal(member.lookups, 0, "the member list answers; Discord is not asked");

  const stranger = harness({ memberList: { get: () => Promise.resolve({ takenAt: 0, members: new Map() }) } });
  await stranger.service.ensureDiscordUser({ ...user, id: "300000000000004242" }, "recharged-login");
  assert.deepEqual(stranger.store.names, ["GoldCobra"]);
  assert.deepEqual(stranger.store.sources, ["recharged-login"]);

  const withoutList = harness({ memberList: { get: () => Promise.reject(new Error("Discord down")) } });
  await withoutList.service.ensureDiscordUser({ ...user, globalName: "" }, "recharged-login");
  assert.deepEqual(withoutList.store.names, ["goldcobra"], "without a list: the global name, else the username");
});
