import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHostIdentity, openHostStateDb } from "../../../../src/engine/host/host-db";
import { hostDeviceSigner } from "../../../../src/engine/host/device-key-store";
import { protectedHostKeys } from "../../../../src/engine/host/protected-host";
import { openSqlite } from "../../../../src/engine/db/sqlite";

const local = openSqlite(":memory:");
const host = openSqlite(":memory:", { hostLedger: true });
try {
  const missing = "SELECT 1 WHERE 0";
  assert.equal(local.prepare(missing).get(), null);
  assert.equal(host.prepare(missing).get(), undefined);
  assert.equal(host.prepare(missing).pluck().get(), undefined);
  assert.equal(host.prepare("SELECT NULL").pluck().get(), null);
  const bytes = Buffer.from([0, 1, 255]);
  host.exec("CREATE TABLE blobs (body BLOB NOT NULL)");
  host.prepare("INSERT INTO blobs VALUES (?)").run(bytes);
  assert.deepEqual(host.prepare("SELECT body FROM blobs").pluck().get(), bytes);
  const rows = "SELECT @x AS a, 1 AS b UNION ALL SELECT 2, 3";
  const values = host.prepare(rows).pluck();
  assert.deepEqual(values.all({ x: 6 }), [6, 2]);
  assert.deepEqual([...values.iterate({ x: 7 })], [7, 2]);
  assert.deepEqual(host.prepare(rows).get({ x: 8 }), { a: 8, b: 1 });
  assert.equal(values.get({ x: 9 }), 9);
  host.pragma("secure_delete = FAST");
  assert.equal(host.pragma("secure_delete", { simple: true }), 2);
  assert.deepEqual(host.pragma("secure_delete"), [{ secure_delete: 2 }]);
  assert.equal(host.inTransaction, false);
  host.exec("BEGIN IMMEDIATE");
  assert.equal(host.inTransaction, true);
  host.exec("ROLLBACK");
  assert.equal(host.inTransaction, false);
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
} finally {
  unlock.fill(0);
  rmSync(dir, { recursive: true, force: true });
}
