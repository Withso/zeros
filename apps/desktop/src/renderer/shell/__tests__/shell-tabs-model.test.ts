import { describe, expect, it } from "vitest";
import {
  DEFAULT_TAB_LAYOUT,
  EMPTY_SHELL_TABS,
  adjacentShellTab,
  closeShellTab,
  closeWorkspaceTabs,
  followShellDestination,
  moveShellTab,
  normalizeWorkspaceTabs,
  parseShellTabs,
  recordShellTabLayout,
  restoreShellTabs,
  serializeShellTabs,
  shellTabForNumber,
  type ShellTabDestination,
  type ShellTabsState,
} from "../shell-tabs-model";

function ids() {
  let n = 0;
  return () => `t${++n}`;
}
const ws = (folder: string): ShellTabDestination => ({ kind: "workspace", folder });
const layout = DEFAULT_TAB_LAYOUT;

function open(...destinations: ShellTabDestination[]): ShellTabsState {
  const makeId = ids();
  let state = EMPTY_SHELL_TABS;
  for (const destination of destinations) {
    state = followShellDestination(state, destination, { newTab: state.tabs.length > 0, layout, makeId });
  }
  return state;
}
const kinds = (state: ShellTabsState) =>
  state.tabs.map((tab) => (tab.destination.kind === "workspace" ? tab.destination.folder : tab.destination.kind));

describe("followShellDestination", () => {
  it("replaces the active tab with a destination that is not open", () => {
    const state = followShellDestination(open(ws("/a"), ws("/b")), ws("/c"), { layout, makeId: ids() });
    expect(kinds(state)).toEqual(["/a", "/c"]);
    expect(state.activeId).toBe("t2");
  });

  it("opens a destination another tab shows in the tab on screen", () => {
    const state = followShellDestination(open(ws("/a"), ws("/b")), ws("/a"), { layout, makeId: ids() });
    expect(kinds(state)).toEqual(["/a", "/a"]);
    expect(state.activeId).toBe("t2");
  });

  it("brings an open tab forward only when syncing after a boot or organization switch", () => {
    const state = followShellDestination(open(ws("/a"), ws("/b")), ws("/a"), { focusOpen: true, layout, makeId: ids() });
    expect(kinds(state)).toEqual(["/a", "/b"]);
    expect(state.activeId).toBe("t1");
  });

  it("opens a new tab at the end of the strip when asked", () => {
    let state = open(ws("/a"), ws("/b"));
    state = { ...state, activeId: "t1" };
    state = followShellDestination(state, ws("/c"), { newTab: true, layout, makeId: () => "n" });
    expect(kinds(state)).toEqual(["/a", "/b", "/c"]);
    expect(state.activeId).toBe("n");
  });

  it("opens cloud workspace tabs at the end, the same as Local ones", () => {
    const cloudA = ws("cloud://org-1/ws-a");
    const cloudB = ws("cloud://org-1/ws-b");
    let state = open(cloudA, ws("/local"));
    state = { ...state, activeId: "t1" };
    state = followShellDestination(state, cloudB, { newTab: true, layout, makeId: () => "n" });
    expect(kinds(state)).toEqual(["cloud://org-1/ws-a", "/local", "cloud://org-1/ws-b"]);
  });

  it("opens Settings, Customize and Create in the tab on screen", () => {
    let state = open(ws("/a"), ws("/b"));
    state = { ...state, activeId: "t1" };
    state = followShellDestination(state, { kind: "settings" }, { layout, makeId: () => "s" });
    expect(kinds(state)).toEqual(["settings", "/b"]);
    expect(state.activeId).toBe("t1");
    // Another tab may show Settings too.
    state = { ...state, activeId: "t2" };
    state = followShellDestination(state, { kind: "settings" }, { layout, makeId: () => "s2" });
    expect(kinds(state)).toEqual(["settings", "settings"]);
    state = followShellDestination(state, { kind: "customize" }, { layout, makeId: ids() });
    expect(kinds(state)).toEqual(["settings", "customize"]);
    state = followShellDestination(state, { kind: "create", projectId: null }, { layout, makeId: ids() });
    expect(kinds(state)).toEqual(["settings", "create"]);
    // Leaving Settings keeps the tab: it shows the next page.
    state = { ...state, activeId: "t1" };
    state = followShellDestination(state, ws("/a"), { layout, makeId: ids() });
    expect(kinds(state)).toEqual(["/a", "create"]);
    expect(state.activeId).toBe("t1");
  });

  it("treats every Create page as one destination", () => {
    const state = followShellDestination(
      open({ kind: "create", projectId: null }),
      { kind: "create", projectId: "p1" },
      { layout, makeId: ids() },
    );
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].destination).toEqual({ kind: "create", projectId: "p1" });
  });
});

