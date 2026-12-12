# Browser save tools

All tools read, patch and export user-selected files in the browser. They do
not upload saves. Keep original files for comparison and use
synthetic fixtures when adding repository tests.

## MSBL: Gear Builder and save editor

The Gear Builder at `/msbl-gear-builder` stores preset drafts in
`sessionStorage` and exports edited character builds as XML:

```xml
<msbl-gear-presets version="1">
  <character id="..." name="..." build="1234" />
</msbl-gear-presets>
```

There is one entry per edited character. Build digits are Head, Arms, Body and
Legs, using Gear Builder values `0..9`. See
[Gear Builder maintenance](msbl-gear-builder-snapshot.md) before importing
upstream assets or scripts.

The editor lives in `apps/web/src/features/save-editors/`: a pure core that
reads and patches bytes (unit-tested in Node) and the page code.

The save editor at `/msbl-save-editor` is implemented by
`msbl/save-format.ts`, `msbl/save-core.ts` and `msbl/save-editor.ts`. It loads
`strkrs.save`, edits Coins as an unsigned 32-bit value, imports Gear Builder
presets and applies character loadouts. It can complete all Cups, unlock Bushido
Gear and apply Have All Gear for all 16 characters. Export preserves the original
filename and byte length.

## Validation when changing tools

Check malformed/incorrect-size inputs and import/export round trips. Verify
that exports preserve file length and unmodified fields. Compare the parsed
result after export, not only the displayed editor state.
