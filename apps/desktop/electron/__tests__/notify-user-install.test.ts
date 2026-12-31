import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isLocalAgentNotice, type LocalAgentNotice } from "../../shared/notify-user";
import { NOTIFY_USER_KINDS, type NotifyUserEvent } from "@zeros/protocol/notify-user";
import type { LocalCommandApprovalView } from "../local-commands/service";

const h = vi.hoisted(() => ({
  account: "account-a" as string | null,
  settings: new Map<string, string>(),
  notificationSupported: vi.fn(() => true),
  focused: false,
  profile: "installed",
  packaged: false,
  remove: vi.fn(),
  power: null as unknown as EventEmitter,
  permission: vi.fn(async (_request?: boolean): Promise<string> => "authorized"),
  openSettings: vi.fn(),
  badge: vi.fn((_count: number) => true),
  listeners: new Set<() => void>(),
  commands: new Map<string, (args: Record<string, unknown>, event: unknown) => unknown>(),
  open: [] as Array<{ title: string; body?: string; id?: string; groupId?: string; click?: () => void; closed: boolean }>,
  window: null as null | { isDestroyed(): boolean; webContents: { mainFrame: object } },
  localCommands: null as null | { notify(approval: LocalCommandApprovalView): void; machineApprovals(opened: boolean): void },
}));
vi.mock("../local-commands/service", () => ({
  LocalCommandService: class {
    constructor(deps: NonNullable<typeof h.localCommands>) { h.localCommands = deps; }
    start() {}
    stop() {}
    approvals() { return [approval]; }
  },
}));
vi.mock("../control-plane-fetch", () => ({ controlPlaneFetch: vi.fn() }));
vi.mock("../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://fixture.invalid" }));
vi.mock("../ipc/commands/app", () => ({
  getAppSetting: (key: string) => h.settings.get(key) ?? "",
  setAppSetting: (key: string, value: string) => h.settings.set(key, value),
}));
vi.mock("electron", () => ({
  app: { get isPackaged() { return h.packaged; }, setBadgeCount: h.badge, getPath: () => h.profile },
  get powerMonitor() { return h.power; },
  BrowserWindow: { getFocusedWindow: () => h.focused ? h.window : null },
  shell: { openExternal: h.openSettings },
  Notification: class {
    static remove = h.remove;
    static isSupported() { return h.notificationSupported(); }
    private readonly row: typeof h.open[number];
    constructor(options: { title: string }) { this.row = { ...options, closed: false }; h.open.push(this.row); }
    on(_event: "click", listener: () => void) { this.row.click = listener; }
    show() {}
    close() { this.row.closed = true; }
  },
}));
vi.mock("../notify-user/mac-permission", () => ({ macNotificationPermission: h.permission }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn(), getMainWindow: () => h.window, showMainWindow: vi.fn() }));
vi.mock("../ipc/router", () => ({ setCommand: (name: string, run: (args: Record<string, unknown>, event: unknown) => unknown) => { h.commands.set(name, run); } }));
vi.mock("../ipc/commands/auth-session", () => ({
  getSessionUserForMain: vi.fn(() => h.account ? { accountId: h.account, sub: "subject-" + h.account, sessionId: `${h.account}-session` } : null),
  initialMainAuthIdentity: () => getSessionUserForMain(),
  mainAuthUnreadable: () => false,
  onMainAuthIdentityChanged: (listener: (user: unknown) => void) => {
    const sync = () => listener(getSessionUserForMain());
    h.listeners.add(sync);
    return () => h.listeners.delete(sync);
  },
  getValidAccessTokenForMain: vi.fn(),
  onBeforeMainSignOut: () => () => {},
}));

import { getSessionUserForMain } from "../ipc/commands/auth-session";
import { emitEvent } from "../ipc/events";
import { RemoteNotices } from "../remote-hosts/notices";
import { installNotifyUser } from "../notify-user/install";
import { installLocalCommands } from "../local-commands/install";

const approval = { requestId: "0f0e0d0c-0b0a-4908-8706-050403020112", workspaceName: "Fixture workspace", macName: "Fixture Mac" } as LocalCommandApprovalView;

const event = (notificationId: string): NotifyUserEvent => ({
  notificationId, kind: NOTIFY_USER_KINDS[0], createdAt: new Date().toISOString(), title: "Ready for review",
  message: "Done", workspace: { id: "11111111-1111-4111-8111-111111111111", name: "w-1", title: null }, chat: { id: "chat-a", title: "A's private chat" },
});
const sessionChanged = (account: string | null) => { h.account = account; for (const listener of h.listeners) listener(); };
/** The window comes back after the click, as when one was clicked with none open. */
function takeOpen() {
  return invoke("notify_user_take_open");
}

function invoke(name: string, args: Record<string, unknown> = {}) {
  h.window ??= { isDestroyed: () => false, webContents: Object.assign(new EventEmitter(), { mainFrame: {} }) };
  const { webContents } = h.window;
  return h.commands.get(name)?.(args, { sender: webContents, senderFrame: webContents.mainFrame });
}

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  h.packaged = false;
  h.remove.mockClear();
});
afterEach(() => { vi.restoreAllMocks(); });

beforeEach(() => { h.account = "account-a"; h.window = null; h.focused = false; h.settings.clear(); h.notificationSupported.mockClear(); h.permission.mockClear(); h.openSettings.mockClear(); h.badge.mockClear(); h.listeners.clear(); h.commands.clear(); h.open.length = 0; });

