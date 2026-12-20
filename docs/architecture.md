# Architecture and API

## Pages and browser code

Astro renders every page at build time into static HTML; live data is loaded
in the browser. In `apps/web/`:

| Location | Purpose |
| --- | --- |
| `src/pages/index.astro`, `src/pages/pages/<slug>.astro` | One file per page; built to `/index.html` and `/pages/<slug>.html`, served at `/` and `/<slug>` |
| `src/components/pages/` | Page families: section overviews, text pages (one box in the setup guide layout), leaderboards, rules and tier lists |
| `src/layouts/SiteLayout.astro` | The document around every page: head metadata from the page registry, navigation, content tabs, footer, the page's module |
| `src/layouts/site-shell.ts` | Markup of the navigation, tabs and footer, rendered from the navigation model; the footer's channel icons come from `brand-icons.ts` (Simple Icons paths, CC0) |
| `src/content/` | Page content as typed data, rendered at build time: competitive rules, tier lists, Gear Builder characters |
| `src/entries/` | One module per page type, loaded through the layout's `scripts` slot; it starts that page's features |
| `src/features/<name>/` | Browser code in TypeScript, one folder per feature, bundled by Vite with content-hashed file names |
| `src/lib/` | Shared browser helpers: API fetch, sign-in status, countries, the template popup, the dropdown, image fallbacks, sitemap dates |
| `src/styles/` | The global stylesheet as partials named after the components they style; `global.ts` fixes their order |
| `src/layouts/assets.ts` | The Gear Builder's stylesheets with their cache tags |
| `public/` | Served as it is: `assets/` (including the Gear Builder snapshot) and the Gear Builder template in `pages/templates/` |

**Static markup.** Navigation, tabs, breadcrumbs (JSON-LD), favicons and the
competitive rules are rendered into the page, so search engines see every
internal link and the full text. Link previews (Open Graph, Twitter) use
`public/assets/og/mariostrikers-og.jpg`, rendered from the site's artwork by
`node tools/src/render-og-image.ts`. The layout keeps the whitespace of the
former hand-written pages exactly, because text between inline elements takes
space; the DOM goldens check it.

**Page width.** Pages are laid out on the screen's width (`100vw`), not the
viewport's, which a long page's scrollbar narrows: the header and footer span
the screen, the content is centred on it (`.page-content`), and the body clips
what lies under the scrollbar without becoming scrollable sideways (`base.css`).
So nothing moves between short and long pages, or when content loads; a long
page's scrollbar lies over the page's edge. `src/layouts/scrollbar-room.ts`, a
classic script in `<head>`, measures the device's scrollbar before the first
paint (`--scrollbar-room`, 0 where scrollbars overlay the page), and content
keeps clear of it. A part of a page that is sized to `100%` of the body moves
with the scrollbar, so new page-level parts take `100vw` too.

**Behaviour.** `src/entries/site.ts`, loaded on every page, runs the navigation
(`src/features/nav/`): the account widget, the tab strip (`src/features/tabs/`),
centring of overflowing navigation, link prefetching and redirects of old
`?tabs=` and `?submenu=` links. The page entries add the features: players and
the player popup (`players/`), the profile page (`profile/`), rating cards
(`rating-cards/`), clubs and the club popup (`clubs/`), leaderboard rows
(`leaderboards/`), the home page countdowns (`landing-countdown/`), community
events (`events/`), the placeholder page (`placeholder/`), the MSBL save editor
(`save-editors/`, a pure byte-level core plus page code; see
[save formats](save-tools.md)) and the host of the third-party
Gear Builder (`gear-builder/`). Logic without DOM access (the season clock, the
save core, the rating cards) is unit-tested in Node. Browser code calls the
API on the same origin (`/api/...`) and sets no globals.

**Popups.** The player and club popups are built on `src/lib/popup.ts`; their
markup (`player-profile-popup.html`, `club-profile-popup.html`) sits next to
their code and is bundled with it. The profile page (`/profile`) shows the
player popup's card as a section of the page (`#player-profile-page`): the same
template, renderer (`features/players/player-profile-view.ts`) and styles, but
no overlay, close button or dialog role; there all text is in MLSBY (the
"Reporter" face) except the name (ITC Grizzly), and the
background starts at the card's top at the card's width, so it never moves when
the card grows. Instead of the rating cards it shows the member's statistics per
game (`features/profile/profile-stats.ts`, `GET /api/profile/me/stats`): MSBL,
MSC and SMS, each with the same ten read-only fields (season rank, ELO and W-L of
the active season, highest season rank, current and highest WHR, total W-L,
matches and win rate (one decimal), highest legacy rank), the game's ball before each name and
the value right-aligned in a field box; "-" where a value is missing, a real 0 or
0-0 as such, but only for a player already rated in that game - a game never
rated shows "-" throughout. While XP is shown to the player
([ADR 0022](adr/0022-xp-for-ranked-matches.md)), the MSC area ends with two more fields: XP Level and XP (the XP
inside the level of what it needs, e.g. "40/350"; MAX at the top), from the statistics' `xp`. The mouse wheel over the card scrolls the page (the popup
keeps it inside its own boxes, the page does not). The API reads them in one batch for the session's player only
(`modules/profile/stats-repository.ts`; `stats.ts` names each value's source and
rule). The popup, the players page and the Discord card keep their rating cards. Shared popup classes in `src/styles/popups.css` are
`popup-overlay`, `popup-card`, `popup-header`, `popup-title` and `popup-close`.
The hidden page `/player-card?player=<id>` shows the player popup as a compact
card (`showPlayerCard`, class `is-card`) that the Discord bot screenshots for
`/profile show`; `<html data-player-card>` turns `ready` once it has loaded. The
card is 550 px wide and as tall as its content, at most 350 px: Discord's largest
message preview (`player-card.ts` rounds the height to a whole pixel and scales a
taller card down). The bot takes it at its own size, so Discord shows it 1:1. It
looks the same in any window the bot opens (550 px wide or more): it declares the
Reporter type tokens on itself next to `:root`, the popup's phone rules in
`mobile.css` exclude it, and its name has a fixed size
([ADR 0010](adr/0010-shared-fields-dropdown-and-title-type.md)).

