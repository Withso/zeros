import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const harness = vi.hoisted(() => ({
  cleanups: [] as Array<() => void>,
  state: { activePage: "workspace", folder: null as string | null },
  organizationId: null as string | null,
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => () => void) => { harness.cleanups.push(effect()); },
}));
vi.mock("../../state/store", () => ({
  useWorkspaceStore: { getState: () => harness.state },
  selectActiveFolder: (state: typeof harness.state) => state.folder,
}));
vi.mock("../../features/team/team-store", () => ({
  getActiveOrganizationIdSnapshot: () => harness.organizationId,
}));
const openNextChatNeedingYou = vi.hoisted(() => vi.fn(() => true));
vi.mock("../next-chat-needs-you", () => ({ openNextChatNeedingYou }));

import { useWorkspaceNavigationHotkeys } from "../use-workspace-navigation-hotkeys";
import { claimShortcutPriority } from "../../features/agent/shortcut-priority";
import { navigationShortcutBlocked, resolveNavigationShortcut } from "../../shared/lib/navigation-shortcuts";
import { registerShellTabsActions } from "../shell-tabs-actions";

const showTabNumber = vi.fn((digit: number) => digit <= 3);

class Target {
  constructor(readonly overlay = false, readonly composer = false, readonly terminal = false) {}
  closest(selector: string) {
    if (this.terminal && selector === ".xterm") return this;
    return (this.composer ? selector.includes(".composer-pm") : this.overlay) ? this : null;
  }
}
// Node's EventTarget does not mirror Chromium's boolean capture removal.
// Keep capture in the assertion surface and normalize only the fake transport.
class KeyboardWindow extends EventTarget {
  override addEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
    super.addEventListener(type, callback);
  }
  override removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
    super.removeEventListener(type, callback);
  }
}
function key(code: string, options: Partial<KeyboardEvent> = {}, target = new Target()) {
  const event = Object.assign(new Event("keydown", { cancelable: true }), {
    code, key: code.startsWith("Key") ? code.slice(-1).toLowerCase() : code,
    metaKey: true, ctrlKey: false, altKey: false,
    shiftKey: false, isComposing: false, ...options,
  });
  Object.defineProperty(event, "target", { value: target });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.stubGlobal("window", new KeyboardWindow());
  vi.stubGlobal("Element", Target);
  harness.state = { activePage: "workspace", folder: null };
  harness.organizationId = null;
  showTabNumber.mockClear();
  openNextChatNeedingYou.mockClear();
  registerShellTabsActions({ closeTabsForWorkspace: () => null, showTabNumber, goBack: () => false, openWorkspace: () => false, keepSettings: () => {}, leaveSettings: () => false });
});
afterEach(() => {
  registerShellTabsActions(null);
  for (const cleanup of harness.cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

describe("workspace navigation from the current sidebar projection", () => {
  for (const placement of ["Local", "organization-local", "cloud"] as const) {
    const root = placement === "cloud" ? "cloud://organization" : `/fixtures/${placement}`;
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: `workspace-${index + 1}`, path: `${root}/workspace-${index + 1}`,
    } as Workspace));
    it(`${placement}: ⌘1–9 pick tabs, ⌥⌘↑/↓ step the sidebar order and stop at either end`, () => {
      const onSelect = vi.fn((workspace: Workspace) => { harness.state.folder = workspace.path; });
      useWorkspaceNavigationHotkeys({ workspaces: rows, onSelect, onCreate: vi.fn() });
      expect(key("Digit2").defaultPrevented).toBe(true);
      expect(showTabNumber).toHaveBeenLastCalledWith(2);
      // No fifth tab: the key passes through.
      expect(key("Digit5").defaultPrevented).toBe(false);
      key("Digit9"); expect(showTabNumber).toHaveBeenLastCalledWith(9);
      expect(onSelect).not.toHaveBeenCalled();
      harness.state.folder = rows[8].path;
      key("ArrowDown", { altKey: true }); expect(onSelect).toHaveBeenLastCalledWith(rows[9]);
      key("ArrowUp", { altKey: true }); expect(onSelect).toHaveBeenLastCalledWith(rows[8]);
      harness.state.folder = rows[11].path;
      onSelect.mockClear();
      expect(key("ArrowDown", { altKey: true }).defaultPrevented).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      harness.state.folder = rows[0].path;
      key("ArrowUp", { altKey: true }); expect(onSelect).not.toHaveBeenCalled();
      expect(key("Digit0").defaultPrevented).toBe(false);
    });
  }

  it("uses the new sorted/owner-filtered projection after a switch and supports Create from an editable target", () => {
    const local = { id: "local", path: "/fixtures/local" } as Workspace;
    const cloud = { id: "cloud", path: "cloud://organization/workspace" } as Workspace;
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    useWorkspaceNavigationHotkeys({ workspaces: [local, cloud], onSelect, onCreate });
    harness.state.folder = local.path;
    key("ArrowDown", { altKey: true }); expect(onSelect).toHaveBeenLastCalledWith(cloud);
    for (const cleanup of harness.cleanups.splice(0)) cleanup();
    useWorkspaceNavigationHotkeys({ workspaces: [local], onSelect, onCreate });
    onSelect.mockClear();
    key("ArrowDown", { altKey: true }); expect(onSelect).not.toHaveBeenCalled();
    harness.state.activePage = "create";
    key("ArrowDown", { altKey: true }); expect(onSelect).toHaveBeenLastCalledWith(local);
    expect(key("KeyN").defaultPrevented).toBe(true);
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("creates a workspace using the layout's N and leaves the physical QWERTY N alone", () => {
    const onCreate = vi.fn();
    useWorkspaceNavigationHotkeys({ workspaces: [], onSelect: vi.fn(), onCreate });
    expect(key("KeyL", { key: "n" }).defaultPrevented).toBe(true);
    expect(key("KeyN", { key: "b" }).defaultPrevented).toBe(false);
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("opens Create with its source picker on Shift+Command+N", () => {
    const onCreate = vi.fn();
    const onCreateFromSource = vi.fn();
    useWorkspaceNavigationHotkeys({ workspaces: [], onSelect: vi.fn(), onCreate, onCreateFromSource });
    expect(key("KeyN", { key: "N", shiftKey: true }).defaultPrevented).toBe(true);
    expect(onCreateFromSource).toHaveBeenCalledOnce();
    expect(onCreate).not.toHaveBeenCalled();
    key("KeyN", { key: "N", shiftKey: true, altKey: true });
    key("KeyN", { key: "N", shiftKey: true, metaKey: false, ctrlKey: true });
    key("KeyN", { key: "N", shiftKey: true }, new Target(true));
    expect(onCreateFromSource).toHaveBeenCalledOnce();
  });

  it("leaves overlay keys, Control terminal bindings, IME input, and extra modifiers alone", () => {
    const onCreate = vi.fn();
    const onSelect = vi.fn();
    useWorkspaceNavigationHotkeys({ workspaces: [{ id: "a", path: "/a" } as Workspace], onCreate, onSelect });
    key("KeyN", {}, new Target(true));
    key("KeyN", { metaKey: false, ctrlKey: true });
    key("KeyN", { isComposing: true });
    key("Digit1", { shiftKey: true });
    key("Digit1", { altKey: true });
    const release = claimShortcutPriority();
    try { key("Digit1"); key("KeyN"); } finally { release(); }
    expect(onCreate).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(showTabNumber).not.toHaveBeenCalled();
  });

  it("opens the next chat that needs you with Shift+Command+U, editor focused or not", () => {
    useWorkspaceNavigationHotkeys({ workspaces: [], onSelect: vi.fn(), onCreate: vi.fn() });
    expect(key("KeyU", { key: "U", shiftKey: true }).defaultPrevented).toBe(true);
    expect(key("KeyU", { key: "U", shiftKey: true }, new Target(false, true)).defaultPrevented).toBe(true);
    expect(openNextChatNeedingYou).toHaveBeenCalledTimes(2);
    key("KeyU");
    key("KeyU", { key: "U", shiftKey: true, altKey: true });
    key("KeyU", { key: "U", shiftKey: true, metaKey: false, ctrlKey: true });
    key("KeyU", { key: "U", shiftKey: true, isComposing: true });
    key("KeyU", { key: "U", shiftKey: true }, new Target(true));
    expect(openNextChatNeedingYou).toHaveBeenCalledTimes(2);
  });

  it("refuses the previous owner's list before the new owner has rendered", () => {
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    harness.organizationId = "organization-a";
    useWorkspaceNavigationHotkeys({
      workspaces: [{ id: "a", path: "cloud://organization-a/workspace" } as Workspace], onSelect, onCreate,
    });
    harness.organizationId = "organization-b";
    key("Digit1"); key("KeyN");
    expect(onSelect).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
  });
});

describe("arrow shortcut ownership", () => {
  it.each(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"])(
    "leaves Command+%s to the focused message editor",
    (code) => {
      const target = new Target(false, true);
      const composer = key(code, {}, target);
      expect(navigationShortcutBlocked(composer)).toBe(true);
      expect(navigationShortcutBlocked(key(code))).toBe(false);
      expect(navigationShortcutBlocked(key(code, { altKey: true }, target))).toBe(false);
    },
  );

  it.each([
    ["ArrowLeft", false, "chat-tab", -1], ["ArrowRight", false, "chat-tab", 1],
    ["BracketLeft", false, "parent-session", -1], ["BracketRight", false, "parent-session", 1],
    ["ArrowLeft", true, "side-tab", -1], ["ArrowRight", true, "side-tab", 1],
    ["ArrowUp", true, "workspace", -1], ["ArrowDown", true, "workspace", 1],
    ["ArrowUp", false, "message", "previous"], ["ArrowDown", false, "message", "next"],
  ])("assigns Command%s+%s to one surface", (code, altKey, kind, direction) => {
    const event = { key: code, code, altKey, metaKey: true, ctrlKey: false, shiftKey: false, isComposing: false };
    expect(resolveNavigationShortcut(event)).toEqual({ kind, direction });
    if (kind !== "message" && kind !== "parent-session") {
      expect(resolveNavigationShortcut({ ...event, shiftKey: true })).toBeNull();
    }
    expect(resolveNavigationShortcut({ ...event, isComposing: true })).toBeNull();
  });

  it.each([["ArrowUp", "top"], ["ArrowDown", "bottom"]])("scrolls the agent panel with Shift+Command+%s", (key, direction) => {
    const event = { key, code: key, altKey: false, metaKey: true, ctrlKey: false, shiftKey: true, isComposing: false };
    expect(resolveNavigationShortcut(event)).toEqual({ kind: "agent-panel-scroll", direction });
    expect(resolveNavigationShortcut({ ...event, altKey: true })).toBeNull();
    expect(resolveNavigationShortcut({ ...event, ctrlKey: true })).toBeNull();
    expect(resolveNavigationShortcut({ ...event, metaKey: false, ctrlKey: true })).toBeNull();
    expect(resolveNavigationShortcut({ ...event, isComposing: true })).toBeNull();
  });

  it.each([["BracketLeft", "{", -1], ["BracketRight", "}", 1]] as const)(
    "switches chat tabs with Shift+Command+%s, from the composer too, but not from a terminal",
    (code, shifted, direction) => {
      const event = { key: shifted, code, altKey: false, metaKey: true, ctrlKey: false, shiftKey: true, isComposing: false };
      expect(resolveNavigationShortcut(event)).toEqual({ kind: "chat-tab", direction });
      expect(resolveNavigationShortcut({ ...event, altKey: true })).toBeNull();
      expect(resolveNavigationShortcut({ ...event, ctrlKey: true })).toBeNull();
      expect(resolveNavigationShortcut({ ...event, metaKey: false })).toBeNull();
      expect(resolveNavigationShortcut({ ...event, metaKey: false, ctrlKey: true })).toBeNull();
      expect(resolveNavigationShortcut({ ...event, isComposing: true })).toBeNull();
      expect(navigationShortcutBlocked(key(code, { key: shifted, shiftKey: true }, new Target(false, true)))).toBe(false);
      expect(navigationShortcutBlocked(key(code, { key: shifted, shiftKey: true }))).toBe(false);
      expect(navigationShortcutBlocked(key(code, { key: shifted, shiftKey: true }, new Target(false, false, true)))).toBe(true);
      // Command+[/] (parent sessions) keeps working from a terminal.
      expect(navigationShortcutBlocked(key(code, {}, new Target(false, false, true)))).toBe(false);
    },
  );

  it("leaves Control+Tab to the workspace tab strip", () => {
    for (const shiftKey of [false, true]) {
      expect(resolveNavigationShortcut({
        key: "Tab", code: "Tab", altKey: false, metaKey: false, ctrlKey: true, shiftKey, isComposing: false,
      })).toBeNull();
    }
  });

  it.each(["ArrowUp", "ArrowDown"])("leaves Shift+Command+%s to text selection in the composer", (code) => {
    expect(navigationShortcutBlocked(key(code, { shiftKey: true }, new Target(false, true)))).toBe(true);
    expect(navigationShortcutBlocked(key(code, { shiftKey: true }))).toBe(false);
  });

  it.each(["Home", "End"])("retires the %s message shortcut for Command and Control", key => {
    const event = { key, code: key, altKey: false, metaKey: true, ctrlKey: false, shiftKey: false, isComposing: false };
    expect(resolveNavigationShortcut(event)).toBeNull();
    expect(resolveNavigationShortcut({ ...event, metaKey: false, ctrlKey: true })).toBeNull();
  });
});