it("reports suppression for every kind when a chat is on screen in the focused window", async () => {
  const notify = installNotifyUser();
  h.focused = true;
  invoke("notify_user_view", { chats: ["local:local-chat"] });
  for (const kind of ["approval", "answer", "finished", "failed"]) {
    expect(await invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", chatTitle: "private", kind })).toBe(false);
  }
  expect(h.open).toEqual([]);
  expect(h.notificationSupported).not.toHaveBeenCalled();
  notify.dispose();
});

it.each(["finished", "failed"])("keeps each person's %s alert independent of nearby helper alerts", async kind => {
  vi.useFakeTimers();
  const notify = installNotifyUser();
  const send = (chatId: string, agentStarted?: boolean) =>
    invoke("notify_user_agent", { chatId, workspaceName: "Worktree", kind, agentStarted });
  try {
    await send("first");
    await send("helper", true);
    vi.advanceTimersByTime(2_000);
    await send("second", false);
    await send("another-helper", true);
    await send("third");
    expect(h.open.map(n => n.id)).toEqual(["local:first", "local:helper", "local:second", "local:third"]);
  } finally { notify.dispose(); vi.useRealTimers(); }
});

it("groups simultaneous Local helper finishes after focus checks, leaving the first eligible chat clickable", async () => {
  vi.useFakeTimers();
  const notify = installNotifyUser();
  const send = (chatId: string) => invoke("notify_user_agent", { chatId, workspaceName: "Worktree", kind: "finished", agentStarted: true });
  try {
    h.focused = true;
    invoke("notify_user_view", { chats: ["local:visible"] });
    await Promise.all(["visible", "first", "second"].map(send));
    vi.advanceTimersByTime(2_000);
    await send("third");
    expect(h.open.map(n => n.id)).toEqual(["local:first"]);
    h.window = null;
    h.open[0]!.click!();
    expect(takeOpen()).toEqual({ chatId: "first" });
    vi.advanceTimersByTime(2_000);
    await send("later");
    expect(h.open).toHaveLength(2);
  } finally { notify.dispose(); vi.useRealTimers(); }
});

it("groups followed questions separately from finishes and ordinary approvals, resetting on account switch", async () => {
  const notify = installNotifyUser();
  const ask = (chatId: string) => invoke("notify_user_agent", { chatId, workspaceName: "Worktree", kind: "answer", agentStarted: true, followedQuestion: true });
  try {
    await ask("one");
    await ask("two");
    await invoke("notify_user_agent", { chatId: "personal", workspaceName: "Worktree", kind: "answer", followedQuestion: true });
    await invoke("notify_user_agent", { chatId: "three", workspaceName: "Worktree", kind: "approval" });
    await invoke("notify_user_agent", { chatId: "four", workspaceName: "Worktree", kind: "finished" });
    expect(h.open.map(n => n.id)).toEqual(["local:one", "local:personal", "local:three", "local:four"]);
    sessionChanged("next");
    await ask("five");
    expect(h.open.at(-1)?.id).toBe("local:five");
  } finally { notify.dispose(); }
});

it("names the chat in fixed text and replaces the previous alert's click target by chat key", async () => {
  const notify = installNotifyUser();
  const send = (kind: string, chatTitle?: string) => invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", ...(chatTitle === undefined ? {} : { chatTitle }), kind });
  send("approval", "Fix login");
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  send("finished", "Fix login");
  await vi.waitFor(() => expect(h.open).toHaveLength(2));
  // Untitled chats keep today's text.
  send("finished", "New chat");
  await vi.waitFor(() => expect(h.open).toHaveLength(3));
  send("failed");
  await vi.waitFor(() => expect(h.open).toHaveLength(4));
  expect(h.open).toMatchObject([
    { title: "Zeros · Worktree", body: "Fix login · Needs your approval", id: "local:local-chat", groupId: "local:local-chat", closed: true },
    { title: "Zeros · Worktree", body: "Fix login · Agent finished", id: "local:local-chat", groupId: "local:local-chat", closed: true },
    { title: "Zeros · Worktree", body: "Agent finished", closed: true },
    { title: "Zeros · Worktree", body: "Agent failed", closed: false },
  ]);
  notify.dispose();
});

it("names the cloud chat from the device event and from an attached app", async () => {
  const notify = installNotifyUser();
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020107"));
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  const device = event("0f0e0d0c-0b0a-4908-8706-050403020108");
  invoke("notify_user_attention", { notificationId: device.notificationId, workspaceId: device.workspace.id,
    chatId: "chat-b", workspaceName: "w-1", chatTitle: "Ship docs", kind: "blocked" });
  await vi.waitFor(() => expect(h.open).toHaveLength(2));
  expect(h.open.map(row => row.body)).toEqual(["A's private chat · Ready for review", "Ship docs · Has a question"]);
  notify.dispose();
});

it("defaults on and persists off for automatic, bridge and device notifications across installs", async () => {
  const notify = installNotifyUser();
  expect(h.notificationSupported).not.toHaveBeenCalled();
  expect(invoke("notify_user_enabled")).toBe(true);
  expect(invoke("notify_user_enabled", { enabled: false })).toBe(false);
  notify.dispose();
  h.notificationSupported.mockClear();
  const restarted = installNotifyUser();
  expect(h.notificationSupported).not.toHaveBeenCalled();
  expect(invoke("notify_user_enabled")).toBe(false);
  invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "finished" });
  const device = event("0f0e0d0c-0b0a-4908-8706-050403020103");
  invoke("notify_user_attention", { notificationId: device.notificationId, workspaceId: device.workspace.id,
    chatId: device.chat.id, workspaceName: device.workspace.name, kind: device.kind });
  restarted.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020104"));
  expect(h.open).toEqual([]);
  expect(h.permission).not.toHaveBeenCalled();
  expect(invoke("notify_user_enabled", { enabled: true })).toBe(true);
  expect(h.notificationSupported).not.toHaveBeenCalled();
  invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "approval" });
  await vi.waitFor(() => expect(h.open.map(row => row.title)).toEqual(["Zeros · Worktree"]));
  expect(h.permission).toHaveBeenCalledExactlyOnceWith();
  h.window = null;
  h.open[0]!.click!();
  expect(takeOpen()).toEqual({ chatId: "local-chat" });
  restarted.dispose();
});

