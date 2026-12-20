import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeCountryCode as normalizeCountry } from "@ms/shared/countries";
import { isActivityActive, toActivityIso } from "../../lib/dates.ts";
import { normalizeDiscordId } from "../../lib/discord-id.ts";
import {
  buildAccolades,
  buildPlayerProfileFromRecordsets,
  buildRatings,
  buildSeasonAwards,
  buildSeasonRewardLevel,
  formatAccoladeTournamentName,
  formatSeasonAwardSeasonName,
  isWorldChampionTitle,
  stripEventWord,
} from "./mappers.ts";
import {
  SEASON_AWARD_DISPLAY_ORDER,
  SEASON_AWARD_GAME_ORDER,
  fetchPlayerListSource,
  fetchPlayerProfileRecordsets,
} from "./repository.ts";
import { seededCatalog } from "../titles/catalog.ts";
import { createFakeDatabase, type RecordedStatement } from "../../test-support/fake-database.ts";

const NOW = new Date("2026-05-29T12:00:00.000Z");

/** The profile batch of player 223 as the database receives it, in one round trip. */
async function readProfileBatch(): Promise<RecordedStatement> {
  const database = createFakeDatabase();
  await fetchPlayerProfileRecordsets(database, 223);
  assert.equal(database.statements.length, 1, "one round trip");
  const [batch] = database.statements;
  assert.ok(batch);
  return batch;
}

/** The statement of a batch that contains `marker` (no literal in these batches holds a semicolon). */
function statementWith(batch: string, marker: string): string {
  const statement = batch.split(";").find((part) => part.includes(marker));
  assert.ok(statement, marker);
  return statement;
}

test("player activity helpers normalize invalid values safely", () => {
  assert.equal(toActivityIso(""), null);
  assert.equal(toActivityIso("not a date"), null);
  assert.equal(isActivityActive("not a date", NOW, 90), false);
});

test("player country flags normalize UK subdivision aliases", () => {
  assert.equal(normalizeCountry("GB-WLS"), "gb-wls");
  assert.equal(normalizeCountry("England"), "gb-eng");
  assert.equal(normalizeCountry("UK"), "gb");
  assert.equal(normalizeCountry("CA"), "ca");
});

test("normalizeDiscordId supports raw IDs and mention formats", () => {
  assert.equal(normalizeDiscordId("709777875686916210"), "709777875686916210");
  assert.equal(normalizeDiscordId("<@709777875686916210>"), "709777875686916210");
  assert.equal(normalizeDiscordId("<@!709777875686916210>xshadow39"), "709777875686916210");
  assert.equal(normalizeDiscordId("not-a-discord-id"), "");
});

test("profile rating cards use Competitive ELO, sets and rank icons", () => {
  const ratings = buildRatings(
    {
      SmsElo: 2017,
      SmsMatchRecord: "155-24",
      SmsRating: 1641,
      SmsRecord: "259-159",
      SmsRank: "<:legacy:1>",
      BlRating2v2: 983,
      BlRecord2v2: "8-3",
    },
    [
      {
        GameType: 2,
        Mode: "1v1",
        Elo: 1756.6,
        RankNumber: 16,
        RankName: "Master I",
        MatchWins: 4,
        MatchLosses: 1,
      },
      {
        GameType: 3,
        Mode: "2v2",
        Elo: 1029.4,
        RankNumber: 8,
        RankName: "Gold II",
        MatchWins: 3,
        MatchLosses: 0,
      },
    ],
  );

  assert.equal(ratings.sms.rating, 1757);
  assert.equal(ratings.sms.sets, "4-1");
  assert.equal(ratings.sms.whr, 1641);
  assert.equal(ratings.sms.games, "259-159");
  assert.equal(ratings.sms.competitive_rank, "Master I");
  assert.equal(
    ratings.sms.rank_icon_url,
    "/assets/leaderboards/rankicons/6-master-I.png?v=20261204-platinum-turquoise",
  );
  assert.equal(ratings.sms.rank_emoji, "");
  assert.deepEqual(ratings.sms.season_reward_level, {
    order: 1,
    name: "Bronze",
    image_url: "/assets/players/rewardlevel/1-bronze.png?v=20261204-platinum-turquoise",
    current_wins: 0,
    required_wins: 5,
  });

  assert.equal(ratings.msbl2v2.rating, 1029);
  assert.equal(ratings.msbl2v2.sets, "3-0");
  assert.equal(ratings.msbl2v2.tst, 983);
  assert.equal(
    ratings.msbl2v2.rank_icon_url,
    "/assets/leaderboards/rankicons/3-gold-II.png?v=20261204-platinum-turquoise",
  );
  assert.deepEqual(ratings.msc, {});
});

