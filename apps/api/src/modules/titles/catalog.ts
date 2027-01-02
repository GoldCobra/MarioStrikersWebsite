// The player titles of the owner's title list (ms-titles.xlsx, October 2026): the categories and every
// title with its stable code and the rule that awards it. `npm run ops:player-titles` writes the ones the
// database does not have yet; from then on dbo.PlayerTitle is the source, so a title can be added there
// without a release (docs/adr/0008-player-titles.md). A code never changes once it is in the database.
//
// Since 2026-10-02 (docs/adr/0009-per-game-titles-and-test-unlocks.md) MSL, tournament and season titles
// belong to one game (GameCode, games.ts): N-TIME WORLD CHAMPION and TOURNAMENT WINNER have a fixed variant
// per game, an MSL event is a template whose game variants the sync creates from the tournaments. The
// titles they replaced stay in the list, retired, because their codes are in the database.

import type { CatalogTitle } from "./availability.ts";
import { TITLE_GAMES, type TitleGame, type TitleGameCode } from "./games.ts";

/** The codes of the categories, as the title order (availability.ts) and the season titles use them. */
export const TITLE_CATEGORY = {
  special: "special-pre-2014",
  developer: "developer",
  msl: "msl",
  season: "competitive-season",
  tournament: "tournament",
  legacy: "legacy-rank",
  free: "free",
  shame: "shame",
  xp: "xp",
} as const;

/** How a title is awarded; rules.ts describes each kind and its parameters. */
export type TitleRuleKind =
  | "everyone"
  | "manual"
  | "fixed-players"
  | "season-titan"
  | "first-titan"
  | "shame"
  | "msl-event"
  | "tournament-name"
  | "world-championship-count"
  | "side-tournament-count"
  | "legacy-rank"
  | "xp-level";

/** An MSL event title: a template that no player selects; the sync creates and awards its game variants. */
export const TEMPLATE_RULE_KIND = "msl-event";

/**
 * A title of shame: never awarded and never offered; only moderators force it on a player, for a time
 * (dbo.PlayerShameTitle, docs/adr/0021).
 */
export const SHAME_RULE_KIND = "shame";

/**
 * An XP title (docs/adr/0024): nothing awards it. A player is offered the highest one their XP level in Recharged
 * (modules/xp/) reaches; ExclusiveLevel is the level it starts at.
 */
export const XP_RULE_KIND = "xp-level";

/** The code of an XP title: it names the level the title starts at. */
export const xpTitleCode = (level: number): string => `xp-level-${String(level)}`;

/** The owners of the fixed WFC titles (owner, 2026-10-02): the player and the Discord account it must have. */
export const GOLDCOBRA = { player_id: 223, discord_id: "195905866527014912" } as const;
export const GIANT = { player_id: 17, discord_id: "110442894686453760" } as const;
/** Developers of MSC Recharged with a player (owner, 2026-10-20); Anosch follows once he has one. */
export const GOLDENPALAZZO = { player_id: 2441, discord_id: "330705166703525888" } as const;
/** HOT FRIDAY #1 CHAMPION goes to him and to the owner (owner, 2026-11-14). */
export const EINBIRNENBAUM = { player_id: 9, discord_id: "415217672104574977" } as const;
/** HOT SATURDAY #2 CHAMPION, the Recharged Ranked Rush of 2026-12-19 (owner). */
export const MOTCHETE14 = { player_id: 2099, discord_id: "689970307963944964" } as const;

export interface TitleCategoryDefinition {
  readonly code: string;
  readonly name: string;
  /** Who can have its titles, as the title list says. */
  readonly availability: string;
  /** Every player has every title of the category, without unlock rows. */
  readonly isGlobal: boolean;
  /** Order of the categories in the profile's title list; the global one (Free Titles) is always last. */
  readonly sortOrder: number;
}