describe("duplicate tabs", () => {
  it("a second + adds another new tab page", () => {
    const makeId = ids();
    let state = followShellDestination(EMPTY_SHELL_TABS, ws("/a"), { layout, makeId });
    state = followShellDestination(state, { kind: "create", projectId: null }, { newTab: true, layout, makeId });
    state = followShellDestination(state, ws("/b"), { newTab: true, layout, makeId });
    const next = followShellDestination(state, { kind: "create", projectId: "p1" }, { newTab: true, layout, makeId });
    expect(kinds(next)).toEqual(["/a", "create", "/b", "create"]);
    expect(next.activeId).toBe(next.tabs[3].id);
  });

  it("points a tab at its workspace root and keeps tabs that share a workspace", () => {
    const state = open(ws("/r/ws/pkg"), ws("/r/other"), ws("/r/ws"));
    const rootOf = (folder: string) => (folder.startsWith("/r/ws") ? "/r/ws" : null);
    const next = normalizeWorkspaceTabs(state, rootOf);
    expect(kinds(next)).toEqual(["/r/ws", "/r/other", "/r/ws"]);
    expect(next.activeId).toBe(state.activeId);
    expect(normalizeWorkspaceTabs(next, rootOf)).toBe(next);
  });
});

describe("closeShellTab", () => {
  it("shows the right neighbour, else the left one", () => {
    const state = { ...open(ws("/a"), ws("/b"), ws("/c")), activeId: "t2" };
    expect(closeShellTab(state, "t2", { layout, makeId: ids() }).show?.id).toBe("t3");
    const last = { ...state, activeId: "t3" };
    expect(closeShellTab(last, "t3", { layout, makeId: ids() }).show?.id).toBe("t2");
  });

  it("leaves a new tab page when the last tab closes", () => {
    const { state, show } = closeShellTab(open(ws("/a")), "t1", { layout, makeId: () => "new" });
    expect(kinds(state)).toEqual(["create"]);
    expect(show?.id).toBe("new");
  });

  it("closing a background tab keeps the active one", () => {
    const state = open(ws("/a"), ws("/b"));
    const result = closeShellTab(state, "t1", { layout, makeId: ids() });
    expect(result.show).toBeNull();
    expect(result.state.activeId).toBe("t2");
  });
});

describe("archive closes and Undo restores", () => {
  it("removes every tab of a workspace and puts it back in place", () => {
    const state = { ...open(ws("/a"), ws("/b"), ws("/c")), activeId: "t2" };
    const closed = closeWorkspaceTabs(state, "/b");
    expect(kinds(closed.state)).toEqual(["/a", "/c"]);
    expect(closed.state.activeId).toBe("t3");
    expect(kinds(restoreShellTabs(closed.state, closed.removed))).toEqual(["/a", "/b", "/c"]);
  });

  it("a tab on Settings forgets the archived workspace as its way back", () => {
    const state: ShellTabsState = {
      tabs: [
        { id: "t1", destination: { kind: "settings" }, beforeSettings: ws("/b"), layout },
        { id: "t2", destination: { kind: "settings" }, beforeSettings: ws("/c"), layout },
      ],
      activeId: "t1",
    };
    const closed = closeWorkspaceTabs(state, "/b");
    expect(closed.removed).toEqual([]);
    expect(closed.state.tabs[0].beforeSettings).toBeUndefined();
    expect(closed.state.tabs[1].beforeSettings).toEqual(ws("/c"));
    expect(closed.state.activeId).toBe("t1");
  });
});

