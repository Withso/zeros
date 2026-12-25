// @vitest-environment jsdom
// Each `start` is a start of the app: the modules are loaded anew over what the last one left in the plain settings.
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatThread } from "../store";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", WS = "22222222-2222-4222-8222-222222222222";
const folder = `remote://${HOST}/${WS}`, second = `remote://${OTHER}/${WS}`, chatIn = (host: string, name: string) => `remote:${host}:${WS}:${name}`;
const OWNER = "zeros-account-presentation-owner:v1", PLACES = "zeros:remote-places:v1";
const thread = (id: string, at: string, createdAt: number): ChatThread => ({ id, folder: at, agentId: "codex", agentName: null, model: null, effort: "medium", permissionMode: "auto", title: "Secret plan", createdAt, updatedAt: createdAt });

async function start() {
  vi.resetModules();
  const [store, catalog, projects, open, tabs, ui, account] = await Promise.all([import("../workspace-store"), import("../remote-workspace-catalog"), import("../use-projects"),
    import("../../features/remote-hosts/open-remote-workspace"), import("../../shell/shell-tabs-model"), import("../persist-ui-state"), import("../../platform/account-presentation-cache")]);
  const state = () => store.useWorkspaceStore.getState();
  /** Opens a workspace there as the sidebar does. */
  const show = (at: string, chats: ChatThread[], active: string) => {
    catalog.publishRemoteProject(at, "Secret project");
    state().dispatch({ type: "MERGE_CHATS", chats });
    state().dispatch({ type: "OPEN_WORKSPACE", folder: at, repoRoot: at, chatId: active });
  };
  const quit = () => window.dispatchEvent(new Event("beforeunload"));
  return { ...catalog, ...projects, ...open, ...tabs, ...ui, ...account, state, show, quit };
}
beforeEach(() => { localStorage.clear(); localStorage.setItem(OWNER, "one"); });

it("comes back to the chat on another computer, with its tabs in their place and no name on disk", async () => {
  const before = await start();
  before.show(folder, [thread(chatIn(HOST, "b"), folder, 5), thread(chatIn(HOST, "a"), folder, 9)], chatIn(HOST, "a"));
  before.quit();
  expect(Object.entries({ ...localStorage }).filter(([, value]) => value.includes("Secret"))).toEqual([]);

  const after = await start();
  expect(after.state()).toMatchObject({ activePage: "workspace", activeChatId: chatIn(HOST, "a"), lastWorkspaceFolder: folder, pendingChatHydrationFolder: null, pendingWorkspaceValidationFolder: null });
  expect(after.state().chats.filter(chat => chat.folder === folder).sort((a, b) => a.createdAt - b.createdAt).map(({ id, title, agentId }) => [id, title, agentId])).toEqual([[chatIn(HOST, "b"), "", null], [chatIn(HOST, "a"), "", null]]);
  expect(after.openRemoteWorkspaceKeys()).toEqual([folder]);
  // Nothing says yet that it has no chats, so none is started for it, and its row is there before anybody asks.
  expect(after.remoteChatsKnown(folder)).toBe(false);
  expect(after.peekWorkspacesFor(folder)?.map(after.remoteRowIsUnnamed)).toEqual([true]);
  const strip = { tabs: [{ id: "r", destination: { kind: "workspace" as const, folder }, layout: { sidebarCollapsed: false, workbenchCollapsed: true, conversationRatio: null } }], activeId: "r" };
  expect(after.parseShellTabs(after.serializeShellTabs(strip))).toEqual(strip);
});

/** That computer, which the app has paired, and what this device kept of it. */
async function computer(connected: boolean, saved: string[], listed: string[]) {
  const [{ RemoteHostBridge }, { setRemoteRouter }] = await Promise.all([import("../../platform/bridge/remote-host-bridge"), import("../../platform/bridge/remote-router")]);
  const bridge = { connected: () => connected, host: () => ({ name: "studio" }), close() {},
    rows: { view: () => [{ key: folder, hostId: HOST, workspaceId: WS, title: "Fix it", branch: "zeros/fix", repository: { repositoryId: "web", name: "web" }, saved: saved.map(chat) }] },
    workspace: async () => ({ key: folder, hostId: HOST, workspaceId: WS, title: "Fixed", branch: "zeros/fix", repository: { repositoryId: "web", name: "web" } }), chats: async () => listed.map(chat) };
  Object.setPrototypeOf(bridge, RemoteHostBridge.prototype);
  setRemoteRouter(bridge as never);
  return bridge as never;
}
const chat = (name: string, n: number) => ({ key: chatIn(HOST, name), chatId: name, title: `Named ${name}`, agentId: "codex", updatedAt: 100 - n });

it("names what came back from this device's saved copy, and has it as its computer says once that answers", async () => {
  const before = await start();
  before.show(folder, ["a", "b", "gone"].map((name, n) => thread(chatIn(HOST, name), folder, n + 1)), chatIn(HOST, "a"));
  before.quit();
  const after = await start(), shown = () => after.state().chats.filter(row => row.folder === folder).sort((a, b) => a.createdAt - b.createdAt).map(({ id, title }) => [id.split(":").at(-1), title]);
  after.nameSavedRemoteWorkspaces(await computer(false, ["a"], []));
  // What it didn't keep may still be there.
  expect(shown()).toEqual([["a", "Named a"], ["b", ""], ["gone", ""]]);
  expect(after.peekWorkspacesFor(folder)?.[0]).toMatchObject({ title: "Fix it", branch: "zeros/fix" });
  expect(after.remoteChatsKnown(folder)).toBe(true);
  // Newest first there, but no tab changes its place. A chat that is new there comes last.
  await after.confirmRemoteWorkspaces(await computer(true, [], ["new", "b", "a"]));
  expect(shown()).toEqual([["a", "Named a"], ["b", "Named b"], ["new", "Named new"]]);
  expect(after.peekWorkspacesFor(folder)?.[0]).toMatchObject({ title: "Fixed" });
  expect(after.state().activeChatId).toBe(chatIn(HOST, "a"));
});

