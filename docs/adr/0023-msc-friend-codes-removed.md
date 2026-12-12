# 0023: MSC friend codes are no longer kept; profiles hold the Switch code

Status: accepted (2026-12-12)

## Context

A profile held one Switch friend code and up to three MSC (Mario Strikers Charged) friend codes, each with a
region (PAL, NTSC-U; older NTSC-J/K) and a platform (Recharged, Wii, Wii U) in `dbo.FriendCodes.Label`. The
website's profile editor, the player popup, the Discord card and robotic_nightmare's `/profile` commands showed
and wrote them. Recharged, the PC port the community plays MSC online with, has its own friends and finds a player
by name or Discord username, so nobody needs an MSC friend code any more. The owner decided to remove them
completely: from the website, the bots and the database (2026-12-12).

## Decision

- **Profiles keep one Switch friend code** (`dbo.FriendCodes`, GameType 3, region `SW`). Nothing reads, shows or
  writes an MSC code:
  - the profile editor has the title, the country and the Switch code; `PUT /api/profile/me/editable` takes
    `{ country, switch_code, title }` and leaves out the `msc_codes` a page from before may still send;
  - a player profile's `friend_codes` is `{ switch }`; the popup and the Discord card show the Switch code only;
  - the editor's and the profile's reads ask for GameType 3 only, and no statement names `Label`;
  - robotic_nightmare's `/profile set-friendcodes` opens the Switch code's form at once.
- **The database follows** (owner's OK, backup first, one checked transaction): every MSC row goes, then the
  MSC-only column `Label`, the MSC parts of `AddFriendCode`, `UpdateFriendCode`, `RemoveFriendCode` and
  `GetProfile`, and the old `FriendCodes` backup tables. Until then a default fills `Label` for the Switch codes
  the website inserts.

## Consequences

- An MSC code saved before is gone for good; nobody can add one again.
- The privacy policy names the Switch friend code only.
