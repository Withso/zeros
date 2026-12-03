// @vitest-environment jsdom
import { createElement as h, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { selectTerminalPanelLayout, useTerminalPanelLayoutStore } from "../terminal-panel-layout";
import { TERMINAL_PANEL_HEIGHT_VAR, TerminalPanelResizer } from "../terminal-panel-resizer";

// The resizer applies the stored height from a layout effect, and React
// attaches a parent's ref only after its children's layout effects. A
// container that mounts in the same commit as the panel, as the side column
// does when it returns from read-only history, is still null there.
function Container({ scope }: { scope: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  return h(
    "div",
    { ref: containerRef },
    h(TerminalPanelResizer, { containerRef, scope }),
    h("div", { "data-terminal-panel": "", id: "panel" }),
  );
}

afterEach(() => {
  useTerminalPanelLayoutStore.setState(useTerminalPanelLayoutStore.getInitialState(), true);
  localStorage.clear();
  document.body.replaceChildren();
});

describe("terminal panel height on mount", () => {
  it("applies the workspace's stored height on mount and on A → B → C → A switches", () => {
    const personal = "/terminal-fixtures/personal";
    const organizationLocal = "/terminal-fixtures/organization-local";
    const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    useTerminalPanelLayoutStore.getState().setHeightPct(37, personal);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const height = (scope: string) => {
      flushSync(() => root.render(h(Container, { scope })));
      const panel = document.querySelector<HTMLElement>("#panel")!;
      return panel.style.getPropertyValue(TERMINAL_PANEL_HEIGHT_VAR);
    };
    try {
      expect(height(personal)).toBe("37%");
      expect(height(organizationLocal)).toBe("50%");
      useTerminalPanelLayoutStore.getState().setHeightPct(63, cloud);
      expect(height(cloud)).toBe("63%");
      expect(height(personal)).toBe("37%");
    } finally {
      root.unmount();
    }
  });

  it("uses the legacy shared layout as a default and persists bounded overrides across reload", async () => {
    localStorage.setItem("zeros:terminal-panel:layout-v2", JSON.stringify({ expanded: false, heightPct: 37 }));
    const reload = async () => {
      vi.resetModules();
      return import("../terminal-panel-layout");
    };
    const initial = await reload();
    const { setExpanded, setHeightPct } = initial.useTerminalPanelLayoutStore.getState();
    const { openWorkbenchTerminal } = await import("../../workbench/open-terminal");
    const newWorkspace = "/work/new";
    expect(selectTerminalPanelLayout(initial.useTerminalPanelLayoutStore.getState(), newWorkspace))
      .toEqual({ expanded: false, heightPct: 37 });
    openWorkbenchTerminal(newWorkspace, { terminalId: "pty-fixture", title: "Terminal", placement: "panel" });
    expect(selectTerminalPanelLayout(initial.useTerminalPanelLayoutStore.getState(), newWorkspace))
      .toEqual({ expanded: true, heightPct: 37 });
    for (let i = 0; i < 200; i++) setHeightPct(55, `/work/folder-${i}`);
    setHeightPct(64, "/work/personal");
    setExpanded(true, "/work/personal");
    const reopened = await reload();
    const state = () => reopened.useTerminalPanelLayoutStore.getState();
    const layout = (scope: string) => selectTerminalPanelLayout(state(), scope);
    expect(state().layouts.size).toBe(200);
    expect(layout("/work/folder-0")).toEqual({ expanded: false, heightPct: 37 });
    expect(layout("/work/personal")).toEqual({ expanded: true, heightPct: 64 });
    expect(layout(newWorkspace)).toEqual({ expanded: false, heightPct: 37 });
    state().clearFolders((scope) => scope === "/work/personal");
    const cleared = await reload();
    expect(cleared.useTerminalPanelLayoutStore.getState().layouts.has("/work/personal")).toBe(false);
  });
});
