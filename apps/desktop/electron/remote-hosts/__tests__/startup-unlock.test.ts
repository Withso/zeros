import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { protectStartupKey, unlockStartupKey } from "../driver/startup-unlock";

it("requires an interactive unlock on a keyring-free Linux host, without saving a password", async () => {
  const unlock = randomBytes(32);
  const password = "synthetic-private-phrase";
  const record = await protectStartupKey(unlock, async () => password, "linux");
  expect(record.kind).toBe("manual");
  for (const secret of [password, unlock.toString("base64"), unlock.toString("hex")])
    expect(JSON.stringify(record)).not.toContain(secret);
  await expect(unlockStartupKey(record, undefined, "linux")).rejects.toThrow("unlock-required");
  await expect(unlockStartupKey(record, async () => "wrong-fixture-phrase", "linux")).rejects.toThrow();
  expect(await unlockStartupKey(record, async () => password, "linux")).toEqual(unlock);
});

it("never falls back to a different method or another platform", async () => {
  const ask = vi.fn(async () => "long fixture password");
  const key = randomBytes(32);
  await expect(protectStartupKey(key, async () => "short", "linux")).rejects.toThrow();
  const record = await protectStartupKey(key, ask, "linux");
  ask.mockClear();
  await expect(unlockStartupKey(record, ask, "darwin")).rejects.toThrow();
  await expect(unlockStartupKey({ ...record, kind: "dpapi" }, ask, "linux")).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
});

it.runIf(process.platform === "win32")("reopens a Windows key with current-user DPAPI only", async () => {
  const key = randomBytes(32);
  const record = await protectStartupKey(key);
  expect(record.kind).toBe("dpapi");
  expect(await unlockStartupKey(record)).toEqual(key);
  await expect(unlockStartupKey({ ...record, sealed: "YQ==" })).rejects.toThrow();
}, 30_000);