export interface TitleRule {
  readonly ruleKind: TitleRuleKind;
  readonly ruleParams?: Readonly<Record<string, unknown>>;
  /** A look for the later formatting (the green TOURNAMENT WINNER). */
  readonly styleKey?: string;
  /** Titles of one group: a player is offered only the highest level unlocked. */
  readonly exclusiveGroup?: string;
  readonly exclusiveLevel?: number;
  /** The game the title belongs to; its rule then counts only that game. */
  readonly gameCode?: TitleGameCode;
  /** false: retired, offered to nobody and awarding nothing (its unlocks stay as history). */
  readonly isActive?: boolean;
}

export interface TitleDefinition extends TitleRule {
  readonly code: string;
  /** FULL CAPS, as the title list writes it. */
  readonly name: string;
  readonly category: string;
  readonly sortOrder: number;
}

// The developer titles follow the WFC titles (owner, 2026-10-20): the special category moved from 1 to 0, so
// the categories after them keep their SortOrder; the database holds this order since that day.
export const TITLE_CATEGORIES: readonly TitleCategoryDefinition[] = [
  {
    code: TITLE_CATEGORY.special,
    name: "Special pre-2014 Titles",
    availability: "Special titles",
    isGlobal: false,
    sortOrder: 0,
  },
  {
    code: TITLE_CATEGORY.developer,
    name: "Developer Titles",
    availability: "Developers (only certain)",
    isGlobal: false,
    sortOrder: 1,
  },
  { code: TITLE_CATEGORY.msl, name: "MSL Titles", availability: "MSL titles", isGlobal: false, sortOrder: 2 },
  {
    code: TITLE_CATEGORY.season,
    name: "Competitive Season Titles",
    availability: "Only Striker Titans during a season",
    isGlobal: false,
    sortOrder: 3,
  },
  {
    code: TITLE_CATEGORY.tournament,
    name: "Tournament Titles",
    availability: "Tournament winners (only certain, non-MSL)",
    isGlobal: false,
    sortOrder: 4,
  },
  {
    code: TITLE_CATEGORY.legacy,
    name: "Legacy Ranks",
    availability: "Old Legacy Titles (only certain)",
    isGlobal: false,
    sortOrder: 5,
  },
  { code: TITLE_CATEGORY.free, name: "Free Titles", availability: "Everyone", isGlobal: true, sortOrder: 6 },
  // Titles of shame (owner, 2026-12-06): nobody selects them; moderators force one on a player (docs/adr/0021).
  {
    code: TITLE_CATEGORY.shame,
    name: "Titles of Shame",
    availability: "Forced on players by moderators",
    isGlobal: false,
    sortOrder: 7,
  },
  // XP titles (owner, 2026-12-20): in the list after the legacy ranks, before the Free Titles.
  {
    code: TITLE_CATEGORY.xp,
    name: "XP Titles",
    availability: "By XP level in Recharged",
    isGlobal: false,
    sortOrder: 8,
  },
];

const EVERYONE: TitleRule = { ruleKind: "everyone" };
const MANUAL: TitleRule = { ruleKind: "manual" };
const SHAME: TitleRule = { ruleKind: SHAME_RULE_KIND };

/** Replaced by its game variants on 2026-10-02; kept because its code is in the database. */
const retired = (rule: TitleRule): TitleRule => ({ ...rule, isActive: false });

/** At least `min` MSL World Championships won in `game` (in any game for the retired title without one). */
const worldChampionships = (min: number, game?: TitleGame): TitleRule => ({
  ruleKind: "world-championship-count",
  ruleParams: { min },
  exclusiveGroup: game ? `msl-world-championships-${game.suffix}` : "msl-world-championships",
  exclusiveLevel: min,
  ...(game ? { gameCode: game.code } : {}),
});

/**
 * An MSL event: the winners of the tournaments with exactly these names, one title per game. A split's
 * title goes to the winners of its main event (Amateur, Challenger, Division A, Consolation and Live Events
 * do not count); a split without one names none and waits for staff.
 */
const mslEvent = (...names: string[]): TitleRule => ({ ruleKind: TEMPLATE_RULE_KIND, ruleParams: { names } });

