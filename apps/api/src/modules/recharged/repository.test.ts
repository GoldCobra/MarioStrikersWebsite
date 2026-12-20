import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "../../lib/logger.ts";
import { createFakeDatabase } from "../../test-support/fake-database.ts";
import { buildRatingBlock } from "../players/mappers.ts";
import type { CatalogTitle } from "../titles/availability.ts";
import { TITLE_CATEGORY } from "../titles/catalog.ts";
import { createSqlRechargedStore } from "./repository.ts";
import { toPlayerResponse, type MatchReport, type ShameTitleChange } from "./service.ts";

/** A statement's text on one line, as the assertions read it. */
const flat = (text = ""): string => text.replace(/\s+/g, " ").trim();

const ALICE = "195905866527014912";
const BOB = "329703291980087296";
const PLAYED_AT = new Date("2026-11-27T17:54:11.000Z");
const RATING = { guildId: "268737069939949569", now: () => Date.parse("2026-11-27T18:00:00Z"), log: silentLogger };
const RECEIVED_AT = new Date("2026-11-27T18:00:00.123Z");

const REPORT: MatchReport = {
  matchId: "wfc-000123",
  playedAt: PLAYED_AT,
  player1: { discordId: ALICE, score: 2, goals: null },
  player2: { discordId: BOB, score: 1, goals: null },
  forfeit: null,
  durationSeconds: null,
  ruleset: null,
};

const STORED_ROW = {
  id: 31,
  match_id: "wfc-000123",
  played_at: PLAYED_AT,
  player1_discord_id: ALICE,
  player1_score: 2,
  player1_goals: null,
  player2_discord_id: BOB,
  player2_score: 1,
  player2_goals: null,
  status: "pending",
  received_at: RECEIVED_AT,
  processed_at: null,
  reject_reason: null,
  rated_match_id: null,
};

const STORED = {
  ...REPORT,
  id: 31,
  status: "pending",
  receivedAt: RECEIVED_AT,
  processedAt: null,
  rejectReason: null,
  ratedMatchId: null,
};

function catalogTitle(id: number, name: string, overrides: Partial<CatalogTitle> = {}): CatalogTitle {
  return {
    id,
    code: `title-${id}`,
    name,
    category: TITLE_CATEGORY.free,
    categoryName: "Free Titles",
    categorySort: 6,
    isGlobal: false,
    sortOrder: 1,
    ruleKind: "manual",
    ruleParams: "",
    styleKey: "",
    exclusiveGroup: "",
    exclusiveLevel: 0,
    gameCode: "",
    isActive: true,
    ...overrides,
  };
}

/** A Free Title (every player has it) and an MSBL season title (only with an unlock). */
const FREE_TITLE = catalogTitle(272, "FEELING SO RECHARGED", { isGlobal: true });
const MSBL_SEASON_TITLE = catalogTitle(300, "BURST 2026 STRIKERS TITAN", {
  category: TITLE_CATEGORY.season,
  categoryName: "Competitive Season Titles",
  categorySort: 3,
  gameCode: "MSBL",
});
const titles = (): Promise<readonly CatalogTitle[]> => Promise.resolve([FREE_TITLE, MSBL_SEASON_TITLE]);

function duplicateKeyError(): Error {
  return Object.assign(
    new Error("Violation of UNIQUE KEY constraint 'UQ_ExternalMatchReport_Match'. Cannot insert duplicate key."),
    { number: 2627 },
  );
}

test("a player is read in one batch: the player, the season, the MSC 1v1 rating, rank 0 and the title", async () => {
  const db = createFakeDatabase(() => ({
    sets: [
      [{ player_id: 223, name: "GoldCobra", hide_stats: false }],
      [{ season_id: 3, season_name: "Dusk Season 2026", ends_at: new Date("2026-12-02T08:00:00.000Z") }],
      [
        {
          elo: 812.4567,
          rank_number: 5,
          rank_name: "Silver II",
          placement_played: 5,
          placement_complete: true,
          wins: 12,
          losses: 7,
          reward_earned: 1,
          reward_target: 2,
          reward_wins: 3,
          reward_required: 5,
        },
      ],
      [{ elo: 500, name: "Unranked" }],
      [{ title_id: 272 }],
      [],
      [],
    ],
  }));
  assert.deepEqual(await createSqlRechargedStore(db, titles, RATING).findPlayer(ALICE), {
    playerId: 223,
    name: "GoldCobra",
    hideStats: false,
    season: { id: 3, name: "Dusk Season 2026", endsAt: new Date("2026-12-02T08:00:00.000Z") },
    rating: {
      elo: 812.4567,
      rankNumber: 5,
      rankName: "Silver II",
      placementPlayed: 5,
      placementComplete: true,
      wins: 12,
      losses: 7,
      reward: { highestEarnedTierOrder: 1, currentTargetTierOrder: 2, currentTargetWins: 3, requiredWins: 5 },
    },
    unranked: { elo: 500, name: "Unranked" },
    title: FREE_TITLE,
    titleLockedUntil: null,
  });
  assert.equal(db.statements.length, 1);
  const [statement] = db.statements;
  assert.deepEqual(statement?.values, [ALICE]);
  const text = flat(statement.text);
  // One exact match: dbo.Player's unique index on DiscordID allows one profile per account (docs/adr/0017).
  assert.match(text, /DECLARE @playerId INT = \(SELECT ID FROM dbo\.Player WHERE DiscordID = @p0\);/);
  // Only HideStats = 0 shows statistics, as on the profile; anything else, NULL included, is hidden.
  assert.match(text, /CAST\(CASE WHEN p\.HideStats = 0 THEN 0 ELSE 1 END AS BIT\) AS hide_stats/);
  assert.match(text, /rating\.PlayerId = @playerId AND rating\.GameId = 1 AND rating\.ModeCode = '1v1'/);
  // The reward progress of the same season and player in MSC 1v1; a player in placement has none yet.
  assert.match(
    text,
    /LEFT JOIN rocci121_toby\.CompetitiveSeasonRewardProgress progress ON progress\.SeasonId = rating\.SeasonId AND progress\.PlayerId = rating\.PlayerId AND progress\.GameId = 1 AND progress\.ModeCode = '1v1'/,
  );
  assert.equal(text.match(/season\.IsActive = 1 AND season\.LifecycleStatus = 'active'/g)?.length, 2);
  assert.match(text, /WHERE threshold\.IsActive = 1 AND threshold\.RankNumber = 0;/);
  // The Recharged title, read as the profile reads its own (players/repository.ts PROFILE_TITLES): the title, the
  // unlocks, the test unlocks.
  assert.match(
    text,
    /SELECT recharged\.TitleId AS title_id FROM dbo\.PlayerRechargedTitle recharged WHERE recharged\.PlayerId = @playerId;/,
  );
  assert.doesNotMatch(text, /PlayerActiveTitle/, "the website's title is not Recharged's");
  assert.match(
    text,
    /SELECT unlock\.TitleId AS title_id FROM dbo\.PlayerTitleUnlock unlock WHERE unlock\.PlayerId = @playerId;/,
  );
  assert.match(
    text,
    /SELECT test\.TitleId AS title_id FROM dbo\.PlayerTitleTestUnlock test WHERE test\.PlayerId = @playerId; SELECT shame\.TitleId AS title_id, shame\.LockedUntilUtc AS locked_until, CAST\(CASE WHEN shame\.LockedUntilUtc > SYSUTCDATETIME\(\) THEN 1 ELSE 0 END AS BIT\) AS locked FROM dbo\.PlayerShameTitle shame WHERE shame\.PlayerId = @playerId; SELECT total\.TotalXp AS total_xp FROM dbo\.PlayerXp total [^;]*;$/,
  );
});

