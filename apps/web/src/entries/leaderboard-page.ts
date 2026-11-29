// Leaderboard pages: the rows of the active tab and the player popup on their rows.

import { initLeaderboard } from "../features/leaderboards/leaderboard.ts";
import { bindPlayerProfileTriggers } from "../features/players/player-popup.ts";

bindPlayerProfileTriggers();
initLeaderboard();
