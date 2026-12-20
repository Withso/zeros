// The controller test driver's gates (gate 2.7 prep, development only): it
// runs only with ZEROS_REMOTE_DRIVER=1, only in a fresh private profile that
// overlaps no desktop root and whose marker names that very folder, one
// process per profile, network steps only with ZEROS_REMOTE_LIVE_ADMISSION=1
// (a CI file-key profile only to loopback), and its sealing key is never
// replaced, never passed in an argument, and never used on the wrong platform.

import { copyFileSync, chmodSync, existsSync, realpathSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir as madeTempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { DRIVER_EXIT, parseDriverArgs, runRemoteDriver, type DriverDeps } from "../driver/driver";
import { DRIVER_MARKER, DRIVER_PROVISIONING, lockDriverProfile, ownDriverProfile, readDriverProfile, removeDriverProfile, type DriverProfileChecks } from "../driver/profile";
import { aesSealing, createKeychainKey, DRIVER_KEYCHAIN_SERVICE, keychainKeyDigest, keychainSealing, newKeychainKey, type KeychainOwnership, type SecurityRunner } from "../driver/sealing";
import { testHostKey } from "./ssh-keys";

/** The real path: on macOS the temp folder is reached through /var, a link a driver profile path may not cross. */
const tempDir = (prefix: string) => realpathSync(madeTempDir(prefix));

const releases: Array<() => void> = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
});

function io(input: string[] = []) {
  const out: Array<Record<string, unknown>> = [];
  const err: string[] = [];
  const pending = input.slice();
  return {
    out, err,
    io: { out: (value: Record<string, unknown>) => out.push(value), err: (line: string) => err.push(line), line: async () => pending.shift() ?? null },
  };
}

const DRIVER = { ZEROS_REMOTE_DRIVER: "1" };
const LIVE = { ...DRIVER, ZEROS_REMOTE_LIVE_ADMISSION: "1" };
const desktop = { profileRoots: [] as string[], appData: "/nonexistent-app-data" };

function deps(env: Record<string, string | undefined>, extra: Partial<DriverDeps> = {}, input: string[] = []) {
  const captured = io(input);
  return { captured, deps: { io: captured.io, env, platform: "linux" as const, checks: { env, desktop }, ...extra } satisfies DriverDeps };
}

async function initialized(sealer: "file" = "file") {
  const root = path.join(tempDir("zrd-"), "driver profile");
  const { deps: d, captured } = deps(DRIVER);
  expect(await runRemoteDriver(["init", "--profile", root, "--sealer", sealer], d)).toBe(DRIVER_EXIT.ok);
  expect(captured.out).toEqual([{ type: "initialized", profile: root, sealer }]);
  return root;
}

/**
 * A fake `security` that keeps items in memory and records every argument it
 * was given. Like the real one, an add never replaces an item: it fails
 * (status 45, duplicate) when one is there. `competing` puts another item in
 * place just before the add; `indeterminate` does too and then gives the add
 * no exit status (killed, timed out).
 */
function fakeSecurity(fail: { readBack?: boolean; remove?: boolean; lookup?: boolean; foreign?: boolean; competing?: boolean; indeterminate?: boolean } = {}) {
  const items = new Map<string, string>();
  const calls: Array<{ args: readonly string[]; input: string }> = [];
  const run: SecurityRunner = (args, input) => {
    calls.push({ args, input });
    if (args[0] === "-i") {
      const match = /^add-generic-password -a (\S+) -s (\S+) -l \S+ -w ([0-9a-f]{64})\n$/.exec(input);
      if (!match || match[2] !== DRIVER_KEYCHAIN_SERVICE) return { status: 1, stdout: "" };
      if (fail.competing || fail.indeterminate) items.set(match[1]!, "cd".repeat(32));
      const status = items.has(match[1]!) ? 45 : 0;
      if (status === 0) items.set(match[1]!, match[3]!);
      return { status: fail.indeterminate ? null : status, stdout: "" };
    }
    const account = args[args.indexOf("-a") + 1]!;
    if (args[0] === "find-generic-password") {
      if (fail.lookup) return { status: 1, stdout: "" };
      if (fail.foreign && !items.has(account)) return { status: 0, stdout: `${"ab".repeat(32)}\n` };
      if (!items.has(account)) return { status: 44, stdout: "" };
      return fail.readBack ? { status: 1, stdout: "" } : { status: 0, stdout: `${items.get(account)}\n` };
    }
    if (args[0] === "delete-generic-password") {
      if (fail.remove) return { status: 1, stdout: "" };
      return items.delete(account) ? { status: 0, stdout: "" } : { status: 44, stdout: "" };
    }
    return { status: 1, stdout: "" };
  };
  return { run, items, calls };
}

