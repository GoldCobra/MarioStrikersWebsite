# 0017: Everyone who logs in gets a profile; one creation procedure; profiles are edited only on the website

Status: accepted (2026-11-28)

## Context

A player profile is a row of `dbo.Player`, found by the Discord user id, and
the website, Robotic Nightmare and futbot share it. The website's login was
open only to members of the Discord server. Twelve pieces of code created
profiles: the website's own batch, futbot's queue insert, the bot's create-club
batch and nine legacy procedures, most of which find the new row again by its
name, which six names share. My Club created a profile for whoever opened it.
`dbo.Player.DiscordID` was unique but its form unchecked, so `/api/profile/me`
still matched five legacy mention forms and had an answer for two profiles of
one account, which the unique index rules out.

The owner decided on 2026-11-28: every player gets exactly one profile, a
member of the server or not; the login creates it; no club path may create one;
profiles are edited only on the website; admins rename players in the Admin
Panel, with 3 to 24 characters.

## Decision

- **One creation routine**, `dbo.EnsurePlayer(@DiscordId, @Name, @Source)`,
  created by `npm run ops:player-identity` (`modules/profile/player-identity.ts`,
  re-runnable, with a dry run). It finds or creates and never changes a profile
  that exists; it locks the Discord id's key range (`UPDLOCK, HOLDLOCK`), so
  parallel calls wait for each other; a creation is logged in `dbo.CommandLog`
  (`EnsurePlayer`, `{discord_id, name, source}`); it answers `(PlayerId,
  Created)`. A Discord id that is not 15 to 20 digits is refused (51100), so is
  a blank source (51101).
- **A check**, `CK_Player_DiscordID`: `DiscordID` is 15 to 20 digits, compared
  byte by byte. Every lookup is one exact match on the bare id.
- **The login is open to every Discord account.** For an account that is not on
  the server, Discord answers the member request with 403 or 404, and the login
  goes on without a nickname and roles. It creates the profile (source
  `website-login`); `POST /api/profile/me` and a save do it again when the login
  could not (`website-profile`). A new profile is named after the nickname
  without a leading club tag, else the global name, else the username, else
  `Player <id>`.
- **The Recharged login uses the same routine** (`POST /api/recharged/v1/players`,
  ADR 0016): the Recharged server sends a player's Discord access token, and
  only a token Discord confirms for Recharged's application finds or creates
  the profile (source `recharged-login`), named by the same rule with the
  nickname from the server's member list.
- **Every account edits its own profile**; the editor refuses nobody for not
  being on the server.
- **Club paths only look up.** My Club and the Admin Panel's club actions need
  an existing profile (`409 PROFILE_REQUIRED` otherwise); the bot's invitation
  buttons already only looked up. My Club shows an account the member list does
  not hold that clubs are for members of the server.
- **Admins rename players** in the Admin Panel (`GET /api/admin/players`,
  `POST /api/admin/players/:playerId/rename`, ADR 0011): trimmed, then 3 to 24
  characters counted as code points, without line breaks or control characters
  (`packages/shared/src/player-names.ts`). Anything else is refused, never cut.
  Only `dbo.Player.Name` changes; history keeps the old name. The site shows it
  for players who are not on the server (ADR 0015). Each rename writes
  a `dbo.CommandLog` row (`WebsiteAdminPlayerRename`) and an audit row
  (`player.rename`).
- **Still members only:** My Club's changes (asked live), the Admin Panel (by
  role) and the player list (ADR 0015).

## Consequences

- Any Discord account that logs in has exactly one profile. One that is not on
  the server is not listed and cannot join a club; the login's rate limit and
  the `CommandLog` source keep such profiles visible.
- Until the bots stop writing profiles their own way, the website keeps its
  retry after a duplicate key: a legacy procedure does not take the procedure's
  lock. Once they have, `packages/shared/src/friend-codes.ts` is the only rule
  set (ADR 0007).
- The editor's answer has no membership field (dropped 2026-11-28): editing does
  not depend on it.
- Leaderboards and My Profile show a new name at once (the leaderboards are
  read again after a rename); the player list, the popup and the Discord card
  keep the server name (ADR 0015).