it("silences native Run a command banners from both entry points while leaving the approval available", async () => {
  const notify = installNotifyUser();
  const commands = installLocalCommands();
  try {
    invoke("notify_user_enabled", { enabled: false });
    h.localCommands!.notify(approval);
    invoke("local_commands_notify", { requestId: approval.requestId });
    expect(invoke("local_commands_approvals")).toEqual([approval]);
    expect(h.open).toEqual([]);
    invoke("notify_user_enabled", { enabled: true });
    invoke("local_commands_notify", { requestId: approval.requestId });
    expect(h.open.map(alert => alert.title)).toEqual(["Run a command on Fixture Mac?"]);
    invoke("notify_user_enabled", { enabled: false });
    expect(h.open[0]?.closed).toBe(true);
  } finally {
    await commands.dispose();
    notify.dispose();
  }
});

it("passes on that Zeros has something for this person, and that its stream opened", async () => {
  const heard = vi.fn(), commands = installLocalCommands({ approvals: heard });
  try {
    h.localCommands!.machineApprovals(true);
    h.localCommands!.machineApprovals(false);
    expect(heard.mock.calls).toEqual([[true], [false]]);
  } finally { await commands.dispose(); }
});

it("shows only the approval already sent for that turn while a new turn can notify", async () => {
  const notify = installNotifyUser();
  try {
    const turnKey = (id: string) => createHash("sha256").update(id).digest("base64url");
    const earlier = { ...event("0f0e0d0c-0b0a-4908-8706-050403020105"), turnKey: turnKey("turn-a") };
    const later = { ...event("0f0e0d0c-0b0a-4908-8706-050403020106"), turnKey: turnKey("turn-b") };
    const target = { workspaceId: earlier.workspace.id, organizationId: "22222222-2222-4222-8222-222222222222",
      chatId: earlier.chat.id, workspaceName: earlier.workspace.name };
    expect(await invoke("notify_user_agent", { ...target, turnId: "turn-a", kind: "approval" })).toBe(true);
    notify.receiveDevice(earlier);
    // Wait for this arrival to settle before observing a distinct turn.
    await Promise.resolve();
    await Promise.resolve();
    notify.receiveDevice(later);
    await vi.waitFor(() => expect(h.open.map(row => row.body)).toEqual(["Needs your approval", "A's private chat · Ready for review"]));
  } finally {
    notify.dispose();
  }
});

it("reads the denied state without requesting permission and can open System Settings", async () => {
  const notify = installNotifyUser();
  h.permission.mockResolvedValueOnce("denied");
  expect(await invoke("notify_user_permission")).toBe("denied");
  expect(h.permission).toHaveBeenCalledExactlyOnceWith();
  h.permission.mockResolvedValueOnce("denied");
  await invoke("notify_user_open_settings");
  expect(h.openSettings).toHaveBeenCalledExactlyOnceWith("x-apple.systempreferences:com.apple.Notifications-Settings.extension");
  h.permission.mockResolvedValueOnce("denied");
  invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "finished" });
  await Promise.resolve();
  await Promise.resolve();
  expect(h.open).toEqual([]);
  notify.dispose();
});

it("drops an alert while macOS has no answer yet, and never puts the question up for one", async () => {
  const notify = installNotifyUser();
  h.permission.mockResolvedValueOnce("not-determined");
  expect(await invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "finished" })).toBe(false);
  expect(h.open).toEqual([]);
  expect(h.permission).toHaveBeenCalledExactlyOnceWith();
  // Allowed since: the next one shows.
  expect(await invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "finished" })).toBe(true);
  notify.dispose();
});

it("lets macOS ask with the first message somebody sends while they look at Zeros, once in a run, and waits for no answer", async () => {
  const notify = installNotifyUser();
  const asked = () => h.permission.mock.calls.filter(([request]) => request).length;
  h.permission.mockImplementation(request => request ? new Promise<string>(() => {}) : Promise.resolve("not-determined"));
  try {
    invoke("notify_user_ask");
    expect(asked()).toBe(0);
    h.focused = true;
    invoke("notify_user_enabled", { enabled: false });
    invoke("notify_user_ask");
    expect(asked()).toBe(0);
    invoke("notify_user_enabled", { enabled: true });
    expect(await invoke("notify_user_ask")).toBeUndefined();
    invoke("notify_user_ask");
    expect(asked()).toBe(1);
    // The question still stands: an alert neither waits behind it nor asks again.
    expect(await invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "approval" })).toBe(false);
    expect(asked()).toBe(1);
  } finally {
    h.permission.mockImplementation(async () => "authorized");
    notify.dispose();
  }
});

it("asks macOS before it opens System Settings, and opens them without an answer", async () => {
  const notify = installNotifyUser();
  h.permission.mockImplementationOnce(() => new Promise(() => {}));
  const opened = invoke("notify_user_open_settings");
  expect(h.permission).toHaveBeenCalledExactlyOnceWith(true);
  expect(h.openSettings).not.toHaveBeenCalled();
  await opened;
  expect(h.openSettings).toHaveBeenCalledOnce();
  notify.dispose();
});

it("drops an alert if the app switch is turned off during the permission request", async () => {
  const notify = installNotifyUser();
  let authorize!: (permission: string) => void;
  h.permission.mockImplementationOnce(() => new Promise(resolve => { authorize = resolve; }));
  invoke("notify_user_agent", { chatId: "local-chat", workspaceName: "Worktree", kind: "finished" });
  invoke("notify_user_enabled", { enabled: false });
  authorize("authorized");
  await Promise.resolve();
  await Promise.resolve();
  expect(h.open).toEqual([]);
  notify.dispose();
});

const local: LocalAgentNotice = { type: "agent.notice", subject: "subject-account-a", chatId: "chat", workspaceName: "Worktree",
  chatTitle: "Fix login", turnId: "first", kind: "finished" };

it("accepts only bounded Local notices with a known kind and a turn", () => {
  expect(isLocalAgentNotice(local)).toBe(true);
  for (const change of [{ type: "other" }, { kind: "other" }, { chatId: "" }, { turnId: 1 }, { subject: undefined }, { chatTitle: "x".repeat(4097) }])
    expect(isLocalAgentNotice({ ...local, ...change })).toBe(false);
});

