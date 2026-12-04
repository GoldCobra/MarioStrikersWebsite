// A manual tournament report (futbot's /report1v1 and /report2v2, docs/adr/0020) stored and rated in ONE transaction:
// the legacy result through dbo.ReportScore or dbo.ReportScore2 as futbot called them (the procedures add missing
// players and count the result into PlayerStats), the completed rated match manual:<1|2>:<legacy id> with its
// participants, the rating (match-rating.ts) and the legacy row linked as the match's mirror. Either all of it is stored
// or nothing: no legacy row without its rating, no rating twice. The season is the one active now.
//
// Locks, in the order of the lock protocol (docs/adr/0020): the season transition lock (shared), the legacy procedure,
// the partition's rebuild lock (shared), the number sequences, the rating rows, the change rows, the reward progress.

import type { Queries, Row } from "../../db/database.ts";
import { sql, t } from "../../db/sql.ts";
import { ReportRefusedError } from "./errors.ts";
import { SEASON_TRANSITION_LOCK, takeAppLock } from "./locks.ts";
import {
  RATING_LOCK_TIMEOUT_MS,
  freshChanges,
  lockPartitionRatings,
  rateSides,
  readThresholds,
  writeChangesAndRatings,
  writeRewardProgress,
  type EngineChange,
  type Partition,
  type RatedMatchInfo,
  type RatingSide,
} from "./match-rating.ts";
import { linkLegacyRow } from "./mirror.ts";
import { placementRulesFor, startRating } from "./rating.ts";

export interface ReportPlayer {
  readonly discordId: string;
  /** The Discord username, written into the legacy procedure's "<@!id>name" argument. */
  readonly name: string;
}

export interface ManualReport {
  readonly gameId: number;
  readonly mode: "1v1" | "2v2";
  readonly team1: readonly ReportPlayer[];
  readonly team2: readonly ReportPlayer[];
  readonly team1Score: number;
  readonly team2Score: number;
  /** The legacy Channel: the name of the channel the command ran in. */
  readonly channelName: string;
  /** RatedMatch.PanelChannelId: the id of that channel. */
  readonly channelId: string | null;
  readonly guildId: string | null;
  /** 1v1 only, as futbot passed them to ReportScore. */
  readonly tournament: string;
  readonly stage: string;
  readonly setUri: string;
}

export interface ReportedMatch extends RatedMatchInfo {
  readonly seasonMatchNumber: number;
  readonly legacyMatchId: number | null;
  readonly legacyMultiMatchId: number | null;
}

export { ReportRefusedError };

/** futbot's checks before anything is written. */
export function reportProblem(report: ManualReport): string | null {
  const size = report.mode === "2v2" ? 2 : 1;
  if (report.team1.length !== size || report.team2.length !== size)
    return `A ${report.mode} report needs ${String(size)} player(s) per team.`;
  for (const [label, wins] of [
    ["team1 wins", report.team1Score],
    ["team2 wins", report.team2Score],
  ] as const) {
    if (!Number.isInteger(wins) || wins < 0) return `${label} must be a non-negative integer.`;
  }
  if (report.team1Score === report.team2Score) return "Draw reports are not supported for Competitive ELO.";
  const ids = [...report.team1, ...report.team2].map((player) => player.discordId);
  if (new Set(ids).size !== ids.length) return "Every reported player must be a distinct Discord user.";
  return null;
}

function legacyUser(player: ReportPlayer): string {
  return `<@!${player.discordId}>${player.name}`;
}

function legacyIdOf(row: Row | undefined): number | null {
  const id = row?.Id ?? row?.ID ?? row?.Match ?? row?.LegacyMatchId;
  return typeof id === "number" ? id : null;
}

