import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { linuxTerminalReadiness, linuxWorkspaceCommand } from "../linux-workspace-shell";
import { userNamespaceFilter } from "../linux-userns-filter";

const failing = vi.hoisted(() => ({ write: false, remove: false }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const error = (code: string) => Object.assign(new Error(code), { code });
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (failing.write) throw error("ENOSPC");
      return fs.writeFileSync(...args);
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      fs.rmSync(...args);
      if (failing.remove) throw error("EBUSY");
    },
  };
});

/** Zeros' data in a folder of this test's own, and what the check leaves there. */
function privateData() {
  const dir = folder();
  const previous = process.env.ZEROS_DATA_DIR;
  process.env.ZEROS_DATA_DIR = dir;
  onTestFinished(() => { if (previous === undefined) delete process.env.ZEROS_DATA_DIR; else process.env.ZEROS_DATA_DIR = previous; });
  return () => readdirSync(join(dir, "private"));
}
const linux = process.platform === "linux" && process.getuid?.() !== 0;
/** What an administrator runs, as `zeros host spaces` names it too. */
const ALLOW = "sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict";
const open = { apt: () => true, locked: () => false, allowed: "/usr/bin/bwrap" };

function folder() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zb-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in Bubblewrap: it records its arguments, then runs `body`. */
function bubblewrap(dir: string, version: string, body: string) {
  const file = join(dir, `bwrap-${version}`);
  writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
${body}
`);
  chmodSync(file, 0o755);
  return file;
}

const tooOld = `for a; do [ "$a" = --disable-userns ] && { echo "bwrap: Unknown option --disable-userns" >&2; exit 1; }; done; exit 1`;
// Runs the command after the sandbox options unsandboxed: only for checking what the probe asks of a working Bubblewrap.
const passThrough = `while [ $# -gt 0 ] && [ "$1" != /usr/bin/python3 ]; do shift; done; exec "$@"`;

describe.runIf(linux)("Linux terminal readiness at host start", () => {
  it("names a missing Bubblewrap", async () => {
    const missing = join(folder(), "bwrap"), on = (apt: boolean, locked: boolean) => linuxTerminalReadiness(() => missing, false, { ...open, apt: () => apt, locked: () => locked });
    const without = "The terminal in Zeros doesn't work on this computer yet.", rest = "Files, Git and chats work already.";
    expect(await on(true, false)).toBe(`${without} To get it, run: sudo apt install bubblewrap. ${rest}`);
    expect(await on(false, false)).toBe(`${without} Install the package bubblewrap. ${rest}`);
    expect(await on(true, true)).toBe(`${without} To get it, run both lines:\nsudo apt install bubblewrap apparmor-profiles\n${ALLOW}\n${rest}`);
  });

  it("names the two lines that let an installed Bubblewrap start, only where the system forbids it and they let that one through", async () => {
    const forbidden = bubblewrap(folder(), "0.9.0", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`), old = bubblewrap(folder(), "0.6.1", tooOld);
    const locked = { apt: () => true, locked: () => true, allowed: forbidden };
    expect(await linuxTerminalReadiness(() => forbidden, false, locked)).toBe("The terminal in Zeros doesn't work on this computer yet. To get it, run both lines:\n" +
      `sudo apt install apparmor-profiles\n${ALLOW}\nFiles, Git and chats work already.`);
    expect(await linuxTerminalReadiness(() => old, false, { ...locked, allowed: old })).toContain("is older than 0.8");
    // One of the owner's own stays forbidden after both lines.
    const own = await linuxTerminalReadiness(() => forbidden, false, { ...locked, allowed: "/usr/bin/bwrap" });
    expect(own).toContain(`Bubblewrap at ${forbidden} couldn't start an isolated shell (bwrap: setting up uid map: Permission denied).`);
    expect(own).not.toContain("sudo");
  });

  it("names a Bubblewrap too old for the isolation, with what it said", async () => {
    const old = bubblewrap(folder(), "0.6.1", tooOld);
    expect(await linuxTerminalReadiness(() => old)).toBe(
      `Isolated terminals are unavailable on this host: Bubblewrap at ${old} is older than 0.8, which isolated terminals require ` +
      `(bwrap: Unknown option --disable-userns). Install Bubblewrap 0.8 or later. Files, Git and chats keep working.`);
  });

  it("points a recent Bubblewrap that can't start a sandbox at user namespaces", async () => {
    const restricted = bubblewrap(folder(), "0.9.0", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
    expect(await linuxTerminalReadiness(() => restricted, false, open)).toBe(
      `Isolated terminals are unavailable on this host: Bubblewrap at ${restricted} couldn't start an isolated shell ` +
      "(bwrap: setting up uid map: Permission denied). Check that this account may create user namespaces, and that " +
      "/usr/bin/python3, /usr/bin/script and /bin/bash are installed. Files, Git and chats keep working.");
  });

  it("names a configured Bubblewrap that changed since the host verified it", async () => {
    expect(await linuxTerminalReadiness(() => { throw new Error("Changed agent executable"); })).toBe(
      "Isolated terminals are unavailable on this host: the configured Bubblewrap changed since the host verified it. " +
      "Restart the host. Files, Git and chats keep working.");
  });

  it("never fails the host: without a private folder it says so", async () => {
    privateData();
    const file = join(folder(), "file");
    writeFileSync(file, "");
    process.env.ZEROS_DATA_DIR = file;
    expect(await linuxTerminalReadiness(() => "/usr/bin/bwrap")).toBe("Isolated terminals are unavailable on this host: the host couldn't " +
      "create a private folder to check Bubblewrap. Check free space in this profile. Files, Git and chats keep working.");
  });

  it("never rejects when the check's folder can't be prepared, and removes it", async () => {
    const left = privateData();
    failing.write = true;
    onTestFinished(() => { failing.write = false; });
    expect(await linuxTerminalReadiness(() => "/usr/bin/bwrap")).toBe("Isolated terminals are unavailable on this host: the host couldn't " +
      "prepare a private folder to check Bubblewrap. Check free space in this profile. Files, Git and chats keep working.");
    failing.write = false;
    expect(left()).toEqual([]);
  });

  it("never rejects when removing the check's folder fails", async () => {
    const working = bubblewrap(folder(), "0.12.0", passThrough);
    const left = privateData();
    failing.remove = true;
    onTestFinished(() => { failing.remove = false; });
    expect(await linuxTerminalReadiness(() => working)).toBeNull();
    failing.remove = false;
    expect(left()).toEqual([]);
  });

  it("asks Bubblewrap what it offers once and launches the sandbox once, whatever the outcome", async () => {
    const old = join(folder(), "bwrap");
    writeFileSync(old, `#!/bin/sh\necho "$1" >> "$0.count"\n${tooOld}\n`, { mode: 0o755 });
    await linuxTerminalReadiness(() => old);
    expect(readFileSync(`${old}.count`, "utf8")).toBe("--help\n--unshare-user\n");
  });

  it.skipIf(!userNamespaceFilter())("passes the namespace filter on descriptor 3 when Bubblewrap lacks --disable-userns", async () => {
    const dir = folder();
    const stock = bubblewrap(dir, "0.6.1", `[ "$1" = --help ] && { printf '    --seccomp FD   Load and use seccomp rules from FD\\n'; exit 0; }
cat <&3 > "$0.filter"`);
    expect(await linuxTerminalReadiness(() => stock, false, open)).toBe(
      `Isolated terminals are unavailable on this host: Bubblewrap at ${stock} couldn't start an isolated shell. Check that this account may create ` +
      "user namespaces, and that /usr/bin/python3, /usr/bin/script and /bin/bash are installed. Files, Git and chats keep working.");
    const args = readFileSync(`${stock}.args`, "utf8").split("\n");
    const sandbox = args.slice(0, args.indexOf("/usr/bin/python3"));
    expect(sandbox).toEqual(expect.arrayContaining(["--seccomp", "3", "--unshare-net", "--clearenv", "--cap-drop", "ALL"]));
    expect(sandbox).not.toContain("--disable-userns");
    expect(sandbox).not.toContain("--size");
    expect(readFileSync(`${stock}.filter`)).toEqual(userNamespaceFilter());

    const checkout = join(dir, "checkout");
    mkdirSync(checkout);
    writeFileSync(join(checkout, ".git"), "gitdir: private");
    await linuxWorkspaceCommand(stock)(checkout, "true", new AbortController().signal, () => true);
    const commanded = readFileSync(`${stock}.args`, "utf8").split("\n");
    expect(commanded.slice(0, commanded.indexOf("/usr/bin/python3"))).toEqual(sandbox);
  });

  it("launches with exactly the isolation a shell and a command get, in a private folder it removes", async () => {
    const dir = folder();
    const working = bubblewrap(dir, "0.12.0", passThrough);
    const left = privateData();
    expect(await linuxTerminalReadiness(() => working)).toBeNull();
    const probed = readFileSync(`${working}.args`, "utf8").split("\n");
    expect(left()).toEqual([]);

    const checkout = join(dir, "checkout");
    mkdirSync(checkout);
    writeFileSync(join(checkout, ".git"), "gitdir: private");
    await linuxWorkspaceCommand(working)(checkout, "true", new AbortController().signal, () => true);
    const commanded = readFileSync(`${working}.args`, "utf8").split("\n");
    const sandbox = (args: string[]) => args.slice(0, args.indexOf("/usr/bin/python3"));
    expect(sandbox(probed)).toEqual(sandbox(commanded));
    expect(sandbox(probed)).toEqual(expect.arrayContaining(["--disable-userns", "--unshare-net", "--clearenv", "--cap-drop", "ALL"]));
  });

  it("reports a host where the shell's tools are missing inside the sandbox", async () => {
    const empty = bubblewrap(folder(), "0.12.0", `exit 0`);
    expect(await linuxTerminalReadiness(() => empty)).toMatch(/^Isolated terminals are unavailable on this host: Bubblewrap at .* couldn't start an isolated shell\. Check/);
  });
});

// Real builds, from the terminal checks: ZEROS_TEST_BWRAP has --disable-userns; ZEROS_TEST_OLD_BWRAP, such as Ubuntu 22.04's 0.6.1, doesn't.
describe.runIf(linux)("Linux terminal readiness with a real Bubblewrap", () => {
  const working = process.env.ZEROS_TEST_BWRAP;
  const old = process.env.ZEROS_TEST_OLD_BWRAP;
  it.skipIf(!working)("finds a working one ready, and leaves nothing behind", async () => {
    const left = privateData();
    expect(await linuxTerminalReadiness(() => working!)).toBeNull();
    expect(left()).toEqual([]);
  });
  it.skipIf(!old)("finds one without --disable-userns ready, and leaves nothing behind", async () => {
    const left = privateData();
    expect(await linuxTerminalReadiness(() => old!)).toBeNull();
    expect(left()).toEqual([]);
  });
});