describe("the driver's command line", () => {
  it("parses only its own grammar", () => {
    expect(parseDriverArgs(["connect", "h", "--profile", "/p"])).toEqual({ name: "connect", args: ["h"], flags: { profile: "/p" } });
    expect(() => parseDriverArgs(["connect", "--profile", "/p"])).toThrow(/argument/);
    expect(() => parseDriverArgs(["hosts", "--profile", "/p", "--json", "x"])).toThrow(/--json/);
    expect(() => parseDriverArgs(["hosts", "--profile", "/p", "--profile", "/q"])).toThrow(/twice/);
    expect(() => parseDriverArgs(["serve"])).toThrow(/Unknown/);
  });

  it("knows only its own command names, not inherited ones", () => {
    for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"])
      expect(() => parseDriverArgs([name, "--profile", "/tmp/x"])).toThrow(`Unknown command ${name}.`);
  });

  it("does nothing at all without ZEROS_REMOTE_DRIVER=1", async () => {
    const root = path.join(tempDir("zrd-"), "p");
    const { deps: d, captured } = deps({});
    expect(await runRemoteDriver(["init", "--profile", root], d)).toBe(DRIVER_EXIT.refused);
    expect(captured.out).toEqual([{ type: "refused", reason: "driver-off" }]);
    expect(existsSync(root)).toBe(false);
  });
});

describe("a driver profile", () => {
  it("is made only as a new private folder, with a marker naming that folder", async () => {
    const root = await initialized();
    expect(readDriverProfile(root, { env: DRIVER, desktop }).marker).toMatchObject({ sealer: "file" });
    expect(readdirSync(root).sort()).toEqual(["driver-profile", "driver-seal.key"]);
    // An existing folder, even an empty one, is never adopted.
    const empty = path.join(tempDir("zrd-"), "empty");
    mkdirSync(empty, { mode: 0o700 });
    const { deps: d, captured } = deps(DRIVER);
    expect(await runRemoteDriver(["init", "--profile", empty], d)).toBe(DRIVER_EXIT.refused);
    expect(captured.out).toEqual([{ type: "refused", reason: "profile-refused" }]);
    expect(readdirSync(empty)).toEqual([]);
  });

  it("refuses a profile reached through a link, inside or around a desktop root, or set by an engine root variable", async () => {
    const base = tempDir("zrd-");
    mkdirSync(path.join(base, "real"), { mode: 0o700 });
    symlinkSync(path.join(base, "real"), path.join(base, "link"));
    const desktopRoot = path.join(base, "Application Support", "Zeros");
    for (const [profile, env, roots] of [
      [path.join(base, "link", "p"), DRIVER, []],
      [path.join(desktopRoot, "driver"), DRIVER, [desktopRoot]],
      [path.join(base, "Application Support"), DRIVER, [desktopRoot]],
      [path.join(base, "state", "p"), { ...DRIVER, ZEROS_STATE_ROOT: path.join(base, "state") }, []],
    ] as const) {
      const captured = io();
      const code = await runRemoteDriver(["init", "--profile", profile], {
        io: captured.io, env, platform: "linux", checks: { env, desktop: { profileRoots: [...roots], appData: "/nonexistent-app-data" } },
      });
      expect(code, profile).toBe(DRIVER_EXIT.refused);
      expect(captured.out, profile).toEqual([{ type: "refused", reason: "profile-refused" }]);
      expect(existsSync(profile), profile).toBe(false);
    }
  });

  it("refuses a marker copied into another folder, or one others can read", async () => {
    const root = await initialized();
    const other = path.join(tempDir("zrd-"), "other");
    mkdirSync(other, { mode: 0o700 });
    copyFileSync(path.join(root, DRIVER_MARKER), path.join(other, DRIVER_MARKER));
    chmodSync(path.join(other, DRIVER_MARKER), 0o600);
    expect(() => readDriverProfile(other, { env: DRIVER, desktop })).toThrow(/another folder/);
    chmodSync(path.join(root, DRIVER_MARKER), 0o644);
    expect(() => readDriverProfile(root, { env: DRIVER, desktop })).toThrow(/private file/);
    const { deps: d, captured } = deps(DRIVER);
    expect(await runRemoteDriver(["hosts", "--profile", root], d)).toBe(DRIVER_EXIT.refused);
    expect(captured.out).toEqual([{ type: "refused", reason: "profile-refused" }]);
  });

  it("is used by one driver process at a time", async () => {
    const root = await initialized();
    releases.push(lockDriverProfile(root));
    const { deps: d, captured } = deps(DRIVER);
    expect(await runRemoteDriver(["hosts", "--profile", root], d)).toBe(DRIVER_EXIT.failed);
    expect(captured.out).toEqual([{ type: "failed", reason: "profile-busy" }]);
    releases.pop()!();
    const again = deps(DRIVER);
    expect(await runRemoteDriver(["hosts", "--profile", root], again.deps)).toBe(DRIVER_EXIT.ok);
    expect(again.captured.out).toEqual([{ type: "hosts", hosts: [] }]);
  });

  it("is blocked, not re-keyed, when its file key is missing; cleanup removes it", async () => {
    const root = await initialized();
    const { rmSync } = await import("node:fs");
    rmSync(path.join(root, "driver-seal.key"));
    const { deps: d, captured } = deps(DRIVER);
    expect(await runRemoteDriver(["hosts", "--profile", root], d)).toBe(DRIVER_EXIT.failed);
    expect(captured.out).toEqual([{ type: "failed", reason: "seal-key-missing" }]);
    expect(existsSync(path.join(root, "driver-seal.key"))).toBe(false);
    const cleaned = deps(DRIVER);
    expect(await runRemoteDriver(["cleanup", "--profile", root], cleaned.deps)).toBe(DRIVER_EXIT.ok);
    expect(existsSync(root)).toBe(false);
  });
});

