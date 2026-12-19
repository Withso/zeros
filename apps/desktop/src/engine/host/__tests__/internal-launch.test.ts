import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { runInternalHost } from "../internal-launch";
import { runHostCli } from "../cli";
import { hostProfileLayout } from "../profile";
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
    expect(lines.pop()).toBe("Another Zeros host is using this profile. Retrying later.");
  } finally { running.release(); }
  expect(await unattended("--stored-unlock")).toBe(0);
  expect(ids).toHaveLength(1);

  // A key the profile refuses is removed and reported as permanent.
  writeFileSync(join(path, HOST_UNLOCK_FILE), JSON.stringify({
    ...JSON.parse(readFileSync(join(path, HOST_UNLOCK_FILE), "utf8")), key: randomBytes(32).toString("hex"),
  }), { mode: 0o600 });
  expect(await unattended("--stored-unlock")).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(existsSync(join(path, HOST_UNLOCK_FILE))).toBe(false);
  expect(ids).toHaveLength(1);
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