it("shows separate closed-window alerts for personal chats finishing together", async () => {
  const notify = installNotifyUser();
  try {
    notify.localAgent(local);
    notify.localAgent({ ...local, chatId: "other", turnId: "two" });
    await new Promise(resolve => setImmediate(resolve));
    expect(h.open.map(n => n.id)).toEqual(["local:chat", "local:other"]);
  } finally { notify.dispose(); }
});

it("groups closed-window helper finishes, keeps the first click and remembers the other turn after reopen", async () => {
  const notify = installNotifyUser();
  try {
    const other = { ...local, chatId: "other", turnId: "two", agentStarted: true } as const;
    notify.localAgent({ ...local, agentStarted: true });
    notify.localAgent(other);
    await new Promise(resolve => setImmediate(resolve));
    expect(h.open.map(n => n.id)).toEqual(["local:chat"]);
    h.open[0]!.click!();
    expect(takeOpen()).toEqual({ chatId: "chat" });
    expect(await invoke("notify_user_agent", other)).toBe(false);
  } finally { notify.dispose(); }
});

it("groups closed-window followed questions without hiding other questions or approvals", async () => {
  const notify = installNotifyUser();
  try {
    for (const chatId of ["one", "two"]) {
      notify.localAgent({ ...local, chatId, kind: "answer", agentStarted: true, followedQuestion: true });
      notify.localAgent({ ...local, chatId: "ask-" + chatId, kind: "answer" });
      notify.localAgent({ ...local, chatId: "approve-" + chatId, kind: "approval" });
    }
    await new Promise(resolve => setImmediate(resolve));
    expect(h.open.map(n => n.id)).toEqual(["local:one", "local:ask-one", "local:approve-one", "local:ask-two", "local:approve-two"]);
  } finally { notify.dispose(); }
});

it("names a closed-window failure once, even if the window reopens during the permission check", async () => {
  const notify = installNotifyUser();
  try {
    const failed = { ...local, kind: "failed" } as const;
    notify.localAgent(failed);
    await invoke("notify_user_agent", failed);
    expect(h.open.map(n => n.body)).toEqual(["Fix login · Agent failed"]);
    h.window = null;
    notify.localAgent(failed);
    await new Promise(resolve => setImmediate(resolve));
    expect(h.open).toHaveLength(1);
  } finally { notify.dispose(); }
});

it("hands a closed-window click back once and shares Local turns in both directions", async () => {
  const notify = installNotifyUser();
  notify.localAgent(local);
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  expect(h.open[0]).toMatchObject({ title: "Zeros · Worktree", body: "Fix login · Agent finished" });
  h.open[0]!.click!();
  expect(takeOpen()).toEqual({ chatId: "chat" });
  expect(takeOpen()).toBeNull();
  expect(await invoke("notify_user_agent", { ...local })).toBe(false);
  const next = { ...local, turnId: "second", kind: "approval" } as const;
  notify.localAgent(next);
  expect(h.permission).toHaveBeenCalledOnce();
  expect(await invoke("notify_user_agent", next)).toBe(true);
  h.window = null;
  notify.localAgent({ ...next, kind: "finished" });
  notify.localAgent({ ...next, chatId: "other", kind: "answer" });
  await vi.waitFor(() => expect(h.open).toHaveLength(3));
  expect(h.open.map(item => item.body)).toEqual(["Fix login · Agent finished", "Fix login · Needs your approval", "Fix login · Has a question"]);
  notify.dispose();
});

it("keeps Local notices private across account changes, permission checks and disabled alerts", async () => {
  const notify = installNotifyUser();
  notify.localAgent(local);
  sessionChanged("account-b");
  notify.localAgent(local);
  sessionChanged(null);
  notify.localAgent(local);
  sessionChanged("account-a");
  invoke("notify_user_enabled", { enabled: false });
  h.window = null;
  notify.localAgent(local);
  expect(h.permission).toHaveBeenCalledOnce();
  invoke("notify_user_enabled", { enabled: true });
  h.window = null;
  h.permission.mockResolvedValueOnce("denied");
  notify.localAgent(local);
  await new Promise(resolve => setImmediate(resolve));
  expect(h.permission).toHaveBeenCalledTimes(2);
  expect(h.open).toEqual([]);
  notify.dispose();
});

it("keeps a same-account click for the window that comes back", async () => {
  const notify = installNotifyUser();
  const incoming = event("0f0e0d0c-0b0a-4908-8706-050403020101");
  incoming.workspace.title = "Workspace title";
  notify.receiveDevice(incoming);
  await vi.waitFor(() => expect(h.open.map(row => row.title)).toEqual(["Zeros · Workspace title"]));
  h.open[0]!.click!();
  sessionChanged("account-a");
  expect(takeOpen()).toEqual({ workspaceId: "11111111-1111-4111-8111-111111111111", chatId: "chat-a" });
  notify.dispose();
});

it("retires one account's notifications and pending open before the next account signs in", async () => {
  const notify = installNotifyUser();
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020100"));
  await vi.waitFor(() => expect(h.open.map(row => row.title)).toEqual(["Zeros · Untitled"]));
  h.open[0]!.click!();

  sessionChanged("account-a"); // A token refresh is not an account change.
  expect(h.open[0]!.closed).toBe(false);

  sessionChanged(null);
  sessionChanged("account-b");
  expect(h.open[0]!.closed).toBe(true);
  expect(takeOpen()).toBeNull();
  notify.dispose();
});

it("shows the Dock badge count while agent notifications are on, and clears it for another account", () => {
  const notify = installNotifyUser();
  expect(invoke("notify_user_badge", { count: 2 })).toBe(true);
  expect(h.badge).toHaveBeenLastCalledWith(2);
  invoke("notify_user_enabled", { enabled: false });
  expect(h.badge).toHaveBeenLastCalledWith(0);
  invoke("notify_user_badge", { count: 3 });
  expect(h.badge).toHaveBeenLastCalledWith(0);
  invoke("notify_user_enabled", { enabled: true });
  expect(h.badge).toHaveBeenLastCalledWith(3);
  for (const count of [-1, 1.5, "2", undefined]) expect(() => invoke("notify_user_badge", { count })).toThrow();
  sessionChanged("account-b");
  expect(h.badge).toHaveBeenLastCalledWith(0);
  invoke("notify_user_badge", { count: 1 });
  notify.dispose();
  expect(h.badge).toHaveBeenLastCalledWith(0);
});