describe("owning a driver profile from init to cleanup (review 27)", () => {
  const checks = (onStep?: DriverProfileChecks["onStep"]) => ({ env: DRIVER, desktop, ...(onStep ? { onStep } : {}) });

  it("init holds the new folder until its marker is written last: a cleanup, a reader or a second init meanwhile is refused", async () => {
    const root = path.join(tempDir("zrd-"), "p");
    const seen: string[] = [];
    const { deps: d } = deps(DRIVER, {
      checks: checks(step => {
        if (step !== "provisioning") return;
        seen.push(...readdirSync(root).sort());
        expect(() => readDriverProfile(root, { env: DRIVER, desktop })).toThrow(/not a driver profile/);
        expect(() => ownDriverProfile(root, { env: DRIVER, desktop }, { unfinished: true })).toThrow(expect.objectContaining({ code: "profile-busy" }));
      }),
    });
    expect(await runRemoteDriver(["init", "--profile", root, "--sealer", "file"], d)).toBe(DRIVER_EXIT.ok);
    expect(seen).toEqual([DRIVER_PROVISIONING, "driver.lock"]);
    expect(readdirSync(root).sort()).toEqual(["driver-profile", "driver-seal.key"]);
    const second = deps(DRIVER);
    expect(await runRemoteDriver(["init", "--profile", root, "--sealer", "file"], second.deps)).toBe(DRIVER_EXIT.refused);
  });

  it("cleanup refuses a folder replaced between its check and its lock, and removes nothing", async () => {
    const root = await initialized();
    const moved = `${root} (moved)`;
    const { deps: d, captured } = deps(DRIVER, {
      checks: checks(step => {
        if (step !== "locked") return;
        renameSync(root, moved);
        mkdirSync(root, { mode: 0o700 });
        copyFileSync(path.join(moved, DRIVER_MARKER), path.join(root, DRIVER_MARKER));
      }),
    });
    expect(await runRemoteDriver(["cleanup", "--profile", root], d)).toBe(DRIVER_EXIT.refused);
    expect(captured.out).toEqual([{ type: "refused", reason: "profile-refused" }]);
    expect(readdirSync(root)).toEqual([DRIVER_MARKER]);
    // Untouched but for the lock this process took in it before the move, which it can no longer name to release.
    expect(readdirSync(moved).sort()).toEqual(["driver-profile", "driver-seal.key", "driver.lock"]);
  });

  it("cleanup removes the folder only if what it moved aside is the folder its marker names", async () => {
    const root = await initialized();
    const parent = path.dirname(root);
    const moved = `${root} (moved)`;
    const { deps: d } = deps(DRIVER, {
      checks: checks(step => {
        if (step !== "removing") return;
        renameSync(root, moved);
        mkdirSync(root, { mode: 0o700 });
        writeFileSync(path.join(root, "someone else's"), "kept");
      }),
    });
    expect(await runRemoteDriver(["cleanup", "--profile", root], d)).toBe(DRIVER_EXIT.refused);
    const aside = readdirSync(parent).find(name => name.includes(".removing-"))!;
    expect(readdirSync(path.join(parent, aside))).toEqual(["someone else's"]);
    // Untouched but for the lock this process took in it before the move, which it can no longer name to release.
    expect(readdirSync(moved).sort()).toEqual(["driver-profile", "driver-seal.key", "driver.lock"]);
  });

  it("cleanup leaves a folder holding anything no driver writes", async () => {
    const root = await initialized();
    writeFileSync(path.join(root, "notes.txt"), "mine");
    const { deps: d, captured } = deps(DRIVER);
    expect(await runRemoteDriver(["cleanup", "--profile", root], d)).toBe(DRIVER_EXIT.refused);
    expect(captured.out).toEqual([{ type: "refused", reason: "profile-refused" }]);
    expect(readdirSync(root).sort()).toEqual(["driver-profile", "driver-seal.key", "notes.txt"]);
  });

  it("takes back a Keychain item it stored but could not read back, and leaves no folder", async () => {
    const security = fakeSecurity({ readBack: true });
    const root = path.join(tempDir("zrd-"), "mac profile");
    const made = io();
    const mac = { env: DRIVER, platform: "darwin" as const, security: security.run, checks: { env: DRIVER, desktop, platform: "darwin" as const } };
    expect(await runRemoteDriver(["init", "--profile", root], { io: made.io, ...mac })).toBe(DRIVER_EXIT.failed);
    expect(security.items.size).toBe(0);
    expect(existsSync(root)).toBe(false);
  });

  it("keeps an interrupted init's record when its Keychain item can't be removed, so cleanup can finish it", async () => {
    const stuck = fakeSecurity({ readBack: true, remove: true });
    const root = path.join(tempDir("zrd-"), "mac profile");
    const mac = (security: SecurityRunner) => ({ env: DRIVER, platform: "darwin" as const, security, checks: { env: DRIVER, desktop, platform: "darwin" as const } });
    expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...mac(stuck.run) })).toBe(DRIVER_EXIT.failed);
    expect(stuck.items.size).toBe(1);
    expect(readdirSync(root)).toEqual([DRIVER_PROVISIONING]);
    // Not usable: only cleanup reads an unfinished profile.
    const listed = io();
    expect(await runRemoteDriver(["hosts", "--profile", root], { io: listed.io, ...mac(stuck.run) })).toBe(DRIVER_EXIT.refused);
    // A cleanup that can reach the Keychain removes the item the record names, then the folder.
    const working = fakeSecurity();
    for (const [account, secret] of stuck.items) working.items.set(account, secret);
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(working.run) })).toBe(DRIVER_EXIT.ok);
    expect(working.items.size).toBe(0);
    expect(existsSync(root)).toBe(false);
  });

  it("opens a profile only on its own platform, for every command", async () => {
    const security = fakeSecurity();
    const root = path.join(tempDir("zrd-"), "mac profile");
    const on = (platform: NodeJS.Platform) => ({ env: LIVE, platform, security: security.run, checks: { env: LIVE, desktop, platform: "darwin" as const } });
    expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...on("darwin") })).toBe(DRIVER_EXIT.ok);
    let scanned = 0;
    for (const argv of [["hosts"], ["scan", "--host", "127.0.0.1"], ["cleanup"]]) {
      const captured = io();
      const code = await runRemoteDriver([...argv, "--profile", root], { io: captured.io, ...on("linux"), scan: async () => ((scanned += 1), { ok: true as const, keys: [] }) });
      expect(code, argv[0]).toBe(DRIVER_EXIT.refused);
      expect(captured.out, argv[0]).toEqual([{ type: "refused", reason: "sealer-unavailable" }]);
    }
    expect(scanned).toBe(0);
    expect(existsSync(root)).toBe(true);
  });
});