/** No exclusive group: a player with five wins in the game can select the green and the plain one. */
const tournamentWins = (min: number, styleKey?: string, game?: TitleGame): TitleRule => ({
  ruleKind: "side-tournament-count",
  ruleParams: { min },
  ...(styleKey ? { styleKey } : {}),
  ...(game ? { gameCode: game.code } : {}),
});

/** Only these players, each as long as dbo.Player still has this Discord account (WFC records, developers). */
const fixedTo = (...players: readonly { readonly player_id: number; readonly discord_id: string }[]): TitleRule => ({
  ruleKind: "fixed-players",
  ruleParams: { players: players.map((player) => ({ ...player })) },
});

/** The first player whose 1v1 rank reached Strikers Titan in `game`; only ever one. */
const firstTitan = (game: TitleGame): TitleRule => ({ ruleKind: "first-titan", gameCode: game.code });

const legacyRank = (tier: number): TitleRule => ({
  ruleKind: "legacy-rank",
  ruleParams: { tier },
  exclusiveGroup: "legacy-rank",
  exclusiveLevel: tier,
});

/** The XP title a level starts; without a game or a look of its own, so it reads like a Free Title. */
const xpLevel = (level: number): TitleRule => ({
  ruleKind: XP_RULE_KIND,
  exclusiveGroup: "xp-level",
  exclusiveLevel: level,
});

type Entry = readonly [code: string, name: string, rule: TitleRule];

function inCategory(category: string, entries: readonly Entry[], firstSortOrder = 1): TitleDefinition[] {
  return entries.map(([code, name, rule], index) => ({
    code,
    name,
    category,
    sortOrder: firstSortOrder + index,
    ...rule,
  }));
}

/**
 * Every title of the list; season titles are created when a season ends with a Strikers Titan, MSL event
 * titles per game when its tournaments have a winner (rules.ts). The game variants come last so the
 * titles before them keep their place (and their ids in seededCatalog).
 */
