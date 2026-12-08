import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";
import { CompetitiveLockBusyError, RollbackRefusedError } from "./errors.ts";
import { MSC_PLACED_K_FROM } from "./rating.ts";
import { rollbackMatch, type RollbackRequest } from "./rollback.ts";

const REQUEST: RollbackRequest = {
  gameId: 2,
  mode: "1v1",
  matchNumber: 77,
  reason: "Wrong winner reported",
  rolledBackByDiscordId: "195905866527014912",
};

const MATCH = {
  Id: 902,
  MatchCode: "q-902",
  SeasonId: 4,
  GameId: 2,
  ModeCode: "1v1",
  MatchNumber: 77,
  Status: "completed",
  ThreadId: "1500000000000000000",
  ThreadUrl: "https://discord.com/channels/1/2",
  GameCode: "SMS",
};

const THRESHOLDS = [
  { rank_number: 0, min_elo: 500, tier: "Unranked" },
  { rank_number: 1, min_elo: 500, tier: "Bronze" },
  { rank_number: 7, min_elo: 945, tier: "Gold" },
];

interface Scenario {
  match?: Record<string, unknown> | null;
  seasonCompleted?: boolean;
  partitionLock?: number;
  verifyStatus?: string;
  mirrorFails?: boolean;
}

function database(scenario: Scenario = {}) {
  return createFakeDatabase((statement: RecordedStatement) => {
    const { text, values } = statement;
    if (text.includes("sp_getapplock")) {
      return [{ lock_result: values.includes("Exclusive") ? (scenario.partitionLock ?? 0) : 0 }];
    }
    if (text.includes("FROM rocci121_toby.RatedMatch rm WITH (UPDLOCK, HOLDLOCK)")) {
      return scenario.match === null ? [] : [scenario.match ?? MATCH];
    }
    if (text.includes("SELECT TOP 1 * FROM rocci121_toby.CompetitiveMatchRollback")) {
      return [
        {
          Id: 30,
          Reason: "Earlier",
          RolledBackByDiscordId: "1",
          ThreadNoticeMessageId: "9",
          ThreadFinalizeStatus: "posted",
        },
      ];
    }
    if (text.includes("INNER JOIN dbo.Player p ON p.Id = crc.PlayerId")) {
      return [
        {
          PlayerId: 11,
          DiscordId: "111111111111111111",
          TeamNumber: 1,
          Outcome: "win",
          EloBefore: 1000,
          EloAfter: 1032,
          EloDelta: 32,
          RankBefore: 7,
          RankAfter: 8,
          PlacementBefore: 5,
          PlacementAfter: 5,
        },
        {
          PlayerId: 22,
          DiscordId: "222222222222222222",
          TeamNumber: 2,
          Outcome: "loss",
          EloBefore: 1000,
          EloAfter: 968,
          EloDelta: -32,
          RankBefore: 7,
          RankAfter: 7,
          PlacementBefore: 5,
          PlacementAfter: 5,
        },
      ];
    }
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveMatchRollback (")) {
      return [
        {
          Id: 31,
          Reason: REQUEST.reason,
          RolledBackByDiscordId: REQUEST.rolledBackByDiscordId,
          ThreadNoticeMessageId: null,
          ThreadFinalizeStatus: null,
        },
      ];
    }
    if (text.includes("INSERT INTO rocci121_toby.CompetitiveMatchRollbackChangeSnapshot"))
      return [{ snapshot_count: 6 }];
    if (text.includes("SELECT TOP 1 IsCompleted AS is_completed"))
      return [{ is_completed: scenario.seasonCompleted ?? false }];
    if (text.includes("FROM rocci121_toby.CompetitiveRankThreshold")) return THRESHOLDS;
    if (text.includes("crc.RatedMatchId AS rated_match_id")) {
      // The partition: matches 900 and 901 stay completed; 902 (rolled back) keeps its change rows.
      return {
        sets: [
          [
            { rated_match_id: 900, player_id: 11, elo_before: 1000, rank_before: 7, placement_before: 5 },
            { rated_match_id: 900, player_id: 22, elo_before: 1000, rank_before: 7, placement_before: 5 },
            { rated_match_id: 901, player_id: 11, elo_before: 1032, rank_before: 8, placement_before: 5 },
            { rated_match_id: 901, player_id: 22, elo_before: 968, rank_before: 7, placement_before: 5 },
            { rated_match_id: 902, player_id: 11, elo_before: 1000, rank_before: 7, placement_before: 5 },
            { rated_match_id: 902, player_id: 22, elo_before: 1000, rank_before: 7, placement_before: 5 },
          ],
          [
            { id: 900, completed_at: new Date(MSC_PLACED_K_FROM.getTime() - 60_000), winner_team_number: 1 },
            { id: 901, completed_at: new Date(MSC_PLACED_K_FROM.getTime() + 60_000), winner_team_number: 2 },
          ],
          [
            { participant_id: 61, rated_match_id: 900, player_id: 11, team_number: 1 },
            { participant_id: 62, rated_match_id: 900, player_id: 22, team_number: 2 },
            { participant_id: 63, rated_match_id: 901, player_id: 11, team_number: 1 },
            { participant_id: 64, rated_match_id: 901, player_id: 22, team_number: 2 },
          ],
        ],
      };
    }
    if (text.includes("cpr.Elo AS CurrentElo")) {
      return [
        {
          PlayerId: 11,
          DiscordId: "111111111111111111",
          TeamNumber: 1,
          PlayerName: "A",
          CurrentElo: 1001.2,
          CurrentRankNumber: 7,
        },
        {
          PlayerId: 22,
          DiscordId: "222222222222222222",
          TeamNumber: 2,
          PlayerName: "B",
          CurrentElo: null,
          CurrentRankNumber: null,
        },
      ];
    }
    if (text.includes("FROM rocci121_toby.CompetitiveWhrSync WITH (UPDLOCK, HOLDLOCK)")) {
      if (scenario.mirrorFails) throw new Error("mirror down");
      return [
        {
          Id: 5,
          RatedMatchId: 902,
          GameId: 2,
          ModeCode: "1v1",
          MatchNumber: 77,
          SyncStatus: "synced",
          LegacyMatchId: 4711,
          LegacyMultiMatchId: null,
          LegacyStatsAppliedAtUtc: new Date(),
        },
      ];
    }
    if (text.includes("UPDATE rocci121_toby.CompetitiveWhrSync")) {
      return [
        {
          Id: 5,
          RatedMatchId: 902,
          SyncStatus: "rolled_back",
          LegacyMatchId: 4711,
          LegacyMultiMatchId: null,
          WhrRunnerStatus: "pending_external_runner",
          LastError: null,
        },
      ];
    }
    if (text.includes("OUTER APPLY")) {
      return [
        {
          MatchId: 902,
          MatchStatus: scenario.verifyStatus ?? "rolled_back",
          RollbackId: scenario.match && (scenario.match as { Status?: string }).Status === "rolled_back" ? 30 : 31,
          RollbackRatedMatchId: 902,
          RollbackSnapshotCount: 6,
          CurrentChangeCount: 2,
          WhrSyncId: 5,
          WhrSyncStatus: "rolled_back",
        },
      ];
    }
    if (
      /^\s*(DECLARE @seasonId[\s\S]*)?WITH ranked AS|WITH candidates AS|WITH teamAverages AS|WITH winningPairs AS/.test(
        text,
      )
    )
      return [];
    return { affected: [1] };
  });
}

