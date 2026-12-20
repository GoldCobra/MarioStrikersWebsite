// The XP store on the database (XpStore of store.ts, docs/adr/0022). dbo.XpSystemState is the switch (one row),
// dbo.XpTester the testers, dbo.PlayerXpEntry the ledger (one entry per epoch, player, kind and source, never
// changed) and dbo.PlayerXp each player's total per epoch. An award reads the switch WITH (HOLDLOCK), so a switch waits
// for running awards (the club mode's pattern), then locks the player's total WITH (UPDLOCK, HOLDLOCK), so one player's
// awards run one after another; the ledger's unique indexes stay the last guard: one entry per source, one daily bonus
// and no doubled boost slot per day. The reports and their rated matches are read only.

import type { Database, Queries, Row } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { duplicateKeyName, isUniqueViolation } from "../../lib/sql-errors.ts";
import { levelOf } from "./curve.ts";
import {
  isEligible,
  XP_MODES,
  type AwardRequest,
  type AwardResult,
  type TesterChange,
  type XpEntry,
  type XpMode,
  type XpReportFacts,
  type XpState,
  type XpStore,
  type XpTotals,
} from "./store.ts";

const STATE_COLUMNS = sql.raw(
  "Mode AS mode, Epoch AS epoch, EpochStartedAtUtc AS epoch_started_at, ModeChangedAtUtc AS mode_changed_at, " +
    "UpdatedByDiscordId AS updated_by",
);

const ENTRY_COLUMNS = sql.raw(
  "PlayerId AS player_id, Kind AS kind, SourceRef AS source_ref, OccurredAtUtc AS occurred_at, " +
    "CONVERT(CHAR(10), XpDay, 23) AS xp_day, OpponentPlayerId AS opponent_player_id, DaySlot AS day_slot, Xp AS xp, " +
    "TotalAfter AS total_after, LevelBefore AS level_before, LevelAfter AS level_after, " +
    "RulesVersion AS rules_version, Detail AS detail, CreatedAtUtc AS created_at, CreatedBy AS created_by",
);

/** The live Recharged reports whose rated match counts and still misses an eligible player's entry. */
const MISSING_REPORTS = sql`
  FROM rocci121_toby.ExternalMatchReport r
  INNER JOIN rocci121_toby.RatedMatch rm ON rm.Id = r.RatedMatchId AND rm.Status = 'completed'
  WHERE @mode IN ('test', 'on')
    AND r.Source = 'recharged' AND r.Environment = 'live' AND r.Status = 'rated'
    AND r.GameId = 1 AND r.ModeCode = '1v1'
    AND r.ProcessedAtUtc >= @since AND r.PlayedAtUtc >= @epochStart
    AND EXISTS (
      SELECT 1 FROM rocci121_toby.RatedMatchParticipant p
      WHERE p.RatedMatchId = rm.Id
        AND (@mode = 'on' OR EXISTS (
          SELECT 1 FROM dbo.XpTester tester WHERE tester.PlayerId = p.PlayerId AND tester.AddedAtUtc <= r.ProcessedAtUtc
        ))
        AND NOT EXISTS (
          SELECT 1 FROM dbo.PlayerXpEntry e
          WHERE e.Epoch = @epoch AND e.PlayerId = p.PlayerId AND e.Kind = 'match'
            AND e.SourceRef = CONCAT('recharged:', r.Id)
        )
    )
`;

/**
 * The XP behind a player's (@playerId) XP titles (docs/adr/0024), for the batches that read a player's titles; no row
 * without XP, or while it gives no titles (store.ts givesTitles). titleXpLevel maps it.
 */
export const TITLE_XP = sql`
  SELECT total.TotalXp AS total_xp
  FROM dbo.PlayerXp total
  INNER JOIN dbo.XpSystemState state ON state.Id = 1 AND state.Epoch = total.Epoch
  WHERE total.PlayerId = @playerId AND total.TotalXp > 0
    AND (state.Epoch > 0 OR (state.Mode = 'test'
      AND EXISTS (SELECT 1 FROM dbo.XpTester tester WHERE tester.PlayerId = total.PlayerId)));
`;

