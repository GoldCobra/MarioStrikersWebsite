import assert from "node:assert/strict";
import test from "node:test";
import {
  changedFields,
  checkDraft,
  createDraft,
  draftRequest,
  errorsByField,
  fieldOfError,
  isDirty,
  parseStoredDraft,
  rebaseDraft,
  type Blocks,
  type EditableProfile,
  type SavedProfile,
} from "./profile-edit-state.ts";

const PROFILE: EditableProfile = {
  player_id: 1,
  version: "v1",
  discord: {
    id: "900000000000000001",
    server_name: "Sample",
    username: "sample",
    global_name: "",
    nick: "",
    source: "live",
  },
  country: "de",
  switch_code: "0012-0000-0340",
  countries: [
    { code: "de", name: "Germany" },
    { code: "us", name: "United States" },
  ],
  title: "",
  titles: [
    { code: "legacy-legend", name: "LEGACY LEGEND", category: "legacy-rank", category_name: "Legacy Ranks", style: "" },
    { code: "og-player", name: "OG PLAYER", category: "free", category_name: "Free Titles", style: "" },
  ],
};

const SAVED: SavedProfile = PROFILE;
const name = (code: string): string => code.toUpperCase();

const CHANGED_CODE: Blocks = ["9999", "8888", "7777"];

test("a new draft is the saved profile and changes nothing", () => {
  const draft = createDraft(SAVED);
  assert.deepEqual(draft, { title: "", country: "de", switchBlocks: ["0012", "0000", "0340"] });
  assert.equal(isDirty(draft, SAVED), false);
  assert.deepEqual(draftRequest(draft), { title: "", country: "de", switch_code: "0012-0000-0340" });
});

test("several changes are kept together and sent in one request", () => {
  const draft = { ...createDraft(SAVED), country: "us", switchBlocks: CHANGED_CODE };
  assert.deepEqual([...changedFields(draft, SAVED)].sort(), ["country", "switch"]);
  assert.deepEqual(draftRequest(draft), { title: "", country: "us", switch_code: "9999-8888-7777" });
  assert.equal(checkDraft(draft, SAVED, PROFILE.countries, PROFILE.titles).ok, true);
});

test("an emptied Switch code removes it", () => {
  const draft = { ...createDraft(SAVED), switchBlocks: ["", "", ""] as Blocks };
  assert.deepEqual([...changedFields(draft, SAVED)], ["switch"]);
  assert.equal(draftRequest(draft).switch_code, "");
  assert.equal(checkDraft(draft, SAVED, PROFILE.countries, PROFILE.titles).ok, true);
});

test("errors are placed at their fields", () => {
  const draft = { ...createDraft(SAVED), country: "xx", switchBlocks: ["12", "", ""] as Blocks };
  const checked = checkDraft(draft, SAVED, PROFILE.countries, PROFILE.titles);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.errors.get("country"), ["Select a country from the list."]);
  assert.deepEqual(checked.errors.get("switch"), ["Enter all 12 digits (4 in each field)."]);
});

test("API errors map to their fields", () => {
  assert.equal(fieldOfError("country"), "country");
  assert.equal(fieldOfError("switch_code"), "switch");
  const errors = errorsByField([
    { field: "switch_code", code: "TAKEN", message: "Taken." },
    { field: "switch_code", code: "TAKEN", message: "Taken." },
  ]);
  assert.deepEqual([...errors], [["switch", ["Taken."]]]);
});

test("after a change elsewhere, untouched fields follow it and changed ones stay", () => {
  const draft = { ...createDraft(SAVED), switchBlocks: CHANGED_CODE };
  const current: SavedProfile = { title: "", country: "us", switch_code: "0012-0000-0340" };
  const rebased = rebaseDraft(draft, SAVED, current, name);
  assert.equal(rebased.draft.country, "us");
  assert.deepEqual(rebased.draft.switchBlocks, CHANGED_CODE);
  assert.equal(rebased.conflicts.size, 0);
  assert.deepEqual(rebased.notes, []);
  assert.deepEqual([...changedFields(rebased.draft, current)], ["switch"]);
});

test("a change of a field changed elsewhere too is a conflict", () => {
  const draft = { ...createDraft(SAVED), country: "us", switchBlocks: CHANGED_CODE };
  const current: SavedProfile = { title: "", country: "fr", switch_code: "1111-2222-3333" };
  const rebased = rebaseDraft(draft, SAVED, current, name);
  assert.equal(rebased.draft.country, "us");
  assert.deepEqual(rebased.draft.switchBlocks, CHANGED_CODE);
  assert.deepEqual([...rebased.conflicts].sort(), ["country", "switch"]);
  assert.ok(rebased.notes.includes("Country saved now: FR."));
  assert.ok(rebased.notes.includes("Switch code saved now: SW-1111-2222-3333."));
});