it("keeps nothing of a place that isn't open here any more", async () => {
  const before = await start();
  before.show(folder, [], "none");
  before.show(second, [thread(chatIn(OTHER, "c"), second, 1)], chatIn(OTHER, "c"));
  before.forgetRemoteWorkspaces(({ hostId }) => hostId !== OTHER);
  before.quit();
  expect(JSON.stringify({ ...localStorage })).not.toContain(OTHER);
  expect(JSON.parse(localStorage.getItem(PLACES)!)).toEqual({ owner: "one", places: [{ folder, chats: [] }] });
});

it("comes back to a chat its computer doesn't have yet, with the agent, mode and model picked for it", async () => {
  const before = await start(), fresh = await import("../remote-new-chats");
  before.show(folder, [thread(chatIn(HOST, "a"), folder, 1)], chatIn(HOST, "a"));
  const chat = fresh.newRemoteChat(folder), sent = fresh.newRemoteChat(folder), closed = fresh.newRemoteChat(folder);
  for (const row of [closed, sent, chat]) before.state().dispatch({ type: "ADD_CHAT", chat: row });
  before.state().dispatch({ type: "DELETE_CHAT", id: closed.id });
  fresh.confirmNewRemoteChat(sent.id);
  before.state().dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chat.id, updates: { agentId: "claude" } });
  before.state().dispatch({ type: "SET_ACTIVE_CHAT", id: chat.id });
  fresh.chooseForNewRemoteChat(chat.id, { modeId: "plan" });
  before.quit();

  const after = await start(), again = await import("../remote-new-chats");
  const shown = () => after.state().chats.filter(row => row.folder === folder).sort((a, b) => a.createdAt - b.createdAt).map(({ id, title, agentId }) => [id, title, agentId]);
  expect(shown()).toEqual([[chatIn(HOST, "a"), "", null], [sent.id, "", null], [chat.id, "Untitled", "claude"]]);
  expect(after.state().activeChatId).toBe(chat.id);
  expect([again.isNewRemoteChat(chat.id), again.newRemotePicks(chat.id), again.isNewRemoteChat(sent.id)]).toEqual([true, { modeId: "plan" }, false]);
  // The computer doesn't name it, and it stays: nothing was sent yet.
  await after.confirmRemoteWorkspaces(await computer(true, [], ["a"]));
  expect(shown().map(([id]) => id)).toEqual([chatIn(HOST, "a"), chat.id]);
});

it("takes a forgotten place out of every organization's saved tabs", async () => {
  const before = await start(), tab = (at: string) => ({ id: at, destination: { kind: "workspace", folder: at }, layout: {} });
  before.show(folder, [], "none");
  before.show(second, [], "none");
  localStorage.setItem("zeros:shell-tabs:v1:org-1", JSON.stringify({ tabs: [tab(folder), tab(second), tab("/local")], activeId: second }));
  before.forgetRemoteWorkspaces(({ hostId }) => hostId !== OTHER);
  const saved = JSON.parse(localStorage.getItem("zeros:shell-tabs:v1:org-1")!) as { tabs: { id: string }[] };
  expect(saved.tabs.map(({ id }) => id)).toEqual([folder, "/local"]);
});

it("shows one account nothing of another's, and forgets at sign-out", async () => {
  const before = await start();
  before.show(folder, [thread(chatIn(HOST, "a"), folder, 1)], chatIn(HOST, "a"));
  before.quit();
  const kept = localStorage.getItem(PLACES)!;
  localStorage.setItem(OWNER, "two");
  const other = await start();
  expect(other.openRemoteWorkspaceKeys()).toEqual([]);
  expect(other.state()).toMatchObject({ activeChatId: null, lastWorkspaceFolder: null });
  localStorage.setItem(OWNER, "one");
  localStorage.setItem(PLACES, kept);
  const same = await start();
  expect(same.openRemoteWorkspaceKeys()).toEqual([folder]);
  // What the app does when the sign-in has ended.
  expect(same.bindAccountPresentationOwner(null).retire).toBe(true);
  same.forgetRemoteWorkspaces();
  same.quit();
  expect(JSON.stringify({ ...localStorage })).not.toContain(HOST);
});

it.each(["not json", "{}", '{"owner":"one","places":7}', `{"owner":"one","places":[null,{"folder":"/local"},{"folder":"${folder}/src"},{"folder":"remote://x/y"}]}`])("starts without them when the file is damaged: %s", async raw => {
  localStorage.setItem(PLACES, raw);
  expect((await start()).openRemoteWorkspaceKeys()).toEqual([]);
});

it("takes only chats of the same workspace, and not too many", async () => {
  const chats = [chatIn(OTHER, "x"), "local", ...Array.from({ length: 70 }, (_, n) => chatIn(HOST, `c${n}`))];
  localStorage.setItem(PLACES, JSON.stringify({ owner: "one", places: [{ folder, chats }] }));
  const { state } = await start(), ids = state().chats.map(chat => chat.id);
  expect([ids.length, ids[0], ids.at(-1)]).toEqual([64, chatIn(HOST, "c6"), chatIn(HOST, "c69")]);
});
