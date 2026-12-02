// Competitive season artwork. futbot names every season "<Label> Season <year>" in a fixed yearly cycle (Rise in
// March, Burst in June, Dusk in September, Chill in December). The artwork carries no year, so one set of files per
// label serves every year, all in assets/landing/:
//   comp-season-<label>.webp (+ .png)  the home page's season image (840×407: the panel with the banner; the
//                                      logo leans with the banner's strip, owner 2026-12-02)
//   comp-season-<label>-banner.png     the season banner alone (939×400), the cover of the season's Discord event
//                                      that Robotic Nightmare creates (it loads the file from this URL)
//   comp-season-<label>-banner.webp    the same banner for the season rewards page (the PNG is its fallback)
// comp-season-panel.webp is the panel without a banner, shown when the API cannot be reached.
// A home page image that changes keeps its name: bump COMPETITIVE_SEASON_IMAGE_TAG, browsers keep images for a month.

/** The labels in their yearly order. */
export const COMPETITIVE_SEASON_LABELS = ["rise", "burst", "dusk", "chill"] as const;

export type CompetitiveSeasonLabel = (typeof COMPETITIVE_SEASON_LABELS)[number];

/** The labels whose artwork exists; a test keeps this list and the files in step. */
export const COMPETITIVE_SEASON_ARTWORK: readonly CompetitiveSeasonLabel[] = ["burst", "dusk", "chill"];

/** The label of a season name such as "Chill Season 2026", or null for any other name. */
export function competitiveSeasonLabel(displayName: unknown): CompetitiveSeasonLabel | null {
  const firstWord = (typeof displayName === "string" ? displayName : "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return COMPETITIVE_SEASON_LABELS.find((label) => label === firstWord) ?? null;
}

/** The label the yearly cycle gives a moment by its UTC month, for when no season data is at hand. */
export function competitiveSeasonLabelAt(timeMs: number): CompetitiveSeasonLabel {
  // March to May is Rise, June to August Burst, September to November Dusk, December to February Chill.
  const quarter = Math.floor(((new Date(timeMs).getUTCMonth() + 10) % 12) / 3);
  return COMPETITIVE_SEASON_LABELS[quarter] ?? "chill";
}

/** The label whose artwork a season shows: its own, else the nearest earlier one in the cycle that has artwork. */
export function competitiveSeasonArtworkLabel(label: CompetitiveSeasonLabel): CompetitiveSeasonLabel {
  const count = COMPETITIVE_SEASON_LABELS.length;
  const start = COMPETITIVE_SEASON_LABELS.indexOf(label);
  for (let step = 0; step < count; step += 1) {
    const candidate = COMPETITIVE_SEASON_LABELS[(start - step + count) % count];
    if (candidate && COMPETITIVE_SEASON_ARTWORK.includes(candidate)) return candidate;
  }
  return label;
}

/** The cache tag of the home page's season images. */
export const COMPETITIVE_SEASON_IMAGE_TAG = "?v=20261202-chill-logo";

/** The home page's season image of a label. */
export function competitiveSeasonImagePath(label: CompetitiveSeasonLabel): string {
  return `/assets/landing/comp-season-${label}.webp${COMPETITIVE_SEASON_IMAGE_TAG}`;
}

/** The season banner alone of a label: WebP on the season rewards page, PNG as its fallback. */
export function competitiveSeasonBannerPath(label: CompetitiveSeasonLabel, extension: "webp" | "png" = "webp"): string {
  return `/assets/landing/comp-season-${label}-banner.${extension}`;
}
