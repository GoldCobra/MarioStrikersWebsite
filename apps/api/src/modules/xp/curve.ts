// The XP level curve (docs/adr/0022): what each level costs, in bands of whole numbers, and the level a total
// reaches. Pure: no clock, no database. The owner set the bands in matches per level (2026-12-09: 1-25 about 2.7,
// 25-100 5, 100-1,000 7.7, 1,000-5,000 10, 5,000-9,999 15 matches of 130 XP), so 9999 takes about five years at
// eight hours a day. Levels never drop: a new curve ships as a new version only after a read-only check shows that no
// player would lose a level, and its release recomputes the stored levels (npm run ops:xp-check).

export interface CurveBand {
  /** The band's first level. */
  readonly fromLevel: number;
  /** What each level of the band costs to reach the next. */
  readonly xpPerLevel: number;
}

export interface Curve {
  readonly version: number;
  readonly maxLevel: number;
  /** In order, the first from level 1; each runs to the next band's first level, the last to the max level. */
  readonly bands: readonly CurveBand[];
}

export const CURVE_V1: Curve = {
  version: 1,
  maxLevel: 9999,
  bands: [
    { fromLevel: 1, xpPerLevel: 350 },
    { fromLevel: 25, xpPerLevel: 650 },
    { fromLevel: 100, xpPerLevel: 1_000 },
    { fromLevel: 1_000, xpPerLevel: 1_300 },
    { fromLevel: 5_000, xpPerLevel: 1_950 },
  ],
};

/** The curve in force. */
export const CURVE: Curve = CURVE_V1;

export interface Progress {
  readonly level: number;
  readonly maxLevel: number;
  /** XP earned inside the level. */
  readonly xpInLevel: number;
  /** What the level costs in total; null at the max level (shown as MAX). */
  readonly xpForLevel: number | null;
  readonly totalXp: number;
}

function bandEnd(curve: Curve, index: number): number {
  return curve.bands[index + 1]?.fromLevel ?? curve.maxLevel;
}

function checkTotal(totalXp: number): void {
  if (!Number.isSafeInteger(totalXp) || totalXp < 0) throw new RangeError("An XP total is a whole number from 0.");
}

function checkLevel(level: number, curve: Curve): void {
  if (!Number.isInteger(level) || level < 1 || level > curve.maxLevel) {
    throw new RangeError(`A level is a whole number from 1 to ${String(curve.maxLevel)}.`);
  }
}

/** What the level costs to reach the next one; null at the max level. */
export function costOf(level: number, curve: Curve = CURVE): number | null {
  checkLevel(level, curve);
  if (level === curve.maxLevel) return null;
  for (let index = curve.bands.length - 1; index >= 0; index -= 1) {
    const band = curve.bands[index];
    if (band && level >= band.fromLevel) return band.xpPerLevel;
  }
  throw new Error("The XP curve has no band from level 1.");
}

/** The total at which the level starts (level 1 at 0 XP). */
export function thresholdOf(level: number, curve: Curve = CURVE): number {
  checkLevel(level, curve);
  let total = 0;
  curve.bands.forEach((band, index) => {
    const levels = Math.min(level, bandEnd(curve, index)) - band.fromLevel;
    if (levels > 0) total += levels * band.xpPerLevel;
  });
  return total;
}

/** The level a total reaches, from 1 to the max level; XP beyond the max level keeps counting but adds no level. */
export function levelOf(totalXp: number, curve: Curve = CURVE): number {
  checkTotal(totalXp);
  let left = totalXp;
  for (let index = 0; index < curve.bands.length; index += 1) {
    const band = curve.bands[index];
    if (!band) break;
    const span = (bandEnd(curve, index) - band.fromLevel) * band.xpPerLevel;
    if (left < span) return band.fromLevel + Math.floor(left / band.xpPerLevel);
    left -= span;
  }
  return curve.maxLevel;
}

/** The level a total reaches and the progress inside it. */
export function progressOf(totalXp: number, curve: Curve = CURVE): Progress {
  const level = levelOf(totalXp, curve);
  return {
    level,
    maxLevel: curve.maxLevel,
    xpInLevel: totalXp - thresholdOf(level, curve),
    xpForLevel: costOf(level, curve),
    totalXp,
  };
}
