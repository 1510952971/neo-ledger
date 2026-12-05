import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("ledger live sync watches the shared revision for all tracked ledger data", async () => {
  const hook = await source("app/ledger-live-sync-state.ts");
  const route = await source("app/api/sync/revision/route.ts");
  const db = await source("db/index.ts");

  assert.match(hook, /\/api\/sync\/revision\?/u);
  assert.doesNotMatch(hook, /\/api\/transactions\/revision\?/u);
  assert.doesNotMatch(hook, /limit:\s*["']1["']/u);
  assert.match(route, /ledger_sync_revisions/u);
  assert.match(route, /owner_sync_revisions/u);
  assert.match(db, /"accounts"/u);
  assert.match(db, /for \(const table of trackedTables\)/u);
  assert.match(db, /\$\{table\}_sync_revision_insert/u);
  assert.match(db, /"category_budgets"/u);
  assert.match(db, /"transactions"/u);
  assert.match(db, /\$\{table\}_sync_revision_update/u);
  assert.match(db, /\$\{table\}_sync_revision_delete/u);
});