describe("cleanup and a failed init take back only their own key (review 29)", () => {
  const mac = (security: SecurityRunner, checks: Partial<DriverProfileChecks> = {}) => ({
    env: DRIVER, platform: "darwin" as const, security, checks: { env: DRIVER, desktop, platform: "darwin" as const, ...checks },
  });
  const deletes = (security: ReturnType<typeof fakeSecurity>) => security.calls.filter(call => call.args[0] === "delete-generic-password").length;

  async function macProfile() {
    const security = fakeSecurity();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.ok);
    const { keychainAccount } = JSON.parse(readFileSync(path.join(root, DRIVER_MARKER), "utf8")) as { keychainAccount: string };
    return { security, root, account: keychainAccount };
  }

  async function stillUsable(root: string, security: ReturnType<typeof fakeSecurity>) {
    expect(await runRemoteDriver(["hosts", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.ok);
  }

  it("cleanup of a folder holding anything no driver writes keeps the Keychain item", async () => {
    const { security, root, account } = await macProfile();
    writeFileSync(path.join(root, "notes.txt"), "mine");
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.refused);
    expect(security.items.has(account)).toBe(true);
    expect(deletes(security)).toBe(0);
    rmSync(path.join(root, "notes.txt"));
    await stillUsable(root, security);
  });

  it("cleanup that finds a file added after its first check puts the folder back and keeps the item", async () => {
    const { security, root, account } = await macProfile();
    const d = mac(security.run, { onStep: step => step === "removing" && writeFileSync(path.join(root, "late.txt"), "mine") });
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...d })).toBe(DRIVER_EXIT.refused);
    expect(security.items.has(account)).toBe(true);
    expect(deletes(security)).toBe(0);
    expect(readdirSync(root).sort()).toEqual(["driver-profile", "late.txt"]);
  });

  it("cleanup of a folder replaced before its move keeps the Keychain item", async () => {
    const { security, root, account } = await macProfile();
    const moved = `${root} (moved)`;
    const d = mac(security.run, {
      onStep: step => {
        if (step !== "removing") return;
        renameSync(root, moved);
        mkdirSync(root, { mode: 0o700 });
      },
    });
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...d })).toBe(DRIVER_EXIT.refused);
    expect(security.items.has(account)).toBe(true);
    expect(deletes(security)).toBe(0);
  });

  it("cleanup whose move fails keeps the folder and the Keychain item", async () => {
    const { security, root, account } = await macProfile();
    const d = mac(security.run, {
      rename: () => {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      },
    });
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...d })).not.toBe(DRIVER_EXIT.ok);
    expect(security.items.has(account)).toBe(true);
    expect(deletes(security)).toBe(0);
    await stillUsable(root, security);
  });

  it("cleanup whose Keychain delete fails puts the profile back, still usable, for another cleanup", async () => {
    const { security, root, account } = await macProfile();
    const stuck = fakeSecurity({ remove: true });
    stuck.items.set(account, security.items.get(account)!);
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(stuck.run) })).not.toBe(DRIVER_EXIT.ok);
    expect(stuck.items.has(account)).toBe(true);
    expect(readdirSync(path.dirname(root)).filter(name => name.includes(".removing-"))).toEqual([]);
    await stillUsable(root, stuck);
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.ok);
    expect(security.items.has(account)).toBe(false);
    expect(existsSync(root)).toBe(false);
  });

  it("a failed init deletes no Keychain item it did not store: one already there, or a lookup that failed", async () => {
    for (const security of [fakeSecurity({ foreign: true }), fakeSecurity({ lookup: true })]) {
      const root = path.join(tempDir("zrd-"), "mac profile");
      expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.failed);
      expect(deletes(security)).toBe(0);
      expect(security.calls.filter(call => call.args[0] === "-i")).toEqual([]);
      expect(existsSync(root)).toBe(false);
    }
  });

  it("a failed init never deletes an item that appeared between its lookup and its add", async () => {
    const security = fakeSecurity({ competing: true });
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.failed);
    expect(deletes(security)).toBe(0);
    expect([...security.items.values()]).toEqual(["cd".repeat(32)]);
    expect(existsSync(root)).toBe(false);
  });

  it("an add with no exit status and another key read back: nothing deleted, now or by a later cleanup", async () => {
    const security = fakeSecurity({ indeterminate: true });
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.failed);
    expect(deletes(security)).toBe(0);
    expect(security.items.size).toBe(1);
    expect(existsSync(root)).toBe(false);
  });

  it("an add with no exit status and nothing readable keeps the record; cleanup deletes only an item holding this profile's key", async () => {
    const security = fakeSecurity({ indeterminate: true, readBack: true });
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect(await runRemoteDriver(["init", "--profile", root], { io: io().io, ...mac(security.run) })).toBe(DRIVER_EXIT.failed);
    expect(deletes(security)).toBe(0);
    expect(readdirSync(root)).toEqual([DRIVER_PROVISIONING]);
    // The item turns out readable, and it is not this profile's key: cleanup refuses and keeps it.
    const reader = fakeSecurity();
    for (const [account, secret] of security.items) reader.items.set(account, secret);
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(reader.run) })).not.toBe(DRIVER_EXIT.ok);
    expect(deletes(reader)).toBe(0);
    expect(reader.items.size).toBe(1);
    expect(readdirSync(root)).toEqual([DRIVER_PROVISIONING]);
    // Once that item is gone (its owner removed it), cleanup finishes.
    reader.items.clear();
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(reader.run) })).toBe(DRIVER_EXIT.ok);
    expect(existsSync(root)).toBe(false);
  });

  it("cleanup of a finished profile leaves an item that holds another key", async () => {
    const { security, root, account } = await macProfile();
    security.items.set(account, "cd".repeat(32));
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: io().io, ...mac(security.run) })).not.toBe(DRIVER_EXIT.ok);
    expect(deletes(security)).toBe(0);
    expect(security.items.get(account)).toBe("cd".repeat(32));
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("a failed init leaves a key file it did not write", async () => {
    const root = path.join(tempDir("zrd-"), "linux profile");
    const sentinel = path.join(root, "driver-seal.key");
    const { deps: d, captured } = deps(DRIVER, {
      checks: { env: DRIVER, desktop, onStep: step => step === "provisioning" && writeFileSync(sentinel, "not the driver's", { mode: 0o600 }) },
    });
    expect(await runRemoteDriver(["init", "--profile", root, "--sealer", "file"], d)).toBe(DRIVER_EXIT.refused);
    expect(readFileSync(sentinel, "utf8")).toBe("not the driver's");
    // Not a profile cleanup could open: the person is told where the folder is and what to do.
    expect(readdirSync(root)).toEqual(["driver-seal.key"]);
    expect(captured.err.join("\n")).toContain(`left ${root} in place`);
  });
});

