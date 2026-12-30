// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(async () => true),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  dispatch: vi.fn(),
}));

vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  nativeListen: vi.fn(async (event: string, handler: (payload: unknown) => void) => {
    let set = native.listeners.get(event);
    if (!set) native.listeners.set(event, (set = new Set()));
    set.add(handler);
    return () => set!.delete(handler);
  }),
}));
vi.mock("../../../state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/store")>()),
  useWorkspaceStore: Object.assign(() => undefined, {
    getState: () => ({ workbenchByScope: {}, dispatch: native.dispatch }),
  }),
}));

import {
  browserFramePermissionPolicy,
  parseFramePermissionAsk,
  parseFramePermissionBlocked,
  parseFramePopup,
  useIframeFrameAsks,
} from "../browser-frame-asks";
import { BrowserNoticeHostContext } from "../browser-frame-notices";
import {
  browserNoticeTabHost,
  browserNotices,
  closeBrowserNotice,
  resetBrowserNoticesForTests,
  runBrowserNoticeAction,
} from "../browser-notice-store";

const SCOPE = "/Users/dev/web";
const ELSEWHERE = "remote://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002";
const FRAME = "zeros-browser-tab-1";
const HOST = browserNoticeTabHost(SCOPE, "tab-1");

function emit(event: string, payload: unknown): void {
  for (const handler of native.listeners.get(event) ?? []) handler(payload);
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const reload = vi.fn();

function Probe(props: { pageUrl: string; scope?: string; frameName?: string }) {
  useIframeFrameAsks({
    electron: true,
    frameName: props.frameName ?? FRAME,
    scope: props.scope ?? SCOPE,
    pageUrl: props.pageUrl,
    reload,
  });
  return null;
}

async function render(props: { pageUrl: string; scope?: string; frameName?: string }) {
  container ??= document.createElement("div");
  root ??= createRoot(container);
  await act(async () => {
    root!.render(
      createElement(
        BrowserNoticeHostContext.Provider,
        { value: { scope: SCOPE, tabId: "tab-1" } },
        createElement(Probe, props),
      ),
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetBrowserNoticesForTests();
  native.listeners.clear();
  native.invoke.mockClear();
  native.dispatch.mockClear();
  reload.mockClear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container = null;
});

const ask = {
  id: "frame-permission-1",
  origin: "http://localhost:5173",
  kinds: ["camera", "microphone"],
  frameNames: [FRAME],
};

describe("preview frame asks", () => {
  it("names the devices and answers Allow with exactly what it showed", async () => {
    await render({ pageUrl: "http://localhost:5173/call" });
    await act(async () => emit("browser-frame-permission", ask));
    const [card] = browserNotices(HOST);
    expect(card).toMatchObject({
      title: "localhost:5173 wants to use your camera and microphone",
      tone: "warn",
    });
    expect(card!.actions?.map((action) => action.label)).toEqual(["Deny", "Allow"]);
    await act(async () => runBrowserNoticeAction(HOST, card!.id, 1));
    expect(native.invoke).toHaveBeenCalledWith("browser:frame-permission-answer", {
      id: ask.id,
      allow: true,
      kinds: ["camera", "microphone"],
    });
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("treats closing the card as Deny, and drops it when main settles the ask", async () => {
    await render({ pageUrl: "http://localhost:5173/" });
    await act(async () => emit("browser-frame-permission", { ...ask, kinds: ["camera"] }));
    await act(async () => closeBrowserNotice(HOST, browserNotices(HOST)[0]!.id));
    expect(native.invoke).toHaveBeenCalledWith("browser:frame-permission-answer", {
      id: ask.id,
      allow: false,
      kinds: ["camera"],
    });

    await act(async () => emit("browser-frame-permission", { ...ask, id: "frame-permission-2" }));
    expect(browserNotices(HOST)).toHaveLength(1);
    await act(async () => emit("browser-frame-permission-settled", { id: "frame-permission-2" }));
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("leaves a newer ask's card when a late reply settles an older one", async () => {
    await render({ pageUrl: "http://localhost:5173/" });
    let reply!: (value: boolean) => void;
    native.invoke.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (reply = resolve)),
    );
    await act(async () => emit("browser-frame-permission", ask));
    await act(async () => runBrowserNoticeAction(HOST, browserNotices(HOST)[0]!.id, 0));
    // Main settled the first ask and the page asked again before the reply.
    await act(async () => emit("browser-frame-permission-settled", { id: ask.id }));
    await act(async () =>
      emit("browser-frame-permission", { ...ask, id: "frame-permission-2", kinds: ["camera"] }),
    );
    await act(async () => reply(true));
    expect(browserNotices(HOST).map((card) => card.title)).toEqual([
      "localhost:5173 wants to use your camera",
    ]);
    // A settle for the old ask, arriving late too, leaves it as well.
    await act(async () => emit("browser-frame-permission-settled", { id: ask.id }));
    expect(browserNotices(HOST)).toHaveLength(1);
    await act(async () => emit("browser-frame-permission-settled", { id: "frame-permission-2" }));
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("shows nothing for another tab's frame and drops a card main moved away", async () => {
    await render({ pageUrl: "http://localhost:5173/" });
    await act(async () => emit("browser-frame-permission", { ...ask, frameNames: ["zeros-browser-tab-2"] }));
    expect(browserNotices(HOST)).toEqual([]);
    await act(async () => emit("browser-frame-permission", ask));
    expect(browserNotices(HOST)).toHaveLength(1);
    await act(async () => emit("browser-frame-permission", { ...ask, frameNames: ["zeros-browser-tab-2"] }));
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("says location was blocked and how to fix a macOS camera block", async () => {
    await render({ pageUrl: "http://localhost:5173/" });
    await act(async () =>
      emit("browser-frame-permission-blocked", {
        origin: "http://localhost:5173",
        kinds: ["location"],
        reason: "page",
        frameNames: [FRAME],
      }),
    );
    await act(async () =>
      emit("browser-frame-permission-blocked", {
        origin: "http://localhost:5173",
        kinds: ["camera"],
        reason: "system",
        frameNames: [FRAME],
      }),
    );
    expect(browserNotices(HOST).map((card) => [card.title, card.description])).toEqual([
      ["Location was blocked for localhost:5173", "Pages in Zeros can’t use your location."],
      ["localhost:5173 wants to use your camera", "Turn on camera access for Zeros in System Settings."],
    ]);
  });

  it("opens a popup in a preview tab of the same workspace on request", async () => {
    await render({ pageUrl: "https://staging.acme.dev/login" });
    await act(async () =>
      emit("browser-frame-popup", { url: "https://accounts.acme.dev/oauth", frameNames: [FRAME] }),
    );
    const [card] = browserNotices(HOST);
    expect(card).toMatchObject({
      title: "staging.acme.dev tried to open a new window",
      description: "accounts.acme.dev/oauth",
    });
    expect(native.dispatch).not.toHaveBeenCalled();
    await act(async () => runBrowserNoticeAction(HOST, card!.id, 0));
    expect(native.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "ADD_WORKBENCH_TAB",
        scope: SCOPE,
        tab: expect.objectContaining({ type: "browser", url: "https://accounts.acme.dev/oauth" }),
      }),
    );
    expect(browserNotices(HOST)).toEqual([]);
  });

  it("offers no tab where Browser is unavailable", async () => {
    await render({ pageUrl: "https://staging.acme.dev/", scope: "cloud://org-1/ws-1" });
    await act(async () =>
      emit("browser-frame-popup", { url: "https://accounts.acme.dev/oauth", frameNames: [FRAME] }),
    );
    expect(browserNotices(HOST)[0]?.actions).toBeUndefined();
  });

  it("shows a crash until Reload or the page changes, and again for a new crash", async () => {
    await render({ pageUrl: "http://localhost:3000/" });
    await act(async () => emit("browser-frame-crashed", { frameName: "zeros-browser-tab-2" }));
    expect(browserNotices(HOST)).toEqual([]);
    await act(async () => emit("browser-frame-crashed", { frameName: FRAME }));
    const [card] = browserNotices(HOST);
    expect(card).toMatchObject({ title: "This page crashed", tone: "error" });
    await act(async () => runBrowserNoticeAction(HOST, card!.id, 0));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(browserNotices(HOST)).toEqual([]);

    await act(async () => emit("browser-frame-crashed", { frameName: FRAME }));
    expect(browserNotices(HOST)).toHaveLength(1);
    await render({ pageUrl: "http://localhost:3000/other" });
    expect(browserNotices(HOST)).toEqual([]);
  });
});

it("says why a page of a workspace elsewhere went no further, in that tab only", async () => {
  await render({ pageUrl: "https://shop.example/", scope: ELSEWHERE });
  await act(async () => emit("browser-frame-elsewhere", { frameName: "zeros-browser-other" }));
  expect(browserNotices(HOST)).toEqual([]);
  await act(async () => { for (const _ of [1, 2]) emit("browser-frame-elsewhere", { frameName: FRAME }); });
  expect(browserNotices(HOST)).toMatchObject([{ tone: "error", title: "Previews aren’t available on other computers yet" }]);
});

describe("preview frame event parsing", () => {
  it("rejects malformed events from main", () => {
    expect(parseFramePermissionAsk({ ...ask, kinds: ["media"] })).toBeNull();
    expect(parseFramePermissionAsk({ ...ask, origin: "http://localhost:5173/path" })).toBeNull();
    expect(parseFramePermissionAsk({ ...ask, origin: "file:///x" })).toBeNull();
    expect(parseFramePermissionAsk({ ...ask, frameNames: "zeros-browser-tab-1" })).toBeNull();
    expect(parseFramePermissionAsk({ ...ask, kinds: ["microphone", "camera"] })?.kinds).toEqual([
      "camera",
      "microphone",
    ]);
    expect(
      parseFramePermissionBlocked({ origin: ask.origin, kinds: ["location"], reason: "other", frameNames: [] }),
    ).toBeNull();
    expect(parseFramePopup({ url: "javascript:alert(1)", frameNames: [FRAME] })).toBeNull();
    expect(parseFramePopup({ url: "https://user:pw@example.com/", frameNames: [FRAME] })).toBeNull();
  });

  it("lets only web pages ask for devices through the frame's policy", () => {
    expect(browserFramePermissionPolicy("http://localhost:5173/")).toBe(
      "clipboard-write; fullscreen; camera *; microphone *; geolocation *",
    );
    for (const src of ["about:blank", "", "data:text/html,x", "zeros-design://frame"]) {
      expect(browserFramePermissionPolicy(src)).toBe("clipboard-write; fullscreen");
    }
  });
});