test("profile rating cards attach per-game current season reward progress", () => {
  const ratings = buildRatings(
    {},
    [
      {
        GameType: 2,
        Mode: "1v1",
        Elo: 612,
        RankNumber: 4,
        RankName: "Silver I",
        MatchWins: 2,
        MatchLosses: 0,
      },
      {
        GameType: 3,
        Mode: "2v2",
        Elo: 701,
        RankNumber: 19,
        RankName: "Strikers Titan",
        MatchWins: 8,
        MatchLosses: 1,
      },
    ],
    [
      {
        GameId: 2,
        ModeCode: "1v1",
        HighestEarnedTierOrder: 1,
        CurrentTargetTierOrder: 2,
        CurrentTargetWins: 2,
        RequiredWins: 5,
      },
      {
        GameId: 3,
        ModeCode: "2v2",
        HighestEarnedTierOrder: 7,
        CurrentTargetTierOrder: null,
        CurrentTargetWins: 0,
        RequiredWins: 5,
      },
    ],
  );

  assert.deepEqual(ratings.sms.season_reward_level, {
    order: 2,
    name: "Silver",
    image_url: "/assets/players/rewardlevel/2-silver.png?v=20261204-platinum-turquoise",
    current_wins: 2,
    required_wins: 5,
  });
  assert.deepEqual(ratings.msbl2v2.season_reward_level, {
    order: 7,
    name: "Strikers Titan",
    image_url: "/assets/players/rewardlevel/7-strikerstitan-b.png?v=20261204-platinum-turquoise",
    current_wins: 5,
    required_wins: 5,
  });
});

test("profile rating cards show a just-completed tier at full until the next tier starts", () => {
  const ratings = buildRatings(
    {},
    [
      {
        GameType: 1,
        Mode: "1v1",
        Elo: 700,
        RankNumber: 3,
        RankName: "Bronze III",
        MatchWins: 10,
        MatchLosses: 0,
        PlacementPlayed: 10,
        PlacementComplete: true,
      },
      {
        GameType: 2,
        Mode: "1v1",
        Elo: 760,
        RankNumber: 4,
        RankName: "Silver I",
        MatchWins: 13,
        MatchLosses: 0,
        PlacementPlayed: 13,
        PlacementComplete: true,
      },
    ],
    [
      {
        GameId: 1,
        ModeCode: "1v1",
        HighestEarnedTierOrder: 1,
        CurrentTargetTierOrder: 2,
        CurrentTargetWins: 0,
        RequiredWins: 5,
      },
      {
        GameId: 2,
        ModeCode: "1v1",
        HighestEarnedTierOrder: 1,
        CurrentTargetTierOrder: 2,
        CurrentTargetWins: 3,
        RequiredWins: 5,
      },
    ],
  );

  assert.deepEqual(ratings.msc.season_reward_level, {
    order: 1,
    name: "Bronze",
    image_url: "/assets/players/rewardlevel/1-bronze.png?v=20261204-platinum-turquoise",
    current_wins: 5,
    required_wins: 5,
  });
  assert.deepEqual(ratings.sms.season_reward_level, {
    order: 2,
    name: "Silver",
    image_url: "/assets/players/rewardlevel/2-silver.png?v=20261204-platinum-turquoise",
    current_wins: 3,
    required_wins: 5,
  });
});

test("profile rating cards show the current bronze reward target after placements complete", () => {
  const ratings = buildRatings(
    {},
    [
      {
        GameType: 1,
        Mode: "1v1",
        Elo: 705,
        RankNumber: 3,
        RankName: "Bronze III",
        MatchWins: 5,
        MatchLosses: 0,
        PlacementPlayed: 5,
        PlacementComplete: true,
      },
      {
        GameType: 2,
        Mode: "1v1",
        Elo: 602,
        RankNumber: 1,
        RankName: "Bronze I",
        MatchWins: 0,
        MatchLosses: 5,
        PlacementPlayed: 5,
        PlacementComplete: true,
      },
    ],
    [
      {
        GameId: 1,
        ModeCode: "1v1",
        HighestEarnedTierOrder: 0,
        CurrentTargetTierOrder: 1,
        CurrentTargetWins: 0,
        RequiredWins: 5,
      },
    ],
  );

  assert.deepEqual(ratings.msc.season_reward_level, {
    order: 1,
    name: "Bronze",
    image_url: "/assets/players/rewardlevel/1-bronze.png?v=20261204-platinum-turquoise",
    current_wins: 0,
    required_wins: 5,
  });
  assert.deepEqual(ratings.sms.season_reward_level, {
    order: 1,
    name: "Bronze",
    image_url: "/assets/players/rewardlevel/1-bronze.png?v=20261204-platinum-turquoise",
    current_wins: 0,
    required_wins: 5,
  });
});

test("profile rating cards show an unranked icon for competitive rank zero", () => {
  const ratings = buildRatings(
    {
      BlRating: 2112,
      BlRecord: "454-117",
    },
    [
      {
        GameType: 3,
        Mode: "1v1",
        Elo: 500,
        RankNumber: 0,
        RankName: "Unranked",
        PlacementPlayed: 1,
        PlacementComplete: false,
        MatchWins: 1,
        MatchLosses: 0,
      },
    ],
  );

  assert.equal(ratings.msbl.rating, 500);
  assert.equal(ratings.msbl.rank_icon_url, "/assets/players/rewardlevel/0-unranked.png?v=20261204-platinum-turquoise");
  assert.equal(ratings.msbl.competitive_rank, "Unranked");
  assert.deepEqual(ratings.msbl.season_reward_level, {
    order: 0,
    name: "Unranked",
    image_url: "/assets/players/rewardlevel/0-unranked.png?v=20261204-platinum-turquoise",
    current_wins: 1,
    required_wins: 5,
  });
});

