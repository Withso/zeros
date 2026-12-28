// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(async () => undefined),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
  nativeInvoke: native.invoke,
  nativeListen: async (event: string, listener: (payload: unknown) => void) => {
    const set = native.listeners.get(event) ?? new Set();
    native.listeners.set(event, set.add(listener));
    return () => set.delete(listener);
  },
}));

import { useIframeWebview, type UseIframeWebviewResult } from "../use-iframe-webview";

const FRAME = "zeros-browser-tab-1";
const ONE = "https://a.example/1", TWO = "https://a.example/2", THREE = "https://a.example/3";
let root: Root;
let webview: UseIframeWebviewResult;

function Probe() {
  webview = useIframeWebview({ initialUrl: ONE, frameName: FRAME });
  return createElement("iframe", {
    key: webview.frameNavigationKey,
    ref: webview.ref,
    name: FRAME,
    src: webview.frameSrc,
  });
}
const emit = (event: string, payload: object) =>
  act(async () => {
    for (const listener of native.listeners.get(event) ?? []) listener({ frameName: FRAME, ...payload });
  });
const arrive = (url: string) => emit("browser-frame-navigated", { url, title: "Page", loading: false });
const held = (ask: object) => emit("browser-frame-leave", ask);
const controls = () =>
  native.invoke.mock.calls.filter(([command]) => command === "browser:control-iframe").map(([, args]) => args);

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.listeners.clear();
  native.invoke.mockReset();
  native.invoke.mockResolvedValue({ ok: true });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  // On the second of three pages, so Back and Forward both lead somewhere.
  await arrive(ONE);
  for (const url of [TWO, THREE]) {
    await act(async () => webview.navigate(url));
    await arrive(url);
  }
  await act(async () => webview.back());
  await arrive(TWO);
  native.invoke.mockClear();
});
afterEach(() => act(async () => root.unmount()));

describe("a page that holds back an action", () => {
  it.each([
    ["navigate", () => webview.navigate("https://a.example/new"), "https://a.example/new"],
    ["back", () => webview.back(), ONE],
    ["forward", () => webview.forward(), THREE],
    ["reload", () => webview.reload(), TWO],
  ] as const)("keeps its address after %s, and Leave repeats it", async (action, run, target) => {
    const url = action === "navigate" ? { url: target } : {};
    await act(async () => run());
    expect(webview.state.isLoading).toBe(true);
    await held({ action, ...url });
    expect(webview.leaveAsk).toMatchObject({ action });
    expect(webview.state).toMatchObject({ currentUrl: TWO, isLoading: false, canGoBack: true, canGoForward: true });

    await act(async () => webview.leave());
    expect(webview.leaveAsk).toBeNull();
    expect(controls()).toEqual([
      { frameName: FRAME, action, ...url },
      { frameName: FRAME, action, ...url, leave: true },
    ]);
    expect(webview.state).toMatchObject({ currentUrl: target, isLoading: true });
    await arrive(target);
    expect(webview.state).toMatchObject({ currentUrl: target, isLoading: false, canGoBack: target !== ONE });
    // It went on in the same page's frame.
    expect(webview.frameNavigationKey).toBe(0);
  });

  it("stays where it was after Stay, with its history", async () => {
    await act(async () => webview.navigate("https://a.example/new"));
    await held({ action: "navigate", url: "https://a.example/new" });
    await act(async () => webview.stay());
    expect(webview.leaveAsk).toBeNull();
    expect(controls()).toHaveLength(1);
    await act(async () => webview.forward());
    expect(webview.state.currentUrl).toBe(THREE);
  });

  it("repeats an action once, however fast Leave is clicked", async () => {
    await act(async () => webview.reload());
    await held({ action: "reload" });
    await act(async () => {
      webview.leave();
      webview.leave();
    });
    expect(controls()).toHaveLength(2);
  });

  it("always leaves: a page that still holds on is replaced", async () => {
    await act(async () => webview.back());
    await held({ action: "back" });
    native.invoke.mockResolvedValue({ ok: false });
    await act(async () => webview.leave());
    expect(webview.frameNavigationKey).toBe(1);
    expect(webview.frameSrc).toBe(ONE);
  });
});

describe("a page that started to leave by itself", () => {
  it("follows its link and sends its form with Leave", async () => {
    await held({ action: "navigate", url: "https://b.example/", fromPage: true });
    expect(webview.state).toMatchObject({ currentUrl: TWO, isLoading: false });
    await act(async () => webview.leave());
    await held({ action: "form", url: "https://b.example/save", fromPage: true });
    await act(async () => webview.leave());
    expect(controls()).toEqual([
      { frameName: FRAME, action: "navigate", url: "https://b.example/", leave: true },
      { frameName: FRAME, action: "form" },
    ]);
  });

  const step = (back: boolean, forward: boolean) => held({ action: "history", back, forward, fromPage: true });

  it.each([
    ["back", () => webview.forward(), THREE, true, false, TWO],
    ["forward", () => webview.back(), ONE, false, true, TWO],
  ] as const)("goes %s when its history leads nowhere else", async (action, go, from, back, forward, to) => {
    await act(async () => go());
    await arrive(from);
    native.invoke.mockClear();
    await step(back, forward);
    expect(webview.leaveAsk).toMatchObject({ action });
    await act(async () => webview.leave());
    expect(controls()).toEqual([{ frameName: FRAME, action, leave: true }]);
    expect(webview.state.currentUrl).toBe(to);
  });

  it("never offers a step that could go the wrong way", async () => {
    // The tab knows both ways; then only the page knows the way back.
    await step(true, true);
    await step(true, false);
    expect(webview.leaveAsk).toBeNull();
    await act(async () => webview.back());
    await arrive(ONE);
    await step(true, true);
    expect(webview.leaveAsk).toBeNull();
    // A page that says nothing about its ways: the tab's own history is enough.
    await held({ action: "history", fromPage: true });
    expect(webview.leaveAsk).toMatchObject({ action: "forward" });
  });
});

it("ends the card when the page goes or crashes, and never takes another tab's", async () => {
  await held({ frameName: "zeros-browser-other", action: "reload" });
  expect(webview.leaveAsk).toBeNull();
  for (const event of ["browser-frame-leave-settled", "browser-frame-crashed"]) {
    await held({ action: "reload" });
    expect(webview.leaveAsk).not.toBeNull();
    await emit(event, { frameName: "zeros-browser-other" });
    expect(webview.leaveAsk).not.toBeNull();
    await emit(event, {});
    expect(webview.leaveAsk).toBeNull();
  }
});

it("ignores a malformed question", async () => {
  for (const ask of [
    { action: "delete" },
    { action: "navigate" },
    { action: "navigate", url: "javascript:alert(1)" },
    { action: "form", url: 5 },
  ]) await held(ask);
  expect(webview.leaveAsk).toBeNull();
});
