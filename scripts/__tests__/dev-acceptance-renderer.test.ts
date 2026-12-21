// @vitest-environment jsdom
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/renderer/shared/ui/primitives/dropdown-menu";
import { ParentMenu } from "@/renderer/shell/conversation/session-switcher";
import { buildSessionTree } from "@/renderer/state/session-tree";
import type { ChatThread } from "@/renderer/state/store";
import inspect from "../dev-acceptance/renderer-probe.cjs";

let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue([new DOMRect(0, 0, 1, 1)] as unknown as DOMRectList);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function render(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(element));
}

function probe(action: string, value: unknown = null) {
  let result: unknown;
  act(() => { result = inspect(action, value); });
  return result;
}

it("creates a parent session and opens that exact peer session from the collapsed breadcrumb menu", () => {
  const folder = "/fixture";
  const chat = (id: string, createdAt: number) => ({ id, title: id, folder, createdAt }) as ChatThread;
  function SessionFixture() {
    const [activeId, select] = useState("first");
    const [chats, setChats] = useState([chat("first", 1), chat("peer", 2)]);
    function addParent() {
      setChats(previous => [...previous, chat("new", 3)]);
      select("new");
    }
    return createElement("nav", { "data-session-switcher": "" },
      createElement(DropdownMenu, null,
        createElement(DropdownMenuTrigger, { asChild: true },
          createElement("button", { "data-session-crumb": activeId }, activeId)),
        createElement(DropdownMenuContent, null,
          createElement(ParentMenu, { tree: buildSessionTree(chats, folder), folder, activeId, onSelect: select, onNewParent: addParent }))),
      createElement("div", { "data-agent-message": "" }, createElement("p", null, "Marker")));
  }
  render(createElement(SessionFixture));

  expect(probe("active-chat")).toBe("first");
  expect(probe("new-chat")).toBe(false);
  expect(document.querySelector("[data-session-switcher] [role=menu]")).toBeNull();
  expect(document.querySelector("[role=menu] [data-session-new-parent]")).not.toBeNull();
  expect(document.querySelector('[data-session-row="new"]')).toBeNull();
  expect(probe("new-chat")).toBe(true);
  expect(probe("active-chat")).toBe("new");
  expect(probe("reply", { chatId: "peer", marker: "Marker" })).toBe(false);
  expect(probe("open-chat", "peer")).toBe(false);
  expect(document.querySelector('[role=menu] [data-session-row="new"]')).not.toBeNull();
  expect(probe("open-chat", "peer")).toBe(false);
  expect(probe("open-chat", "peer")).toBe(true);
  expect(probe("reply", { chatId: "peer", marker: "Marker" })).toBe(true);
});

it("requires a remote-backed Home workspace to test cross-device history", () => {
  document.body.innerHTML = `
    <button aria-label="Open Home" data-dashboard-workspace="local"></button>
    <button aria-label="Open Home" data-dashboard-workspace="cloud">
      <span role="img" aria-label="Cloud workspace"></span>
    </button>`;
  expect(inspect("open-workspace", "Home")).toBe("cloud");
  document.querySelector('[data-dashboard-workspace="cloud"]')!.remove();
  expect(inspect("open-workspace", "Home")).toBeNull();
});

it("confirms the exact cloud owner through the organization switcher before advancing", () => {
  function OwnerFixture() {
    const [owner, select] = useState("Personal");
    return createElement(DropdownMenu, null,
      createElement(DropdownMenuTrigger, { "aria-label": "Switch organization" }, owner),
      createElement(DropdownMenuContent, null, ...["Fixture", "Fixture Demo"].map(name =>
        createElement(DropdownMenuItem, { key: name, onSelect: () => select(name) },
          createElement("span", null, name), createElement("span", { "aria-hidden": true }, "New")))));
  }
  render(createElement(OwnerFixture));

  expect(probe("select-organization", "Fixture")).toBe(false);
  expect(probe("select-organization", "Fixture")).toBe(false);
  expect(probe("select-organization", "Fixture")).toBe(true);
});

it("opens exactly the seeded Cloud key even when the first chat has changed its title", () => {
  const key = "cloud://org/selected";
  const clicked = vi.fn();
  for (const id of ["cloud://other/selected", key]) {
    const row = document.createElement("div");
    row.dataset.dashboardWorkspace = id;
    row.innerHTML = '<button aria-label="Open Untitled"></button><span role="img" aria-label="Cloud"></span>';
    row.onclick = () => clicked(id);
    document.body.append(row);
  }
  expect(inspect("open-shared", key)).toBe(key);
  expect(clicked.mock.calls).toEqual([[key]]);
});