it("shows a remote alert without the chat's title, keeps it to its account, and closes exactly what is asked", async () => {
  const notify = installNotifyUser(), host = "11111111-1111-4111-8111-111111111111";
  const chat = (workspace: string, id: string) => `remote:${host}:${workspace}:${id}`;
  const one = "22222222-2222-4222-8222-222222222222", two = "33333333-3333-4333-8333-333333333333";
  const show = (chatId: string, about: string) => notify.remote.show({ chatId, workspaceName: "Checkout page", kind: "approval", about });
  show(chat(one, "a"), "r1");
  show(chat(two, "b"), "r2");
  await vi.waitFor(() => expect(h.open).toHaveLength(2));
  expect(h.open[0]).toMatchObject({ title: "Zeros · Checkout page", body: "Needs your approval" });
  show(chat(one, "a"), "r1");
  await Promise.resolve();
  expect(h.open).toHaveLength(2);
  h.open[0]!.click?.();
  notify.remote.close(`remote:${host}:${one}:`);
  expect(h.open.map(row => row.closed)).toEqual([true, false]);
  expect(takeOpen()).toBeNull();
  h.window = null;
  h.open[1]!.click?.();
  expect(takeOpen()).toEqual({ chatId: chat(two, "b") });
  h.focused = true;
  invoke("notify_user_view", { chats: [`local:${chat(one, "a")}`] });
  show(chat(one, "a"), "r3");
  await Promise.resolve();
  expect(h.open).toHaveLength(2);
  sessionChanged("account-b");
  expect(h.open.every(row => row.closed)).toBe(true);
  notify.dispose();
});

it("shows no remote alert whose request ended while macOS was asked for permission", async () => {
  const notify = installNotifyUser();
  let allow!: (value: string) => void;
  h.permission.mockImplementationOnce(() => new Promise(resolve => { allow = resolve; }));
  notify.remote.show({ chatId: "remote:a:b:c", workspaceName: "W", kind: "approval", about: "r1" });
  notify.remote.close("remote:a:b:");
  allow("authorized");
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(h.open).toEqual([]);
  notify.dispose();
});

it("brings a window whose page is gone back first, and keeps the click for it", async () => {
  const { emitEvent, showMainWindow } = await import("../ipc/events");
  vi.mocked(emitEvent).mockClear();
  vi.mocked(showMainWindow).mockClear();
  const notify = installNotifyUser();
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020102"));
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  h.window = { isDestroyed: () => false, webContents: { mainFrame: {}, isCrashed: () => true } } as typeof h.window;
  h.open[0]!.click!();
  expect(showMainWindow).toHaveBeenCalledOnce();
  expect(emitEvent).not.toHaveBeenCalledWith("notify-user:open", null);
  expect(takeOpen()).toEqual({ workspaceId: "11111111-1111-4111-8111-111111111111", chatId: "chat-a" });
  notify.dispose();
});

it.each([
  ["crashed", "render-process-gone", [{}, { reason: "crashed" }]],
  ["failed to load", "did-fail-load", [{}, -6, "ERR_FILE_NOT_FOUND", "file:///app", true]],
] as const)("has no chat in view once the window's page %s, until the next one says so", async (_what, name, details) => {
  const notify = installNotifyUser(), chatInView = { chats: ["11111111-1111-4111-8111-111111111111/chat-a"] };
  h.focused = true;
  invoke("notify_user_view", chatInView);
  const page = h.window!.webContents as unknown as EventEmitter;
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020111"));
  // A load another one replaced, and a frame inside the page, leave the page where it is.
  page.emit("did-fail-load", {}, -3, "ERR_ABORTED", "file:///app", true);
  page.emit("did-fail-load", {}, -6, "ERR_FAILED", "https://example.test", false);
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020112"));
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(h.open).toEqual([]);
  page.emit(name, ...details);
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020113"));
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  invoke("notify_user_view", chatInView);
  notify.receiveDevice(event("0f0e0d0c-0b0a-4908-8706-050403020114"));
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(h.open).toHaveLength(1);
  notify.dispose();
});

const failedChecks = (extra: Record<string, unknown> = {}) => ({
  type: "pr.checksFailed", commit: "o/r#42@abc", prNumber: 42, checks: ["test (ubuntu-latest)"], workspaces: [{ id: "ws_a", name: "Fix the login" }], ...extra,
});

it("says once for a commit that a check failed, and a click opens the workspace", async () => {
  const notify = installNotifyUser();
  notify.failedChecks(failedChecks());
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  expect(h.open[0]).toMatchObject({ title: "Zeros · Fix the login", body: "Check failed on #42: test (ubuntu-latest)", closed: false });
  notify.failedChecks(failedChecks());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.open).toHaveLength(1);
  notify.failedChecks(failedChecks({ commit: "o/r#42@def", checks: ["test", "lint", "e2e"] }));
  await vi.waitFor(() => expect(h.open).toHaveLength(2));
  expect(h.open.map(row => [row.body, row.closed])).toEqual([["Check failed on #42: test (ubuntu-latest)", true], ["3 checks failed on #42", false]]);
  h.open[1]!.click?.();
  expect(takeOpen()).toEqual({ localWorkspaceId: "ws_a" });
  notify.dispose();
});

it("says that Auto-fix paused also when the same commit's failure was already said, and a click opens the workspace", async () => {
  const notify = installNotifyUser();
  notify.failedChecks(failedChecks());
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  notify.failedChecks(failedChecks({ paused: true }));
  await vi.waitFor(() => expect(h.open).toHaveLength(2));
  expect(h.open[1]).toMatchObject({ title: "Zeros · Fix the login", body: "Auto-fix paused on #42" });
  h.open[1]!.click?.();
  expect(takeOpen()).toEqual({ localWorkspaceId: "ws_a" });
  notify.dispose();
});

