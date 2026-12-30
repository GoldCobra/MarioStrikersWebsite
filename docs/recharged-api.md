# Recharged API (v1)

The API the Recharged WFC server uses for MSC rated on mariostrikers.gg: a
player's title, rating, rank and season reward level, the titles they can pick,
the titles of shame its moderators force on players, the rank ladder, match
results, and each player's own XP level
([ADR 0016](adr/0016-recharged-api-with-keys.md),
[ADR 0019](adr/0019-website-rates-recharged-reports.md),
[ADR 0021](adr/0021-titles-of-shame.md),
[ADR 0022](adr/0022-xp-for-ranked-matches.md)).

**Rating:** a report is rated in the same request that delivers it: it becomes
a rated MSC 1v1 match of the season in which it was played (ELO, placement,
rank, wins and losses), and the answer to `POST /matches` carries both
players' new rating, so the game can show it when the match ends;
`GET /players` shows the same. Only in rare cases does a report stay `pending`
for a short while and get rated as soon as it can be: right at a season's start
until the new season is activated (a minute at most), while a player has no
profile yet, or during a short database problem.

**Placement (MSC 1v1):** a new player starts unranked at 1000 ELO, the middle of
the ladder. The first placement match moves the rating the most, each one less
(K 200, 175, 150, 125, 100), and placement alone reaches at most 1500
(Diamond I).

**After placement** the player has a rank, and every match moves the rating by
K x (result - win chance): the result is 1 for a win and 0 for a loss, the win
chance is 1 / (1 + 10^((opponent - own ELO) / 400)). K goes by the player's own
ELO: 40 below 1250, 36 below 1550, 32 below 1750, 24 above (since 2026-12-08,
09:00 UTC; 64, 52, 40 and 32 before). So a win against an equal opponent gives
20, 18, 16 or 12.

## Access

- Base URL: `https://mariostrikers.gg/api/recharged/v1` (HTTPS only).
- Every request sends the key: `Authorization: Bearer <key>` (`rch_live_…`).
  Everything it sends is real: a report is rated in the request that delivers
  it.
- Keep the key on the Recharged server only: never in the game client, a
  repository or a log. A key that may have leaked is replaced on request; the
  new key works alongside the old one until the old one is removed.
- The Discord ids you send must come from Recharged's Discord login, so they are
  the players' verified accounts.
- Answers are JSON with snake_case keys and `Cache-Control: no-store`.
- Limits per key and minute: `POST /players` 120, `GET /players` 600,
  `GET /players/…/titles` 600, `GET /players/…/xp` 600, `PUT /players/title` 120, `GET /ranks` 60,
  `POST /matches` 120, `GET /matches` 600, `GET /shame-titles` 60,
  `PUT /players/…/shame-title` 120. The `x-ratelimit-*` headers show the
  state; beyond a limit the answer is `429` with `retry-after`.

## Errors

Every error is `{ "error": "<message>", "code": "<CODE>" }`; a `429` also has
`retryAfter`. Tell errors apart by `code`, not only by status: a wrong key and
a refused Discord token are both `401`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | A value breaks a rule; the message names the field |
| 400 | `FST_ERR_CTP_INVALID_JSON_BODY`, `FST_ERR_CTP_EMPTY_JSON_BODY` | The body is not valid JSON, or empty |
| 401 | `INVALID_API_KEY` | No key, or not a valid one |
| 401 | `INVALID_DISCORD_TOKEN` | Login, title pick: Discord does not accept the access token, or it lacks `identify` |
| 403 | `WRONG_DISCORD_APPLICATION` | Login, title pick: the access token was issued to another Discord application |
| 404 | `PLAYER_NOT_FOUND` | No player is linked to this Discord account |
| 404 | `MATCH_NOT_FOUND` | No report with this `match_id` |
| 404 | `NOT_FOUND` | Unknown path |
| 409 | `MATCH_ID_CONFLICT` | The `match_id` was already reported with other values |
| 409 | `TITLE_LOCKED` | Title pick: a moderator's title of shame keeps the player's title until `title_locked_until` |
| 413 | `FST_ERR_CTP_BODY_TOO_LARGE` | The body is larger than 16 KB |
| 415 | `UNSUPPORTED_MEDIA_TYPE`, `FST_ERR_CTP_INVALID_MEDIA_TYPE` | A report, a login, a title pick or a title of shame not sent as `application/json` |
| 422 | `TITLE_NOT_AVAILABLE` | Title pick: the player cannot pick this title in Recharged. Title of shame: the code is no title of shame |
| 429 | `RATE_LIMITED` | Over the limit |
| 500 | `INTERNAL` | Our side failed; try again later |
| 503 | `DISCORD_UNAVAILABLE` | Login, title pick: Discord could not be asked; try again |

