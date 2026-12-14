// The controller test driver's gates (gate 2.7 prep, development only): it
// runs only with ZEROS_REMOTE_DRIVER=1, only in a fresh private profile that
// overlaps no desktop root and whose marker names that very folder, one
// process per profile, network steps only with ZEROS_REMOTE_LIVE_ADMISSION=1
// (a CI file-key profile only to loopback), and its sealing key is never
// replaced, never passed in an argument, and never used on the wrong platform.

import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { DRIVER_EXIT, parseDriverArgs, runRemoteDriver, type DriverDeps } from "../driver/driver";
import { DRIVER_MARKER, lockDriverProfile, readDriverProfile } from "../driver/profile";
import { aesSealing, createKeychainKey, DRIVER_KEYCHAIN_SERVICE, keychainSealing, type SecurityRunner } from "../driver/sealing";
import { testHostKey } from "./ssh-keys";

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

/** A fake `security` that keeps items in memory and records every argument it was given. */
function fakeSecurity() {
  const items = new Map<string, string>();
  const calls: Array<{ args: readonly string[]; input: string }> = [];
  const run: SecurityRunner = (args, input) => {
    calls.push({ args, input });
    if (args[0] === "-i") {
      const match = /^add-generic-password -a (\S+) -s (\S+) -l \S+ -w ([0-9a-f]{64})\n$/.exec(input);
      if (match && match[2] === DRIVER_KEYCHAIN_SERVICE && !items.has(match[1]!)) items.set(match[1]!, match[3]!);
      return { status: 0, stdout: "" };
    }
    const account = args[args.indexOf("-a") + 1]!;
    if (args[0] === "find-generic-password") return items.has(account) ? { status: 0, stdout: `${items.get(account)}\n` } : { status: 44, stdout: "" };
    if (args[0] === "delete-generic-password") return items.delete(account) ? { status: 0, stdout: "" } : { status: 44, stdout: "" };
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

  it("reach only a loopback host from a profile sealed with the CI file key", async () => {
    const root = await initialized();
    let scanned = 0;
    const { deps: d, captured } = deps(LIVE, { scan: async () => ((scanned += 1), { ok: true as const, keys: [] }) });
    expect(await runRemoteDriver(["scan", "--profile", root, "--host", "studio.local"], d)).toBe(DRIVER_EXIT.refused);
    expect(captured.out).toEqual([{ type: "refused", reason: "loopback-only" }]);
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
    createKeychainKey(account, security.run);
    const secret = security.items.get(account)!;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    for (const call of security.calls) expect(call.args.join(" ")).not.toContain(secret);
    expect(security.calls.some(call => call.args[0] === "-i" && call.input.includes(secret))).toBe(true);
    expect(() => createKeychainKey(account, security.run)).toThrow(/already exists/);
    expect(security.items.get(account)).toBe(secret);
    expect(() => keychainSealing(account, security.run)).not.toThrow();
    security.items.delete(account);
    expect(() => keychainSealing(account, security.run)).toThrow(expect.objectContaining({ code: "seal-key-missing" }));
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