**Fields and dropdowns.** A field is a heading over grey one-line boxes (the
Switch code, country, title) in the popup, on the card and on the profile page. Its
type, box height (26 px; pencils and editing fields 24 px), padding and heading
gap are the `--field-*` tokens in `styles/base.css`; the profile's open line is
the same box as a closed one. A value is trimmed to its capitals (`text-box`), so
it sits in the middle of its box whatever the face's metrics, ends in an ellipsis
when too long and is never cut at its top or bottom. A choice whose options need
images or a look uses the site's dropdown (`src/lib/dropdown.ts`,
`styles/dropdown.css`): the open list lies in the top layer, so no container cuts
it off and nothing covers it, opens above its field when there is more room
there, is at most 280 px or the room it has tall and scrolls; field and options
take the line's type, options the `--dropdown-*` spacing (also the account menu
and the MSC profile menu). Plain text choices stay native `<select>`s.

**Leaderboard rows.** The leaderboards, the players list and the events list
share one row: a port of the player rows of Mario Strikers: Battle League's
online leaderboard (`styles/leaderboards.css`, markup from
`features/leaderboards/row.ts`). Every length is a multiple of the game's layout
unit (`--u`, a thousandth of the list's width; the game's box is 60 by 1000
units), with the owner's changes: the rank field is as short as the site's
former bars' and flush with the face, the rows are closer, names and ratings are
centred on the face, the ratings in the former bars' size and colour, and the box
is 835 units long, centred in the list, so the widest name in the database still
fits. Shapes and colours
are CSS, rank, name and points are text, and images are only the badges of
places 1–3 (narrowed to the shorter field), the end band's mask and the
selection brackets (`public/assets/leaderboards/row/`). Rank and points are set
in ITC Grizzly like in the game, names in BIZ UDPGothic (`public/assets/fonts/`,
SIL Open Font License), Morisawa's free face built on the game's UD Shin Go R. A
row that opens something is one button or link over the whole row; hover and
keyboard focus show the game's brackets. A signed-in visitor's own row in the
leaderboards and the players list has the game's cyan look: `/api/auth/me`
names their player (`player_id`), and `src/lib/auth.ts` asks it once per page
for the rows and the navigation. Flags are one 3:2 set
(`public/assets/flags/*.svg`, country-flag-icons, MIT). A players list row ends
in the balls of the games its player has played (`games` of `/api/players`),
packed to where the points end, from the right SMS, MSC, MSBL: full for a game
with a completed rated match in the active competitive season, faint for one
played only before it.

The Striker Clubs list uses the same row in the shape of the game's club
ranking (`styles/clubs.css`, layout `Button_ClubRanking`): an 80-unit box in the
game's two tones, the club's logo box where the rank field would be, the name in
the upper band and tag, join condition, regions and members in the lower one, in
Reporter, the game's REPORTEB. The game's rank box is left out. A member's own
club has the game's cyan "MyClub" look (`club_ids` of `/api/auth/me`).