/** The legacy result row: dbo.ReportScore answers its Match id; ReportScore2's MultiMatch row is found by its players. */
async function writeLegacyResult(
  tx: Queries,
  report: ManualReport,
): Promise<{ match: number | null; multi: number | null }> {
  const score = `${String(report.team1Score)}-${String(report.team2Score)}`;
  if (report.mode === "1v1") {
    const [p1, p2] = [report.team1[0], report.team2[0]] as const;
    if (!p1 || !p2) throw new ReportRefusedError("A 1v1 report needs one player per team.");
    const sets = await tx.sets(sql`
      EXEC dbo.ReportScore ${report.gameId}, ${legacyUser(p1)}, ${legacyUser(p2)}, ${score}, NULL, ${report.tournament},
        ${report.stage}, 0, ${report.channelName}, ${report.guildId ?? ""}, ${0}, ${0}, ${report.setUri};
    `);
    const id = legacyIdOf(sets.at(-1)?.[0]);
    if (!id) throw new Error("Legacy 1v1 report did not return a match id.");
    return { match: id, multi: null };
  }
  const [p1, p2] = report.team1;
  const [p5, p6] = report.team2;
  if (!p1 || !p2 || !p5 || !p6) throw new ReportRefusedError("A 2v2 report needs two players per team.");
  // dbo.ReportScore2 answers no id, and MultiMatch carries an AFTER INSERT trigger (no @@IDENTITY): the new row is the
  // newest one above the highest id seen before the call that holds exactly these four players.
  const sets = await tx.sets(sql`
    DECLARE @previous INT = (SELECT ISNULL(MAX(ID), 0) FROM dbo.MultiMatch);
    DECLARE @gameType INT = ${report.gameId};
    EXEC dbo.ReportScore2 @gameType, ${legacyUser(p1)}, ${legacyUser(p2)}, ${legacyUser(p5)}, ${legacyUser(p6)}, ${score},
      NULL, ${report.channelName}, ${report.guildId ?? ""}, ${0}, ${0}, ${0}, ${0};
    SELECT TOP 1 mm.ID AS Id
    FROM dbo.MultiMatch mm
    WHERE mm.ID > @previous AND mm.GameType = @gameType
      AND mm.Player1 = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(p1.discordId, 25)})
      AND mm.Player2 = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(p2.discordId, 25)})
      AND mm.Player5 = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(p5.discordId, 25)})
      AND mm.Player6 = (SELECT ID FROM dbo.Player WHERE DiscordID = ${t.nvarchar(p6.discordId, 25)})
    ORDER BY mm.ID DESC;
  `);
  const id = legacyIdOf(sets.at(-1)?.[0]);
  if (!id) throw new Error("Legacy 2v2 report did not return a match id.");
  return { match: null, multi: id };
}

/**
 * Stores and rates a manual report in the caller's transaction. Throws ReportRefusedError (with futbot's message)
 * when it cannot be stored; any error rolls all of it back.
 */
export async function reportMatchInTransaction(
  tx: Queries,
  report: ManualReport,
): Promise<{ match: ReportedMatch; changes: EngineChange[] }> {
  const problem = reportProblem(report);
  if (problem) throw new ReportRefusedError(problem);
  await takeAppLock(tx, SEASON_TRANSITION_LOCK, "Shared", RATING_LOCK_TIMEOUT_MS);
  const season = await tx.row<{ id: number; name: string }>(sql`
    SELECT TOP 1 Id AS id, DisplayName AS name
    FROM rocci121_toby.CompetitiveSeason
    WHERE IsActive = 1 AND LifecycleStatus = 'active'
    ORDER BY Id DESC;
  `);
  if (!season) throw new ReportRefusedError("No active Competitive season is available for report ELO updates.");
  const game = await tx.row<{ code: string }>(sql`
    SELECT Code AS code FROM rocci121_toby.CompetitiveGame WHERE Id = ${report.gameId};
  `);
  if (!game) throw new ReportRefusedError(`Unsupported game: ${String(report.gameId)}`);
  const legacy = await writeLegacyResult(tx, report);

  const ordered = [
    ...report.team1.map((player, index) => ({
      discordId: player.discordId,
      teamNumber: 1,
      representative: index === 0,
    })),
    ...report.team2.map((player, index) => ({
      discordId: player.discordId,
      teamNumber: 2,
      representative: index === 0,
    })),
  ];
  const players = await tx.rows<{ id: number; discord_id: string }>(sql`
    SELECT ID AS id, DiscordID AS discord_id FROM dbo.Player
    WHERE DiscordID IN (${sql.list(ordered.map((player) => t.nvarchar(player.discordId, 25)))});
  `);
  const playerIdOf = (discordId: string): number => {
    const found = players.find((row) => row.discord_id === discordId);
    if (!found) throw new ReportRefusedError(`No Player row found for Discord ID ${discordId}`);
    return found.id;
  };
  const created = await createRatedMatch(tx, {
    partition: { seasonId: season.id, gameId: report.gameId, mode: report.mode },
    matchCode: legacy.match ? `manual:1:${String(legacy.match)}` : `manual:2:${String(legacy.multi)}`,
    players: ordered.map((player) => ({ ...player, playerId: playerIdOf(player.discordId) })),
    team1Score: report.team1Score,
    team2Score: report.team2Score,
    guildId: report.guildId,
    channelId: report.channelId,
    completedAt: null,
    legacy: { legacyMatchId: legacy.match, legacyMultiMatchId: legacy.multi },
  });
  const { matchId, matchNumber, seasonMatchNumber, changes } = created;
  return {
    match: {
      id: matchId,
      seasonId: season.id,
      seasonName: season.name,
      gameId: report.gameId,
      gameCode: game.code,
      mode: report.mode,
      matchNumber,
      seasonMatchNumber,
      legacyMatchId: legacy.match,
      legacyMultiMatchId: legacy.multi,
    },
    changes,
  };
}

