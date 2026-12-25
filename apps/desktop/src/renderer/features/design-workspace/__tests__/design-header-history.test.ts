// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { DesignDirectoryPill } from "../design-directory-pill";
import {
  answerWaitingDesignHistory,
  dispatchFocusedDesignHistory,
  isDesignHistoryFocusOwner,
  registerDesignHistoryCommand,
} from "../state/design-history-commands";

let toolbar: HTMLDivElement;
let surface: HTMLElement;
let root: Root;
const cleanup: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The workbench renders the Design header into its toolbar slot, a sibling of
  // the frame body that holds the Design surface: the header is never inside it.
  toolbar = document.createElement("div");
  toolbar.setAttribute("data-workbench-toolbar", "");
  surface = document.createElement("section");
  surface.setAttribute("data-design-workspace-surface", "");
  document.body.append(toolbar, surface);
  root = createRoot(toolbar);
});

afterEach(() => {
  act(() => root.unmount());
  for (const run of cleanup.splice(0)) run();
  toolbar.remove();
  surface.remove();
  vi.unstubAllGlobals();
});

function header(workspaceId: string) {
  act(() => root.render(createElement(TooltipProvider, null, createElement(DesignDirectoryPill, {
    workspaceId, active: true, panelVisible: false, onTogglePanel: () => {},
    directory: { menu: null }, zoomActionsRef: { current: null },
  }))));
  return toolbar.querySelector<HTMLButtonElement>('button[aria-label="Toggle properties panel"]')!;
}

it("keeps Command-Z on the Design document after a header button takes focus", () => {
  const run = vi.fn();
  cleanup.push(registerDesignHistoryCommand({ workspaceId: "ws", root: surface, isCurrent: () => true, run }));
  const toggle = header("ws");
  toggle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  toggle.focus();
  expect(document.activeElement).toBe(toggle);

  expect(isDesignHistoryFocusOwner("ws")).toBe(true);
  expect(dispatchFocusedDesignHistory("undo")).toBe(true);
  expect(run).toHaveBeenCalledWith("undo");
});

it("never hands another workspace's header to this document's history", () => {
  const run = vi.fn();
  cleanup.push(registerDesignHistoryCommand({ workspaceId: "ws", root: surface, isCurrent: () => true, run }));
  header("other").focus();
  expect(isDesignHistoryFocusOwner("ws")).toBe(false);
  expect(dispatchFocusedDesignHistory("undo")).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it("lets a change that still waits answer an undo before the saved history", () => {
  const run = vi.fn();
  const waiting = vi.fn(() => true);
  cleanup.push(registerDesignHistoryCommand({ workspaceId: "ws", root: surface, isCurrent: () => true, run }));
  const stop = answerWaitingDesignHistory("ws", waiting);
  const toggle = header("ws");
  toggle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  toggle.focus();
  expect(dispatchFocusedDesignHistory("undo")).toBe(true);
  expect(waiting).toHaveBeenCalledWith("undo");
  expect(run).not.toHaveBeenCalled();
  waiting.mockReturnValue(false);
  dispatchFocusedDesignHistory("redo");
  expect(run).toHaveBeenCalledWith("redo");
  stop();
  dispatchFocusedDesignHistory("undo");
  expect(waiting).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(2);
});