**Tab strips.** The page tabs and the leaderboard tabs are one strip
(`styles/tabs.css`), Battle League's tab banner (`TopBanner_2Tabs` to `_4Tabs`)
without its dark bar and L/R buttons, its shapes taken from the game's layouts
and their animations: dark tabs whose outline shows only on top and on the left
(on the first tab along its leaning end), the active one open to the orange band
under the strip with the game's line along its top and a leaning end, its label
drawn larger (`transform`, so the tab keeps its width), a line in the game's
colours under the strip. It keeps the former tabs' sizes (row, tab width, label,
gap and band, set per window width in `tabs.css`, `tablet.css` and
`mobile.css`); the game's shapes scale with the row (a tab unit is a 71st of
it: 64 for the tab, 7 for the line). A strip that does not fit is swiped.
Everything is CSS, so zoom cannot break it;
`features/tabs/tab-strip.ts` only gives the active tab its place in the strip
(`--active-left`, so its texture and line meet the band's) and centres it in a
swiped strip.

**No inline code.** Markup carries no inline scripts or event handlers, so the
Content Security Policy can forbid them: an image states its fallback as
`data-fallback-src` or `data-on-error="remove|hide"`, handled by
`src/lib/image-fallbacks.ts`. `npm run check:frontend` rejects inline handlers.

**Gear Builder.** It loads `/pages/templates/msbl-gear-builder.html` and its
assets under `assets/gear-builder/`; its 16 character panes are rendered at
build time from `src/content/gear-builder/` (see
[Gear Builder maintenance](msbl-gear-builder-snapshot.md)).

**A new page** follows the steps in [contributing](../CONTRIBUTING.md#common-changes);
a unit test fails when the registry and the page files disagree.

## Routing and caching

Public pages use `/slug`, with `/` for home. `packages/shared/src/site/` is the
single source: `pages.ts` lists every page with its head metadata,
`navigation.ts` the menu model, `legacy-routes.ts` old URLs, and `routes.ts`
resolves any request path exactly as production nginx does. The local servers
use `resolveRoute()`; `npm run generate:nginx` writes the legacy-route part of
the nginx configuration, and `npm run check` fails when it is stale. A unit
test replays every URL shape recorded against production through
`resolveRoute()`. Canonical metadata, navigation and sitemap entries must agree
with public URLs.
The account's private pages (`/profile`, `/my-club`) are excluded from indexing. `/sitemap.xml` is
generated from the indexable pages of the registry; its `lastmod` is the date the page's
content last changed, which `scripts/deploy.py` records from the git history
before the image build (`src/lib/lastmod.ts`). Unknown URLs get the site's
own not-found page (`src/pages/404.astro`) with status 404 (never stored), and
API responses carry `X-Robots-Tag: noindex`.

**Admin page** ([ADR 0011](adr/0011-hidden-admin-page.md)). `src/pages/admin.astro`
is no registered page (`ADMIN_PAGE` in `pages.ts`, like the not-found page):
after the build `integrations/private-pages.ts` moves it and the modules only it
uses (`entries/admin-page.ts`, `features/admin/`) to `apps/web/dist-private/admin/`,
and `npm run check:frontend` fails when anything of it stays in `dist/`. nginx
keeps it outside the web root and serves `/_/<token>/` only when the API's
internal gate says yes (`auth_request`); `tools/src/site-server.ts` does the same
locally. The fixtures switch it on with an invented path
(`/_/fixture-admin-page-0000000/`) and the `sample-admin` login.

The global stylesheet is delivered as one minified file named by its content
hash (`/css/global.<hash>.css`), so browsers cache it for a year and a change
always reaches them. Minifying (lightningcss) removes comments, whitespace and
declarations a later one in the same rule overrides; a test checks that every
at-rule, prefixed declaration, `!important` and referenced file survives, and
invalid CSS fails the build. `npm run lint:css` (stylelint, part of
`npm run check`) catches invalid values, unknown properties and duplicates. The
brand colours are custom properties in `base.css` (`--color-gold`,
`--color-amber`, `--color-orange`, `--color-maroon`, `--color-text-light`,
plus one `--game-color-*` per game). Its partials are concatenated in the order listed in
`src/styles/global.ts`; that order is the cascade, and the media blocks in
`tablet.css` and `mobile.css` come last on purpose. Modules are bundled with
content-hashed names. Files under `public/` (images, fonts, the Gear Builder
snapshot) keep their URL: a changed one needs its `?v=` tag bumped where it is
referenced (the Gear Builder's in `src/layouts/assets.ts` and
`src/features/gear-builder/gear-builder-host.ts`, a navigation button's in
`NAV_ICON_VERSIONS` of `src/layouts/site-shell.ts`), and
`apps/web/assets.lock.json` makes `npm run check` fail until that is done.
PNG/WebP pairs in the Gear Builder include intentional fallback behavior.

Security headers: Caddy sends HSTS, `nosniff`, `Referrer-Policy` and
`X-Frame-Options`; nginx adds a Content Security Policy, `Permissions-Policy`
and `Cross-Origin-Opener-Policy` to every document
(`infra/nginx/snippets/document-headers.conf`). The policy is enforced; a
change to it should first be checked with `npm run test:dom` (the CSP check)
and, when it affects third-party content, on the live site in report-only mode.

## Backend and data

The API is a Fastify application written in TypeScript; Node runs the sources
directly, without a build step. In live mode, MSSQL supplies rankings, players, clubs
and competitive-season data. Discord supplies authentication, member names and
community events.

All SQL goes through one core ([ADR 0014](adr/0014-data-access-on-the-local-database.md)):
statements are tagged templates whose values are parameters (`db/sql.ts`), run by
one pool to the SQL Server container next to the API (`db/database.ts`: rows, a
batch's result sets, transactions with an optional retry after a deadlock, every
statement slower than 500 ms logged). Each module keeps its SQL in `repository.ts`.

Public leaderboard, player-list, club-list, season and season-rewards responses come from a
cache in memory that is refreshed in the background (`cache/public-data-cache.ts`)
and read again at start. Each Recharged rating reloads the MSC 1v1 ladder and the player list
at once (`RECHARGED_RATING_DATASET_KEYS`), and the MSC 1v1 ladder is sent `no-cache` (ADR 0019). Club logos given as a link are cached under
`.cache/club-logos` in the API's working directory (`apps/api/.cache/` locally,
`/app/.cache` in the container, a named Docker volume in production); they are
runtime data, not source data. Account/profile responses use `no-store`. Season
responses also use `no-store`: season data remains cached internally, but
`server_now_utc` is generated at response time for countdown synchronization.
The home page's season image (`/api/competitive-season/current/image`) redirects
to the artwork of the season the countdown shows, so the first paint follows a
season change without a release. `packages/shared/src/competitive-seasons.ts`
names the artwork files in `assets/landing/` (a test keeps its list in step with
them); the season banners there are also the covers of the Discord season events
that Robotic Nightmare creates, and head the season rewards page
([ADR 0018](adr/0018-season-rewards-page.md)).

Discord OAuth requests `identify` and `guilds.members.read` and sets a signed
HTTP-only session cookie. Every Discord account may log in
([ADR 0017](adr/0017-everyone-who-logs-in-gets-a-profile.md)); a member of the
configured guild also brings the server nickname at login. The access token is
used only during the callback and never stored. The main navigation's last button, LOGIN (after
PARTNERS, `rel="nofollow"`, active on the account's pages `/profile` and `/my-club`), is static and starts the
login; without a configured login it leads to the profile page's explanation.
Signed in (`/api/auth/me`), `features/nav/nav.ts` turns it into the account
button: the member's Discord avatar covers its login figure, and a click opens
the links the account carries (`account_links`: ADMIN PANEL for an admin, nothing for
anyone else), MY PROFILE, MY CLUB (while `my_club` says My Club is open for the member) and LOGOUT; the
menu is built once, with every entry. All six buttons stand 1px apart and shrink only where the
row would otherwise reach the logo.
`/api/profile/me` finds the profile by one exact match on `Player.DiscordID`
(unique, bare ids only: the check `CK_Player_DiscordID`). An account without a
profile, on the server or not, gets one at login through `dbo.EnsurePlayer`, the
one routine that creates profiles (`modules/profile/player-identity.ts`, created
by `npm run ops:player-identity`): it locks the Discord id's key range, inserts
`dbo.Player` named after the nickname without a leading `[TAG]` of the bot's
nickname sync, else the global name, else the username, and logs it with its
source in `dbo.CommandLog`, so parallel logins never create a second row. When
that fails, the login still succeeds and the profile page asks again
(`POST /api/profile/me`).
On the profile page (`/profile`, `features/profile/`) the player changes the
title, the country and the Switch friend code in place: a pencil opens one field (the
title, the country, the Switch code) without saving it; a click outside an open field closes it again,
keeping what was entered. MSC friend codes are no longer kept
([ADR 0023](adr/0023-msc-friend-codes-removed.md)). Changes collect in a draft (`profile-edit-state.ts`), are
marked unsaved, and SAVE sends the whole profile in one request, DISCARD (after a
confirmation) drops them; leaving with unsaved changes warns. The country is the
site's dropdown with the local flags (`country-select.ts`, `dbo.Enumeration`'s list);
messages are toasts at the bottom right (`profile-toasts.ts`, `aria-live`). The
page also shows the member's Discord username, right of the club line. A save
goes to the tables robotic_nightmare's `/profile` commands use, in their exact
form ([ADR 0007](adr/0007-profile-writes-in-shared-database.md)): one
transaction, refused with `409 PROFILE_CHANGED` when the profile changed since
the page loaded it (a version hash; the page then lays the draft on top of what
is saved now and marks what was changed on both sides), and with
`409 FRIEND_CODE_TAKEN` for a code another profile has. The rules live once in
`packages/shared/src/friend-codes.ts`. Every account may save its profile, on the server or not.
A bot token enables Discord name lookups and event discovery.