export const TITLE_CATALOG: readonly TitleDefinition[] = [
  ...inCategory(TITLE_CATEGORY.msl, [
    ["msl-5-time-world-champion", "5-TIME WORLD CHAMPION", retired(worldChampionships(5))],
    ["msl-4-time-world-champion", "4-TIME WORLD CHAMPION", retired(worldChampionships(4))],
    ["msl-3-time-world-champion", "3-TIME WORLD CHAMPION", retired(worldChampionships(3))],
    ["msl-2-time-world-champion", "2-TIME WORLD CHAMPION", retired(worldChampionships(2))],
    ["msl-season-1-world-champion", "MSL SEASON 1 WORLD CHAMPION", mslEvent("MSL Season 1 World Championship")],
    ["msl-2022-world-champion", "MSL 2022 WORLD CHAMPION", mslEvent("MSL 2022 World Championship")],
    ["msl-2023-world-champion", "MSL 2023 WORLD CHAMPION", mslEvent("MSL 2023 World Championship")],
    ["msl-2024-world-champion", "MSL 2024 WORLD CHAMPION", mslEvent("MSL 2024 World Championship")],
    ["msl-2025-world-champion", "MSL 2025 WORLD CHAMPION", mslEvent("MSL 2025 World Championship")],
    ["msl-2026-world-champion", "MSL 2026 WORLD CHAMPION", mslEvent("MSL 2026 World Championship")],
    ["msl-season-1-spring-champion", "MSL SEASON 1 SPRING CHAMPION", mslEvent("MSL Season 1 Spring Split")],
    ["msl-season-1-summer-champion", "MSL SEASON 1 SUMMER CHAMPION", mslEvent("MSL Season 1 Summer Split")],
    ["msl-season-1-fall-champion", "MSL SEASON 1 FALL CHAMPION", mslEvent("MSL Season 1 Fall Split")],
    ["msl-2022-spring-champion", "MSL 2022 SPRING CHAMPION", mslEvent("MSL 2022 Spring Split")],
    ["msl-2022-summer-champion", "MSL 2022 SUMMER CHAMPION", mslEvent("MSL 2022 Summer Split")],
    ["msl-2022-fall-champion", "MSL 2022 FALL CHAMPION", mslEvent("MSL 2022 Fall Split")],
    ["msl-2023-spring-champion", "MSL 2023 SPRING CHAMPION", mslEvent("MSL 2023 Spring Split")],
    ["msl-2023-summer-champion", "MSL 2023 SUMMER CHAMPION", mslEvent("MSL 2023 Summer Split - Premier Event")],
    ["msl-2023-fall-champion", "MSL 2023 FALL CHAMPION", mslEvent("MSL 2023 Fall Split - Premier Event")],
    ["msl-2024-spring-champion", "MSL 2024 SPRING CHAMPION", mslEvent("MSL 2024 Spring Split - Premier Event")],
    ["msl-2024-summer-champion", "MSL 2024 SUMMER CHAMPION", mslEvent("MSL 2024 Summer Split - Premier Event")],
    ["msl-2024-fall-champion", "MSL 2024 FALL CHAMPION", mslEvent("MSL 2024 Fall Split - Premier Event")],
    // No split event in 2025's spring: it waits for staff to name the tournament(s).
    ["msl-2025-spring-champion", "MSL 2025 SPRING CHAMPION", mslEvent()],
    ["msl-2025-summer-champion", "MSL 2025 SUMMER CHAMPION", mslEvent("MSL 2025 Summer Split - Premier Event")],
    ["msl-2025-fall-champion", "MSL 2025 FALL CHAMPION", mslEvent("MSL 2025 Fall Split - Premier Event")],
    ["msl-2026-spring-champion", "MSL 2026 SPRING CHAMPION", mslEvent("MSL 2026 Spring Series")],
    // Named like the 2026 Spring Series; they apply once such a tournament is entered.
    ["msl-2026-summer-champion", "MSL 2026 SUMMER CHAMPION", mslEvent("MSL 2026 Summer Series")],
    ["msl-2026-fall-champion", "MSL 2026 FALL CHAMPION", mslEvent("MSL 2026 Fall Series")],
  ]),
  ...inCategory(TITLE_CATEGORY.tournament, [
    ["tournament-winner", "TOURNAMENT WINNER", retired(tournamentWins(1))],
    ["tournament-winner-green", "TOURNAMENT WINNER", retired(tournamentWins(5, "green"))],
  ]),
  // World records and final leaders of Nintendo Wi-Fi Connection (until 2014); four of them belong to
  // their record holders for good (owner, 2026-10-02).
  ...inCategory(TITLE_CATEGORY.special, [
    ["wfc-200-0-season-world-record", "WFC 200-0 SEASON WORLD RECORD", fixedTo(GOLDCOBRA)],
    ["wfc-66-0-daily-world-record", "WFC 66-0 DAILY WORLD RECORD", fixedTo(GOLDCOBRA)],
    ["wfc-5012-daily-points-world-record", "WFC 5012 DAILY POINTS WORLD RECORD", fixedTo(GIANT)],
    ["wfc-final-daily-leader", "WFC FINAL DAILY LEADER", fixedTo(GOLDCOBRA)],
    ["wfc-final-season-leader", "WFC FINAL SEASON LEADER", MANUAL],
  ]),
  ...inCategory(TITLE_CATEGORY.legacy, [
    ["legacy-rookie", "LEGACY ROOKIE", legacyRank(1)],
    ["legacy-professional", "LEGACY PROFESSIONAL", legacyRank(2)],
    ["legacy-superstar", "LEGACY SUPERSTAR", legacyRank(3)],
    ["legacy-legend", "LEGACY LEGEND", legacyRank(4)],
    ["legacy-megastriker", "LEGACY MEGASTRIKER", legacyRank(5)],
  ]),
  ...inCategory(TITLE_CATEGORY.free, [
    ["super-mario-strikers-fan", "SUPER MARIO STRIKERS FAN", EVERYONE],
    ["mario-strikers-charged-fan", "MARIO STRIKERS CHARGED FAN", EVERYONE],
    ["mario-strikers-battle-league-fan", "MARIO STRIKERS: BATTLE LEAGUE FAN", EVERYONE],
    ["prefers-football-in-the-titles", 'PREFERS "FOOTBALL" IN THE TITLES', EVERYONE],
    ["kritter-over-boom-boom", "KRITTER>BOOM BOOM", EVERYONE],
    ["boom-boom-under-kritter", "BOOM BOOM<KRITTER", EVERYONE],
    ["crotch-chop-celebration", "CROTCH CHOP CELEBRATION!", EVERYONE],
    ["prefers-casual-play", "PREFERS CASUAL PLAY", EVERYONE],
    ["ultimate-swt", "ULTIMATE SWT.", EVERYONE],
    ["clip-farmer", "CLIP FARMER", EVERYONE],
    ["always-lfg", "ALWAYS LFG", EVERYONE],
    ["og-player", "OG PLAYER", EVERYONE],
    ["cant-win-tournaments", "CAN'T WIN TOURNAMENTS", EVERYONE],
    ["self-proclaimed-king-of-strikers", "SELF-PROCLAIMED KING OF STRIKERS", EVERYONE],
    ["toad-self-passer", "TOAD SELF PASSER", EVERYONE],
    ["hates-striker-challenge-8", "HATES STRIKER CHALLENGE #8", EVERYONE],
    ["mario-strikers-better-league", "MARIO STRIKERS: BETTER LEAGUE", EVERYONE],
    ["confirms", "CONFIRMS!", EVERYONE],
    ["three-ghosts", "3 GHOSTS", EVERYONE],
    ["full-trickster", "FULL TRICKSTER", EVERYONE],
    ["npc", "NPC", EVERYONE],
    ["football-is-life", "FOOTBALL IS LIFE", EVERYONE],
    ["wins-without-a-goalie", "WINS WITHOUT A GOALIE", EVERYONE],
  ]),
  // The game variants of 2026-10-02: wins count only in their game, never added up across games.
  ...inCategory(
    TITLE_CATEGORY.msl,
    [5, 4, 3, 2].flatMap((min) =>
      TITLE_GAMES.map((game): Entry => [
        `msl-${String(min)}-time-world-champion-${game.suffix}`,
        `${String(min)}-TIME WORLD CHAMPION`,
        worldChampionships(min, game),
      ]),
    ),
    29,
  ),
  ...inCategory(
    TITLE_CATEGORY.tournament,
    TITLE_GAMES.flatMap((game): Entry[] => [
      [`tournament-winner-green-${game.suffix}`, "TOURNAMENT WINNER", tournamentWins(5, "green", game)],
      [`tournament-winner-${game.suffix}`, "TOURNAMENT WINNER", tournamentWins(1, undefined, game)],
    ]),
    3,
  ),
  // The developers of MSC Recharged, the PC port (owner, 2026-10-20): limited to them.
  ...inCategory(TITLE_CATEGORY.developer, [["recharged-dev", "RECHARGED DEV", fixedTo(GOLDCOBRA, GOLDENPALAZZO)]]),
  // Two more Free Titles (owner, 2026-11-09): for everyone, A-Z in the list like the others.
  ...inCategory(
    TITLE_CATEGORY.free,
    [
      ["feeling-so-recharged", "FEELING SO RECHARGED", EVERYONE],
      ["msc-is-so-back", "MSC IS SO BACK!", EVERYONE],
    ],
    24,
  ),
  // The champions of the Hot Series, MSC events on the owner's stream, each title only for its players: HOT FRIDAY #1
  // CHAMPION (owner, 2026-11-14), the first one, and HOT SATURDAY #2 CHAMPION (owner, 2026-12-19), the Recharged
  // Ranked Rush. Their look "hot-friday" is the orange the MSL SPRING/SUMMER/FALL CHAMPION titles had, a little
  // darker and more orange (availability.ts titleLook). A new event's title goes at the end; the list shows the
  // newest first.
  ...inCategory(
    TITLE_CATEGORY.tournament,
    [
      [
        "hot-friday-1-champion",
        "HOT FRIDAY #1 CHAMPION",
        { ...fixedTo(GOLDCOBRA, EINBIRNENBAUM), styleKey: "hot-friday", gameCode: "MSC" },
      ],
      [
        "hot-saturday-2-champion",
        "HOT SATURDAY #2 CHAMPION",
        { ...fixedTo(MOTCHETE14), styleKey: "hot-friday", gameCode: "MSC" },
      ],
    ],
    9,
  ),
  // FIRST EVER STRIKERS TITAN (owner, 2026-12-06): one per game, for the first player whose 1v1 rank reaches Strikers
  // Titan. A Competitive Season title, so it has their red with glow. One SortOrder for all three: the game orders them.
  ...TITLE_GAMES.map((game): TitleDefinition => ({
    code: `first-ever-strikers-titan-${game.suffix}`,
    name: "FIRST EVER STRIKERS TITAN",
    category: TITLE_CATEGORY.season,
    sortOrder: 0,
    ...firstTitan(game),
  })),
  // The titles of shame (owner, 2026-12-06), in the owner's order: for players who score the cheap Boo deke goals
  // and watch the replay to annoy their opponent. Moderators force them on a player in Recharged's moderation, and
  // the player cannot change their title until the moderator's deadline has passed (docs/adr/0021).
  ...inCategory(TITLE_CATEGORY.shame, [
    ["skill-not-found", "SKILL NOT FOUND", SHAME],
    ["low-skill-high-cheese", "LOW SKILL, HIGH CHEESE", SHAME],
    ["cheap-goals-cheap-player", "CHEAP GOALS, CHEAP PLAYER", SHAME],
    ["hall-of-shame-contender", "HALL OF SHAME CONTENDER", SHAME],
    ["respect-level-0", "RESPECT LEVEL: 0", SHAME],
    ["allergic-to-fair-play", "ALLERGIC TO FAIR PLAY", SHAME],
  ]),
  // The XP titles (owner, 2026-12-20): one every 50 levels, from the first XP to the max level (xp/curve.ts), grey like
  // the Free Titles. Their codes name the level, so a name can change.
  ...inCategory(
    TITLE_CATEGORY.xp,
    (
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
      ] as const
    ).map(([level, name]): Entry => [xpTitleCode(level), name, xpLevel(level)]),
  ),
  // Five more Free Titles (owner, 2027-01-02): for everyone, A-Z in the list like the others.
  ...inCategory(
    TITLE_CATEGORY.free,
    [
      ["trouble-shooter", "TROUBLE SHOOTER", EVERYONE],
      ["hardstuck", "HARDSTUCK", EVERYONE],
      ["completely-washed", "COMPLETELY WASHED", EVERYONE],
      ["free-player-title", "FREE PLAYER TITLE", EVERYONE],
      ["please-go-easy-on-me", "PLEASE GO EASY ON ME", EVERYONE],
    ],
    26,
  ),
];

/** The catalog as the database holds it after ops:player-titles (ids in list order), for fixtures and tests. */
export function seededCatalog(): CatalogTitle[] {
  const categories = new Map(TITLE_CATEGORIES.map((category) => [category.code, category]));
  return TITLE_CATALOG.map((title, index) => {
    const category = categories.get(title.category);
    return {
      id: index + 1,
      code: title.code,
      name: title.name,
      category: title.category,
      categoryName: category?.name ?? title.category,
      categorySort: category?.sortOrder ?? 0,
      isGlobal: category?.isGlobal ?? false,
      sortOrder: title.sortOrder,
      ruleKind: title.ruleKind,
      ruleParams: title.ruleParams ? JSON.stringify(title.ruleParams) : "",
      styleKey: title.styleKey ?? "",
      exclusiveGroup: title.exclusiveGroup ?? "",
      exclusiveLevel: title.exclusiveLevel ?? 0,
      gameCode: title.gameCode ?? "",
      isActive: title.isActive ?? true,
    };
  });
}
