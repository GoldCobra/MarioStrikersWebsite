// Invented season rewards for local development and the comparison checks: rows shaped like the live batch
// (modules/season-rewards/repository.ts) and mapped by the live code. Two completed seasons; Burst holds a tie, a
// player who hides their stats and a game without rewards, so every case of the page is drawn.

import type { Row } from "../db/database.ts";
import { buildSeasonRewards, type SeasonRewardsData } from "../modules/season-rewards/service.ts";

const DAY_MS = 86_400_000;
const GAME_ID = { msbl: 3, msc: 1, sms: 2 } as const;

interface FixtureRewardPlayer {
  readonly player_id: number;
  readonly name: string;
}

type GameKey = keyof typeof GAME_ID;

interface FixtureAward {
  readonly code: string;
  readonly name: string;
  readonly label: string;
  /** Player ids; several for a tie. */
  readonly winners: readonly number[];
}

interface FixtureGame {
  /** Player ids from first place down. */
  readonly topTen: readonly number[];
  readonly bestElo: number;
  readonly awards: readonly FixtureAward[];
  readonly titans: readonly number[];
}

interface FixtureSeason {
  readonly id: number;
  readonly seasonNumber: number;
  readonly displayName: string;
  /** Days before the fixture's now. */
  readonly startDaysAgo: number;
  readonly endDaysAgo: number;
  readonly games: Partial<Record<GameKey, FixtureGame>>;
}

/** Shown as "Hidden player": this fixture player hides their stats on the season rewards page. */
const HIDDEN_PLAYER_ID = 11;

const award = (code: string, name: string, label: string, ...winners: number[]): FixtureAward => ({
  code,
  name,
  label,
  winners,
});

const SEASONS: readonly FixtureSeason[] = [
  {
    id: 2,
    seasonNumber: 1,
    displayName: "Burst Season 2026",
    startDaysAgo: 112,
    endDaysAgo: 21,
    games: {
      msbl: {
        topTen: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        bestElo: 2031,
        awards: [
          award("MOST_WINS", "Most Wins", "61 wins", 3),
          award("SWEEP_SPECIALIST", "Sweep Specialist", "14 sweeps", 2),
          award("BIGGEST_UPSET", "Biggest Upset", "212.50 ELO underdog", 9),
          award("CLUTCH_PLAYER", "Clutch Player", "9 clutch wins", 4, 6),
          award("COMEBACK_KING", "Comeback King", "7 comeback wins", 5),
          award("IRON_PLAYER", "Iron Player", "88 matches", 1),
          award("MOST_ACTIVE", "Most Active", "104 matches", 7),
        ],
        titans: [1],
      },
      msc: {
        topTen: [2, 4, 1, 8, 12, HIDDEN_PLAYER_ID, 14, 5, 16, 3],
        bestElo: 1874,
        awards: [
          award("MOST_WINS", "Most Wins", "47 wins", 4),
          award("SWEEP_SPECIALIST", "Sweep Specialist", "11 sweeps", 8),
          award("BIGGEST_UPSET", "Biggest Upset", "164.75 ELO underdog", 16),
          award("CLUTCH_PLAYER", "Clutch Player", "6 clutch wins", HIDDEN_PLAYER_ID),
          award("COMEBACK_KING", "Comeback King", "5 comeback wins", 12),
          award("IRON_PLAYER", "Iron Player", "63 matches", 2),
          award("MOST_ACTIVE", "Most Active", "79 matches", 14),
        ],
        titans: [],
      },
    },
  },
  {
    id: 1,
    seasonNumber: 0,
    displayName: "Chill Season 2025",
    startDaysAgo: 300,
    endDaysAgo: 210,
    games: {
      msbl: {
        topTen: [3, 1, 6, 2, 9, 7],
        bestElo: 1798,
        awards: [
          award("MOST_WINS", "Most Wins", "38 wins", 3),
          award("COMEBACK_KING", "Comeback King", "4 comeback wins", 6),
          award("MOST_ACTIVE", "Most Active", "57 matches", 1),
        ],
        titans: [],
      },
      msc: {
        topTen: [4, 2, 8, 1, 12, 5, 3, 14, 16, 7],
        bestElo: 1756,
        awards: [
          award("MOST_WINS", "Most Wins", "33 wins", 2),
          award("SWEEP_SPECIALIST", "Sweep Specialist", "8 sweeps", 4),
          award("IRON_PLAYER", "Iron Player", "41 matches", 8),
          award("MOST_ACTIVE", "Most Active", "52 matches", 2, 12),
        ],
        titans: [],
      },
      sms: {
        topTen: [5, 9, 2, 13, 7],
        bestElo: 1702,
        awards: [
          award("MOST_WINS", "Most Wins", "29 wins", 9),
          award("CLUTCH_PLAYER", "Clutch Player", "5 clutch wins", 5),
        ],
        titans: [],
      },
    },
  },
];

/** The final rank of a place: 19 (Strikers Titan) for a Titan, else one step per place below Master III. */
function finalRank(place: number, isTitan: boolean): number {
  return isTitan ? 19 : Math.max(10, 18 - place);
}

export function fixtureSeasonRewards(players: readonly FixtureRewardPlayer[], now: number): SeasonRewardsData {
  const nameOf = (playerId: number): string => players.find((player) => player.player_id === playerId)?.name ?? "";
  const playerColumns = (playerId: number): Row => ({
    PlayerId: playerId,
    PlayerName: nameOf(playerId),
    HideStats: playerId === HIDDEN_PLAYER_ID,
  });
  const seasons: Row[] = [];
  const awards: Row[] = [];
  const titans: Row[] = [];
  for (const season of SEASONS) {
    seasons.push({
      Id: season.id,
      SeasonNumber: season.seasonNumber,
      DisplayName: season.displayName,
      StartDateUtc: new Date(now - season.startDaysAgo * DAY_MS),
      EndDateUtc: new Date(now - season.endDaysAgo * DAY_MS),
    });
    for (const [key, game] of Object.entries(season.games) as [GameKey, FixtureGame][]) {
      const base = { SeasonId: season.id, GameId: GAME_ID[key] };
      game.topTen.forEach((playerId, index) => {
        const elo = game.bestElo - index * 37 - (index % 3) * 4 + 0.25;
        awards.push({
          ...base,
          AwardCode: "TOP_10",
          AwardName: "Top 10",
          RankPosition: index + 1,
          MetricValue: elo,
          MetricLabel: `${elo.toFixed(2)} ELO`,
          ...playerColumns(playerId),
          FinalRankNumber: finalRank(index + 1, game.titans.includes(playerId)),
        });
      });
      for (const entry of game.awards) {
        for (const playerId of entry.winners) {
          awards.push({
            ...base,
            AwardCode: entry.code,
            AwardName: entry.name,
            RankPosition: 1,
            MetricValue: Number.parseFloat(entry.label),
            MetricLabel: entry.label,
            ...playerColumns(playerId),
            FinalRankNumber: null,
          });
        }
      }
      for (const playerId of game.titans) titans.push({ ...base, ...playerColumns(playerId) });
    }
  }
  return buildSeasonRewards({ seasons, awards, titans });
}
