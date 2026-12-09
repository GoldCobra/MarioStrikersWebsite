// npm run ops:xp-check: the XP system's integrity check (docs/adr/0022, modules/xp/integrity.ts). Read-only without
// `-- --apply`; with it (only with the owner's OK) it writes missing XP and sets wrong totals to the ledger's sums.

import { checkXpIntegrity } from "../modules/xp/integrity.ts";
import { createSqlXpStore } from "../modules/xp/repository.ts";
import { createXpService } from "../modules/xp/service.ts";
import { runOperation } from "./run-operation.ts";

await runOperation("ops:xp-check", ({ database, log }) => {
  const store = createSqlXpStore(database);
  return checkXpIntegrity(database, store, createXpService({ store, log }), process.argv.includes("--apply"));
});
