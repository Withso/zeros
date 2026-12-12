import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(
  () => new Map<string, (args: Record<string, unknown>, event: unknown) => unknown>(),
);
const emitted = vi.hoisted(() => [] as Array<{ name: string; payload: any }>);
const navigated = vi.hoisted(() => ({ frame: undefined as unknown }));

vi.mock("electron", () => ({
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => "granted"),
    askForMediaAccess: vi.fn(async () => true),
  },
  webFrameMain: { fromId: vi.fn(() => navigated.frame) },
}));
vi.mock("../ipc/router", () => ({
  setCommand: (name: string, handler: (args: Record<string, unknown>, event: unknown) => unknown) => {
    commands.set(name, handler);
  },
}));
vi.mock("../ipc/events", () => ({
  emitEvent: (name: string, payload: unknown) => emitted.push({ name, payload }),
}));
vi.mock("../ipc/iframe-picker", () => ({
  browserTabFrameName: (frame: { name: string; parent: unknown }, mainFrame: unknown) =>
    frame.parent === mainFrame && frame.name.startsWith("zeros-browser-") ? frame.name : null,
}));

import { attachIframeFrameAsks } from "../ipc/iframe-frame-asks";
import { frameSitePermissions } from "../browser/frame-permissions";

interface FakeFrame {
  name: string;
  url: string;
  origin: string;
  frameTreeNodeId: number;
  osProcessId: number;
  parent: FakeFrame | null;
  frames: FakeFrame[];
  framesInSubtree: FakeFrame[];
  isDestroyed: () => boolean;
}

let nextId = 1;
function frame(name: string, url: string, parent: FakeFrame | null): FakeFrame {
  const created: FakeFrame = {
    name,
    url,
    origin: url.startsWith("http") ? new URL(url).origin : "null",
    frameTreeNodeId: nextId++,
    osProcessId: 100 + nextId,
    parent,
    frames: [],
    framesInSubtree: [],
    isDestroyed: () => false,
  };
  created.framesInSubtree = [created];
  if (parent) {
    parent.frames.push(created);
    for (let ancestor: FakeFrame | null = parent; ancestor; ancestor = ancestor.parent) {
      ancestor.framesInSubtree.push(created);
    }
  }
  return created;
}

/** What Electron 45 does to every frame of a renderer process that died: the
 * WebFrameMain stays in its parent's `frames`, keeps its `frameTreeNodeId`,
 * reports `isDestroyed()`, and throws on every other read. */
function disposeLikeElectron(target: FakeFrame): void {
  const gone = () => {
    throw new Error("Render frame was disposed before WebFrameMain could be accessed");
  };
  for (const key of ["name", "url", "origin", "osProcessId", "parent", "frames", "framesInSubtree"]) {
    Object.defineProperty(target, key, { get: gone, configurable: true });
  }
  target.isDestroyed = () => true;
}

const APP_URL = "file:///Applications/Zeros.app/Contents/Resources/app.asar/dist/index.html";
const isAppDocumentUrl = (url: string) => url === APP_URL;

function setup() {
  const mainFrame = frame("", APP_URL, null);
  const preview = frame("zeros-browser-tab-1", "http://localhost:5173/", mainFrame);
  const design = frame("design-frame", "http://localhost:5173/", mainFrame);
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const windowListeners = new Map<string, () => void>();
  const contents = {
    mainFrame,
    focusedFrame: null as FakeFrame | null,
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener)),
  };
  let destroyed = false;
  const win = {
    webContents: contents,
    isDestroyed: () => destroyed,
    on: vi.fn((event: string, listener: () => void) => windowListeners.set(event, listener)),
  };
  const asks = attachIframeFrameAsks(win as never, isAppDocumentUrl);
  const trusted = { sender: contents, senderFrame: mainFrame };
  return {
    asks,
    mainFrame,
    preview,
    design,
    contents,
    trusted,
    navigate: (target: FakeFrame, url: string) => {
      target.url = url;
      target.origin = new URL(url).origin;
      navigated.frame = target;
      listeners.get("did-frame-navigate")?.({}, url, 200, "OK", false, 1, 1);
    },
    close: () => {
      destroyed = true;
      windowListeners.get("closed")?.();
    },
  };
}

