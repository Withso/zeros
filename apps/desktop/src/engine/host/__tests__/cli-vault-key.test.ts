import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  accountVault, CliVaultBusyError, loadStoredVaultKey, openAccountVault, removeVaultKey, storedVaultKey, StoredVaultKey, storeVaultKey, VAULT_KEY_PROTECTION,
} from "../../../cli-vault";
import { VAULT_V2_MAGIC } from "../../../cli-vault-slots";
import type { SealedKeyStoreDeps } from "../sealed-key-store";

if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });

const lease = "zd-1234abcd-12345678abcd";
const other = "zd-1234abcd-12345678abce";
const mirror = "a".repeat(64);
// The user-only file needs no Keychain or systemd-creds. Windows keeps no POSIX file modes, so there the
// key is stored as a Windows host stores it, with a stand-in for DPAPI and the access-list check.
const onWindows = process.platform === "win32";
const store: SealedKeyStoreDeps = onWindows
  ? { platform: "win32", dpapi: (_method, data) => Buffer.from(data.map(byte => byte ^ 0x5a)), windowsStorage: () => {} }
  : { platform: "linux", exists: () => false };
const storage = onWindows ? "dpapi" : "user-file";

function setup() {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cvk-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const phrase: string = randomUUID();
  const vault = (mirrorKey?: string, name = lease) => accountVault(home, name, mirrorKey);
  const held = <T>(handle: ReturnType<typeof accountVault>, step: (v: ReturnType<typeof accountVault>) => T) => {
    try { return step(handle); } finally { handle.release(); }
  };
  const file = (name: string) => join(home, ".zeros-cli-dev", name + ".sealed");
  held(vault(), v => v.save(phrase, { account: "a", n: 1 }));
  held(vault(mirror), v => v.save(phrase, { checkpoint: 1 }));
  return { home, phrase, vault, held, file };
}

const isV2 = (bytes: Buffer) => bytes.subarray(0, 8).equals(VAULT_V2_MAGIC);

it("keeps the first format until a key is stored, then opens the login and its mirrors with the phrase or the key", async () => {
  const { home, phrase, vault, held, file } = setup();
  expect(isV2(readFileSync(file(lease)))).toBe(false);
  expect(storedVaultKey(home, lease, store)).toBeNull();

  expect(await storeVaultKey(home, lease, phrase, store)).toBe(storage);
  expect(storedVaultKey(home, lease, store)).toBe(storage);
  expect(VAULT_KEY_PROTECTION["user-file"]).toMatch(/^The CLI login key is kept in a file only your account can read.*can use this CLI login\.$/);
  expect([file(lease), file(lease + ".mirror-" + mirror)].map(f => isV2(readFileSync(f)))).toEqual([true, true]);
  await expect(storeVaultKey(home, lease, phrase, store)).rejects.toThrow(/already stored/);

  const loaded = await loadStoredVaultKey(home, lease, store);
  if (!loaded.ok) throw new Error(loaded.message);
  const key = loaded.key;
  // Both were written before the switch to the second format; the key opens them now.
  expect(held(vault(), v => v.open(key))).toEqual({ account: "a", n: 1 });
  expect(held(vault(mirror), v => v.open(key))).toEqual({ checkpoint: 1 });
  expect(held(vault(mirror), v => v.open(phrase))).toEqual({ checkpoint: 1 });
  // A save under either credential keeps both working.
  held(vault(), v => v.save(key, { account: "a", n: 2 }));
  held(vault(mirror), v => v.save(phrase, { checkpoint: 2 }));
  expect(held(vault(), v => v.open(phrase))).toEqual({ account: "a", n: 2 });
  expect(held(vault(mirror), v => v.open(key))).toEqual({ checkpoint: 2 });
  // A mirror record made later, unattended, also opens with the phrase.
  const later = "b".repeat(64);
  held(vault(later), v => v.save(key, { checkpoint: 3 }));
  expect(held(vault(later), v => v.open(phrase))).toEqual({ checkpoint: 3 });
  expect(() => held(vault(), v => v.open(new StoredVaultKey(randomBytes(32))))).toThrow();
});

it.skipIf(onWindows)("enforces private file consent at the actual storage choice", async () => {
  const { home, phrase } = setup();
  const options = { ...store, allowUserFile: false };
  await expect(storeVaultKey(home, lease, phrase, options)).rejects.toThrow(/private file/i);
  expect(storedVaultKey(home, lease, store)).toBeNull();
});

it("refuses a slot or file moved to another login or mirror, and any change to the header", async () => {
  const { home, phrase, vault, held, file } = setup();
  await storeVaultKey(home, lease, phrase, store);
  copyFileSync(file(lease), file(other));
  expect(() => held(vault(undefined, other), v => v.open(phrase))).toThrow();
  copyFileSync(file(lease + ".mirror-" + mirror), file(lease + ".mirror-" + "c".repeat(64)));
  expect(() => held(vault("c".repeat(64)), v => v.open(phrase))).toThrow();
  const bytes = readFileSync(file(lease));
  const length = bytes.readUInt32BE(8);
  const header = JSON.parse(bytes.subarray(12, 12 + length).toString());
  // Swapping in the stored slot of another store of the same login is refused by the body's AEAD.
  header.stored = { ...header.stored, nonce: randomBytes(12).toString("base64") };
  const json = Buffer.from(JSON.stringify(header));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(json.length);
  writeFileSync(file(lease), Buffer.concat([VAULT_V2_MAGIC, size, json, bytes.subarray(12 + length)]), { mode: 0o600 });
  expect(() => held(vault(), v => v.open(phrase))).toThrow();
});

