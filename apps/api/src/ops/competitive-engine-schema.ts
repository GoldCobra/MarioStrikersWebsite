// npm run ops:competitive-engine-schema [-- --apply]: the engine's outbox table rocci121_toby.CompetitiveDiscordEvent
// (modules/competitive/outbox-schema.ts, docs/adr/0020) in the database of apps/api/.env. Without --apply a dry run: the
// whole change in one transaction, checked, then rolled back. With --apply the same, committed. Nothing existing
// changes, and it can run again: once the table exists in full it reports "nothing to change". A one-off migration:
// deleted once applied (docs/adr/0014).

import { applyEngineSchema } from "../modules/competitive/outbox-schema.ts";
import { runOperation } from "./run-operation.ts";

const apply = process.argv.slice(2).includes("--apply");

await runOperation("ops:competitive-engine-schema", async ({ database }) => {
  const report = await applyEngineSchema(database, { apply });
  return {
    step: "schema",
    applied: report.applied,
    status: report.status,
    created_objects: report.createdObjects,
    ...(report.status.startsWith("dry run") ? { hint: "commit it with -- --apply" } : {}),
  };
});
