// @vitest-environment jsdom
// A chat on another computer that waits for the person: its row stands among the others in the chosen order, and the Dock's
// badge and the rail's mark count it, as they do for this Mac and Cloud.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import type { RemoteActivity } from "../../platform/bridge/remote-host-stream";
import type { MachineWorkspaceList } from "../sidebar-machine-workspace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const hostId = "33333333-3333-4333-8333-333333333333", ME = "22222222-2222-4222-8222-222222222222", now = Date.now(), hour = 3_600_000;
const io = vi.hoisted(() => ({ local: [] as unknown[], badge: [] as number[], activity: new Map<string, string | null>(), watchers: new Set<() => void>(), machines: [] as unknown[],
  context: { organization: null as unknown, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready" },
  engine: { status: "connected", executionIdentity: { kind: "local", sidecar: "active" }, on: () => () => {}, request: async () => ({ type: "WORKSPACE_RESPONSE", result: {} }) } }));
vi.mock("../../platform/bridge/active-bridge", async original => ({ ...await original<object>(), getActiveBridge: () => io.engine }));
vi.mock("../../features/remote-hosts/computers-gate", async original => ({ ...await original<object>(), computersActive: () => true }));
vi.mock("../../platform/bridge/remote-host-bridge", async original => ({ ...await original<object>(),
  activeRemoteHostBridge: () => ({ connected: () => true, activity: (key: string) => io.activity.get(key) ?? null,
    waitingChats: (key: string) => ["approval", "input"].includes(io.activity.get(key) ?? "") ? [chatOf(key)] : [], supports: async () => false, mayChange: () => undefined, rows: { subscribe: () => () => {}, view: () => [], archived: () => [] } }),
  watchRemoteActivity: (watcher: () => void) => { io.watchers.add(watcher); return () => { io.watchers.delete(watcher); }; } }));
vi.mock("../../features/remote-hosts/remote-workspaces-sync", async original => ({ ...await original<object>(), useRemoteMachines: () => io.machines, remoteMachines: () => io.machines }));
vi.mock("../../platform/team-sharing-state", async original => ({ ...await original<object>(), useMyUserId: () => "22222222-2222-4222-8222-222222222222" }));
vi.mock("../../platform/runtime", async original => ({ ...await original<object>(), isElectron: () => true,
  nativeInvoke: async (command: string, args: { count: number }) => { if (command === "notify_user_badge") io.badge.push(args.count); return null; } }));
vi.mock("../../features/team/team-store", async original => ({ ...await original<object>(), useActiveOrganizationContext: () => io.context }));
vi.mock("../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({ hydrateChat: async () => {} }) }));
vi.mock("../add-project-provider", async original => ({ ...await original<object>(), useAddProject: () => ({}) }));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", user: null, userId: "22222222-2222-4222-8222-222222222222" }) }));
vi.mock("../../platform/bridge/use-bridge", async original => ({ ...await original<object>(), useBridge: () => null }));
vi.mock("../../platform/git", async original => ({ ...await original<object>(), workspaceListSnapshot: async ({ repoSlug }: { repoSlug?: string }) =>
  ({ workspaces: (io.local as { repoSlug: string }[]).filter(row => !repoSlug || row.repoSlug === repoSlug), confirmedLocalWorkspaces: true, confirmedCloudWorkspaces: true }) }));
const { notifyProjectsChanged } = await import("../../state/use-projects");
const { resetDockBadgeForTests } = await import("../dock-badge");
const { resetSidebarListPreferencesForTests, setSidebarView, setSidebarWorkspaceSort } = await import("../../state/sidebar-list-preferences");
const { useWorkspaceStore } = await import("../../state/store");
const { onLocalNavigation } = await import("../../platform/local-links");
const { openNextChatNeedingYou } = await import("../next-chat-needs-you");
const initial = useWorkspaceStore.getState();
const { AppSidebar } = await import("../app-sidebar");
const { ShellSlotsProvider } = await import("../shell-frame");
const { noteChatsFinished, resetChatUnreadForTests, setChatsInView } = await import("../../features/agent/chat-unread");

const local = (name: string, hoursAgo: number) => ({ id: name, path: `/repo/.zeros/worktrees/app/${name}`, repoRoot: "/repo", repoSlug: "app", title: name, branch: name, baseBranch: "main",
  placement: "local", present: true, archivedAt: null, createdAt: now - hoursAgo * hour, lastActiveAt: null, kind: "code", organizationId: null, status: "in-progress", prNumber: null, prState: null, prUrl: null });
const key = (n: number) => `remote://${hostId}/44444444-4444-4444-8444-${String(n).padStart(12, "0")}`;
const there = (n: number, label: string, hoursAgo: number, github: string | null = "acme/app") => ({ key: key(n), pairing: "first", label, branch: label, updatedAt: now - hoursAgo * hour, mayShare: false, github,
  repository: { key: `${hostId}:app`, name: github ? "app" : "tools" } });
const chatOf = (key: string) => remoteScopedId({ hostId, workspaceId: key.split("/").at(-1)! }, "55555555-5555-4555-8555-555555555555");
const opened: string[] = [];
const list = (...rows: ReturnType<typeof there>[]): MachineWorkspaceList => ({ accountId: ME, organizationId: null, rows, onOpen: key => { opened.push(key); } });

let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
const show = async (remote: MachineWorkspaceList, hidden = false) => { await act(async () => { root.render(createElement(ShellSlotsProvider, { value: { windowControls: null, rail: document.getElementById("rail"), sidebarAvailable: true } as never }, createElement(AppSidebar, { remote, hidden }))); }); await settle(); };
const says = (n: number, activity: RemoteActivity) => act(async () => { io.activity.set(key(n), activity); for (const watcher of [...io.watchers]) watcher(); });
const drawn = () => [...document.querySelectorAll<HTMLElement>("[data-workspace-id]")].map(row => row.dataset.workspaceId!.replace(key(0).slice(0, -1), "there-"));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("zeros-projects-v1", JSON.stringify([{ id: "app", name: "app", repoRoot: "/repo", repoSlug: "app", originUrl: "https://github.com/acme/app.git", isGitRepository: true, addedAt: 1 }]));
  notifyProjectsChanged();
  io.local = [local("one-hour", 1), local("day", 20), local("week", 160)];
  io.machines = [{ hostId, pairing: "first", name: "win-test", connected: true }];
  document.body.appendChild(document.createElement("div")).id = "rail";
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; io.activity.clear(); io.badge.length = 0; opened.length = 0; localStorage.clear(); resetDockBadgeForTests(); resetChatUnreadForTests();
  resetSidebarListPreferencesForTests(); useWorkspaceStore.setState(initial, true); notifyProjectsChanged(); vi.unstubAllGlobals(); });