it("stays quiet about failed checks while the focused window shows any workspace with that pull request", async () => {
  const notify = installNotifyUser();
  const two = failedChecks({ workspaces: [{ id: "ws_a", name: "A" }, { id: "ws_b", name: "B" }] });
  invoke("notify_user_view", { chats: ["workspace:ws_b", "local:chat"] });
  h.focused = true;
  notify.failedChecks(two);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.open).toEqual([]);
  // In the background, or on another workspace, the same screen doesn't show it to anyone.
  h.focused = false;
  notify.failedChecks(two);
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  h.focused = true;
  invoke("notify_user_view", { chats: ["workspace:ws_c"] });
  notify.failedChecks(failedChecks({ commit: "o/r#42@def" }));
  await vi.waitFor(() => expect(h.open).toHaveLength(2));
  notify.dispose();
});

it("keeps failed checks under the Agent notifications setting and ignores a malformed message", async () => {
  const notify = installNotifyUser();
  for (const wrong of [null, {}, failedChecks({ checks: [] }), failedChecks({ workspaces: [] }), failedChecks({ prNumber: "42" }), failedChecks({ workspaces: [{ id: 1, name: "A" }] })])
    notify.failedChecks(wrong);
  invoke("notify_user_enabled", { enabled: false });
  notify.failedChecks(failedChecks());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(h.open).toEqual([]);
  notify.dispose();
});

it("shows a check's name as one plain line of bounded length", async () => {
  const notify = installNotifyUser();
  notify.failedChecks(failedChecks({ checks: [`build\n\u202Etxt.exe ${"x".repeat(200)}`] }));
  await vi.waitFor(() => expect(h.open).toHaveLength(1));
  const body = h.open[0]!.body!;
  expect(body.startsWith("Check failed on #42: build txt.exe xxx")).toBe(true);
  expect(body.endsWith("…")).toBe(true);
  expect([...body].length).toBeLessThanOrEqual("Check failed on #42: ".length + 80);
  notify.dispose();
});

it("uses the general interruption sentence only for a remote interruption", async () => {
  const notify = installNotifyUser();
  notify.remote.show({ chatId: "remote:a:b:c", workspaceName: "Project", kind: "interrupted", about: "turn" });
  await vi.waitFor(() => expect(h.open[0]?.body).toBe("This reply stopped before it finished."));
  notify.dispose();
});

it("preserves delivered alerts outside macOS", async () => {
  vi.useFakeTimers();
  const notify = installNotifyUser();
  try {
    await invoke("notify_user_agent", { chatId: "a", workspaceName: "W", kind: "finished" });
    h.focused = true;
    invoke("notify_user_view", { chats: ["local:a"] });
    vi.advanceTimersByTime(1000);
    expect(h.open[0]).toMatchObject({ id: "local:a", closed: false });
    expect(h.remove).not.toHaveBeenCalled();
  } finally { notify.dispose(); vi.useRealTimers(); }
});

it("keeps a second remote chat whose name starts with the settled chat's full name", async () => {
  const notify = installNotifyUser();
  try {
    const chat = "remote:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:a";
    for (const chatId of [chat, chat + "b"]) notify.remote.show({ chatId, workspaceName: "W", kind: "answer", about: "request" });
    await vi.waitFor(() => expect(h.open).toHaveLength(2));
    h.window = null;
    h.open[1]!.click!();
    notify.remote.close(chat);
    expect(h.open.map(n => n.closed)).toEqual([true, false]);
    expect(takeOpen()).toEqual({ chatId: chat + "b" });
  } finally { notify.dispose(); }
});

