// npm run ops:player-identity [-- --apply] [-- --player <discord id>]: dbo.EnsurePlayer, the one routine that creates
// player profiles, and the check CK_Player_DiscordID (modules/profile/player-identity.ts, docs/adr/0017) in the
// database of apps/api/.env. Without --apply a dry run: the change and its test calls, in transactions that are all
// rolled back. With --apply the change is committed, then checked with calls that write nothing or are rolled back.
// It can run again: then only the procedure's text is written anew. --player names the existing profile the checks
// find (default: the lowest player id).

import { applyPlayerIdentity } from "../modules/profile/player-identity.ts";
import { runOperation } from "./run-operation.ts";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const playerIndex = argv.indexOf("--player");
const existingDiscordId = playerIndex >= 0 ? argv[playerIndex + 1] : undefined;

await runOperation("ops:player-identity", async ({ database }) => {
  if (playerIndex >= 0 && !/^\d{15,20}$/.test(existingDiscordId ?? "")) {
    throw new Error("--player needs the Discord id of an existing profile (15 to 20 digits).");
  }
  const report = await applyPlayerIdentity(database, { apply, ...(existingDiscordId ? { existingDiscordId } : {}) });
  return {
    step: "player identity",
    applied: report.applied,
    status: report.status,
    constraint: report.constraint,
    procedure: report.procedure,
    definition: report.definition,
    checks: report.checks,
    ...(report.applied ? {} : { hint: "commit it with -- --apply" }),
  };
});