test("the same rows give the reward level the website's MSC card shows; in placement it is Unranked", async () => {
  const season = { season_id: 4, season_name: "Chill Season 2026", ends_at: null };
  const player = { player_id: 223, name: "GoldCobra", hide_stats: false };
  /** A player's rating and reward progress (null in placement), read by the Recharged store and by the website. */
  const levels = async (played: number, progress: { earned: number; target: number | null; wins: number } | null) => {
    const placed = played >= 5;
    const rating = {
      elo: 1100,
      rank_number: placed ? 8 : 0,
      rank_name: "",
      placement_played: Math.min(5, played),
      placement_complete: placed,
      wins: played,
      losses: 0,
      reward_earned: progress?.earned ?? null,
      reward_target: progress?.target ?? null,
      reward_wins: progress?.wins ?? null,
      reward_required: progress ? 5 : null,
    };
    const db = createFakeDatabase(() => ({ sets: [[player], [season], [rating], [], [], [], [], []] }));
    const record = await createSqlRechargedStore(db, titles, RATING).findPlayer(ALICE);
    assert.ok(record);
    const answer = toPlayerResponse(ALICE, record).player as { msc_1v1: { season_reward_level: unknown } };
    const card = buildRatingBlock({
      competitive: {
        Elo: rating.elo,
        RankNumber: rating.rank_number,
        PlacementPlayed: rating.placement_played,
        PlacementComplete: rating.placement_complete,
        MatchWins: rating.wins,
        MatchLosses: rating.losses,
      },
      rewardProgress: progress && {
        HighestEarnedTierOrder: progress.earned,
        CurrentTargetTierOrder: progress.target,
        CurrentTargetWins: progress.wins,
        RequiredWins: 5,
      },
      games: "",
      metricName: "whr",
      metricValue: null,
    }) as { season_reward_level: { order: number; name: string; current_wins: number; required_wins: number } };
    const { order, name, current_wins: wins, required_wins: required } = card.season_reward_level;
    return { recharged: answer.msc_1v1.season_reward_level, website: { number: order, name, wins, required } };
  };

  // Every step from Bronze without a win to Strikers Titan earned.
  for (let earned = 0; earned <= 7; earned += 1) {
    for (let wins = 0; wins < (earned === 7 ? 1 : 5); wins += 1) {
      const { recharged, website } = await levels(20, { earned, target: earned === 7 ? null : earned + 1, wins });
      assert.deepEqual(recharged, website, `${String(earned)} earned, ${String(wins)} wins`);
    }
  }
  assert.deepEqual((await levels(20, { earned: 5, target: 6, wins: 0 })).recharged, {
    number: 5,
    name: "Diamond",
    wins: 5,
    required: 5,
  });
  const placed = await levels(5, null);
  assert.deepEqual(placed.recharged, placed.website, "placed, before the first row: Bronze without a win");
  // In placement the website's card counts the matches; the API has them in `placement`.
  const placing = await levels(3, null);
  assert.deepEqual(placing.recharged, { number: 0, name: "Unranked", wins: 0, required: 5 });
  assert.deepEqual(placing.website, { number: 0, name: "Unranked", wins: 3, required: 5 });
});

