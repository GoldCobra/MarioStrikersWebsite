// Input files for the save tool checks: the MSBL sample save in the web root and a copy of it without gear.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SAVEGAMES = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/web/public/assets/savegames");

export const MSBL_SAVE = readFileSync(join(SAVEGAMES, "100-msbl-comp/strkrs.save"));

/**
 * The MSBL sample save with no gear bought for the first eight characters, so "Have All Gear" and gear
 * presets have something to write. Entries are found through the entry table like the editor does:
 * a character header (tag 0xB5D1609D) followed by at least ten gear fields (tag 0xCE8AE847).
 */
export function msblSaveWithoutGear(characters = 8): Buffer {
  const bytes = Buffer.from(MSBL_SAVE);
  const count = bytes.readUInt32LE(0x8);
  const tableEnd = 0x18 + count * 12;
  const rows = Array.from({ length: count }, (_, index) => ({
    size: bytes.readUInt32LE(0x18 + index * 12 + 4),
    relOff: bytes.readUInt32LE(0x18 + index * 12 + 8),
  }));
  const base = tableEnd - Math.min(...rows.filter((row) => row.size >= 4).map((row) => row.relOff));
  const entries = rows.map((row) => {
    const offset = base + row.relOff;
    return row.size >= 8
      ? { offset, tag: bytes.readUInt32LE(offset), dlen: bytes.readUInt32LE(offset + 4), payload: row.size - 8 }
      : { offset, tag: -1, dlen: -1, payload: -1 };
  });
  const isField = (entry: (typeof entries)[number] | undefined): boolean =>
    entry?.tag === 0xce8ae847 && entry.dlen === 4 && entry.payload === 4;
  let blocks = 0;
  for (let index = 0; index < entries.length && blocks < characters; index += 1) {
    const header = entries[index];
    if (header?.tag !== 0xb5d1609d || header.dlen !== 1 || header.payload !== 2) continue;
    const fields = [];
    while (fields.length < 12 && isField(entries[index + 1 + fields.length]))
      fields.push(entries[index + 1 + fields.length]);
    if (fields.length < 10) continue;
    for (const position of [1, 4, 2, 6, 3, 5, 7, 8, 9]) {
      const field = fields[position];
      if (field) bytes.fill(0, field.offset + 8, field.offset + 12);
    }
    blocks += 1;
    index += fields.length;
  }
  if (blocks !== characters) throw new Error(`Expected ${characters} character blocks, found ${blocks}.`);
  return bytes;
}
