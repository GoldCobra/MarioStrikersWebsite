// The Hot Series events (Hot Friday, Hot Saturday) with their rules and placements, newest first: what /hot-series shows.
// A new event goes on top with `placements: null`; they follow once it is over.

/**
 * A player's final place, shared by those who went out in the same round, with their id (dbo.Player), which opens their
 * profile; null for a player without one.
 */
export type Placement = readonly [place: number, player: string, playerId: number | null];

export interface HotSeriesEvent {
  /** The event in the page's address (?event=<key>). */
  readonly key: string;
  readonly name: string;
  readonly date: string;
  readonly logo: { readonly src: string; readonly width: number; readonly height: number; readonly alt: string };
  /** One line each; null until they are known. */
  readonly rules: readonly string[] | null;
  /** The best first; null until the event is over. */
  readonly placements: readonly Placement[] | null;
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
      "Win condition: Most wins",
      "Goals: First to 7",
      "Stadiums: The Lava Pit",
      "Secure Stadia",
      "Original Home advantage",
    ],
    placements: null,
  },
  {
    key: "hot-friday-1",
    name: "Hot Friday #1",
    date: "November 13, 2026",
    logo: { src: "/assets/events/hot-friday.webp", width: 407, height: 400, alt: "Hot Friday" },
    rules: null,
    placements: [
      [1, "einBirnenbaum", 9],
      [2, "motchete14", 2099],
      [3, "Virt", 1632],
      [3, "J0k3r", 5],
      [5, "Bino", 2492],
      [5, "BKXO", 3],
      [5, "neglectednarwhal", 2482],
      [5, "Feder", 64],
      [9, "Shan U", 317],
      [9, "Xshadow", 721],
      [9, "José Gutierrez", 2485],
      [9, "Mwario", 116],
      [9, "GoldenPalazzo", 2441],
      [9, "byoscarwtf", 2517],
      [9, "hydrocityzone", 2221],
      [9, "Eaglex", 1855],
    ],
  },
];
