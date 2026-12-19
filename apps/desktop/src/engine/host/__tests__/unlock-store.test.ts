import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DpapiRefusedError, DpapiTimeoutError, type SecurityRunner } from "../platform-secrets";
import {
  HOST_UNLOCK_FILE, HOST_UNLOCK_KEYCHAIN, HOST_UNLOCK_PROTECTION, hostUnlockStorage, loadHostUnlock, removeHostUnlock,
  storedHostUnlock, storeHostUnlock, SYSTEMD_CREDENTIALS_SOCKET, SYSTEMD_CREDS_PATH, type CommandRunner, type HostUnlockStoreDeps,
} from "../unlock-store";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function profile() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unlock-store-")));
  fs.chmodSync(root, 0o700);
  dirs.push(root);
  return { layout: { root }, file: path.join(root, HOST_UNLOCK_FILE) };
}

/** The entry's mode and text, read through one descriptor. */
function readEntryFile(file: string) {
  const fd = fs.openSync(file, "r");
  try { return { mode: fs.fstatSync(fd).mode & 0o777, text: fs.readFileSync(fd, "utf8") }; } finally { fs.closeSync(fd); }
}

/** A login Keychain: generic passwords by service and account, or locked. */
function keychain() {
  const items = new Map<string, string>();
  const state = { locked: false };
  const run: SecurityRunner = (args, input) => {
    if (state.locked) return { status: 36, stdout: "" };
    if (args[0] === "-i") {
      const [, , account, , service, , , , hex] = input.trim().split(" ");
      items.set(service + "/" + account, hex!);
      return { status: 0, stdout: "" };
    }
    const key = args[4] + "/" + args[2];
    if (args[0] === "find-generic-password") return items.has(key) ? { status: 0, stdout: items.get(key)! + "\n" } : { status: 44, stdout: "" };
    if (args[0] === "delete-generic-password") return { status: items.delete(key) ? 0 : 44, stdout: "" };
    return { status: 1, stdout: "" };
  };
  return { run, items, state };
}

/** systemd-creds for this user: the keys that work here, with the name bound into each credential. */
function systemdCreds(keys: Array<"tpm2" | "host">) {
  const calls: string[][] = [];
  const run: CommandRunner = (file, args, input) => {
    expect(file).toBe(SYSTEMD_CREDS_PATH);
    calls.push([...args]);
    const name = args.find(a => a.startsWith("--name="));
    if (args.includes("encrypt")) {
      const key = args.find(a => a.startsWith("--with-key="))?.slice(11) as "tpm2" | "host";
      if (!args.includes("--user") || !keys.includes(key)) return { status: 1, stdout: Buffer.alloc(0) };
      return { status: 0, stdout: Buffer.from(Buffer.from(JSON.stringify({ name, key, plain: input.toString("base64") })).toString("base64")) };
    }
    if (args.includes("decrypt")) {
      try {
        const sealed = JSON.parse(Buffer.from(input.toString(), "base64").toString());
        if (sealed.name !== name || !keys.includes(sealed.key)) return { status: 1, stdout: Buffer.alloc(0) };
        return { status: 0, stdout: Buffer.from(sealed.plain, "base64") };
      } catch { return { status: 1, stdout: Buffer.alloc(0) }; }
    }
    return { status: 1, stdout: Buffer.alloc(0) };
  };
  return { run, calls };
}

const profileId = randomUUID();
const key = () => randomBytes(32);

