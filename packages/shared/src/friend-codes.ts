// Switch friend codes as robotic_nightmare and the database keep them: twelve digits written "1234-5678-9012",
// leading zeros included. Also the rules of the profile editor (country, the Switch code and the player title), which
// the site checks while typing and the API enforces.

export const FRIEND_CODE_PATTERN = /^\d{4}-\d{4}-\d{4}$/;
export const FRIEND_CODE_BLOCK_LENGTH = 4;
export const FRIEND_CODE_BLOCKS = 3;

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

/** "123456789012" → "1234-5678-9012". */
export function formatFriendCode(digits: string): string {
  return `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8, 12)}`;
}

/** The three four-digit fields of a stored code; empty fields for anything else. */
export function friendCodeBlocks(code: string): [string, string, string] {
  if (!FRIEND_CODE_PATTERN.test(code)) return ["", "", ""];
  const digits = digitsOnly(code);
  return [digits.slice(0, 4), digits.slice(4, 8), digits.slice(8, 12)];
}

export type FriendCodeEntry =
  { readonly kind: "empty" } | { readonly kind: "complete"; readonly code: string } | { readonly kind: "incomplete" };

/** What three fields hold: nothing, a whole code, or part of one. */
export function friendCodeFromBlocks(blocks: readonly string[]): FriendCodeEntry {
  const digits = blocks.map((block) => digitsOnly(block)).join("");
  if (!digits) return { kind: "empty" };
  if (digits.length === FRIEND_CODE_BLOCKS * FRIEND_CODE_BLOCK_LENGTH) {
    return { kind: "complete", code: formatFriendCode(digits) };
  }
  return { kind: "incomplete" };
}

/**
 * The digits of a pasted or dropped code. Spaces, dashes, dots and slashes and a leading "SW" (the way
 * Switch shows codes) are ignored; null when anything else is in it, so no letter ever lands in a field.
 */
export function pastedFriendCodeDigits(text: string): string | null {
  const stripped = text
    .trim()
    .replace(/^sw/i, "")
    .replace(/[\s\-./]/g, "");
  return /^\d*$/.test(stripped) ? stripped : null;
}

// ---------------------------------------------------------------------------------------------------
// The profile editor's request: { country, switch_code, title }.

export interface EditableProfileInput {
  /** A dbo.Enumeration country code, or "" for none. */
  readonly country: string;
  /** "1234-5678-9012", or "" for none. */
  readonly switch_code: string;
  /** A player title's code, or "" for none; absent when the request leaves the title as it is. */
  readonly title?: string;
}

export type FieldErrorCode = "INVALID" | "INCOMPLETE" | "UNKNOWN_COUNTRY" | "UNKNOWN_TITLE" | "TITLE_LOCKED" | "TAKEN";

export interface FieldError {
  /** "country", "switch_code" or "title". */
  readonly field: string;
  readonly code: FieldErrorCode;
  readonly message: string;
}

export const FIELD_ERROR_MESSAGES: Readonly<Record<FieldErrorCode, string>> = {
  INVALID: "This value is not valid.",
  INCOMPLETE: "Enter all 12 digits (4 in each field).",
  UNKNOWN_COUNTRY: "Select a country from the list.",
  UNKNOWN_TITLE: "Select a title from the list.",
  TITLE_LOCKED: "A moderator has locked your title. You can change it once the lock ends.",
  TAKEN:
    "This friend code is already saved on another profile, so it cannot be added. If it is your code, please contact the MSL staff.",
};

function fieldError(field: string, code: FieldErrorCode): FieldError {
  return { field, code, message: FIELD_ERROR_MESSAGES[code] };
}

function textOf(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value.trim() : null;
}

export interface ValidationOptions {
  /** A selectable country, or the profile's current one (which stays valid even when no longer offered). */
  isAllowedCountry(code: string): boolean;
  /** A title the player can select (the API's list of their titles). */
  isAvailableTitle(code: string): boolean;
}

export type ValidationResult =
  | { readonly ok: true; readonly value: EditableProfileInput }
  | { readonly ok: false; readonly errors: readonly FieldError[] };

/**
 * The editor's rules: the Switch code is empty or exactly twelve digits; the country is one of the list; the title is
 * one of the player's titles. The API applies them to every request, the site already before it sends.
 */
export function validateEditableProfile(raw: unknown, options: ValidationOptions): ValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [fieldError("request", "INVALID")] };
  }
  const record = raw as Record<string, unknown>;
  const errors: FieldError[] = [];

  const country = textOf(record, "country")?.toLowerCase() ?? null;
  if (country === null) errors.push(fieldError("country", "INVALID"));
  else if (country && !options.isAllowedCountry(country)) errors.push(fieldError("country", "UNKNOWN_COUNTRY"));

  const switchCode = textOf(record, "switch_code");
  if (switchCode === null) errors.push(fieldError("switch_code", "INVALID"));
  else if (switchCode && !FRIEND_CODE_PATTERN.test(switchCode)) {
    errors.push(fieldError("switch_code", digitsOnly(switchCode).length < 12 ? "INCOMPLETE" : "INVALID"));
  }

  // Without a title in it, the request leaves the selected title as it is.
  let title: string | undefined;
  if (record.title !== undefined) {
    const value = textOf(record, "title");
    if (value === null) errors.push(fieldError("title", "INVALID"));
    else {
      title = value.toLowerCase();
      if (title && !options.isAvailableTitle(title)) errors.push(fieldError("title", "UNKNOWN_TITLE"));
    }
  }

  if (errors.length || country === null || switchCode === null) return { ok: false, errors };
  return { ok: true, value: { country, switch_code: switchCode, ...(title === undefined ? {} : { title }) } };
}
