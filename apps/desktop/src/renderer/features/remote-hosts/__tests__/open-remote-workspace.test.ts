import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ active: true, toast: vi.fn() }));
vi.mock("../../settings/internal-features", async original => ({
  ...await original<typeof import("../../settings/internal-features")>(), isInternalFeatureActive: () => gate.active,
}));
vi.mock("../../../shared/ui/primitives/elements", async original => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast: { info: gate.toast, error: gate.toast },
}));

import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, RemoteHostBridge, type RemoteHostCommands, type RemoteHostsMessage, type RemoteHostView } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { registerShellTabsActions } from "../../../shell/shell-tabs-actions";
import { resolveSidebarDestination } from "../../../shell/sidebar-navigation-history";
import { useTerminalStore } from "../../../shell/terminal/terminal-store";
import { remoteChatsKnown } from "../../../state/remote-workspace-catalog";
import { spawnDefaultChatForWorkspace } from "../../../state/spawn-default-chat";
import { useWorkspaceStore } from "../../../state/store";
import { peekLiveWorkspaceUnion } from "../../../state/use-projects";
import { findProjectForFolder } from "../../../state/workspace-resolution";
import { BLANK, useSessionsStore } from "../../agent/sessions-store";
import { confirmRemoteWorkspaces, forgetRemoteWorkspaces, hideExpiredRemoteWorkspaces, nameRemoteChats, openRemoteLink, openRemoteWorkspace } from "../open-remote-workspace";
import { startRemoteWorkspaces, type RemoteWorkspacesRuntime } from "../remote-workspaces-sync";
import { gated } from "../../../platform/bridge/__tests__/main-gate";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS = "22222222-2222-4222-8222-222222222222";
const CHATS = ["44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"] as const;
const target = { hostId: HOST, workspaceId: WS };
const key = remoteWorkspaceKey(target);
const chatKey = (n: 0 | 1) => remoteScopedId(target, CHATS[n]);
const host = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read"] } }, pairing: "a".repeat(32), ...change,
});
const scope = {
  placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId: WS, chatId: WS,
  hostId: HOST, profileId: WS, deviceId: WS, grantEpoch: 1, pairingId: "alias", bindingGeneration: 3, accessRevision: "grant-1",
};
const row = { workspaceId: WS, branch: "zeros/fix", title: "Fix it", status: "ready", repository: { repositoryId: "web", name: "web" } };

const read = vi.fn(async (_host: string, operation: string): Promise<{ ok: boolean; reason?: string; result?: unknown }> => operation === "workspace.get" ? { ok: true, result: row }
  : { ok: true, result: { chats: CHATS.map((chatId, n) => ({ chatId, title: `Chat ${n}`, agentId: "codex", updatedAt: n + 1 })) } });
const answers = read.getMockImplementation()!;
const commands = {
  list: async () => ({ enabled: true, hosts: [host()] }), open: async () => ({ ok: true, result: { scope } }), read, operations: async () => ({ ok: false, reason: "not-available" }),
  resync: async () => ({ ok: true }), connect: vi.fn(),
} as unknown as RemoteHostCommands;
const opened = vi.fn(), closed = vi.fn(() => null);
let bridge: RemoteHostBridge;

beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  gate.active = true;
  vi.clearAllMocks();
  bridge = new RemoteHostBridge({ commands: gated(commands), active: () => gate.active });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [host()] });
  setRemoteRouter(bridge);
  registerShellTabsActions({ openWorkspace: (workspace: { path: string; repoRoot: string }) => {
    opened(workspace);
    useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: workspace.path, repoRoot: workspace.repoRoot, chatId: chatKey(1) });
    return true;
  }, closeTabsForWorkspace: closed } as unknown as Parameters<typeof registerShellTabsActions>[0]);
});
afterEach(() => {
  forgetRemoteWorkspaces();
  setRemoteRouter(null);
  registerShellTabsActions(null);
  vi.unstubAllGlobals();
});
const remoteChats = () => useWorkspaceStore.getState().chats.filter(chat => chat.folder === key);

it("opens a workspace in the ordinary panels, under its own project and chats", async () => {
  expect(await openRemoteWorkspace(key)).toBe(true);
  expect(opened).toHaveBeenCalledExactlyOnceWith({ id: key, path: key, repoRoot: key });
  expect(remoteChats().map(chat => [chat.id, chat.title, chat.agentId])).toEqual([[chatKey(0), "Chat 0", "codex"], [chatKey(1), "Chat 1", "codex"]]);
  expect(useWorkspaceStore.getState()).toMatchObject({ activePage: "workspace", activeChatId: chatKey(1) });
  expect(findProjectForFolder(key, [])).toMatchObject({ id: key, name: "web", repoRoot: key, repoSlug: key });
  // Its machine lists it: it never joins this computer's workspaces.
  expect(peekLiveWorkspaceUnion()).toEqual([]);
});