test("the title is the Recharged one, while an unlock or a test unlock offers it", async () => {
  let catalogReads = 0;
  const countedTitles = (): Promise<readonly CatalogTitle[]> => {
    catalogReads += 1;
    return titles();
  };
  const playerSets = [
    [{ player_id: 223, name: "GoldCobra", hide_stats: false }],
    [],
    [],
    [{ elo: 500, name: "Unranked" }],
  ];
  const titleOf = async (selected: object[], unlocked: object[], tests: object[]) =>
    (
      await createSqlRechargedStore(
        createFakeDatabase(() => ({ sets: [...playerSets, selected, unlocked, tests] })),
        countedTitles,
        RATING,
      ).findPlayer(ALICE)
    )?.title;

  // Without a selected title the catalog is not read.
  assert.equal(await titleOf([], [{ title_id: 300 }], []), null);
  assert.equal(catalogReads, 0);
  // The store reads the title whatever its game; the service decides what Recharged shows (rechargedTitle).
  assert.deepEqual(await titleOf([{ title_id: 300 }], [{ title_id: 300 }], []), MSBL_SEASON_TITLE);
  assert.deepEqual(await titleOf([{ title_id: 300 }], [], [{ title_id: 300 }]), MSBL_SEASON_TITLE);
  // Selected, but no longer unlocked: none, as on the profile.
  assert.equal(await titleOf([{ title_id: 300 }], [], []), null);
  assert.equal(catalogReads, 3);
});

/** Two XP titles (docs/adr/0024): the player's XP gives them, without an unlock. */
const XP_TITLES = [
  [1, "AMATEUR"],
  [50, "WARMED UP"],
].map(([level, name]) =>
  catalogTitle(500 + Number(level), String(name), {
    code: `xp-level-${String(level)}`,
    category: TITLE_CATEGORY.xp,
    categoryName: "XP Titles",
    categorySort: 8,
    ruleKind: "xp-level",
    exclusiveGroup: "xp-level",
    exclusiveLevel: Number(level),
  }),
);

test("a player's XP gives their XP title in Recharged; a picked one moves up with it", async () => {
  const catalog = () => Promise.resolve([FREE_TITLE, ...XP_TITLES]);
  const [amateur, warmedUp] = XP_TITLES;
  const picked = [{ title_id: amateur?.id }];
  const shown = async (titleXp: object[]) =>
    (
      await createSqlRechargedStore(
        createFakeDatabase(() => ({
          sets: [[{ player_id: 223, name: "GoldCobra", hide_stats: false }], [], [], [], picked, [], [], [], titleXp],
        })),
        catalog,
        RATING,
      ).findPlayer(ALICE)
    )?.title;
  assert.equal(await shown([{ total_xp: "460" }]), amateur);
  assert.equal(await shown([{ total_xp: "33400" }]), warmedUp, "level 50");
  assert.equal(await shown([]), null, "no XP, no XP title");

  const choice = createFakeDatabase(() => ({
    sets: [[{ player_id: 223 }], picked, [], [], [], [{ total_xp: "33400" }]],
  }));
  assert.deepEqual(await createSqlRechargedStore(choice, catalog, RATING).findTitles(ALICE), {
    playerId: 223,
    titles: [warmedUp, FREE_TITLE],
    selected: warmedUp,
    lockedUntil: null,
  });

  // The pick: the title reached, also when an older list still names the one before; one still ahead is refused.
  const select = async (code: string) => {
    const db = createFakeDatabase(({ text }) =>
      text.includes("UPDLOCK")
        ? { sets: [[{ player_id: 223 }], picked, picked, [], [], [], [{ total_xp: "33400" }]] }
        : undefined,
    );
    const outcome = await createSqlRechargedStore(db, catalog, RATING).selectTitle(ALICE, code);
    return [outcome, db.statements[1]?.values[1]];
  };
  assert.deepEqual(await select("xp-level-50"), ["selected", warmedUp?.id]);
  assert.deepEqual(await select("xp-level-1"), ["selected", warmedUp?.id]);
  assert.deepEqual(await select("xp-level-100"), ["unavailable", undefined]);
});

/** An MSC title (Recharged shows it) and an MSC season title only an unlock gives. */
const MSC_TITLE = catalogTitle(281, "MSL 2026 SPRING CHAMPION", {
  code: "msl-2026-spring-champion-msc",
  category: TITLE_CATEGORY.msl,
  categoryName: "MSL Titles",
  categorySort: 2,
  gameCode: "MSC",
});
/** A title of shame (docs/adr/0021): moderators force it, nobody selects it. */
const SHAME_TITLE = catalogTitle(400, "RESPECT LEVEL: 0", {
  code: "respect-level-0",
  category: TITLE_CATEGORY.shame,
  categoryName: "Titles of Shame",
  categorySort: 7,
  ruleKind: "shame",
});
const pickTitles = (): Promise<readonly CatalogTitle[]> =>
  Promise.resolve([FREE_TITLE, MSBL_SEASON_TITLE, MSC_TITLE, SHAME_TITLE]);

