// The XP system's integrity check (npm run ops:xp-check, docs/adr/0022). Read-only by default, for the current
// epoch:
// - every total against the ledger's sum, and every stored level against the curve in force;
// - the day slots: each day 1, 2, 3 without gaps, never more than the rules give;
// - ledger entries of players without a total;
// - counted matches still without an eligible player's XP since the last mode change.
// With --apply (only with the owner's OK) it writes the missing XP (older than the catch-up's window too; a report that
// fails is counted and skipped), then sets each wrong or missing total to the ledger's sum and its level to the curve:
// each player in a transaction of its own under the awards' locks (the switch row shared, the total locked), the sum
// read under that lock, so an award running at the same time is never lost. Entries are never changed: they are final.

import type { Database } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { levelOf } from "./curve.ts";
import { RULES } from "./rules.ts";
import type { XpService } from "./service.ts";
import type { XpStore } from "./store.ts";

export interface XpIntegrityReport {
  readonly status: "checked" | "repaired";
  readonly epoch: number;
  readonly players: number;
  readonly entries: number;
  readonly totalMismatches: readonly { readonly playerId: number; readonly stored: number; readonly ledger: number }[];
  readonly levelMismatches: readonly { readonly playerId: number; readonly stored: number; readonly curve: number }[];
  readonly daySlotProblems: readonly { readonly playerId: number; readonly xpDay: string; readonly slots: string }[];
  readonly entriesWithoutTotal: readonly number[];
  readonly missingAwards: number;
  readonly repaired?: {
    readonly awardsWritten: number;
    readonly awardsFailed: number;
    readonly totalsSet: number;
  };
}

const MAX_REPAIR_ROUNDS = 100;

interface TotalRow {
  readonly playerId: number;
  readonly stored: number;
  readonly level: number;
  readonly ledger: number;
}

/** What the check finds, and every total with its ledger sum (for the repair). */
async function inspect(
  db: Database,
  store: XpStore,
): Promise<{ found: Omit<XpIntegrityReport, "status" | "repaired">; rows: TotalRow[] }> {
  const state = await store.readState();
  const maxSlots = Math.max(...RULES.map((rules) => rules.boostedSlots));
  const [totals = [], orphans = [], slots = [], entries = []] = await db.sets(sql`
    DECLARE @epoch INT = ${t.int(state.epoch)};
    SELECT p.PlayerId AS player_id, p.TotalXp AS total_xp, p.Level AS level,
      ISNULL((SELECT SUM(CAST(e.Xp AS BIGINT)) FROM dbo.PlayerXpEntry e
              WHERE e.Epoch = p.Epoch AND e.PlayerId = p.PlayerId), 0) AS ledger
    FROM dbo.PlayerXp p
    WHERE p.Epoch = @epoch;
    SELECT DISTINCT e.PlayerId AS player_id
    FROM dbo.PlayerXpEntry e
    WHERE e.Epoch = @epoch
      AND NOT EXISTS (SELECT 1 FROM dbo.PlayerXp p WHERE p.Epoch = e.Epoch AND p.PlayerId = e.PlayerId);
    SELECT PlayerId AS player_id, CONVERT(CHAR(10), XpDay, 23) AS xp_day,
      STRING_AGG(CAST(DaySlot AS VARCHAR(4)), ',') WITHIN GROUP (ORDER BY DaySlot) AS slots
    FROM dbo.PlayerXpEntry
    WHERE Epoch = @epoch AND DaySlot IS NOT NULL
    GROUP BY PlayerId, XpDay
    HAVING COUNT(*) <> MAX(DaySlot) OR MAX(DaySlot) > ${t.int(maxSlots)};
    SELECT COUNT(*) AS entries FROM dbo.PlayerXpEntry WHERE Epoch = @epoch;
  `);
  const rows: TotalRow[] = totals.map((row) => ({
    playerId: Number(row.player_id),
    stored: Number(row.total_xp),
    level: Number(row.level),
    ledger: Number(row.ledger),
  }));
  const found = {
    epoch: state.epoch,
    players: rows.length,
    entries: Number(entries[0]?.entries ?? 0),
    totalMismatches: rows
      .filter((row) => row.stored !== row.ledger)
      .map(({ playerId, stored, ledger }) => ({ playerId, stored, ledger })),
    levelMismatches: rows
      .filter((row) => row.level !== levelOf(row.stored))
      .map((row) => ({ playerId: row.playerId, stored: row.level, curve: levelOf(row.stored) })),
    daySlotProblems: slots.map((row) => ({
      playerId: Number(row.player_id),
      xpDay: String(row.xp_day),
      slots: String(row.slots),
    })),
    entriesWithoutTotal: orphans.map((row) => Number(row.player_id)),
    missingAwards: await store.countMissing(),
  };
  return { found, rows };
}

