# 0021: Titles of shame, forced by Recharged's moderation

Status: accepted (2026-12-06)

## Context

Some players score the cheap Boo deke goals and then watch the replay to annoy their opponent. The owner wants
"titles of shame" forced on them: six titles in a brown look ("Kotbraun") without a glow. Nobody may select them,
neither on the website nor in Recharged. Moderators assign them in the moderation area of Recharged WFC's admin area,
with a deadline set there. Until it has passed, the player cannot change their title, on the website or in the game.

## Decision

- **A category of its own**, Titles of Shame (`shame`), with the rule kind `shame` (`catalog.ts`):
  - the daily sync never awards one;
  - nobody is offered one (`availability.ts`), not even as a test unlock;
  - their look is `shame` (`#8b5e34`, no glow).
- **One row per player** in `dbo.PlayerShameTitle`, shaped like `dbo.PlayerActiveTitle`:
  - the row holds the title, the deadline (`LockedUntilUtc`), a reason, the moderator's Discord id and `AssignedAtUtc`;
  - the one-off `ops:shame-title-schema` created it on 2026-12-06;
  - it shows in place of the player's own title everywhere: profile, popup, Discord card and Recharged;
  - the player's own selection (`PlayerActiveTitle`, `PlayerRechargedTitle`) stays as it is underneath.
- **Locked until the deadline:**
  - the profile editor refuses a new title with the field error `TITLE_LOCKED`; the rest of the profile still saves;
  - the editor hides the title's pencil and says until when;
  - Recharged's pick answers `409 TITLE_LOCKED`.
- **After the deadline** the title of shame stays until the player picks a title:
  - any pick ends it: another title, the one underneath, or none;
  - the pick's own transaction deletes the row, and the pick's log records it.
- **Moderators** can replace it, move the deadline or lift it at any time. Lifting shows the player's own title again.
- **Recharged's moderation acts with the API key**, as a match report does:
  - `GET /shame-titles` lists the titles and who shows one;
  - `PUT /players/{discord_id}/shame-title` sets or changes one, and `""` lifts it;
  - the deadline lies at most 366 days ahead;
  - the moderator's Discord id is required and logged with each change (`RechargedShameTitle` in `dbo.CommandLog`);
  - the key alone still never picks a player's own title.
- **No website screen:** the website has no moderation of its own for it; the table and `dbo.CommandLog` keep the
  history.

## Consequences

- Every reader of a player's title reads one more small row: the profile batch, the editor and the Recharged store.
- Recharged gets three new fields:
  - the style `shame`;
  - `title_locked_until` in the player;
  - `locked_until` in the titles answer.
- After the deadline the title of shame is the selected title in Recharged although it is in no list.
- A leaked key could force titles of shame. It can already rate matches, so the key stays the server's secret, and
  each change is logged with its moderator.
- `ops:shame-title-schema` ran on 2026-12-06 and is deleted, as one-off migrations are
  ([ADR 0014](0014-data-access-on-the-local-database.md)).