describe("network steps", () => {
  it("need ZEROS_REMOTE_LIVE_ADMISSION=1 for scan, pair and connect, and reach nothing without it", async () => {
    const root = await initialized();
    let scanned = 0;
    const scan = async () => {
      scanned += 1;
      return { ok: true as const, keys: [] };
    };
    const pub = path.join(tempDir("zrd-"), "id.pub");
    const key = testHostKey();
    (await import("node:fs")).writeFileSync(pub, `${key.algorithm} ${key.key} driver\n`);
    for (const argv of [
      ["scan", "--profile", root, "--host", "127.0.0.1"],
      ["pair", "--profile", root, "--user", "u", "--host", "127.0.0.1", "--identity", pub, "--host-key", `${key.algorithm} ${key.key}`],
      ["connect", "00000000-0000-4000-8000-000000000000", "--profile", root],
    ]) {
      const { deps: d, captured } = deps(DRIVER, { scan });
      const code = await runRemoteDriver(argv, d);
      if (argv[0] === "connect") {
        // Nothing is paired: refused before any network step either way.
        expect(captured.out, argv[0]).toEqual([{ type: "refused", reason: "not-paired" }]);
      } else {
        expect(code, argv[0]).toBe(DRIVER_EXIT.refused);
        expect(captured.out, argv[0]).toEqual([{ type: "refused", reason: "live-admission-off" }]);
      }
    }
    expect(scanned).toBe(0);
    expect(readdirSync(path.join(root, "remote-hosts", "ssh-pins"))).toEqual([]);
    const live = deps(LIVE, { scan });
    expect(await runRemoteDriver(["scan", "--profile", root, "--host", "127.0.0.1"], live.deps)).toBe(DRIVER_EXIT.ok);
    expect(scanned).toBe(1);
  });

  it("reach only a numeric loopback address from a profile sealed with the CI file key", async () => {
    const root = await initialized();
    let scanned = 0;
    for (const host of ["studio.local", "localhost"]) {
      const { deps: d, captured } = deps(LIVE, { scan: async () => ((scanned += 1), { ok: true as const, keys: [] }) });
      expect(await runRemoteDriver(["scan", "--profile", root, "--host", host], d), host).toBe(DRIVER_EXIT.refused);
      expect(captured.out, host).toEqual([{ type: "refused", reason: "loopback-only" }]);
    }
    expect(scanned).toBe(0);
  });

  it("scan, too, owns the profile and needs its sealing key", async () => {
    const root = await initialized();
    let scanned = 0;
    const scan = async () => ((scanned += 1), { ok: true as const, keys: [] });
    releases.push(lockDriverProfile(root));
    const busy = deps(LIVE, { scan });
    expect(await runRemoteDriver(["scan", "--profile", root, "--host", "127.0.0.1"], busy.deps)).toBe(DRIVER_EXIT.failed);
    expect(busy.captured.out).toEqual([{ type: "failed", reason: "profile-busy" }]);
    releases.pop()!();
    rmSync(path.join(root, "driver-seal.key"));
    const keyless = deps(LIVE, { scan });
    expect(await runRemoteDriver(["scan", "--profile", root, "--host", "127.0.0.1"], keyless.deps)).toBe(DRIVER_EXIT.failed);
    expect(keyless.captured.out).toEqual([{ type: "failed", reason: "seal-key-missing" }]);
    expect(scanned).toBe(0);
  });
});

