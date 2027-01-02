import assert from "node:assert/strict";
import test from "node:test";
import {
  EINBIRNENBAUM,
  GIANT,
  GOLDCOBRA,
  GOLDENPALAZZO,
  MOTCHETE14,
  TITLE_CATALOG,
  TITLE_CATEGORIES,
  seededCatalog,
} from "./catalog.ts";
import { CURVE } from "../xp/curve.ts";
import { TITLE_GAMES } from "./games.ts";

test("the catalog holds the 63 titles of the title list, the 18 game variants of 2026-10-02 and the later ones", () => {
  const counts: Record<string, number> = {};
  for (const title of TITLE_CATALOG) counts[title.category] = (counts[title.category] ?? 0) + 1;
  assert.deepEqual(counts, {
    msl: 40,
    tournament: 10,
    "special-pre-2014": 5,
    "legacy-rank": 5,
    free: 30,
    developer: 1,
    "competitive-season": 3,
    shame: 6,
    xp: 21,
  });
  // The Free Titles of 2026-11-09 and 2027-01-02: for everyone, after the 23 of the list.
  assert.deepEqual(
    TITLE_CATALOG.filter((title) => title.category === "free" && title.sortOrder > 23).map((title) => [
      title.code,
      title.name,
      title.ruleKind,
      title.sortOrder,
    ]),
    [
      ["feeling-so-recharged", "FEELING SO RECHARGED", "everyone", 24],
      ["msc-is-so-back", "MSC IS SO BACK!", "everyone", 25],
      ["trouble-shooter", "TROUBLE SHOOTER", "everyone", 26],
      ["hardstuck", "HARDSTUCK", "everyone", 27],
      ["completely-washed", "COMPLETELY WASHED", "everyone", 28],
      ["free-player-title", "FREE PLAYER TITLE", "everyone", 29],
      ["please-go-easy-on-me", "PLEASE GO EASY ON ME", "everyone", 30],
    ],
  );
  // The champions of the Hot Series, HOT FRIDAY #1 of 2026-11-14 and HOT SATURDAY #2 of 2026-12-19: MSC titles after
  // the tournament titles of the list and their variants.
  assert.deepEqual(
    TITLE_CATALOG.filter((title) => title.category === "tournament" && title.sortOrder > 8).map((title) => [
      title.code,
      title.name,
      title.ruleKind,
      title.styleKey,
      title.gameCode,
      title.sortOrder,
    ]),
    [
      ["hot-friday-1-champion", "HOT FRIDAY #1 CHAMPION", "fixed-players", "hot-friday", "MSC", 9],
      ["hot-saturday-2-champion", "HOT SATURDAY #2 CHAMPION", "fixed-players", "hot-friday", "MSC", 10],
    ],
  );
  // FIRST EVER STRIKERS TITAN of 2026-12-06: one Competitive Season title per game, one SortOrder for all three.
  assert.deepEqual(
    TITLE_CATALOG.filter((title) => title.ruleKind === "first-titan").map((title) => [
      title.code,
      title.name,
      title.category,
      title.gameCode,
      title.sortOrder,
    ]),
    TITLE_GAMES.map((game) => [
      `first-ever-strikers-titan-${game.suffix}`,
      "FIRST EVER STRIKERS TITAN",
      "competitive-season",
      game.code,
      0,
    ]),
  );
  // The titles of shame of 2026-12-06, in the owner's order: without a game, so Recharged shows them too.
  assert.deepEqual(
    TITLE_CATALOG.filter((title) => title.category === "shame").map((title) => [
      title.code,
      title.name,
      title.ruleKind,
      title.sortOrder,
      title.gameCode,
    ]),
    [
      ["skill-not-found", "SKILL NOT FOUND", "shame", 1, undefined],
      ["low-skill-high-cheese", "LOW SKILL, HIGH CHEESE", "shame", 2, undefined],
      ["cheap-goals-cheap-player", "CHEAP GOALS, CHEAP PLAYER", "shame", 3, undefined],
      ["hall-of-shame-contender", "HALL OF SHAME CONTENDER", "shame", 4, undefined],
      ["respect-level-0", "RESPECT LEVEL: 0", "shame", 5, undefined],
      ["allergic-to-fair-play", "ALLERGIC TO FAIR PLAY", "shame", 6, undefined],
    ],
  );
  // The 18 game variants of 2026-10-02, the two Hot Series champions and the three FIRST EVER STRIKERS TITAN.
  assert.equal(TITLE_CATALOG.filter((title) => title.gameCode).length, 23);
  assert.deepEqual(
    TITLE_CATEGORIES.map((category) => category.code),
    ["special-pre-2014", "developer", "msl", "competitive-season", "tournament", "legacy-rank", "free", "shame", "xp"],
  );
  // The order of the list (owner, 2026-10-20: the developer titles right after the WFC titles); the titles of shame
  // are in no list.
  assert.deepEqual(
    TITLE_CATEGORIES.map((category) => category.sortOrder),
    [0, 1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.deepEqual(
    TITLE_CATEGORIES.filter((category) => category.isGlobal).map((category) => category.code),
    ["free"],
  );
});

test("the XP titles of 2026-12-20: level 1, then one every 50 levels, and the max level", () => {
  const titles = TITLE_CATALOG.filter((title) => title.category === "xp");
  assert.deepEqual(
    titles.map((title) => [title.exclusiveLevel, title.name]),
    [
      [1, "AMATEUR"],
      [50, "WARMED UP"],
      [100, "STARTING LINEUP"],
      [150, "TEAM PLAYER"],
      [200, "PLAYMAKER"],
      [250, "FENCE CRASHER"],
      [300, "CROWD FAVORITE"],
      [350, "STADIUM REGULAR"],
      [400, "KRITTER'S NIGHTMARE"],
      [450, "TEAM CAPTAIN"],
      [500, "HALF-TIME HERO"],
      [550, "FULLY CHARGED"],
      [600, "PITCH VETERAN"],
      [650, "SUDDEN DEATH ADDICT"],
      [700, "NEVER SUBBED OFF"],
      [750, "UNSTOPPABLE"],
      [800, "STADIUM ICON"],
      [850, "BORN TO STRIKE"],
      [900, "PITCH MENACE"],
      [950, "THE FINAL BLOW"],
      [999, "RECHARGED LEGEND"],
    ],
  );
  assert.equal(titles.at(-1)?.exclusiveLevel, CURVE.maxLevel, "the last title is the max level's");
});

test("every title is FULL CAPS with a unique code that fits the database", () => {
  const codes = new Set<string>();
  for (const title of TITLE_CATALOG) {
    assert.equal(title.name, title.name.toUpperCase(), title.code);
    assert.equal(title.name, title.name.trim(), title.code);
    assert.ok(title.name.length > 0 && title.name.length <= 60, title.code);
    assert.match(title.code, /^[a-z0-9-]{1,64}$/);
    assert.ok(!codes.has(title.code), `duplicate ${title.code}`);
    codes.add(title.code);
    assert.ok(
      TITLE_CATEGORIES.some((category) => category.code === title.category),
      title.code,
    );
  }
});

test("every rule has the parameters its kind needs", () => {
  for (const title of TITLE_CATALOG) {
    const params = title.ruleParams ?? {};
    switch (title.ruleKind) {
      case "everyone":
        assert.equal(title.category, "free", title.code);
        break;
      case "manual":
        assert.equal(title.ruleParams, undefined, title.code);
        break;
      case "shame":
        assert.equal(title.category, "shame", title.code);
        assert.equal(title.ruleParams, undefined, title.code);
        assert.equal(title.gameCode, undefined, title.code);
        break;
      case "fixed-players": {
        const players = params.players as { player_id: number; discord_id: string }[];
        assert.ok(Array.isArray(players) && players.length > 0, title.code);
        for (const player of players) {
          assert.ok(Number.isInteger(player.player_id) && /^\d{17,20}$/.test(player.discord_id), title.code);
        }
        break;
      }
      case "msl-event":
        assert.equal(title.category, "msl", title.code);
        assert.ok(Array.isArray(params.names), title.code);
        assert.equal(title.gameCode, undefined, title.code);
        break;
      case "world-championship-count":
        assert.ok(Number.isInteger(params.min) && Number(params.min) > 0, title.code);
        assert.equal(title.exclusiveLevel, params.min, title.code);
        break;
      case "side-tournament-count":
        assert.ok(Number.isInteger(params.min) && Number(params.min) > 0, title.code);
        assert.equal(title.exclusiveGroup, undefined, title.code);
        break;
      case "first-titan":
        assert.equal(title.category, "competitive-season", title.code);
        assert.equal(title.ruleParams, undefined, title.code);
        assert.ok(
          TITLE_GAMES.some((game) => game.code === title.gameCode),
          title.code,
        );
        break;
      case "legacy-rank":
        assert.ok([1, 2, 3, 4, 5].includes(Number(params.tier)), title.code);
        assert.equal(title.exclusiveGroup, "legacy-rank", title.code);
        assert.equal(title.gameCode, undefined, "legacy ranks stay without a game (owner, 2026-10-02)");
        break;
      case "xp-level":
        assert.equal(title.category, "xp", title.code);
        assert.equal(title.code, `xp-level-${String(title.exclusiveLevel)}`);
        assert.equal(title.exclusiveGroup, "xp-level", title.code);
        assert.equal(title.ruleParams, undefined, title.code);
        assert.equal(title.gameCode, undefined, title.code);
        assert.equal(title.styleKey, undefined, "grey like the Free Titles (owner, 2026-12-20)");
        break;
      default:
        assert.fail(`${title.code}: ${title.ruleKind}`);
    }
  }
});

test("every MSL event is a template; only the 2025 spring one waits for its tournament", () => {
  const templates = TITLE_CATALOG.filter((title) => title.ruleKind === "msl-event");
  assert.equal(templates.length, 24);
  assert.deepEqual(
    templates.filter((title) => !(title.ruleParams?.names as unknown[]).length).map((title) => title.code),
    ["msl-2025-spring-champion"],
  );
});

test("the titles without a game that counted wins are retired; their variants count per game", () => {
  assert.deepEqual(
    TITLE_CATALOG.filter((title) => title.isActive === false).map((title) => title.code),
    [
      "msl-5-time-world-champion",
      "msl-4-time-world-champion",
      "msl-3-time-world-champion",
      "msl-2-time-world-champion",
      "tournament-winner",
      "tournament-winner-green",
    ],
  );
  for (const game of TITLE_GAMES) {
    const of = (code: string) => TITLE_CATALOG.find((title) => title.code === `${code}-${game.suffix}`);
    for (const min of [2, 3, 4, 5]) {
      const title = of(`msl-${String(min)}-time-world-champion`);
      assert.equal(title?.name, `${String(min)}-TIME WORLD CHAMPION`);
      assert.equal(title.gameCode, game.code);
      assert.equal(title.exclusiveGroup, `msl-world-championships-${game.suffix}`);
    }
    const plain = of("tournament-winner");
    const green = of("tournament-winner-green");
    assert.deepEqual(
      [plain?.name, plain?.ruleParams, plain?.styleKey, plain?.gameCode],
      ["TOURNAMENT WINNER", { min: 1 }, undefined, game.code],
    );
    assert.deepEqual(
      [green?.name, green?.ruleParams, green?.styleKey, green?.gameCode],
      ["TOURNAMENT WINNER", { min: 5 }, "green", game.code],
    );
  }
});

test("four WFC titles belong to their record holders for good, RECHARGED DEV to its developers, the Hot Series champions to theirs", () => {
  const owners = Object.fromEntries(
    TITLE_CATALOG.filter((title) => title.ruleKind === "fixed-players").map((title) => [
      title.code,
      title.ruleParams?.players,
    ]),
  );
  assert.deepEqual(owners, {
    "wfc-200-0-season-world-record": [GOLDCOBRA],
    "wfc-66-0-daily-world-record": [GOLDCOBRA],
    "wfc-5012-daily-points-world-record": [GIANT],
    "wfc-final-daily-leader": [GOLDCOBRA],
    "recharged-dev": [GOLDCOBRA, GOLDENPALAZZO],
    "hot-friday-1-champion": [GOLDCOBRA, EINBIRNENBAUM],
    "hot-saturday-2-champion": [MOTCHETE14],
  });
  assert.deepEqual(GOLDCOBRA, { player_id: 223, discord_id: "195905866527014912" });
  assert.deepEqual(EINBIRNENBAUM, { player_id: 9, discord_id: "415217672104574977" });
  assert.deepEqual(MOTCHETE14, { player_id: 2099, discord_id: "689970307963944964" });
  assert.deepEqual(GIANT, { player_id: 17, discord_id: "110442894686453760" });
  assert.deepEqual(GOLDENPALAZZO, { player_id: 2441, discord_id: "330705166703525888" });
  const dev = TITLE_CATALOG.find((title) => title.code === "recharged-dev");
  assert.deepEqual([dev?.name, dev?.category, dev?.gameCode], ["RECHARGED DEV", "developer", undefined]);
});

test("the seeded catalog is the list as the database holds it", () => {
  const seeded = seededCatalog();
  assert.equal(seeded.length, TITLE_CATALOG.length);
  assert.deepEqual(
    seeded.map((title) => title.id),
    TITLE_CATALOG.map((_, index) => index + 1),
  );
  // The 63 titles of #66 keep their place; the game variants come after them.
  assert.equal(seeded.find((title) => title.code === "wins-without-a-goalie")?.id, 63);
  const champion = seeded.find((title) => title.code === "msl-2023-world-champion");
  assert.deepEqual(champion && JSON.parse(champion.ruleParams), { names: ["MSL 2023 World Championship"] });
  assert.equal(champion?.ruleKind, "msl-event");
  assert.equal(champion.categoryName, "MSL Titles");
  assert.equal(seeded.find((title) => title.code === "og-player")?.isGlobal, true);
  assert.equal(seeded.find((title) => title.code === "tournament-winner")?.isActive, false);
  assert.equal(seeded.find((title) => title.code === "tournament-winner-sms")?.gameCode, "SMS");
  assert.equal(seeded.find((title) => title.code === "og-player")?.gameCode, "");
});
