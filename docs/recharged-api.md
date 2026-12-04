# Recharged API (v1)

The API the Recharged WFC server uses for MSC rated on mariostrikers.gg: a
player's title, rating and rank, the titles they can pick, the rank ladder, and
match results ([ADR 0016](adr/0016-recharged-api-with-keys.md),
[ADR 0019](adr/0019-website-rates-recharged-reports.md)).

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
(Diamond I). After the 5th match the player has a rank, and every match moves
the rating by the normal K (64 below 1250, 52 below 1550, 40 below 1750, 32
above).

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
  `GET /players/…/titles` 600, `PUT /players/title` 120, `GET /ranks` 60,
  `POST /matches` 120, `GET /matches` 600. The `x-ratelimit-*` headers show the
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
| 413 | `FST_ERR_CTP_BODY_TOO_LARGE` | The body is larger than 16 KB |
| 415 | `UNSUPPORTED_MEDIA_TYPE`, `FST_ERR_CTP_INVALID_MEDIA_TYPE` | A report, a login or a title pick not sent as `application/json` |
| 422 | `TITLE_NOT_AVAILABLE` | Title pick: the player cannot pick this title in Recharged |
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
`created`: `201` when the profile was created now, `200` when it existed. A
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
    "stats_hidden": false,
    "msc_1v1": {
      "season": { "id": 4, "name": "Chill Season 2026", "ends_at": "2027-03-03T08:00:00.000Z" },
      "elo": 1000,
      "rank": { "number": 0, "name": "Unranked" },
      "placement": { "played": 0, "required": 5, "complete": false },
      "wins": 0,
      "losses": 0
    }
  }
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
    "stats_hidden": false,
    "msc_1v1": {
      "season": { "id": 3, "name": "Dusk Season 2026", "ends_at": "2026-12-02T08:00:00.000Z" },
      "elo": 812,
      "rank": { "number": 5, "name": "Silver II" },
      "placement": { "played": 5, "required": 5, "complete": true },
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
  Ranks) and the MSC ones (MSL, N-TIME WORLD CHAMPION, Competitive Season,
  Tournament, HOT FRIDAY). A player who then picks an SMS or MSBL title on the
  website keeps this one here. Without a title, `title` and `title_style` are
  `""`.
- `title_style` is the title's look on the website: `free`, `special`,
  `developer`, `legacy`, `msl-world`, `msl`, `season`, `tournament`,
  `tournament-x5`, `hot-friday` (`plain` for a category without a look of its
  own). Colours and glows: `.player-title.is-look-<style>` in
  [player-popup.css](../apps/web/src/styles/player-popup.css).
- `msc_1v1` is `null` when the player hides their statistics (`stats_hidden`)
  and between two seasons.
- A player without a rated MSC 1v1 match this season has rank 0 (`Unranked`),
  the starting ELO and `placement.played` 0.
- During placement the rank stays 0; afterwards it is the highest rank whose
  `min_elo` the ELO reaches (see `/ranks`).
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
  others come from what the player has won. The example is shortened.
- `selected` is the `code` of the title `GET /players` sends; `""` for none.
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
  changes.
- Discord is asked about the token as at the login, with the same `401`, `403`
  and `503` answers; the token is never stored or logged. A Discord account
  without a profile gets `404 PLAYER_NOT_FOUND`: log the player in first
  (`POST /players`).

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
  "player1": { "discord_id": "195905866527014912", "score": 1 },
  "player2": { "discord_id": "329703291980087296", "score": 0 }
}
```

| Field | Rule |
| --- | --- |
| `match_id` | Your id of the match: 1 to 64 letters, digits or `. _ : -`, starting with a letter or digit; exact (case-sensitive) |
| `played_at` | When the match ended: ISO 8601 with seconds and an offset (`Z` or `+02:00`); at most 5 minutes ahead of our clock and 30 days back; stored in whole seconds |
| `player1`, `player2` | `discord_id`: the player's Discord id as a string of 15 to 20 digits; `score`: the games the player won, a whole number 0 to 99 (RANKED is one game: 1 and 0); `goals` (optional, for both players or neither): the goals the player scored, a whole number 0 to 99; in a one-game match the winner scored more. Two different players, never a draw |

Please send `goals`: a win without a goal against (10-0) counts toward the
season award Sweep Specialist, which MSC has only by goals.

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
    "player2": { "discord_id": "329703291980087296", "score": 0, "goals": 7 }
  },
  "standings": {
    "player1": {
      "player": {
        "discord_id": "195905866527014912",
        "player_id": 223,
        "name": "GoldCobra",
        "title": "RECHARGED DEV",
        "title_style": "developer",
        "stats_hidden": false,
        "msc_1v1": {
          "season": { "id": 4, "name": "Chill Season 2026", "ends_at": "2027-03-03T08:00:00.000Z" },
          "elo": 1100,
          "rank": { "number": 0, "name": "Unranked" },
          "placement": { "played": 1, "required": 5, "complete": false },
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
  `player` is
  exactly what `GET /players/{discord_id}` answers now, so it can replace the
  player data you keep (the new ELO, rank, placement and title).
  `elo_before` and `elo_change` are the match's: the ELO before it and the
  change, as the whole numbers shown (right after the match,
  `elo_before + elo_change` is the player's `elo`; later matches move `elo`
  on). Both are `null` while the player hides their statistics, as
  `msc_1v1` is, and once staff took the match back.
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
`standings` once it is rated.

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