const media = (url: string, mediaTypes: string[]) => ({
  isMainFrame: false,
  requestingUrl: url,
  mediaTypes,
  securityOrigin: `${new URL(url).origin}/`,
});

beforeEach(() => {
  vi.useFakeTimers();
  emitted.length = 0;
  commands.clear();
  frameSitePermissions.clear();
});
afterEach(() => vi.useRealTimers());

describe("Browser preview frame permission asks", () => {
  it("holds a preview page's camera request for the card and answers it once", async () => {
    const { asks, trusted } = setup();
    const callback = vi.fn();
    expect(asks.request("media", media("http://localhost:5173/call", ["video"]), callback)).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    const ask = emitted.find((event) => event.name === "browser-frame-permission")!.payload;
    expect(ask).toMatchObject({
      origin: "http://localhost:5173",
      kinds: ["camera"],
      frameNames: ["zeros-browser-tab-1"],
    });

    const answer = commands.get("browser:frame-permission-answer")!;
    expect(answer({ id: ask.id, allow: true, kinds: ["camera"] }, { sender: {}, senderFrame: {} })).toBe(false);
    await expect(answer({ id: ask.id, allow: true, kinds: ["camera"] }, trusted)).resolves.toBe(true);
    expect(callback).toHaveBeenCalledExactlyOnceWith(true);
    expect(emitted.at(-1)).toEqual({ name: "browser-frame-permission-settled", payload: { id: ask.id } });
    expect(
      asks.check("media", "http://localhost:5173", {
        isMainFrame: false,
        requestingUrl: "http://localhost:5173/call",
        securityOrigin: "http://localhost:5173/",
        mediaType: "video",
      }),
    ).toBe(true);
    expect(
      asks.check("media", "http://localhost:5173", {
        isMainFrame: false,
        securityOrigin: "http://localhost:5173/",
        mediaType: "audio",
      }),
    ).toBe(false);
  });

  it("leaves the app's own document, main frames and other sites to the caller", () => {
    const { asks } = setup();
    const callback = vi.fn();
    expect(asks.request("media", { ...media("http://localhost:5173/", ["video"]), isMainFrame: true }, callback)).toBe(false);
    expect(asks.request("media", { isMainFrame: false, requestingUrl: APP_URL, mediaTypes: ["video"] }, callback)).toBe(false);
    // No Browser tab shows this site.
    expect(asks.request("media", media("https://other.example/", ["audio"]), callback)).toBe(false);
    // Screen capture never asks.
    expect(asks.request("display-capture", media("http://localhost:5173/", ["video"]), callback)).toBe(false);
    // A forged security origin.
    expect(
      asks.request("media", { ...media("http://localhost:5173/", ["video"]), securityOrigin: "https://evil.example/" }, callback),
    ).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    expect(asks.check("media", "https://other.example", { isMainFrame: false, mediaType: "video" })).toBe(false);
  });

  it("blocks location with a card naming the site", () => {
    const { asks } = setup();
    const callback = vi.fn();
    expect(
      asks.request("geolocation", { isMainFrame: false, requestingUrl: "http://localhost:5173/map" }, callback),
    ).toBe(true);
    expect(callback).toHaveBeenCalledWith(false);
    expect(emitted).toEqual([
      {
        name: "browser-frame-permission-blocked",
        payload: {
          origin: "http://localhost:5173",
          kinds: ["location"],
          reason: "page",
          frameNames: ["zeros-browser-tab-1"],
        },
      },
    ]);
  });

  it("denies a waiting ask when its page navigates away or the tab closes", () => {
    const { asks, preview, mainFrame, navigate } = setup();
    const callback = vi.fn();
    asks.request("media", media("http://localhost:5173/", ["audio"]), callback);
    navigate(preview, "https://elsewhere.example/");
    expect(callback).toHaveBeenCalledExactlyOnceWith(false);

    navigate(preview, "http://localhost:5173/");
    frameSitePermissions.pageLoaded("http://localhost:5173");
    const second = vi.fn();
    asks.request("media", media("http://localhost:5173/", ["audio"]), second);
    mainFrame.frames.splice(0, 1);
    vi.advanceTimersByTime(2_000);
    expect(second).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("denies everything waiting when the window closes", () => {
    const { asks, close } = setup();
    const callback = vi.fn();
    asks.request("media", media("http://localhost:5173/", ["video", "audio"]), callback);
    close();
    expect(callback).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe("Browser preview frame popups", () => {
  it("drops a popup it cannot place, and opens nothing for the app", () => {
    const { asks } = setup();
    // A preview page's timer popup with `noreferrer` while the person is in
    // the app: no referrer, no focused Browser frame. Nothing opens, no card.
    asks.popup({ url: "https://evil.example/", referrer: { url: "", policy: "no-referrer" } });
    // The app's own document: its links open from the renderer.
    asks.popup({ url: "https://github.com/", referrer: { url: APP_URL, policy: "strict-origin-when-cross-origin" } });
    expect(emitted).toEqual([]);
  });

  it("turns a preview page's popup into a card", () => {
    const { asks, preview, contents } = setup();
    // A page's `rel=noreferrer` link: its frame has focus.
    contents.focusedFrame = preview;
    asks.popup({ url: "https://accounts.acme.dev/oauth", referrer: { url: "", policy: "no-referrer" } });
    expect(emitted.at(-1)).toEqual({
      name: "browser-frame-popup",
      payload: { frameNames: ["zeros-browser-tab-1"], url: "https://accounts.acme.dev/oauth" },
    });

    // A timer popup while the person types in the app: the referrer names it.
    contents.focusedFrame = null;
    asks.popup({ url: "https://ads.example/", referrer: { url: "http://localhost:5173/", policy: "strict-origin-when-cross-origin" } });
    expect(emitted.at(-1)?.payload.frameNames).toEqual(["zeros-browser-tab-1"]);
  });

  it("drops non-web targets from a page without a card", () => {
    const { asks, preview, contents } = setup();
    contents.focusedFrame = preview;
    for (const url of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/hosts", "zeros://chat/1", "about:blank"]) {
      asks.popup({ url, referrer: { url: "", policy: "default" } });
    }
    expect(emitted).toEqual([]);
  });

  it("attributes a nested frame's click to its Browser tab", () => {
    const { asks, preview, contents } = setup();
    const nested = frame("", "https://embed.example/player", preview);
    contents.focusedFrame = nested;
    asks.popup({ url: "https://embed.example/watch", referrer: { url: "", policy: "no-referrer" } });
    expect(emitted.at(-1)?.payload.frameNames).toEqual(["zeros-browser-tab-1"]);
  });
});

describe("Browser preview frame crashes", () => {
  it("reports a preview frame whose renderer process died, as Electron shows it", () => {
    const { preview, navigate } = setup();
    navigate(preview, "https://staging.acme.dev/");
    vi.advanceTimersByTime(2_000);
    disposeLikeElectron(preview);
    vi.advanceTimersByTime(4_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toEqual([
      { name: "browser-frame-crashed", payload: { frameName: "zeros-browser-tab-1" } },
    ]);
    vi.advanceTimersByTime(10_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toHaveLength(1);
  });

  it("reports a crash that comes before the first poll", () => {
    const { preview, navigate } = setup();
    navigate(preview, "https://staging.acme.dev/");
    disposeLikeElectron(preview);
    vi.advanceTimersByTime(4_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toHaveLength(1);
  });

  it("says nothing when the whole window's renderer died", () => {
    const { preview, mainFrame, navigate } = setup();
    navigate(preview, "https://staging.acme.dev/");
    vi.advanceTimersByTime(2_000);
    disposeLikeElectron(preview);
    disposeLikeElectron(mainFrame);
    vi.advanceTimersByTime(6_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toEqual([]);
  });

  it("reports only Browser frames, not the app's own frames", () => {
    const { preview, design, navigate } = setup();
    navigate(preview, "http://localhost:5173/");
    disposeLikeElectron(design);
    vi.advanceTimersByTime(6_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toEqual([]);
    disposeLikeElectron(preview);
    vi.advanceTimersByTime(2_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect(emitted.filter((event) => event.name === "browser-frame-crashed")).toEqual([
      { name: "browser-frame-crashed", payload: { frameName: "zeros-browser-tab-1" } },
    ]);
  });
});
