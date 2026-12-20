# 0022: XP for RANKED matches, kept by the website in a ledger

Status: accepted (2026-12-09); a max level of 999 with a new curve since 2026-12-20; extended by
[0024](0024-xp-titles.md) (XP titles)

## Context

The owner wants an XP level for Recharged. Its rules (2026-12-09):

- The level is private: only the player sees their own.
- It runs from 1 to 999, and 999 takes about two years at four hours a day (2026-12-20; first 9999 in about five years
  at eight hours a day).
- XP comes only from RANKED matches. Winners and losers both earn.
- There is no XP without a match: the daily bonus rides on the first match of the day.
- XP is never taken back, so a level never drops.
- A switch turns it off, on for testers, or on for everyone.
- MY PROFILE shows the level and the XP inside it ("420/650").
- Its rewards are cosmetic (XP titles since 2026-12-20), and every rule must stay changeable.

Recharged WFC already reports every RANKED match to the API, which rates it in the same request
([ADR 0019](0019-website-rates-recharged-reports.md)).

## Decision

- **The website computes and keeps XP** from the reports it rates. The Recharged API carries it in the login, in
  `GET /players/{discord_id}/xp`, and in a rated report's `xp`.
  - The report's `xp` sits beside `standings`, never inside them, with one side per player. `standings` stay public, so
    the WFC server can keep showing them to both players; each `xp` side is for its own player only.
  - The WFC server sends nothing new for XP to work.
  - Three optional report fields make it fairer: `forfeit`, `duration_seconds` and `ruleset`.
  - `duration_seconds` and `ruleset` serve XP only, so a malformed one is left out (logged) and never fails the report.
  - No client and no request can set an amount.
- **Rules and the level curve are versions in code** (`modules/xp/rules.ts`, `curve.ts`), pure decisions:
  - 30 XP for a match, 10 per goal (counted up to 10 for the winner, 9 for the loser) and 50 for a win;
  - the day's first three matches count double, and the first also gives +100;
  - half XP from the 5th match against the same opponent within 24 hours, and for a quick match (a report without a
    duration that ends within 3 minutes of the player's previous one);
  - nothing for the player who forfeits, and nothing for a match under 60 seconds;
  - the XP day changes at 00:00 UTC.

  A rule change is a new version from a start time (by `played_at`), never an edit of the version in force. A curve
  change ships only when no player would lose a level, and it recomputes the stored levels. Curve version 2
  (2026-12-20) costs 350 XP per level for 1-24, 1,000 for 25-99, 1,950 for 100-249, 2,600 for 250-499 and 3,250 for
  500-998; level 999 is the top at 2,647,650 XP.
- **A ledger:**
  - `dbo.PlayerXpEntry` holds one entry per epoch, player, kind and source (`recharged:<report id>`), never changed, with
    the parts, rules version and levels before and after.
  - `dbo.PlayerXp` holds the total per epoch and player.
  - The database itself keeps one entry per source, one daily bonus per day (day slot 1, unique), no doubled boost
    slot, and no negative XP.
- **When it is written:**
  - right after a rating's commit (`createSqlRechargedStore`'s `afterRated` → `awardAfterRating`), one transaction per
    player; a failure is logged and never touches the rating;
  - the job `xp` (`COMPETITIVE_JOBS`, every minute) writes what a failed step left out, from the last 7 days. It runs
    beside the season steps, like WHR, so it can never hold one up;
  - a match counts once its rated match is completed. A match staff roll back later keeps its XP (owner's decision).
- **Locks:**
  - An award reads the switch row `WITH (HOLDLOCK, NOWAIT)`, so a switch waits for running awards (the club mode's
    pattern). An award never waits itself: if the row is locked, the catch-up writes it.
  - It locks the player's total `WITH (UPDLOCK, HOLDLOCK)`, so one player's awards run one at a time.
- **The switch:** `dbo.XpSystemState` holds `off`, `test` or `on`, with the epoch and two times; testers are in
  `dbo.XpTester`.
  - Before the go-live (epoch 0), the Admin Panel offers off, test and **Go live**. Go live is a typed confirmation: it
    starts epoch 1 and sets the mode to on, so everyone, testers too, starts at level 1.
  - A match earns XP only when all of these hold:
    - the player sees XP;
    - in test mode, the report was rated after the player was added as a tester;
    - the report was rated after the last mode change;
    - the match was played after the epoch started.

    Off means off, and nothing is paid retroactively.
  - Every change is in the admin audit log.
- **Private:**
  - XP is never part of the shared profile data: `/api/profile/me`, the public profile, the popup and the Discord card.
  - MY PROFILE on `/profile` shows the player's own XP from its session-only statistics (`/api/profile/me/stats`).
  - In Recharged, the WFC server shows each player only their own.
- **Schema:** additive, by the one-off `ops:xp-schema` (applied 2026-12-09). Four new tables without foreign keys to
  the legacy ones, and three nullable columns on `rocci121_toby.ExternalMatchReport`.
- **Integrity:** `ops:xp-check` compares every total with the ledger and the curve, the day slots, and the counted
  matches still without XP. It reads only; with `--apply` it writes missing XP and sets wrong totals to the ledger.

## Consequences

- Every rated report costs two short transactions more (a few milliseconds).
- Recharged's answers gain `xp` (`null` while XP is off for the player), and its reports may carry the three new
  fields.
- XP is decided in the order reports are rated. A late report (for example one that waited for a player's first
  login) does not change entries already written, which are final, so a halving it would have caused stays out.
- A cheater keeps the XP of a match staff roll back. Taking XP back would be a deliberate exception: a correction entry
  and the change of `CK_PlayerXpEntry_Xp`.
- New XP sources (events, challenges, a ranked 2v2) are new rules versions or entry kinds, with no new tables. A
  ranked 2v2 is told apart by the report's mode, never by the number of participants: a local guest has no
  participant row.
- A future merge of two player rows must move their XP rows too.
- `ops:xp-schema` ran on 2026-12-09 and is deleted, as one-off migrations are
  ([ADR 0014](0014-data-access-on-the-local-database.md)).
