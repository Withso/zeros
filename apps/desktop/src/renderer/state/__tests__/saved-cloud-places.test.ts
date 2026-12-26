import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const other = { ...target, workspaceId: "33333333-3333-4333-8333-333333333333" };
const workspace = cloudWorkspaceKey(target), path = "/home/user/two";
const chatId = cloudScopedId(target, "first");
const row = (id: string, folder: string, updatedAt = 1) => ({ id, folder, title: "Fix the login", createdAt: 1, updatedAt });
let storage: Map<string, string>, unload: Set<() => void>;
beforeEach(() => {
  vi.resetModules();
  storage = new Map(); unload = new Set();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  vi.stubGlobal("window", { localStorage, setTimeout: () => 1, clearTimeout: () => {},
    addEventListener: (name: string, callback: () => void) => { if (name === "beforeunload") unload.add(callback); } });
});
afterEach(() => vi.unstubAllGlobals());

const save = (ui: Record<string, unknown>, chats: unknown[]) => {
  storage.set("zeros:ui-state:v1", JSON.stringify({ activePage: "workspace", ...ui }));
  storage.set("zeros-chats-v1", JSON.stringify(chats));
};
const start = async () => {
  vi.resetModules();
  const store = await import("../workspace-store"), state = store.useWorkspaceStore.getState();
  return { state, folder: store.selectActiveFolder(state) };
};

