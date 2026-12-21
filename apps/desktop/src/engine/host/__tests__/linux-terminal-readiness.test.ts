import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { linuxTerminalReadiness, linuxWorkspaceCommand } from "../linux-workspace-shell";

/** A temporary folder of this test's own for the check, and what it leaves there. */
function privateTemp() {
  const dir = folder();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  onTestFinished(() => { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; });
  return () => readdirSync(dir);
}
const linux = process.platform === "linux" && process.getuid?.() !== 0;

function folder() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zb-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in Bubblewrap: it answers `--version`, records its arguments, then runs `body`. */
function bubblewrap(dir: string, version: string, body: string) {
  const file = join(dir, `bwrap-${version}`);
  writeFileSync(file, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap ${version}"; exit 0; fi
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
    const missing = join(folder(), "bwrap");
    expect(await linuxTerminalReadiness(() => missing)).toBe(
      `Isolated terminals are unavailable on this host: Bubblewrap isn't installed at ${missing}. ` +
      "Install Bubblewrap 0.8 or later there, then restart the host. Files, Git and chats keep working.");
  });

  it("names a Bubblewrap too old for the isolation, with what it said", async () => {
    const old = bubblewrap(folder(), "0.6.1", tooOld);
    expect(await linuxTerminalReadiness(() => old)).toBe(
      `Isolated terminals are unavailable on this host: Bubblewrap 0.6.1 at ${old} is older than 0.8, which isolated terminals require ` +
      `(bwrap: Unknown option --disable-userns). Install Bubblewrap 0.8 or later, then restart the host. Files, Git and chats keep working.`);
  });

  it("points a recent Bubblewrap that can't start a sandbox at user namespaces", async () => {
    const restricted = bubblewrap(folder(), "0.9.0", `echo "bwrap: setting up uid map: Permission denied" >&2; exit 1`);
    expect(await linuxTerminalReadiness(() => restricted)).toBe(
      `Isolated terminals are unavailable on this host: Bubblewrap 0.9.0 at ${restricted} couldn't start an isolated shell ` +
      "(bwrap: setting up uid map: Permission denied). Check that this account may create user namespaces, and that " +
      "/usr/bin/python3, /usr/bin/script and /bin/bash are installed, then restart the host. Files, Git and chats keep working.");
  });

  it("names a configured Bubblewrap that changed since the host verified it", async () => {
    expect(await linuxTerminalReadiness(() => { throw new Error("Changed agent executable"); })).toBe(
      "Isolated terminals are unavailable on this host: the configured Bubblewrap changed since the host verified it. " +
      "Restart the host. Files, Git and chats keep working.");
  });

  it("never fails the host: without a private temporary folder it says so", async () => {
    privateTemp();
    process.env.TMPDIR = join(folder(), "missing");
    expect(await linuxTerminalReadiness(() => "/usr/bin/bwrap")).toBe("Isolated terminals are unavailable on this host: the host couldn't " +
      "create a private temporary folder to check Bubblewrap. Check the temporary folder, then restart the host. Files, Git and chats keep working.");
  });

  it("launches with exactly the isolation a shell and a command get, in a private folder it removes", async () => {
    const dir = folder();
    const working = bubblewrap(dir, "0.12.0", passThrough);
    const left = privateTemp();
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
    expect(await linuxTerminalReadiness(() => empty)).toMatch(/^Isolated terminals are unavailable on this host: Bubblewrap 0\.12\.0 at .* couldn't start an isolated shell\. Check/);
  });
});

// Real builds, from the terminal checks: ZEROS_TEST_BWRAP works; ZEROS_TEST_OLD_BWRAP predates 0.8.
describe.runIf(linux)("Linux terminal readiness with a real Bubblewrap", () => {
  const working = process.env.ZEROS_TEST_BWRAP;
  const old = process.env.ZEROS_TEST_OLD_BWRAP;
  it.skipIf(!working)("finds a working one ready, and leaves nothing behind", async () => {
    const left = privateTemp();
    expect(await linuxTerminalReadiness(() => working!)).toBeNull();
    expect(left()).toEqual([]);
  });
  it.skipIf(!old)("names one older than 0.8 with its own version", async () => {
    expect(await linuxTerminalReadiness(() => old!)).toMatch(
      /^Isolated terminals are unavailable on this host: Bubblewrap 0\.[0-7]\.\d+ at .* is older than 0\.8, which isolated terminals require \(bwrap: Unknown option --disable-userns\)\./);
  });
});