test("a stored draft is used only in its own format and for the same member", () => {
  const stored = JSON.stringify({ v: 3, id: PROFILE.discord.id, base: SAVED, draft: createDraft(SAVED) });
  assert.ok(parseStoredDraft(stored, PROFILE.discord.id));
  assert.equal(parseStoredDraft(stored, "123"), null);
  const untitled = JSON.stringify({
    v: 3,
    id: PROFILE.discord.id,
    base: { ...SAVED, title: 1 },
    draft: createDraft(SAVED),
  });
  assert.equal(parseStoredDraft(untitled, PROFILE.discord.id), null);
  assert.equal(
    parseStoredDraft(JSON.stringify({ id: PROFILE.discord.id, target: {}, edit: {} }), PROFILE.discord.id),
    null,
  );
  assert.equal(parseStoredDraft("{broken", PROFILE.discord.id), null);
  assert.equal(parseStoredDraft(null, PROFILE.discord.id), null);
});

test("a stored draft from before MSC codes were removed keeps the rest and leaves them out", () => {
  const oldBase = { ...SAVED, msc_codes: [{ region: "PAL", platform: "Wii", code: "1111-2222-3333" }] };
  const oldDraft = { ...createDraft(SAVED), country: "us", msc: [] };
  const parsed = parseStoredDraft(
    JSON.stringify({ v: 3, id: PROFILE.discord.id, base: oldBase, draft: oldDraft }),
    PROFILE.discord.id,
  );
  assert.ok(parsed);
  assert.deepEqual(parsed.base, { country: "de", switch_code: "0012-0000-0340", title: "" });
  assert.deepEqual(parsed.draft, { title: "", country: "us", switchBlocks: ["0012", "0000", "0340"] });
});

test("a draft from before titles leaves the saved title as it is", () => {
  const withoutTitle = (value: object): Record<string, unknown> =>
    Object.fromEntries(Object.entries(value).filter(([key]) => key !== "title"));
  const oldBase = withoutTitle(SAVED);
  const oldDraft = withoutTitle({ ...createDraft(SAVED), country: "us" });
  const parsed = parseStoredDraft(
    JSON.stringify({ v: 2, id: PROFILE.discord.id, base: oldBase, draft: oldDraft }),
    PROFILE.discord.id,
  );
  assert.ok(parsed);
  const rebased = rebaseDraft(parsed.draft, parsed.base, { ...SAVED, title: "og-player" }, name);
  assert.equal(rebased.draft.title, "og-player");
  assert.equal(rebased.draft.country, "us");
});

test("a title is chosen in the draft, sent with the profile and checked against the member's titles", () => {
  const draft = { ...createDraft(SAVED), title: "og-player" };
  assert.deepEqual([...changedFields(draft, SAVED)], ["title"]);
  assert.equal(draftRequest(draft).title, "og-player");
  assert.equal(checkDraft(draft, SAVED, PROFILE.countries, PROFILE.titles).ok, true);
  const unknown = checkDraft({ ...draft, title: "msl-2023-world-champion" }, SAVED, PROFILE.countries, PROFILE.titles);
  assert.equal(unknown.ok, false);
  assert.deepEqual(unknown.errors.get("title"), ["Select a title from the list."]);
  assert.equal(fieldOfError("title"), "title");
  assert.equal(isDirty({ ...draft, title: "" }, SAVED), false);
});

test("a title of shame stays valid as it is, though in no list; another title replaces it (docs/adr/0021)", () => {
  const saved: SavedProfile = { ...PROFILE, title: "skill-not-found" };
  const kept = createDraft(saved);
  assert.equal(checkDraft({ ...kept, country: "us" }, saved, PROFILE.countries, PROFILE.titles).ok, true);
  assert.equal(draftRequest(kept).title, "skill-not-found");
  const replaced = { ...kept, title: "og-player" };
  assert.deepEqual([...changedFields(replaced, saved)], ["title"]);
  assert.equal(checkDraft(replaced, saved, PROFILE.countries, PROFILE.titles).ok, true);
  // Only the shown one: another title of shame is no title to pick.
  const other = checkDraft({ ...kept, title: "respect-level-0" }, saved, PROFILE.countries, PROFILE.titles);
  assert.equal(other.ok, false);
});

test("a title changed here and elsewhere is a conflict; an untouched one follows the saved one", () => {
  const titled = (title: string): SavedProfile => ({ ...SAVED, title });
  const followed = rebaseDraft(createDraft(SAVED), SAVED, titled("og-player"), name, name);
  assert.equal(followed.draft.title, "og-player");
  assert.equal(followed.conflicts.size, 0);
  const draft = { ...createDraft(SAVED), title: "legacy-legend" };
  const conflict = rebaseDraft(draft, SAVED, titled("og-player"), name, (code) => `[${code}]`);
  assert.equal(conflict.draft.title, "legacy-legend");
  assert.deepEqual([...conflict.conflicts], ["title"]);
  assert.ok(conflict.notes.includes("Title saved now: [og-player]."));
  const same = rebaseDraft(draft, SAVED, titled("legacy-legend"), name);
  assert.equal(same.conflicts.size, 0);
});