/** The XP level of a TITLE_XP result set; null without a row. */
export function titleXpLevel(rows: readonly Row[]): number | null {
  const row = rows[0];
  return row ? levelOf(toCount(row.total_xp)) : null;
}

const READ_SWITCH = sql`
  DECLARE @mode VARCHAR(8), @epoch INT, @epochStart DATETIME2(3), @modeChanged DATETIME2(3);
  SELECT @mode = Mode, @epoch = Epoch, @epochStart = EpochStartedAtUtc, @modeChanged = ModeChangedAtUtc
  FROM dbo.XpSystemState WHERE Id = 1;
`;

interface StateRecord extends Row {
  mode: string;
  epoch: number;
  epoch_started_at: Date;
  mode_changed_at: Date;
  updated_by: string | null;
}

interface EntryRecord extends Row {
  player_id: number;
  kind: string;
  source_ref: string;
  occurred_at: Date;
  xp_day: string;
  opponent_player_id: number | null;
  day_slot: number | null;
  xp: number;
  total_after: number | string | bigint;
  level_before: number;
  level_after: number;
  rules_version: number;
  detail: string;
  created_at: Date;
  created_by: string;
}

interface FactsRecord extends Row {
  report_id: number;
  match_id: string;
  played_at: Date;
  processed_at: Date | null;
  game_id: number;
  mode_code: string;
  forfeit_team: number | null;
  duration_seconds: number | null;
  ruleset: string | null;
  player1_score: number;
  player1_goals: number | null;
  player2_score: number;
  player2_goals: number | null;
  match_status: string | null;
}

function toDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(value as string);
  if (!Number.isFinite(date.getTime())) throw new Error("An XP row has an invalid time.");
  return date;
}

/** BIGINT columns arrive as strings; totals stay far below 2^53. */
function toCount(value: unknown): number {
  const count = Number(value ?? 0);
  if (!Number.isSafeInteger(count)) throw new Error("An XP total is out of range.");
  return count;
}

function toMode(value: unknown): XpMode {
  return XP_MODES.find((mode) => mode === value) ?? "off";
}

export function toState(record: StateRecord | undefined): XpState {
  if (!record) throw new Error("dbo.XpSystemState has no row.");
  return {
    mode: toMode(record.mode),
    epoch: record.epoch,
    epochStartedAt: toDate(record.epoch_started_at),
    modeChangedAt: toDate(record.mode_changed_at),
    updatedBy: record.updated_by ?? null,
  };
}

function toDetail(value: unknown): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(String(value));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function toEntry(record: EntryRecord): XpEntry {
  return {
    playerId: record.player_id,
    kind: record.kind,
    sourceRef: record.source_ref,
    occurredAt: toDate(record.occurred_at),
    xpDay: record.xp_day,
    opponentPlayerId: record.opponent_player_id ?? null,
    daySlot: record.day_slot ?? null,
    xp: record.xp,
    totalAfter: toCount(record.total_after),
    levelBefore: record.level_before,
    levelAfter: record.level_after,
    rulesVersion: record.rules_version,
    detail: toDetail(record.detail),
    createdAt: toDate(record.created_at),
    createdBy: record.created_by,
  };
}

function toTotals(record: Row): XpTotals {
  return { totalXp: toCount(record.total_xp), level: Number(record.level) };
}

async function readState(db: Queries): Promise<XpState> {
  return toState(await db.row<StateRecord>(sql`SELECT ${STATE_COLUMNS} FROM dbo.XpSystemState WHERE Id = 1;`));
}