**Admins** (`modules/admin/`, [ADR 0011](adr/0011-hidden-admin-page.md)). `guard.ts`
is the one check for the admin page, its API, the menu link and My Club's mode
`admins`: a session whose member the server's member list shows with one of
`ADMIN_ROLE_IDS` and who holds the role now (bot token, cached
`ADMIN_ROLE_CACHE_TTL_MS`; a change asks without the cache), for as long as the
login lasts. Anything else, a Discord failure included, is no. `/api/admin/*` routes sit in one plugin whose
first hook is the guard and answer a refusal with the standard 404 (`sendNotFound`,
no rate limit headers); `/internal/admin-gate` answers nginx (204/401) and is not
reachable from outside. The audit log is `dbo.WebsiteAdminAudit`
(`audit-repository.ts`). Off unless `ADMIN_ENABLED` and
complete (`.env.example`). The Admin Panel moderates clubs (club management B2): it lists every
club with its backend id, and renames one (name and/or tag, the shared rules, unique), removes its
logo or deletes it, through the club service (`management.ts` `admin*`, rules in `rules.ts`) while
My Club is in mode `admins` or `on`; each action is a `club.*` line in the audit log with what was
asked and how it ended (`features/admin/admin-clubs.ts` draws it, only in the private bundle). It also
renames players ([ADR 0017](adr/0017-everyone-who-logs-in-gets-a-profile.md), `modules/players/admin.ts`):
it finds up to 20 by name, Discord id or player id and saves a name of 3–24 characters
(`packages/shared/src/player-names.ts`; anything else is refused, never cut); only `dbo.Player.Name`
changes (the site shows it for players who are not on the server), logged as a `player.rename` audit line and a `WebsiteAdminPlayerRename` `CommandLog` row
(`features/admin/admin-players.ts` draws it). Its XP card ([ADR 0022](adr/0022-xp-for-ranked-matches.md),
`/api/admin/xp`, `modules/xp/admin.ts`) switches XP off, on for the testers it lists, or on for everyone after the
one go-live (typed confirmation), shows today's numbers and the counted matches still without XP, and one player's XP
with their newest entries; each change is an `xp.*` audit line (`features/admin/admin-xp.ts` draws it).

