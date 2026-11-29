// npm run ops:recharged-titles [-- --apply]: the player's title in Recharged, dbo.PlayerRechargedTitle
// (modules/recharged/title-schema.ts, docs/adr/0016), in the database of apps/api/.env, filled with the selected titles
// Recharged shows. Without --apply a dry run: the whole change in one transaction, checked, then rolled back. With
// --apply the same, committed. Nothing existing changes. Once the table exists it changes nothing and reports the
// players whose two titles break the rule. A one-off migration: deleted once applied (docs/adr/0014).

import { applyRechargedTitles } from "../modules/recharged/title-schema.ts";
import { runOperation } from "./run-operation.ts";

const apply = process.argv.slice(2).includes("--apply");

await runOperation("ops:recharged-titles", async ({ database }) => {
  const report = await applyRechargedTitles(database, { apply });
  return {
    step: "recharged titles",
    applied: report.applied,
    status: report.status,
    created_objects: report.createdObjects,
    website_titles: report.websiteTitles,
    recharged_titles: report.rechargedTitles,
    differences: {
      missing: report.differences.missing,
      not_shown: report.differences.notShown,
      without_website_title: report.differences.withoutWebsiteTitle,
    },
    ...(report.status.startsWith("dry run") ? { hint: "commit it with -- --apply" } : {}),
  };
});