it("opens the chat a link names, and Back and tabs find the workspace again", async () => {
  expect(await openRemoteWorkspace(chatKey(0))).toBe(true);
  expect(useWorkspaceStore.getState().activeChatId).toBe(chatKey(0));
  const empty = { projects: [], workspaces: [], pendingCreates: [] };
  expect(resolveSidebarDestination({ kind: "workspace", folder: key }, empty)).toEqual({ kind: "workspace", workspace: { id: key, path: key, repoRoot: key } });
  useTerminalStore.getState().createSession(key);
  forgetRemoteWorkspaces();
  expect(resolveSidebarDestination({ kind: "workspace", folder: key }, empty)).toBeNull();
  expect(useTerminalStore.getState().sessions).toEqual([]);
});

it.each([
  ["the feature is off", () => { gate.active = false; }, key],
  ["the computer isn't connected", () => bridge.apply({ kind: "hosts", enabled: true, hosts: [host({ connected: false })] }), key],
  ["the host refuses", () => read.mockResolvedValue({ ok: false, reason: "revoked" }), key],
  ["the chat is gone", () => {}, remoteScopedId(target, WS)],
  ["the key names a folder inside it", () => {}, `${key}/src`],
  ["the key is malformed", () => {}, "remote://studio/web"],
  ["the folder is on this computer", () => {}, "/Users/me/web"],
])("opens nothing and says so when %s", async (_why, prepare, destination) => {
  const answer = read.getMockImplementation()!;
  prepare();
  const before = useWorkspaceStore.getState();
  expect(await openRemoteWorkspace(destination)).toBe(false);
  expect(gate.toast).toHaveBeenCalledOnce();
  expect(opened).not.toHaveBeenCalled();
  expect(commands.connect).not.toHaveBeenCalled();
  expect(useWorkspaceStore.getState()).toBe(before);
  read.mockImplementation(answer);
});

it("leaves the person where they went while the host answered", async () => {
  const pending = openRemoteWorkspace(key);
  useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
  expect(await pending).toBe(false);
  expect(opened).not.toHaveBeenCalled();
  expect(remoteChats()).toEqual([]);
});

describe("a workspace of a computer that is off", () => {
  const savedChat = { hostId: HOST, workspaceId: WS, chatId: CHATS[1], savedAt: 1, github: null, organizationId: null, workspace: { title: "Kept", branch: "zeros/fix", repository: row.repository }, chat: { title: "Kept chat", agentId: "codex", updatedAt: 2 } };
  const report = (change: Partial<RemoteHostView>) => {
    bridge.apply({ kind: "hosts", enabled: true, hosts: [host({ savesHistory: true, ...change })] });
    hideExpiredRemoteWorkspaces(bridge);
  };
  const history = vi.fn(async (_action?: { do: string }): Promise<{ ok: boolean; result: unknown }> => ({ ok: true, result: { chats: [savedChat] } }));
  beforeEach(() => { history.mockImplementation(async () => ({ ok: true, result: { chats: [savedChat] } })); Object.assign(commands, { history }); });
  const title = () => useWorkspaceStore.getState().chats.filter(chat => chat.folder === key).map(chat => chat.title);

  it("opens with the chats this device kept, and has all of them once the computer answers", async () => {
    report({ connected: false });
    expect(await openRemoteWorkspace(chatKey(1))).toBe(true);
    expect(opened).toHaveBeenCalledOnce();
    expect(title()).toEqual(["Kept chat"]);
    expect(read).not.toHaveBeenCalled();
    await confirmRemoteWorkspaces(bridge);
    expect(read).not.toHaveBeenCalled();
    report({});
    await confirmRemoteWorkspaces(bridge);
    expect(title().sort()).toEqual(["Chat 0", "Chat 1"]);
    expect(findProjectForFolder(key, [])).toMatchObject({ name: "web" });
  });

  it("opens by its name when none of its chats is kept, and says so instead of starting one", async () => {
    history.mockImplementation(async (action?: { do: string }) => ({ ok: true, result: action?.do === "workspaces"
      ? { hosts: [{ hostId: HOST, organizationId: null, savedAt: 1, workspaces: [{ workspaceId: WS, name: "Fix it", repository: row.repository, github: null, updatedAt: 1 }] }] } : { chats: [] } }));
    report({ connected: false });
    expect(await openRemoteWorkspace(chatKey(0))).toBe(false);
    expect(await openRemoteWorkspace(key)).toBe(true);
    expect([title(), remoteChatsKnown(key)]).toEqual([[], false]);
    report({});
    await confirmRemoteWorkspaces(bridge);
    expect([title().sort(), remoteChatsKnown(key)]).toEqual([["Chat 0", "Chat 1"], true]);
  });

  it("leaves the window when the computer says it is gone", async () => {
    report({ connected: false });
    await openRemoteWorkspace(key);
    report({});
    read.mockResolvedValueOnce({ ok: false, reason: "unknown-workspace" });
    await confirmRemoteWorkspaces(bridge);
    expect(title()).toEqual([]);
    expect(findProjectForFolder(key, [])).toBeNull();
  });

  it("keeps nothing readable past the limit, stays where it was, and is itself again afterwards", async () => {
    await openRemoteWorkspace(chatKey(1));
    useSessionsStore.setState({ sessions: { [chatKey(1)]: { ...BLANK, messages: [{ id: "1", kind: "text", role: "agent", text: "private", createdAt: 1 }] } } });
    report({ connected: false, expired: true });
    expect(title()).toEqual(["", ""]);
    expect(useSessionsStore.getState().sessions[chatKey(1)]).toBeUndefined();
    expect(findProjectForFolder(key, [])).toMatchObject({ name: "studio" });
    expect(useWorkspaceStore.getState().activeChatId).toBe(chatKey(1));
    expect(await openRemoteWorkspace(key)).toBe(true);
    report({});
    await confirmRemoteWorkspaces(bridge);
    expect(title()).toEqual(["Chat 0", "Chat 1"]);
    expect(findProjectForFolder(key, [])).toMatchObject({ name: "web" });
  });

  it("says why it doesn't open past the limit", async () => {
    report({ connected: false, expired: true });
    expect(await openRemoteWorkspace(key)).toBe(false);
    expect(gate.toast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("offline too long"));
  });
});

