import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ensureHostIdentity, openHostStateDb } from "../host-db";
import { hostDeviceSigner, readHostDeviceKey } from "../device-key-store";
import { protectedHostKeys } from "../protected-host";

function profile() {
  const folder = mkdtempSync(join(tmpdir(), "key-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return () => {
    const db = openHostStateDb(join(folder, "host.db"), { bootId: randomUUID() });
    onTestFinished(() => { if (db.open) db.close(); });
    ensureHostIdentity(db);
    return db;
  };
}

it("recovers the pinned device and invitation keys after a restart only with the original unlock key", () => {
  const open = profile();
  const first = open();
  const unlock = randomBytes(32);
  expect(() => protectedHostKeys(first, unlock, "resume")).toThrow();
  expect(readHostDeviceKey(first)).toBeNull();
  const initial = protectedHostKeys(first, unlock, "provision");
  const publicKey = hostDeviceSigner(first, initial.store).publicKey;
  const row = first.prepare("SELECT sealed FROM host_sealed_keys").pluck().get() as Buffer;
  expect(row.includes(initial.invitationKey)).toBe(false);
  expect(row.includes(unlock)).toBe(false);
  expect(row.includes(initial.store.load()!.export({ format: "der", type: "pkcs8" }))).toBe(false);
  first.close();

  const next = open();
  for (const bytes of [randomBytes(32), Buffer.alloc(0)]) {
    expect(() => protectedHostKeys(next, bytes, "resume")).toThrow();
    expect(() => protectedHostKeys(next, bytes, "provision")).toThrow();
  }
  const restored = protectedHostKeys(next, unlock, "resume");
  expect(hostDeviceSigner(next, restored.store).publicKey).toEqual(publicKey);
  expect(restored.invitationKey.equals(initial.invitationKey)).toBe(true);
  expect(() => next.prepare("INSERT OR REPLACE INTO host_sealed_keys VALUES (1, ?)").run(row)).toThrow();
  expect(() => next.exec("DELETE FROM host_sealed_keys")).toThrow();
  expect(() => next.exec("UPDATE host_sealed_keys SET sealed = randomblob(108)")).toThrow();
  const wrong = profile()();
  wrong.prepare("INSERT INTO host_sealed_keys VALUES (1, ?)").run(row);
  expect(() => protectedHostKeys(wrong, unlock, "resume")).toThrow();
});

it("never replaces a device established with a different store", () => {
  const db = profile()();
  const key = hostDeviceSigner(db, { kind: "fixture-file", create: key => key!, load: () => null });
  expect(() => protectedHostKeys(db, randomBytes(32), "provision")).toThrow();
  expect(readHostDeviceKey(db)).toBe(key.publicKey);
});
