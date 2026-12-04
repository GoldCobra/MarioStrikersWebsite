import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../../test-support/app.ts";
import { CompetitiveLockBusyError, ReportRefusedError, RollbackRefusedError } from "./errors.ts";
import type { CompletionOutcome, EngineChange } from "./match-rating.ts";
import type { RollbackSummary } from "./rollback.ts";
import type { CompetitiveEngine } from "./service.ts";

const SECRET = "competitive-internal-secret-for-tests-000";
const AUTH = { authorization: `Bearer ${SECRET}` };

const CHANGE: EngineChange = {
  ratedMatchId: 900,
  playerId: 11,
  discordId: "195905866527014912",
  teamNumber: 1,
  outcome: "win",
  eloBefore: 1000,
  eloAfter: 1032.5,
  eloDelta: 32.5,
  rankBefore: 7,
  rankAfter: 8,
  placementBefore: 5,
  placementAfter: 5,
  placementComplete: true,
  placementGamesLeft: 0,
};

const RATED: CompletionOutcome = {
  status: "rated",
  match: {
    id: 900,
    seasonId: 4,
    seasonName: "Chill Season 2026",
    gameId: 2,
    gameCode: "SMS",
    mode: "1v1",
    matchNumber: 77,
  },
  changes: [CHANGE],
};

const RESULT = { winner_team_number: 1, team1_score: 3, team2_score: 1, home_team_number: 2, away_team_number: 1 };

function engine(overrides: Partial<CompetitiveEngine> = {}): CompetitiveEngine {
  return {
    completeMatch: () => Promise.resolve(RATED),
    reportMatch: () => Promise.reject(new Error("not used")),
    rollbackMatch: () => Promise.resolve(null),
    ...overrides,
  };
}

async function app(competitive: CompetitiveEngine | null, secret = SECRET) {
  return (await createTestApp({ env: secret ? { COMPETITIVE_INTERNAL_SECRET: secret } : {}, data: { competitive } }))
    .app;
}

test("the routes look like unknown paths without the right secret, or without an engine", async () => {
  let called = 0;
  const counting = engine({
    completeMatch: () => {
      called += 1;
      return Promise.resolve(RATED);
    },
  });
  const url = "/internal/competitive/matches/900/complete";
  for (const [label, server, headers] of [
    ["no secret configured", await app(counting, ""), AUTH],
    ["no header", await app(counting), {}],
    ["a wrong secret", await app(counting), { authorization: `Bearer ${SECRET}x` }],
    ["no engine (fixtures)", await app(null), AUTH],
  ] as const) {
    const response = await server.inject({ method: "POST", url, headers, payload: RESULT });
    assert.equal(response.statusCode, 404, label);
    assert.deepEqual(response.json(), { error: "Not found.", code: "NOT_FOUND" }, label);
  }
  assert.equal(called, 0);
});

test("a completed match answers futbot's season and changes, snake_case, never cached", async () => {
  const calls: unknown[] = [];
  const server = await app(
    engine({
      completeMatch: (id, result) => {
        calls.push([id, result]);
        return Promise.resolve(RATED);
      },
    }),
  );
  const response = await server.inject({
    method: "POST",
    url: "/internal/competitive/matches/900/complete",
    headers: AUTH,
    payload: { ...RESULT, season_id: 4 },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(calls, [
    [900, { winnerTeamNumber: 1, team1Score: 3, team2Score: 1, homeTeamNumber: 2, awayTeamNumber: 1, seasonId: 4 }],
  ]);
  assert.deepEqual(response.json(), {
    status: "rated",
    season_id: 4,
    season_name: "Chill Season 2026",
    match: { id: 900, game_id: 2, game_code: "SMS", mode: "1v1", match_number: 77 },
    changes: [
      {
        rated_match_id: 900,
        player_id: 11,
        discord_id: "195905866527014912",
        team_number: 1,
        outcome: "win",
        elo_before: 1000,
        elo_after: 1032.5,
        elo_delta: 32.5,
        rank_before: 7,
        rank_after: 8,
        placement_before: 5,
        placement_after: 5,
        placement_complete: true,
        placement_games_left: 0,
      },
    ],
  });
});

test("every outcome futbot must act on carries an engine code", async () => {
  const cases: [CompletionOutcome | Error, number, string][] = [
    [{ status: "not_found" }, 404, "MATCH_NOT_FOUND"],
    [{ status: "cancelled" }, 409, "MATCH_CANCELLED"],
    [{ status: "season_closed" }, 409, "SEASON_CLOSED"],
    [{ status: "not_ready" }, 409, "MATCH_NOT_READY"],
    [{ status: "season_mismatch" }, 409, "SEASON_MISMATCH"],
    [new CompetitiveLockBusyError("competitive-season-transition"), 503, "ENGINE_BUSY"],
    [Object.assign(new Error("Connection lost"), { code: "ESOCKET" }), 503, "DB_UNAVAILABLE"],
    [Object.assign(new Error("deadlock"), { number: 1205 }), 503, "DB_UNAVAILABLE"],
    [new Error("Partial CompetitiveRatingChange rows found"), 500, "ENGINE_ERROR"],
  ];
  for (const [outcome, status, code] of cases) {
    const server = await app(
      engine({
        completeMatch: () => (outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome)),
      }),
    );
    const response = await server.inject({
      method: "POST",
      url: "/internal/competitive/matches/900/complete",
      headers: AUTH,
      payload: RESULT,
    });
    assert.equal(response.statusCode, status, code);
    assert.equal(response.json<{ code: string }>().code, code);
  }
});

test("an incomplete result or a bad match id is refused before the engine is asked", async () => {
  const server = await app(engine({ completeMatch: () => Promise.reject(new Error("must not be called")) }));
  for (const [url, payload] of [
    ["/internal/competitive/matches/abc/complete", RESULT],
    ["/internal/competitive/matches/900/complete", { ...RESULT, winner_team_number: 3 }],
    ["/internal/competitive/matches/900/complete", { ...RESULT, team1_score: -1 }],
    ["/internal/competitive/matches/900/complete", { ...RESULT, home_team_number: 0 }],
  ] as const) {
    const response = await server.inject({ method: "POST", url, headers: AUTH, payload });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json<{ code: string }>().code, "BAD_REQUEST");
  }
});