**Player titles** ([ADR 0008](adr/0008-player-titles.md), [ADR 0009](adr/0009-per-game-titles-and-test-unlocks.md),
[ADR 0024](adr/0024-xp-titles.md), `modules/titles/`).
A member picks one of their titles on the profile page; the player popup and the
Discord card show it as the content's first line, before the Switch code (without
a title the line takes no room), the profile page in its "Player Title" field. Each
title is shown in FULL CAPS and in its group's look, colour and glow, in the popup,
on the card, in the profile's field and in its dropdown alike: `titleLook`
(`availability.ts`) assigns it, `.player-title` in `styles/player-popup.css` holds
its face, size, spacing (`--player-title-letter-spacing`), colours and glows once,
and `playerTitleHtml()`/`showPlayerTitle()` (`player-profile-view.ts`) build every
title with its ball. A title of one game
(`dbo.PlayerTitle.GameCode`: MSL, tournament and season titles; `games.ts`) shows
that game's ball before it everywhere (`titleBallHtml` in
`features/players/player-profile-view.ts`, the accolades' 16px ball). Seven
`dbo` tables hold them: categories, titles (with the rule that awards each one and
its game), unlocks (one per player and title, with their source), temporary test
unlocks (apart from the earned ones), the selected title, the title in
Recharged (`dbo.PlayerRechargedTitle`: a website pick of a title without a game or
of MSC, or of none, is Recharged's too; an SMS or MSBL pick leaves it), and a title of
shame ([ADR 0021](adr/0021-titles-of-shame.md), `dbo.PlayerShameTitle`, `shame.ts`):
Recharged's moderators force it until a deadline, it shows in place of the player's
own title everywhere, the title cannot change until the deadline, and the next pick
after it ends the title of shame.
Free Titles are available to everyone; of an exclusive group (legacy ranks,
N-TIME WORLD CHAMPION of a game) only the highest unlocked level is offered, while
the green and the plain TOURNAMENT WINNER can both be selected; a player's XP level
(`TITLE_XP` in `modules/xp/repository.ts`) gives them one XP title without an unlock,
the highest it has reached, and a selected one moves up with the level; an MSL event
template is never offered, nor is a title of shame, a fixed title only to its owners,
and test unlocks add every level on top (`availability.ts`). The same file sets the list's order, which
the profile page shows as it comes, without category names: categories by
`SortOrder` (the WFC titles first, then the developer titles), Free Titles always
last (a new category falls in before them); MSL in
groups X-TIME WORLD CHAMPION (5 down to 2), WORLD, FALL, SUMMER, SPRING CHAMPION,
each by year (newest first); season titles by year and season, the green
TOURNAMENT WINNER first, legacy ranks and XP titles from the highest, Free Titles A–Z; the same
title in several games MSBL, MSC, SMS; equal ranks by code. `rules.ts` awards from
existing data, each title in its game: a season's Strikers Titans (reward level
5/5, once the season is completed; the season's title of that game is created
then), MSL event winners (the template creates the game variant), counts of MSL
World Championships and of clear non-MSL wins in one game, the fixed titles (WFC
records, RECHARGED DEV in #bfff72) to their owners (player and Discord id), and the
highest legacy rank held when the
competitive ranks began (no game). Unclear data awards nothing and is reported. The
API runs the rules once a day (`TITLE_SYNC_INTERVAL_MS`; the last run is logged in
`dbo.CommandLog`); `npm run ops:player-titles` adds the titles of `catalog.ts` the
database lacks, `npm run ops:title-sync` awards on demand (a dry run without
`-- --apply`); `npm run ops:title-test-unlocks` grants
or revokes a player's test unlocks. A new title of a known kind is one row in
`dbo.PlayerTitle` (or a line in `catalog.ts` plus `ops:player-titles`).

**Club management** ([ADR 0012](adr/0012-club-management-on-the-website.md),
`modules/clubs/`; being built). Clubs are managed on the website only ("My Club");
Robotic Nightmare performs the effects (DMs, nickname tags, #club-transfers posts)
from the outbox `dbo.ClubEvent`. `rules.ts` holds every rule once, as pure decisions:
a change reads the clubs it touches under locks (`management-repository.ts`; club rows
first, then roster, invitations, player state, rejoin blocks; a deadlock runs it
again, at most twice), the decision answers with a plan (the writes and the bot's events, `events.ts`)
or a refusal, and the store applies the plan in the same transaction.
`management.ts` is the service behind `/api/my-club`: the member from the session, the
mode of `dbo.ClubSystemState` (`off`, `admins` = confirmed admins only, `on`; cached
30 s for reads, read again under the lock of every change), the member's server
membership asked live on every change (refused when Discord cannot be asked), the
member's profile looked up, never created (`409 PROFILE_REQUIRED` without one,
[ADR 0017](adr/0017-everyone-who-logs-in-gets-a-profile.md); the view tells an account
the member list does not hold that clubs are for members), the request checked by
`packages/shared/src/clubs.ts`. An uploaded logo
([ADR 0013](adr/0013-club-logo-uploads-with-sharp.md), `logo-upload.ts`) is checked
(type from its bytes, 2 MB, 256–2048 px, no animation), decoded and re-encoded with
sharp as a 512 px WebP without metadata (`logo-image.ts`; a link logo gets the same
rendition when `logo-cache.ts` downloads it), and stored in `dbo.ClubLogo`; the logo route
serves it before a link logo (`uploaded-logos.ts` knows which clubs have one, read once
a minute and after every change), and `Club.Logo` gets its public URL. The server's
member list (`integrations/discord/guild-members.ts`, read with the bot token at start
and every five minutes in the background, so no request waits for Discord) answers who
is on the server for the invite list, succession, the absence rule and the player list
([ADR 0015](adr/0015-player-list-by-server-membership.md): members only, by server name, which every page
calls a player by: `SiteName` in `modules/players/server-names.ts`), and
gives club rosters and the profile editor the members' current Discord names. `/internal/clubs/invitations/:id/answer` takes the bot's Accept/Decline buttons
with the shared `CLUB_INTERNAL_SECRET` (404 otherwise; nginx never proxies `/internal/`).
`lifecycle.ts` runs every `CLUB_LIFECYCLE_INTERVAL_MS` (default 5 minutes; `dev:live`
sets 0): invitations expire, the new-club counter marks clubs alone 30 days after
creation inactive and deletes them 14 days later, and from go-live members off the
server are removed after 14 days and club activity follows the members' rated matches.
The public list shows a club the counter marked inactive as inactive. The schema
(added 2026-11-19): `dbo.Club` has `PublicId` (the backend club id) and the
timestamps of the new-club counter, `dbo.ClubRoster` the join date and the absence
stamp, and own tables hold the mode (`dbo.ClubSystemState`), invitations, per-player
state, rejoin blocks, the outbox (`dbo.ClubEvent`) and uploaded logos. The game's
value lists and the name, tag and id rules live in `packages/shared/src/clubs.ts`.
The page `/my-club` (`apps/web/src/features/my-club/`) shows the member's club on the club
popup's card (`features/clubs/club-profile-view.ts`, shared with the popup) and edits its settings
the profile page's way (`club-edit.ts`; the save bar `features/profile/edit-bar.ts` and the
account panels `account-page.ts` are shared with My Profile); without a club it shows the member's
invitations, creating a club and the open clubs.

The Recharged API ([ADR 0016](adr/0016-recharged-api-with-keys.md); the contract for its team is
[recharged-api.md](recharged-api.md)) serves the Recharged WFC server under `/api/recharged/v1/`, only
with a key whose SHA-256 is in `RECHARGED_API_KEYS` (without one the routes do not exist): a player's
title, MSC 1v1 rating and season reward level by Discord id, the titles they can pick in Recharged, the rank ladder, and match
reports, stored in `rocci121_toby.ExternalMatchReport` and rated in the same request as rated MSC 1v1 matches
([ADR 0019](adr/0019-website-rates-recharged-reports.md): `modules/competitive/`, futbot's rating rules with the MSC
1v1 placement, one transaction; `modules/recharged/rater.ts` rates later what had to wait). Its login
(`POST /players`, only with `RECHARGED_DISCORD_CLIENT_IDS`; `modules/recharged/login.ts`) takes a player's
Discord access token, asks Discord whose it is and which application issued it
(`readDiscordAuthorization` in `auth/discord-oauth.ts`), and gives that account its profile through
`dbo.EnsurePlayer`, like the website's login. The title pick (`PUT /players/title`, the same token check)
sets the player's Recharged title and website title in one transaction. Recharged's moderation
(`GET /shame-titles`, `PUT /players/{discord_id}/shame-title`; [ADR 0021](adr/0021-titles-of-shame.md)) forces,
changes or lifts a title of shame with the key alone and names its moderator in the log.

The XP system ([ADR 0022](adr/0022-xp-for-ranked-matches.md), `modules/xp/`) gives every RANKED match XP and each
player a private XP level, from 1 to 999. `rules.ts` and `curve.ts` hold the numbers as versions (a change is a new
version from a start time). Right after a rating's commit, `service.ts` writes both players' entries into the ledger
`dbo.PlayerXpEntry` and their totals into `dbo.PlayerXp`, one transaction each (`repository.ts`): the switch row
`dbo.XpSystemState` is read `WITH (HOLDLOCK)` and the player's total locked, and a failure is only logged. The job
`xp` (`COMPETITIVE_JOBS`) writes what a failed step left out. The switch holds `off`, `test` (only `dbo.XpTester`)
or `on` and the epoch, which the go-live starts anew (in test mode a tester earns for matches rated after being added).
The Recharged API carries each player's own XP in the login, `GET /players/{discord_id}/xp` and a rated report's `xp`,
which sits beside the public `standings` (one side per player); XP never enters the shared profile data. Of it others
see only the XP title a player picks ([ADR 0024](adr/0024-xp-titles.md), player titles above).

The competitive rating engine ([ADR 0020](adr/0020-one-competitive-engine.md), `modules/competitive/`) is the only code
that rates a match, rolls one back or rebuilds a partition; `rating.ts` and `rewards.ts` are its rules, held to numbers
recorded from futbot (`futbot-vectors.json`). futbot runs its Discord match threads and calls it through internal routes
with the shared `COMPETITIVE_INTERNAL_SECRET` (404 otherwise; nginx never proxies `/internal/`):
`/internal/competitive/matches/:id/complete` rates a finished queue match (`match-rating.ts`), `/internal/competitive/reports`
stores a tournament report with its legacy row in one transaction (`reports.ts`), `/internal/competitive/rollbacks`
rolls a match back and replays its partition (`rollback.ts`, `replay.ts`, a completed season's `awards.ts`). The legacy
mirror (`mirror.ts`) follows each rating in a transaction of its own; every write reloads the lists it changed. Its
background jobs (`jobs.ts`, each on by its name in `COMPETITIVE_JOBS`; production runs all four) are the season steps
(`seasons.ts`), which leave futbot's Discord work in `CompetitiveDiscordEvent` (`outbox.ts`), the mirror fallback,
WHR (`modules/whr/`, the math in a worker thread) and the XP catch-up (`modules/xp/`).

Responses use snake_case keys throughout; code inside the API uses camelCase
and converts at the route (the season route shows how, since its cached
data keeps the service's shape).

Local development uses synthetic fixtures through the same public route
shapes; see [development](development.md) for simulated versus live behavior.

### API code layout

Everything lives under `apps/api/src/`:

| Location | Purpose |
| --- | --- |
| `main.ts`, `dev.ts`, `dev-live.ts` | Entry points: production, fixtures, local live services |
| `app.ts` | Builds the Fastify app: plugins, error handling and every route module |
| `config.ts` | Typed configuration; `.env.example` lists every variable |
| `data-source.ts` | The `DataSource` interface the routes read from, and its live implementation |
| `fixtures/` | The invented `DataSource` of local development and tests |
| `modules/<domain>/` | `routes.ts`, `service.ts`, `repository.ts` (SQL), `mappers.ts` and their tests |
| `cache/`, `db/`, `http/`, `integrations/`, `lib/` | Public data cache, SQL statements and the database (ADR 0014), reply helpers and errors, Discord REST, small utilities |
| `ops/` | Maintenance commands (`npm run ops:*` in `apps/api`): `check-db`, `competitive-parity`, `competitive-rebuild`, `player-identity`, `player-titles`, `recharged-key`, `title-sync`, `title-test-unlocks`, `whr`, `xp-check` |

A new endpoint goes into the module of its domain: SQL in `repository.ts` (`sql` templates),
shaping in `service.ts`/`mappers.ts`, the HTTP contract in `routes.ts`, which
`app.ts` registers. Data the routes need is added to `DataSource` and to both
implementations, so fixtures keep covering it.

### Errors and security

Every error answers `{ "error": "...", "code": "..." }` with `Cache-Control:
no-store`, sometimes with extra fields (the profile routes add `account`).
Unexpected errors are logged with the request id and answered as a generic
`500 INTERNAL`; database and configuration details never reach clients.
Uncached routes (profiles, login) are rate-limited per client address in
production. The Discord login binds its OAuth state to the browser with a
short-lived `msc_oauth_state` cookie, logout and profile changes refuse
cross-site requests, and club logos are only downloaded from public HTTPS
addresses; uploaded ones are never passed through, only re-encoded.

## API reference

All endpoints below use the same origin as the website.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/leaderboards/:game/:mode?limit=100&offset=0` | Ranked rows |
| GET | `/api/leaderboards/:game/:mode/top?limit=25` | Top ranked rows |
| GET | `/api/clubs/msbl` (alias `/api/clubs`) | Club list |
| GET | `/api/clubs/msbl/:clubId/profile` | Club details and roster |
| GET | `/api/clubs/msbl/:clubId/logo` | Club image: the uploaded logo (immutable under `?v=<hash>`), else the cached link image |
| GET | `/api/players` | Player list: the server's members by server name ([ADR 0015](adr/0015-player-list-by-server-membership.md)), with the games each has played |
| GET | `/api/players/:playerId/profile` | Player profile (a listed player under the list's name) |
| GET | `/api/competitive-season/current` | Current competitive season |
| GET | `/api/competitive-season/current/image` | Redirect to the current season's home page image |
| GET | `/api/season-rewards` | The completed competitive seasons, newest first ([ADR 0018](adr/0018-season-rewards-page.md)) |
| GET | `/api/season-rewards/:season` | One completed season's rewards per game: top 10, every 1v1 award (also one nobody won), Strikers Titans (404 for any other number) |
| GET | `/api/events/community` | Community events |
| GET | `/api/auth/discord/start?returnTo=/profile` | Begin login |
| GET | `/api/auth/discord/callback` | Complete login |
| GET | `/api/auth/me` | Current login state, the member's own `player_id` (when they have a profile), whether login is available, an admin's `account_links`, and `my_club` while My Club is open for the member |
| POST | `/api/auth/logout` | Clear session |
| GET | `/api/profile/me` | The signed-in account's profile (one exact lookup by its Discord id) |
| POST | `/api/profile/me` | Create the authenticated user's profile when the login could not |
| GET | `/api/profile/me/editable` | The editor's profile: Discord names, title, country, the Switch code, the member's titles, countries |
| GET | `/api/profile/me/stats` | MY PROFILE's statistics per game (MSBL, MSC, SMS) of the signed-in player; `null` for a value not available; `xp` (ADR 0022), `null` while XP is not shown to the player |
| PUT | `/api/profile/me/editable` | Save the editor's title, country and Switch code (JSON, with `version`) |
| GET | `/api/my-club` | My Club: the signed-in member's club (role, permissions, roster, settings, its open invitations), the member's invitations, whether they may create a club |
| POST | `/api/my-club/create` | Create a club (JSON: name, tag and the settings) |
| PUT | `/api/my-club/settings` | Save the club's settings (JSON, with `settings_version` as `version`) |
| POST | `/api/my-club/join` | Join an open club (JSON: `club_id`) |
| POST | `/api/my-club/leave` | Leave the club |
| POST | `/api/my-club/members/:playerId/remove` | Remove a member |
| PUT | `/api/my-club/members/:playerId/officer` | Promote or demote (JSON: `officer`) |
| GET | `/api/my-club/invite-candidates?q=&page=` | Players the club can invite: a profile, no club, on the server |
| POST | `/api/my-club/invitations` | Invite a player (JSON: `player_id`) |
| DELETE | `/api/my-club/invitations/:invitationId` | Revoke an invitation |
| POST | `/api/my-club/invitations/:invitationId/accept` | Accept an invitation (also `.../decline`) |
| PUT | `/api/my-club/logo` | Upload the club's logo (the raw image as the body: `image/png`, `image/jpeg` or `image/webp`, at most 2 MB) |
| DELETE | `/api/my-club/logo` | Remove the uploaded logo |
| POST | `/api/my-club/activity` | Confirm the club's activity |
| POST | `/api/my-club/delete` | Delete the club (JSON: `confirm_tag`, the exact tag) |
| GET | `/api/admin/overview` | Admin only (404 otherwise): the admin, the access window, the latest admin activity |
| GET | `/api/admin/clubs` | Admin only: every club with its backend id, members and logo, and the club mode |
| POST | `/api/admin/clubs/:clubId/rename` | Admin only: a club's new name and/or tag (JSON: `name`, `tag`), logged |
| DELETE | `/api/admin/clubs/:clubId/logo` | Admin only: remove a club's logo, logged |
| POST | `/api/admin/clubs/:clubId/delete` | Admin only: delete a club (JSON: `confirm_tag`, the exact tag), logged |
| GET | `/api/admin/players?query=` | Admin only: up to 20 players by name (any case), Discord id or player id |
| POST | `/api/admin/players/:playerId/rename` | Admin only: a player's new name (JSON: `name`, 3–24 characters, refused otherwise), logged |
| POST | `/api/recharged/v1/players` | Recharged key only, with `RECHARGED_DISCORD_CLIENT_IDS`: the Recharged login, a player's Discord access token in, the player's profile (found or created) out |
| GET | `/api/recharged/v1/players/:discordId` | Recharged key only (404 without keys, 401 without one): the player's title in Recharged (only one without a game or of MSC) and MSC 1v1 rating of the active season |
| GET | `/api/recharged/v1/players/:discordId/titles` | Recharged key only: the titles the player can pick in Recharged and the selected one |
| PUT | `/api/recharged/v1/players/title` | Recharged key only, with `RECHARGED_DISCORD_CLIENT_IDS`: a player's Discord access token and title code in, the title set in Recharged and on the website, the player out |
| GET | `/api/recharged/v1/ranks` | Recharged key only: the rank ladder, the starting ELO and the placement matches |
| POST | `/api/recharged/v1/matches` | Recharged key only: store a match report (JSON, goals optional), once per match id, rate it in the same request and answer with both players' standings |
| GET | `/api/recharged/v1/matches/:matchId` | Recharged key only: a stored report, its status (pending, rated, rejected), the reason for a rejection and, once rated, both players' standings |
| GET | `/api/health` | Service health |

Leaderboard games are `msbl`, `msc` and `sms`; modes are `elo1v1`,
`elo2v2` and `whr`. The tab strip offers `elo1v1` and `whr` for all three
games; the `msbl-elo2v2` page and route still exist but have no tab.
WHR is the all-time 1v1 rating, recalculated from every reported result by
the engine's `whr` job ([ADR 0020](adr/0020-one-competitive-engine.md)).
The route modules in `apps/api/src/modules/` and their tests define response
fields and validation.
