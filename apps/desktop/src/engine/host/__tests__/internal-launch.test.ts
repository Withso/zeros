import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { expect, it, onTestFinished, vi } from "vitest";
import { runInternalHost } from "../internal-launch";
import { runHostCli } from "../cli";
import { hostLedgerMarkerFile, hostProfileLayout } from "../profile";
import { acquireHostProfileLock } from "../profile-lock";
import { SERVICE_EXIT } from "../service-exit";
import { manageUnlockKey } from "../unlock-cli";
import { HOST_UNLOCK_FILE, type HostUnlockStoreDeps } from "../unlock-store";

it.skipIf(process.platform === "win32")("only resumes a provisioned host with the original unlock phrase", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host");
  const secret = randomUUID();
  const lines: string[] = [];
  const ids: string[] = [];
  const out = (line: string) => lines.push(line);
  const io = { out, err: out };
  const args = ["--profile", path];
  const invoke = (action: string, phrase: string = secret) => runInternalHost([action, ...args], {
    io, secret: async () => phrase, onReady: ({ hostId }) => ids.push(hostId),
    untilStopped: async () => {
      expect(await runHostCli(["status", "--json", ...args], { io })).toBe(0);
    },
  });
  expect(await invoke("start")).toBe(1);
  expect(existsSync(path)).toBe(false);
  expect(await invoke("init", "short")).toBe(1);
  expect(existsSync(path)).toBe(false);
  expect(await invoke("init")).toBe(0);
  expect(await invoke("init")).toBe(1);
  expect(await invoke("start", randomUUID())).toBe(1);
  expect(ids).toHaveLength(0);
  expect(await invoke("start")).toBe(0);
  expect(await invoke("start")).toBe(0);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toEqual(ids[0]);
  expect(lines.join(" ")).not.toContain(secret);
});

it.skipIf(process.platform === "win32")("starts unattended from the stored unlock key, never asking for the phrase", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host"), phrase = randomUUID();
  // A Linux machine without systemd-creds: the key goes to the user-only file.
  const store: HostUnlockStoreDeps = { platform: "linux", exists: () => false };
  const lines: string[] = [], ids: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", path], { io, secret: async () => phrase })).toBe(0);
  const unattended = (...flags: string[]) => runInternalHost(["start", "--profile", path, ...flags], {
    io, unlockStore: store, onReady: ({ hostId }) => ids.push(hostId), untilStopped: async () => {},
    secret: async () => { throw new Error("asked for the phrase"); },
  });

  for (const flags of [["--stored-unlock", "--stored-unlock"], ["--stored-unlock", "--json"], ["--terminal", "--terminal"]])
    expect(await unattended(...flags)).toBe(SERVICE_EXIT.usage);
  // Nothing stored: a permanent refusal, which a service manager does not restart.
  expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(lines.pop()).toMatch(/No unlock key is stored/);
  expect(ids).toHaveLength(0);

  expect(await manageUnlockKey(["store", "--profile", path], { io, secret: async () => phrase, store })).toBe(0);
  // Another process holding the profile lets go of it again: retried later, not given up.
  const running = acquireHostProfileLock(hostProfileLayout(path));
  try {
    expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.retryLater);
    expect(lines.pop()).toMatch(/^Another Zeros host \(process \d+\) is already running/);
  } finally { running.release(); }

  // A database that cannot answer yet, as at boot, or a damaged sealed record, never costs the stored key.
  const sealedRead = (reply: () => unknown) => {
    const prepare = Database.prototype.prepare;
    return vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      return sql.includes("FROM host_sealed_keys") ? reply() as Database.Statement : prepare.call(this, sql);
    });
  };
  let read = sealedRead(() => { throw new Database.SqliteError("database is locked", "SQLITE_BUSY"); });
  try { expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.retryLater); } finally { read.mockRestore(); }
  expect(existsSync(join(path, HOST_UNLOCK_FILE))).toBe(true);
  read = sealedRead(() => ({ pluck: () => ({ get: () => Buffer.alloc(12) }) }));
  try { expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.needsAttention); } finally { read.mockRestore(); }
  expect(existsSync(join(path, HOST_UNLOCK_FILE))).toBe(true);
  expect(ids).toHaveLength(0);

  expect(await unattended("--stored-unlock")).toBe(0);
  expect(ids).toHaveLength(1);

  // A key the profile refuses is removed and reported as permanent.
  writeFileSync(join(path, HOST_UNLOCK_FILE), JSON.stringify({
    ...JSON.parse(readFileSync(join(path, HOST_UNLOCK_FILE), "utf8")), key: randomBytes(32).toString("hex"),
  }), { mode: 0o600 });
  expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(existsSync(join(path, HOST_UNLOCK_FILE))).toBe(false);
  expect(ids).toHaveLength(1);

  // A profile folder that is not there may be a disk not mounted yet; one the checks refuse needs the owner.
  renameSync(path, path + ".away");
  expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.retryLater);
  renameSync(path + ".away", path);
  rmSync(hostLedgerMarkerFile(hostProfileLayout(path)));
  expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.needsAttention);
  expect(lines.join(" ")).not.toContain(phrase);
});