async function readReportFacts(db: Queries, reportId: number): Promise<XpReportFacts | null> {
  const [reports = [], participants = []] = await db.sets(sql`
    DECLARE @reportId INT = ${t.int(reportId)};
    SELECT r.Id AS report_id, r.ExternalMatchId AS match_id, r.PlayedAtUtc AS played_at,
      r.ProcessedAtUtc AS processed_at, r.GameId AS game_id, r.ModeCode AS mode_code, r.ForfeitTeam AS forfeit_team,
      r.DurationSeconds AS duration_seconds, r.Ruleset AS ruleset, r.Player1Score AS player1_score,
      r.Player1Goals AS player1_goals, r.Player2Score AS player2_score, r.Player2Goals AS player2_goals,
      rm.Status AS match_status
    FROM rocci121_toby.ExternalMatchReport r
    LEFT JOIN rocci121_toby.RatedMatch rm ON rm.Id = r.RatedMatchId
    WHERE r.Id = @reportId AND r.Source = 'recharged' AND r.Environment = 'live' AND r.Status = 'rated';
    SELECT p.PlayerId AS player_id, p.TeamNumber AS team_number
    FROM rocci121_toby.RatedMatchParticipant p
    INNER JOIN rocci121_toby.ExternalMatchReport r ON r.RatedMatchId = p.RatedMatchId
    WHERE r.Id = @reportId
    ORDER BY p.TeamNumber, p.PlayerId;
  `);
  const report = reports[0] as FactsRecord | undefined;
  if (!report) return null;
  return {
    reportId: report.report_id,
    matchId: report.match_id,
    playedAt: toDate(report.played_at),
    processedAt: report.processed_at ? toDate(report.processed_at) : null,
    matchStatus: report.match_status ?? null,
    isMsc1v1: report.game_id === 1 && report.mode_code === "1v1",
    forfeitTeam: report.forfeit_team ?? null,
    durationSeconds: report.duration_seconds ?? null,
    ruleset: report.ruleset ?? null,
    sides: participants.map((row) => {
      const team = Number(row.team_number);
      return {
        team,
        playerId: Number(row.player_id),
        score: team === 1 ? report.player1_score : report.player2_score,
        goals: (team === 1 ? report.player1_goals : report.player2_goals) ?? null,
      };
    }),
  };
}

