# 0020: One competitive rating engine, in the website backend

Status: accepted (2026-12-04); takes over what [ADR 0019](0019-website-rates-recharged-reports.md) left with futbot

## Context

[ADR 0019](0019-website-rates-recharged-reports.md) moved the rating of Recharged reports into the backend. The Discord
bot futbot kept the rest of the competitive engine:

- the results of its SMS and MSBL rated queue;
- the tournament reports `/report1v1` and `/report2v2`;
- rollbacks and partition rebuilds;
- season transitions and finalization;
- the WHR runner and the legacy mirror's fallback.

So the rating rules existed twice. futbot's rollback recomputed ratings the website wrote with its own copy, so any
difference between the copies would make a player's ELO jump. Recharged ratings also still waited on futbot's tick to
activate a season.

The owner decided that futbot leaves the rating altogether. It should take the shortest way, with no needless steps,
and it must not become unstable, because many players depend on it.

## Decision

- **One engine** (`apps/api/src/modules/competitive/`) rates, rolls back and rebuilds. Its rules are `rating.ts` and
  `rewards.ts`, the only copy.
- **futbot only does Discord:** its match threads and buttons, the games of a match, rank roles and notices. It
  calls the engine through internal routes outside `/api/`, which nginx never proxies:
  - `POST /internal/competitive/matches/:id/complete`;
  - `POST /internal/competitive/reports`;
  - `POST /internal/competitive/rollbacks`.

  Each call carries the bearer `COMPETITIVE_INTERNAL_SECRET`. Without it the routes answer like unknown paths.
- **futbot's numbers, to the last bit.** `futbot-vectors.json` holds results recorded from futbot's own code before
  its copy was removed: live ratings of generated matches and replays of generated partitions. The tests hold the
  engine to them, under the placement rules futbot recorded them with (since 2026-12-05 every game and mode of Chill
  2026 places like MSC 1v1, `placementRulesFor`).
- **One transaction per write, in futbot's lock order.** The lock protocol:
  1. the app lock `competitive-season-transition`, shared by every rating and rollback;
  2. the subject row;
  3. the partition's `competitive-rating-rebuild:{s}:{g}:{m}`: shared for ratings, exclusive for a rollback;
  4. the number sequences;
  5. the rating rows, in player order;
  6. the change rows before the rating updates;
  7. the reward progress.

  Transactions stay READ COMMITTED: the app locks and futbot's lock hints keep the writers apart.
- **A queue match** keeps futbot's semantics:
  - a match is rated once; existing change rows are answered as they are;
  - a cancelled match, or one whose season is over, is never rated;
  - the completion time is the rating time;
  - the rating rows are written one statement per player in participant order, because the season's Top 10 breaks
    ties on `UpdatedAtUtc`.

  The legacy mirror follows in a transaction of its own.
- **A manual report** is one transaction: the legacy `ReportScore` or `ReportScore2`, the completed match
  `manual:<1|2>:<legacy id>`, its rating and the link to the legacy row. A report is stored whole or not at all, and
  is never rated twice.
- **A rollback** replays the partition (`replay.ts`, futbot's `_rebuildRatingPartitionCore`) on a connection of its
  own with the player activity triggers paused. A completed season also gets its earned tiers and awards again
  (`awards.ts`). The legacy mirror is taken back and the state is read back afterwards.
- **Errors futbot acts on carry an engine code:**

  | Answer | futbot's reaction |
  |---|---|
  | `MATCH_CANCELLED`, `SEASON_CLOSED` | the result is dropped |
  | `ENGINE_ERROR` and the other refusals | its failure path |
  | `ENGINE_BUSY`, `DB_UNAVAILABLE` | sends it again later |

  futbot treats any answer without an engine code the same as busy, for example a route that is off or a backend
  being replaced. So a misconfiguration can never lose a queue result.
- **The background work moves too**, as jobs of the API (`jobs.ts`), each switched on by its name in
  `COMPETITIVE_JOBS` and run every minute in futbot's tick order:
  - `seasons`: futbot's ending, finalization and activation (`seasons.ts`), statement for statement. Each step is one
    transaction under `competitive-season-transition`, exclusive and without waiting;
  - `mirror`: the legacy mirror's fallback, which also takes back the mirror of a rolled-back match that was left;
  - `whr`: futbot's WHR runner (`modules/whr/`). The math runs in a worker thread, held to numbers recorded from futbot
    (`futbot-whr-vectors.json`); the app lock `competitive-whr-runner` keeps two runners apart.
- **Discord effects go through an outbox**, `rocci121_toby.CompetitiveDiscordEvent`. A season step writes what futbot
  has to do in its own transaction: close the searches, the notice in a cancelled match's thread, the rank-role wipe.
  The jobs write their log lines there too. futbot works the events off in `Id` order, at most once each, like
  `CompetitiveRankRoleSync`.
- **Maintenance moves along:** `npm run ops:competitive-rebuild` covers a partition rebuild, a season's awards, and a
  late legacy result rated with its real date; `npm run ops:whr` covers WHR recalculations and its status.

## Consequences

- futbot's rating copy, its rollback and rebuild code and its backfill scripts go. The rules can no longer diverge.
- futbot needs the backend for a rating. A backend release or restart delays a queue result: futbot keeps it in its
  persisted pending writes and sends it again, as it does when the database is away.
- Since 2026-12-04 the backend runs `COMPETITIVE_JOBS=seasons,mirror,whr`. futbot works off the outbox in a 5-second
  loop, and its copies of the season steps, the WHR runner and the mirror fallback are gone. The switch went futbot
  first, the backend second, so two runners never overlapped.
- Exactly one API process runs the jobs. A release briefly runs two; the season transition lock, the mirror's row
  locks and the WHR runner lock keep their work single then too.
