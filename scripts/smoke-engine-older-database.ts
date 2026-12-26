// Makes a local database that is one step older than this checkout's, at the path given, for smoke-engine.mjs. Run by Bun:
// on a Mac that is the system's own SQLite, on which the packaged engine runs as well.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { MIGRATIONS } from "../apps/desktop/src/engine/db/migrations";
import { openSqlite } from "../apps/desktop/src/engine/db/sqlite";

const file = process.argv[2]!, latest = Math.max(...MIGRATIONS.map(({ version }) => version));
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
const db = openSqlite(file);
db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
const applied = db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)");
for (const { version, name, up } of MIGRATIONS) {
  if (version === latest) continue;
  // Step 22 adds a column that a new database has since step 21.
  if (version !== 22) db.exec(up);
  applied.run(version, name);
}
db.close();
console.log(latest - 1);
