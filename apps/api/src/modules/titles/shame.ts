// Titles of shame (owner, 2026-12-06; docs/adr/0021): a moderator forces one on a player in Recharged's moderation,
// with a deadline. Until it is lifted or the player changes their title, it shows in place of the player's own title
// everywhere: the website, the Discord card and Recharged. The player's own selection stays as it is underneath. Until
// the deadline the player cannot change their title, neither on the website nor in Recharged; after it, their next
// pick ends the title of shame. A moderator can replace it, move the deadline or lift it at any time.

import type { Row } from "../../db/database.ts";
import { toPositiveIntId } from "../../lib/numbers.ts";
import { isShameTitle, type CatalogTitle } from "./availability.ts";

/**
 * A player's dbo.PlayerShameTitle row. Each repository reads it in its own batch as title_id, locked_until and locked
 * (the deadline still ahead by the database's clock), and toShameTitleRow maps it.
 */
export interface ShameTitleRow {
  readonly titleId: number;
  /** Until when the player cannot change their title. */
  readonly lockedUntil: Date;
  /** The deadline is still ahead, by the database's clock. */
  readonly locked: boolean;
}

/** The title of shame a player shows. */
export interface ShameTitle {
  readonly title: CatalogTitle;
  readonly lockedUntil: Date;
  readonly locked: boolean;
}

const isTrue = (value: unknown): boolean => value === true || Number(value) === 1;

/** The first row of a result set read as title_id, locked_until and locked; null for none. */
export function toShameTitleRow(rows: readonly Row[]): ShameTitleRow | null {
  const row = rows[0];
  const titleId = toPositiveIntId(row?.title_id);
  const value = row?.locked_until;
  const lockedUntil = value instanceof Date ? value : new Date(typeof value === "string" ? value : Number.NaN);
  if (titleId === null || !Number.isFinite(lockedUntil.getTime())) return null;
  return { titleId, lockedUntil, locked: isTrue(row?.locked) };
}

/** The row's title of shame; null without a row, or when the catalog has no title of shame of its id. */
export function shameTitleOf(catalog: readonly CatalogTitle[], row: ShameTitleRow | null): ShameTitle | null {
  if (!row) return null;
  const title = catalog.find((entry) => entry.id === row.titleId);
  return title && isShameTitle(title) ? { title, lockedUntil: row.lockedUntil, locked: row.locked } : null;
}

/** The titles of shame a moderator can force, in the catalog's order. */
export function shameTitles(catalog: readonly CatalogTitle[]): CatalogTitle[] {
  return catalog
    .filter((title) => title.isActive && isShameTitle(title))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}