// These run macOS's storage on real files, whose 0600 mode NTFS doesn't keep; a Windows host stores with DPAPI, tested below.
describe.skipIf(process.platform === "win32")("the stored unlock key on macOS", () => {
  it("seals it with a login Keychain key of its own, opens it without a prompt and removes both", async () => {
    const p = profile(), kc = keychain(), unlock = key();
    const deps: HostUnlockStoreDeps = { platform: "darwin", security: kc.run };
    expect(await storeHostUnlock(p, profileId, unlock, deps)).toBe("keychain");
    expect([...kc.items.keys()].every(item => item.startsWith(HOST_UNLOCK_KEYCHAIN.service + "/"))).toBe(true);
    const stored = readEntryFile(p.file);
    expect(stored.mode).toBe(0o600);
    expect(stored.text).not.toContain(unlock.toString("hex"));
    expect(storedHostUnlock(p.layout.root, deps)).toBe("keychain");
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toEqual({ ok: true, key: unlock, storage: "keychain" });
    await expect(storeHostUnlock(p, profileId, key(), deps)).rejects.toMatchObject({ code: "exists" });
    expect(removeHostUnlock(p, deps)).toBe(true);
    expect(kc.items.size).toBe(0);
    expect(fs.existsSync(p.file)).toBe(false);
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toMatchObject({ ok: false, kind: "permanent", reason: "none" });
    expect(removeHostUnlock(p, deps)).toBe(false);
  });

  it("treats a locked Keychain as retryable, and a missing item or another profile as permanent", async () => {
    const p = profile(), kc = keychain();
    const deps: HostUnlockStoreDeps = { platform: "darwin", security: kc.run };
    await storeHostUnlock(p, profileId, key(), deps);
    kc.state.locked = true;
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toMatchObject({ ok: false, kind: "transient", reason: "keychain-locked" });
    // Removal keeps the entry while the Keychain item cannot be checked and deleted.
    expect(() => removeHostUnlock(p, deps)).toThrow(/could not be removed/);
    expect(fs.existsSync(p.file)).toBe(true);
    kc.state.locked = false;
    expect(await loadHostUnlock(p.layout.root, randomUUID(), deps)).toMatchObject({ ok: false, kind: "permanent", reason: "other-profile" });
    kc.items.clear();
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toMatchObject({ ok: false, kind: "permanent", reason: "missing-item" });
  });
});

describe("the stored unlock key on Windows", () => {
  const protect = (method: "Protect" | "Unprotect", data: Buffer) => Buffer.from(data.map(b => b ^ 0x5a));

  it("seals it with DPAPI, checks the entry's access list, and tells a timeout from a damaged entry", async () => {
    const p = profile(), unlock = key();
    const checked: string[][] = [];
    const deps: HostUnlockStoreDeps = { platform: "win32", dpapi: protect, windowsStorage: (_root, children) => { checked.push(children); } };
    expect(await storeHostUnlock(p, profileId, unlock, deps)).toBe("dpapi");
    expect(checked[0]![0]).toMatch(/\.unlock-key\..*\.tmp$/);
    expect(fs.readFileSync(p.file, "utf8")).not.toContain(unlock.toString("hex"));
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toEqual({ ok: true, key: unlock, storage: "dpapi" });
    expect(checked.at(-1)).toEqual([p.file]);
    const timeout = () => { throw new DpapiTimeoutError("dpapi-timeout"); };
    expect(await loadHostUnlock(p.layout.root, profileId, { ...deps, dpapi: timeout }))
      .toMatchObject({ ok: false, kind: "transient", reason: "dpapi-timeout" });
    // Only DPAPI's own refusal is permanent; PowerShell failing to run is not.
    const notRun = () => { throw new Error("dpapi-failed"); };
    expect(await loadHostUnlock(p.layout.root, profileId, { ...deps, dpapi: notRun }))
      .toMatchObject({ ok: false, kind: "transient", reason: "dpapi-unavailable" });
    const refused = () => { throw new DpapiRefusedError("dpapi-refused"); };
    expect(await loadHostUnlock(p.layout.root, profileId, { ...deps, dpapi: refused })).toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
    // An entry whose access list is not private is never read.
    const open = { ...deps, windowsStorage: () => { throw new Error("not private"); } };
    expect(await loadHostUnlock(p.layout.root, profileId, open)).toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
  });
});

