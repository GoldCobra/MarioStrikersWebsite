# 0019: The website rates Recharged reports in the request that delivers them

Status: accepted (2026-12-04); supersedes the rating part of
[ADR 0016](0016-recharged-api-with-keys.md)

## Context

Recharged RANKED reports reached the API, which stored them as pending in
`rocci121_toby.ExternalMatchReport`. The Discord bot futbot rated them: it looked
for pending reports once a second, and the API waited up to 5 s for the result,
reading its row every 200 ms. A Discord bot sat in the middle of the game's
online play:

- futbot started that loop only after logging in to Discord;
- every futbot restart paused the rating;
- one rating took four transactions in two programs.

The owner decided that futbot leaves the Recharged path. The rating must take the
shortest way, with no needless steps, and must not become unstable. Many players
play through it.

## Decision

- **Rated in the request.** `POST /matches` stores the report in its own
  transaction (a report is never lost), then rates it in one more transaction and
  answers with both players' final standings. Each rating reloads the MSC 1v1
  ladder and the player list once. The wait, its setting `RECHARGED_REPORT_WAIT_MS`
  and the reload bookkeeping are gone.
- **futbot's rules, number for number** (`modules/competitive/rating.ts`,
  `rewards.ts`): expected score, the K bands, the floor at the default rating,
  placement, ranks, peaks and the season reward progress. futbot still recomputes
  a partition when staff roll a match back, so both copies must stay equal.
  `npm run ops:competitive-parity` recomputes every stored change, each from its
  stored rating before the match and chained as futbot's rebuild replays a
  partition, and shows any difference.
- **Placement from Chill Season 2026 on** (owner: MSC 1v1 on 2026-12-04; SMS,
  MSBL and every 2v2 alike on 2026-12-05, in the one engine of ADR 0020); older
  seasons keep the rules they were rated with, also when a rollback rebuilds them:
  - a new player starts at 1000, in the middle of the ladder, instead of on its
    floor;
  - placement K is 200, 175, 150, 125, 100 by the placement matches played;
  - placement alone never lifts a rating above 1500 (Diamond I).

  Chill itself starts at 1000 in every game: MSC's carried-over rows were
  removed at the switch and SMS's and MSBL's on 2026-12-05 (owner), and the
  season's matches were re-rated from that start. From the next season on, the
  ladder carries over as the season's `SoftResetFactor` sets it (floor + (ELO -
  floor) x factor; 1.00 keeps every ELO): placed players stay placed, the others
  play their placement from the carried ELO.
  The Recharged API takes a new player's ELO and `default_elo` from the same
  rule for the active season (`placementRulesFor`).
- **MSC matches move less since 2026-12-08, 09:00 UTC** (owner). A RANKED match
  is a single game, not the queue's best of 3, and players play many a day. With
  the K bands above, two or three wins more than losses were a new rank. The K
  of placed players in MSC is now 40 below 1250, 36 below 1550, 32 below 1750
  and 24 above (64, 52, 40 and 32 before). SMS, MSBL and the placement stay as
  they are. The K follows a match's completion time (`ratingRulesFor`), so older
  matches keep the K they were rated with, also when a rollback replays them.
- **One transaction** (`modules/competitive/repository.ts`) writes the rating:
  - the completed rated match and its participants (MatchCode
    `recharged:<report id>`, with futbot's match numbers);
  - the change rows and the rating rows;
  - the reward progress;
  - the rank role requests;
  - the report, closed as rated.

  Its completion time is the rating time, as futbot's rebuild needs. Its locks
  come in a fixed order:
  1. futbot's season transition app lock, shared, waiting 3 s at most;
  2. the report row;
  3. the partition's rebuild app lock, shared, waiting 3 s at most;
  4. the match sequences;
  5. the rating rows, in player order;
  6. the change rows before the rating updates (their trigger locks `dbo.Player`);
  7. the reward progress, then the rank role requests; the report is closed last.
- **Legacy mirror after the commit.** The `dbo.Match` row (robo's head to head),
  its `PlayerStats` records and the `CompetitiveWhrSync` row follow in a
  transaction of their own, so the legacy tables' triggers can never hold a
  rating back. Should it fail, futbot's tick writes the mirror for every completed
  match without one. futbot's WHR runner recalculates WHR from these rows, as
  before.
- **Waiting reports.** A report whose season is not activated yet, whose player
  has no profile yet, or that a lock or the database held back stays pending.
  `modules/recharged/rater.ts` tries it again:
  - every 15 s while its season is due;
  - every 5 minutes, and at once after a Recharged login creates a profile, while
    a player is missing; after 24 hours the report is rejected;
  - 5 s, 15 s, then every minute after a failure, counted per report;
  - hourly, logged once, while a half-done rated match of futbot's from before
    the switch holds it (staff have to complete or cancel that match);
  - once at start.

  Nothing runs while nothing waits.
- **Discord rank roles** stay futbot's, the only part that needs Discord. The
  rating writes `rocci121_toby.CompetitiveRankRoleSync`: one row per player, its
  latest request. futbot's minute tick works it off right after the season
  transitions and deletes a row only by the `Version` it read.
- **Goals.** A report may send each player's goals
  (`ExternalMatchReport.Player1Goals`, `Player2Goals`).
  - From Chill Season 2026 on, MSC 1v1's Sweep Specialist counts wins without a
    goal against (10-0), read from the goals, and MSC 1v1 has no Clutch Player,
    as every best-of-1 win would count. Older seasons, MSC 2v2 and the other games
    keep the game-based rules. futbot reads the goals without range locks, so a
    season's finalization never holds up new reports.

## Consequences

- No Discord login, futbot restart or poll stands between the end of a match and
  its rating. A rating is one request and two short transactions, and the only
  query left while nothing waits is futbot's minute tick.
- futbot keeps the SMS and MSBL queue, `/report1v1` and `/report2v2`, rollbacks,
  season transitions and finalization, and the WHR runner, all with the same MSC
  1v1 rules. Moving those into the website as well is the next step; until then
  the two copies of the rating rules change together or not at all.
- The schema changed once (`npm run ops:recharged-rating-switch -- schema`, deleted
  after it ran on the server): `CompetitiveRankRoleSync` and the two goal columns.
