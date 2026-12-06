// npm run ops:shame-title-schema [-- --apply]: the titles of shame's table dbo.PlayerShameTitle
// (modules/titles/shame-schema.ts, docs/adr/0021) in the database of apps/api/.env. Without --apply a dry run: the
// whole change in one transaction, checked, then rolled back. With --apply the same, committed. Nothing existing
// changes, and it can run again: once the table exists in full it reports "nothing to change". A one-off migration:
// deleted once applied (docs/adr/0014).

import { applyShameTitleSchema } from "../modules/titles/shame-schema.ts";
import { runOperation } from "./run-operation.ts";

const apply = process.argv.slice(2).includes("--apply");

await runOperation("ops:shame-title-schema", async ({ database }) => {
  const report = await applyShameTitleSchema(database, { apply });
  return {
    step: "schema",
    applied: report.applied,
    status: report.status,
    created_objects: report.createdObjects,
    ...(report.status.startsWith("dry run") ? { hint: "commit it with -- --apply" } : {}),
  };
});
