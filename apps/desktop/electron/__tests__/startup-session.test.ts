import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => vi.fn());
vi.mock("../notify-user/mac-permission", () => ({ macNotificationPermission: async () => "authorized" }));
vi.mock("electron", () => ({
  app: { getPath: () => process.env.ZEROS_SHARED_SECRETS_DIR, setBadgeCount: vi.fn(), isPackaged: true },
  powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" }),
  Notification: class extends EventEmitter { static isSupported() { return true; } show = shown; close() {} },
  safeStorage: { isEncryptionAvailable: () => true, decryptString: (data: Buffer) => data.toString() },
}));
vi.mock("../ipc/commands/app", () => ({ getAppSetting: () => "" }));
vi.mock("../ipc/router", () => ({ setCommand: vi.fn() }));
vi.mock("../ipc/events", () => ({ getMainWindow: () => null, emitEvent: vi.fn() }));
vi.mock("../workos-desktop-runtime", () => ({}));
vi.mock("../control-plane-fetch", () => ({}));

let dir: string, file: string;
const installed: { dispose(): void }[] = [];
beforeEach(() => {
  vi.resetModules();
  shown.mockClear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-session-"));
  file = path.join(dir, "secrets.json");
  vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", dir);
});

afterEach(() => {
  for (const service of installed.splice(0)) service.dispose();
  vi.restoreAllMocks();
  vi.doUnmock("../runtime-mode");
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start() {
  const { installNotifyUser } = await import("../notify-user/install");
  const { installDirectTerminals } = await import("../cloud-terminal/install");
  const { installDirectReads } = await import("../cloud-reads/install");
  const local = { device: () => undefined, control: {} as never };
  const auth = await import("../ipc/commands/auth-session");
  const changed = vi.fn(), retired = vi.fn();
  auth.onMainAuthSessionChanged(changed);
  auth.onMainAuthSessionRetired(retired);
  const terminal = vi.spyOn((await import("../cloud-terminal/direct")).DirectTerminals.prototype, "reset");
  const reads = vi.spyOn((await import("../cloud-reads/direct")).DirectReads.prototype, "reset");
  const notices = installNotifyUser();
  installed.push(notices);
  installed.push(installDirectTerminals(local));
  installed.push(installDirectReads(local));
  return { auth, notices, changed, retired, terminal, reads };
}

it.skipIf(process.getuid?.() === 0)("installs the launch services without permission to read the saved sign-in", async () => {
  fs.writeFileSync(file, "{}", { mode: 0 });
  await start();
  fs.chmodSync(file, 0o600);
  expect(fs.readFileSync(file, "utf8")).toBe("{}");
});

it("installs the launch services with a directory in place of the file", async () => {
  fs.mkdirSync(file);
  await start();
  expect(fs.statSync(file).isDirectory()).toBe(true);
});

it("does not wait behind another writer for each read of a damaged file", async () => {
  fs.writeFileSync(file, "{");
  const lock = file + ".lock";
  fs.writeFileSync(lock, "other");
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(lock, future, future);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => { now += 1_000; return "timed-out"; });
  await start();
  expect(wait).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, "utf8")).toBe("{");
  expect(fs.readFileSync(lock, "utf8")).toBe("other");
});

it("leaves a damaged file in a read-only folder untouched", async () => {
  fs.writeFileSync(file, "{");
  const { openSync } = fs;
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[0] === file + ".lock") throw Object.assign(new Error(), { code: "EACCES" });
    return openSync(...args);
  });
  const { auth, changed, retired } = await start();
  expect(auth.authGetSessionUser({ distinguishUnreadable: true }, {} as never)).toBe("unreadable");
  expect(auth.authGetSessionUser({}, {} as never)).toBeNull();
  expect(changed).not.toHaveBeenCalled();
  expect(retired).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, "utf8")).toBe("{");
});

function save(accountId: string) {
  const tokens = { provider: "workos", accessToken: "fixture", refreshToken: "fixture", expiresAt: Date.now() + 300_000,
    accountId, sessionId: accountId + "-session", clientKind: "desktop", sub: accountId, name: null, email: "fixture" };
  fs.writeFileSync(file, JSON.stringify({ "auth-session:tokens": Buffer.from(JSON.stringify(tokens)).toString("base64") }));
}

