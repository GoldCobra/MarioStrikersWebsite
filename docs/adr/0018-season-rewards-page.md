# 0018: The season rewards page shows what futbot froze when a season was completed

Status: accepted (2026-12-02)

## Context

The owner asked for a page under Competitive, SEASON REWARDS: a dropdown of the
seasons, newest first, and for the chosen one the three games in columns with
the rewards and who won them. A running season must not appear, not even in
the dropdown.

futbot completes a season in steps (`CompetitiveSeason.LifecycleStatus`:
scheduled, active, ending, completed). When it completes one, it writes per
game and mode what the season ends with: the season awards with their winners
(`CompetitiveSeasonAwardResult`, `…ResultPlayer`: Top 10 by place with the ELO,
Most Wins, Sweep Specialist, Biggest Upset, Clutch Player, Comeback King, Iron
Player, Most Active, Duo of the Season for 2v2; a tie gives each winner a row),
every player's final standing (`CompetitiveSeasonSnapshot`) and the reward
levels reached (`CompetitiveSeasonRewardEarned`, up to Strikers Titan, which
also brings the season's title, ADR 0009). Player profiles already list a
player's awards as SEASON REWARDS (1v1 only).

## Decision

- **A second-level page**, `/season-rewards`, after LEADERBOARDS in the
  Competitive bar, without tabs. Its band is a page tab strip with one tab: the
  season picker, the shared dropdown (ADR 0010) in the active tab's look, the
  seasons by name (not a native select: its field is the tab, and its list keeps
  the site's look). Nothing is chosen and nothing loads until a season is
  picked: the tab says SELECT SEASON (the dropdown's placeholder). The chosen
  season stands in the address (`?season=<number>`, the newest's too), with
  history entries for back and forward, so the address bar holds a link that
  keeps opening that season once a newer one is finished; an address with a
  season opens it at once (owner, 2026-12-02).
- **Only completed seasons** (`LifecycleStatus = 'completed'`): the awards are
  final only then. The list never holds a running or ending season, and
  `GET /api/season-rewards/:season` answers 404 for one, as for any number it
  does not know.
- **Per game, 1v1 as on profiles:** the Top 10 in the leaderboards' rows with
  the final rank icon (from the snapshot) and ELO; the other awards in the
  profile's order (`modules/players/season-awards.ts`), all tied winners
  named, the values in the player titles' type and ELO without decimals; the
  players who reached Strikers Titan in any mode, the season title's rule. A
  game without rewards says so.
- **Fixed lines side by side** (owner, 2026-12-02): every game lists all seven
  1v1 awards (one nobody won keeps its line with a dash), the top 10 keeps the
  room of ten places, and the three columns share their rows (CSS subgrid), so
  each award stands on the same line in every column, also when a tie's names
  wrap. Stacked on phones, a short top 10 is followed by its awards at once.
- **Privacy as on the leaderboards:** a player who hides their stats
  (`dbo.Player.HideStats`) keeps the place but is shown as "Hidden player",
  without id, name or profile link. Names are the stored player names, like the
  leaderboards'.
- **One read, cached:** one batch reads every completed season into the public
  data cache (`SEASON_REWARDS_KEY`); `GET /api/season-rewards` sends the list,
  `GET /api/season-rewards/:season` one season, both cacheable for 30 s.
- **Banners** are the seasons' own (`comp-season-<label>-banner.webp`, the
  Discord event cover's PNG as fallback); a label without artwork shows the
  nearest earlier one's, as on the home page.

## Consequences

- A season appears on the page once futbot has completed it, without a release;
  nothing on the page is written by hand.
- 2v2 stays out until the mode has volume (the profiles' rule).
- futbot can recompute a completed season's awards after a match rollback; the
  page shows the new state after the next cache refresh.
- The Competitive bar has six links: on phones up to about 400px it is swiped,
  like the Games bar.
