// A player's name as an admin sets it in the Admin Panel (dbo.Player.Name, docs/adr/0017): trimmed, then 3 to 24
// characters, counted as code points like every other name on the website (an emoji is one), without line breaks or
// control characters. A name outside the rule is refused, never cut. A new profile keeps the name Discord shows
// (up to 32 characters); the rule is for renames only.

export const PLAYER_NAME_MIN_LENGTH = 3;
export const PLAYER_NAME_MAX_LENGTH = 24;

/** What the Admin Panel's field says. */
export const PLAYER_NAME_RULE = `${String(PLAYER_NAME_MIN_LENGTH)}–${String(PLAYER_NAME_MAX_LENGTH)} characters`;

export type PlayerNameErrorCode = "REQUIRED" | "CHARACTERS" | "LENGTH";

export type PlayerNameCheck =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly code: PlayerNameErrorCode; readonly message: string };

// Control characters (line breaks and tabs among them) and the Unicode line and paragraph separators.
const LINE_BREAK_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

export function checkPlayerName(value: unknown): PlayerNameCheck {
  if (typeof value !== "string") return { ok: false, code: "REQUIRED", message: "Enter the new name." };
  const name = value.trim();
  if (LINE_BREAK_OR_CONTROL.test(name)) {
    return { ok: false, code: "CHARACTERS", message: "A name cannot have line breaks or control characters." };
  }
  const length = Array.from(name).length;
  if (length < PLAYER_NAME_MIN_LENGTH || length > PLAYER_NAME_MAX_LENGTH) {
    return { ok: false, code: "LENGTH", message: `A name has ${PLAYER_NAME_RULE}; this one has ${String(length)}.` };
  }
  return { ok: true, name };
}
