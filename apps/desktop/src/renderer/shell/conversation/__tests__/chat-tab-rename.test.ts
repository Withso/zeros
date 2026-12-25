// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { ChatThread } from "../../../state/store";
import { ChatTabs } from "../chat-tabs";

const names = vi.hoisted(() => ({ may: null as string | null }));
vi.mock("../../../features/remote-hosts/use-remote-change", () => ({ useRemoteChange: (id: string) => id.startsWith("remote:") ? names.may : null }));
vi.mock("../../../state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null, folder: null }) }));
vi.mock("../chat-history-menu", () => ({ ChatHistoryMenu: () => null }));
vi.mock("../new-chat-menu", () => ({ NewChatMenu: () => null }));
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const target = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" };
const there = { id: remoteScopedId(target, "33333333-3333-4333-8333-333333333333"), folder: remoteWorkspaceKey(target) };
const here = { id: "chat-1", folder: "/repo/w1" };

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  names.may = null;
  // jsdom has none of these.
  Element.prototype.checkVisibility ??= () => true;
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });

const nothing = () => {};
async function menu(where: typeof here, readOnly = false) {
  const chat = { ...where, agentId: "codex", agentName: "Codex", title: "Work", kind: "chat", createdAt: 1, updatedAt: 1 } as ChatThread;
  act(() => root.render(createElement(TooltipProvider, { children: createElement(ChatTabs, {
    key: `${where.id} ${names.may} ${readOnly}`, readOnly, workspaceFolder: chat.folder, paneId: "pane", chats: [chat], activeChatId: chat.id, historyChats: [], showSyntheticUntitled: false,
    onSelectUntitled: nothing, onSelectChat: nothing, onPrefetchChat: nothing, onCloseTab: nothing, onRestoreChat: nothing, onSplit: nothing, canSplitRight: false, canSplitDown: false,
  }) })));
  await act(async () => { document.querySelector("[data-chat-tab]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
  return [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent!.startsWith("Rename"));
}
const field = () => document.querySelector("[data-chat-tab] input, input[aria-label]");

it("renames a chat on another computer from its tab for whoever may, and says why it can't now", async () => {
  expect(await menu(there)).toBeUndefined();
  names.may = "not-connected";
  const greyed = await menu(there);
  expect(greyed?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => { greyed!.click(); });
  expect(field()).toBeNull();
  names.may = "yes";
  const item = await menu(there);
  expect(item?.getAttribute("aria-disabled")).not.toBe("true");
  await act(async () => { item!.click(); });
  expect(field()).toBeTruthy();
  expect(await menu(there, true)).toBeUndefined();
  names.may = null;
  expect((await menu(here))?.getAttribute("aria-disabled")).not.toBe("true");
});