const lists = (filter: "grouped" | "status" | "ungrouped") => act(async () => { useWorkspaceStore.getState().dispatch({ type: "SET_WORKSPACE_LIST_FILTER", filter }); });
const views = (view: Parameters<typeof setSidebarView>[0]) => act(async () => { setSidebarView(view); });
const headers = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-group]")].map(header => header.textContent);

describe("the place of a computer's row", () => {
  it("is the one its last update gives it among the project's other rows", async () => {
    await show(list(there(1, "waits", 0), there(2, "old", 30)));
    expect(drawn()).toEqual(["there-1", "one-hour", "day", "there-2", "week"]);
  });

  it("follows the chosen order, by name and by creation, where its last activity stands in for what no computer says", async () => {
    await show(list(there(1, "a-first", 30), there(2, "zebra", 0)));
    await act(async () => { setSidebarWorkspaceSort("name"); });
    expect(drawn()).toEqual(["there-1", "day", "one-hour", "week", "there-2"]);
    await act(async () => { setSidebarWorkspaceSort("created"); });
    expect(drawn()).toEqual(["there-2", "one-hour", "day", "there-1", "week"]);
  });

  it("is the same in the flat list, and under its own heading where no project here stands for it", async () => {
    await show(list(there(1, "old", 30, null), there(2, "waits", 0, null), there(3, "app", 2)));
    expect(drawn()).toEqual(["one-hour", "there-3", "day", "week", "there-2", "there-1"]);
    await lists("ungrouped");
    expect(drawn()).toEqual(["there-2", "one-hour", "there-3", "day", "there-1", "week"]);
  });

  it("is on top with \"Needs you on top\" as soon as it waits, and in Status under Needs you", async () => {
    await show(list(there(1, "waits", 30)));
    await views({ needsYouFirst: true });
    expect(drawn()).toEqual(["one-hour", "day", "there-1", "week"]);
    await says(1, "input");
    expect(drawn()).toEqual(["there-1", "one-hour", "day", "week"]);
    await lists("status");
    expect(headers()).toEqual(["Needs you1", "Idle3", "Archived"]);
    // A group that the person hid keeps it to itself.
    await views({ hiddenGroups: { status: ["needs-you"] } });
    expect(drawn()).toEqual(["one-hour", "day", "week"]);
  });

  it("is in its group by last use, and in its sub-group under the repository", async () => {
    await show(list(there(1, "waits", 300), there(2, "old", 5000)));
    await views({ grouping: "recency" });
    expect(drawn().slice(-2)).toEqual(["there-1", "there-2"]);
    expect(headers().at(-1)).toBe("Older1");
    await views({ grouping: null, thenBy: "status" });
    await says(1, "approval");
    expect([...document.querySelectorAll("[data-sidebar-subgroup]")].map(header => header.textContent)).toEqual(["Needs you1", "Idle4"]);
    expect(drawn()).toEqual(["there-1", "one-hour", "day", "week", "there-2"]);
  });

  it("is hidden with its project, unless it's the open one", async () => {
    const rows = [there(1, "waits", 0), there(2, "elsewhere", 0, null)];
    await show(list(...rows));
    await views({ hiddenGroups: { repository: ["app"] } });
    expect(drawn()).toEqual(["there-2"]);
    await act(async () => { useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: key(1), repoRoot: key(1), chatId: null }); });
    await show({ ...list(...rows), activeKey: key(1) });
    expect(drawn()).toEqual(["there-1", "there-2"]);
  });

  it("stays after the groups that nobody can put it in", async () => {
    await show(list(there(1, "waits", 0)));
    await views({ grouping: "placement" });
    expect(drawn()).toEqual(["one-hour", "day", "week", "there-1"]);
  });
});

