import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMPETITIVE_SEASON_ARTWORK,
  COMPETITIVE_SEASON_IMAGE_TAG,
  COMPETITIVE_SEASON_LABELS,
  competitiveSeasonArtworkLabel,
  competitiveSeasonBannerPath,
  competitiveSeasonImagePath,
  competitiveSeasonLabel,
  competitiveSeasonLabelAt,
} from "./competitive-seasons.ts";

const landing = join(import.meta.dirname, "../../../apps/web/public/assets/landing");

/** Width and height of a PNG (its IHDR chunk). */
function pngSize(file: string): [number, number] {
  const bytes = readFileSync(file);
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

/** Width and height of a WebP (lossless VP8L, extended VP8X or lossy VP8). */
function webpSize(file: string): [number, number] {
  const bytes = readFileSync(file);
  const chunk = bytes.toString("ascii", 12, 16);
  if (chunk === "VP8L") {
    const bits = bytes.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (chunk === "VP8X") return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
}

test("a season's label is the first word of its name", () => {
  assert.equal(competitiveSeasonLabel("Chill Season 2026"), "chill");
  assert.equal(competitiveSeasonLabel("  RISE Season 2027 "), "rise");
  assert.equal(competitiveSeasonLabel("Winter Season 2026"), null);
  assert.equal(competitiveSeasonLabel(""), null);
  assert.equal(competitiveSeasonLabel(null), null);
});

test("without season data the UTC month picks the label", () => {
  const label = (month: number): string => competitiveSeasonLabelAt(Date.UTC(2026, month, 15));
  assert.deepEqual(
    Array.from({ length: 12 }, (_, month) => label(month)),
    ["chill", "chill", "rise", "rise", "rise", "burst", "burst", "burst", "dusk", "dusk", "dusk", "chill"],
  );
});

test("a season without artwork shows the nearest earlier season's", () => {
  for (const label of COMPETITIVE_SEASON_ARTWORK) assert.equal(competitiveSeasonArtworkLabel(label), label);
  const missing = COMPETITIVE_SEASON_LABELS.filter((label) => !COMPETITIVE_SEASON_ARTWORK.includes(label));
  for (const label of missing) {
    const shown = competitiveSeasonArtworkLabel(label);
    assert.ok(COMPETITIVE_SEASON_ARTWORK.includes(shown), `${label} shows ${shown}`);
    const order = [...COMPETITIVE_SEASON_LABELS, ...COMPETITIVE_SEASON_LABELS];
    const from = order.lastIndexOf(label);
    const between = order.slice(order.lastIndexOf(shown, from) + 1, from);
    assert.ok(
      between.every((other) => !COMPETITIVE_SEASON_ARTWORK.includes(other)),
      `${label} skips ${between.join(", ")}`,
    );
  }
  assert.match(COMPETITIVE_SEASON_IMAGE_TAG, /^\?v=[\w-]+$/);
  assert.equal(
    competitiveSeasonImagePath("dusk"),
    `/assets/landing/comp-season-dusk.webp${COMPETITIVE_SEASON_IMAGE_TAG}`,
  );
  assert.equal(competitiveSeasonBannerPath("dusk"), "/assets/landing/comp-season-dusk-banner.webp");
  assert.equal(competitiveSeasonBannerPath("dusk", "png"), "/assets/landing/comp-season-dusk-banner.png");
});

test("every label with artwork has its files, and no season file is left unlisted", () => {
  for (const label of COMPETITIVE_SEASON_ARTWORK) {
    assert.deepEqual(webpSize(join(landing, `comp-season-${label}.webp`)), [840, 407], `${label} webp`);
    assert.deepEqual(pngSize(join(landing, `comp-season-${label}.png`)), [840, 407], `${label} png`);
    assert.deepEqual(pngSize(join(landing, `comp-season-${label}-banner.png`)), [939, 400], `${label} banner`);
    assert.deepEqual(webpSize(join(landing, `comp-season-${label}-banner.webp`)), [939, 400], `${label} banner webp`);
  }
  assert.ok(existsSync(join(landing, "comp-season-panel.webp")));
  assert.deepEqual(webpSize(join(landing, "comp-season-panel.webp")), [840, 407]);
  for (const name of readdirSync(landing)) {
    const label = /^comp-season-([a-z]+)(?:-banner)?\.(?:png|webp)$/.exec(name)?.[1];
    if (!label || label === "panel") continue;
    assert.ok((COMPETITIVE_SEASON_ARTWORK as readonly string[]).includes(label), `${name} is not listed`);
  }
});