/** A player of a new rated match, in participant order (team 1 first, the representative first). */
export interface NewMatchPlayer {
  readonly playerId: number;
  readonly discordId: string;
  readonly teamNumber: number;
  readonly representative: boolean;
}

/**
 * A new completed rated match with its participants, rated (match-rating.ts) and linked to its legacy row, inside the
 * caller's transaction, which holds the season transition lock. The completion time is the rating time, set after the
 * rating rows are locked; an import of a late result gives its real date instead (and its partition is rebuilt after).
 */
export async function createRatedMatch(
  tx: Queries,
  input: {
    readonly partition: Partition;
    readonly matchCode: string;
    readonly players: readonly NewMatchPlayer[];
    readonly team1Score: number;
    readonly team2Score: number;
    readonly guildId: string | null;
    readonly channelId: string | null;
    readonly completedAt: Date | null;
    readonly legacy: { readonly legacyMatchId: number | null; readonly legacyMultiMatchId: number | null };
  },
): Promise<{ matchId: number; matchNumber: number; seasonMatchNumber: number; changes: EngineChange[] }> {
  const { partition, players } = input;
  const thresholds = await readThresholds(tx);
  const { ratings, matchNumber, seasonMatchNumber } = await lockPartitionRatings(
    tx,
    partition,
    players.map((player) => player.playerId),
    startRating(placementRulesFor(partition.gameId, partition.mode, partition.seasonId), thresholds),
    { numbers: true },
  );
  if (!matchNumber || !seasonMatchNumber) throw new Error(`${input.matchCode} got no match number`);
  const winnerTeamNumber = input.team1Score > input.team2Score ? 1 : 2;
  const completedAt = input.completedAt ? sql`${t.dateTime2(input.completedAt)}` : sql`SYSUTCDATETIME()`;
  // futbot's createMatchHeader + activateMatch + the completion, in one go.
  const [matchRows = [], participantRows = []] = await tx.sets(sql`
    DECLARE @match TABLE (Id INT NOT NULL);
    INSERT INTO rocci121_toby.RatedMatch (
      MatchCode, GameId, ModeCode, MatchNumber, SeasonId, SeasonMatchNumber, FirstTo, Status, Team1Score, Team2Score,
      HomeTeamNumber, AwayTeamNumber, WinnerTeamNumber, GuildId, PanelChannelId, ActivatedAtUtc, CompletedAtUtc
    )
    OUTPUT INSERTED.Id INTO @match
    VALUES (
      ${t.nvarchar(input.matchCode, 24)}, ${t.int(partition.gameId)}, ${t.varchar(partition.mode, 10)},
      ${t.int(matchNumber)}, ${t.int(partition.seasonId)}, ${t.int(seasonMatchNumber)},
      ${t.int(Math.max(input.team1Score, input.team2Score))}, 'completed', ${t.int(input.team1Score)},
      ${t.int(input.team2Score)}, 1, 2, ${t.int(winnerTeamNumber)}, ${input.guildId}, ${input.channelId}, ${completedAt},
      ${completedAt}
    );
    DECLARE @matchId INT = (SELECT Id FROM @match);
    DECLARE @participants TABLE (Id INT NOT NULL, PlayerId INT NOT NULL);
    INSERT INTO rocci121_toby.RatedMatchParticipant (RatedMatchId, PlayerId, DiscordId, TeamNumber, IsRepresentative)
    OUTPUT INSERTED.Id, INSERTED.PlayerId INTO @participants
    VALUES ${sql.join(
      players.map(
        (player) =>
          sql`(@matchId, ${t.int(player.playerId)}, ${t.nvarchar(player.discordId, 50)}, ${t.int(player.teamNumber)},
            ${t.bit(player.representative)})`,
      ),
    )};
    SELECT @matchId AS id;
    SELECT Id AS participant_id, PlayerId AS player_id FROM @participants ORDER BY Id;
  `);
  const matchId = (matchRows[0] as { id: number | null } | undefined)?.id;
  if (!matchId) throw new Error(`The rated match ${input.matchCode} was not written`);
  const participantIds = new Map(
    (participantRows as { participant_id: number; player_id: number }[]).map((row) => [
      row.player_id,
      row.participant_id,
    ]),
  );
  const sides: RatingSide[] = players.map((player) => {
    const participantId = participantIds.get(player.playerId);
    if (!participantId) throw new Error(`No participant row for player ${String(player.playerId)}`);
    return { participantId, playerId: player.playerId, discordId: player.discordId, teamNumber: player.teamNumber };
  });
  const rated = rateSides(sides, ratings, winnerTeamNumber, thresholds, partition);
  const progress = await writeChangesAndRatings(tx, partition, matchId, rated);
  await writeRewardProgress(tx, partition, rated, progress, thresholds);
  await linkLegacyRow(tx, { ratedMatchId: matchId, ...input.legacy });
  return { matchId, matchNumber, seasonMatchNumber, changes: freshChanges(matchId, rated) };
}
