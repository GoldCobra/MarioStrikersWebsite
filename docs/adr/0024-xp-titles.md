# 0024: XP titles follow the XP level

Status: accepted (2026-12-20)

## Context

Players climb an XP level in Recharged ([ADR 0022](0022-xp-for-ranked-matches.md)), which only they see. The owner
wants it to unlock player titles (2026-12-20): one every 50 levels, from AMATEUR with the first XP to RECHARGED LEGEND at
level 999, without filling the title list.

Titles are awarded by a sync once a day as unlock rows ([ADR 0008](0008-player-titles.md)), and a selected title that
is no longer offered shows nothing. Both would be wrong here: a level-up is worth showing at once, and a player who
selected an XP title would lose it with the next one.

## Decision

- **A player has one XP title: the highest their level has reached.** `availability.ts` takes it from their XP level,
  so there are no unlock rows and the daily sync awards nothing (`RuleKind` `xp-level`; `ExclusiveLevel` is the level it
  starts at). It is there the moment the XP is written.
- **A selected XP title moves with the level.** `selectedTitle` shows the XP title the player has now, whichever one
  they selected. Nothing is written for that: `PlayerActiveTitle` and `PlayerRechargedTitle` keep the title picked last.
- **Which XP counts** (`store.ts` `givesTitles`, and the same rule in SQL, `repository.ts` `TITLE_XP`): the current
  epoch's total, above 0.
  - From the go-live on, also while XP is switched off: a title stays earned.
  - Before it, only a tester's while the switch is on test. The go-live starts a new epoch, so the test phase's titles
    end with it, without a cleanup.
- **The level stays private.** The batches that read a player's title read their XP too, but only the title leaves
  them. An XP title tells others which 50 levels a player has passed, so it shows only when the player picks it.
- **The titles** are rows like all others (category XP Titles, after the legacy ranks and before the Free Titles). They
  read like Free Titles (owner, 2026-12-20): grey, without a game's ball, so they have no look of their own (`plain`)
  and Recharged shows them too. Their codes name the level (`xp-level-50`), so a name can change.
- **Test unlocks** add the XP titles still ahead of the player, not the ones passed, so a tester's title moves up like
  everyone's.

## Consequences

- A new XP title is one `dbo.PlayerTitle` row with its level; every player past it has it at once.
- A change of the level curve moves the titles with the levels. A curve still ships only when no player would lose a
  level (ADR 0022).
- A title list read before a level-up can still name the XP title the level has passed, in Recharged or in an open
  profile editor. Picking that one picks the XP title the player has now (`pickedTitleCode`); one still ahead is refused
  like any title that is not theirs.
- N-TIME WORLD CHAMPION and the legacy ranks keep their rule: a lower one that is selected shows nothing once a higher
  one is unlocked.
