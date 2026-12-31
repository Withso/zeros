import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { shown, closed, badge, window, commands } = vi.hoisted(() => ({
  shown: vi.fn(), closed: vi.fn(), badge: vi.fn(),
  window: { isDestroyed: () => false, webContents: { mainFrame: {} } },
  commands: new Map<string, (args: unknown, event: unknown) => unknown>(),
}));
vi.mock("../notify-user/mac-permission", () => ({ macNotificationPermission: async () => "authorized" }));
vi.mock("electron", () => ({
  app: { getPath: () => process.env.ZEROS_SHARED_SECRETS_DIR, setBadgeCount: badge, isPackaged: true },
  BrowserWindow: { getFocusedWindow: () => null },
  powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" }),
  Notification: class extends EventEmitter { static isSupported() { return true; } show = shown; close = closed; },
  safeStorage: { isEncryptionAvailable: () => true, decryptString: (data: Buffer) => data.toString() },
}));
vi.mock("../ipc/commands/app", () => ({ getAppSetting: () => "" }));
vi.mock("../ipc/router", () => ({ setCommand: (name: string, run: never) => commands.set(name, run) }));
vi.mock("../ipc/events", () => ({ getMainWindow: () => null, emitEvent: vi.fn() }));
vi.mock("../workos-desktop-runtime", () => ({}));
vi.mock("../control-plane-fetch", () => ({}));

vi.mock("../sidecar", () => ({ pushGithubCredentialToEngine: vi.fn() }));
vi.mock("../cloud-account-stream/install", () => ({ accountStreamSessionChanged: vi.fn() }));
vi.mock("../github-app-flow", () => ({
  selectGithubAppConnectionForActiveAccount: vi.fn(async () => {}),
  scheduleGithubAppRefresh: vi.fn(),
  syncGithubAccountConnection: vi.fn(),
}));

let dir: string, file: string;
const installed: { dispose(): void }[] = [];
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  commands.clear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-session-"));
  file = path.join(dir, "secrets.json");
  vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", dir);
});

afterEach(() => {
  for (const service of installed.splice(0)) service.dispose();
  vi.useRealTimers();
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
  const { McpControlClient } = await import("../mcp-control-client");
  const messages: string[] = [];
  installed.push(new McpControlClient({
    session: auth.getValidSessionForMain, current: () => true, onSessionChanged: auth.onMainAuthAccountChanged,
    fetch: vi.fn(), baseUrl: () => "https://fixture.invalid", write: line => { messages.push(JSON.parse(line).type); return true; },
  }));
  const notices = installNotifyUser();
  installed.push(notices);
  installed.push(installDirectTerminals(local));
  installed.push(installDirectReads(local));
  return { auth, notices, messages, changed, retired, terminal, reads };
}

function failReads(code: "EIO" | "EACCES", fail = () => true) {
  const { readFileSync } = fs;
  return vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    if (args[0] === file && fail()) throw Object.assign(new Error(), { code });
    return readFileSync(...args);
  });
}