describe("a Cloud workspace once saved under its machine's path", () => {
  it("opens as that workspace again, with the chat that was open", async () => {
    save({ activeChatId: chatId, lastWorkspaceFolder: path, activeChatByFolder: { [path]: chatId } }, [row(chatId, path)]);
    const { state, folder } = await start();
    expect(folder).toBe(workspace);
    expect(state.activeChatId).toBe(chatId);
    // The row returns with its account, never with what this Mac keeps of its own chats.
    expect(state.chats).toEqual([]);
  });

  it("leaves the empty chat this Mac made in the missing folder, for the workspace's own", async () => {
    save({ activeChatId: "made-here", lastWorkspaceFolder: path, newAgentFolder: null, activeChatByFolder: { [path]: "made-here" } },
      [row("made-here", path, 9), row(cloudScopedId(target, "older"), path, 2), row(chatId, path, 3)]);
    const { state, folder } = await start();
    expect(folder).toBe(workspace);
    expect(state.activeChatId).toBe(chatId);
    expect(state.pendingChatHydrationFolder).toBe(workspace);
  });

  it("keeps to the workspace while the lists arrive, this Mac's first with the chat made in the missing folder", async () => {
    save({ activeChatId: "made-here", lastWorkspaceFolder: path }, [row("made-here", path, 9), row(chatId, path, 3)]);
    vi.resetModules();
    const { useWorkspaceStore: store, selectActiveFolder } = await import("../workspace-store");
    const { reconcileChatSnapshot } = await import("../chat-reconciliation");
    const { resolveBootActiveChatId } = await import("../boot-active-chat");
    const { sanitizeCachedChat } = await import("../chat-boot-cache");
    const take = (rows: unknown[], confirmedCloudWorkspaces: string[]) => {
      const before = store.getState();
      const chats = reconcileChatSnapshot(before.chats, rows.map(chat => sanitizeCachedChat(chat)!), [], confirmedCloudWorkspaces).chats;
      before.dispatch({ type: "HYDRATE_CHATS", chats, confirmedCloudWorkspaces, activeChatId: resolveBootActiveChatId(chats, before.activeChatId,
        { lastWorkspaceFolder: before.lastWorkspaceFolder, activeChatByFolder: before.activeChatByFolder, confirmedCloudWorkspaces }) });
      return [selectActiveFolder(store.getState()), store.getState().activeChatId];
    };
    expect(take([row("made-here", path, 9)], [])).toEqual([workspace, chatId]);
    expect(take([row("made-here", path, 9), row(chatId, workspace, 3)], [workspace])).toEqual([workspace, chatId]);
    expect(store.getState().chats.find(chat => chat.id === chatId)?.folder).toBe(workspace);
  });

  it("stays healed when the app closes again before anything was clicked", async () => {
    save({ activeChatId: "made-here", lastWorkspaceFolder: path }, [row("made-here", path, 9), row(chatId, path, 3)]);
    await start();
    for (const flush of unload) flush();
    storage.set("zeros-chats-v1", JSON.stringify([row("made-here", path, 9)]));
    expect((await start()).folder).toBe(workspace);
  });

  it("lets the open chat decide when two workspaces share the path", async () => {
    const second = cloudScopedId(other, "second");
    save({ activeChatId: chatId, lastWorkspaceFolder: path }, [row(chatId, path, 1), row(second, path, 5)]);
    expect((await start()).folder).toBe(workspace);
    save({ activeChatId: null, lastWorkspaceFolder: path, activeChatByFolder: { [path]: chatId } }, [row(second, path, 5)]);
    expect((await start()).folder).toBe(workspace);
    save({ activeChatId: null, lastWorkspaceFolder: path }, [row(chatId, path, 1), row(second, path, 5)]);
    expect((await start()).folder).toBe(cloudWorkspaceKey(other));
  });

  it("brings its side tabs along, unless the workspace has its own", async () => {
    const tabs = { tabs: [{ id: "files-1", type: "files", title: "README.md", filePath: "README.md" }], activeId: "files-1", terminalTabsInitialized: true };
    save({ activeChatId: chatId, lastWorkspaceFolder: path }, [row(chatId, path)]);
    storage.set("column3-tabs-by-scope-v1", JSON.stringify({ [path]: tabs }));
    const { state } = await start();
    expect(Object.keys(state.workbenchByScope)).toEqual([workspace]);
    expect(state.workbenchByScope[workspace]!.tabs.some(tab => tab.filePath === "README.md")).toBe(true);
    save({ activeChatId: chatId, lastWorkspaceFolder: path }, [row(chatId, path)]);
    storage.set("column3-tabs-by-scope-v1", JSON.stringify({ [path]: tabs, [workspace]: { ...tabs, tabs: [{ ...tabs.tabs[0], filePath: "OWN.md" }] } }));
    const own = (await start()).state.workbenchByScope[workspace]!.tabs.map(tab => tab.filePath);
    expect(own).toContain("OWN.md");
    expect(own).not.toContain("README.md");
  });

  it("never touches a folder of this Mac", async () => {
    save({ activeChatId: "mine", lastWorkspaceFolder: "/Users/me/two", activeChatByFolder: { "/Users/me/two": "mine" } },
      [row("mine", "/Users/me/two"), row(chatId, path)]);
    const { state, folder } = await start();
    expect(folder).toBe("/Users/me/two");
    expect(state.activeChatId).toBe("mine");
    expect(state.chats.map(chat => chat.id)).toEqual(["mine"]);
  });

  it("keeps a project of this Mac even where a Cloud chat names its folder", async () => {
    storage.set("zeros-projects-v1", JSON.stringify([{ id: "two", name: "two", repoRoot: path, repoSlug: "two", originUrl: null, addedAt: 1 }]));
    save({ activeChatId: "mine", lastWorkspaceFolder: path }, [row("mine", path, 9), row(chatId, path, 3)]);
    const { state, folder } = await start();
    expect([folder, state.activeChatId]).toEqual([path, "mine"]);
  });
});

it("never saves a Cloud chat among this Mac's own", async () => {
  const { persistWorkspaceChatCache } = await import("../cloud-chat-cache");
  persistWorkspaceChatCache("chats-v1", [row(chatId, path), row("mine", "/Users/me/two")] as never);
  expect(JSON.parse(storage.get("zeros-chats-v1")!).map((chat: { id: string }) => chat.id)).toEqual(["mine"]);
});
