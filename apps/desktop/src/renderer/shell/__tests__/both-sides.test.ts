// @vitest-environment jsdom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tabs = vi.hoisted(() => ({ activeId: "a" as string | null, tabs: [{ id: "a" }, { id: "b" }] }));
vi.mock("../shell-tabs-store", () => ({ getShellTabs: () => tabs }));

import { useDesignSurfaceChord } from "../../features/design-workspace/design-canvas-controls";
import { matchesBothSidesHotkey, resetBothSidesForTests, toggleBothSides, useBothSidesToggle, type ShellSides } from "../both-sides";
import { resetSidebarCollapsedForTests, setSidebarCollapsed, sidebarCollapsed } from "../sidebar-collapsed";
import { resetSidebarPeekForTests } from "../sidebar-peek";

let root: Root;
let panelOpen: boolean;
let setPanel: (open: boolean) => void;
let setDesign: (run: (() => void) | null) => void;
const WHOLE: ShellSides = { sidebar: true, panel: true };

function Design({ run }: { run: () => void }) {
  const section = useRef<HTMLDivElement>(null);
  useDesignSurfaceChord(".", true, "ws", section, run);
  return createElement("div", null,
    createElement("div", { ref: section },
      createElement("button", { id: "canvas" }),
      createElement("input", { id: "name", onKeyDown: event => event.stopPropagation() })),
    createElement("div", { "data-design-popover": "" }, createElement("input", { id: "popover" })));
}
function Shell({ available }: { available: ShellSides }) {
  const [open, setOpen] = useState(true);
  const [design, setRun] = useState<{ run: () => void } | null>(null);
  panelOpen = open;
  setPanel = setOpen;
  setDesign = run => setRun(run && { run });
  useBothSidesToggle({
    available, workbenchCollapsed: !open,
    toggleWorkbench: () => setOpen(value => !value), revealWorkbench: () => setOpen(true),
  });
  return createElement("div", null, createElement("textarea"), design && createElement(Design, { run: design.run }));
}
const mount = (available = WHOLE) => act(() => root.render(createElement(Shell, { available })));
const press = (init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: ".", code: "Period", metaKey: true, bubbles: true, cancelable: true, ...init });
  act(() => { (document.activeElement ?? document.body).dispatchEvent(event); });
  return event;
};
const shown = () => ({ sidebar: !sidebarCollapsed(), panel: panelOpen });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  resetSidebarCollapsedForTests();
  resetSidebarPeekForTests();
  resetBothSidesForTests();
  tabs.activeId = "a";
  tabs.tabs = [{ id: "a" }, { id: "b" }];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("hiding both sides with one shortcut", () => {
  it("hides both while a message is being typed, and brings both back", () => {
    mount();
    document.querySelector("textarea")!.focus();
    expect(press().defaultPrevented).toBe(true);
    expect(shown()).toEqual({ sidebar: false, panel: false });
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
    press();
    expect(shown()).toEqual({ sidebar: true, panel: true });
  });

  it.each([
    ["the sidebar", { sidebar: true, panel: false }],
    ["the right panel", { sidebar: false, panel: true }],
  ])("brings back only %s when only that was open", (_, before) => {
    mount();
    act(() => { setSidebarCollapsed(!before.sidebar); setPanel(before.panel); });
    press();
    expect(shown()).toEqual({ sidebar: false, panel: false });
    press();
    expect(shown()).toEqual(before);
  });

  it("opens both when both were closed by hand", () => {
    mount();
    act(() => { setSidebarCollapsed(true); setPanel(false); });
    press();
    expect(shown()).toEqual(WHOLE);
  });

  it("opens both when both were opened and closed by hand since", () => {
    mount();
    act(() => setPanel(false));
    press();
    act(() => { setSidebarCollapsed(false); setPanel(true); });
    act(() => { setSidebarCollapsed(true); setPanel(false); });
    press();
    expect(shown()).toEqual(WHOLE);
  });

  it("remembers what it hid for each tab, also in another organization's strip", () => {
    mount();
    press();
    tabs.activeId = "b";
    tabs.tabs = [{ id: "b" }];
    act(() => setSidebarCollapsed(false));
    press();
    tabs.activeId = "a";
    press();
    expect(shown()).toEqual(WHOLE);
    press();
    tabs.activeId = "b";
    press();
    expect(shown()).toEqual({ sidebar: true, panel: false });
  });

  it("moves only the sidebar on a page without a right panel, and nothing without either", () => {
    mount({ sidebar: true, panel: false });
    press();
    expect(shown()).toEqual({ sidebar: false, panel: true });
    press();
    expect(shown()).toEqual(WHOLE);
    mount({ sidebar: false, panel: false });
    press();
    expect(shown()).toEqual(WHOLE);
  });

  it("runs from the command palette", () => {
    mount();
    act(() => toggleBothSides());
    expect(shown()).toEqual({ sidebar: false, panel: false });
  });

  it.each(["canvas", "name", "popover"])("leaves the key to a Design canvas whose %s has the keyboard, however late it opened", (id) => {
    mount();
    const onlyCanvas = vi.fn();
    act(() => setDesign(onlyCanvas));
    document.getElementById(id)!.focus();
    expect(press().defaultPrevented).toBe(true);
    expect(onlyCanvas).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(WHOLE);

    document.querySelector("textarea")!.focus();
    press();
    expect(onlyCanvas).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual({ sidebar: false, panel: false });
  });
});

describe("matchesBothSidesHotkey", () => {
  const key = { key: ".", code: "Period", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false };

  it("follows the layout's full stop", () => {
    expect(matchesBothSidesHotkey(key)).toBe(true);
    expect(matchesBothSidesHotkey({ ...key, code: "KeyE" })).toBe(true);
    expect(matchesBothSidesHotkey({ ...key, key: "ю" })).toBe(true);
    expect(matchesBothSidesHotkey({ ...key, key: "v" })).toBe(false);
  });

  it.each([{ metaKey: false }, { altKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }])(
    "leaves typing, other chords and held keys alone: %j",
    change => expect(matchesBothSidesHotkey({ ...key, ...change })).toBe(false),
  );

  it("leaves Control to Mac terminals and uses it elsewhere", () => {
    const control = { ...key, metaKey: false, ctrlKey: true };
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    expect(matchesBothSidesHotkey(control)).toBe(false);
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    expect(matchesBothSidesHotkey(control)).toBe(true);
  });
});