it("installs the launch services without permission to read the saved sign-in", async () => {
  fs.writeFileSync(file, "{}");
  const read = failReads("EACCES");
  const { auth } = await start();
  expect(auth.tryGetSessionUserForMain()).toBeUndefined();
  read.mockRestore();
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

function save(accountId: string, sessionId = accountId + "-session", accessToken = "fixture") {
  const tokens = { provider: "workos", accessToken, refreshToken: "fixture", expiresAt: Date.now() + 300_000,
    accountId, sessionId, clientKind: "desktop", sub: accountId, name: null, email: "fixture" };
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
  const read = failReads("EIO");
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
    expect(copy.messages).toEqual([]);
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

it("does not tell the engine to cancel agents after one failed read of the same account", async () => {
  save("first");
  const { auth, messages } = await start();
  const read = failReads("EIO");
  expect(auth.tryGetSessionUserForMain()).toBeUndefined();
  read.mockRestore();
  await auth.getValidSessionForMain();
  expect(messages).toEqual([]);
});

it("cannot sustain a recovery loop through deferred session reads", async () => {
  save("first");
  const { auth, changed, messages } = await start();
  let failures = 0;
  let fail = true;
  failReads("EIO", () => {
    if (!fail || failures >= 10) return false;
    fail = false;
    failures++;
    return true;
  });
  auth.onMainAuthSessionChanged(async () => {
    await Promise.resolve();
    fail = true;
    auth.tryGetSessionUserForMain();
    auth.getSessionUserForMain();
  });
  expect(auth.tryGetSessionUserForMain()).toBeUndefined();
  save("second");
  auth.getSessionUserForMain();
  await new Promise(resolve => setImmediate(resolve));
  expect(changed).toHaveBeenCalledOnce();
  expect(messages).toEqual(["host.mcp.accountChanged"]);
});

it.each(["first", "second", null])("keeps shown alerts and the badge only for the same recovered account (%s)", async next => {
  save("first");
  const { auth, notices, messages } = await start();
  const events = await import("../ipc/events");
  vi.spyOn(events, "getMainWindow").mockReturnValue(window as never);
  const sender = window.webContents;
  commands.get("notify_user_badge")!({ count: 3 }, { sender, senderFrame: sender.mainFrame });
  const notice = { chatId: "chat", workspaceName: "Fixture", kind: "finished" as const, about: "turn" };
  notices.remote.show(notice);
  await vi.waitFor(() => expect(shown).toHaveBeenCalledOnce());
  let reads = 0;
  const read = failReads("EIO", () => ++reads !== 2);
  expect(auth.tryGetSessionUserForMain()).toBeUndefined();
  notices.remote.show({ ...notice, chatId: "unconfirmed", about: "other" });
  await new Promise(resolve => setImmediate(resolve));
  expect(shown).toHaveBeenCalledOnce();
  if (next) save(next);
  else fs.unlinkSync(file);
  auth.getSessionUserForMain();
  read.mockRestore();
  auth.getSessionUserForMain();
  expect(reads).toBe(2);
  const same = next === "first";
  expect.soft(closed).toHaveBeenCalledTimes(same ? 0 : 1);
  expect.soft(badge).toHaveBeenLastCalledWith(same ? 3 : 0);
  expect(messages).toEqual(same ? [] : ["host.mcp.accountChanged"]);
});

it("shares one backing-off startup retry and delivers the first identity without rereading", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  save("owner");
  let attempts = 0;
  const delays = [1, 2, 4, 8, 16, 32, 60, 60];
  failReads("EIO", () => ++attempts <= delays.length);
  const { auth, messages } = await start();
  expect(attempts).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  const bound = vi.fn();
  const off = auth.onMainAuthIdentityChanged(bound);
  for (const [index, seconds] of delays.entries()) {
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(seconds * 1_000 - 1);
    expect(attempts).toBe(index + 1);
    vi.advanceTimersByTime(1);
    expect(attempts).toBe(index + 2);
  }
  expect(bound.mock.calls[0]?.[0]).toEqual({ accountId: "owner", sessionId: "owner-session" });
  expect(messages).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  off();
});

it("stops the startup retry when the services are disposed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  failReads("EIO");
  await start();
  expect(vi.getTimerCount()).toBe(1);
  for (const service of installed.splice(0)) service.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("resets session-bound sockets without announcing a different person on same-account recovery", async () => {
  save("first");
  const { auth, changed, messages, terminal, reads } = await start();
  const read = failReads("EIO");
  expect(auth.tryGetSessionUserForMain()).toBeUndefined();
  read.mockRestore();
  save("first", "replacement");
  auth.listSignedInAccountsForMain();
  expect(terminal).toHaveBeenCalledOnce();
  expect(reads).toHaveBeenCalledTimes(2);
  expect(messages).toEqual([]);
  expect(changed).toHaveBeenCalledOnce();
});

it("withholds new alerts after a failed focus read until the account is confirmed again", async () => {
  save("first");
  const { auth, notices, messages } = await start();
  const notice = { chatId: "chat", workspaceName: "Fixture", kind: "finished" as const, about: "turn" };
  const read = failReads("EIO");
  await expect(auth.getValidSessionForMain()).rejects.toThrow(/unreadable/);
  notices.remote.show(notice);
  await new Promise(resolve => setImmediate(resolve));
  expect(shown).not.toHaveBeenCalled();
  read.mockRestore();
  await auth.getValidSessionForMain();
  notices.remote.show(notice);
  await new Promise(resolve => setImmediate(resolve));
  expect(shown).toHaveBeenCalledOnce();
  expect(messages).toEqual([]);
});

it.each([null, "owner"])("wakes only the window on a recovery of the same identity (%s), without starting a timer", async owner => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  if (owner) save(owner);
  const { auth, changed, messages, terminal, reads } = await start();
  const { emitEvent } = await import("../ipc/events");
  const read = failReads("EIO");
  expect(auth.authGetSessionUser({ distinguishUnreadable: true }, {} as never)).toBe("unreadable");
  expect(vi.getTimerCount()).toBe(0);
  expect(emitEvent).not.toHaveBeenCalled();
  read.mockRestore();
  await auth.getValidSessionForMain();
  auth.getSessionUserForMain();
  expect(emitEvent).toHaveBeenCalledExactlyOnceWith("auth-store-changed", {});
  expect(changed).not.toHaveBeenCalled();
  expect(messages).toEqual([]);
  expect(terminal).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
});

it.each(["cold start", "replacement session"])("resumes GitHub, security and the account stream once after a failed read (%s)", async scenario => {
  save("owner");
  const cold = scenario === "cold start";
  const failure = cold ? failReads("EIO") : undefined;
  const { auth, messages } = await start();
  const { installAuthSessionSync } = await import("../auth-session-sync");
  const github = await import("../github-app-flow");
  const { pushGithubCredentialToEngine } = await import("../sidecar");
  const { accountStreamSessionChanged } = await import("../cloud-account-stream/install");
  const revalidate = vi.fn();
  installed.push({ dispose: installAuthSessionSync({ sessionChanged: vi.fn() }, { revalidate }) });
  const read = failure ?? failReads("EIO");
  expect(auth.tryGetSessionUserForMain()).toBeUndefined();
  read.mockRestore();
  if (!cold) save("owner", "replacement");
  auth.getSessionUserForMain();
  auth.getSessionUserForMain();
  await new Promise(resolve => setImmediate(resolve));
  expect(accountStreamSessionChanged).toHaveBeenCalledOnce();
  expect(revalidate).toHaveBeenCalledExactlyOnceWith("session_changed", true);
  expect(github.selectGithubAppConnectionForActiveAccount).toHaveBeenCalledOnce();
  expect(pushGithubCredentialToEngine).toHaveBeenCalledTimes(2);
  expect(github.scheduleGithubAppRefresh).toHaveBeenCalledOnce();
  expect(github.syncGithubAccountConnection).toHaveBeenCalledOnce();
  expect(messages).toEqual([]);
});

it.each(["repair", "token refresh", "switch", "sign-out"])("syncs the window and GitHub once after a sibling %s", async change => {
  save("owner");
  const { auth, changed, messages } = await start();
  const { handleSharedAuthChange, installAuthSessionSync } = await import("../auth-session-sync");
  const { emitEvent } = await import("../ipc/events");
  const { pushGithubCredentialToEngine } = await import("../sidecar");
  const { scheduleGithubAppRefresh } = await import("../github-app-flow");
  installed.push({ dispose: installAuthSessionSync({ sessionChanged: vi.fn() }, { revalidate: vi.fn() }) });
  if (change === "repair") {
    const read = failReads("EIO");
    expect(auth.tryGetSessionUserForMain()).toBeUndefined();
    read.mockRestore();
  }
  if (change === "sign-out") fs.unlinkSync(file);
  else if (change === "switch") save("other");
  else save("owner", "owner-session", "rotated");

  handleSharedAuthChange();
  await new Promise(resolve => setImmediate(resolve));

  const switched = change === "switch" || change === "sign-out";
  expect(vi.mocked(emitEvent).mock.calls.filter(([name]) => name === "auth-store-changed")).toHaveLength(1);
  expect(changed).toHaveBeenCalledTimes(switched ? 1 : 0);
  expect(messages).toEqual(switched ? ["host.mcp.accountChanged"] : []);
  // Session changes withdraw the old credential before pushing the new one.
  expect.soft(pushGithubCredentialToEngine).toHaveBeenCalledTimes(switched ? 2 : 1);
  expect(scheduleGithubAppRefresh).toHaveBeenCalledOnce();
});