test("the Recharged titles are read in one batch: the selectable ones Recharged shows, and its title", async () => {
  const db = createFakeDatabase(() => ({
    sets: [[{ player_id: 223 }], [{ title_id: 281 }], [{ title_id: 300 }, { title_id: 281 }], []],
  }));
  assert.deepEqual(await createSqlRechargedStore(db, pickTitles, RATING).findTitles(ALICE), {
    playerId: 223,
    titles: [MSC_TITLE, FREE_TITLE],
    selected: MSC_TITLE,
    lockedUntil: null,
  });
  assert.equal(db.statements.length, 1);
  assert.deepEqual(db.statements[0]?.values, [ALICE]);
  const text = flat(db.statements[0].text);
  assert.match(
    text,
    /^DECLARE @playerId INT = \(SELECT ID FROM dbo\.Player WHERE DiscordID = @p0\); SELECT @playerId AS player_id WHERE @playerId IS NOT NULL;/,
  );
  assert.match(text, /FROM dbo\.PlayerRechargedTitle recharged WHERE recharged\.PlayerId = @playerId;/);
  assert.match(text, /FROM dbo\.PlayerTitleUnlock unlock WHERE unlock\.PlayerId = @playerId;/);
  assert.match(text, /FROM dbo\.PlayerTitleTestUnlock test WHERE test\.PlayerId = @playerId; SELECT shame\.TitleId/);
  assert.match(
    text,
    /FROM dbo\.PlayerShameTitle shame WHERE shame\.PlayerId = @playerId; SELECT total\.TotalXp AS total_xp [^;]*;$/,
  );

  const unknown = createFakeDatabase(() => ({ sets: [[], [], [], []] }));
  assert.equal(await createSqlRechargedStore(unknown, pickTitles, RATING).findTitles(BOB), null);
});

/**
 * A pick's world: the first batch answers the player, the website's title, the Recharged one, the unlocks, the test
 * unlocks and a title of shame; the write batch is recorded.
 */
function pickDatabase(
  held: { website?: number; recharged?: number; player?: boolean; shame?: { locked: boolean } } = {},
) {
  const shame = held.shame
    ? [{ title_id: SHAME_TITLE.id, locked_until: new Date("2026-12-20T18:00:00Z"), locked: held.shame.locked }]
    : [];
  return createFakeDatabase(({ text }) =>
    text.includes("UPDLOCK")
      ? {
          sets: [
            held.player === false ? [] : [{ player_id: 223 }],
            held.website ? [{ title_id: held.website }] : [],
            held.recharged ? [{ title_id: held.recharged }] : [],
            [{ title_id: 281 }, { title_id: 300 }],
            [],
            shame,
          ],
        }
      : undefined,
  );
}

test("a pick locks the player, then both titles, and writes both and the log in one transaction", async () => {
  const db = pickDatabase({ website: 300, recharged: 281 });
  assert.equal(
    await createSqlRechargedStore(db, pickTitles, RATING).selectTitle(ALICE, "msl-2026-spring-champion-msc"),
    "selected",
  );
  assert.deepEqual(db.transactions, ["begin", "commit"], "the player's activity counts: no paused trigger");
  assert.equal(db.statements.length, 2);
  const [read, write] = db.statements;
  assert.deepEqual(read?.values, [ALICE]);
  const locked = flat(read.text);
  // The player's row first, as the profile editor's save locks it, so the two never deadlock.
  assert.match(
    locked,
    /^DECLARE @playerId INT = \(SELECT ID FROM dbo\.Player WHERE DiscordID = @p0\); SELECT p\.ID AS player_id FROM dbo\.Player p WITH \(UPDLOCK, HOLDLOCK\) WHERE p\.ID = @playerId; SELECT active\.TitleId AS title_id FROM dbo\.PlayerActiveTitle active WITH \(UPDLOCK, HOLDLOCK\) WHERE active\.PlayerId = @playerId; SELECT recharged\.TitleId AS title_id FROM dbo\.PlayerRechargedTitle recharged WITH \(UPDLOCK, HOLDLOCK\) WHERE recharged\.PlayerId = @playerId;/,
  );
  assert.equal(
    flat(write?.text),
    "DECLARE @playerId INT = @p0; DELETE FROM dbo.PlayerActiveTitle WHERE PlayerId = @playerId; DELETE FROM dbo.PlayerRechargedTitle WHERE PlayerId = @playerId; INSERT INTO dbo.PlayerActiveTitle (PlayerId, TitleId) VALUES (@playerId, @p1); INSERT INTO dbo.PlayerRechargedTitle (PlayerId, TitleId) VALUES (@playerId, @p2); INSERT INTO dbo.CommandLog (Command, Parameters) VALUES (@p3, @p4);",
  );
  assert.deepEqual(write?.values.slice(0, 4), [223, 281, 281, "RechargedTitleSelect"]);
  assert.deepEqual(JSON.parse(String(write.values[4])), {
    player_id: 223,
    discord_id: ALICE,
    source: "recharged",
    title: { from: "title-300", to: "msl-2026-spring-champion-msc" },
    recharged_title: { from: "msl-2026-spring-champion-msc", to: "msl-2026-spring-champion-msc" },
  });
});

test("none clears both titles; what both hold already, a title Recharged does not offer, or no player write nothing", async () => {
  const cleared = pickDatabase({ website: 300, recharged: 281 });
  assert.equal(await createSqlRechargedStore(cleared, pickTitles, RATING).selectTitle(ALICE, ""), "selected");
  const text = flat(cleared.statements[1]?.text);
  assert.match(
    text,
    /DELETE FROM dbo\.PlayerActiveTitle WHERE PlayerId = @playerId; DELETE FROM dbo\.PlayerRechargedTitle WHERE PlayerId = @playerId; INSERT INTO dbo\.CommandLog/,
  );
  assert.doesNotMatch(text, /INSERT INTO dbo\.Player(Active|Recharged)Title/);
  const log = JSON.parse(String(cleared.statements[1]?.values.at(-1))) as { title: unknown };
  assert.deepEqual(log.title, { from: "title-300", to: "" });

  const cases: [Parameters<typeof pickDatabase>[0], string, string][] = [
    [{ website: 281, recharged: 281 }, "msl-2026-spring-champion-msc", "unchanged"],
    [{}, "", "unchanged"],
    [{ website: 281, recharged: 281 }, "title-300", "unavailable"],
    [{}, "no-such-title", "unavailable"],
    [{ player: false }, "msl-2026-spring-champion-msc", "no-player"],
  ];
  for (const [held, code, outcome] of cases) {
    const db = pickDatabase(held);
    assert.equal(
      await createSqlRechargedStore(db, pickTitles, RATING).selectTitle(ALICE, code),
      outcome,
      `${code} ${outcome}`,
    );
    assert.equal(db.statements.length, 1, `${outcome}: only the read`);
    assert.deepEqual(db.transactions, ["begin", "commit"]);
  }
});

