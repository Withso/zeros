import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { BUBBLEWRAP_FILE, linuxBubblewrap, verifiedBubblewrap } from "../bubblewrap-setting";
import { relayBubblewrap } from "../installed-relay";
import { runInternalHost } from "../internal-launch";
import { writePrivateFile } from "../private-file";
import { linuxWorkspaceShell } from "../linux-workspace-shell";
import { hostProfileLayout } from "../profile";
import { acquireHostProfileLock } from "../profile-lock";
import { manageUnlockKey } from "../unlock-cli";
import { HostTerminals } from "../terminals";
import type { HostUnlockStoreDeps } from "../unlock-store";

// Runs once just before the next host takes its profile lock, as a concurrent set or clear would.
const beforeLock = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("../start", async original => {
  const start = await original<typeof import("../start")>();
  return {
    ...start,
    openHostProfile: (...args: Parameters<typeof start.openHostProfile>) => {
      const run = beforeLock.run;
      beforeLock.run = undefined;
      run?.();
      return start.openHostProfile(...args);
    },
  };
});

const linux = process.platform === "linux" && process.getuid?.() !== 0;
// Runs what follows the sandbox options unsandboxed, so the isolation check passes without a real Bubblewrap.
const working = 'while [ $# -gt 0 ] && [ "$1" != /usr/bin/python3 ]; do shift; done; touch "$0.ran"; "$@"; code=$?; touch "$0.done"; exit $code';
const tooOld = 'touch "$0.ran"; echo "bwrap: Unknown option --disable-userns" >&2; exit 1';

function folder() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zbs-"));
  // A check that a test only started can still be writing beside its stand-in.
  onTestFinished(() => vi.waitFor(() => rmSync(dir, { recursive: true, force: true }), { timeout: 5_000 }));
  return dir;
}

