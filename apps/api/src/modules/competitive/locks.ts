// The application locks that keep the engine's writers apart (docs/adr/0020), with futbot's names, which the season
// transitions and rollbacks have always used:
// - competitive-season-transition: exclusive while a season is ended, finalized or activated; shared by every rating
//   and rollback, so no season step runs in the middle of one;
// - competitive-rating-rebuild:{season}:{game}:{mode}: exclusive while a rollback rebuilds the partition; shared by
//   every rating in it.
// Locks are owned by the transaction and taken in the order of the lock protocol (docs/adr/0020).

import type { Queries } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { CompetitiveLockBusyError } from "./errors.ts";

export const SEASON_TRANSITION_LOCK = "competitive-season-transition";

/** The partition's rebuild lock (futbot's _acquirePartitionLock); the name must stay as it is. */
export function rebuildLockResource(seasonId: number, gameId: number, mode: string): string {
  return `competitive-rating-rebuild:${String(seasonId)}:${String(gameId)}:${mode}`;
}

export { CompetitiveLockBusyError };

/** Takes an application lock for the rest of the transaction; throws CompetitiveLockBusyError when it is not granted. */
export async function takeAppLock(
  tx: Queries,
  resource: string,
  mode: "Shared" | "Exclusive",
  timeoutMs: number,
): Promise<void> {
  const row = await tx.row<{ lock_result: number }>(sql`
    DECLARE @lock INT;
    EXEC @lock = sp_getapplock @Resource = ${t.nvarchar(resource, 255)}, @LockMode = ${t.varchar(mode, 32)},
      @LockOwner = 'Transaction', @LockTimeout = ${t.int(timeoutMs)};
    SELECT @lock AS lock_result;
  `);
  if ((row?.lock_result ?? -1) < 0) throw new CompetitiveLockBusyError(resource);
}