describe("sealing", () => {
  it("round-trips with AES-256-GCM and rejects a changed record", async () => {
    const sealing = aesSealing(Buffer.alloc(32, 7));
    const sealed = await sealing.seal("secret");
    expect(sealed.toString("utf8")).not.toContain("secret");
    expect(await sealing.unseal(sealed)).toEqual({ plainText: "secret", shouldReEncrypt: false });
    sealed[sealed.length - 1] ^= 1;
    await expect(sealing.unseal(sealed)).rejects.toThrow(/authentication/);
  });

  it("keeps the Keychain secret out of every argument, refuses to replace an item, and blocks when it is missing", () => {
    const security = fakeSecurity();
    const account = "11111111-2222-4333-8444-555555555555";
    const outcomes: KeychainOwnership[] = [];
    const key = newKeychainKey();
    createKeychainKey(account, key, security.run, outcome => outcomes.push(outcome));
    expect(outcomes).toEqual(["owned"]);
    const secret = security.items.get(account)!;
    expect(secret).toBe(key);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    for (const call of security.calls) expect(call.args.join(" ")).not.toContain(secret);
    expect(security.calls.some(call => call.args[0] === "-i" && call.input.includes(secret))).toBe(true);
    expect(() => createKeychainKey(account, newKeychainKey(), security.run, outcome => outcomes.push(outcome))).toThrow(/already exists/);
    expect(outcomes).toEqual(["owned", "not-owned"]);
    expect(security.items.get(account)).toBe(secret);
    expect(() => keychainSealing(account, keychainKeyDigest(key), security.run)).not.toThrow();
    // An item holding another key is not this profile's: never used.
    expect(() => keychainSealing(account, keychainKeyDigest(newKeychainKey()), security.run)).toThrow(expect.objectContaining({ code: "seal-key-mismatch" }));
    security.items.delete(account);
    expect(() => keychainSealing(account, keychainKeyDigest(key), security.run)).toThrow(expect.objectContaining({ code: "seal-key-missing" }));
    expect(security.items.has(account)).toBe(false);
  });

  it("uses the Keychain only on macOS and the file key only on Linux", async () => {
    for (const [platform, sealer] of [["linux", "keychain"], ["darwin", "file"]] as const) {
      const root = path.join(tempDir("zrd-"), "p");
      const captured = io();
      const code = await runRemoteDriver(["init", "--profile", root, "--sealer", sealer], {
        io: captured.io, env: DRIVER, platform, security: fakeSecurity().run, checks: { env: DRIVER, desktop },
      });
      expect(code, `${platform} ${sealer}`).toBe(DRIVER_EXIT.refused);
      expect(captured.out).toEqual([{ type: "refused", reason: "sealer-unavailable" }]);
      expect(existsSync(root)).toBe(false);
    }
  });

  it("makes a Keychain profile on macOS and removes its item on cleanup", async () => {
    const security = fakeSecurity();
    const root = path.join(tempDir("zrd-"), "mac profile");
    const make = io();
    const mac = { env: DRIVER, platform: "darwin" as const, security: security.run, checks: { env: DRIVER, desktop, platform: "darwin" as const } };
    expect(await runRemoteDriver(["init", "--profile", root], { io: make.io, ...mac })).toBe(DRIVER_EXIT.ok);
    expect(make.out).toEqual([{ type: "initialized", profile: root, sealer: "keychain" }]);
    const marker = JSON.parse(readFileSync(path.join(root, DRIVER_MARKER), "utf8")) as { keychainAccount: string };
    expect(security.items.has(marker.keychainAccount)).toBe(true);
    expect(existsSync(path.join(root, "driver-seal.key"))).toBe(false);
    const listed = io();
    expect(await runRemoteDriver(["hosts", "--profile", root], { io: listed.io, ...mac })).toBe(DRIVER_EXIT.ok);
    const cleaned = io();
    expect(await runRemoteDriver(["cleanup", "--profile", root], { io: cleaned.io, ...mac })).toBe(DRIVER_EXIT.ok);
    expect(security.items.has(marker.keychainAccount)).toBe(false);
    expect(existsSync(root)).toBe(false);
  });
});