test("an unknown Discord account is null; without an active season there is no rating", async () => {
  const unknown = createFakeDatabase(() => ({ sets: [[], [], [], [{ elo: 500, name: "Unranked" }]] }));
  assert.equal(await createSqlRechargedStore(unknown, titles, RATING).findPlayer(BOB), null);

  const between = createFakeDatabase(() => ({
    sets: [[{ player_id: 7, name: "Hidden", hide_stats: true }], [], [], []],
  }));
  assert.deepEqual(await createSqlRechargedStore(between, titles, RATING).findPlayer(BOB), {
    playerId: 7,
    name: "Hidden",
    hideStats: true,
    season: null,
    rating: null,
    unranked: null,
    title: null,
    titleLockedUntil: null,
  });
});

test("the active ranks are read in order, with the active season in the same batch", async () => {
  const ranks = [
    { rank_number: 0, name: "Unranked", tier: "Unranked", min_elo: 500 },
    { rank_number: 1, name: "Bronze I", tier: "Bronze", min_elo: 500 },
  ];
  const db = createFakeDatabase(() => ({ sets: [ranks, [{ season_id: 4 }]] }));
  assert.deepEqual(await createSqlRechargedStore(db, titles, RATING).listRanks(), {
    ranks: [
      { rankNumber: 0, name: "Unranked", tier: "Unranked", minElo: 500 },
      { rankNumber: 1, name: "Bronze I", tier: "Bronze", minElo: 500 },
    ],
    seasonId: 4,
  });
  assert.equal(db.statements.length, 1);
  assert.match(
    flat(db.statements[0]?.text),
    /FROM rocci121_toby\.CompetitiveRankThreshold WHERE IsActive = 1 ORDER BY RankNumber; SELECT TOP 1 season\.Id AS season_id FROM rocci121_toby\.CompetitiveSeason season WHERE season\.IsActive = 1 AND season\.LifecycleStatus = 'active' ORDER BY season\.Id DESC;$/,
  );
  const between = createFakeDatabase(() => ({ sets: [ranks, []] }));
  assert.equal((await createSqlRechargedStore(between, titles, RATING).listRanks()).seasonId, null);
});

test("a report is stored in one locked batch and answered with the stored row", async () => {
  const db = createFakeDatabase(() => [{ created: true, ...STORED_ROW }]);
  assert.deepEqual(await createSqlRechargedStore(db, titles, RATING).saveReport(REPORT), {
    created: true,
    report: STORED,
  });
  assert.equal(db.statements.length, 1);
  const [statement] = db.statements;
  const text = flat(statement?.text);
  assert.match(text, /^BEGIN TRANSACTION;/);
  assert.match(
    text,
    /IF NOT EXISTS \( SELECT 1 FROM rocci121_toby\.ExternalMatchReport WITH \(UPDLOCK, HOLDLOCK\) WHERE Source = 'recharged' AND Environment = 'live' AND ExternalMatchId = @matchId \)/,
  );
  assert.match(
    text,
    /VALUES \('recharged', 'live', @matchId, 1, '1v1', @p1, @p2, @p3, @p4, @p5, @p6, @p7, 'pending', @p8, @p9, @p10\); SET @created = 1; END; COMMIT TRANSACTION;/,
  );
  assert.deepEqual(statement?.values, ["wfc-000123", ALICE, 2, null, BOB, 1, null, PLAYED_AT, null, null, null]);

  const repeated = createFakeDatabase(() => [{ created: false, ...STORED_ROW }]);
  assert.equal((await createSqlRechargedStore(repeated, titles, RATING).saveReport(REPORT)).created, false);
});

test("a parallel delivery that loses the race reads the stored report", async () => {
  let calls = 0;
  const db = createFakeDatabase(() => {
    calls += 1;
    if (calls === 1) throw duplicateKeyError();
    return [STORED_ROW];
  });
  assert.deepEqual(await createSqlRechargedStore(db, titles, RATING).saveReport(REPORT), {
    created: false,
    report: STORED,
  });
  assert.equal(db.statements.length, 2);
  assert.deepEqual(db.statements[1]?.values, ["wfc-000123"]);

  const vanished = createFakeDatabase((statement) => {
    if (statement.text.includes("BEGIN TRANSACTION")) throw duplicateKeyError();
    return [];
  });
  await assert.rejects(
    createSqlRechargedStore(vanished, titles, RATING).saveReport(REPORT),
    /UQ_ExternalMatchReport_Match/,
  );

  const failing = createFakeDatabase(() => {
    throw new Error("Connection is closed.");
  });
  await assert.rejects(createSqlRechargedStore(failing, titles, RATING).saveReport(REPORT), /Connection is closed/);
  assert.equal(failing.statements.length, 1);
});