test("no match with that number answers null and writes nothing", async () => {
  const db = database({ match: null });
  assert.equal(await rollbackMatch(db, REQUEST), null);
  assert.ok(!db.statements.some((statement) => /\b(INSERT|UPDATE|DELETE)\b/.test(statement.text)));
});

test("a rollback: locks, audit row and snapshot, the partition replayed and rewritten, the mirror taken back", async () => {
  const db = database();
  const summary = await rollbackMatch(db, REQUEST);
  assert.ok(summary);
  assert.deepEqual(db.transactions.slice(0, 2), ["begin (activity paused)", "commit"]);
  const exclusive = db.statements.find(
    (statement) => statement.text.includes("sp_getapplock") && statement.values.includes("Exclusive"),
  );
  assert.deepEqual(exclusive?.values, ["competitive-rating-rebuild:4:2:1v1", "Exclusive", 10_000]);
  const changeUpdates = db.statements.filter((statement) =>
    statement.text.includes("UPDATE rocci121_toby.CompetitiveRatingChange"),
  );
  const [batch, ...more] = changeUpdates;
  assert.ok(batch && !more.length, "one batch for four change rows");
  assert.equal(batch.text.split("UPDATE rocci121_toby.CompetitiveRatingChange").length, 5);
  assert.equal(batch.text.split("THROW 51031").length, 5, "each change row must exist exactly once");
  const ratingWrites = db.statements.filter(
    (statement) => statement.text.includes("IF EXISTS") && statement.text.includes("CompetitivePlayerRating"),
  );
  assert.equal(ratingWrites.length, 2, "one statement per player");
  const rewards = db.statements.find((statement) =>
    statement.text.includes("DELETE FROM rocci121_toby.CompetitiveSeasonRewardProgress"),
  );
  assert.ok(
    rewards && !rewards.text.includes("CompetitiveSeasonRewardEarned"),
    "a running season keeps no earned tiers",
  );
  assert.ok(
    !db.statements.some((statement) => statement.text.includes("CompetitiveSeasonAwardResult")),
    "no awards in a running season",
  );
  assert.equal(summary.status, "rolled_back");
  assert.equal(summary.rollbackId, 31);
  assert.equal(summary.snapshotCount, 6);
  assert.equal(summary.replayedMatchCount, 2);
  assert.equal(summary.recalculatedChangeCount, 4);
  assert.equal(summary.seasonCompleted, false);
  assert.deepEqual(
    summary.changes.map((change) => [change.playerId, change.eloDelta]),
    [
      [11, 32],
      [22, -32],
    ],
  );
  assert.deepEqual(
    summary.currentRatings.map((rating) => [rating.playerId, rating.currentElo, rating.currentRankNumber]),
    [
      [11, 1001.2, 7],
      [22, 500, 0],
    ],
    "a player without a rating row shows the default rating",
  );
  assert.equal(summary.whrSync?.syncStatus, "rolled_back");
  assert.ok(db.statements.some((statement) => statement.text.includes("DELETE FROM dbo.Match")));
  assert.equal(summary.dbVerification.verified, true);
});