describe("a filter", () => {
  it("shows a computer's rows that it fits, and none of what nobody says of them", async () => {
    await show(list(there(1, "waits", 0), there(2, "rests", 0)));
    await says(1, "approval");
    await views({ statuses: ["needs-you"] });
    expect(drawn()).toEqual(["there-1"]);
    await views({ statuses: [], prStates: ["none"] });
    expect(drawn()).toEqual(["one-hour", "day", "week"]);
  });
});

describe("a computer's agent that waits for the person", () => {
  it("is found by ⇧⌘U whenever the badge counts it, and its chat opens as a click on its notification does", async () => {
    const links: unknown[] = [], stop = await onLocalNavigation(link => { links.push(link); });
    const next = async () => { const found = openNextChatNeedingYou(); await settle(); return [found, io.badge.at(-1), links.splice(0)]; };
    await show(list(there(1, "waits", 0), there(2, "finished", 5)));
    expect(await next()).toEqual([false, 0, []]);
    await says(1, "approval");
    // Past filters and the closed list, as the badge.
    await views({ prStates: ["open"] });
    await show(list(there(1, "waits", 0), there(2, "finished", 5)), true);
    expect(await next()).toEqual([true, 1, [{ kind: "remote", destination: chatOf(key(1)) }]]);
    await says(1, null);
    await act(async () => { noteChatsFinished([chatOf(key(2))]); });
    expect(await next()).toEqual([true, 1, [{ kind: "remote", destination: chatOf(key(2)) }]]);
    expect(opened).toEqual([]);
    stop();
  });

  it("counts in the Dock's badge once, until it's answered, also while the list is closed or filtered", async () => {
    await show(list(there(1, "waits", 0), there(2, "works", 0)));
    expect(io.badge.at(-1)).toBe(0);
    await says(1, "approval");
    await says(2, "working");
    expect(io.badge.at(-1)).toBe(1);
    await views({ prStates: ["open"] });
    await show(list(there(1, "waits", 0), there(2, "works", 0)), true);
    expect(io.badge.at(-1)).toBe(1);
    await says(1, "working");
    expect(io.badge.at(-1)).toBe(0);
  });

  it("counts one that finished until it's read, also while its computer is offline: its chat is kept here", async () => {
    const chat = chatOf(key(1));
    await show(list(there(1, "finished", 5), there(2, "rests", 5)));
    await act(async () => { noteChatsFinished([chat]); });
    expect(io.badge.at(-1)).toBe(1);
    await act(async () => { setChatsInView([chat]); });
    expect(io.badge.at(-1)).toBe(0);
    await act(async () => { setChatsInView([]); });
  });

  it("marks Workspaces on the rail while the list is closed", async () => {
    const marked = () => !!document.querySelector("[aria-description='A workspace needs input']");
    await show(list(there(1, "waits", 0)), true);
    expect(marked()).toBe(false);
    await says(1, "approval");
    expect(marked()).toBe(true);
  });

  it("isn't another organization's or another person's to count", async () => {
    await says(1, "approval");
    await show({ ...list(there(1, "waits", 0)), accountId: "somebody" });
    await show({ ...list(there(1, "waits", 0)), organizationId: "11111111-1111-4111-8111-111111111111" });
    expect(io.badge).toEqual([0]);
    expect(drawn()).toEqual(["one-hour", "day", "week"]);
  });
});

it("the keyboard goes through the rows as they stand, a computer's among them", async () => {
  await show(list(there(1, "waits", 2)));
  await act(async () => { useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: local("one-hour", 1).path, repoRoot: "/repo", chatId: null }); });
  await settle();
  expect(drawn()).toEqual(["one-hour", "there-1", "day", "week"]);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", metaKey: true, altKey: true, bubbles: true, cancelable: true })); });
  expect(opened).toEqual([key(1)]);
});