describe("Mac alerts for seen chats", () => {
  const send = (chatId: string) => invoke("notify_user_agent", { chatId, workspaceName: "W", kind: "answer" });
  const view = (...chats: string[]) => invoke("notify_user_view", { chats, accountId: h.account });
  const makeWindow = () => Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    webContents: Object.assign(new EventEmitter(), { mainFrame: {}, isCrashed: () => false }),
  });
  let win: ReturnType<typeof makeWindow>;
  let notify: ReturnType<typeof installNotifyUser>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    h.profile = "installed";
    h.power = Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" });
    h.window = win = makeWindow();
    notify = installNotifyUser();
  });
  afterEach(() => { notify.dispose(); vi.useRealTimers(); });

  it("suppresses while loading but waits for half a second of readable content", async () => {
    await send("a");
    h.focused = true;
    const report = (ready: string[]) => invoke("notify_user_view", { chats: ["local:a"], ready, accountId: h.account });
    report([]);
    expect(await send("a")).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(h.open[0]!.closed).toBe(false);
    report(["local:a"]);
    vi.advanceTimersByTime(499);
    report([]);
    report(["local:a"]);
    vi.advanceTimersByTime(499);
    expect(h.open[0]!.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(h.open[0]!.closed).toBe(true);
  });

  it.each(["account-b", null])("still suppresses the front chat when the shared account becomes %s", async account => {
    h.account = account;
    h.focused = true;
    invoke("notify_user_view", { chats: ["local:a"], accountId: "account-b" });
    expect(await send("a")).toBe(false);
    vi.advanceTimersByTime(500);
    expect(h.remove).toHaveBeenCalledTimes(account ? 1 : 0);
  });

  it("keeps every alert when the shared account reads empty, even for the last known account", async () => {
    await send("a");
    await send("b");
    h.focused = true;
    h.account = null;
    invoke("notify_user_view", { chats: ["local:a"], accountId: "account-a" });
    vi.advanceTimersByTime(500);
    expect(h.open.map(n => n.closed)).toEqual([false, false]);
    expect(await send("a")).toBe(false);
    expect(h.remove).not.toHaveBeenCalled();
    h.account = "account-a";
    view("local:a");
    vi.advanceTimersByTime(500);
    expect(h.open.map(n => n.closed)).toEqual([true, false]);
  });

  it("stops the previous chat's timer before a shared account read throws", async () => {
    await send("a");
    await send("b");
    h.focused = true;
    view("local:a");
    vi.advanceTimersByTime(250);
    vi.mocked(getSessionUserForMain).mockImplementationOnce(() => {
      vi.advanceTimersByTime(250);
      throw new Error("Shared login unavailable");
    });
    expect.soft(() => view("local:b")).not.toThrow();
    vi.advanceTimersByTime(500);
    expect(h.open.map(n => n.closed)).toEqual([false, false]);
    expect(await send("b")).toBe(false);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("uses session events alone in the installed app, including a confirmed sign-out", async () => {
    h.packaged = true;
    await send("a");
    await send("b");
    h.focused = true;
    vi.mocked(getSessionUserForMain).mockClear();
    h.account = null;
    invoke("notify_user_view", { chats: ["local:a"], accountId: "account-a" });
    expect(getSessionUserForMain).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(h.open.map(n => n.closed)).toEqual([true, false]);
    sessionChanged(null);
    expect(h.open.map(n => n.closed)).toEqual([true, true]);
  });

  it("keeps a newer remote question and its pending click when an older one settles", async () => {
    const host = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
    const notices = new RemoteNotices(notify.remote);
    const ask = (askId: string) => notices.goOn({ hostId: host, workspaceId, chatId: "a", askId, times: 1 });
    notices.sync(host, { account: "account-a", controllerId: undefined }, "Computer", null, []);
    ask("one");
    await vi.advanceTimersByTimeAsync(0);
    ask("two");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.open.map(n => n.closed)).toEqual([true, false]);
    h.window = null;
    h.open[1]!.click!();
    notices.answered(host, "one");
    expect(h.open[1]!.closed).toBe(false);
    expect(takeOpen()).toEqual({ chatId: "remote:" + host + ":" + workspaceId + ":a" });
    notices.answered(host, "two");
    expect(h.open[1]!.closed).toBe(true);
    notices.clear();
  });

  it("settling one remote request keeps a newer permission check until access ends", async () => {
    const chatId = "remote:host:workspace:a";
    const ask = (about: string) => notify.remote.show({ chatId, workspaceName: "W", kind: "answer", about });
    ask("old");
    await vi.advanceTimersByTimeAsync(0);
    ask("new");
    notify.remote.close(chatId, "old");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.open.map(n => n.closed)).toEqual([true, false]);
    ask("next");
    notify.remote.close("remote:host:workspace:");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.open.map(n => n.closed)).toEqual([true, true]);
  });

  it("counts visible panes independently and leaves the other alert clickable and the Dock unchanged", async () => {
    const cloud = event("0f0e0d0c-0b0a-4908-8706-050403020180");
    const remote = "remote:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:a";
    await send("a");
    await send("ab");
    notify.receiveDevice(cloud);
    notify.remote.show({ chatId: remote, workspaceName: "W", kind: "finished", about: "turn" });
    await vi.advanceTimersByTimeAsync(0);
    view("local:a");
    vi.advanceTimersByTime(800);
    expect(h.open.map(n => n.closed)).toEqual([false, false, false, false]);
    h.focused = true;
    win.emit("focus");
    vi.advanceTimersByTime(250);
    view("local:a", cloud.workspace.id + "/chat-a", "local:" + remote);
    vi.advanceTimersByTime(249);
    expect(h.open.every(n => !n.closed)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(h.open.map(n => n.closed)).toEqual([true, false, false, false]);
    vi.advanceTimersByTime(250);
    expect(h.open.map(n => n.closed)).toEqual([true, false, true, true]);
    expect(h.badge).not.toHaveBeenCalled();
    h.window = null;
    h.open[1]!.click!();
    expect(takeOpen()).toEqual({ chatId: "ab" });
  });

  it.each(["blur", "minimize", "hide", "lock", "sleep", "leave", "reload", "crash"])("starts over after %s", async cause => {
    await send("a");
    h.focused = true;
    view("local:a");
    vi.advanceTimersByTime(499);
    switch (cause) {
      case "lock": h.power.emit("lock-screen"); break;
      case "sleep": h.power.emit("suspend"); break;
      case "leave": view(); break;
      case "reload": win.webContents.emit("did-navigate"); break;
      case "crash": win.webContents.emit("render-process-gone"); break;
      default: win.emit(cause);
    }
    vi.advanceTimersByTime(700);
    switch (cause) {
      case "lock": h.power.emit("unlock-screen"); break;
      case "sleep": h.power.emit("resume"); break;
      case "blur": win.emit("focus"); break;
      case "minimize": win.emit("restore"); break;
      case "hide": win.emit("show"); break;
      default: view("local:a");
    }
    vi.advanceTimersByTime(499);
    expect(h.open[0]!.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(h.open[0]!.closed).toBe(true);
  });

  it("retires a pending permission check, suppresses arrivals in view and keeps a later alert", async () => {
    let allow!: (answer: string) => void;
    h.permission.mockImplementationOnce(() => new Promise(resolve => { allow = resolve; }));
    const waiting = send("a");
    h.focused = true;
    view("local:a");
    vi.advanceTimersByTime(300);
    expect(await send("a")).toBe(false);
    vi.advanceTimersByTime(200);
    view();
    allow("authorized");
    expect(await waiting).toBe(false);
    await send("a");
    vi.advanceTimersByTime(1000);
    expect(h.open.map(n => n.closed)).toEqual([false]);
  });

  it("only removes matching account and profile identifiers from a prior launch", async () => {
    await send("a");
    const id = h.open[0]!.id;
    expect(id).toEqual(expect.any(String));
    expect(id).not.toBe("local:a");
    notify.dispose();
    notify = installNotifyUser();
    h.focused = true;
    view("local:a");
    vi.advanceTimersByTime(500);
    expect(h.remove.mock.calls).toEqual([[id]]);
    view("local:b");
    vi.advanceTimersByTime(499);
    sessionChanged("account-b");
    invoke("notify_user_view", { accountId: "account-a", chats: ["local:a"] });
    vi.advanceTimersByTime(500);
    expect(h.remove).toHaveBeenCalledTimes(1);
    view("local:a");
    vi.advanceTimersByTime(500);
    expect(h.remove.mock.calls[1]![0]).not.toBe(id);
    notify.dispose();
    h.profile = "development";
    h.account = "account-a";
    notify = installNotifyUser();
    view("local:a");
    vi.advanceTimersByTime(500);
    expect(h.remove.mock.calls[2]![0]).not.toBe(id);
  });

  it("cannot use an old window's view or page events for the next window", async () => {
    await send("a");
    h.focused = true;
    view("local:a");
    vi.advanceTimersByTime(400);
    h.window = makeWindow();
    expect(() => h.commands.get("notify_user_view")!({ chats: ["local:a"], accountId: h.account },
      { sender: win.webContents, senderFrame: win.webContents.mainFrame })).toThrow("app window");
    vi.advanceTimersByTime(500);
    expect(h.open[0]!.closed).toBe(false);
    view("local:a");
    win.webContents.emit("render-process-gone");
    vi.advanceTimersByTime(500);
    expect(h.open[0]!.closed).toBe(true);
  });
});

