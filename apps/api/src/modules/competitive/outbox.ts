// What the engine needs done in Discord (docs/adr/0020): rows of rocci121_toby.CompetitiveDiscordEvent that futbot's
// engine loop works off in Id order, at most once each (the CompetitiveRankRoleSync pattern). A season step writes its
// events in its own transaction, so an event exists exactly when its step committed:
// - season_ending: close the open searches (their private notices, the panels), log the start;
// - match_cancelled: the season end cancelled this match: its thread gets the season-end notice;
// - season_finalized: log the finalization with its counts;
// - season_activated: wipe every competitive rank role, log the activation;
// - log_info / log_error: a background job's line for the rated log threads (WHR, the mirror fallback, failures).

import type { Queries } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";

export type DiscordEventKind =
  "season_ending" | "match_cancelled" | "season_finalized" | "season_activated" | "log_info" | "log_error";

/** The Detail column's room: a longer detail has its texts shortened, so an event can never roll its step back. */
export const DETAIL_LIMIT = 1000;

function shorten(value: unknown, max: number): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  if (Array.isArray(value)) return value.map((entry: unknown) => shorten(entry, max));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shorten(entry, max)]));
  }
  return value;
}

/** The detail as JSON within DETAIL_LIMIT; it stays valid JSON, its longest texts cut first. */
export function detailText(detail: Readonly<Record<string, unknown>> | null): string | null {
  if (!detail) return null;
  for (const max of [Number.POSITIVE_INFINITY, 500, 200, 60]) {
    const text = JSON.stringify(shorten(detail, max));
    if (text.length <= DETAIL_LIMIT) return text;
  }
  return JSON.stringify({ truncated: true });
}

export async function queueDiscordEvent(
  tx: Queries,
  kind: DiscordEventKind,
  event: {
    readonly seasonId?: number | null;
    readonly ratedMatchId?: number | null;
    readonly detail?: Readonly<Record<string, unknown>> | null;
  },
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO rocci121_toby.CompetitiveDiscordEvent (Kind, SeasonId, RatedMatchId, Detail)
    VALUES (${t.varchar(kind, 20)}, ${t.int(event.seasonId ?? null)}, ${t.int(event.ratedMatchId ?? null)},
      ${t.nvarchar(detailText(event.detail ?? null), DETAIL_LIMIT)});
  `);
}