function standIn(dir: string, body: string, name = "bwrap") {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

const changed = "This profile's Bubblewrap setting changed while the host was starting. Isolated terminals stay unavailable " +
  "until the host restarts. Files, Git and chats keep working.";
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function profile() {
  const root = join(folder(), "host"), phrase = randomUUID();
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", root], { io, secret: async () => phrase })).toBe(0);
  lines.length = 0;
  const run = async (...args: string[]) => {
    lines.length = 0;
    const code = await runInternalHost(["bubblewrap", ...args.flatMap(arg => arg === "@" ? ["--profile", root] : [arg])], { io });
    return { code, said: lines.join("\n") };
  };
  const stored = () => existsSync(join(root, BUBBLEWRAP_FILE)) ? readFileSync(join(root, BUBBLEWRAP_FILE), "utf8") : null;
  return { root, phrase, run, stored, lines, io };
}

describe.runIf(linux)("zeros host bubblewrap", () => {
  it("sets a private Bubblewrap that passes the isolation check, reports it, and clears back to /usr/bin/bwrap", async () => {
    const host = await profile();
    const bwrap = standIn(join(folder(), "opt"), working);
    const sha256 = digest(bwrap);

    expect(await host.run("status", "@")).toEqual({ code: 0, said: "Linux terminals use /usr/bin/bwrap." });
    expect(await host.run("set", "@", "--executable", bwrap, "--sha256", sha256.toUpperCase())).toEqual({ code: 0,
      said: `Linux terminals on this profile now use ${bwrap} (SHA-256 ${sha256}). The host uses it from its next start.` });
    expect(existsSync(`${bwrap}.ran`)).toBe(true);
    expect(JSON.parse(host.stored()!)).toEqual({ version: 1, executable: bwrap, sha256 });
    expect(statSync(join(host.root, BUBBLEWRAP_FILE)).mode & 0o777).toBe(0o600);
    expect(await host.run("status", "@")).toEqual({ code: 0, said: `Linux terminals use ${bwrap} (SHA-256 ${sha256}), verified now.` });

    expect(await host.run("clear", "@")).toEqual({ code: 0,
      said: "Linux terminals on this profile use /usr/bin/bwrap again from the host's next start." });
    expect(host.stored()).toBeNull();
    expect(await host.run("clear", "@")).toEqual({ code: 0, said: "No Bubblewrap is set for this profile. Linux terminals use /usr/bin/bwrap." });
    expect(await host.run("status", "@")).toEqual({ code: 0, said: "Linux terminals use /usr/bin/bwrap." });
  });

  it("refuses an unsuitable executable and keeps the setting it had", async () => {
    const host = await profile();
    const opt = join(folder(), "opt");
    const good = standIn(opt, working);
    expect((await host.run("set", "@", "--executable", good, "--sha256", digest(good))).code).toBe(0);
    const before = host.stored();
    const refused = async (executable: string, sha256: string, said: string) => {
      expect(await host.run("set", "@", "--executable", executable, "--sha256", sha256)).toEqual({ code: 1, said: `${said} Nothing was changed.` });
      expect(host.stored()).toBe(before);
    };

    await refused("bin/bwrap", digest(good), "Give the Bubblewrap executable's absolute path.");
    await refused(good, "abc", "Give the executable's SHA-256 digest as 64 hexadecimal characters.");
    const missing = join(opt, "missing");
    await refused(missing, digest(good), `There is no file at ${missing}.`);
    const linked = join(opt, "linked");
    symlinkSync(good, linked);
    await refused(linked, digest(good), `${linked} can be changed by an account other than yours or root. It and every folder above it must ` +
      "belong to you or root, with no write access for others, and no links on the way.");
    const writable = standIn(join(folder(), "shared"), working);
    chmodSync(writable, 0o777);
    await refused(writable, digest(writable), `${writable} can be changed by an account other than yours or root. It and every folder above it must ` +
      "belong to you or root, with no write access for others, and no links on the way.");
    const inShared = standIn(join(folder(), "open"), working);
    chmodSync(join(inShared, ".."), 0o777);
    await refused(inShared, digest(inShared), `${inShared} can be changed by an account other than yours or root. It and every folder above it must ` +
      "belong to you or root, with no write access for others, and no links on the way.");
    await refused(good, "0".repeat(64), `${good} doesn't match the SHA-256 you gave. Check it against the build you installed.`);
    const old = standIn(join(folder(), "old"), tooOld);
    await refused(old, digest(old), `Isolated terminals are unavailable on this host: Bubblewrap at ${old} is older than 0.8, which isolated terminals ` +
      "require (bwrap: Unknown option --disable-userns). Install Bubblewrap 0.8 or later, then restart the host. Files, Git and chats keep working.");
  });

  it("refuses a path too long to record, keeping the setting it had", async () => {
    const host = await profile();
    const good = standIn(join(folder(), "opt"), working);
    expect((await host.run("set", "@", "--executable", good, "--sha256", digest(good))).code).toBe(0);
    const before = host.stored();
    // A legal path whose JSON escaping takes more than the setting's 4096 bytes.
    const long = standIn(join(folder(), ...Array.from({ length: 11 }, () => '"'.repeat(200))), working);
    rmSync(`${long}.ran`, { force: true });
    expect(await host.run("set", "@", "--executable", long, "--sha256", digest(long))).toEqual({ code: 1,
      said: "The executable's path is too long to record. Use a shorter path. Nothing was changed." });
    expect(existsSync(`${long}.ran`)).toBe(false);
    expect(host.stored()).toBe(before);
    expect(await host.run("status", "@")).toEqual({ code: 0, said: `Linux terminals use ${good} (SHA-256 ${digest(good)}), verified now.` });
  });

  it("refuses an executable that belongs to another account", async () => {
    const bwrap = standIn(join(folder(), "opt"), working);
    vi.spyOn(process, "getuid").mockReturnValue(4242);
    onTestFinished(() => { vi.restoreAllMocks(); });
    await expect(verifiedBubblewrap({ executable: bwrap, sha256: digest(bwrap) })).rejects.toThrow(
      `${bwrap} can be changed by an account other than yours or root.`);
  });

  it("changes nothing while the host runs, and only for a usable profile", async () => {
    const host = await profile();
    const bwrap = standIn(join(folder(), "opt"), working);
    const held = acquireHostProfileLock(hostProfileLayout(host.root));
    try {
      expect(await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).toEqual({ code: 1,
        said: "This host is running. Stop it first, then rerun this command." });
      expect(await host.run("clear", "@")).toEqual({ code: 1, said: "This host is running. Stop it first, then rerun this command." });
      expect(await host.run("status", "@")).toEqual({ code: 0, said: "Linux terminals use /usr/bin/bwrap." });
    } finally { held.release(); }
    expect(host.stored()).toBeNull();
    expect(await host.run("set", "--profile", join(folder(), "none"), "--executable", bwrap, "--sha256", digest(bwrap))).toEqual({ code: 1,
      said: "Bubblewrap settings unavailable. Run host init first, and check the profile." });
    for (const args of [["set", "@"], ["set", "@", "--executable", bwrap], ["status"], ["status", "@", "--executable", bwrap], ["reset", "@"]])
      expect((await host.run(...args)).code).toBe(2);
  });

  it("reports a setting whose executable changed, and a damaged setting, until it is set again or cleared", async () => {
    const host = await profile();
    const bwrap = standIn(join(folder(), "opt"), working);
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    appendFileSync(bwrap, "# changed\n");
    const stale = `The Bubblewrap set for this profile at ${bwrap} no longer matches its SHA-256. Isolated terminals stay unavailable ` +
      "until you run zeros host bubblewrap set with its current digest, or zeros host bubblewrap clear to use /usr/bin/bwrap.";
    expect(await host.run("status", "@")).toEqual({ code: 1, said: stale });
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    expect((await host.run("status", "@")).code).toBe(0);

    writePrivateFile(host.root, BUBBLEWRAP_FILE, "{", { exclusive: false });
    expect(await host.run("status", "@")).toEqual({ code: 1, said: "This profile's Bubblewrap setting can't be read. Isolated terminals stay " +
      "unavailable until you run zeros host bubblewrap set with its current digest, or zeros host bubblewrap clear to use /usr/bin/bwrap." });
    expect((await host.run("clear", "@")).code).toBe(0);
    expect(host.stored()).toBeNull();
  });

  it("is refused off Linux", async () => {
    const host = await profile();
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    onTestFinished(() => { Object.defineProperty(process, "platform", { value: platform }); });
    expect(await host.run("status", "@")).toEqual({ code: 1, said: "Only Linux hosts run terminals with Bubblewrap." });
  });
});

describe.runIf(linux)("the Bubblewrap a Linux host starts terminals with", () => {
  async function configured() {
    const host = await profile();
    const fallback = standIn(join(folder(), "usr"), working);
    const bwrap = standIn(join(folder(), "opt"), working);
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    rmSync(`${bwrap}.ran`);
    const reported: string[] = [];
    const start = async () => (await linuxBubblewrap(host.root, line => reported.push(line), fallback)).confirm();
    return { host, fallback, bwrap, reported, start };
  }
  // After the stand-in's last step, its exit reaches the check within the next turns of the event loop.
  const finished = async (bwrap: string) => {
    await vi.waitFor(() => expect(existsSync(`${bwrap}.done`)).toBe(true));
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
  };

  it("uses /usr/bin/bwrap without a setting", async () => {
    const host = await profile();
    const fallback = standIn(join(folder(), "usr"), tooOld);
    const reported: string[] = [];
    const binary = (await linuxBubblewrap(host.root, line => reported.push(line), fallback)).confirm();
    expect(binary()).toBe(fallback);
    await vi.waitFor(() => expect(reported).toEqual([expect.stringContaining(`Bubblewrap at ${fallback} is older than 0.8`)]));
  });

  it("checks the set Bubblewrap at each start and rechecks it before each use", async () => {
    const { bwrap, fallback, reported, start } = await configured();
    const binary = await start();
    expect(binary()).toBe(bwrap);
    await finished(bwrap);
    expect(reported).toEqual([]);
    appendFileSync(bwrap, "# replaced while running\n");
    expect(() => binary()).toThrow();
    expect(existsSync(`${fallback}.ran`)).toBe(false);
  });

  for (const [name, change, reason] of [
    ["changed", (bwrap: string) => appendFileSync(bwrap, "# changed\n"), (bwrap: string) => `at ${bwrap} no longer matches its SHA-256`],
    ["removed", (bwrap: string) => rmSync(bwrap), (bwrap: string) => `at ${bwrap} is no longer there`],
    ["opened to others", (bwrap: string) => chmodSync(join(bwrap, ".."), 0o777),
      (bwrap: string) => `at ${bwrap} can now be changed by an account other than yours or root`],
  ] as const) {
    it(`keeps terminals unavailable, never falling back, when it was ${name} since it was set`, async () => {
      const { bwrap, fallback, reported, start } = await configured();
      change(bwrap);
      const binary = await start();
      expect(() => binary()).toThrow("terminal-unavailable");
      expect(reported).toEqual([`The Bubblewrap set for this profile ${reason(bwrap)}. Isolated terminals stay unavailable until you run ` +
        "zeros host bubblewrap set with its current digest, or zeros host bubblewrap clear to use /usr/bin/bwrap. Files, Git and chats keep working."]);
      expect(existsSync(`${fallback}.ran`)).toBe(false);
      expect(existsSync(`${bwrap}.ran`)).toBe(false);
    });
  }

  it("keeps terminals unavailable with a damaged setting", async () => {
    const { host, fallback, reported, start } = await configured();
    writePrivateFile(host.root, BUBBLEWRAP_FILE, JSON.stringify({ version: 1, executable: "relative", sha256: "0" }), { exclusive: false });
    const binary = await start();
    expect(() => binary()).toThrow("terminal-unavailable");
    expect(reported.at(-1)).toMatch(/^This profile's Bubblewrap setting can't be read\. /);
    expect(existsSync(`${fallback}.ran`)).toBe(false);
  });

  for (const [name, between] of [
    ["set to another executable", async (host: Awaited<ReturnType<typeof profile>>) => {
      const other = standIn(join(folder(), "other"), working);
      expect((await host.run("set", "@", "--executable", other, "--sha256", digest(other))).code).toBe(0);
    }],
    ["cleared", async (host: Awaited<ReturnType<typeof profile>>) => expect((await host.run("clear", "@")).code).toBe(0)],
  ] as const) {
    it(`keeps terminals unavailable when the setting was ${name} before the host held its profile`, async () => {
      const { host, bwrap, fallback, reported } = await configured();
      const resolved = await linuxBubblewrap(host.root, line => reported.push(line), fallback);
      await between(host);
      const binary = resolved.confirm();
      expect(() => binary()).toThrow("terminal-unavailable");
      expect(reported).toEqual([changed]);
      expect(existsSync(`${bwrap}.ran`)).toBe(false);
      expect(existsSync(`${fallback}.ran`)).toBe(false);
    });
  }

  it("keeps terminals unavailable when a setting appeared before the host held its profile", async () => {
    const host = await profile();
    const fallback = standIn(join(folder(), "usr"), working);
    const bwrap = standIn(join(folder(), "opt"), working);
    const reported: string[] = [];
    const resolved = await linuxBubblewrap(host.root, line => reported.push(line), fallback);
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    rmSync(`${bwrap}.ran`);
    expect(() => resolved.confirm()()).toThrow("terminal-unavailable");
    expect(reported).toEqual([changed]);
    expect(existsSync(`${fallback}.ran`)).toBe(false);
  });

  it("is what a Relay host uses unless its parent passes one", async () => {
    const { host, bwrap, fallback, reported } = await configured();
    const own = standIn(join(folder(), "test"), working);
    const report = (line: string) => reported.push(line);
    const resolved = await relayBubblewrap(host.root, undefined, report, fallback);
    const pinned = await relayBubblewrap(host.root, { executable: own, sha256: digest(own) }, report, fallback);
    // The parent's own pinned executable stays as given, whatever the profile says meanwhile.
    expect((await host.run("clear", "@")).code).toBe(0);
    expect(pinned.confirm()()).toBe(own);
    expect(() => resolved.confirm()()).toThrow("terminal-unavailable");
    expect(reported).toEqual([changed]);
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    expect((await relayBubblewrap(host.root, undefined, report, fallback)).confirm()()).toBe(bwrap);
    appendFileSync(bwrap, "# changed\n");
    await expect(relayBubblewrap(host.root, undefined, report, fallback).then(choice => choice.confirm()())).rejects.toThrow("terminal-unavailable");
    expect(existsSync(`${fallback}.ran`)).toBe(false);
  });

  it("is checked by a host started at sign-in and by one started in a terminal", async () => {
    const host = await profile();
    const fallback = standIn(join(folder(), "usr"), working);
    const bwrap = standIn(join(folder(), "opt"), working);
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    rmSync(`${bwrap}.ran`);
    const store: HostUnlockStoreDeps = { platform: "linux", exists: () => false };
    expect(await manageUnlockKey(["store", "--profile", host.root], { io: host.io, secret: async () => host.phrase, store })).toBe(0);
    const start = (flags: string[], untilStopped: () => Promise<void>) => runInternalHost(["start", "--profile", host.root, "--terminal", ...flags], {
      io: host.io, unlockStore: store, bubblewrap: fallback, secret: async () => host.phrase, untilStopped,
    });

    host.lines.length = 0;
    expect(await start([], async () => {
      await vi.waitFor(() => expect(existsSync(`${bwrap}.ran`)).toBe(true), { timeout: 10_000 });
    })).toBe(0);
    expect(host.lines.filter(line => /Bubblewrap|Isolated/.test(line))).toEqual([]);

    // The service's child, after the executable changed: it still serves, says why, and runs neither Bubblewrap.
    appendFileSync(bwrap, "# changed\n");
    rmSync(`${bwrap}.ran`);
    host.lines.length = 0;
    expect(await start(["--stored-unlock"], async () => {
      await vi.waitFor(() => expect(host.lines.some(line => line.startsWith("The Bubblewrap set for this profile"))).toBe(true));
    })).toBe(0);
    expect(existsSync(`${bwrap}.ran`)).toBe(false);
    expect(existsSync(`${fallback}.ran`)).toBe(false);

    // Cleared after the start read the setting but before it held the profile: neither the old setting nor the default runs.
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    rmSync(`${bwrap}.ran`);
    beforeLock.run = () => { rmSync(join(host.root, BUBBLEWRAP_FILE)); };
    host.lines.length = 0;
    expect(await start([], async () => {
      expect(host.lines).toContain(changed);
    })).toBe(0);
    expect(beforeLock.run).toBeUndefined();
    expect(existsSync(`${bwrap}.ran`)).toBe(false);
    expect(existsSync(`${fallback}.ran`)).toBe(false);
  }, 30_000);
});

// Real builds, from the terminal checks: ZEROS_TEST_BWRAP has --disable-userns; ZEROS_TEST_OLD_BWRAP, such as Ubuntu 22.04's 0.6.1, doesn't.
describe.runIf(linux)("a private copy of a real Bubblewrap", () => {
  const privateCopy = (source: string) => {
    const file = join(folder(), "opt", "bwrap");
    mkdirSync(join(file, ".."), { mode: 0o755 });
    copyFileSync(source, file);
    chmodSync(file, 0o755);
    return file;
  };

  it.skipIf(!process.env.ZEROS_TEST_BWRAP)("is set, runs a real terminal, and stops running it once changed", async () => {
    const host = await profile();
    const bwrap = privateCopy(process.env.ZEROS_TEST_BWRAP!);
    expect((await host.run("set", "@", "--executable", bwrap, "--sha256", digest(bwrap))).code).toBe(0);
    const reported: string[] = [];
    const binary = (await linuxBubblewrap(host.root, line => reported.push(line), join(folder(), "none"))).confirm();
    const checkout = join(folder(), "checkout");
    mkdirSync(checkout);
    writeFileSync(join(checkout, ".git"), "gitdir: private");
    const pool = new HostTerminals(linuxWorkspaceShell(binary));
    onTestFinished(() => pool.stop());
    const owner = { controllerId: randomUUID(), grantEpoch: 1, workspaceId: randomUUID(), bindingGeneration: 1 };
    const { terminalId } = await pool.open(owner, checkout, { cols: 80, rows: 24 }, () => true);
    pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: "echo $((5*11)) > hello\r" } });
    await expect.poll(() => existsSync(join(checkout, "hello")) && readFileSync(join(checkout, "hello"), "utf8")).toBe("55\n");
    await pool.stop();
    expect(reported).toEqual([]);

    appendFileSync(bwrap, "\0");
    const again = new HostTerminals(linuxWorkspaceShell(binary));
    onTestFinished(() => again.stop());
    await expect(again.open(owner, checkout, { cols: 80, rows: 24 }, () => true)).rejects.toThrow("terminal-unavailable");
  }, 20_000);

  it.skipIf(!process.env.ZEROS_TEST_OLD_BWRAP)("is set without --disable-userns and runs a real terminal", async () => {
    const host = await profile();
    const old = privateCopy(process.env.ZEROS_TEST_OLD_BWRAP!);
    expect((await host.run("set", "@", "--executable", old, "--sha256", digest(old))).code).toBe(0);
    const reported: string[] = [];
    const binary = (await linuxBubblewrap(host.root, line => reported.push(line), join(folder(), "none"))).confirm();
    const checkout = join(folder(), "checkout");
    mkdirSync(checkout);
    writeFileSync(join(checkout, ".git"), "gitdir: private");
    const pool = new HostTerminals(linuxWorkspaceShell(binary));
    onTestFinished(() => pool.stop());
    const owner = { controllerId: randomUUID(), grantEpoch: 1, workspaceId: randomUUID(), bindingGeneration: 1 };
    const { terminalId } = await pool.open(owner, checkout, { cols: 80, rows: 24 }, () => true);
    pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: "echo $((5*11)) > hello\r" } });
    await expect.poll(() => existsSync(join(checkout, "hello")) && readFileSync(join(checkout, "hello"), "utf8")).toBe("55\n");
    await pool.stop();
    expect(reported).toEqual([]);
  }, 20_000);
});
