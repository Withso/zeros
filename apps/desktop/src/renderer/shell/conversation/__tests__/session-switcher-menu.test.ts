// @vitest-environment jsdom

import { act, createElement, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../../shared/ui/primitives/dropdown-menu";
import { buildSessionTree } from "../../../state/session-tree";
import { useWorkspaceStore, type ChatThread } from "../../../state/store";
import { editChat } from "../../../state/cloud-chat-edits";
import { ParentMenu, RenameRow, SessionSwitcher, workspaceBadgeLabel } from "../session-switcher";

const natives = vi.hoisted(() => new Map<string, Array<{ id: string; ownerChatId: string; title: string; running: boolean }>>());
vi.mock("../../../features/agent/native-subagents", () => ({
  useNativeSubagents: (ids: readonly string[]) => ids.flatMap((id) => natives.get(id) ?? []),
}));

vi.mock("../../../features/agent/sessions-hooks", async original => ({
  ...await original<typeof import("../../../features/agent/sessions-hooks")>(), useAgentSessions: () => ({}), useOptionalAgentSessions: () => null,
}));
const remote = vi.hoisted(() => ({ rename: null as string | null }));
vi.mock("../../../state/use-remote-change", () => ({ useRemoteChange: (destination: string) => destination.startsWith("remote:") ? remote.rename : null }));
vi.mock("../../../state/cloud-chat-edits", () => ({ editChat: vi.fn() }));
import type { Workspace } from "../../../platform/git";

const chat = (id: string, extra: Partial<ChatThread> = {}): ChatThread => ({
  id, title: id, folder: "/repo", createdAt: 1, ...extra,
} as ChatThread);

vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function press(target: Element) {
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
}

describe("parent session menu", () => {
  it("expands a parent from its arrow without selecting it", () => {
    const tree = buildSessionTree([chat("root"), chat("kid", { parentChatId: "root", rootChatId: "root", createdAt: 2 })], "/repo");
    const onSelect = vi.fn();
    const node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    act(() => root!.render(createElement(DropdownMenu, { open: true },
      createElement(DropdownMenuTrigger, null, "open"),
      createElement(DropdownMenuContent, null,
        createElement(ParentMenu, { tree, folder: "/repo", activeId: "kid", onSelect })))));
    const arrow = document.querySelector('[data-session-row="root"] [role="button"]');
    expect(arrow).not.toBeNull();
    act(() => press(arrow!));
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-session-row="kid"]')).not.toBeNull();
  });
});

describe("native subagent rows", () => {
  it("expands a parent whose only descendants are native subagents", () => {
    const tree = buildSessionTree([chat("root")], "/repo");
    natives.set("root", [{ id: "sa", ownerChatId: "root", title: "Explore", running: false }]);
    const onSelect = vi.fn();
    const node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    try {
      act(() => root!.render(createElement(DropdownMenu, { open: true },
        createElement(DropdownMenuTrigger, null, "open"),
        createElement(DropdownMenuContent, null,
          createElement(ParentMenu, { tree, folder: "/repo", activeId: "root", onSelect })))));
      const arrow = document.querySelector('[data-session-row="root"] [role="button"]');
      expect(arrow?.className).not.toContain("invisible");
      expect(document.querySelector('[data-native-subagent="sa"]')).toBeNull();
      act(() => press(arrow!));
      const row = document.querySelector('[data-native-subagent="sa"]');
      expect(row?.textContent).toContain("Explore");
      act(() => press(row!));
      expect(onSelect).toHaveBeenCalledWith("root");
    } finally {
      natives.clear();
    }
  });
});

describe("workspace badge label", () => {
  const annex = { id: "ws_annex", path: "/ws/w-2-2", branch: "zeros/w-2-2", title: "Orchard Annex", parentWorkspaceId: "ws_parent" } as Workspace;
  it("names an archived child workspace by its title", () => {
    expect(workspaceBadgeLabel("/ws/w-2-2", [], [annex])).toBe("Orchard Annex");
    expect(workspaceBadgeLabel("/ws/w-2-2", [annex], [])).toBe("Orchard Annex");
    expect(workspaceBadgeLabel("/ws/gone", [], [annex])).toBe("gone");
  });
});

