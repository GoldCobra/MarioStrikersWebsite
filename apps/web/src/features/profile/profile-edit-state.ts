// The profile page's editing as data, without DOM: the draft (title, country and Switch code as the member
// has changed them so far), which of its fields differ from what is saved, the whole profile one SAVE sends,
// the errors of each field, and what is left of the draft when the profile was changed elsewhere (in
// Discord) meanwhile.

import {
  FIELD_ERROR_MESSAGES,
  friendCodeBlocks,
  friendCodeFromBlocks,
  validateEditableProfile,
  type EditableProfileInput,
  type FieldError,
} from "@ms/shared/friend-codes";

/** GET/PUT /api/profile/me/editable. */
export interface EditableProfile {
  readonly player_id: number;
  readonly version: string;
  readonly discord: {
    readonly id: string;
    readonly server_name: string;
    readonly username: string;
    readonly global_name: string;
    readonly nick: string;
    readonly source: "live" | "login";
  };
  readonly country: string;
  readonly switch_code: string;
  readonly countries: readonly { readonly code: string; readonly name: string }[];
  /** The code of the title the member shows (a title of shame, else the selected one), "" for none. */
  readonly title: string;
  /** The titles the member can select, in the order of the list. */
  readonly titles: readonly TitleOption[];
  /** A title of shame shown in place of the member's title; null for none (older answers lack it). */
  readonly shame_title?: ShameTitle | null;
}

/** A title of shame a moderator forced on the member (docs/adr/0021): in no list, shown in place of their title. */
export interface ShameTitle {
  readonly code: string;
  /** FULL CAPS. */
  readonly name: string;
  readonly style: string;
  /** Until when the member cannot change their title (ISO 8601). */
  readonly locked_until: string;
  /** The deadline is still ahead: the title cannot change yet. */
  readonly locked: boolean;
}

/** A player title the member can select (GET /api/profile/me/editable). */
export interface TitleOption {
  readonly code: string;
  /** FULL CAPS. */
  readonly name: string;
  readonly category: string;
  readonly category_name: string;
  readonly style: string;
  /** Its game ("MSBL", "MSC", "SMS"), shown as the game's ball; "" for none (older answers lack it). */
  readonly game_code?: string;
}

/** What is saved of a profile; the base a draft is compared with. */
export type SavedProfile = Pick<EditableProfile, "country" | "switch_code" | "title">;

export type Blocks = readonly [string, string, string];

export const EMPTY_BLOCKS: Blocks = ["", "", ""];

export interface Draft {
  /** A title code, "" for none. */
  readonly title: string;
  readonly country: string;
  readonly switchBlocks: Blocks;
}

/** Field keys: "title", "country" and "switch". */
export const TITLE_FIELD = "title";
export const COUNTRY_FIELD = "country";
export const SWITCH_FIELD = "switch";

/** The draft of a saved profile: nothing changed yet. */
export function createDraft(saved: SavedProfile): Draft {
  return { title: saved.title, country: saved.country, switchBlocks: friendCodeBlocks(saved.switch_code) };
}

function blocksText(blocks: Blocks): string {
  return blocks.join("");
}

function codeOf(blocks: Blocks): string {
  const entry = friendCodeFromBlocks(blocks);
  return entry.kind === "complete" ? entry.code : "";
}

/** The fields whose draft differs from what is saved. */
export function changedFields(draft: Draft, saved: SavedProfile): Set<string> {
  const fields = new Set<string>();
  if (draft.title !== saved.title) fields.add(TITLE_FIELD);
  if (draft.country !== saved.country) fields.add(COUNTRY_FIELD);
  if (blocksText(draft.switchBlocks) !== blocksText(friendCodeBlocks(saved.switch_code))) fields.add(SWITCH_FIELD);
  return fields;
}

export function isDirty(draft: Draft, saved: SavedProfile): boolean {
  return changedFields(draft, saved).size > 0;
}

/** The whole profile as PUT /api/profile/me/editable takes it (without version). */
export function draftRequest(draft: Draft): EditableProfileInput {
  return { title: draft.title, country: draft.country, switch_code: codeOf(draft.switchBlocks) };
}

/** The field an API error is about: "title", "country" or "switch" (anything else is the Switch code's). */
export function fieldOfError(path: string): string {
  if (path === "title") return TITLE_FIELD;
  if (path === "country") return COUNTRY_FIELD;
  return SWITCH_FIELD;
}

/** Messages per field. */
export type FieldErrors = ReadonlyMap<string, readonly string[]>;

/** The API's (or the shared rules') errors, placed at their fields. */
export function errorsByField(errors: readonly FieldError[]): FieldErrors {
  const byField = new Map<string, string[]>();
  for (const error of errors) {
    const field = fieldOfError(error.field);
    const messages = byField.get(field) ?? [];
    if (!messages.includes(error.message)) messages.push(error.message);
    byField.set(field, messages);
  }
  return byField;
}