it("adds no chat of its own beside the ones there", async () => {
  await openRemoteWorkspace(key);
  const { chats, dispatch } = useWorkspaceStore.getState();
  expect(await spawnDefaultChatForWorkspace({ folder: key, sessions: {} as never, dispatch })).toBe(false);
  expect(useWorkspaceStore.getState().chats).toBe(chats);
});

it("takes a forgotten computer's workspaces out of the window, and every one when the feature goes off", async () => {
  setRemoteRouter(null);
  let deliver!: (message: RemoteHostsMessage) => void;
  const stop = startRemoteWorkspaces({
    commands, pairing: {} as RemoteWorkspacesRuntime["pairing"], report: async () => ({ enabled: true }), active: () => gate.active,
    listen: async handler => { deliver = handler; return () => {}; },
  });
  const show = async () => {
    deliver({ kind: "hosts", enabled: true, hosts: [host()] });
    expect(await openRemoteWorkspace(key)).toBe(true);
    useSessionsStore.getState().setSession(chatKey(1), { ...BLANK, cwd: key });
  };
  const gone = () => {
    expect(remoteChats()).toEqual([]);
    expect(findProjectForFolder(key, [])).toBeNull();
    expect(useSessionsStore.getState().sessions[chatKey(1)]).toBeUndefined();
    expect(useWorkspaceStore.getState()).toMatchObject({ activePage: "dashboard", activeChatId: null, lastWorkspaceFolder: null });
  };
  await show();
  deliver({ kind: "hosts", enabled: true, hosts: [host({ connected: false })] });
  expect(remoteChats()).toHaveLength(2);
  deliver({ kind: "hosts", enabled: true, hosts: [] });
  gone();
  await show();
  deliver({ kind: "access", hostId: HOST, changed: [WS], removed: [HOST] });
  expect(remoteChats()).toHaveLength(2);
  deliver({ kind: "access", hostId: HOST, changed: [], removed: [WS] });
  gone();
  await show();
  stop();
  gone();
});

