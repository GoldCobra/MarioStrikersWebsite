// The Hot Series events (Hot Friday, Hot Saturday), newest first: what /hot-series shows of each, its time, rules,
// bracket and placements. A new event goes on top with `placements: null`; they follow once it is over.

/**
 * A player's final place, shared by those who went out in the same round or stand level ("FF" without a place, for who
 * forfeited, at the end), with the name this site has for them, whatever they were called in the event, and their id
 * (dbo.Player), which opens their profile; null for a player without one. The page goes on with the name of today
 * (hot-series.ts). In a Ranked Rush their wins and losses follow, shown at the row's right end.
 */
export type Placement = readonly [
  place: number | "FF",
  player: string,
  playerId: number | null,
  record?: `${number}-${number}`,
];

export interface HotSeriesPicture {
  readonly src: string;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
}

export interface HotSeriesEvent {
  /** The event in the page's address (?event=<key>). */
  readonly key: string;
  readonly name: string;
  /** Its first kickoff, in UTC; each visitor reads it in their own time zone. */
  readonly start: string;
  /** Its end, in UTC; null when it is not known. */
  readonly end: string | null;
  readonly logo: HotSeriesPicture;
  /** One line each; null until they are known. */
  readonly rules: readonly string[] | null;
  /** Null without a picture of the bracket; a Ranked Rush has none. */
  readonly bracket: HotSeriesPicture | null;
  /** The best first; null until the event is over. */
  readonly placements: readonly Placement[] | null;
}

export const HOT_SERIES: readonly HotSeriesEvent[] = [
  {
    key: "hot-saturday-2",
    name: "Hot Saturday #2",
    start: "2026-12-19T19:30:00Z",
    end: "2026-12-19T21:00:00Z",
    logo: {
      src: "/assets/events/hot-saturday-ranked-rush.webp",
      width: 480,
      height: 387,
      alt: "Hot Saturday Ranked Rush",
    },
    rules: [
      "Win condition: Most wins",
      "Goals: First to 7",
      "Stadiums: The Lava Pit",
      "Secure Stadia",
      "Original Home advantage",
    ],
    bracket: null,
    placements: [
      [1, "motchete14", 2099, "23-1"],
      [2, "BKXO", 3, "16-2"],
      [3, "einBirnenbaum", 9, "16-5"],
      [4, "Kyle", 2110, "16-8"],
      [5, "Zagler", 32, "14-7"],
      [6, "NCG Glubsch", 2639, "10-8"],
      [7, "Nana", 2508, "8-7"],
      [8, "Virt", 1632, "1-0"],
      [9, "GoldenPalazzo", 2441, "1-2"],
      [10, "xhilgerz", 2739, "1-11"],
      [11, "hydrocityzone", 2221, "1-20"],
      [12, "skoffy#2759", 2592, "0-4"],
      [12, "Rocci", 11, "0-4"],
      [14, "Mo", 2863, "0-5"],
      [15, "bewise61_72378", 2403, "0-11"],
      [16, "José Gutierrez", 2485, "0-12"],
    ],
  },
  {
    key: "hot-friday-1",
    name: "Hot Friday #1",
    start: "2026-11-13T19:00:00Z",
    end: null,
    logo: { src: "/assets/events/hot-friday.webp", width: 407, height: 400, alt: "Hot Friday" },
    rules: [
      "Player cap: 16",
      "Win condition: Single Elimination",
      "Round of 16 & Quarterfinals: Best of 3 (Bo3)",
      "Semifinals & Grand Final: Best of 5 (Bo5)",
      "Goals: First to 10",
      "Stadiums: Bowser Stadium, The Lava Pit, The Classroom, Crystal Canyon",
      "Secure Stadia",
      "Defense priority",
    ],
    bracket: {
      src: "/assets/events/hot-friday-1-bracket.webp",
      width: 1920,
      height: 1080,
      alt: "Hot Friday #1 bracket: einBirnenbaum beats motchete14 3-0 in the grand final",
    },
    placements: [
      [1, "einBirnenbaum", 9],
      [2, "motchete14", 2099],
      [3, "Virt", 1632],
      [3, "J0k3r", 5],
      [5, "Bino", 2492],
      [5, "BKXO", 3],
      [5, "neglectednarwhal", 2482],
      [5, "Feder", 64],
      [9, "Xshadow", 721],
      [9, "Mwario", 116],
      [9, "GoldenPalazzo", 2441],
      [9, "byoscarwtf", 2517],
      [9, "hydrocityzone", 2221],
      [9, "Eaglex", 1855],
      ["FF", "Shan U", 317],
      ["FF", "José Gutierrez", 2485],
    ],
  },
];
