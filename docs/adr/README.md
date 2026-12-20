# Architecture decisions

Short records of decisions that shape the code, with their reasons. Add a
numbered file when a decision is hard to reverse or surprising to a newcomer;
change a record's status instead of deleting it when it is replaced.

| Record | Decision |
| --- | --- |
| [0001](0001-static-site-with-astro.md) | Static pages with Astro, live data in the browser |
| [0002](0002-fastify-typescript-api.md) | Fastify API in TypeScript without a build step |
| [0003](0003-one-page-registry.md) | One page registry for routes, navigation and metadata |
| [0004](0004-comparison-checks.md) | Comparison checks against a reference commit |
| [0005](0005-bundled-modules.md) | Browser code as bundled TypeScript modules |
| [0006](0006-no-inline-code-and-csp.md) | No inline code; an enforced Content Security Policy |
| [0007](0007-profile-writes-in-shared-database.md) | The profile editor writes to the bot's tables |
| [0008](0008-player-titles.md) | Player titles live in the shared database |
| [0009](0009-per-game-titles-and-test-unlocks.md) | Titles of one game, fixed owners and test unlocks |
| [0010](0010-shared-fields-dropdown-and-title-type.md) | One field, one dropdown and one title type for every view |
| [0011](0011-hidden-admin-page.md) | A hidden admin page behind the Discord admin role |
| [0012](0012-club-management-on-the-website.md) | Club management on the website, the bot performs its effects |
| [0013](0013-club-logo-uploads-with-sharp.md) | Club logo uploads are decoded and re-encoded with sharp |
| [0014](0014-data-access-on-the-local-database.md) | One SQL core for the database next to the API |
| [0015](0015-player-list-by-server-membership.md) | The player list shows the server's members by server name, and every page calls a player by it |
| [0016](0016-recharged-api-with-keys.md) | The Recharged API gives the Recharged WFC server MSC rated, behind keys |
| [0017](0017-everyone-who-logs-in-gets-a-profile.md) | Everyone who logs in gets a profile; one creation procedure; profiles are edited only on the website |
| [0018](0018-season-rewards-page.md) | The season rewards page shows what futbot froze when a season was completed |
| [0019](0019-website-rates-recharged-reports.md) | The website rates Recharged reports in the request that delivers them |
| [0020](0020-one-competitive-engine.md) | One competitive rating engine, in the website backend; futbot calls it and does Discord |
| [0021](0021-titles-of-shame.md) | Titles of shame, forced by Recharged's moderation until a deadline |
| [0022](0022-xp-for-ranked-matches.md) | XP for RANKED matches, kept by the website in a ledger |
| [0023](0023-msc-friend-codes-removed.md) | MSC friend codes are no longer kept; profiles hold the Switch code |
| [0024](0024-xp-titles.md) | XP titles follow the XP level, without unlocks |