describe("order, keys and layout", () => {
  it("moves a tab", () => {
    expect(kinds(moveShellTab(open(ws("/a"), ws("/b"), ws("/c")), "t1", 2))).toEqual(["/b", "/c", "/a"]);
  });

  it("⌘9 goes to the last tab and ⌘1–8 to that position", () => {
    const state = open(ws("/a"), ws("/b"), ws("/c"));
    expect(shellTabForNumber(state.tabs, 9)?.id).toBe("t3");
    expect(shellTabForNumber(state.tabs, 2)?.id).toBe("t2");
    expect(shellTabForNumber(state.tabs, 5)).toBeNull();
  });

  it("⌃Tab wraps around", () => {
    const state = open(ws("/a"), ws("/b"));
    expect(adjacentShellTab(state, 1)?.id).toBe("t1");
    expect(adjacentShellTab(state, -1)?.id).toBe("t1");
  });

  it("records layout on the active tab only", () => {
    const state = recordShellTabLayout(open(ws("/a"), ws("/b")), { sidebarCollapsed: true });
    expect(state.tabs.map((tab) => tab.layout.sidebarCollapsed)).toEqual([false, true]);
  });
});

describe("persistence", () => {
  it("round-trips tabs, and a tab left on Settings comes back on its page before", () => {
    let state = open(ws("/a"), ws("/b"));
    state = followShellDestination(state, { kind: "settings" }, { layout, makeId: () => "s" });
    expect(kinds(state)).toEqual(["/a", "settings"]);
    const parsed = parseShellTabs(serializeShellTabs(state));
    expect(kinds(parsed)).toEqual(["/a", "/b"]);
    expect(parsed.activeId).toBe("t2");
    // A tab that only ever showed Settings is not saved.
    const only = followShellDestination(EMPTY_SHELL_TABS, { kind: "settings" }, { layout, makeId: () => "s" });
    expect(parseShellTabs(serializeShellTabs(only))).toEqual(EMPTY_SHELL_TABS);
  });

  it("drops invalid entries and repeated ids, keeping duplicate destinations", () => {
    const raw = JSON.stringify({
      tabs: [
        { id: "x", destination: ws("/a") },
        { id: "y", destination: ws("/a") },
        { id: "y", destination: ws("/b") },
        { id: "z", destination: { kind: "nope" } },
      ],
      activeId: "gone",
    });
    const parsed = parseShellTabs(raw);
    expect(kinds(parsed)).toEqual(["/a", "/a"]);
    expect(parsed.activeId).toBe("x");
    expect(parseShellTabs("{")).toEqual(EMPTY_SHELL_TABS);
  });

  it("never saves or restores a remote host's workspace as a Local tab", () => {
    const remote = "remote://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002";
    const raw = JSON.stringify({
      tabs: [{ id: "r", destination: ws(remote) }, { id: "m", destination: ws("remote:bad") }, { id: "a", destination: ws("/a") }],
      activeId: "r",
    });
    const parsed = parseShellTabs(raw);
    expect(kinds(parsed)).toEqual(["/a"]);
    expect(parsed.activeId).toBe("a");
    const saved = serializeShellTabs({ tabs: [{ id: "r", destination: ws(remote), layout }, { id: "a", destination: ws("/a"), layout }], activeId: "r" });
    expect(saved).not.toContain("remote:");
    expect(kinds(parseShellTabs(saved))).toEqual(["/a"]);
  });
});