async function awardOnce(db: Database, request: AwardRequest): Promise<AwardResult> {
  return db.transaction(
    async (tx) => {
      // NOWAIT: an award never waits for a lock on the switch row (a switch in progress, a stray session); the
      // error is retried with the transaction, then left to the catch-up job.
      const head = await tx.row<StateRecord & { tester_since: Date | null }>(sql`
        SELECT ${STATE_COLUMNS},
          (SELECT AddedAtUtc FROM dbo.XpTester WHERE PlayerId = ${t.int(request.playerId)}) AS tester_since
        FROM dbo.XpSystemState WITH (HOLDLOCK, NOWAIT)
        WHERE Id = 1;
      `);
      const state = toState(head);
      const testerSince = head?.tester_since ? toDate(head.tester_since) : null;
      if (!isEligible(state, testerSince, request.processedAt, request.occurredAt)) {
        return { kind: "not_eligible" };
      }
      const at = t.dateTime2(request.occurredAt, 0);
      const [totalRows = [], existing = [], historyRows = []] = await tx.sets(sql`
        DECLARE @epoch INT = ${t.int(state.epoch)}, @playerId INT = ${t.int(request.playerId)};
        IF NOT EXISTS (
          SELECT 1 FROM dbo.PlayerXp WITH (UPDLOCK, HOLDLOCK) WHERE Epoch = @epoch AND PlayerId = @playerId
        )
          INSERT INTO dbo.PlayerXp (Epoch, PlayerId, TotalXp, Level, UpdatedAtUtc)
          VALUES (@epoch, @playerId, 0, 1, SYSUTCDATETIME());
        SELECT TotalXp AS total_xp, Level AS level
        FROM dbo.PlayerXp WITH (UPDLOCK, HOLDLOCK)
        WHERE Epoch = @epoch AND PlayerId = @playerId;
        SELECT 1 AS found FROM dbo.PlayerXpEntry
        WHERE Epoch = @epoch AND PlayerId = @playerId AND Kind = ${t.varchar(request.kind, 24)}
          AND SourceRef = ${t.varchar(request.sourceRef, 64)};
        SELECT
          (SELECT ISNULL(MAX(DaySlot), 0) FROM dbo.PlayerXpEntry
           WHERE Epoch = @epoch AND PlayerId = @playerId AND XpDay = CAST(${t.varchar(request.xpDay, 10)} AS DATE)
             AND DaySlot IS NOT NULL)
            AS slots_used,
          (SELECT COUNT(*) FROM dbo.PlayerXpEntry
           WHERE Epoch = @epoch AND PlayerId = @playerId AND Kind = 'match'
             AND OpponentPlayerId = ${t.int(request.opponentPlayerId)}
             AND OccurredAtUtc > ${t.dateTime2(request.sameOpponentSince, 0)} AND OccurredAtUtc <= ${at})
            AS same_opponent,
          (SELECT MAX(OccurredAtUtc) FROM dbo.PlayerXpEntry
           WHERE Epoch = @epoch AND PlayerId = @playerId AND Kind = 'match' AND OccurredAtUtc <= ${at})
            AS previous_at;
      `);
      if (existing.length) return { kind: "already" };
      const before = toCount(totalRows[0]?.total_xp);
      const history = historyRows[0] ?? {};
      const { decision, detail } = request.decide({
        slotsUsed: toCount(history.slots_used),
        sameOpponentBefore: toCount(history.same_opponent),
        previousAt: history.previous_at ? toDate(history.previous_at).getTime() : null,
      });
      const totalAfter = before + decision.xp;
      const levelBefore = levelOf(before);
      const levelAfter = levelOf(totalAfter);
      await tx.execute(sql`
        INSERT INTO dbo.PlayerXpEntry
          (Epoch, PlayerId, Kind, SourceRef, OccurredAtUtc, XpDay, OpponentPlayerId, DaySlot, Xp, TotalAfter,
           LevelBefore, LevelAfter, RulesVersion, Detail, CreatedBy)
        VALUES (${t.int(state.epoch)}, ${t.int(request.playerId)}, ${t.varchar(request.kind, 24)},
          ${t.varchar(request.sourceRef, 64)}, ${at}, CAST(${t.varchar(request.xpDay, 10)} AS DATE),
          ${t.int(request.opponentPlayerId)}, ${t.tinyInt(decision.daySlot)}, ${t.int(decision.xp)},
          ${t.bigInt(totalAfter)}, ${t.int(levelBefore)}, ${t.int(levelAfter)}, ${t.int(decision.rulesVersion)},
          ${t.nvarchar(JSON.stringify(detail), 1000)}, ${t.varchar(request.createdBy, 40)});
        UPDATE dbo.PlayerXp
        SET TotalXp = ${t.bigInt(totalAfter)}, Level = ${t.int(levelAfter)}, UpdatedAtUtc = SYSUTCDATETIME()
        WHERE Epoch = ${t.int(state.epoch)} AND PlayerId = ${t.int(request.playerId)};
      `);
      return { kind: "awarded", xp: decision.xp, levelBefore, levelAfter };
    },
    { retries: 2 },
  );
}

async function awardPlayer(db: Database, request: AwardRequest): Promise<AwardResult> {
  try {
    return await awardOnce(db, request);
  } catch (error) {
    // The source's entry came in between: done before. A day slot taken in between cannot happen under the lock;
    // should it anyway, the award is decided again with the slots as they are now.
    if (!isUniqueViolation(error)) throw error;
    if (duplicateKeyName(error) === "UX_PlayerXpEntry_DaySlot") return awardOnce(db, request);
    return { kind: "already" };
  }
}

