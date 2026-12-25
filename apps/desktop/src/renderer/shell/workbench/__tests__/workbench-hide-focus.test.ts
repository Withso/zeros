// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../shared/ui/focus-navigation";
import { listenForComposerFocusRequests } from "../../../features/agent/composer-focus-handoff";
import { useWorkbenchHideFocusHandoff } from "../workbench-hide-focus";

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
let host: HTMLDivElement;
let root: Root;
let toggle: () => void;
let stopListening: () => void;
let owns: boolean;

/** The shell's chat column and side panel: the toggle hides the panel the way WorkbenchPane does. */
function Shell() {
  const [collapsed, setCollapsed] = useState(false);
  const noteToggle = useWorkbenchHideFocusHandoff(collapsed);
  toggle = () => {
    noteToggle();
    setCollapsed(value => !value);
  };
  return createElement("div", null,
    createElement("div", { "data-pane-root": "" },
      createElement("div", { id: "composer", contentEditable: true, tabIndex: 0, suppressContentEditableWarning: true })),
    createElement("div", {
      "data-zeros-column-3": "",
      ...(collapsed ? { inert: "" } : {}),
      "aria-hidden": collapsed,
    }, createElement("div", { id: "diff", tabIndex: 0 }), createElement("button", { id: "file" }, "file.ts")),
    createElement("button", { id: "chrome" }, "Toggle side panel"),
  );
}

const byId = (id: string) => document.getElementById(id)!;
const hidePanel = async () => {
  await act(async () => toggle());
  await settle();
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Shell)));
  owns = true;
  const composer = byId("composer");
  stopListening = listenForComposerFocusRequests(composer, () => owns, () => composer.focus());
});

afterEach(async () => {
  stopListening();
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("hiding the side panel", () => {
  it("hands the keyboard to the composer when focus was in a diff", async () => {
    byId("diff").focus();
    await hidePanel();
    expect(document.activeElement).toBe(byId("composer"));
  });

  it("hands the keyboard to the composer when focus was in the file list", async () => {
    byId("file").focus();
    await hidePanel();
    expect(document.activeElement).toBe(byId("composer"));
  });

  it("leaves focus alone when it was outside the panel", async () => {
    byId("chrome").focus();
    await hidePanel();
    expect(document.activeElement).toBe(byId("chrome"));
  });

  it("does not move focus while a dialog is open", async () => {
    byId("diff").focus();
    document.body.insertAdjacentHTML("beforeend", `<div role="dialog" data-state="open"></div>`);
    await hidePanel();
    expect(document.activeElement).not.toBe(byId("composer"));
  });

  it("leaves a chat that no longer owns the composer alone", async () => {
    owns = false;
    byId("diff").focus();
    await hidePanel();
    expect(document.activeElement).not.toBe(byId("composer"));
  });

  it("does nothing when the panel is shown again", async () => {
    byId("diff").focus();
    await hidePanel();
    byId("chrome").focus();
    await hidePanel();
    expect(document.activeElement).toBe(byId("chrome"));
  });
});

describe("the hide handoff wiring", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("records focus before every user toggle of the side panel", () => {
    expect(source("../../../app-shell.tsx")).toMatch(
      /const toggleWorkbench = React\.useCallback\(\(\) => \{\s*noteWorkbenchToggle\(\);\s*updateWorkbenchColumn\("toggle"\);/,
    );
  });

  it("lets the active chat's composer answer the request", () => {
    expect(source("../../../features/agent/agent-chat.tsx")).toContain("useComposerKeyboard({");
    expect(source("../../../features/agent/use-composer-keyboard.ts")).toMatch(
      /listenForComposerFocusRequests\(composerEditor\.view\.dom, \(\) => composerOwnsFocus\(\{/,
    );
  });
});