describe("a driver profile across a macOS restart (review 37)", () => {
  const VOLUME = "3F9B2366-0000-4000-8000-000000000001";
  const fakeVolume = (volume: { uuid: string | null }): DriverProfileChecks["identity"] => ({ platform: "darwin", volumeUuid: () => volume.uuid });
  const markerOf = (root: string) => JSON.parse(readFileSync(path.join(root, DRIVER_MARKER), "utf8")) as Record<string, unknown>;
  /** What the marker reads like after a restart gave the volume another device number, or as written by an older driver. */
  const rewriteMarker = (root: string, change: (marker: Record<string, unknown>) => Record<string, unknown>) =>
    writeFileSync(path.join(root, DRIVER_MARKER), JSON.stringify(change(markerOf(root))), { mode: 0o600 });
  const rebooted = (marker: Record<string, unknown>) => ({ ...marker, dev: "1" });
  const older = ({ volumeUuid: _volume, birthtimeNs: _birth, ...marker }: Record<string, unknown>) => ({ ...marker, version: 1 });

  function mac(volume = { uuid: VOLUME as string | null }) {
    const security = fakeSecurity();
    const checks = { env: DRIVER, desktop, platform: "darwin" as const, identity: fakeVolume(volume) };
    return { security, volume, checks, run: (args: string[]) => {
      const captured = io();
      return runRemoteDriver(args, { io: captured.io, env: DRIVER, platform: "darwin", security: security.run, checks }).then(code => ({ code, out: captured.out }));
    } };
  }

  it("records the volume and birth time, keeps working after a restart, and cleanup still removes the Keychain item", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    const marker = markerOf(root);
    expect(marker).toMatchObject({ version: 2, volumeUuid: VOLUME, birthtimeNs: expect.stringMatching(/^\d+$/) });
    rewriteMarker(root, rebooted);
    expect(readDriverProfile(root, m.checks).marker).toMatchObject({ dev: "1", volumeUuid: VOLUME });
    expect(await m.run(["hosts", "--profile", root])).toEqual({ code: DRIVER_EXIT.ok, out: [{ type: "hosts", hosts: [] }] });
    expect((await m.run(["cleanup", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    expect(m.security.items.has(marker.keychainAccount as string)).toBe(false);
    expect(existsSync(root)).toBe(false);
  });

  it("refuses the folder after a restart when its volume or birth time differ", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    rewriteMarker(root, rebooted);
    m.volume.uuid = "3F9B2366-0000-4000-8000-000000000002";
    expect(() => readDriverProfile(root, m.checks)).toThrow(/another folder/);
    m.volume.uuid = VOLUME;
    rewriteMarker(root, marker => ({ ...marker, birthtimeNs: "1" }));
    expect(() => readDriverProfile(root, m.checks)).toThrow(/another folder/);
    expect((await m.run(["cleanup", "--profile", root])).code).toBe(DRIVER_EXIT.refused);
    expect(m.security.items.size).toBe(1);
  });

  it("refuses a damaged marker that claims only half a persistent identity", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    for (const change of [
      (marker: Record<string, unknown>) => ({ ...marker, version: 1 }),
      ({ birthtimeNs: _birth, ...marker }: Record<string, unknown>) => marker,
      ({ volumeUuid: _volume, ...marker }: Record<string, unknown>) => marker,
      (marker: Record<string, unknown>) => ({ ...marker, volumeUuid: "not-a-uuid" }),
    ]) {
      const saved = markerOf(root);
      rewriteMarker(root, change);
      expect(() => readDriverProfile(root, m.checks)).toThrow(/damaged/);
      rewriteMarker(root, () => saved);
    }
  });

  it("gives an older marker the persistent identity while its device and inode still match", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    rewriteMarker(root, older);
    // The volume can't be read right now: the marker stays as it was, and the profile still opens.
    m.volume.uuid = null;
    expect((await m.run(["hosts", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    expect(markerOf(root)).toMatchObject({ version: 1 });
    expect(markerOf(root).volumeUuid).toBeUndefined();
    m.volume.uuid = VOLUME;
    expect((await m.run(["hosts", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    expect(markerOf(root)).toMatchObject({ version: 2, volumeUuid: VOLUME });
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    rewriteMarker(root, rebooted);
    expect((await m.run(["hosts", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
  });

  it("refuses an older marker after a restart and says how to remove its Keychain item by hand", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    const account = markerOf(root).keychainAccount as string;
    rewriteMarker(root, marker => rebooted(older(marker)));
    expect(() => readDriverProfile(root, m.checks)).toThrow(`security delete-generic-password -s build.zeros.remote-driver -a ${account}`);
    expect((await m.run(["cleanup", "--profile", root])).code).toBe(DRIVER_EXIT.refused);
    expect(m.security.items.has(account)).toBe(true);
    expect(markerOf(root)).toMatchObject({ version: 1, dev: "1" });
  });

  it("refuses to make a profile on a Mac whose volume can't be identified", async () => {
    const m = mac({ uuid: null });
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect(await m.run(["init", "--profile", root])).toMatchObject({ code: DRIVER_EXIT.refused });
    expect(m.security.items.size).toBe(0);
    // The folder init made is taken back: nothing unusable is left behind, and init can run again.
    expect(existsSync(root)).toBe(false);
    m.volume.uuid = VOLUME;
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
  });

  it("init leaves a folder put in its place while the volume was read, and makes nothing", async () => {
    const security = fakeSecurity();
    const root = path.join(tempDir("zrd-"), "mac profile");
    const identity: DriverProfileChecks["identity"] = { platform: "darwin", volumeUuid: () => {
      // The folder init made moves away (so its inode stays taken), and an empty one takes its place.
      if (!existsSync(`${root} (made)`)) {
        renameSync(root, `${root} (made)`);
        mkdirSync(root, { mode: 0o700 });
      }
      return VOLUME;
    } };
    const captured = io();
    const code = await runRemoteDriver(["init", "--profile", root], {
      io: captured.io, env: DRIVER, platform: "darwin", security: security.run, checks: { env: DRIVER, desktop, platform: "darwin", identity },
    });
    expect(code).toBe(DRIVER_EXIT.refused);
    // The replacement is still there, empty and untouched; init named the folder it made instead of removing it; no key was stored.
    expect(readdirSync(root)).toEqual([]);
    expect(captured.err.join("\n")).toMatch(/left in place/);
    expect(security.items.size).toBe(0);
  });

  it("an upgrade writes nothing into a folder put in the profile's place while the volume was read", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    rewriteMarker(root, older);
    const original = `${root} (original)`;
    let swapped = false;
    m.checks.identity = { platform: "darwin", volumeUuid: () => {
      if (!swapped) {
        swapped = true;
        renameSync(root, original);
        mkdirSync(root, { mode: 0o700 });
        copyFileSync(path.join(original, DRIVER_MARKER), path.join(root, DRIVER_MARKER));
        chmodSync(path.join(root, DRIVER_MARKER), 0o600);
      }
      return VOLUME;
    } };
    expect((await m.run(["hosts", "--profile", root])).code).toBe(DRIVER_EXIT.refused);
    expect(readdirSync(root)).toEqual([DRIVER_MARKER]);
    expect(markerOf(root)).toMatchObject({ version: 1 });
    expect(markerOf(original)).toMatchObject({ version: 1 });
  });

  it("cleanup removes only the exact folder it opened, even one carrying the same marker identity", async () => {
    const m = mac();
    const root = path.join(tempDir("zrd-"), "mac profile");
    expect((await m.run(["init", "--profile", root])).code).toBe(DRIVER_EXIT.ok);
    const owned = ownDriverProfile(root, m.checks);
    releases.push(owned.release);
    expect(owned.live).toEqual({ dev: expect.stringMatching(/^\d+$/), ino: expect.stringMatching(/^\d+$/) });
    // Say the volume was swapped under the same marker identity while the profile was open.
    expect(() => removeDriverProfile({ ...owned, live: { ...owned.live, ino: "1" } }, m.checks)).toThrow(/not the driver profile it was checked as/);
    expect(m.security.items.size).toBe(1);
  });
});
