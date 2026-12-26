import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHostIdentity, openHostStateDb } from "../../../../src/engine/host/host-db";
import { hostDeviceSigner } from "../../../../src/engine/host/device-key-store";
import { protectedHostKeys } from "../../../../src/engine/host/protected-host";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../../../../src/engine/db";
import { openSqlite } from "../../../../src/engine/db/sqlite";
import { written } from "../../../../src/engine/db/workspace-names";

// Another program that has the database for a moment: this file once more.
if (process.argv[2] === "hold") {
  const db = openSqlite(process.argv[3]!);
  // With a write-ahead log an ordinary lock still lets others read.
  db.pragma("locking_mode = EXCLUSIVE");
  db.exec("BEGIN EXCLUSIVE");
  process.stdout.write("held");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
  db.close();
  process.exit();
}

const local = openSqlite(":memory:");
const host = openSqlite(":memory:", { hostLedger: true });
try {
  const missing = "SELECT 1 WHERE 0";
  assert.equal(local.prepare(missing).get(), null);
  assert.equal(local.prepare(missing).pluck().get(), null);
  assert.equal(host.prepare(missing).get(), undefined);
  assert.equal(host.prepare(missing).pluck().get(), undefined);
  assert.equal(host.prepare("SELECT NULL").pluck().get(), null);
  // Both are read and written the same way otherwise.
  for (const db of [local, host]) {
    const bytes = Buffer.from([0, 1, 255]);
    db.exec("CREATE TABLE blobs (body BLOB NOT NULL)");
    db.prepare("INSERT INTO blobs VALUES (?)").run(bytes);
    assert.deepEqual(db.prepare("SELECT body FROM blobs").pluck().get(), bytes);
    const rows = "SELECT @x AS a, 1 AS b UNION ALL SELECT 2, 3";
    const values = db.prepare(rows).pluck();
    assert.deepEqual(values.all({ x: 6 }), [6, 2]);
    assert.deepEqual([...values.iterate({ x: 7 })], [7, 2]);
    assert.deepEqual(db.prepare(rows).get({ x: 8 }), { a: 8, b: 1 });
    assert.deepEqual([...db.prepare(rows).iterate({ x: 8 })], [{ a: 8, b: 1 }, { a: 2, b: 3 }]);
    assert.equal(values.get({ x: 9 }), 9);
    db.pragma("secure_delete = FAST");
    assert.equal(db.pragma("secure_delete", { simple: true }), 2);
    assert.deepEqual(db.pragma("secure_delete"), [{ secure_delete: 2 }]);
    assert.equal(db.inTransaction, false);
    db.exec("BEGIN IMMEDIATE");
    assert.equal(db.inTransaction, true);
    db.exec("ROLLBACK");
    assert.equal(db.inTransaction, false);
  }
} finally {
  host.close();
  local.close();
}

// Recovery starts from Node-created profiles. Also exercise a first launch with Bun.
const dir = mkdtempSync(join(tmpdir(), "bun-ledger-"));
const unlock = randomBytes(32);
function identity(mode: "provision" | "resume") {
  const db = openHostStateDb(join(dir, "host.db"), { bootId: randomUUID() });
  try {
    if (mode === "provision") ensureHostIdentity(db);
    const { store, invitationKey } = protectedHostKeys(db, unlock, mode);
    invitationKey.fill(0);
    return hostDeviceSigner(db, store).publicKey;
  } finally {
    db.close();
  }
}
try {
  assert.equal(identity("provision"), identity("resume"));

  // A computer looks for new names only after a write, its own or another process's.
  const engine = join(dir, "zeros.db");
  setZerosDbPathForTesting(engine);
  openZerosDb().exec("CREATE TABLE probe (n INTEGER)");
  const before = written();
  assert.equal(written(), before);
  openZerosDb().prepare("INSERT INTO probe VALUES (?)").run(1);
  const own = written();
  assert.notEqual(own, before);
  const other = openSqlite(engine);
  try { other.prepare("INSERT INTO probe VALUES (?)").run(2); } finally { other.close(); }
  assert.notEqual(written(), own);

  // At a start it waits for whoever holds the database. Bun doesn't by itself, before the engine tells it to.
  closeZerosDb();
  const holder = spawn(process.execPath, [fileURLToPath(import.meta.url), "hold", engine], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise(resolve => holder.stdout.once("data", resolve));
  assert.equal(openZerosDb().prepare("SELECT COUNT(*) FROM probe").pluck().get(), 2);
} finally {
  closeZerosDb();
  unlock.fill(0);
  rmSync(dir, { recursive: true, force: true });
}