test("1v1 rating cards stay up for a legacy record without any rated match", () => {
  const ratings = buildRatings(
    {
      MscRating: 1563,
      MscRecord: "519-283",
    },
    [],
    [],
    [],
  );

  assert.equal(ratings.msc.rating, null);
  assert.equal(ratings.msc.sets, "0-0");
  assert.equal(ratings.msc.games, "519-283");
  assert.equal(ratings.msc.whr, 1563);
  assert.equal(ratings.msc.rank_icon_url, "");
  assert.equal(ratings.msc.competitive_rank_number, null);
  assert.deepEqual(ratings.msc.season_reward_level, {
    order: 0,
    name: "Unranked",
    image_url: "/assets/players/rewardlevel/0-unranked.png?v=20261204-platinum-turquoise",
    current_wins: 0,
    required_wins: 5,
  });
});

test("1v1 rating cards show the rating carried into a season before its first match", () => {
  const ratings = buildRatings(
    {
      BlRating: 1741,
      BlRecord: "888-211",
    },
    [
      {
        GameType: 3,
        Mode: "1v1",
        Elo: 889.2,
        RankNumber: 6,
        RankName: "Silver III",
        PlacementPlayed: 5,
        PlacementComplete: true,
        MatchWins: 0,
        MatchLosses: 0,
      },
    ],
    [],
    [{ GameType: 3, Mode: "1v1", TotalMatches: 24 }],
  );

  assert.equal(ratings.msbl.rating, 889);
  assert.equal(ratings.msbl.sets, "0-0");
  assert.equal(ratings.msbl.games, "888-211");
  assert.equal(ratings.msbl.competitive_rank, "Silver III");
  assert.equal(
    ratings.msbl.rank_icon_url,
    "/assets/leaderboards/rankicons/2-silver-III.png?v=20261204-platinum-turquoise",
  );
});

test("1v1 rating cards count rated matches from earlier seasons as history", () => {
  const carriedRow = {
    GameType: 2,
    Mode: "1v1",
    Elo: 600,
    RankNumber: 0,
    RankName: "Unranked",
    MatchWins: 0,
    MatchLosses: 0,
  };

  const withHistory = buildRatings({}, [carriedRow], [], [{ GameType: 2, Mode: "1v1", TotalMatches: 3 }]);
  assert.equal(withHistory.sms.rating, 600);
  assert.equal(withHistory.sms.sets, "0-0");

  const withoutHistory = buildRatings({}, [carriedRow], [], []);
  assert.deepEqual(withoutHistory.sms, {});
});

test("a game the player has never played gets no rating card", () => {
  const ratings = buildRatings(
    {
      SmsRecord: "0-0",
      SmsRating: 1000,
      MscRecord: null,
    },
    [],
    [],
    [{ GameType: 3, Mode: "1v1", TotalMatches: 0 }],
  );

  assert.deepEqual(ratings.sms, {});
  assert.deepEqual(ratings.msc, {});
  assert.deepEqual(ratings.msbl, {});
});

test("2v2 rating cards still need a rated match in the active season", () => {
  const ratings = buildRatings(
    {
      BlRating2v2: 983,
      BlRecord2v2: "8-3",
    },
    [
      {
        GameType: 3,
        Mode: "2v2",
        Elo: 1000,
        RankNumber: 7,
        RankName: "Gold I",
        MatchWins: 0,
        MatchLosses: 0,
      },
    ],
    [],
    [{ GameType: 3, Mode: "2v2", TotalMatches: 5 }],
  );

  assert.deepEqual(ratings.msbl2v2, {});
});

test("season reward level falls back to unranked and maps earned tiers", () => {
  assert.deepEqual(buildSeasonRewardLevel(null), {
    order: 0,
    name: "Unranked",
    image_url: "/assets/players/rewardlevel/0-unranked.png?v=20261204-platinum-turquoise",
  });
  assert.deepEqual(buildSeasonRewardLevel(7), {
    order: 7,
    name: "Strikers Titan",
    image_url: "/assets/players/rewardlevel/7-strikerstitan-b.png?v=20261204-platinum-turquoise",
  });
});

test("season reward level query reads highest earned progress from the active season", async () => {
  const sql = statementWith((await readProfileBatch()).text, "AS RewardLevelOrder");

  assert.match(sql, /CompetitiveSeasonRewardProgress/);
  assert.match(sql, /MAX\(ISNULL\(progress\.HighestEarnedTierOrder, 0\)\)/);
  assert.match(sql, /progress\.PlayerId = @playerId/);
  assert.match(sql, /season\.IsActive = 1/);
  assert.match(sql, /season\.LifecycleStatus = 'active'/);
});