export type DraftCheck =
  { readonly ok: true; readonly request: EditableProfileInput } | { readonly ok: false; readonly errors: FieldErrors };

/** The draft checked with the rules the API applies, before anything is sent. */
export function checkDraft(
  draft: Draft,
  saved: SavedProfile,
  countries: EditableProfile["countries"],
  titles: EditableProfile["titles"],
): DraftCheck {
  const request = draftRequest(draft);
  const errors = new Map<string, string[]>();
  const add = (field: string, message: string): void => {
    const messages = errors.get(field) ?? [];
    if (!messages.includes(message)) messages.push(message);
    errors.set(field, messages);
  };
  // Typed digits that are no whole code; the shared rules would only see an empty code.
  if (friendCodeFromBlocks(draft.switchBlocks).kind === "incomplete")
    add(SWITCH_FIELD, FIELD_ERROR_MESSAGES.INCOMPLETE);
  const checked = validateEditableProfile(request, {
    isAllowedCountry: (code) => code === saved.country || countries.some((country) => country.code === code),
    // The title shown stays valid as it is: a title of shame is in no list, but keeping it changes nothing.
    isAvailableTitle: (code) => code === saved.title || titles.some((title) => title.code === code),
  });
  if (!checked.ok) {
    for (const error of checked.errors) {
      const field = fieldOfError(error.field);
      // The missing digits are already reported in the form's own words.
      if (error.code === "INCOMPLETE" && errors.has(field)) continue;
      add(field, error.message);
    }
  }
  if (errors.size || !checked.ok) return { ok: false, errors };
  return { ok: true, request: checked.value };
}

export interface Rebased {
  readonly draft: Draft;
  /** Why the draft changed, in words, when it did. */
  readonly notes: readonly string[];
  /** Fields both the member and someone elsewhere changed: the member's value stays and needs a look. */
  readonly conflicts: ReadonlySet<string>;
}

/**
 * The draft on top of the profile as it is saved now (after a 409, or a draft kept over a login): what the
 * member did not touch follows the newly saved profile, what they changed stays.
 */
export function rebaseDraft(
  draft: Draft,
  base: SavedProfile,
  current: SavedProfile,
  describeCountry: (code: string) => string,
  describeTitle: (code: string) => string = (code) => code,
): Rebased {
  const notes: string[] = [];
  const conflicts = new Set<string>();
  const baseDraft = createDraft(base);
  const currentDraft = createDraft(current);

  let title = current.title;
  if (draft.title !== base.title) {
    title = draft.title;
    if (current.title !== base.title && current.title !== draft.title) {
      conflicts.add(TITLE_FIELD);
      notes.push(`Title saved now: ${current.title ? describeTitle(current.title) : "no title"}.`);
    }
  }

  let country = current.country;
  if (draft.country !== base.country) {
    country = draft.country;
    if (current.country !== base.country && current.country !== draft.country) {
      conflicts.add(COUNTRY_FIELD);
      notes.push(`Country saved now: ${current.country ? describeCountry(current.country) : "no country"}.`);
    }
  }

  let switchBlocks = currentDraft.switchBlocks;
  if (blocksText(draft.switchBlocks) !== blocksText(baseDraft.switchBlocks)) {
    switchBlocks = draft.switchBlocks;
    if (current.switch_code !== base.switch_code && codeOf(draft.switchBlocks) !== current.switch_code) {
      conflicts.add(SWITCH_FIELD);
      notes.push(`Switch code saved now: ${current.switch_code ? `SW-${current.switch_code}` : "no code"}.`);
    }
  }

  return { draft: { title, country, switchBlocks }, notes, conflicts };
}

/** The draft as sessionStorage keeps it over an expired login. */
export interface StoredDraft {
  readonly v: 3;
  readonly id: string;
  readonly base: SavedProfile;
  readonly draft: Draft;
}

function isBlocks(value: unknown): value is Blocks {
  return Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === "string");
}

/**
 * A stored draft of this member, or null for anything else. A draft from before titles (v2) has none: it
 * leaves the title as it is saved. MSC codes of a draft from before they were removed are left out.
 */
export function parseStoredDraft(raw: string | null, discordId: string): StoredDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as (Partial<Omit<StoredDraft, "v">> & { readonly v?: unknown }) | null;
    if ((value?.v !== 2 && value?.v !== 3) || value.id !== discordId) return null;
    const { base, draft } = value;
    if (!base || typeof base.country !== "string" || typeof base.switch_code !== "string") return null;
    if (!draft || typeof draft.country !== "string" || !isBlocks(draft.switchBlocks)) return null;
    const withTitle = value.v === 3;
    if (withTitle && (typeof base.title !== "string" || typeof draft.title !== "string")) return null;
    return {
      v: 3,
      id: discordId,
      base: { country: base.country, switch_code: base.switch_code, title: withTitle ? base.title : "" },
      draft: { title: withTitle ? draft.title : "", country: draft.country, switchBlocks: draft.switchBlocks },
    };
  } catch {
    return null;
  }
}
