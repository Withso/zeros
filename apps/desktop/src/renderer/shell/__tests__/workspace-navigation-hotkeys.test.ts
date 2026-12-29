// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const harness = vi.hoisted(() => ({
  state: { activePage: "workspace", folder: null as string | null },
  organizationId: null as string | null,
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const showTabNumber = vi.fn((digit: number) => digit <= 3);

let root: Root | null = null;
function navigate(props: Parameters<typeof useWorkspaceNavigationHotkeys>[0]) {
  function App() {
    useWorkspaceNavigationHotkeys(props);
    return null;
  }
  root ??= createRoot(document.createElement("div"));
  act(() => root!.render(createElement(App)));
}
function inside(html: string): Element {
  const host = document.body.appendChild(document.createElement("div"));
  host.innerHTML = html;
  return host.querySelector("textarea")!;
}
const overlay = () => inside('<div role="dialog"><textarea></textarea></div>');
const composer = () => inside('<div class="composer-pm"><p>a draft</p><textarea></textarea></div>');
function key(code: string, options: KeyboardEventInit = {}, target: Element = document.body) {
  const event = new KeyboardEvent("keydown", {
    code, key: code.startsWith("Key") ? code.slice(-1).toLowerCase() : code, metaKey: true, bubbles: true, cancelable: true, ...options,
  });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  harness.state = { activePage: "workspace", folder: null };
  harness.organizationId = null;
  showTabNumber.mockClear();
  openNextChatNeedingYou.mockClear();
  registerShellTabsActions({ closeTabsForWorkspace: () => null, showTabNumber, goBack: () => false, openWorkspace: () => false, keepSettings: () => {}, leaveSettings: () => false });
});
afterEach(() => {
  registerShellTabsActions(null);
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

describe("workspace navigation from the current sidebar projection", () => {
  for (const placement of ["Local", "organization-local", "cloud"] as const) {
    const root = placement === "cloud" ? "cloud://organization" : `/fixtures/${placement}`;
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: `workspace-${index + 1}`, path: `${root}/workspace-${index + 1}`,
    } as Workspace));
    it(`${placement}: ⌘1–9 pick tabs, ⌥⌘↑/↓ step the sidebar order and stop at either end`, () => {
      const onSelect = vi.fn((workspace: Workspace) => { harness.state.folder = workspace.path; });
      navigate({ workspaces: rows, onSelect, onCreate: vi.fn() });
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
    navigate({ workspaces: [local, cloud], onSelect, onCreate });
    harness.state.folder = local.path;
    key("ArrowDown", { altKey: true }); expect(onSelect).toHaveBeenLastCalledWith(cloud);
    navigate({ workspaces: [local], onSelect, onCreate });
    onSelect.mockClear();
    key("ArrowDown", { altKey: true }); expect(onSelect).not.toHaveBeenCalled();
    harness.state.activePage = "create";
    key("ArrowDown", { altKey: true }); expect(onSelect).toHaveBeenLastCalledWith(local);
    expect(key("KeyN").defaultPrevented).toBe(true);
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("creates a workspace using the layout's N and leaves the physical QWERTY N alone", () => {
    const onCreate = vi.fn();
    navigate({ workspaces: [], onSelect: vi.fn(), onCreate });
    expect(key("KeyL", { key: "n" }).defaultPrevented).toBe(true);
    expect(key("KeyN", { key: "b" }).defaultPrevented).toBe(false);
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("opens Create with its source picker on Shift+Command+N", () => {
    const onCreate = vi.fn();
    const onCreateFromSource = vi.fn();
    navigate({ workspaces: [], onSelect: vi.fn(), onCreate, onCreateFromSource });
    expect(key("KeyN", { key: "N", shiftKey: true }).defaultPrevented).toBe(true);
    expect(onCreateFromSource).toHaveBeenCalledOnce();
    expect(onCreate).not.toHaveBeenCalled();
    key("KeyN", { key: "N", shiftKey: true, altKey: true });
    key("KeyN", { key: "N", shiftKey: true, metaKey: false, ctrlKey: true });
    key("KeyN", { key: "N", shiftKey: true }, overlay());
    expect(onCreateFromSource).toHaveBeenCalledOnce();
  });

  it("leaves overlay keys, Control terminal bindings, IME input, and extra modifiers alone", () => {
    const onCreate = vi.fn();
    const onSelect = vi.fn();
    navigate({ workspaces: [{ id: "a", path: "/a" } as Workspace], onCreate, onSelect });
    key("KeyN", {}, overlay());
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
    navigate({ workspaces: [], onSelect: vi.fn(), onCreate: vi.fn() });
    expect(key("KeyU", { key: "U", shiftKey: true }).defaultPrevented).toBe(true);
    expect(key("KeyU", { key: "U", shiftKey: true }, composer()).defaultPrevented).toBe(true);
    expect(openNextChatNeedingYou).toHaveBeenCalledTimes(2);
    key("KeyU");
    key("KeyU", { key: "U", shiftKey: true, altKey: true });
    key("KeyU", { key: "U", shiftKey: true, metaKey: false, ctrlKey: true });
    key("KeyU", { key: "U", shiftKey: true, isComposing: true });
    key("KeyU", { key: "U", shiftKey: true }, overlay());
    expect(openNextChatNeedingYou).toHaveBeenCalledTimes(2);
  });

  it("refuses the previous owner's list before the new owner has rendered", () => {
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    harness.organizationId = "organization-a";
    navigate({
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
      expect(navigationShortcutBlocked(key(code, {}, composer()))).toBe(true);
      expect(navigationShortcutBlocked(key(code))).toBe(false);
      expect(navigationShortcutBlocked(key(code, { altKey: true }, composer()))).toBe(false);
    },
  );

  it.each([
    ["ArrowLeft", "chat-tab", -1], ["ArrowRight", "chat-tab", 1],
    ["ArrowUp", "message", "previous"], ["ArrowDown", "message", "next"],
  ])("assigns Command+%s to one surface", (code, kind, direction) => {
    const event = { key: code, code, altKey: false, metaKey: true, ctrlKey: false, shiftKey: false, isComposing: false };
    expect(resolveNavigationShortcut(event)).toEqual({ kind, direction });
    for (const other of [{ altKey: true }, { shiftKey: true }, { ctrlKey: true }, { isComposing: true }]) {
      expect(resolveNavigationShortcut({ ...event, ...other })).toBeNull();
    }
  });

  it.each(["ArrowUp", "ArrowDown"])("leaves Shift+Command+%s to text selection in the composer", (code) => {
    expect(navigationShortcutBlocked(key(code, { shiftKey: true }, composer()))).toBe(true);
    expect(navigationShortcutBlocked(key(code, { shiftKey: true }))).toBe(false);
  });

  /** The message box of a chat, or the one that edits a past prompt inside its turn. */
  function box(html = "<p></p>", { inTurn = false, scrollHeight = 40 } = {}): Element {
    const around = document.body.appendChild(document.createElement("div"));
    if (inTurn) around.dataset.checkpointId = "turn";
    around.innerHTML = `<div class="composer-pm">${html}</div>`;
    return Object.defineProperties(around.firstElementChild!, { scrollHeight: { value: scrollHeight }, clientHeight: { value: 40 } });
  }
  const messageKeys = [["ArrowUp", {}], ["ArrowDown", {}], ["ArrowUp", { shiftKey: true }], ["ArrowDown", { shiftKey: true }]] as const;

  it.each(messageKeys)("hands Command+%s %o to the chat only while the message box is empty", (code, options) => {
    const blocked = (target: Element) => navigationShortcutBlocked(key(code, options, target));
    expect(blocked(box())).toBe(false);
    // Blank lines and spaces are places for the cursor.
    expect(blocked(box("<p></p><p></p>"))).toBe(true);
    expect(blocked(box("<p> </p>"))).toBe(true);
    expect(blocked(box("<p>a</p>"))).toBe(true);
    // A mention, a command, a link or an attachment, also one without words.
    expect(blocked(box('<p><span contenteditable="false"></span></p>'))).toBe(true);
    // The box that edits a past prompt.
    expect(blocked(box(undefined, { inTurn: true }))).toBe(true);
    // A key an input method takes.
    expect(navigationShortcutBlocked(key(code, { ...options, keyCode: 229 }, box()))).toBe(true);
  });

  it("keeps the other keys of an empty message box", () => {
    for (const code of ["ArrowLeft", "ArrowRight"]) expect(navigationShortcutBlocked(key(code, {}, box()))).toBe(true);
    // Control+Up works with a draft, as before.
    expect(navigationShortcutBlocked(key("ArrowUp", { metaKey: false, ctrlKey: true }, box("<p>a</p>")))).toBe(false);
    // Plain arrows are no shortcut here.
    expect(resolveNavigationShortcut(key("ArrowUp", { metaKey: false }, box()))).toBeNull();
  });

  it.each([["PageUp", -1], ["PageDown", 1]])("pages the chat with plain %s from the message box", (code, direction) => {
    const event = { key: code, code, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, isComposing: false };
    expect(resolveNavigationShortcut(event)).toEqual({ kind: "agent-panel-page", direction });
    for (const field of ["altKey", "metaKey", "ctrlKey", "shiftKey", "isComposing"]) {
      expect(resolveNavigationShortcut({ ...event, [field]: true }), field).toBeNull();
    }

    const blocked = (target?: Element) => navigationShortcutBlocked(key(code, { metaKey: false }, target));
    expect(blocked(box())).toBe(false);
    expect(blocked(box("<p>a draft</p>"))).toBe(false);
    expect(blocked(box("<p>a long draft</p>", { scrollHeight: 300 }))).toBe(true);
    expect(blocked(box(undefined, { inTurn: true }))).toBe(true);
    expect(navigationShortcutBlocked(key(code, { metaKey: false, keyCode: 229 }, box()))).toBe(true);
    // A terminal, a file, a question's field and the transcript itself.
    expect(blocked()).toBe(true);
    expect(blocked(inside('<div class="xterm"><textarea></textarea></div>'))).toBe(true);
    // Chosen keys with a page key are no scrolling.
    expect(navigationShortcutBlocked(key(code))).toBe(false);
    document.body.appendChild(document.createElement("div")).dataset.composerSuggestions = "";
    expect(blocked(box("<p>@</p>"))).toBe(true);
  });

  it.each(["Home", "End"])("retires the %s message shortcut for Command and Control", key => {
    const event = { key, code: key, altKey: false, metaKey: true, ctrlKey: false, shiftKey: false, isComposing: false };
    expect(resolveNavigationShortcut(event)).toBeNull();
    expect(resolveNavigationShortcut({ ...event, metaKey: false, ctrlKey: true })).toBeNull();
  });
});