test("profile batch query reads all profile data in one multi-recordset batch", async () => {
  const { text: sql, values } = await readProfileBatch();

  assert.deepEqual(values, [223], "the player id is the only parameter");
  assert.match(
    sql,
    /^\s*DECLARE @playerId INT = @p0;\s+DECLARE @playerIdText NVARCHAR\(20\) = CONVERT\(NVARCHAR\(20\), @playerId\);/,
  );
  assert.match(sql, /SELECT TOP 1\s+p\.ID AS player_id/s);
  assert.match(sql, /FROM dbo\.FriendCodes fc/);
  assert.match(
    sql,
    /FROM rocci121_toby\.CompetitivePlayerRating rating\s+INNER JOIN rocci121_toby\.CompetitiveSeason season ON season\.Id = rating\.SeasonId/,
  );
  assert.match(
    sql,
    /LEFT JOIN rocci121_toby\.CompetitiveRankThreshold threshold ON threshold\.RankNumber = rating\.RankNumber AND threshold\.IsActive = 1/,
  );
  assert.match(sql, /AND player\.HideStats = 0/);
  assert.doesNotMatch(sql, /CompetitiveLeaderboard/);
  assert.match(sql, /rating\.PlacementPlayed/);
  assert.match(sql, /rating\.PlacementComplete/);
  assert.match(sql, /SUM\(rating\.MatchWins \+ rating\.MatchLosses\) AS TotalMatches/);
  assert.match(
    sql,
    /GROUP BY rating\.GameId, rating\.ModeCode;\s+SELECT active\.TitleId AS title_id FROM dbo\.PlayerActiveTitle active WHERE active\.PlayerId = @playerId;\s+SELECT unlock\.TitleId AS title_id FROM dbo\.PlayerTitleUnlock unlock WHERE unlock\.PlayerId = @playerId;\s+SELECT test\.TitleId AS title_id FROM dbo\.PlayerTitleTestUnlock test WHERE test\.PlayerId = @playerId;\s+SELECT shame\.TitleId AS title_id, shame\.LockedUntilUtc AS locked_until,\s+CAST\(CASE WHEN shame\.LockedUntilUtc > SYSUTCDATETIME\(\) THEN 1 ELSE 0 END AS BIT\) AS locked\s+FROM dbo\.PlayerShameTitle shame WHERE shame\.PlayerId = @playerId;\s+SELECT total\.TotalXp AS total_xp\s+FROM dbo\.PlayerXp total\s[^;]*;\s*$/,
  );
  assert.match(sql, /CompetitiveSeasonRewardProgress/);
  assert.match(sql, /progress\.GameId/);
  assert.match(sql, /progress\.ModeCode/);
  assert.match(sql, /progress\.CurrentTargetTierOrder/);
  assert.match(sql, /progress\.CurrentTargetWins/);
  assert.match(sql, /FROM dbo\.Tournament t/);
  assert.match(sql, /CROSS APPLY \(VALUES/);
  assert.match(sql, /LEFT JOIN dbo\.PlayerStats ps ON ps\.Player = p\.ID AND ps\.GameType IN \(1, 2, 3\)/);
  assert.match(sql, /LIKE '%,' \+ @playerIdText \+ ',%'/);
  assert.doesNotMatch(sql, /ProfileZest/);
  assert.doesNotMatch(sql, /RankImage/);
  assert.doesNotMatch(sql, /LEFT JOIN Enumeration .*Rank/i);
  assert.doesNotMatch(sql, /GROUP BY Player/);
  assert.doesNotMatch(sql, /UNION ALL/);
});

test("profile batch recordsets map to the existing profile DTO shape", () => {
  const profile = buildPlayerProfileFromRecordsets([
    [
      {
        player_id: 223,
        name: "GoldCobra",
        country: "DE",
        id_start_gg: "goldcobra",
        club_id: 8,
        club_name: "Chaos Edge",
        club_tag: "CE",
        activity: new Date("2026-06-01T12:00:00.000Z"),
      },
    ],
    [
      { GameType: 3, LineSeq: 1, Code: "SW-0333-7404-4529" },
      // An MSC row (no longer kept, docs/adr/0023) is left out.
      { GameType: 1, LineSeq: 1, Code: "4859-3388-1672" },
    ],
    [
      {
        BlRating: 2112,
        BlRecord: "454-117",
      },
    ],
    [
      {
        GameType: 3,
        Mode: "1v1",
        Elo: 703.2,
        RankNumber: 3,
        RankName: "Bronze III",
        PlacementPlayed: 5,
        PlacementComplete: true,
        MatchWins: 6,
        MatchLosses: 0,
      },
    ],
    [{ RewardLevelOrder: 2 }],
    [
      {
        GameId: 3,
        ModeCode: "1v1",
        HighestEarnedTierOrder: 0,
        CurrentTargetTierOrder: 1,
        CurrentTargetWins: 2,
        RequiredWins: 5,
      },
    ],
    [
      {
        Name: "MSBL World Championship",
        Place: ":first_place: ",
        Game: "MSBL",
        TournamentStartDate: new Date("2026-05-15T00:00:00.000Z"),
      },
    ],
  ]);

  assert.equal(profile?.player.id, 223);
  assert.equal(profile.player.results_url, "https://start.gg/user/goldcobra/results");
  assert.deepEqual(profile.friend_codes, { switch: ["SW-0333-7404-4529"] });
  assert.equal(profile.ratings.msbl.rating, 703);
  assert.equal(profile.ratings.msbl.sets, "6-0");
  assert.equal(profile.ratings.msbl.whr, 2112);
  assert.equal(
    profile.ratings.msbl.rank_icon_url,
    "/assets/leaderboards/rankicons/1-bronze-III.png?v=20261204-platinum-turquoise",
  );
  assert.equal(profile.ratings.msbl.season_reward_level?.name, "Bronze");
  assert.equal(profile.ratings.msbl.season_reward_level.current_wins, 2);
  assert.equal(profile.ratings.msbl.season_reward_level.required_wins, 5);
  assert.equal(profile.season_reward_level.name, "Silver");
  assert.equal(profile.accolades[0]?.place_medal, "🥇");
});

test("profile batch recordsets pass the all-season rated history to the rating cards", () => {
  const profile = buildPlayerProfileFromRecordsets([
    [{ player_id: 64, name: "History Only" }],
    [],
    [{}],
    [],
    [],
    [],
    [],
    [],
    [{ GameType: 3, Mode: "1v1", TotalMatches: 4 }],
  ]);

  assert.equal(profile?.ratings.msbl.rating, null);
  assert.equal(profile.ratings.msbl.sets, "0-0");
  assert.equal(profile.ratings.msbl.games, "-");
  assert.deepEqual(profile.ratings.msc, {});
});

test("profile accolades mapper handles all placements and keeps newest first", () => {
  const accolades = buildAccolades([
    {
      Name: "Older Cup",
      Place: ":third_place: ",
      Game: "MSC",
      TournamentStartDate: new Date("2024-01-01T00:00:00.000Z"),
    },
    {
      Name: "Newer Cup",
      Place: ":second_place: ",
      Game: "SMS",
      TournamentStartDate: new Date("2025-01-01T00:00:00.000Z"),
    },
  ]);

  assert.equal(accolades[0]?.tournament_name, "Newer Cup");
  assert.equal(accolades[0].place_medal, "🥈");
  assert.equal(accolades[1]?.place_medal, "🥉");
});

test("only a gold medal at an MSL World Championship counts as a world champion title", () => {
  // Both halves of the rule matter.
  assert.equal(isWorldChampionTitle("🥇", "MSL 2025 World Championship"), true);
  assert.equal(isWorldChampionTitle("🥇", "MSL Season 1 World Championship"), true);

  // Runner-up and third place at the same event do not.
  assert.equal(isWorldChampionTitle("🥈", "MSL 2025 World Championship"), false);
  assert.equal(isWorldChampionTitle("🥉", "MSL 2025 World Championship"), false);

  // Winning any other MSL event does not - splits, live, challenger, amateur and consolation
  // events all stay plain. This is the line to move if the highlight is ever widened.
  assert.equal(isWorldChampionTitle("🥇", "MSL 2022 Summer Split"), false);
  assert.equal(isWorldChampionTitle("🥇", "MSL Season 1 Spring Split"), false);
  assert.equal(isWorldChampionTitle("🥇", "MSL 2025 Fall Split - Amateur Event"), false);

  // Case is irrelevant, and junk input must not throw.
  assert.equal(isWorldChampionTitle("🥇", "msl 2025 world championship"), true);
  assert.equal(isWorldChampionTitle("🥇", ""), false);
  assert.equal(isWorldChampionTitle("🥇", null), false);
  assert.equal(isWorldChampionTitle("🥇", undefined), false);
});

test("accolades carry the world champion flag through to the DTO", () => {
  const accolades = buildAccolades([
    {
      Name: "MSL 2025 World Championship",
      Place: ":first_place: ",
      Game: "MSBL",
      TournamentStartDate: new Date("2025-12-01T00:00:00.000Z"),
    },
    {
      Name: "MSL 2022 Summer Split",
      Place: ":first_place: ",
      Game: "MSC",
      TournamentStartDate: new Date("2022-06-06T00:00:00.000Z"),
    },
  ]);

  assert.equal(accolades[0]?.is_world_champion, true);
  assert.equal(accolades[1]?.is_world_champion, false);
  // Every gold is a winner; only the World Championship is also a world champion title.
  assert.equal(accolades[0].is_winner, true);
  assert.equal(accolades[1].is_winner, true);
  // The four pre-existing fields are untouched.
  assert.equal(accolades[0].place_medal, "🥇");
  // Gold at a World Championship reads as the title, not the bracket.
  assert.equal(accolades[0].tournament_name, "MSL 2025 World Champion");
  assert.equal(accolades[0].game_code, "MSBL");
  assert.equal(accolades[0].start_date, "2025-12-01");
});

test('strips the word "Event" from accolade names, wherever it sits', () => {
  // Trailing, which is where 108 of the 110 rows carry it.
  assert.equal(stripEventWord("MSL 2026 Spring Series - Live Event"), "MSL 2026 Spring Series - Live");
  assert.equal(stripEventWord("MSBL Double Trouble - Championship Event"), "MSBL Double Trouble - Championship");

  // Mid-name, which is where the other two carry it - no double space may survive.
  assert.equal(
    stripEventWord("MSL 2025 Spring Split - March Live Event Consolation"),
    "MSL 2025 Spring Split - March Live Consolation",
  );
  assert.equal(
    stripEventWord("MSL 2025 Summer Split - August Live Event - Consolation"),
    "MSL 2025 Summer Split - August Live - Consolation",
  );

  // A name that is nothing but a qualifier plus the word must not keep a dangling separator.
  assert.equal(stripEventWord("Some Cup - Event"), "Some Cup");

  // Names without the word are returned untouched, and junk must not throw.
  assert.equal(stripEventWord("MSL 2025 World Championship"), "MSL 2025 World Championship");
  assert.equal(stripEventWord(""), "");
  assert.equal(stripEventWord(null), "");
  assert.equal(stripEventWord(undefined), "");
});

test("a world champion is a champion, but only the winner is", () => {
  assert.equal(formatAccoladeTournamentName("MSL 2025 World Championship", true), "MSL 2025 World Champion");
  // Silver and bronze did not win it, so they keep the event name.
  assert.equal(formatAccoladeTournamentName("MSL 2025 World Championship", false), "MSL 2025 World Championship");
  // "Championship" that is not a world title is never rewritten - this one only loses "Event".
  assert.equal(
    formatAccoladeTournamentName("MSBL Double Trouble - Championship Event", false),
    "MSBL Double Trouble - Championship",
  );
});

test("accolade DTO applies both name rules and keeps the flags intact", () => {
  const accolades = buildAccolades([
    {
      Name: "MSL 2025 World Championship",
      Place: ":first_place: ",
      Game: "MSBL",
      TournamentStartDate: new Date("2025-12-01T00:00:00.000Z"),
    },
    {
      Name: "MSL 2025 World Championship",
      Place: ":second_place: ",
      Game: "MSBL",
      TournamentStartDate: new Date("2025-12-01T00:00:00.000Z"),
    },
    {
      Name: "MSL 2026 Spring Series - Live Event",
      Place: ":first_place: ",
      Game: "SMS",
      TournamentStartDate: new Date("2026-05-23T00:00:00.000Z"),
    },
  ]);

  const byName = accolades.map((row) => row.tournament_name);
  assert.ok(byName.includes("MSL 2025 World Champion"));
  assert.ok(byName.includes("MSL 2025 World Championship"));
  assert.ok(byName.includes("MSL 2026 Spring Series - Live"));

  // The flag still keys off the raw name, so the glow survives the rewrite.
  const champion = accolades.find((row) => row.tournament_name === "MSL 2025 World Champion");
  assert.equal(champion?.is_world_champion, true);
  assert.equal(champion.is_winner, true);
});

test("only first place counts as a tournament winner", () => {
  const accolades = buildAccolades([
    {
      Name: "Some Cup",
      Place: ":first_place: ",
      Game: "MSBL",
      TournamentStartDate: new Date("2025-01-03T00:00:00.000Z"),
    },
    {
      Name: "Some Cup",
      Place: ":second_place: ",
      Game: "MSC",
      TournamentStartDate: new Date("2025-01-02T00:00:00.000Z"),
    },
    {
      Name: "Some Cup",
      Place: ":third_place: ",
      Game: "SMS",
      TournamentStartDate: new Date("2025-01-01T00:00:00.000Z"),
    },
  ]);

  assert.deepEqual(
    accolades.map((row) => row.is_winner),
    [true, false, false],
  );
  // Winners are tinted per game on the frontend, so the game code has to survive intact.
  assert.deepEqual(
    accolades.map((row) => row.game_code),
    ["MSBL", "MSC", "SMS"],
  );
});

test("the player list reads every profile, the club tags and the games in one round trip, never the stored name", async () => {
  const database = createFakeDatabase(() => ({
    sets: [
      [{ player_id: 7, discord_id: "123456789012345678", country: "england", activity: null }],
      [{ tag: "KFC" }, { tag: "]IB[" }],
    ],
  }));
  const source = await fetchPlayerListSource(database);
  assert.equal(database.statements.length, 1);
  const batch = database.statements[0]?.text ?? "";
  // Every profile: who is listed is decided by the member list (server-names.ts), not by the database.
  assert.match(batch, /SELECT p\.ID AS player_id, p\.DiscordID AS discord_id, p\.Country AS country, p\.Activity/);
  assert.doesNotMatch(statementWith(batch, "dbo.Player p"), /\bWHERE\b|\bJOIN\b|p\.Name/);
  assert.match(statementWith(batch, "dbo.Club c"), /ClanTag/);
  // The games: every match path and the legacy records; the active season's only from its completed rated matches.
  for (const table of ["dbo.Match m", "dbo.MultiMatch mm", "dbo.PlayerStats ps", "rocci121_toby.RatedMatch m"]) {
    assert.ok(batch.includes(table), table);
  }
  assert.match(batch, /s\.IsActive = 1 AND s\.LifecycleStatus = 'active'/);
  assert.match(batch, /m\.Status = 'completed' AND m\.SeasonId = @season/);
  assert.deepEqual(database.statements[0]?.values, []);
  assert.deepEqual(source, {
    profiles: [{ player_id: 7, discord_id: "123456789012345678", country: "england", activity: null }],
    clubTags: ["KFC", "]IB["],
    games: [],
  });
});

test("buildSeasonAwards maps award rows and keeps the SQL ordering", () => {
  const awards = buildSeasonAwards([
    {
      SeasonName: "Burst Season 2026",
      Game: "msbl",
      ModeCode: "1v1",
      AwardCode: "TOP_10",
      AwardName: "Top 10",
      RankPosition: 3,
      MetricLabel: "865.57 ELO",
    },
    {
      SeasonName: "Burst Season 2026",
      Game: "MSC",
      ModeCode: "1v1",
      AwardCode: "IRON_PLAYER",
      AwardName: "Iron Player",
      RankPosition: 1,
      MetricLabel: "33 matches",
    },
  ]);

  assert.equal(awards.length, 2);
  assert.deepEqual(awards[0], {
    season_name: "Burst 2026",
    game_code: "MSBL",
    mode_code: "1v1",
    award_code: "TOP_10",
    award_name: "Top 10",
    rank_position: 3,
    metric_label: "865.57 ELO",
  });
  assert.equal(awards[1]?.game_code, "MSC");
  assert.equal(awards[1].award_name, "Iron Player");
});

test("buildSeasonAwards drops rows without a season or award name", () => {
  const awards = buildSeasonAwards([
    { SeasonName: "", AwardName: "Top 10" },
    { SeasonName: "Burst Season 2026", AwardName: "" },
    { SeasonName: "Burst Season 2026", AwardName: "Most Wins", Game: "SMS" },
  ]);

  assert.equal(awards.length, 1);
  assert.equal(awards[0]?.award_name, "Most Wins");
});

test("buildSeasonAwards tolerates a missing or non-array recordset", () => {
  assert.deepEqual(buildSeasonAwards(null), []);
  assert.deepEqual(buildSeasonAwards(undefined), []);
  assert.deepEqual(buildSeasonAwards("nope"), []);
});

test("season awards query selects award rows for the requested player", async () => {
  const sql = statementWith((await readProfileBatch()).text, "CompetitiveSeasonAwardResultPlayer");

  assert.match(sql, /CompetitiveSeasonAwardResult/);
  assert.match(sql, /CompetitiveSeasonAwardResultPlayer/);
  assert.match(sql, /resultPlayer\.PlayerId = @playerId/);
  // Doubles are withheld for now; the profile shows 1v1 awards only.
  assert.match(sql, /result\.ModeCode = '1v1'/);
  assert.match(sql, /ORDER BY season\.StartDateUtc DESC/);
});

test("season awards query orders awards by prestige, not by award code", async () => {
  const sql = statementWith((await readProfileBatch()).text, "CompetitiveSeasonAwardResultPlayer");

  // The old ordering sorted alphabetically by AwardCode, which put CLUTCH_PLAYER
  // above TOP_10. Ordering must come from SEASON_AWARD_DISPLAY_ORDER instead.
  assert.match(sql, /CASE result\.AwardCode WHEN 'TOP_10' THEN 0 /);
  assert.match(sql, /WHEN 'DUO_OF_THE_SEASON' THEN 8 /);
  assert.match(sql, /ELSE 9 END ASC/);

  // Newest season first, then MSBL -> MSC -> SMS, then 1v1 before 2v2.
  assert.match(sql, /ORDER BY season\.StartDateUtc DESC/);
  assert.match(sql, /CASE result\.GameId WHEN 3 THEN 0 WHEN 1 THEN 1 WHEN 2 THEN 2 ELSE 3 END ASC/);
  assert.match(sql, /result\.ModeCode ASC/);

  // TOP_10 keeps its 1..10 run: the rank is the statement's last sort key.
  assert.match(sql, /result\.RankPosition ASC$/);

  // GameId must never be sorted numerically again - that yields MSC, SMS, MSBL.
  assert.doesNotMatch(sql, /result\.GameId ASC/);
});

test("SEASON_AWARD_GAME_ORDER puts MSBL first, then MSC, then SMS", () => {
  // GameId 1 = MSC, 2 = SMS, 3 = MSBL - so the display order is deliberately not 1,2,3.
  assert.deepEqual(SEASON_AWARD_GAME_ORDER, [3, 1, 2]);
});

test("formatSeasonAwardSeasonName drops the standalone word Season", () => {
  assert.equal(formatSeasonAwardSeasonName("Burst Season 2026"), "Burst 2026");
  assert.equal(formatSeasonAwardSeasonName("Dusk Season 2026"), "Dusk 2026");
  assert.equal(formatSeasonAwardSeasonName("  Chill   Season   2026  "), "Chill 2026");

  // Names that do not carry the middle word are left alone.
  assert.equal(formatSeasonAwardSeasonName("Burst 2026"), "Burst 2026");
  assert.equal(formatSeasonAwardSeasonName("Season 2026"), "Season 2026");
  assert.equal(formatSeasonAwardSeasonName(""), "");
  assert.equal(formatSeasonAwardSeasonName(null), "");
});

test("SEASON_AWARD_DISPLAY_ORDER covers every award futbot writes, without duplicates", () => {
  // Profile display order - intentionally NOT futbot's SEASON_AWARD_DEFINITIONS order.
  // A drift here silently reorders every profile, so the list is pinned exactly.
  assert.deepEqual(SEASON_AWARD_DISPLAY_ORDER, [
    "TOP_10",
    "MOST_WINS",
    "SWEEP_SPECIALIST",
    "BIGGEST_UPSET",
    "CLUTCH_PLAYER",
    "COMEBACK_KING",
    "IRON_PLAYER",
    "MOST_ACTIVE",
    "DUO_OF_THE_SEASON",
  ]);
  assert.equal(new Set(SEASON_AWARD_DISPLAY_ORDER).size, SEASON_AWARD_DISPLAY_ORDER.length);
});

test("the selected title shows in FULL CAPS with its game while the player can still select it", () => {
  const catalog = seededCatalog();
  const id = (code: string): number => catalog.find((title) => title.code === code)?.id ?? 0;
  const sets = (
    selected: string,
    unlocked: readonly string[],
    tests: readonly string[] = [],
    playerId = 9,
  ): unknown[][] => {
    const recordsets: unknown[][] = Array.from({ length: 12 }, () => []);
    recordsets[0] = [{ player_id: playerId, name: "Someone" }];
    recordsets[9] = selected ? [{ title_id: id(selected) }] : [];
    recordsets[10] = unlocked.map((code) => ({ title_id: id(code) }));
    recordsets[11] = tests.map((code) => ({ title_id: id(code) }));
    return recordsets;
  };
  const shown = (...args: Parameters<typeof sets>) => {
    const player = buildPlayerProfileFromRecordsets(sets(...args), catalog)?.player;
    return { title: player?.title, title_style: player?.title_style, title_game_code: player?.title_game_code };
  };
  const both = ["tournament-winner-msc", "tournament-winner-green-msc"];
  assert.deepEqual(shown("tournament-winner-green-msc", both), {
    title: "TOURNAMENT WINNER",
    title_style: "tournament-x5",
    title_game_code: "MSC",
  });
  assert.deepEqual(shown("og-player", []), { title: "OG PLAYER", title_style: "free", title_game_code: "" });
  assert.deepEqual(shown("", both), { title: "", title_style: "", title_game_code: "" });
  assert.equal(shown("msl-3-time-world-champion-sms", []).title, "", "a title no longer unlocked is not shown");
  assert.equal(shown("tournament-winner-msc", both).title, "TOURNAMENT WINNER", "the plain one stays selectable");
  assert.equal(shown("tournament-winner", ["tournament-winner"]).title, "", "a retired title shows nothing");
  // A fixed title shows only for its player; a test unlock shows it for the tester.
  assert.equal(
    shown("wfc-66-0-daily-world-record", ["wfc-66-0-daily-world-record"], [], 223).title,
    "WFC 66-0 DAILY WORLD RECORD",
  );
  assert.equal(shown("wfc-66-0-daily-world-record", ["wfc-66-0-daily-world-record"], [], 17).title, "");
  assert.equal(
    shown("wfc-5012-daily-points-world-record", [], ["wfc-5012-daily-points-world-record"], 223).title,
    "WFC 5012 DAILY POINTS WORLD RECORD",
  );
  assert.equal(buildPlayerProfileFromRecordsets(sets("og-player", []))?.player.title, "", "no catalog, no title");
});

test("a selected XP title is the one the player's XP has reached; the XP itself never leaves (docs/adr/0024)", () => {
  const catalog = seededCatalog();
  const shown = (totalXp: string | null) => {
    const recordsets: unknown[][] = Array.from({ length: 14 }, () => []);
    recordsets[0] = [{ player_id: 9, name: "Someone" }];
    recordsets[9] = [{ title_id: catalog.find((title) => title.code === "xp-level-1")?.id }];
    recordsets[13] = totalXp === null ? [] : [{ total_xp: totalXp }];
    return buildPlayerProfileFromRecordsets(recordsets, catalog);
  };
  const titleOf = (totalXp: string | null) => {
    const player = shown(totalXp)?.player;
    return [player?.title, player?.title_style, player?.title_game_code];
  };
  assert.deepEqual(titleOf("460"), ["AMATEUR", "plain", ""]);
  assert.deepEqual(titleOf("83400"), ["STARTING LINEUP", "plain", ""]);
  assert.deepEqual(titleOf("2647650"), ["RECHARGED LEGEND", "plain", ""]);
  assert.deepEqual(titleOf(null), ["", "", ""]);
  assert.doesNotMatch(JSON.stringify(shown("83457")), /83457|level":100|xp_/i, "only the title shows");
});

test("a title of shame shows in place of the selected title, in its brown look (docs/adr/0021)", () => {
  const catalog = seededCatalog();
  const id = (code: string): number => catalog.find((title) => title.code === code)?.id ?? 0;
  const sets = (shame: string, locked: boolean): unknown[][] => {
    const recordsets: unknown[][] = Array.from({ length: 13 }, () => []);
    recordsets[0] = [{ player_id: 9, name: "Someone" }];
    recordsets[9] = [{ title_id: id("og-player") }];
    recordsets[12] = shame ? [{ title_id: id(shame), locked_until: new Date("2026-12-20T18:00:00Z"), locked }] : [];
    return recordsets;
  };
  const shown = (shame: string, locked = true) => {
    const player = buildPlayerProfileFromRecordsets(sets(shame, locked), catalog)?.player;
    return { title: player?.title, title_style: player?.title_style, title_game_code: player?.title_game_code };
  };
  const shame = { title: "CHEAP GOALS, CHEAP PLAYER", title_style: "shame", title_game_code: "" };
  assert.deepEqual(shown("cheap-goals-cheap-player"), shame);
  // After the deadline it still shows, until the player picks another title.
  assert.deepEqual(shown("cheap-goals-cheap-player", false), shame);
  assert.deepEqual(shown(""), { title: "OG PLAYER", title_style: "free", title_game_code: "" });
  // A row whose title is no title of shame never replaces the player's own.
  assert.equal(shown("legacy-legend").title, "OG PLAYER");
});