async function readViews(
  db: Queries,
  playerIds: readonly number[],
  xpDay: string,
  sourceRef: string | null,
): Promise<{
  state: XpState;
  testers: Set<number>;
  testerSince: Map<number, Date>;
  totals: Map<number, XpTotals>;
  slotsUsed: Map<number, number>;
  entries: Map<number, XpEntry>;
}> {
  const ids = [...new Set(playerIds)];
  if (!ids.length) {
    return {
      state: await readState(db),
      testers: new Set(),
      testerSince: new Map(),
      totals: new Map(),
      slotsUsed: new Map(),
      entries: new Map(),
    };
  }
  const list = sql.list(ids.map((id) => t.int(id)));
  const [states = [], testers = [], totals = [], slots = [], entries = []] = await db.sets(sql`
    DECLARE @epoch INT = (SELECT Epoch FROM dbo.XpSystemState WHERE Id = 1);
    SELECT ${STATE_COLUMNS} FROM dbo.XpSystemState WHERE Id = 1;
    SELECT PlayerId AS player_id, AddedAtUtc AS added_at FROM dbo.XpTester WHERE PlayerId IN (${list});
    SELECT PlayerId AS player_id, TotalXp AS total_xp, Level AS level
    FROM dbo.PlayerXp WHERE Epoch = @epoch AND PlayerId IN (${list});
    SELECT PlayerId AS player_id, MAX(DaySlot) AS slots
    FROM dbo.PlayerXpEntry
    WHERE Epoch = @epoch AND PlayerId IN (${list}) AND XpDay = CAST(${t.varchar(xpDay, 10)} AS DATE)
      AND DaySlot IS NOT NULL
    GROUP BY PlayerId;
    SELECT ${ENTRY_COLUMNS} FROM dbo.PlayerXpEntry
    WHERE Epoch = @epoch AND PlayerId IN (${list}) AND Kind = 'match'
      AND SourceRef = ${t.varchar(sourceRef ?? "", 64)};
  `);
  return {
    state: toState(states[0] as StateRecord | undefined),
    testers: new Set(testers.map((row) => Number(row.player_id))),
    testerSince: new Map(testers.map((row) => [Number(row.player_id), toDate(row.added_at)])),
    totals: new Map(totals.map((row) => [Number(row.player_id), toTotals(row)])),
    slotsUsed: new Map(slots.map((row) => [Number(row.player_id), toCount(row.slots)])),
    entries: new Map(
      sourceRef === null ? [] : entries.map((row) => [Number(row.player_id), toEntry(row as EntryRecord)]),
    ),
  };
}

async function missingReportIds(db: Queries, since: Date | null, limit: number): Promise<number[]> {
  const rows = await db.rows<{ report_id: number }>(sql`
    ${READ_SWITCH}
    DECLARE @since DATETIME2(3) = @modeChanged;
    IF ${t.dateTime2(since, 3)} > @since SET @since = ${t.dateTime2(since, 3)};
    SELECT TOP (${t.int(limit)}) r.Id AS report_id
    ${MISSING_REPORTS}
    ORDER BY r.ProcessedAtUtc, r.Id;
  `);
  return rows.map((row) => row.report_id);
}

async function countMissing(db: Queries): Promise<number> {
  const row = await db.row<{ missing: number }>(sql`
    ${READ_SWITCH}
    DECLARE @since DATETIME2(3) = @modeChanged;
    SELECT COUNT(*) AS missing
    ${MISSING_REPORTS};
  `);
  return toCount(row?.missing);
}

async function setMode(db: Queries, mode: XpMode, by: string): Promise<XpState> {
  return toState(
    await db.row<StateRecord>(sql`
      UPDATE dbo.XpSystemState
      SET Mode = ${t.varchar(mode, 8)}, ModeChangedAtUtc = SYSUTCDATETIME(), UpdatedByDiscordId = ${t.varchar(by, 20)}
      WHERE Id = 1 AND Mode <> ${t.varchar(mode, 8)} AND NOT (${t.varchar(mode, 8)} = 'on' AND Epoch = 0);
      SELECT ${STATE_COLUMNS} FROM dbo.XpSystemState WHERE Id = 1;
    `),
  );
}

async function goLive(db: Queries, by: string): Promise<XpState | null> {
  const row = await db.row<StateRecord & { changed: number }>(sql`
    UPDATE dbo.XpSystemState
    SET Mode = 'on', Epoch = 1, EpochStartedAtUtc = SYSUTCDATETIME(), ModeChangedAtUtc = SYSUTCDATETIME(),
      UpdatedByDiscordId = ${t.varchar(by, 20)}
    WHERE Id = 1 AND Epoch = 0;
    SELECT @@ROWCOUNT AS changed, ${STATE_COLUMNS} FROM dbo.XpSystemState WHERE Id = 1;
  `);
  return row?.changed ? toState(row) : null;
}