describe("Auto-fix paused, said exactly once", () => {
  const WORDS = "Auto-fix paused on #42";
  const makeWindow = () => {
    const win = Object.assign(new EventEmitter(), {
      visible: true, minimized: false, gone: false, isDestroyed: () => false, isVisible: () => win.visible, isMinimized: () => win.minimized,
      webContents: Object.assign(new EventEmitter(), { mainFrame: {}, isCrashed: () => win.gone }),
    });
    return win;
  };
  type Window = ReturnType<typeof makeWindow>;
  let win: Window, notify: ReturnType<typeof installNotifyUser>;
  const pause = (extra: Record<string, unknown> = {}) => notify.failedChecks(failedChecks({ paused: true, ...extra }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const view = (...chats: string[]) => invoke("notify_user_view", { chats, accountId: h.account });
  /** What the window shows: it takes when main tells it to, and once when its page starts. */
  const take = () => invoke("notify_user_take_toasts") as string[];
  const told = () => vi.mocked(emitEvent).mock.calls.filter(([name]) => name === "notify-user:toast").length;
  const bodies = () => h.open.map(({ body }) => body);
  const comesToFront = () => { h.focused = true; win.visible = true; win.minimized = false; h.power.emit("unlock-screen"); h.power.emit("resume"); win.emit("focus"); };
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    h.profile = "installed";
    h.power = Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" });
    h.window = win = makeWindow();
    vi.mocked(emitEvent).mockClear();
    notify = installNotifyUser();
    view("workspace:ws_other");
  });
  afterEach(() => { notify.dispose(); });

  it.each(["workspace:ws_a", "workspace:ws_other"])("is one toast while Zeros is in front and shows %s", async (shown) => {
    h.focused = true;
    view(shown);
    pause();
    await settle();
    expect(told()).toBe(1);
    expect(take()).toEqual([WORDS]);
    // A second window, a page that starts again, the same news again, and the person who opens the workspace or comes back later.
    expect(take()).toEqual([]);
    pause();
    view("workspace:ws_a");
    h.focused = false;
    win.emit("blur");
    pause();
    comesToFront();
    await settle();
    expect(told()).toBe(1);
    expect(take()).toEqual([]);
    expect(h.open).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["another app is in front", () => { h.focused = false; }],
    ["it is minimized", () => { win.minimized = true; }],
    ["it is hidden", () => { win.visible = false; }],
    ["the screen is locked", () => { h.power.emit("lock-screen"); }],
    ["the Mac sleeps", () => { h.power.emit("suspend"); }],
    ["its page is gone", () => { win.gone = true; }],
  ])("is one notification and no toast while %s", async (_name, away) => {
    h.focused = true;
    view("workspace:ws_a");
    away();
    pause();
    await settle();
    expect(bodies()).toEqual([WORDS]);
    pause();
    expect(take()).toEqual([]);
    win.gone = false;
    comesToFront();
    view("workspace:ws_a");
    pause();
    await settle();
    expect(take()).toEqual([]);
    expect(told()).toBe(0);
    expect(bodies()).toEqual([WORDS]);
  });

  it("is one notification without a window, and the next window says nothing", async () => {
    h.window = null;
    pause();
    await settle();
    expect(bodies()).toEqual([WORDS]);
    h.window = win = makeWindow();
    h.focused = true;
    view("workspace:ws_a");
    expect(take()).toEqual([]);
  });

  it("drops queued and pending alerts across a switch and back", async () => {
    h.focused = true;
    pause();
    await settle();
    expect(told()).toBe(1);
    h.focused = false;
    let answer = (_permission: string) => {};
    h.permission.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    pause({ commit: "o/r#42@def" });
    sessionChanged("account-b");
    sessionChanged("account-a");
    answer("authorized");
    await settle();
    comesToFront();
    expect(take()).toEqual([]);
    expect(h.open).toEqual([]);
  });

  it("is a toast alone when Zeros comes to the front while macOS still answers", async () => {
    let answer = (_permission: string) => {};
    h.permission.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    pause();
    expect(take()).toEqual([]);
    comesToFront();
    answer("authorized");
    await settle();
    expect(take()).toEqual([WORDS]);
    expect(told()).toBe(1);
    expect(h.open).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["agent notifications are off", () => { invoke("notify_user_enabled", { enabled: false }); }],
    ["macOS doesn't allow them", () => { h.permission.mockImplementationOnce(async () => "denied"); }],
  ])("waits as the one toast until Zeros is in front again when %s", async (_name, refuse) => {
    refuse();
    pause();
    await settle();
    expect(told()).toBe(0);
    expect(take()).toEqual([]);
    comesToFront();
    expect(told()).toBeGreaterThan(0);
    expect(take()).toEqual([WORDS]);
    const before = told();
    win.emit("blur");
    comesToFront();
    expect(told()).toBe(before);
    expect(take()).toEqual([]);
    expect(h.open).toEqual([]);
  });

  it("is said again for the next pause", async () => {
    h.focused = true;
    pause();
    pause({ commit: "o/r#7@def", prNumber: 7 });
    await settle();
    expect(take()).toEqual([WORDS, "Auto-fix paused on #7"]);
    pause({ commit: "o/r#42@def" });
    await settle();
    expect(take()).toEqual([WORDS]);
  });
});