describe("rename row", () => {
  function mount(title: string) {
    const node = document.body.appendChild(document.createElement("div"));
    root = createRoot(node);
    act(() => root!.render(createElement(DropdownMenu, { open: true },
      createElement(DropdownMenuTrigger, null, "open"),
      createElement(DropdownMenuContent, null, createElement(RenameRow, { chat: chat("c1", { title }) })))));
    return document.querySelector<HTMLInputElement>("[data-session-rename]")!;
  }
  function type(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => { setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
  }
  const key = (input: HTMLInputElement, k: string) =>
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
  const blur = (input: HTMLInputElement) => act(() => { input.focus(); input.blur(); });

  it.each([
    ["on this Mac", "/repo", 1],
    ["on another computer that takes a name", "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", 1, "yes"],
    ["on one that takes none", "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", 0, null],
    ["on one that isn't connected", "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", 0, "not-connected"],
  ])("is only in the header's menu of a chat whose name can change: %s", (_where, folder, rows, there = null) => {
    remote.rename = there as string | null;
    useWorkspaceStore.setState({ chats: [chat("c1", { folder })], activeChatId: "c1" });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(createElement(SessionSwitcher, { folder, placement: "local", fallback: null })));
    act(() => { document.querySelector("[data-session-crumb]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
    expect(document.querySelectorAll("[data-session-rename]")).toHaveLength(rows);
  });

  it("saves a trimmed name once on Enter", () => {
    vi.mocked(editChat).mockClear();
    const input = mount("Old");
    act(() => input.focus());
    type(input, "  New name ");
    key(input, "Enter");
    expect(editChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(editChat).mock.calls[0]?.[2]).toEqual({ title: "New name" });
  });

  it("keeps the new name when the menu closes in the moment it is saved", () => {
    const names: unknown[] = [];
    // The chat has its new name, and the menu is gone before the field was drawn with it.
    function Header() {
      const [title, setTitle] = useState("Old"), [open, setOpen] = useState(true);
      useLayoutEffect(() => { if (title !== "Old") setOpen(false); }, [title]);
      vi.mocked(editChat).mockImplementation((_dispatch, _id, change) => { names.push(change); if ("title" in change) setTitle(change.title); });
      return open ? createElement(DropdownMenu, { open: true }, createElement(DropdownMenuTrigger, null, "open"),
        createElement(DropdownMenuContent, null, createElement(RenameRow, { chat: chat("c1", { title }) }))) : null;
    }
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(createElement(Header)));
    const input = document.querySelector<HTMLInputElement>("[data-session-rename]")!;
    act(() => input.focus());
    type(input, "New name");
    key(input, "Enter");
    vi.mocked(editChat).mockReset();
    expect(document.querySelector("[data-session-rename]")).toBeNull();
    expect(names).toEqual([{ title: "New name" }]);
  });

  it("Escape discards the draft", () => {
    vi.mocked(editChat).mockClear();
    const input = mount("Old");
    type(input, "Discard me");
    key(input, "Escape");
    blur(input);
    expect(editChat).not.toHaveBeenCalled();
  });

  it("saves the draft when the menu closes without a blur", () => {
    vi.mocked(editChat).mockClear();
    const input = mount("Old");
    type(input, "Outside click");
    act(() => root!.unmount());
    root = undefined;
    expect(vi.mocked(editChat).mock.calls[0]?.[2]).toEqual({ title: "Outside click" });
  });

  it("Escape then close saves nothing", () => {
    vi.mocked(editChat).mockClear();
    const input = mount("Old");
    type(input, "Discard me");
    key(input, "Escape");
    act(() => root!.unmount());
    root = undefined;
    expect(editChat).not.toHaveBeenCalled();
  });

  it("Escape cancels even when the menu closes before the field sees the key", () => {
    vi.mocked(editChat).mockClear();
    const input = mount("Old");
    type(input, "Discard me");
    const closeFirst = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      act(() => root!.unmount());
      root = undefined;
    };
    document.addEventListener("keydown", closeFirst, true);
    try {
      key(input, "Escape");
    } finally {
      document.removeEventListener("keydown", closeFirst, true);
    }
    expect(editChat).not.toHaveBeenCalled();
  });

  it("ignores an empty name", () => {
    vi.mocked(editChat).mockClear();
    const input = mount("Old");
    type(input, "   ");
    blur(input);
    expect(editChat).not.toHaveBeenCalled();
    expect(input.value).toBe("Old");
  });
});