export async function checkXpIntegrity(
  db: Database,
  store: XpStore,
  xp: XpService,
  apply: boolean,
): Promise<XpIntegrityReport> {
  if (!apply) return { status: "checked", ...(await inspect(db, store)).found };

  let awardsWritten = 0;
  const failed = new Set<number>();
  for (let round = 0; round < MAX_REPAIR_ROUNDS; round += 1) {
    const ids = (await store.missingReportIds(null, 200)).filter((reportId) => !failed.has(reportId));
    if (!ids.length) break;
    for (const reportId of ids) {
      try {
        const summary = await xp.awardReport(reportId, "catch-up");
        awardsWritten += summary.players.filter((player) => player.result.kind === "awarded").length;
      } catch {
        failed.add(reportId);
      }
    }
  }
  const afterAwards = await inspect(db, store);
  const players = [
    ...afterAwards.rows
      .filter((row) => row.stored !== row.ledger || row.level !== levelOf(row.ledger))
      .map((row) => row.playerId),
    ...afterAwards.found.entriesWithoutTotal,
  ];
  for (const playerId of players) await setTotalFromLedger(db, afterAwards.found.epoch, playerId);
  const after = await inspect(db, store);
  return {
    status: "repaired",
    ...after.found,
    repaired: { awardsWritten, awardsFailed: failed.size, totalsSet: players.length },
  };
}

/** One player's total set to the ledger's sum and its level to the curve, under the awards' locks. */
async function setTotalFromLedger(db: Database, epoch: number, playerId: number): Promise<void> {
  await db.transaction(
    async (tx) => {
      const sets = await tx.sets(sql`
        DECLARE @epoch INT = ${t.int(epoch)}, @playerId INT = ${t.int(playerId)};
        SELECT Mode FROM dbo.XpSystemState WITH (HOLDLOCK) WHERE Id = 1;
        IF NOT EXISTS (
          SELECT 1 FROM dbo.PlayerXp WITH (UPDLOCK, HOLDLOCK) WHERE Epoch = @epoch AND PlayerId = @playerId
        )
          INSERT INTO dbo.PlayerXp (Epoch, PlayerId, TotalXp, Level, UpdatedAtUtc)
          VALUES (@epoch, @playerId, 0, 1, SYSUTCDATETIME());
        SELECT ISNULL(SUM(CAST(e.Xp AS BIGINT)), 0) AS ledger
        FROM dbo.PlayerXpEntry e
        WHERE e.Epoch = @epoch AND e.PlayerId = @playerId;
      `);
      // The last result set is the ledger's sum (the switch row comes first).
      const ledger = Number(sets[sets.length - 1]?.[0]?.ledger ?? 0);
      await tx.execute(sql`
        UPDATE dbo.PlayerXp
        SET TotalXp = ${t.bigInt(ledger)}, Level = ${t.int(levelOf(ledger))}, UpdatedAtUtc = SYSUTCDATETIME()
        WHERE Epoch = ${t.int(epoch)} AND PlayerId = ${t.int(playerId)};
      `);
    },
    { retries: 2 },
  );
}
