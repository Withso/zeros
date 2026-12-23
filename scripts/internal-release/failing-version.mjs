// A new version that migrates a host's databases and then never serves, and what those databases hold.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/** Runs in the failing version itself, at the start of its host.cjs. It empties every table, so nothing of its work can pass for the old content. */
/* global require, __dirname -- it runs inside a CommonJS release */
/* eslint-disable @typescript-eslint/no-require-imports */
function migrate(when, code) {
  const { basename, dirname, join } = require("node:path"), fs = require("node:fs"), args = process.argv.slice(2);
  // With a Relay the real host is a child of its own, `host relay`, which gets no profile.
  const starts = args[0] === "host" && (when === "service" ? args[1] === "service" && ["start", "run"].includes(args[2]) : ["start", "relay"].includes(args[1]));
  if (!starts) return false;
  const root = dirname(__dirname), pending = join(root, "pending-update");
  const migrateAll = data => {
    for (const name of ["host.db", "zeros.db"]) {
      const { DatabaseSync } = require("node:sqlite"), file = join(data, name), db = new DatabaseSync(file);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
      // The supervisor starts a failing host again. Only its first start migrates.
      if (tables.includes("later_version")) continue;
      const copy = file + ".pre-migration-v1-" + new Date().toISOString().replace(/[-:.]/g, "") + ".bak";
      db.prepare("VACUUM INTO ?").run(copy);
      if (process.platform !== "win32") fs.chmodSync(copy, 0o600);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA foreign_keys = OFF; CREATE TABLE later_version(id)");
      for (const table of tables) { try { db.exec('DELETE FROM "' + table + '"'); } catch { /* kept by a trigger */ } }
    }
  };
  if (when === "host") {
    // Its own program opens the databases, answers the updater and waits. It dies in the start that follows, before it works for anybody.
    const unlink = fs.unlinkSync;
    fs.unlinkSync = file => {
      if (fs.existsSync(pending) && basename(file) === "update-wait") {
        migrateAll(join(dirname(file), "data"));
        process.kill(process.pid, "SIGKILL");
      }
      return unlink(file);
    };
    return false;
  }
  const profile = args[args.indexOf("--profile") + 1], data = join(profile, "data");
  if (fs.existsSync(pending) && fs.existsSync(data)) {
    fs.writeFileSync(join(profile, "update-wait"), fs.readFileSync(join(root, "pending-update-id")), { mode: 0o600 });
    migrateAll(data);
  }
  process.exitCode = code;
  return true;
}
/* eslint-enable @typescript-eslint/no-require-imports */
/** `service`: the service itself refuses to start. `host`: its host opens the databases and waits, and dies in its whole start each time. */
export const failingProgram = (when, code = 73) => `if ((${migrate})(${JSON.stringify(when)}, ${code})) return;\n`;

/** Each table's columns and rows as a digest, and how many rows. */
export function databases(profile) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite"), found = {};
  for (const name of ["host.db", "zeros.db"]) {
    const db = new DatabaseSync(join(profile, "data", name), { readOnly: true });
    try {
      db.exec("BEGIN");
      for (const { name: table, sql } of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        const read = db.prepare(`SELECT * FROM "${table}"`);
        read.setReadBigInts(true);
        const rows = read.all().map(row => JSON.stringify(row, (_, value) => typeof value === "bigint" ? `${value}n` : value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value));
        found[`${name} ${table}`] = { sql, rows: rows.length, digest: createHash("sha256").update(rows.sort().join("\n")).digest("hex") };
      }
    } finally { db.close(); }
  }
  return found;
}

/** The tables that differ. */
export const changed = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])]
  .filter(table => JSON.stringify(before[table]) !== JSON.stringify(after[table]));

export const copiesIn = profile => readdirSync(join(profile, "data")).filter(name => name.includes(".pre-migration-") || name.endsWith("-journal"));