## POST /players (Discord login)

Gives a player who logs in with Discord in Recharged their player profile on
mariostrikers.gg: the one they have, or a new one at their first login. It is
the same profile the website's own login gives every Discord account
([ADR 0017](adr/0017-everyone-who-logs-in-gets-a-profile.md)).

```http
POST /api/recharged/v1/players
Authorization: Bearer rch_live_…
Content-Type: application/json

{ "discord_access_token": "<the player's Discord access token>" }
```

1. Recharged logs the player in with its own Discord application (OAuth2,
   scope `identify`).
2. Right after the login the Recharged **server** sends the player's access
   token here. Never the game client: the key must not leave the server.
3. We ask Discord (`GET /oauth2/@me`) whose token it is and which application
   it was issued to. Only a token of Recharged's application (its client id is
   registered with us), with `identify`, of a user (not a bot) counts.
4. That Discord account's profile is found, or created with the account's
   name: the server nickname (without a club tag) for members of our Discord
   server, else the display name, else the username.

The answer is the player as `GET /players/{discord_id}` gives it, with
`created`: `201` when the profile was created now, `200` when it existed, and
`xp`: the player's own XP (see [XP](#xp)), `null` while XP is off for them. A
login can therefore be repeated safely.

```json
{
  "created": true,
  "player": {
    "discord_id": "329703291980087296",
    "player_id": 2600,
    "name": "Anosch",
    "title": "",
    "title_style": "",
    "title_locked_until": null,
    "stats_hidden": false,
    "msc_1v1": {
      "season": { "id": 4, "name": "Chill Season 2026", "ends_at": "2027-03-03T08:00:00.000Z" },
      "elo": 1000,
      "rank": { "number": 0, "name": "Unranked" },
      "placement": { "played": 0, "required": 5, "complete": false },
      "season_reward_level": { "number": 0, "name": "Unranked", "wins": 0, "required": 5 },
      "wins": 0,
      "losses": 0
    }
  },
  "xp": null
}
```

- The token is used for this one question to Discord and is never stored or
  logged. Send it only in the body (never in a URL), and do not keep it longer
  than your login needs it.
- A Discord id alone never creates a profile, only a token Discord confirms.
  So a leaked key cannot create profiles.

## GET /players/{discord_id}

A player's title and MSC 1v1 rating in the current season.

```http
GET /api/recharged/v1/players/195905866527014912
Authorization: Bearer rch_live_…
```

```json
{
  "player": {
    "discord_id": "195905866527014912",
    "player_id": 223,
    "name": "GoldCobra",
    "title": "RECHARGED DEV",
    "title_style": "developer",
    "title_locked_until": null,
    "stats_hidden": false,
    "msc_1v1": {
      "season": { "id": 3, "name": "Dusk Season 2026", "ends_at": "2026-12-02T08:00:00.000Z" },
      "elo": 812,
      "rank": { "number": 5, "name": "Silver II" },
      "placement": { "played": 5, "required": 5, "complete": true },
      "season_reward_level": { "number": 2, "name": "Silver", "wins": 3, "required": 5 },
      "wins": 12,
      "losses": 7
    }
  }
}
```