test("a live report is found by its match id; a stored status the API never writes is an error", async () => {
  const db = createFakeDatabase(() => [{ ...STORED_ROW, status: "rated" }]);
  const found = await createSqlRechargedStore(db, titles, RATING).findReport("wfc-000123");
  assert.equal(found?.status, "rated");
  assert.equal(found.rejectReason, null);
  assert.deepEqual(db.statements[0]?.values, ["wfc-000123"]);
  assert.match(flat(db.statements[0].text), /RejectReason AS reject_reason/);
  assert.match(
    flat(db.statements[0].text),
    /WHERE Source = 'recharged' AND Environment = 'live' AND ExternalMatchId = @p0;$/,
  );

  assert.equal(
    await createSqlRechargedStore(
      createFakeDatabase(() => []),
      titles,
      RATING,
    ).findReport("x"),
    null,
  );
  for (const status of ["lost", "test"]) {
    const odd = createFakeDatabase(() => [{ ...STORED_ROW, status }]);
    await assert.rejects(
      createSqlRechargedStore(odd, titles, RATING).findReport("wfc-000123"),
      /unknown status/,
      status,
    );
  }
});

test("a report futbot rejected is read with its reason; a reason without a rejection is not passed on", async () => {
  const processedAt = new Date("2026-12-03T18:05:01.250Z");
  const rejected = createFakeDatabase(() => [
    { ...STORED_ROW, status: "rejected", processed_at: processedAt, reject_reason: "season_closed" },
  ]);
  assert.deepEqual(await createSqlRechargedStore(rejected, titles, RATING).findReport("wfc-000123"), {
    ...STORED,
    status: "rejected",
    processedAt,
    rejectReason: "season_closed",
  });

  const rated = createFakeDatabase(() => [
    { ...STORED_ROW, status: "rated", processed_at: processedAt, reject_reason: "season_closed", rated_match_id: 812 },
  ]);
  const ratedReport = await createSqlRechargedStore(rated, titles, RATING).findReport("wfc-000123");
  assert.equal(ratedReport?.rejectReason, null);
  assert.equal(ratedReport.ratedMatchId, 812);
  assert.match(flat(rated.statements[0]?.text ?? ""), /RatedMatchId AS rated_match_id/);
});

test("a rated report's standings: both players as GET /players reads them, with the completed match's changes by team", async () => {
  const db = createFakeDatabase((statement) => {
    if (statement.text.includes("CompetitiveRatingChange")) {
      return [
        { team_number: 2, elo_before: 512.5, elo_after: 462.5 },
        { team_number: 1, elo_before: 500, elo_after: 550.25 },
      ];
    }
    return [];
  });
  const report = { ...STORED, status: "rated" as const, ratedMatchId: 812 };
  const standings = await createSqlRechargedStore(db, titles, RATING).findStandings(report);

  assert.deepEqual(standings.player1.change, { eloBefore: 500, eloAfter: 550.25 });
  assert.deepEqual(standings.player2.change, { eloBefore: 512.5, eloAfter: 462.5 });
  assert.equal(standings.player1.discordId, ALICE);
  assert.equal(standings.player2.discordId, BOB);
  const changeQuery = db.statements.find((statement) => statement.text.includes("CompetitiveRatingChange"));
  assert.ok(changeQuery);
  assert.match(
    flat(changeQuery.text),
    /FROM rocci121_toby\.CompetitiveRatingChange crc INNER JOIN rocci121_toby\.RatedMatch rm ON rm\.Id = crc\.RatedMatchId AND rm\.Status = 'completed' WHERE crc\.RatedMatchId = @p0;$/,
  );
  assert.deepEqual(changeQuery.values, [812]);

  const unrated = createFakeDatabase(() => []);
  const none = await createSqlRechargedStore(unrated, titles, RATING).findStandings({
    ...STORED,
    status: "pending" as const,
    ratedMatchId: null,
  });
  assert.equal(none.player1.change, null);
  assert.equal(
    unrated.statements.some((statement) => statement.text.includes("CompetitiveRatingChange")),
    false,
  );
});

test("the pending reports are read oldest match first; rating goes to the competitive module", async () => {
  const db = createFakeDatabase(() => [{ id: 4 }, { id: 9 }]);
  assert.deepEqual(await createSqlRechargedStore(db, titles, RATING).pendingReportIds(), [4, 9]);
  assert.match(
    flat(db.statements[0]?.text),
    /FROM rocci121_toby\.ExternalMatchReport WHERE Status = 'pending' AND Source = 'recharged' AND Environment = 'live' ORDER BY PlayedAtUtc, Id;$/,
  );
  const rating = createFakeDatabase(() => ({ sets: [[{ lock_result: 0 }], []] }));
  assert.deepEqual(await createSqlRechargedStore(rating, titles, RATING).rateReport(4), { status: "closed" });
  assert.deepEqual(rating.transactions, ["begin", "commit"]);
});

test("goals are stored with the report and read back", async () => {
  const withGoals = {
    ...REPORT,
    player1: { ...REPORT.player1, score: 1, goals: 10 },
    player2: { ...REPORT.player2, score: 0, goals: 0 },
  };
  const db = createFakeDatabase(() => [
    { created: true, ...STORED_ROW, player1_score: 1, player1_goals: 10, player2_score: 0, player2_goals: 0 },
  ]);
  const saved = await createSqlRechargedStore(db, titles, RATING).saveReport(withGoals);
  assert.deepEqual([saved.report.player1.goals, saved.report.player2.goals], [10, 0]);
  assert.deepEqual(db.statements[0]?.values, ["wfc-000123", ALICE, 1, 10, BOB, 0, 0, PLAYED_AT, null, null, null]);
  assert.match(flat(db.statements[0].text), /Player1Goals AS player1_goals/);
});