it("removes the key: without the phrase only the slot goes; with it everything returns to the phrase alone", async () => {
  const { home, phrase, vault, held, file } = setup();
  await storeVaultKey(home, lease, phrase, store);
  const first = await loadStoredVaultKey(home, lease, store);
  if (!first.ok) throw new Error(first.message);
  expect(await removeVaultKey(home, lease, null, store)).toEqual({ removed: true, rotated: false });
  expect(storedVaultKey(home, lease, store)).toBeNull();
  expect(() => held(vault(), v => v.open(first.key))).toThrow();
  expect(held(vault(), v => v.open(phrase))).toEqual({ account: "a", n: 1 });
  expect(await loadStoredVaultKey(home, lease, store)).toMatchObject({ ok: false, kind: "permanent", reason: "none" });

  await storeVaultKey(home, lease, phrase, store);
  const second = await loadStoredVaultKey(home, lease, store);
  if (!second.ok) throw new Error(second.message);
  const later = "b".repeat(64);
  held(vault(later), v => v.save(second.key, { checkpoint: 3 }));
  expect(await removeVaultKey(home, lease, phrase, store)).toEqual({ removed: true, rotated: true });
  const records: [string | undefined, unknown][] = [[undefined, { account: "a", n: 1 }], [mirror, { checkpoint: 1 }], [later, { checkpoint: 3 }]];
  for (const [name, record] of records) {
    expect(isV2(readFileSync(file(name ? lease + ".mirror-" + name : lease)))).toBe(false);
    expect(held(vault(name), v => v.open(phrase))).toEqual(record);
    expect(() => held(vault(name), v => v.open(second.key))).toThrow();
  }
}, process.platform === "win32" ? 240_000 : undefined);

it("waits for a running mirror, rejects a key the login no longer accepts, and forgets the key at logout", async () => {
  const { home, phrase, vault, held } = setup();
  const running = vault(mirror);
  try {
    await expect(storeVaultKey(home, lease, phrase, store)).rejects.toThrow(
      "A Cloud mirror is running with this CLI login. Stop the running Cloud mirrors for this login, then run the command again.");
    await expect(storeVaultKey(home, lease, phrase, store)).rejects.toBeInstanceOf(CliVaultBusyError);
  } finally { running.release(); }
  expect(storedVaultKey(home, lease, store)).toBeNull();

  await storeVaultKey(home, lease, phrase, store);
  // The login returns to the phrase alone behind the stored key's back: the key is refused and forgotten.
  const all = vault();
  try { all.save(phrase, { account: "a" }); } finally { all.release(); }
  const raw = readFileSync(join(home, ".zeros-cli-dev", lease + ".key"));
  await removeVaultKey(home, lease, phrase, store);
  writeFileSync(join(home, ".zeros-cli-dev", lease + ".key"), raw, { mode: 0o600 });
  expect(await loadStoredVaultKey(home, lease, store)).toMatchObject({ ok: false, kind: "permanent", reason: "rejected" });
  expect(storedVaultKey(home, lease, store)).toBeNull();

  await storeVaultKey(home, lease, phrase, store);
  held(vault(), v => v.remove());
  expect(storedVaultKey(home, lease, store)).toBeNull();
});

it.each(["same person", "another person", "logout", "90 days", "damaged", "older zeros", "key removed", "first format"] as const)(
  "keeps a run-out login's record keys for the same person's next login only (%s)", async how => {
    const { home, phrase, vault, held, file } = setup(), kept = join(home, ".zeros-cli-dev", lease + ".kept");
    if (how !== "first format") await storeVaultKey(home, lease, phrase, store);
    const token = randomUUID();
    held(vault(), v => { v.save(phrase, { account: "a", token }); v.runOut(phrase, "a"); });
    expect(existsSync(file(lease))).toBe(false);
    expect(existsSync(kept)).toBe(how !== "first format");
    if (how === "logout") expect(held(vault(), v => [v.forgetKept(store), v.forgetKept(store)])).toEqual([true, false]);
    if (how === "90 days") {
      const at = new Date(Date.now() - 91 * 86_400_000);
      utimesSync(kept, at, at);
      (await openAccountVault(home, lease)).release();
      expect(existsSync(kept)).toBe(false);
    }
    if (how === "damaged") writeFileSync(kept, randomBytes(200));
    if (how === "key removed") await removeVaultKey(home, lease, null, store);
    if (how === "older zeros") {
      // It knows nothing of the file, signs in and stores its own key.
      held(vault(), v => v.save(phrase, { account: "a" }));
      await removeVaultKey(home, lease, null, store);
      await storeVaultKey(home, lease, phrase, store);
      held(vault(), v => v.forgetKept(store));
      expect((await loadStoredVaultKey(home, lease, store)).ok).toBe(true);
      return;
    }
    if (existsSync(kept) && how !== "damaged") {
      // Nothing in it signs in.
      copyFileSync(kept, file(lease));
      expect(held(vault(), v => v.open(phrase))).toEqual({ account: "a" });
      rmSync(file(lease));
    }
    const next = vault();
    try { await next.begin(phrase, { account: how === "another person" ? "b" : "a", token: "new" }, how === "another person" ? "b" : "a", store); } finally { next.release(); }
    expect(existsSync(kept)).toBe(false);
    expect(held(vault(), v => v.open(phrase))).toMatchObject({ token: "new" });
    const opens = ["same person", "key removed", "first format"].includes(how);
    const record = () => held(vault(mirror), v => v.open(phrase));
    if (opens) expect(record()).toEqual({ checkpoint: 1 });
    else expect(record).toThrow("CLI vault unavailable");
    expect((await loadStoredVaultKey(home, lease, store)).ok).toBe(how === "same person");
    // Whatever stays closed never keeps this login from a key of its own.
    if (how !== "same person") expect(await storeVaultKey(home, lease, phrase, store)).toBe(storage);
  });