// A Windows 8.3 short name resolves the same way as this link: the refusal names the path to use.
it("names the real path when a profile is given by another name", async () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "alias"), "junction");
  const given = join(dir, "alias", "host"), real = join(dir, "real", "host");
  const errors: string[] = [];
  const io = { out: () => {}, err: (line: string) => errors.push(line) };
  expect(await runInternalHost(["init", "--profile", given], { io, secret: async () => randomUUID() })).toBe(1);
  expect(errors).toEqual([`The host profile path ${given} must be given by its real path: use ${real}.`]);
  expect(existsSync(real)).toBe(false);
});

it.skipIf(process.platform === "win32")("doesn't start a host package without its agent process supervisor, and asks for nothing", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host"), phrase = randomUUID();
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", path], { io, secret: async () => phrase })).toBe(0);
  // As a package would run: the supervisor is looked for beside the engine, where this checkout has none.
  vi.stubGlobal("__ZEROS_HOST_PACKAGE__", true);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  lines.length = 0;
  const ready = vi.fn();
  expect(await runInternalHost(["start", "--profile", path], {
    io, onReady: ready, untilStopped: async () => {}, secret: async () => { throw new Error("asked for the phrase"); },
  })).toBe(1);
  expect(lines).toEqual(["This host package has no agent process supervisor, so it can't run agents. Install the host package again."]);
  expect(ready).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("tells the owner at start why Linux terminals can't run, keeps serving, and stops once Bubblewrap is fixed", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host"), phrase = randomUUID(), bwrap = join(dir, "bwrap");
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", path], { io, secret: async () => phrase })).toBe(0);
  const install = (version: string, body: string) => writeFileSync(bwrap,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "bubblewrap ${version}"; exit 0; fi\n${body}\n`, { mode: 0o755 });
  const tooOld = "Isolated terminals are unavailable on this host: Bubblewrap 0.6.1";
  const start = (untilStopped: () => Promise<void>) => runInternalHost(["start", "--profile", path, "--terminal"], {
    io, bubblewrap: bwrap, secret: async () => phrase, untilStopped,
  });

  // Ubuntu 22.04's Bubblewrap: the host still serves files, Git and chats, and says what to fix.
  install("0.6.1", 'echo "bwrap: Unknown option --disable-userns" >&2; exit 1');
  const ready = vi.fn();
  expect(await start(async () => {
    ready();
    await vi.waitFor(() => expect(lines.some(line => line.startsWith(tooOld))).toBe(true), { timeout: 10_000 });
  })).toBe(0);
  expect(ready).toHaveBeenCalled();
  expect(lines.filter(line => line.startsWith("Isolated terminals"))).toEqual([expect.stringContaining(`at ${bwrap} is older than 0.8`)]);

  // Restarted after an upgrade: the check passes and says nothing.
  lines.length = 0;
  install("0.12.0", 'while [ $# -gt 0 ] && [ "$1" != /usr/bin/python3 ]; do shift; done; touch "$0.ran"; exec "$@"');
  expect(await start(async () => {
    await vi.waitFor(() => expect(existsSync(`${bwrap}.ran`)).toBe(true), { timeout: 10_000 });
  })).toBe(0);
  await new Promise(resolve => setImmediate(resolve));
  expect(lines.filter(line => line.startsWith("Isolated terminals"))).toEqual([]);
}, 30_000);