test("a forfeit, the duration and the ruleset are stored with the report and read back (docs/adr/0022)", async () => {
  const forfeited: MatchReport = {
    ...REPORT,
    player1: { ...REPORT.player1, score: 1, goals: 3 },
    player2: { ...REPORT.player2, score: 0, goals: 5 },
    forfeit: 2,
    durationSeconds: 312,
    ruleset: "ranked-ft10-bo1",
  };
  const db = createFakeDatabase(() => [
    { created: true, ...STORED_ROW, forfeit_team: 2, duration_seconds: 312, ruleset: "ranked-ft10-bo1" },
  ]);
  const saved = await createSqlRechargedStore(db, titles, RATING).saveReport(forfeited);
  assert.deepEqual(
    [saved.report.forfeit, saved.report.durationSeconds, saved.report.ruleset],
    [2, 312, "ranked-ft10-bo1"],
  );
  assert.deepEqual(db.statements[0]?.values.slice(8), [2, 312, "ranked-ft10-bo1"]);
  assert.match(flat(db.statements[0].text), /ForfeitTeam AS forfeit_team, DurationSeconds AS duration_seconds/);
});

// Titles of shame (docs/adr/0021) ---------------------------------------------------------------------------------

const LOCKED_UNTIL = new Date("2026-12-20T18:00:00Z");
const MODERATOR = "300000000000000777";

test("a title of shame shows in place of the Recharged title, with the deadline while it is ahead", async () => {
  const playerSets = [
    [{ player_id: 223, name: "GoldCobra", hide_stats: false }],
    [],
    [],
    [{ elo: 500, name: "Unranked" }],
    [{ title_id: 272 }],
    [],
    [],
  ];
  const read = async (locked: boolean) =>
    createSqlRechargedStore(
      createFakeDatabase(() => ({
        sets: [...playerSets, [{ title_id: SHAME_TITLE.id, locked_until: LOCKED_UNTIL, locked }]],
      })),
      pickTitles,
      RATING,
    ).findPlayer(ALICE);
  const locked = await read(true);
  assert.deepEqual([locked?.title, locked?.titleLockedUntil], [SHAME_TITLE, LOCKED_UNTIL]);
  // After the deadline it still shows, until the player picks another title; nothing is locked any more.
  const free = await read(false);
  assert.deepEqual([free?.title, free?.titleLockedUntil], [SHAME_TITLE, null]);

  const titlesDb = createFakeDatabase(() => ({
    sets: [
      [{ player_id: 223 }],
      [{ title_id: 281 }],
      [{ title_id: 281 }],
      [],
      [{ title_id: SHAME_TITLE.id, locked_until: LOCKED_UNTIL, locked: true }],
    ],
  }));
  assert.deepEqual(await createSqlRechargedStore(titlesDb, pickTitles, RATING).findTitles(ALICE), {
    playerId: 223,
    titles: [MSC_TITLE, FREE_TITLE],
    selected: SHAME_TITLE,
    lockedUntil: LOCKED_UNTIL,
  });
});

test("a pick waits for a locked title of shame; after its deadline any pick ends it", async () => {
  const locked = pickDatabase({ website: 281, recharged: 281, shame: { locked: true } });
  const store = createSqlRechargedStore(locked, pickTitles, RATING);
  assert.equal(await store.selectTitle(ALICE, "title-272"), "locked");
  assert.equal(locked.statements.length, 1, "only the read");
  assert.match(
    flat(locked.statements[0]?.text),
    /FROM dbo\.PlayerShameTitle shame WITH \(UPDLOCK, HOLDLOCK\) WHERE shame\.PlayerId = @playerId; SELECT total\.TotalXp AS total_xp [^;]*;$/,
  );

  // The pick both hold already ends a title of shame whose deadline has passed.
  const ended = pickDatabase({ website: 281, recharged: 281, shame: { locked: false } });
  assert.equal(
    await createSqlRechargedStore(ended, pickTitles, RATING).selectTitle(ALICE, "msl-2026-spring-champion-msc"),
    "selected",
  );
  const write = ended.statements[1];
  assert.match(
    flat(write?.text),
    /DELETE FROM dbo\.PlayerRechargedTitle WHERE PlayerId = @playerId; DELETE FROM dbo\.PlayerShameTitle WHERE PlayerId = @playerId; INSERT INTO dbo\.PlayerActiveTitle/,
  );
  const log = JSON.parse(String(write?.values.at(-1))) as { shame_title_ended?: unknown };
  assert.equal(log.shame_title_ended, "respect-level-0");
  // Without a title of shame the log has no such entry.
  const plain = pickDatabase({ website: 300, recharged: 281 });
  await createSqlRechargedStore(plain, pickTitles, RATING).selectTitle(ALICE, "msl-2026-spring-champion-msc");
  assert.doesNotMatch(flat(plain.statements[1]?.text), /PlayerShameTitle/);
  assert.ok(!("shame_title_ended" in (JSON.parse(String(plain.statements[1]?.values.at(-1))) as object)));
});

/** A moderator's world: the first batch answers the player and their title of shame now; the write is recorded. */
function shameDatabase(held: { player?: boolean; shame?: { titleId: number; reason: string | null } } = {}) {
  return createFakeDatabase(({ text }) =>
    text.includes("UPDLOCK")
      ? {
          sets: [
            held.player === false ? [] : [{ player_id: 223 }],
            held.shame ? [{ title_id: held.shame.titleId, locked_until: LOCKED_UNTIL, reason: held.shame.reason }] : [],
          ],
        }
      : undefined,
  );
}

const SET_SHAME: ShameTitleChange = {
  code: "respect-level-0",
  lockedUntil: LOCKED_UNTIL,
  moderatorDiscordId: MODERATOR,
  reason: "Boo deke goals",
};