it.each([null, "owner"])("starts with the confirmed account %s and no change event", async owner => {
  if (owner) save(owner);
  const { auth, changed } = await start();
  expect(auth.tryGetSessionUserForMain()).toEqual(owner ? expect.objectContaining({ accountId: owner }) : null);
  expect(changed).not.toHaveBeenCalled();
});

it("skips the account file for account-free Local development", async () => {
  vi.doMock("../runtime-mode", () => ({ IS_LOCAL_DEVELOPMENT: true }));
  fs.writeFileSync(file, "{");
  const { auth } = await start();
  expect(auth.tryGetSessionUserForMain()).toBeNull();
  expect(fs.readFileSync(file, "utf8")).toBe("{");
});

it("recovers two copies after an I/O error on the window and focus reads, without a write or sign-out", async () => {
  save("owner");
  const before = fs.readFileSync(file, "utf8");
  const { readFileSync } = fs;
  const read = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    if (args[0] === file) throw Object.assign(new Error(), { code: "EIO" });
    return readFileSync(...args);
  });
  const first = await start();
  vi.resetModules();
  const second = await start();
  const alert = (subject: string | null) => first.notices.localAgent({
    type: "agent.notice", subject, kind: "finished", workspaceName: "Fixture", chatTitle: "Fixture", chatId: "chat", turnId: "turn",
  });
  first.notices.remote.show({ chatId: "remote", workspaceName: "Fixture", kind: "finished", about: "turn" });
  alert("owner");
  await Promise.resolve();
  expect(shown).not.toHaveBeenCalled();
  expect(first.auth.authGetSessionUser({ distinguishUnreadable: true }, {} as never)).toBe("unreadable");
  expect(first.changed).not.toHaveBeenCalled();
  expect(second.changed).not.toHaveBeenCalled();
  read.mockRestore();
  expect(first.auth.authGetSessionUser({}, {} as never)).toMatchObject({ accountId: "owner" });
  await second.auth.getValidSessionForMain();
  for (const copy of [first, second]) {
    copy.auth.getSessionUserForMain();
    expect(copy.changed).toHaveBeenCalledOnce();
    expect(copy.retired).not.toHaveBeenCalled();
    expect(copy.terminal).toHaveBeenCalledOnce();
    expect(copy.reads).toHaveBeenCalledTimes(2);
  }
  alert("another");
  await Promise.resolve();
  expect(shown).not.toHaveBeenCalled();
  alert("owner");
  await vi.waitFor(() => expect(shown).toHaveBeenCalledOnce());
  expect(fs.readFileSync(file, "utf8")).toBe(before);
});

it("preserves the same session through an outage and releases sockets when a sibling replaces it", async () => {
  save("first");
  const { auth, terminal, reads, retired } = await start();
  for (const [account, resets] of [["first", 0], ["second", 1], ["first", 2]] as const) {
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    expect(auth.tryGetSessionUserForMain()).toBeUndefined();
    fs.rmdirSync(file);
    save(account);
    expect(auth.tryGetSessionUserForMain()?.accountId).toBe(account);
    expect(terminal).toHaveBeenCalledTimes(resets);
    expect(reads).toHaveBeenCalledTimes(2 * resets);
  }
  expect(retired).not.toHaveBeenCalled();
});

it("does not reenter the change listeners if a recovery read fails again", async () => {
  fs.mkdirSync(file);
  const { auth, changed } = await start();
  fs.rmdirSync(file);
  save("owner");
  const { readFileSync } = fs;
  let reads = 0;
  vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    if (args[0] === file && ++reads === 2) throw Object.assign(new Error(), { code: "EIO" });
    return readFileSync(...args);
  });
  auth.getSessionUserForMain();
  expect(changed).toHaveBeenCalledOnce();
  auth.getSessionUserForMain();
  expect(changed).toHaveBeenCalledTimes(2);
});