async function addTester(db: Queries, playerId: number, by: string): Promise<TesterChange> {
  try {
    const row = await db.row<{ outcome: TesterChange }>(sql`
      DECLARE @playerId INT = ${t.int(playerId)};
      IF NOT EXISTS (SELECT 1 FROM dbo.Player WHERE ID = @playerId) SELECT 'no-player' AS outcome;
      ELSE IF EXISTS (SELECT 1 FROM dbo.XpTester WHERE PlayerId = @playerId) SELECT 'exists' AS outcome;
      ELSE
      BEGIN
        INSERT INTO dbo.XpTester (PlayerId, AddedByDiscordId) VALUES (@playerId, ${t.varchar(by, 20)});
        SELECT 'added' AS outcome;
      END;
    `);
    return row?.outcome ?? "no-player";
  } catch (error) {
    if (isUniqueViolation(error)) return "exists";
    throw error;
  }
}

export function createSqlXpStore(db: Database): XpStore {
  return {
    readState: () => readState(db),
    readReportFacts: (reportId) => readReportFacts(db, reportId),
    awardPlayer: (request) => awardPlayer(db, request),
    readViews: (playerIds, xpDay, sourceRef) => readViews(db, playerIds, xpDay, sourceRef),
    async playerIdByDiscordId(discordId) {
      const row = await db.row<{ player_id: number }>(
        sql`SELECT ID AS player_id FROM dbo.Player WHERE DiscordID = ${t.nvarchar(discordId, 25)};`,
      );
      return row ? row.player_id : null;
    },
    missingReportIds: (since, limit) => missingReportIds(db, since, limit),
    countMissing: () => countMissing(db),
    setMode: (mode, by) => setMode(db, mode, by),
    goLive: (by) => goLive(db, by),
    async listTesters() {
      const rows = await db.rows(sql`
        SELECT tester.PlayerId AS player_id, p.Name AS name, tester.AddedAtUtc AS added_at,
          tester.AddedByDiscordId AS added_by
        FROM dbo.XpTester tester
        LEFT JOIN dbo.Player p ON p.ID = tester.PlayerId
        ORDER BY tester.AddedAtUtc, tester.PlayerId;
      `);
      return rows.map((row) => ({
        playerId: Number(row.player_id),
        name: typeof row.name === "string" ? row.name : null,
        addedAt: toDate(row.added_at),
        addedBy: String(row.added_by),
      }));
    },
    addTester: (playerId, by) => addTester(db, playerId, by),
    async removeTester(playerId) {
      const [changed = 0] = await db.execute(sql`DELETE FROM dbo.XpTester WHERE PlayerId = ${t.int(playerId)};`);
      return changed > 0;
    },
    async dayStats(xpDay) {
      const row = await db.row(sql`
        DECLARE @epoch INT = (SELECT Epoch FROM dbo.XpSystemState WHERE Id = 1);
        SELECT COUNT(*) AS entries, ISNULL(SUM(CAST(Xp AS BIGINT)), 0) AS xp, COUNT(DISTINCT PlayerId) AS players
        FROM dbo.PlayerXpEntry
        WHERE Epoch = @epoch AND XpDay = CAST(${t.varchar(xpDay, 10)} AS DATE);
      `);
      return { entries: toCount(row?.entries), xp: toCount(row?.xp), players: toCount(row?.players) };
    },
    async playerHistory(playerId, limit) {
      const [players = [], totals = [], entries = []] = await db.sets(sql`
        DECLARE @epoch INT = (SELECT Epoch FROM dbo.XpSystemState WHERE Id = 1);
        DECLARE @playerId INT = ${t.int(playerId)};
        SELECT ID AS id, Name AS name FROM dbo.Player WHERE ID = @playerId;
        SELECT TotalXp AS total_xp, Level AS level FROM dbo.PlayerXp WHERE Epoch = @epoch AND PlayerId = @playerId;
        SELECT TOP (${t.int(limit)}) ${ENTRY_COLUMNS}
        FROM dbo.PlayerXpEntry
        WHERE Epoch = @epoch AND PlayerId = @playerId
        ORDER BY Id DESC;
      `);
      const player = players[0];
      return {
        player: player ? { id: Number(player.id), name: String(player.name) } : null,
        totals: totals[0] ? toTotals(totals[0]) : null,
        entries: entries.map((row) => toEntry(row as EntryRecord)),
      };
    },
  };
}
