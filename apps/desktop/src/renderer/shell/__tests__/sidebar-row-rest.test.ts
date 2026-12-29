// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import type { Workspace } from "../../platform/git";
import { markChatUnread, resetChatUnreadForTests } from "../../features/agent/chat-unread";
import { BLANK, useSessionsStore } from "../../features/agent/sessions-store";
import { TooltipProvider } from "../../shared/ui/primitives";
import { SidebarWorkspaceRow } from "../sidebar-workspace-row";

vi.mock("../../platform/git", async original => ({ ...await original<typeof import("../../platform/git")>(), gitChangeLineCounts: async () => ({ additions: 0, deletions: 0 }) }));
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const ORG = "11111111-1111-4111-8111-111111111111", HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const computer = { hostId: HOST, pairing: "a", name: "studio", connected: true };
type Place = "Local" | "Cloud" | "computer";
const workspace = (place: Place, n: number): Workspace => {
  const there = remoteWorkspaceRow({ hostId: HOST, workspaceId: id(n) }, { title: `row-${n}`, branch: "" }) as Workspace;
  return place === "computer" ? there : { ...there, id: `w${n}`, placement: undefined,
    path: place === "Cloud" ? cloudWorkspaceKey({ organizationId: ORG, workspaceId: id(n) }) : `/repo/w${n}` } as Workspace;
};
interface Item { place: Place; n: number }
const chatOf = ({ n }: Item) => `chat-${n}`;
const set = (item: Item, state: object) => useSessionsStore.getState().setSession(chatOf(item), { ...BLANK, agentId: "claude", ...state } as never);

let front = true;
let watched: Set<Element>;
let parents: Set<MutationObserver>;
let root: ReturnType<typeof createRoot>;
const NativeMutationObserver = globalThis.MutationObserver;
beforeEach(() => {
  front = true; watched = new Set(); parents = new Set();
  document.hasFocus = () => front;
  vi.stubGlobal("IntersectionObserver", class {
    observe(element: Element) { watched.add(element); }
    unobserve(element: Element) { watched.delete(element); }
    disconnect() { watched.clear(); }
  });
  vi.stubGlobal("MutationObserver", class extends NativeMutationObserver {
    observe(target: Node, options?: MutationObserverInit) { parents.add(this); super.observe(target, options); }
    disconnect() { parents.delete(this); super.disconnect(); }
  });
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.checkVisibility ??= () => true;
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = ""; vi.unstubAllGlobals(); resetChatUnreadForTests();
  useSessionsStore.setState(useSessionsStore.getInitialState());
});

const list = (items: Item[]) => createElement(TooltipProvider, { children: items.map(item => createElement(SidebarWorkspaceRow, {
  key: item.n, workspace: workspace(item.place, item.n), machine: item.place === "computer" ? computer : undefined,
  repositoryLead: false, grouped: true, active: false, project: null, chatIds: [chatOf(item)], onSelect() {}, onPrefetch() {},
})) });
const show = (items: Item[]) => act(async () => root.render(list(items)));
const come = (to: boolean) => act(async () => { front = to; window.dispatchEvent(new Event(to ? "focus" : "blur")); });
const words = () => [...document.querySelectorAll("[data-sidebar-status-word]")].map(word => `${word.textContent}${word.hasAttribute("data-resting") ? " (rests)" : ""}`);

describe.each<Place>(["Local", "Cloud", "computer"])("Working in a %s row", place => {
  const item = { place, n: 1 };

  it("rests with its loader while Zeros isn't in front, and moves when it is again", async () => {
    const frames = vi.spyOn(window, "requestAnimationFrame"), stopped = vi.spyOn(window, "cancelAnimationFrame");
    act(() => set(item, { status: "streaming" }));
    await show([item]);
    expect(words()).toEqual(["Working"]);
    // The word and the loader beside it.
    expect(watched.size).toBe(2);
    expect(frames).toHaveBeenCalled();
    await come(false);
    expect(words()).toEqual(["Working (rests)"]);
    expect(stopped).toHaveBeenCalled();
    frames.mockClear();
    await come(true);
    expect(words()).toEqual(["Working"]);
    expect(frames).toHaveBeenCalled();
    frames.mockRestore(); stopped.mockRestore();
  });

  it("starts at rest behind another app, and follows its status there and back", async () => {
    front = false;
    act(() => set(item, { status: "streaming" }));
    await show([item]);
    expect(words()).toEqual(["Working (rests)"]);
    await act(async () => set(item, { status: "streaming", pendingQuestions: [{ request: { blocking: true } }] }));
    expect(words()).toEqual(["Needs input"]);
    await act(async () => set(item, { status: "streaming" }));
    expect(words()).toEqual(["Working (rests)"]);
    await act(async () => { set(item, { status: "ready" }); markChatUnread(chatOf(item)); });
    expect(words()).toEqual(["Done"]);
    expect(watched.size).toBe(0);
    await act(async () => set(item, { status: "streaming" }));
    expect(words()).toEqual(["Working (rests)"]);
    await come(true);
    expect(words()).toEqual(["Working"]);
  });
});

it("holds nothing after 60 working rows were moved, folded away and removed", async () => {
  const items = Array.from({ length: 60 }, (_, n): Item => ({ place: (["Local", "Cloud", "computer"] as const)[n % 3]!, n }));
  act(() => items.forEach(item => set(item, { status: "streaming" })));
  await show(items);
  expect([watched.size, parents.size]).toEqual([120, 1]);
  // Dragged: the same rows in another order.
  await show([...items].reverse());
  expect([watched.size, parents.size]).toEqual([120, 1]);
  // Every watched element is one that is on screen.
  expect([...watched].every(element => element.isConnected)).toBe(true);
  await show(items.slice(0, 20));
  expect([watched.size, parents.size]).toEqual([40, 1]);
  await show([]);
  expect([watched.size, parents.size]).toEqual([0, 0]);
});
