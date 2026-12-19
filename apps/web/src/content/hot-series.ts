// The Hot Series events (Hot Friday, Hot Saturday) with their rules and results, newest first: what /hot-series shows.
// A new event goes on top with `results: null`; its results follow once it is over.

/** Each player's id (dbo.Player) by the name the event shows; the id opens their profile. */
type PlayerIds = Readonly<Record<string, number>>;

/** Two players with the games each has won, the upper one first: "2-0"; "FF" for the one who forfeited. */
export type BracketMatch = readonly [upper: string, score: string, lower: string];

/** Single elimination: the winners of matches 1 and 2 meet in the next round's match 1, and so on. */
export interface BracketResults {
  readonly kind: "bracket";
  readonly players: PlayerIds;
  readonly rounds: readonly { readonly name: string; readonly matches: readonly BracketMatch[] }[];
}

/** A table, the best first: each player's wins and losses, "9-2". */
export interface TableResults {
  readonly kind: "table";
  readonly players: PlayerIds;
  readonly rows: readonly (readonly [player: string, record: string])[];
}

export interface HotSeriesEvent {
  /** The event in the page's address (?event=<key>). */
  readonly key: string;
  readonly name: string;
  readonly date: string;
  readonly logo: { readonly src: string; readonly width: number; readonly height: number; readonly alt: string };
  /** One line each, as HTML; null until they are known. */
  readonly rules: readonly string[] | null;
  /** Null until the event is over. */
  readonly results: BracketResults | TableResults | null;
}

export const HOT_SERIES: readonly HotSeriesEvent[] = [
  {
    key: "hot-saturday-2",
    name: "Hot Saturday #2",
    date: "December 19, 2026",
    logo: {
      src: "/assets/events/hot-saturday-ranked-rush.webp",
      width: 480,
      height: 387,
      alt: "Hot Saturday Ranked Rush",
    },
    rules: [
      "Saturday, December 19, 2026, 8:30 PM to 10:00 PM CET.",
      'Play RANKED in <a class="cr-link" href="/msc-recharged">Recharged</a>, logged in with Discord. No sign-up: every RANKED match you start in these 90 minutes counts.',
      "Each match is one game, first to 7 goals, in THE LAVA PIT with SECURE STADIA and without Mega Strikes.",
      "A match that kicks off before the end counts, however late it finishes.",
      "The player with the most wins is the champion.",
      "Tied on wins: fewer losses, then the higher average ELO of your opponents, then the earlier last win.",
      "Every match also counts for your MSC rating.",
    ],
    results: null,
  },
  {
    key: "hot-friday-1",
    name: "Hot Friday #1",
    date: "November 13, 2026",
    logo: { src: "/assets/events/hot-friday.webp", width: 407, height: 400, alt: "Hot Friday" },
    rules: null,
    results: {
      kind: "bracket",
      players: {
        Bino: 2492,
        "Shan U": 317,
        Xshadow: 721,
        Virt: 1632,
        einBirnenbaum: 9,
        "José Gutierrez": 2485,
        Mwario: 116,
        BKXO: 3,
        GoldenPalazzo: 2441,
        neglectednarwhal: 2482,
        byoscarwtf: 2517,
        J0k3r: 5,
        hydrocityzone: 2221,
        Feder: 64,
        motchete14: 2099,
        Eaglex: 1855,
      },
      rounds: [
        {
          name: "Round of 16",
          matches: [
            ["Bino", "2-FF", "Shan U"],
            ["Xshadow", "0-2", "Virt"],
            ["einBirnenbaum", "2-FF", "José Gutierrez"],
            ["Mwario", "0-2", "BKXO"],
            ["GoldenPalazzo", "0-2", "neglectednarwhal"],
            ["byoscarwtf", "0-2", "J0k3r"],
            ["hydrocityzone", "0-2", "Feder"],
            ["motchete14", "2-0", "Eaglex"],
          ],
        },
        {
          name: "Quarterfinals",
          matches: [
            ["Bino", "0-2", "Virt"],
            ["einBirnenbaum", "2-0", "BKXO"],
            ["neglectednarwhal", "0-2", "J0k3r"],
            ["Feder", "0-2", "motchete14"],
          ],
        },
        {
          name: "Semifinals",
          matches: [
            ["Virt", "2-3", "einBirnenbaum"],
            ["J0k3r", "2-3", "motchete14"],
          ],
        },
        { name: "Grand Final", matches: [["einBirnenbaum", "3-0", "motchete14"]] },
      ],
    },
  },
];
