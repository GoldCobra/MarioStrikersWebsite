# 0016: The Recharged API gives the Recharged WFC server MSC rated, behind keys

Status: accepted (2026-11-27), amended 2026-11-28 (the Recharged login,
[ADR 0017](0017-everyone-who-logs-in-gets-a-profile.md); live keys only),
2026-11-29 (the player's title; the title pick in Recharged), 2026-12-03
(futbot rates the reports), 2026-12-04 (the result in the report's answer) and
2026-12-19 (hidden statistics reach the server); its rating part is
superseded by [ADR 0019](0019-website-rates-recharged-reports.md) (2026-12-04: the website rates the reports)

## Context

Recharged, the MSC PC port, has its own online play (Recharged WFC). It is to
take over MSC rated from futbot's Discord queue, with the current ELO system
and one hard reset of MSC at the switch. Its server needs the ratings and the
ranks, and it must deliver match results. It runs elsewhere and reaches the API
from the internet, so what it may do has to hang on a secret that can be
replaced, and nothing it sends may reach SMS or MSBL. The leaderboards are
public already (`/api/leaderboards/msc/elo1v1`); profiles go by player id, not
by Discord id, and the rank ladder is not served at all.

## Decision

- **Routes under `/api/recharged/v1/`** (`modules/recharged/`), versioned for a
  client outside the project: a player's MSC 1v1 rating of the active season by
  Discord id, the rank ladder from `CompetitiveRankThreshold`, match reports and
  their status. The leaderboards stay the public routes. The contract for the
  Recharged team is [docs/recharged-api.md](../recharged-api.md).
- **Keys**: 256 random bits (`rch_live_…`), written by
  `npm run ops:recharged-key` into a file of their own and never printed. The
  server keeps only their SHA-256 (`RECHARGED_API_KEYS`), compares in constant
  time, and the logger redacts the Authorization header. Without keys no route
  exists; a wrong setting is logged and keeps the routes off instead of stopping
  the API. Limits count per key. A key belongs on the Recharged server, never in
  the game client.
- **Live keys only** (since 2026-11-28: the owner started productive right
  away): every report is real and starts as `pending`. The test keys of the
  first two days are gone; their reports stay in the table as `test`, which a
  check constraint ties to the `test` environment so they can never be rated,
  and the API no longer reads them.
- **Reports are stored** in `rocci121_toby.ExternalMatchReport`
  (additive; created 2026-11-27 by a one-off checked migration, deleted once
  applied as ADR 0014 says). Its checks allow MSC 1v1 only, no draw, two
  different Discord ids in `dbo.Player.DiscordID`'s collation and the API's
  match id characters, compared exactly. The same report again is answered with
  the stored one; the same match id with other values is refused (409).
- **The Recharged login** (`POST /players`, since 2026-11-28): the server sends
  a player's Discord access token; the API asks Discord (`GET /oauth2/@me`)
  which application issued it and to whom, accepts only a token of one of
  `RECHARGED_DISCORD_CLIENT_IDS` with `identify`, and gives that account its
  one profile through `dbo.EnsurePlayer` (source `recharged-login`). The token
  is never stored or logged, and a bare Discord id never creates a profile, so a
  key alone cannot either.
- **The player's title** (since 2026-11-29, asked for by the Recharged team):
  `GET /players` and the login's answer carry the player's title in Recharged
  and its look (`title`, `title_style`, as the profile sends a title). Only
  titles that apply to MSC go out, those without a game and the MSC ones; SMS
  and MSBL titles never do (owner, 2026-11-10 and 2026-11-29).
- **Hidden statistics** (asked for by the Recharged team, 2026-12-15): `GET
  /players` and the answers shaped like it carry the rating of a player who hides
  their statistics too, marked by `stats_hidden`. Without it the server could not
  count them: in a Ranked Rush, whose ties go by the opponents' average ELO, they
  were missing from every average. The rating is for the server alone, which
  shows it to nobody. `standings` stay public, so hidden statistics stay out of
  them. This needs recharged-wfc-srv 1.3.37 or later on the Recharged server:
  earlier versions show every `msc_1v1` they get.
- **The season reward level** (owner, 2026-12-07): `msc_1v1` carries
  `season_reward_level`, the MSC level the website's rating card shows, by the
  same rule (`shownRewardLevel` in `competitive/rewards.ts`). It is part of the
  player, so the answer to a match report has the new one at once.
- **The title pick in Recharged** (owner, 2026-11-29): players see and pick
  their titles in Recharged as well (`GET /players/{discord_id}/titles`;
  `PUT /players/title` with the player's Discord access token, checked as at the
  login, so a key alone never changes a title). One rule: a pick applies
  everywhere it is allowed. Recharged's title is its own row,
  `dbo.PlayerRechargedTitle` (shaped like `dbo.PlayerActiveTitle`): a pick in
  Recharged sets both in one transaction and logs `RechargedTitleSelect`; a
  website pick of a title without a game or of MSC sets both, an SMS or MSBL one
  only the website's; "no title" on either side clears both. So a later SMS or
  MSBL pick on the website never takes the title away in Recharged. A one-off
  checked migration created the table and copied every selected title Recharged
  showed, so nothing changed for anyone at the switch; it was deleted once
  applied, as ADR 0014 says.
- **futbot rates the reports** (since 2026-12-03, futbot
  `services/rechargedReports.js`) and stays the only writer of ratings. Each
  pending report becomes a completed rated MSC 1v1 match, as a queue match does,
  completed at the time it is rated (MatchCode
  `recharged:<Id>`; ELO, placement, rank, season rewards, the Discord rank role
  and the legacy mirror for WHR). It counts in the season in which it was
  played, while that season is not finalized. The score is the games each
  player won, as the WFC server sends it (RANKED is one game: 1-0). Each
  report is closed once, as `rated` (with its
  `RatedMatchId`) or `rejected` with a reason (`season_closed`;
  `player_not_found` after 24 hours), which `GET /matches` shows. futbot's own
  MSC queue is off since 2026-12-02; MSC 1v1 started again from the starting
  ELO for everyone in Chill Season 2026, the hard reset at the switch (owner,
  2026-11-27 and 2026-12-03).
- **The result at once** (owner, 2026-12-04: modern online play, the players
  see their new ELO when the match ends): futbot rates a new report about a
  second after it arrives (one loop, which also retries and finishes whatever
  is pending after a restart; each report is rated under the lock the rated
  queue's season transitions take, and the minute tick rates nothing), and
  `POST /matches`
  waits up to `RECHARGED_REPORT_WAIT_MS` (5 s) for that. It then answers with
  `standings`: each player as `GET /players` sends them now, plus the match's
  `elo_before` and `elo_change` (from `CompetitiveRatingChange`, hidden like
  the statistics); `GET /matches` carries them too. The API still only reads
  futbot's tables: it polls its own report row. An answer that shows a report
  rated within the last minute reloads the MSC 1v1 ladder and the players list
  at once, and browsers ask for the MSC 1v1 ladder each time (`no-cache`), so
  the leaderboard is current moments after the match counts (other changes
  within the cache's minute).

## Consequences

- A report changes ratings only through futbot, which posts nothing to Discord
  for it but the rank role; the API only reads futbot's tables.
- futbot's `RatedMatch.MatchCode` holds 24 characters, so the rating step names
  a match after the report's `Id` (`recharged:<Id>`), not after the outside id.
- futbot's `CompetitivePlayerRating.PlacementPlayed` (TINYINT) stops counting
  once a player's 5 placement matches are played (futbot `17744c8`,
  2026-11-27), so automatic reports cannot overflow it.
- A key is replaced by adding the new entry, handing it over and removing the
  old one; each change of `RECHARGED_API_KEYS` restarts the backend.
- A title pick in Recharged counts as the player's activity, like one on the
  website (`dbo.PlayerActiveTitle`'s trigger). The daily title sync, the bots
  and the Discord card stay as they are: they know only the website's title.