test("a rollback replays each MSC match by the K of its time; SMS has one K throughout", async () => {
  /** The rewritten EloDelta of both players in match 900 (a minute before the change) and 901 (a minute after it). */
  const deltas = async (gameId: number, gameCode: string): Promise<number[]> => {
    const db = database({ match: { ...MATCH, GameId: gameId, GameCode: gameCode } });
    assert.ok(await rollbackMatch(db, { ...REQUEST, gameId }));
    const read = db.statements.find((statement) => statement.text.includes("crc.RatedMatchId AS rated_match_id"));
    assert.ok(read?.text.includes("SELECT Id AS id, CompletedAtUtc AS completed_at,"));
    const batch = db.statements.find((statement) =>
      statement.text.includes("UPDATE rocci121_toby.CompetitiveRatingChange"),
    );
    const values = batch?.values ?? [];
    // Each change row's values: ..., Outcome, EloBefore, EloAfter, EloDelta, ...
    return values.flatMap((value, index) =>
      value === "win" || value === "loss" ? [Number(Number(values[index + 3]).toFixed(1))] : [],
    );
  };
  assert.deepEqual(await deltas(1, "MSC"), [32, -32, -23.6, 23.6]);
  assert.deepEqual(await deltas(2, "SMS"), [32, -32, -37.8, 37.8]);
});

test("a rollback in a completed season writes the earned tiers and the awards again", async () => {
  const db = database({ seasonCompleted: true });
  const summary = await rollbackMatch(db, REQUEST);
  assert.equal(summary?.seasonCompleted, true);
  const rewards = db.statements.find((statement) =>
    statement.text.includes("DELETE FROM rocci121_toby.CompetitiveSeasonRewardProgress"),
  );
  assert.ok(rewards?.text.includes("DELETE FROM rocci121_toby.CompetitiveSeasonRewardEarned"));
  assert.ok(
    db.statements.some((statement) =>
      statement.text.includes("DELETE FROM rocci121_toby.CompetitiveSeasonAwardResult"),
    ),
  );
});

test("a match rolled back before is answered as it is; a wrong status, a busy partition or a failed read-back is refused", async () => {
  const again = database({ match: { ...MATCH, Status: "rolled_back" } });
  const summary = await rollbackMatch(again, REQUEST);
  assert.ok(summary);
  assert.equal(summary.alreadyRolledBack, true);
  assert.equal(summary.rollbackId, 30);
  assert.ok(
    !again.statements.some((statement) =>
      statement.text.includes("INSERT INTO rocci121_toby.CompetitiveMatchRollback"),
    ),
  );
  await assert.rejects(
    rollbackMatch(database({ match: { ...MATCH, Status: "active" } }), REQUEST),
    (error: unknown) => error instanceof RollbackRefusedError && error.message.includes("status is 'active'"),
  );
  await assert.rejects(rollbackMatch(database({ partitionLock: -1 }), REQUEST), CompetitiveLockBusyError);
  await assert.rejects(
    rollbackMatch(database({ verifyStatus: "completed" }), REQUEST),
    (error: unknown) =>
      error instanceof RollbackRefusedError && error.message.includes("Rollback DB verification failed"),
  );
});

test("a mirror that cannot be taken back is reported in the summary; the rollback stands", async () => {
  const summary = await rollbackMatch(database({ mirrorFails: true }), REQUEST);
  assert.deepEqual(summary?.whrSync, { syncStatus: "failed", lastError: "mirror down" });
});
