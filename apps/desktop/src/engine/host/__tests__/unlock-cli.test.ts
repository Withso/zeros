import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { readHostIdentity } from "../host-db";
import { hostProfileLayout } from "../profile";
import { acquireHostProfileLock } from "../profile-lock";
import { runInternalHost } from "../internal-launch";
import { isPermanentServiceExit, SERVICE_EXIT } from "../service-exit";
import { openHostProfile } from "../start";
import { manageUnlockKey, storedUnlockFor, UNLOCK_KEY_USAGE, unlockExitCode } from "../unlock-cli";
import { HOST_UNLOCK_FILE, HOST_UNLOCK_PROTECTION, hostUnlockKey, type HostUnlockStoreDeps } from "../unlock-store";

// A Linux machine without systemd-creds: the key goes to the user-only file. Windows keeps no POSIX file
// modes, so there the key is stored as a Windows host stores it, with a stand-in for DPAPI and the access-list check.
const onWindows = process.platform === "win32";
const store: HostUnlockStoreDeps = onWindows
  ? { platform: "win32", dpapi: (_method, data) => Buffer.from(data.map(byte => byte ^ 0x5a)), windowsStorage: () => {} }
  : { platform: "linux", exists: () => false };
const storage = onWindows ? "dpapi" : "user-file";

it.skipIf(process.platform === "win32")("stores, reports and removes the unlock key, and drops one the profile refuses", async () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "zu-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "host"), phrase: string = randomUUID();
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", root], { io, secret: async () => phrase })).toBe(0);
  const run = (args: string[], typed = phrase) => manageUnlockKey(args, { io, secret: async () => typed, store });

  expect(await run(["store", "--profile"])).toBe(2);
  expect(lines.pop()).toBe(UNLOCK_KEY_USAGE);
  expect(await run(["status", "--profile", root])).toBe(0);
  expect(lines.pop()).toBe("No unlock key is stored for this profile.");
  expect(await run(["store", "--profile", root], "not this profile's phrase")).toBe(1);
  expect(lines.pop()).toBe("That is not this profile's unlock phrase.");
  expect(existsSync(join(root, HOST_UNLOCK_FILE))).toBe(false);
  expect(await run(["store", "--profile", root])).toBe(0);
  expect(lines.pop()).toBe("Stored the unlock key: user-file. " + HOST_UNLOCK_PROTECTION["user-file"]);
  const fd = openSync(join(root, HOST_UNLOCK_FILE), "r");
  try { expect(fstatSync(fd).mode & 0o777).toBe(0o600); } finally { closeSync(fd); }
  expect(await run(["store", "--profile", root])).toBe(1);
  expect(lines.pop()).toMatch(/already stored/);
  expect(await run(["status", "--profile", root])).toBe(0);
  expect(lines.pop()).toBe("Unlock key stored: user-file. " + HOST_UNLOCK_PROTECTION["user-file"]);

  // Unattended start: the stored key opens the profile without a prompt.
  const profile = openHostProfile({ root });
  try {
    const { profileId } = readHostIdentity(profile.hostDb)!;
    expect(await storedUnlockFor(profile, store)).toEqual({ ok: true, key: hostUnlockKey(phrase, profileId) });
    // A key the profile refuses is reported as permanent and removed, not retried.
    const entry = JSON.parse(readFileSync(join(root, HOST_UNLOCK_FILE), "utf8"));
    writeFileSync(join(root, HOST_UNLOCK_FILE), JSON.stringify({ ...entry, key: randomBytes(32).toString("hex") }), { mode: 0o600 });
    const refused = await storedUnlockFor(profile, store);
    expect(refused).toMatchObject({ ok: false, kind: "permanent", reason: "rejected" });
    if (!refused.ok) expect(unlockExitCode(refused)).toBe(SERVICE_EXIT.unlockUnavailable);
    expect(existsSync(join(root, HOST_UNLOCK_FILE))).toBe(false);
    expect(await storedUnlockFor(profile, store)).toMatchObject({ ok: false, kind: "permanent", reason: "none" });
  } finally { profile.release(); }

  expect(await run(["store", "--profile", root])).toBe(0);
  // Storing and removing hold the profile, so a running host is asked to stop first.
  const running = acquireHostProfileLock(hostProfileLayout(root));
  try {
    expect(await run(["remove", "--profile", root])).toBe(1);
    expect(lines.pop()).toBe("This host is running. Stop it first, then rerun this command.");
  } finally { running.release(); }
  expect(await run(["remove", "--profile", root])).toBe(0);
  expect(lines.pop()).toBe("Removed the stored unlock key. Starting this host needs the phrase again.");
  expect(await run(["remove", "--profile", root])).toBe(0);
  expect(lines.pop()).toBe("No unlock key is stored for this profile.");
  expect(lines.join("\n")).not.toContain(phrase);
});

it("maps permanent and transient refusals to the service exit codes", () => {
  expect(unlockExitCode({ kind: "permanent", reason: "rejected", message: "" })).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(isPermanentServiceExit(SERVICE_EXIT.unlockUnavailable)).toBe(true);
  expect(unlockExitCode({ kind: "transient", reason: "keychain-locked", message: "" })).toBe(SERVICE_EXIT.retryLater);
});

// Each init makes a private Windows profile through PowerShell, which takes several seconds there.
it("offers to store the key once init has made the profile", async () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "zu-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const phrase: string = randomUUID();
  const out: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(line) };
  for (const [name, answer] of [["declined", "n"], ["stored", "y"]] as const) {
    const answers = [phrase, phrase];
    const root = join(dir, name);
    const asked: string[] = [];
    const prompt = async (question: string) => { asked.push(question); return answer; };
    expect(await runInternalHost(["init", "--profile", root], { io, secret: async () => answers.shift()!, prompt, unlockStore: store })).toBe(0);
    expect(asked).toEqual(["Store the unlock key so this host can start without the phrase? [y/N] "]);
    expect(existsSync(join(root, HOST_UNLOCK_FILE))).toBe(answer === "y");
  }
  expect(out.filter(line => line === "Protected host initialized.")).toHaveLength(2);
  expect(out.at(-1)).toBe(`Stored the unlock key: ${storage}. ` + HOST_UNLOCK_PROTECTION[storage]);
  // Without a terminal to ask, init stores nothing and still makes the profile.
  const answers = [phrase, phrase];
  expect(await runInternalHost(["init", "--profile", join(dir, "quiet")], { io, secret: async () => answers.shift()!, unlockStore: store })).toBe(0);
  expect(existsSync(join(dir, "quiet", HOST_UNLOCK_FILE))).toBe(false);
}, onWindows ? 120_000 : undefined);
