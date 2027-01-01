// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ChatThread } from "../../../state/store";
import type { AgentMessage } from "../use-agent-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const offered = vi.hoisted(() => ({ item: null as null | { fork: () => void; warm: () => void; disabled: boolean; disabledReason: string | null } }));
vi.mock("../fork-to-workspace", () => ({ useForkToWorkspace: (chat: unknown) => (chat ? offered.item : null) }));

const reset = vi.hoisted(() => vi.fn());
vi.mock("@/renderer/platform/turns", async importOriginal => ({
  ...await importOriginal<typeof import("@/renderer/platform/turns")>(),
  turnReset: reset,
}));

const { TurnFooter } = await import("../turn-footer");
const { ActionsCtx } = await import("../sessions-context");
const { BLANK, useSessionsStore } = await import("../sessions-store");
const { useWorkspaceStore } = await import("../../../state/workspace-store");
const { TooltipProvider } = await import("../../../shared/ui/primitives/tooltip");

const text = (role: "user" | "agent", id: string): AgentMessage => ({ kind: "text", role, id, text: id, createdAt: 1 }) as AgentMessage;
const messages = [text("user", "p1"), text("agent", "a1"), text("user", "p2"), text("agent", "a2")];

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
  useWorkspaceStore.setState({ chats: [{ id: "c", folder: "/w", title: "Chat" } as ChatThread] });
  useSessionsStore.setState({ sessions: { c: { ...BLANK, status: "ready", messages } }, pendingLocalTurns: {} });
  offered.item = { fork: vi.fn(), warm: vi.fn(), disabled: false, disabledReason: null };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

/** The labels in "Turn actions" under the answer to `promptId`. */
function menu(promptId: string): HTMLElement[] {
  const footer = createElement(TurnFooter, {
    key: promptId, folder: "/w", chatId: "c", turnId: promptId, threadTailKey: null, promptId, events: [text("agent", promptId.replace("p", "a"))],
    startedAt: 1, live: false, isLastTurn: promptId === "p2", onFork: () => {},
  } as Parameters<typeof TurnFooter>[0] & { key: string });
  act(() => root.render(createElement(TooltipProvider, null, createElement(ActionsCtx.Provider, { value: {} as never }, footer))));
  const trigger = host.querySelector<HTMLElement>('[aria-label="Turn actions"]')!;
  act(() => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}
const labels = (items: HTMLElement[]) => items.map((item) => item.textContent);

it("offers a new workspace under the latest finished answer only", () => {
  const items = menu("p2");
  expect(labels(items)).toEqual(["Fork to new tab", "Fork to new workspace", "Reset chat"]);
  expect(offered.item!.warm).not.toHaveBeenCalled();
  act(() => items[1].focus());
  expect(offered.item!.warm).toHaveBeenCalled();
  act(() => items[1].click());
  expect(offered.item!.fork).toHaveBeenCalledOnce();
  // The files are today's, which an older answer never saw.
  expect(labels(menu("p1"))).toEqual(["Fork to new tab", "Reset chat"]);
});

it("stays under the last finished answer, with its reason, while a later turn runs", () => {
  useSessionsStore.getState().patchSession("c", { status: "streaming" });
  offered.item = { fork: vi.fn(), warm: vi.fn(), disabled: false, disabledReason: "Agent is working" };
  const items = menu("p1");
  expect(labels(items)).toEqual(["Fork to new tab", "Fork to new workspace", "Reset chat"]);
  expect(items[1].getAttribute("aria-disabled")).toBe("true");
});

it("leaves the menu as it was where a fork to a workspace isn't offered", () => {
  offered.item = null;
  expect(labels(menu("p2"))).toEqual(["Fork to new tab", "Reset chat"]);
});

it("keeps unsaved drafts when resetting a turn restores, merges and deletes files", async () => {
  const { editorDraftJournal, editorDraftKey } = await import("../../../shell/workbench/tabs/code-editor/draft-journal");
  const journal = editorDraftJournal();
  const applied = ["restored", "merged", "deleted"].map(result => ({ path: result + ".ts", result }));
  const drafts = applied.map(({ path }) => ({
    key: editorDraftKey("/w", path)!, base: "before", draft: "my unsaved edit", updatedAt: Date.now(),
  }));
  await Promise.all(drafts.map(entry => journal.write(entry)));
  reset.mockResolvedValueOnce({ applied, conflicts: [], skipped: [], resetId: "reset" });
  const items = menu("p2");
  await act(async () => {
    items.find(item => item.textContent === "Reset chat")!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  act(() => document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!.click());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-keyshortcuts]')!.click());
  expect(reset).toHaveBeenCalledWith({ chatId: "c", turnId: "p2", mode: "filesAndTranscript" });
  expect(await Promise.all(drafts.map(entry => journal.read(entry.key)))).toEqual(drafts);
});