- `title` is the player's title in Recharged, in FULL CAPS, as the website
  shows it: the last one they picked, in Recharged (`PUT /players/title`) or on
  mariostrikers.gg. Only titles that apply to MSC count: every title without a
  game (Free Titles, the WFC titles from before 2014, Developer Titles, Legacy
  Ranks, XP titles) and the MSC ones (MSL, N-TIME WORLD CHAMPION, Competitive
  Season, Tournament, HOT FRIDAY). An XP title moves up with the player's level
  on its own, see [XP titles](#xp-titles). A player who then picks an SMS or MSBL
  title on the website keeps this one here. Without a title, `title` and
  `title_style` are `""`. A title of shame a moderator forced on the player shows
  in place of their title, see [Titles of shame](#titles-of-shame-moderation).
- `title_style` is the title's look on the website: `free`, `special`,
  `developer`, `legacy`, `msl-world`, `msl`, `season`, `tournament`,
  `tournament-x5`, `hot-friday`, `shame` (`plain` for a category without a look
  of its own, such as the XP titles). Colours and glows:
  `.player-title.is-look-<style>` in
  [player-popup.css](../apps/web/src/styles/player-popup.css); `shame` is
  `#8b5e34` without a glow, `plain` the Free Titles' grey.
- `title_locked_until` is set while a title of shame keeps the player from
  changing their title (ISO 8601, UTC), `null` otherwise.
- `msc_1v1` is `null` between two seasons.
- `stats_hidden` is `true` when the player hides their statistics. `msc_1v1`
  still has their rating then, for your server alone, so that matchmaking and
  averages (the opponents' ELO of a Ranked Rush) count them like everyone.
  Never show it or send it to a game or launcher. Mind averages too: over a
  single opponent, the average is that player's ELO.
- A player without a rated MSC 1v1 match this season has rank 0 (`Unranked`),
  the starting ELO and `placement.played` 0.
- During placement the rank stays 0; afterwards it is the highest rank whose
  `min_elo` the ELO reaches (see `/ranks`).
- `season_reward_level` is the MSC season reward level as the website shows it,
  e.g. `Silver 3/5`: `number` 1 Bronze, 2 Silver, 3 Gold, 4 Platinum,
  5 Diamond, 6 Master, 7 Strikers Titan, its `name`, and how many of the
  `required` wins the player has. Each level takes 5 wins at that rank or
  higher, one level after the other. A finished level stays at 5 of 5 until
  the first win toward the next one. During placement it is 0 (`Unranked`);
  the website then shows the placement matches (`placement`) instead.
- `elo` is rounded to a whole number. `wins` and `losses` count rated matches
  this season.

## GET /players/{discord_id}/titles

The titles the player can pick in Recharged, and the one they show there.

```http
GET /api/recharged/v1/players/195905866527014912/titles
Authorization: Bearer rch_live_…
```

```json
{
  "selected": "recharged-dev",
  "locked_until": null,
  "titles": [
    { "code": "recharged-dev", "title": "RECHARGED DEV", "title_style": "developer" },
    { "code": "tournament-winner-msc", "title": "TOURNAMENT WINNER", "title_style": "tournament" },
    { "code": "legacy-legend", "title": "LEGACY LEGEND", "title_style": "legacy" },
    { "code": "three-ghosts", "title": "3 GHOSTS", "title_style": "free" }
  ]
}
```

- `titles` are the player's titles that apply to MSC (as for `title` above), in
  the order of the website's title list. Everyone has the Free Titles; the
  others come from what the player has won, and the XP title from their XP
  level. The example is shortened.
- `selected` is the `code` of the title `GET /players` sends; `""` for none.
  While a title of shame shows, it is that title's code, which is in no list.
- `locked_until` is `title_locked_until` of `GET /players`: while it is set,
  the player cannot pick a title.
- `title` and `title_style` are as in `GET /players`.

## PUT /players/title (title pick)

The player picks their title in Recharged. Like the login, it acts for the
player whose Discord access token your **server** sends; the key alone never
changes a title.

```http
PUT /api/recharged/v1/players/title
Authorization: Bearer rch_live_…
Content-Type: application/json

{ "discord_access_token": "<the player's Discord access token>", "title": "tournament-winner-msc" }
```

- `title` is a `code` from `GET /players/{discord_id}/titles`, or `""` for no
  title.
- The pick becomes the player's title everywhere: in Recharged, on
  mariostrikers.gg and on Discord.
- The answer is the player as `GET /players/{discord_id}` gives it, with the
  new title. The same pick again changes nothing and gets the same answer.
- A title the player cannot pick in Recharged (an SMS or MSBL title, one they
  have not won, an unknown code) gets `422 TITLE_NOT_AVAILABLE`; nothing
  changes. An XP title their level has passed, from a list read before the
  level-up, picks the one they have now.
- While a title of shame's deadline is ahead (`title_locked_until`), every
  pick gets `409 TITLE_LOCKED`; nothing changes. After the deadline the next
  pick ends the title of shame, whatever it picks (even the title the player
  had before, or `""`).
- Discord is asked about the token as at the login, with the same `401`, `403`
  and `503` answers; the token is never stored or logged. A Discord account
  without a profile gets `404 PLAYER_NOT_FOUND`: log the player in first
  (`POST /players`).

## Titles of shame (moderation)

Recharged's moderators can force a title of shame on a player who plays
unfairly, until a deadline they set. It shows in place of the player's title
everywhere: in Recharged, on mariostrikers.gg and on Discord. Until the
deadline the player cannot change their title, neither in Recharged nor on the
website. Afterwards the title of shame stays until the player picks a title,
which ends it. Nobody can pick a title of shame. The player's own title stays
underneath and shows again once the title of shame ends.

These routes act with the key alone, like a match report: your admin area
decides who may moderate. Send the moderator's Discord id with each change; it
is logged with it.

### GET /shame-titles

The titles of shame a moderator can force, and every player who shows one, the
newest change first.

```json
{
  "titles": [
    { "code": "skill-not-found", "title": "SKILL NOT FOUND", "title_style": "shame" },
    { "code": "low-skill-high-cheese", "title": "LOW SKILL, HIGH CHEESE", "title_style": "shame" }
  ],
  "players": [
    {
      "discord_id": "300000000000004242",
      "player_id": 4242,
      "name": "Cheap Cheese",
      "code": "skill-not-found",
      "title": "SKILL NOT FOUND",
      "title_style": "shame",
      "locked_until": "2026-12-20T18:00:00.000Z",
      "locked": true,
      "reason": "Boo deke goals, watched the replay",
      "moderator_discord_id": "300000000000000777",
      "assigned_at": "2026-12-06T14:00:00.000Z"
    }
  ]
}
```

- The example is shortened: there are six titles of shame.
- `locked` is `false` once the deadline has passed: the player can change
  their title, and the title of shame shows until they do.
- `assigned_at` is the time of the last change.

### PUT /players/{discord_id}/shame-title

Forces a title of shame on the player, changes it, or lifts it.

```http
PUT /api/recharged/v1/players/300000000000004242/shame-title
Authorization: Bearer rch_live_…
Content-Type: application/json

{
  "title": "skill-not-found",
  "locked_until": "2026-12-20T18:00:00Z",
  "moderator_discord_id": "300000000000000777",
  "reason": "Boo deke goals, watched the replay"
}
```

| Field | Rule |
| --- | --- |
| `title` | A `code` from `GET /shame-titles`, or `""` to lift the player's title of shame |
| `locked_until` | Until when the player cannot change their title: ISO 8601 with seconds and an offset, in the future and at most 366 days ahead; stored in whole seconds. Needed unless `title` is `""` |
| `moderator_discord_id` | The moderator's Discord id, as a string of 15 to 20 digits |
| `reason` | Optional: why, for the moderators, at most 200 characters |

- The answer is the player as `GET /players/{discord_id}` gives it, with the
  title they show now and `title_locked_until`.
- A new title, deadline or reason replaces the player's title of shame (to
  shorten or extend it). The same values again change nothing and get the same
  answer. `""` lifts it at once; lifting a player without one changes nothing.
- A code that is no title of shame gets `422 TITLE_NOT_AVAILABLE`; a Discord
  account without a profile `404 PLAYER_NOT_FOUND`. Nothing changes.

## GET /ranks

The rank ladder.

```json
{
  "default_elo": 1000,
  "placement_matches": 5,
  "ranks": [
    { "number": 0, "name": "Unranked", "tier": "Unranked", "min_elo": 500 },
    { "number": 1, "name": "Bronze I", "tier": "Bronze", "min_elo": 500 },
    { "number": 2, "name": "Bronze II", "tier": "Bronze", "min_elo": 570 },
    { "number": 19, "name": "Strikers Titan", "tier": "Titan", "min_elo": 2015 }
  ]
}
```

The example is shortened; the answer lists every rank from 0 to 19.
`default_elo` is where a new MSC 1v1 player starts in the active season (1000
from Chill Season 2026 on); rank 0's `min_elo` is the floor no rating falls
below.

## POST /matches

Reports one RANKED match as soon as it is decided, and answers with its
result: both players' new rating.

```http
POST /api/recharged/v1/matches
Authorization: Bearer rch_live_…
Content-Type: application/json

{
  "match_id": "wfc-2026-11-27-000123",
  "played_at": "2026-11-27T18:04:11Z",
  "player1": { "discord_id": "195905866527014912", "score": 1, "goals": 10 },
  "player2": { "discord_id": "329703291980087296", "score": 0, "goals": 7 },
  "duration_seconds": 312,
  "ruleset": "ranked-ft10-bo1"
}
```

| Field | Rule |
| --- | --- |
| `match_id` | Your id of the match: 1 to 64 letters, digits or `. _ : -`, starting with a letter or digit; exact (case-sensitive) |
| `played_at` | When the match ended: ISO 8601 with seconds and an offset (`Z` or `+02:00`); at most 5 minutes ahead of our clock and 30 days back; stored in whole seconds |
| `player1`, `player2` | `discord_id`: the player's Discord id as a string of 15 to 20 digits; `score`: the games the player won, a whole number 0 to 99 (RANKED is one game: 1 and 0); `goals` (optional, for both players or neither): the goals the player scored, a whole number 0 to 99; in a one-game match played to the end the winner scored more. Two different players, never a draw |
| `forfeit` (optional) | `"player1"` or `"player2"`: the player who gave up (pause menu) or left the match; it must name the loser (else `400`). Leave it out (or `null`) when the match was played to the end. With `forfeit`, `goals` are the real goals at that moment, so the winner may have fewer |
| `duration_seconds` (optional, XP only) | The match's length from kick-off to the end (the last goal or the forfeit), without the lobby and results screens: a whole number 0 to 7200 |
| `ruleset` (optional, XP only) | Your name for the RANKED rules the match used: 1 to 64 letters, digits or `. _ : -`; change it whenever the official RANKED rules change |

Please send `goals`: a win without a goal against (10-0) counts toward the
season award Sweep Specialist, which MSC has only by goals, and goals earn XP.
`forfeit` and `duration_seconds` make XP fair: the player who forfeits earns
none, and a match under 60 seconds earns nobody any. A forfeit is a loss for
the rating, as before. The same `match_id` with another `forfeit` is another
result (`409`); a report first sent without `forfeit` keeps that, and a
repeat that adds one is answered as the same report. `duration_seconds` and
`ruleset` are kept from the first delivery. They serve XP only, so one that
breaks its rule is left out (stored and echoed as `null`, and logged) instead
of failing the report.

The report is rated in the same request, and the answer carries the result:

```json
{
  "created": true,
  "report": {
    "match_id": "wfc-2026-11-27-000123",
    "environment": "live",
    "status": "rated",
    "played_at": "2026-11-27T18:04:11.000Z",
    "received_at": "2026-11-27T18:04:12.532Z",
    "processed_at": "2026-11-27T18:04:13.104Z",
    "reject_reason": null,
    "player1": { "discord_id": "195905866527014912", "score": 1, "goals": 10 },
    "player2": { "discord_id": "329703291980087296", "score": 0, "goals": 7 },
    "forfeit": null,
    "duration_seconds": 312,
    "ruleset": "ranked-ft10-bo1"
  },
  "standings": {
    "player1": {
      "player": {
        "discord_id": "195905866527014912",
        "player_id": 223,
        "name": "GoldCobra",
        "title": "RECHARGED DEV",
        "title_style": "developer",
        "title_locked_until": null,
        "stats_hidden": false,
        "msc_1v1": {
          "season": { "id": 4, "name": "Chill Season 2026", "ends_at": "2027-03-03T08:00:00.000Z" },
          "elo": 1100,
          "rank": { "number": 0, "name": "Unranked" },
          "placement": { "played": 1, "required": 5, "complete": false },
          "season_reward_level": { "number": 0, "name": "Unranked", "wins": 0, "required": 5 },
          "wins": 1,
          "losses": 0
        }
      },
      "elo_before": 1000,
      "elo_change": 100
    },
    "player2": {
      "player": { "discord_id": "329703291980087296", "player_id": 2441, "...": "as above" },
      "elo_before": 1000,
      "elo_change": -100
    }
  },
  "xp": {
    "player1": { "status": "awarded", "gained": 460, "...": "see XP" },
    "player2": null
  }
}
```

- `201` when the report is new, `200` when the same report came before
  (`"created": false`, nothing changed, the same answer). A delivery can be
  repeated safely, for example after a timeout. The same `match_id` with
  other values is refused with `409`.
- `status` is `rated` (the match counts), `rejected` (it does not, see
  below), or in the rare cases above `pending`: then `standings` is `null`;
  read the report again with `GET /matches` a little later.
- `standings` is set only for a `rated` report, and is `null` there too in the
  rare case it could not be read: then read `GET /matches` again. Each side's
  `player` is what `GET /players/{discord_id}` answers now, so it can replace
  the player data you keep (the new ELO, rank, placement, season reward level
  and title).
  `elo_before` and `elo_change` are the match's: the ELO before it and the
  change, as the whole numbers shown (right after the match,
  `elo_before + elo_change` is the player's `elo`; later matches move `elo`
  on). Both are `null` once staff took the match back.
- A player who hides their statistics has `msc_1v1`, `elo_before` and
  `elo_change` `null` in `standings`, which both players may see. Keep the
  rating you have of them and read the new one with
  `GET /players/{discord_id}`.
- `xp` sits beside `standings`, never inside them: `standings` is public and
  may be shown to both players, while `xp.player1` is only player 1's to see
  and `xp.player2` only player 2's (see [XP](#xp)). `xp` is `null` whenever
  `standings` is, and rarely also for a rated report whose XP could not be
  read (then read `GET /matches` again in a few seconds); a side is `null`
  while XP is off for that player.
- A match counts in the season in which it was played (`played_at`), until
  that season is finalized one hour after its end.
- `reject_reason` is `null` unless the report was rejected:

| `reject_reason` | When |
| --- | --- |
| `season_closed` | The match was played between two seasons, or in a season that is finalized already |
| `player_not_found` | A Discord id has no player profile, still 24 hours after the report arrived: log the player in first (`POST /players`) |

A rejected report stays rejected; sending it again answers with the stored
report. `environment` is always `live`.

## GET /matches/{match_id}

A stored report, as `POST /matches` answers it (without `created`):
`standings` and `xp` once it is rated.

## XP

Every RANKED match gives XP, win or loss. With it each player climbs their own
**XP level**, from 1 to 999, and the level unlocks player titles. This section
is the whole system ([ADR 0022](adr/0022-xp-for-ranked-matches.md),
[ADR 0024](adr/0024-xp-titles.md)):

- The system: [how XP works](#how-xp-works), [what gives XP](#what-gives-xp),
  [XP levels](#xp-levels), [XP titles](#xp-titles).
- Your side: [what the Recharged team builds](#what-the-recharged-team-builds),
  [testing XP](#testing-xp).
- The contract: [the XP object](#the-xp-object),
  [the XP of a match](#the-xp-of-a-match),
  [GET /players/{discord_id}/xp](#get-playersdiscord_idxp).

### How XP works

- **Only RANKED matches give XP**, 1v1 for now. No other mode does, and neither
  does logging in or starting the game.
- **We calculate and store it** from the reports you send
  ([POST /matches](#post-matches)); the game and the WFC server calculate
  nothing. The login, the answer to every rated match and
  `GET /players/{discord_id}/xp` carry it.
- **The level is private.** Show each player only their own, never to opponents,
  in lobbies or on leaderboards.
- **Only players logged in with Discord earn XP.** A match you do not report
  gives nobody any.
- **XP is never taken back**, so a level never drops. A match staff take back
  keeps its XP.
- **GoldCobra controls the switch:** off, test (testers only, for matches rated
  after they were added) or on for everyone. While XP is off for a player, their
  XP is `null`: show nothing about XP then, and do not ask again.
- **At the go-live everyone starts at level 1** with 0 XP, testers too.

### What gives XP

| Per RANKED match | XP |
| --- | --- |
| Match | 30 |
| Each goal the player scored (counted up to 10 for the winner, 9 for the loser) | 10 |
| Win | 50 |

- **Double XP** for the player's first three RANKED matches of the day.
- **+100 daily bonus** for the first of them. A match the player forfeits, or
  one under 60 seconds, uses up neither.
- **Half XP** from the 5th match against the same opponent within 24 hours, and
  for a match that ends less than 3 minutes after the player's previous one
  while the report has no `duration_seconds`. Both together leave a quarter,
  rounded down; the +100 bonus is never halved.
- **No XP** for the player who forfeits, and none for a match under 60 seconds.
- The XP day changes at 00:00 UTC.
- XP is decided in the order reports are rated: a report that arrives late (for
  example after waiting for a player's first login) does not change the XP of
  matches written before it.

| Example | 1st match of the day | 2nd and 3rd | From the 4th on |
| --- | --- | --- | --- |
| Win with 10 goals | 460 | 360 | 180 |
| Loss with 7 goals | 300 | 200 | 100 |
| Loss without a goal | 160 | 60 | 30 |

### XP levels

| Level | XP to the next level |
| --- | --- |
| 1-24 | 350 |
| 25-99 | 1,000 |
| 100-249 | 1,950 |
| 250-499 | 2,600 |
| 500-998 | 3,250 |
| 999 | the top level; XP keeps counting |

Level 999 takes 2,647,650 XP, about two years at four hours a day. Take the
numbers from the answers (`max_level`, `xp_for_level`) and keep none of them in
the game: they can change.

### XP titles

The level gives the player a title, a new one every 50 levels:

| Level | Title |
| --- | --- |
| 1 (with the first XP) | AMATEUR |
| 50 | WARMED UP |
| 100 | STARTING LINEUP |
| 150 | TEAM PLAYER |
| 200 | PLAYMAKER |
| 250 | FENCE CRASHER |
| 300 | CROWD FAVORITE |
| 350 | STADIUM REGULAR |
| 400 | KRITTER'S NIGHTMARE |
| 450 | TEAM CAPTAIN |
| 500 | HALF-TIME HERO |
| 550 | FULLY CHARGED |
| 600 | PITCH VETERAN |
| 650 | SUDDEN DEATH ADDICT |
| 700 | NEVER SUBBED OFF |
| 750 | UNSTOPPABLE |
| 800 | STADIUM ICON |
| 850 | BORN TO STRIKE |
| 900 | PITCH MENACE |
| 950 | THE FINAL BLOW |
| 999 | RECHARGED LEGEND |

- From their first XP on, a player has exactly one XP title: the highest their
  level has reached. It is in `GET /players/{discord_id}/titles`, after the
  legacy ranks and before the Free Titles, and looks like those (`title_style`
  `plain`, grey). Its `code` starts with `xp-level-` (`xp-level-50`) and never
  changes; the name can, so take it from the answer.
- It is there as soon as the match's XP is (`status` `awarded`). After a LEVEL UP,
  read the titles again: another XP title than before is a newly unlocked one.
- A player who has picked their XP title keeps it up to date without a new pick:
  once the level gives the next one, `title` is that one everywhere, also in the
  `standings` of the same match.
- The title list is for the player it belongs to, like their XP. Others see an XP
  title only once the player has picked it.
- In test mode, testers get XP titles too; they end with the go-live, like the
  test phase's XP.
- Titles are the only thing the level unlocks so far.

### What the Recharged team builds

In the game, where each player sees only their own XP:

1. Menu or profile: "XP LEVEL" with the level (named like this so nobody mixes it
   up with the season reward level) and `xp_in_level/xp_for_level`, e.g.
   `40/350`; `MAX` when `xp_for_level` is `null`.
2. After a RANKED match: `+gained XP`, and LEVEL UP when
   `level_after > level_before`, with the new title when there is one.
3. Optional, before a match: a hint that the next RANKED match gives the +100
   daily bonus, while `daily_bonus_available` is true.
4. Nothing about XP when `xp` is `null`.

On the WFC server:

1. Give `xp.player1` only to player 1 and `xp.player2` only to player 2; never
   forward `xp` as a whole (`standings` stays public).
2. Send `goals`, `duration_seconds` and `ruleset` in every report, and `forfeit`
   when a player gives up or leaves ([POST /matches](#post-matches)).
3. Keep each player's `xp` from the login and from every match answer.
   - For `pending`, read `GET /matches/{match_id}` once after about a minute.
   - Refresh with `GET /players/{discord_id}/xp` when the profile opens or after
     `xp_day_ends_at`.
4. After a LEVEL UP, read `GET /players/{discord_id}/titles` again: it may hold a
   new [XP title](#xp-titles).

### The XP object

`POST /players`' `xp`, `GET /players/{discord_id}/xp`, and each side of a rated
report's `xp`:

```json
{
  "level": 13,
  "max_level": 999,
  "xp_in_level": 40,
  "xp_for_level": 350,
  "total_xp": 4240,
  "daily_bonus_available": true,
  "boosted_matches_left": 3,
  "xp_day_ends_at": "2026-12-10T00:00:00.000Z"
}
```

- `xp_in_level` / `xp_for_level` is the progress inside the level (show it as
  `40/350`); `xp_for_level` is `null` at the max level (show `MAX`).
- `daily_bonus_available`: the player's next RANKED match today still gets the
  daily bonus; `boosted_matches_left`: matches left today that count double.
  Both are valid until `xp_day_ends_at`; read `GET /players/{discord_id}/xp`
  again after it before showing them.

### The XP of a match

A rated report's `xp` sits beside `standings` (never inside them) and has one
side per player, `xp.player1` and `xp.player2`. Each side is the XP object plus
what this match gave that player; give each player only their own side.

```json
{
  "status": "awarded",
  "gained": 460,
  "parts": { "match": 30, "goals": 100, "win": 50, "boost": 180, "reduction": 0, "daily_bonus": 100 },
  "reduced_by": [],
  "reason": null,
  "level_before": 13,
  "level_after": 14,
  "level": 14,
  "max_level": 999,
  "xp_in_level": 150,
  "xp_for_level": 350,
  "total_xp": 4700,
  "daily_bonus_available": false,
  "boosted_matches_left": 2,
  "xp_day_ends_at": "2026-12-10T00:00:00.000Z"
}
```

| Field | Meaning |
| --- | --- |
| `status` | `awarded`: XP was added. `none`: the match gives the player no XP (`reason`). `pending`: the match counts, but its XP is not written yet (rare): read `GET /matches/{match_id}` again in about a minute; it then shows what the match gave |
| `gained` | The XP the match gave, the sum of `parts`; 0 for `none`, `null` for `pending` |
| `parts` | `match`, `goals`, `win`, `boost` (the doubling, else 0), `reduction` (0 or negative: what a half-XP rule took), `daily_bonus` (100 or 0); `null` unless `awarded` |
| `reduced_by` | The half-XP rules that applied: `same_opponent`, `quick_match` |
| `reason` | For `none`: `forfeit`, `too_short` (under 60 seconds) or `not_counted` (the match does not count for XP, e.g. played before XP went live); else `null` |
| `level_before`, `level_after` | The level before and after the match (a level-up when `level_after` is higher); `null` for `pending`, the current level for `not_counted` |

For `awarded`, and for `none` with `forfeit` or `too_short`, the match's fields
(`status` to `level_after`) stay the same on every read; the others are the
player's XP now, which later matches move on. After the go-live, matches from
the test phase read as `none` / `not_counted`. Hidden statistics do not hide
XP: it is the player's own.

### GET /players/{discord_id}/xp

The player's XP now, to refresh what the game shows them:
`{ "xp": <the XP object> }`, with `"xp": null` while XP is off for the player.
`404 PLAYER_NOT_FOUND` when no player is linked to the Discord account; a
failed read is a `500`, never `"xp": null`.

### Testing XP

1. Build against this contract. While XP is off, every `xp` is `null`.
2. Tell GoldCobra which players are your testers. In test mode they earn XP;
   everyone else's stays `null`.
3. Play RANKED among the testers and compare:

| Case | Expected |
| --- | --- |
| The day's first match, a win with 10 goals | `gained` 460, `daily_bonus_available` false, `boosted_matches_left` 2 |
| The day's 2nd and 3rd match | Double XP without the bonus; then `boosted_matches_left` 0 |
| The day's 4th match | `parts.boost` 0 |
| The 5th match against the same opponent within 24 hours | Half XP, `reduced_by` `["same_opponent"]` |
| A player gives up (`forfeit`) | That player: `none` with `reason` `forfeit`. The other: match, own goals and win |
| `duration_seconds` under 60 | Both players: `none` with `reason` `too_short` |
| The same report sent twice | `created` false and the same `gained`; nothing is added twice |
| The first XP | The title list holds `xp-level-1` (AMATEUR) |

## Without a key

These public routes need no key:

- `GET https://mariostrikers.gg/api/leaderboards/msc/elo1v1?limit=100&offset=0`:
  the MSC 1v1 ladder of the current season, players with a rank only, updated
  moments after a match is rated (at the latest within a minute). Each row
  has `rank`, `player_id`, `discord_user_id`, `display_name`, `rating`,
  `competitive_rank`, `total_wins`, `total_losses` and `total_matches`.
  `limit` goes up to 500.
- `GET https://mariostrikers.gg/api/leaderboards/msc/elo1v1/top?limit=25`: the
  top of that ladder.
- `GET https://mariostrikers.gg/api/competitive-season/current`: the current
  season, or the next one, with the server's clock.
