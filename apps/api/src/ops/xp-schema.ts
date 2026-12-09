// npm run ops:xp-schema: adds the XP system's tables (docs/adr/0022, modules/xp/schema.ts). Without `-- --apply` it
// only says what it would do; with it, one checked transaction. Removed once it ran on production.

import { applyXpSchema } from "../modules/xp/schema.ts";
import { runOperation } from "./run-operation.ts";

await runOperation("ops:xp-schema", ({ database }) => applyXpSchema(database, process.argv.includes("--apply")));