it("keeps what is written and not sent through signing out and a forgotten computer, for that person alone, and drops it with its chat", async () => {
  setRemoteRouter(null);
  let deliver!: (message: RemoteHostsMessage) => void, person = "ada";
  // What main keeps, for each account.
  const kept: Record<string, string | undefined> = {};
  const prompts = vi.fn(async ({ chatId }: { chatId: string }, action: { do: string; text?: string }) => {
    if (action.do === "keep-draft") kept[`${person} ${chatId}`] = action.text || undefined;
    return { ok: true, result: { text: kept[`${person} ${chatId}`] ?? null } };
  });
  const start = () => startRemoteWorkspaces({
    commands: { ...commands, prompts } as RemoteHostCommands, pairing: {} as RemoteWorkspacesRuntime["pairing"], report: async () => ({ enabled: true }), active: () => gate.active,
    listen: async handler => { deliver = handler; return () => {}; },
  });
  const show = async () => {
    deliver({ kind: "hosts", enabled: true, hosts: [host()] });
    expect(await openRemoteWorkspace(key)).toBe(true);
    const { drafts } = activeRemoteHostBridge()!.queues;
    await drafts.load(chatKey(1));
    return drafts;
  };
  const texts = () => ({ ...kept }), mine = { [`ada ${CHATS[1]}`]: "Half a thought" };
  let stop = start();
  const drafts = await show();
  drafts.set(chatKey(1), "Half a thought");
  await drafts.save();
  expect(texts()).toEqual(mine);
  // Signed out, and the next one has the same computer.
  deliver({ kind: "hosts", enabled: false, hosts: [] });
  expect(remoteChats()).toEqual([]);
  person = "ben";
  expect((await show()).get(chatKey(1))).toBeUndefined();
  deliver({ kind: "hosts", enabled: false, hosts: [] });
  person = "ada";
  expect((await show()).get(chatKey(1))).toBe("Half a thought");
  // The computer is taken out, or the feature goes off.
  deliver({ kind: "hosts", enabled: true, hosts: [] });
  expect((await show()).get(chatKey(1))).toBe("Half a thought");
  stop();
  expect(texts()).toMatchObject(mine);
  stop = start();
  expect((await show()).get(chatKey(1))).toBe("Half a thought");
  // Closed by hand.
  useWorkspaceStore.getState().dispatch({ type: "DELETE_CHAT", id: chatKey(1) });
  await vi.waitFor(() => expect(texts()[`ada ${CHATS[1]}`]).toBeUndefined());
  stop();
});

it("names an open chat once its computer does, and brings back none that was closed", async () => {
  await openRemoteWorkspace(key);
  expect(remoteChats().map(chat => chat.title).sort()).toEqual(["Chat 0", "Chat 1"]);
  useWorkspaceStore.getState().dispatch({ type: "DELETE_CHAT", id: chatKey(0) });
  read.mockImplementation(async () => ({ ok: true, result: { chats: CHATS.map((chatId, n) => ({ chatId, title: `Named ${n}`, agentId: "codex", updatedAt: n + 1 })) } }));
  await nameRemoteChats(bridge, key);
  expect(remoteChats().map(chat => chat.title)).toEqual(["Named 1"]);
  read.mockClear();
  await nameRemoteChats(bridge, remoteWorkspaceKey({ hostId: HOST, workspaceId: HOST }));
  expect(read).not.toHaveBeenCalled();
});

describe("from a computer link", () => {
  const link = (destination: string, current = () => true) => openRemoteLink(destination, current);
  // The sidebar's list, as this device has it.
  const lists = (keys: string[]) => vi.spyOn(bridge.rows, "view").mockReturnValue(keys.map(at => ({ key: at, saved: [] })) as never);
  let changed: () => void;
  beforeEach(() => { vi.useFakeTimers(); read.mockImplementation(answers); vi.spyOn(bridge.rows, "subscribe").mockImplementation(listener => { changed = listener; return () => {}; }); });
  afterEach(() => vi.useRealTimers());

  it("opens what this device lists, and asks no computer about anything else", async () => {
    lists([key]);
    expect(await link(chatKey(0))).toBe(true);
    expect(useWorkspaceStore.getState().activeChatId).toBe(chatKey(0));
    vi.clearAllMocks();
    lists([]);
    const other = link(key);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await other).toBe(false);
    expect([gate.toast.mock.calls, read.mock.calls, opened.mock.calls]).toEqual([[["That chat or workspace couldn't be found."]], [], []]);
    expect(commands.connect).not.toHaveBeenCalled();
  });

  it("says at once that a computer isn't one of this device's", async () => {
    lists([]);
    expect(await link(remoteWorkspaceKey({ hostId: WS, workspaceId: WS }))).toBe(false);
    expect([gate.toast.mock.calls, read.mock.calls]).toEqual([[["That chat or workspace couldn't be found."]], []]);
  });

  it("waits for an app that has only just started, until the computer that connects by itself is back", async () => {
    setRemoteRouter(null);
    const opening = link(key);
    await vi.advanceTimersByTimeAsync(1_000);
    lists([]);
    setRemoteRouter(bridge);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [host({ connected: false, reconnects: true })] });
    lists([key]);
    changed();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).not.toHaveBeenCalled();
    bridge.apply({ kind: "hosts", enabled: true, hosts: [host()] });
    expect(await opening).toBe(true);
    expect(opened).toHaveBeenCalledOnce();
  });

  it("ends quietly once the person went somewhere else", async () => {
    let here = true;
    lists([]);
    const opening = link(key, () => here);
    here = false;
    changed();
    expect(await opening).toBe(false);
    lists([key]);
    changed();
    expect([opened.mock.calls, gate.toast.mock.calls]).toEqual([[], []]);
  });
});