// As on macOS: the Linux fallbacks check POSIX modes a Windows host never uses.
describe.skipIf(process.platform === "win32")("the stored unlock key on Linux", () => {
  const exists = (present: string[]) => (file: string) => present.includes(file);

  it("prefers the TPM2, then the machine's host key, each found by sealing a throwaway value", async () => {
    for (const [keys, storage] of [[["tpm2", "host"], "systemd-creds-tpm2"], [["host"], "systemd-creds-host"]] as const) {
      const p = profile(), creds = systemdCreds([...keys]), unlock = key();
      const deps: HostUnlockStoreDeps = { platform: "linux", run: creds.run, exists: exists([SYSTEMD_CREDS_PATH, SYSTEMD_CREDENTIALS_SOCKET]) };
      expect(hostUnlockStorage(deps)).toBe(storage);
      expect(await storeHostUnlock(p, profileId, unlock, deps)).toBe(storage);
      expect(creds.calls.every(args => args[0] === "--user")).toBe(true);
      expect(fs.readFileSync(p.file, "utf8")).not.toContain(unlock.toString("hex"));
      expect(await loadHostUnlock(p.layout.root, profileId, deps)).toEqual({ ok: true, key: unlock, storage });
      // The credential is bound to this profile's name.
      const other = randomUUID();
      const entry = JSON.parse(fs.readFileSync(p.file, "utf8"));
      fs.writeFileSync(p.file, JSON.stringify({ ...entry, profileId: other }), { mode: 0o600 });
      expect(await loadHostUnlock(p.layout.root, other, deps)).toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
    }
  });

  it("waits for systemd's credentials service instead of giving up on the stored key", async () => {
    const p = profile(), creds = systemdCreds(["tpm2"]);
    const ready: HostUnlockStoreDeps = { platform: "linux", run: creds.run, exists: exists([SYSTEMD_CREDS_PATH, SYSTEMD_CREDENTIALS_SOCKET]) };
    await storeHostUnlock(p, profileId, key(), ready);
    expect(await loadHostUnlock(p.layout.root, profileId, { ...ready, exists: exists([SYSTEMD_CREDS_PATH]) }))
      .toMatchObject({ ok: false, kind: "transient", reason: "credentials-service" });
  });

  it("falls back to a file only this user can read when systemd-creds is missing, too old or not running", async () => {
    const failing: CommandRunner = () => ({ status: 1, stdout: Buffer.alloc(0) });
    for (const deps of [
      { platform: "linux" as const, exists: exists([]) },
      { platform: "linux" as const, exists: exists([SYSTEMD_CREDS_PATH]), run: failing },
    ]) {
      const p = profile(), unlock = key();
      expect(await storeHostUnlock(p, profileId, unlock, deps)).toBe("user-file");
      expect(readEntryFile(p.file).mode).toBe(0o600);
      expect(await loadHostUnlock(p.layout.root, profileId, deps)).toEqual({ ok: true, key: unlock, storage: "user-file" });
    }
    expect(HOST_UNLOCK_PROTECTION["user-file"]).toMatch(/copy of the disk or a backup can start this host/);
  });

  it("reads an entry again that a store is still publishing, and never removes it", async () => {
    const p = profile(), unlock = key();
    const publishing = path.join(p.layout.root, "." + HOST_UNLOCK_FILE + ".in-flight.tmp");
    const deps: HostUnlockStoreDeps = { platform: "linux", exists: exists([]), pause: () => fs.unlinkSync(publishing) };
    await storeHostUnlock(p, profileId, unlock, deps);
    fs.linkSync(p.file, publishing);
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toEqual({ ok: true, key: unlock, storage: "user-file" });
    fs.linkSync(p.file, publishing);
    expect(await loadHostUnlock(p.layout.root, profileId, { ...deps, pause: () => {} }))
      .toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
    expect(fs.existsSync(p.file)).toBe(true);
  });

  it("refuses an entry other users could read, a linked entry and a damaged one, and still removes it", async () => {
    const deps: HostUnlockStoreDeps = { platform: "linux", exists: exists([]) };
    const p = profile();
    await storeHostUnlock(p, profileId, key(), deps);
    fs.chmodSync(p.file, 0o644);
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
    fs.chmodSync(p.file, 0o600);
    const elsewhere = path.join(profile().layout.root, "elsewhere");
    fs.renameSync(p.file, elsewhere);
    fs.symlinkSync(elsewhere, p.file);
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
    expect(fs.readFileSync(elsewhere, "utf8")).toContain("user-file");
    fs.rmSync(p.file);
    fs.writeFileSync(p.file, "{not json", { mode: 0o600 });
    expect(await loadHostUnlock(p.layout.root, profileId, deps)).toMatchObject({ ok: false, kind: "permanent", reason: "damaged" });
    expect(removeHostUnlock(p, deps)).toBe(true);
    expect(fs.existsSync(p.file)).toBe(false);
  });
});