const REPORT = {
  game_id: 2,
  mode: "1v1",
  team1: [{ discord_id: "195905866527014912", name: "GoldCobra" }],
  team2: [{ discord_id: "329703291980087296", name: "goldenpalazzo" }],
  team1_score: 3,
  team2_score: 2,
  channel_name: "tournament-results",
  channel_id: "1234567890123456789",
  guild_id: "268737069939949569",
  tournament: "Hot Friday #2",
  stage: "Final",
  set_uri: "",
};

test("a manual report answers its match and changes; refusals keep futbot's message", async () => {
  const reports: unknown[] = [];
  const server = await app(
    engine({
      reportMatch: (report) => {
        reports.push(report);
        return Promise.resolve({
          match: {
            id: 901,
            seasonId: 4,
            seasonName: "Chill Season 2026",
            gameId: 2,
            gameCode: "SMS",
            mode: "1v1",
            matchNumber: 78,
            seasonMatchNumber: 12,
            legacyMatchId: 4711,
            legacyMultiMatchId: null,
          },
          changes: [CHANGE],
        });
      },
    }),
  );
  const response = await server.inject({
    method: "POST",
    url: "/internal/competitive/reports",
    headers: AUTH,
    payload: REPORT,
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(reports, [
    {
      gameId: 2,
      mode: "1v1",
      team1: [{ discordId: "195905866527014912", name: "GoldCobra" }],
      team2: [{ discordId: "329703291980087296", name: "goldenpalazzo" }],
      team1Score: 3,
      team2Score: 2,
      channelName: "tournament-results",
      channelId: "1234567890123456789",
      guildId: "268737069939949569",
      tournament: "Hot Friday #2",
      stage: "Final",
      setUri: "",
    },
  ]);
  const body = response.json<{ match: Record<string, unknown>; changes: unknown[] }>();
  assert.deepEqual(body.match, {
    id: 901,
    game_id: 2,
    game_code: "SMS",
    mode: "1v1",
    match_number: 78,
    season_match_number: 12,
    legacy_match_id: 4711,
    legacy_multi_match_id: null,
  });
  assert.equal(body.changes.length, 1);

  for (const [error, status, message] of [
    [
      new ReportRefusedError("Draw reports are not supported for Competitive ELO."),
      422,
      "Draw reports are not supported for Competitive ELO.",
    ],
    [
      Object.assign(new Error("Player 1 does not exist in the database"), { number: 60000 }),
      422,
      "Player 1 does not exist in the database",
    ],
    [new CompetitiveLockBusyError("competitive-season-transition"), 503, null],
    [new Error("a bug"), 500, "The report could not be stored."],
  ] as const) {
    const refusing = await app(engine({ reportMatch: () => Promise.reject(error) }));
    const refused = await refusing.inject({
      method: "POST",
      url: "/internal/competitive/reports",
      headers: AUTH,
      payload: REPORT,
    });
    assert.equal(refused.statusCode, status, error.message);
    if (message) assert.equal(refused.json<{ error: string }>().error, message);
  }

  const invalid = await server.inject({
    method: "POST",
    url: "/internal/competitive/reports",
    headers: AUTH,
    payload: { ...REPORT, team1: [{ discord_id: "not-an-id", name: "x" }] },
  });
  assert.equal(invalid.statusCode, 400);
});

const SUMMARY: RollbackSummary = {
  status: "rolled_back",
  alreadyRolledBack: false,
  rollbackId: 31,
  seasonId: 4,
  gameId: 2,
  gameCode: "SMS",
  mode: "1v1",
  matchId: 900,
  matchCode: "abc",
  matchNumber: 77,
  threadId: "1500000000000000000",
  threadUrl: "https://discord.com/channels/1/2",
  reason: "Wrong winner",
  rolledBackByDiscordId: "195905866527014912",
  threadNoticeMessageId: null,
  threadFinalizeStatus: "pending",
  snapshotCount: 40,
  replayedMatchCount: 19,
  recalculatedChangeCount: 38,
  recalculatedRewardCount: 12,
  recalculatedAwardResultCount: 0,
  seasonCompleted: false,
  changes: [CHANGE],
  currentRatings: [
    {
      playerId: 11,
      discordId: "195905866527014912",
      playerName: "GoldCobra",
      teamNumber: 1,
      currentElo: 980,
      currentRankNumber: 7,
    },
  ],
  whrSync: {
    id: 5,
    ratedMatchId: 900,
    syncStatus: "rolled_back",
    legacyMatchId: 4711,
    legacyMultiMatchId: null,
    whrRunnerStatus: "pending_external_runner",
    lastError: null,
  },
  dbVerification: {
    verified: true,
    errors: [],
    matchId: 900,
    matchStatus: "rolled_back",
    rollbackId: 31,
    rollbackSnapshotCount: 40,
    currentChangeCount: 2,
    whrSyncId: 5,
    whrSyncStatus: "rolled_back",
  },
};

test("a rollback answers futbot's summary; a missing match, a refusal and a busy partition each have their code", async () => {
  const requests: unknown[] = [];
  const server = await app(
    engine({
      rollbackMatch: (request) => {
        requests.push(request);
        return Promise.resolve(SUMMARY);
      },
    }),
  );
  const payload = {
    game_id: 2,
    mode: "1v1",
    match_number: 77,
    reason: " Wrong winner ",
    rolled_back_by_discord_id: "195905866527014912",
  };
  const response = await server.inject({
    method: "POST",
    url: "/internal/competitive/rollbacks",
    headers: AUTH,
    payload,
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(requests, [
    { gameId: 2, mode: "1v1", matchNumber: 77, reason: "Wrong winner", rolledBackByDiscordId: "195905866527014912" },
  ]);
  const body = response.json<Record<string, unknown>>();
  assert.equal(body.rollback_id, 31);
  assert.equal(body.recalculated_change_count, 38);
  assert.deepEqual(body.current_ratings, [
    {
      player_id: 11,
      discord_id: "195905866527014912",
      player_name: "GoldCobra",
      team_number: 1,
      current_elo: 980,
      current_rank_number: 7,
    },
  ]);
  assert.deepEqual(body.whr_sync, {
    sync_status: "rolled_back",
    legacy_match_id: 4711,
    legacy_multi_match_id: null,
    last_error: null,
  });
  assert.equal((body.db_verification as { verified: boolean }).verified, true);

  for (const [rollback, status, code] of [
    [() => Promise.resolve(null), 404, "MATCH_NOT_FOUND"],
    [
      () =>
        Promise.reject(
          new RollbackRefusedError("Match SMS 1v1 #77 cannot be rolled back because its status is 'active'"),
        ),
      422,
      "ROLLBACK_REFUSED",
    ],
    [() => Promise.reject(new CompetitiveLockBusyError("competitive-rating-rebuild:4:2:1v1")), 503, "ENGINE_BUSY"],
  ] as const) {
    const other = await app(engine({ rollbackMatch: rollback }));
    const answer = await other.inject({
      method: "POST",
      url: "/internal/competitive/rollbacks",
      headers: AUTH,
      payload,
    });
    assert.equal(answer.statusCode, status, code);
    assert.equal(answer.json<{ code: string }>().code, code);
  }

  const short = await server.inject({
    method: "POST",
    url: "/internal/competitive/rollbacks",
    headers: AUTH,
    payload: { ...payload, reason: "no" },
  });
  assert.equal(short.statusCode, 400);
});
