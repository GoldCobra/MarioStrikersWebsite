// The season rewards page: the season picker, each game's rewards, and the player popup on their names.

import { bindPlayerProfileTriggers } from "../features/players/player-popup.ts";
import { initSeasonRewards } from "../features/season-rewards/season-rewards.ts";

bindPlayerProfileTriggers();
void initSeasonRewards();