test("a moderator sets a title of shame in one transaction: the player first, then the row, and the log", async () => {
  const db = shameDatabase();
  assert.equal(await createSqlRechargedStore(db, pickTitles, RATING).setShameTitle(ALICE, SET_SHAME), "set");
  assert.deepEqual(db.transactions, ["begin", "commit"]);
  const [read, write] = db.statements;
  assert.deepEqual(read?.values, [ALICE]);
  assert.match(
    flat(read.text),
    /^DECLARE @playerId INT = \(SELECT ID FROM dbo\.Player WHERE DiscordID = @p0\); SELECT p\.ID AS player_id FROM dbo\.Player p WITH \(UPDLOCK, HOLDLOCK\) WHERE p\.ID = @playerId; SELECT shame\.TitleId AS title_id, shame\.LockedUntilUtc AS locked_until, shame\.Reason AS reason FROM dbo\.PlayerShameTitle shame WITH \(UPDLOCK, HOLDLOCK\) WHERE shame\.PlayerId = @playerId;$/,
  );
  assert.equal(
    flat(write?.text),
    "DECLARE @playerId INT = @p0; DELETE FROM dbo.PlayerShameTitle WHERE PlayerId = @playerId; INSERT INTO dbo.PlayerShameTitle (PlayerId, TitleId, LockedUntilUtc, Reason, ModeratorDiscordId) VALUES (@playerId, @p1, @p2, @p3, @p4); INSERT INTO dbo.CommandLog (Command, Parameters) VALUES (@p5, @p6);",
  );
  assert.deepEqual(write?.values.slice(0, 6), [
    223,
    SHAME_TITLE.id,
    LOCKED_UNTIL,
    "Boo deke goals",
    MODERATOR,
    "RechargedShameTitle",
  ]);
  assert.deepEqual(JSON.parse(String(write.values[6])), {
    player_id: 223,
    discord_id: ALICE,
    moderator_discord_id: MODERATOR,
    action: "set",
    title: { from: "", to: "respect-level-0" },
    locked_until: { from: null, to: "2026-12-20T18:00:00.000Z" },
    reason: "Boo deke goals",
  });
});

test("the same title of shame again, a code that is none, or no player write nothing; lifting deletes it", async () => {
  const held = { titleId: SHAME_TITLE.id, reason: "Boo deke goals" };
  const cases: [Parameters<typeof shameDatabase>[0], ShameTitleChange, string][] = [
    [{ shame: held }, SET_SHAME, "unchanged"],
    [{}, { ...SET_SHAME, code: "msl-2026-spring-champion-msc" }, "unavailable"],
    [{ player: false }, SET_SHAME, "no-player"],
    [{}, { ...SET_SHAME, code: "", lockedUntil: null }, "unchanged"],
  ];
  for (const [state, change, outcome] of cases) {
    const db = shameDatabase(state);
    assert.equal(await createSqlRechargedStore(db, pickTitles, RATING).setShameTitle(ALICE, change), outcome);
    assert.equal(db.statements.length, 1, `${outcome}: only the read`);
  }

  // A new reason or deadline replaces the row.
  const moved = shameDatabase({ shame: held });
  const later = new Date("2026-12-27T18:00:00Z");
  assert.equal(
    await createSqlRechargedStore(moved, pickTitles, RATING).setShameTitle(ALICE, { ...SET_SHAME, lockedUntil: later }),
    "set",
  );
  const movedLog = JSON.parse(String(moved.statements[1]?.values.at(-1))) as { locked_until: unknown };
  assert.deepEqual(movedLog.locked_until, { from: "2026-12-20T18:00:00.000Z", to: "2026-12-27T18:00:00.000Z" });

  const lifted = shameDatabase({ shame: held });
  const lift = { code: "", lockedUntil: null, moderatorDiscordId: MODERATOR, reason: null };
  assert.equal(await createSqlRechargedStore(lifted, pickTitles, RATING).setShameTitle(ALICE, lift), "lifted");
  const write = lifted.statements[1];
  assert.equal(
    flat(write?.text),
    "DECLARE @playerId INT = @p0; DELETE FROM dbo.PlayerShameTitle WHERE PlayerId = @playerId; INSERT INTO dbo.CommandLog (Command, Parameters) VALUES (@p1, @p2);",
  );
  const log = JSON.parse(String(write?.values[2])) as { action: unknown; title: unknown };
  assert.deepEqual([log.action, log.title], ["lifted", { from: "respect-level-0", to: "" }]);
});

test("the moderation's list: the titles of shame and every player who shows one", async () => {
  const assignedAt = new Date("2026-12-06T12:00:00.000Z");
  const row = {
    discord_id: BOB,
    player_id: 2600,
    name: "Someone",
    title_id: SHAME_TITLE.id,
    locked_until: LOCKED_UNTIL,
    locked: true,
    reason: null,
    moderator_discord_id: MODERATOR,
    assigned_at: assignedAt,
  };
  const db = createFakeDatabase(() => [row, { ...row, player_id: 2601, title_id: 281 }]);
  assert.deepEqual(await createSqlRechargedStore(db, pickTitles, RATING).listShameTitles(), {
    titles: [SHAME_TITLE],
    players: [
      {
        discordId: BOB,
        playerId: 2600,
        name: "Someone",
        title: SHAME_TITLE,
        lockedUntil: LOCKED_UNTIL,
        locked: true,
        reason: null,
        moderatorDiscordId: MODERATOR,
        assignedAt,
      },
    ],
  });
  assert.match(flat(db.statements[0]?.text), /ORDER BY shame\.AssignedAtUtc DESC, shame\.PlayerId;$/);
});
