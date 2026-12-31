import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(
  () => new Map<string, (args: Record<string, unknown>, event: unknown) => unknown>(),
);

vi.mock("electron", () => ({
  webFrameMain: { fromId: vi.fn(() => null) },
  nativeImage: { createFromBuffer: vi.fn() },
  screen: { getAllDisplays: vi.fn(() => [{ scaleFactor: 1 }]) },
}));
vi.mock("../ipc/router", () => ({
  setCommand: (name: string, handler: (args: Record<string, unknown>, event: unknown) => unknown) => {
    commands.set(name, handler);
  },
}));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../iframe-favicon", () => ({
  declaredIframeFaviconUrls: vi.fn(async () => []),
  iframeFaviconNavigationDisposition: vi.fn(() => "keep"),
  resolveIframeFaviconDataUrl: vi.fn(async () => null),
}));

import {
  registerIframePickerCommands,
  reinjectBrowserPicker,
} from "../ipc/iframe-picker";
import { CAPTURE_ABANDONED_MAX, CAPTURE_PAGE_TIMEOUT_MS } from "../capture-page-timeout";
import { PICKER_SCRIPT } from "../iframe-picker-script";
import { HTML_FRAME_BACK_SCRIPT } from "../html-frame-alone-script";
import { guardHtmlFrames } from "../html-frames";
import { emitEvent } from "../ipc/events";
import { screen } from "electron";

interface FakeFrame {
  name: string;
  url: string;
  frameTreeNodeId: number;
  parent: FakeFrame | null;
  isDestroyed: () => boolean;
  executeJavaScript: ReturnType<typeof vi.fn>;
  framesInSubtree: FakeFrame[];
}

let nextFrameId = 1;
function makeFrame(name: string, url: string, parent: FakeFrame | null): FakeFrame {
  return {
    name,
    url,
    frameTreeNodeId: nextFrameId++,
    parent,
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async () => undefined),
    framesInSubtree: [],
  };
}

function makeWindow(children: Array<{ name: string; url: string; nestedUnder?: string }>) {
  const mainFrame = makeFrame("", "zeros://app/index.html", null);
  const frames: FakeFrame[] = [];
  for (const child of children) {
    const parent = child.nestedUnder
      ? (frames.find((f) => f.name === child.nestedUnder) ?? mainFrame)
      : mainFrame;
    frames.push(makeFrame(child.name, child.url, parent));
  }
  mainFrame.framesInSubtree = [mainFrame, ...frames];
  const listeners = new Map<string, () => void>();
  const capturePage = vi.fn(async () => ({ toDataURL: () => "data:image/png;base64,AAAA" }));
  const win = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    on: vi.fn((event: string, cb: () => void) => listeners.set(event, cb)),
    webContents: {
      mainFrame,
      on: vi.fn(),
      capturePage,
      session: {},
    },
  };
  return { win, mainFrame, frames, capturePage };
}

function injectedFrames(frames: FakeFrame[]): string[] {
  return frames
    .filter((frame) =>
      frame.executeJavaScript.mock.calls.some(([code]) => code === PICKER_SCRIPT),
    )
    .map((frame) => frame.name);
}

beforeEach(() => {
  commands.clear();
  nextFrameId = 1;
  vi.mocked(screen.getAllDisplays).mockReturnValue([{ scaleFactor: 1 }] as never);
});

describe("Design Mode picker injection (Gate A)", () => {
  it("injects into external https and Local loopback Browser frames", async () => {
    const { win, frames } = makeWindow([
      { name: "zeros-browser-external", url: "https://www.apple.com/" },
      { name: "zeros-browser-local", url: "http://localhost:3000/" },
    ]);
    registerIframePickerCommands({ mainWindow: win as never });
    expect(await reinjectBrowserPicker(win as never)).toBe(true);
    expect(injectedFrames(frames)).toEqual([
      "zeros-browser-external",
      "zeros-browser-local",
    ]);
  });

  it("never injects with a user gesture", async () => {
    const { win, frames } = makeWindow([
      { name: "zeros-browser-external", url: "https://example.com/" },
    ]);
    registerIframePickerCommands({ mainWindow: win as never });
    await reinjectBrowserPicker(win as never);
    for (const [, userGesture] of frames[0].executeJavaScript.mock.calls) {
      expect(userGesture).toBe(false);
    }
  });

  it("skips non-web documents, app frames and nested frames", async () => {
    const { win, frames } = makeWindow([
      { name: "zeros-browser-blank", url: "about:blank" },
      { name: "zeros-browser-data", url: "data:text/html,hi" },
      { name: "zeros-browser-file", url: "file:///etc/hosts" },
      { name: "zeros-browser-error", url: "chrome-error://chromewebdata/" },
      { name: "zeros-browser-ext", url: "chrome-extension://abc/x.html" },
      { name: "design-frame", url: "https://example.com/" },
      { name: "zeros-browser-host", url: "https://host.example/" },
      {
        name: "zeros-browser-nested",
        url: "https://ads.example/",
        nestedUnder: "zeros-browser-host",
      },
    ]);
    registerIframePickerCommands({ mainWindow: win as never });
    await reinjectBrowserPicker(win as never);
    expect(injectedFrames(frames)).toEqual(["zeros-browser-host"]);
  });

  it("targets only the requested Browser frame", async () => {
    const { win, frames } = makeWindow([
      { name: "zeros-browser-a", url: "https://a.example/" },
      { name: "zeros-browser-b", url: "https://b.example/" },
    ]);
    registerIframePickerCommands({ mainWindow: win as never });
    await reinjectBrowserPicker(win as never, "zeros-browser-b");
    expect(injectedFrames(frames)).toEqual(["zeros-browser-b"]);
  });

  it("reports failure quietly when the page rejects the script", async () => {
    const { win, frames } = makeWindow([
      { name: "zeros-browser-a", url: "https://a.example/" },
    ]);
    frames[0].executeJavaScript.mockImplementation(async (code: string) => {
      if (code === PICKER_SCRIPT) throw new Error("Script failed to execute");
      return undefined;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    registerIframePickerCommands({ mainWindow: win as never });
    expect(await reinjectBrowserPicker(win as never)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("iframe-picker:capture-region (main-side clamp)", () => {
  function setup(bounds: unknown) {
    const env = makeWindow([{ name: "zeros-browser-a", url: "https://www.apple.com/" }]);
    env.mainFrame.executeJavaScript.mockImplementation(async () => bounds);
    registerIframePickerCommands({ mainWindow: env.win as never });
    const handler = commands.get("iframe-picker:capture-region")!;
    const ownedEvent = {
      sender: env.win.webContents,
      senderFrame: env.mainFrame,
    };
    return { ...env, handler, ownedEvent };
  }

  it("clamps a forged full-window rect to the requesting iframe", async () => {
    const { handler, ownedEvent, capturePage, mainFrame } = setup({
      left: 300,
      top: 90,
      right: 1100,
      bottom: 760,
    });
    const result = await handler(
      { frameName: "zeros-browser-a", x: 0, y: 0, width: 1280, height: 800 },
      ownedEvent,
    );
    expect(result).toEqual({ ok: true, dataUrl: "data:image/png;base64,AAAA" });
    expect(capturePage).toHaveBeenCalledWith({ x: 300, y: 90, width: 800, height: 670 });
    // Bounds are read in the app renderer without a user gesture.
    expect(mainFrame.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('"zeros-browser-a"'),
      false,
    );
  });

  it("refuses rects outside the iframe (app chrome)", async () => {
    const { handler, ownedEvent, capturePage } = setup({
      left: 300,
      top: 90,
      right: 1100,
      bottom: 760,
    });
    const result = await handler(
      { frameName: "zeros-browser-a", x: 0, y: 0, width: 290, height: 800 },
      ownedEvent,
    );
    expect(result).toMatchObject({ ok: false });
    expect(capturePage).not.toHaveBeenCalled();
  });

  it("bounds outstanding native work across a burst of capture requests", async () => {
    const { handler, ownedEvent, capturePage } = setup({ left: 0, top: 0, right: 1280, bottom: 800 });
    let release!: (value: { toDataURL(): "data:image/png;base64,AAAA" }) => void;
    capturePage.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const args = { frameName: "zeros-browser-a", x: 0, y: 0, width: 100, height: 100 };
    const first = handler(args, ownedEvent);
    await vi.waitFor(() => expect(capturePage).toHaveBeenCalledTimes(1));
    try {
      const burst = await Promise.all(Array.from({ length: 20 }, () => handler(args, ownedEvent)));
      expect(capturePage).toHaveBeenCalledTimes(1);
      expect(burst.every(result => (result as { ok: boolean }).ok === false)).toBe(true);
    } finally {
      release({ toDataURL: () => "data:image/png;base64,AAAA" });
      await first;
    }
  });

  it("charges physical pixels before starting a high-density capture", async () => {
    vi.mocked(screen.getAllDisplays).mockReturnValue([{ scaleFactor: 3 }] as never);
    const { handler, ownedEvent, capturePage } = setup({ left: 0, top: 0, right: 1280, bottom: 800 });
    expect(await handler({ frameName: "zeros-browser-a", x: 0, y: 0, width: 1000, height: 800 }, ownedEvent)).toMatchObject({ ok: false });
    expect(capturePage).not.toHaveBeenCalled();
  });

  // The page speaks in its own pixels. What the window is asked for is in the window's, whatever the app's zoom is.
  it.each([[0.8, { x: 240, y: 48, width: 960, height: 240 }], [1.25, { x: 375, y: 75, width: 905, height: 375 }], [1.5, { x: 450, y: 90, width: 830, height: 450 }]])(
    "takes the same part of the page at an app zoom of %d", async (zoom, part) => {
      const { handler, ownedEvent, capturePage, win } = setup({ left: 300, top: 40, right: 1500, bottom: 700 });
      Object.assign(win.webContents, { getZoomFactor: () => zoom });
      expect(await handler({ frameName: "zeros-browser-a", x: 200, y: 60, width: 1300, height: 300 }, ownedEvent)).toMatchObject({ ok: true });
      expect(capturePage).toHaveBeenCalledWith(part);
    });

  it("counts the pixels a screen draws for it, at any zoom", async () => {
    vi.mocked(screen.getAllDisplays).mockReturnValue([{ scaleFactor: 2 }] as never);
    const { handler, ownedEvent, capturePage, win } = setup({ left: 0, top: 0, right: 1600, bottom: 1000 });
    const zoomed = { zoom: 0.8 };
    Object.assign(win.webContents, { getZoomFactor: () => zoomed.zoom });
    const take = () => handler({ frameName: "zeros-browser-a", x: 0, y: 0, width: 1200, height: 900 }, ownedEvent);
    // 960 × 720 points are 2.8 million pixels there. At 125% it is the window's 1280 × 800, and 4.1 million are too many.
    expect(await take()).toMatchObject({ ok: true });
    expect(capturePage).toHaveBeenCalledWith({ x: 0, y: 0, width: 960, height: 720 });
    zoomed.zoom = 1.25;
    expect(await take()).toEqual({ ok: false, error: "capture pixel budget exceeded" });
    expect(capturePage).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the iframe is hidden or unknown", async () => {
    const hidden = setup(null);
    expect(
      await hidden.handler(
        { frameName: "zeros-browser-a", x: 0, y: 0, width: 10, height: 10 },
        hidden.ownedEvent,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await hidden.handler(
        { frameName: "zeros-browser-missing", x: 0, y: 0, width: 10, height: 10 },
        hidden.ownedEvent,
      ),
    ).toMatchObject({ ok: false });
    expect(hidden.capturePage).not.toHaveBeenCalled();
  });

  it("rejects missing frame names, malformed geometry and foreign senders", async () => {
    const { handler, ownedEvent, capturePage, win } = setup({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 800,
    });
    expect(await handler({ x: 0, y: 0, width: 10, height: 10 }, ownedEvent)).toMatchObject({ ok: false });
    expect(
      await handler(
        { frameName: "zeros-browser-a", x: Number.NaN, y: 0, width: 10, height: 10 },
        ownedEvent,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await handler(
        { frameName: "zeros-browser-a", x: 0, y: 0, width: 10, height: 10 },
        { sender: win.webContents, senderFrame: { other: true } },
      ),
    ).toMatchObject({ ok: false });
    expect(capturePage).not.toHaveBeenCalled();
  });

  describe("a capture that never answers", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const args = { frameName: "zeros-browser-a", x: 0, y: 0, width: 100, height: 100 };

    it("fails after the capture deadline and frees main for the next one", async () => {
      vi.useFakeTimers();
      const { handler, ownedEvent, capturePage } = setup({ left: 0, top: 0, right: 1280, bottom: 800 });
      let release!: () => void;
      capturePage.mockImplementationOnce(
        () => new Promise(resolve => { release = () => resolve({ toDataURL: () => "data:image/png;base64,AAAA" }); }),
      );
      const first = handler(args, ownedEvent) as Promise<unknown>;
      await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS - 1);
      let settled = false;
      void first.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await first).toEqual({ ok: false, error: "capture timed out" });
      expect(vi.getTimerCount()).toBe(0);
      // The next capture runs, and the hung one's late picture goes nowhere.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await handler(args, ownedEvent)).toEqual({ ok: true, dataUrl: "data:image/png;base64,AAAA" });
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(await handler(args, ownedEvent)).toEqual({ ok: true, dataUrl: "data:image/png;base64,AAAA" });
    });

    it("bounds how many hung captures main leaves behind", async () => {
      vi.useFakeTimers();
      const { handler, ownedEvent, capturePage } = setup({ left: 0, top: 0, right: 1280, bottom: 800 });
      const releases: Array<() => void> = [];
      capturePage.mockImplementation(
        () => new Promise(resolve => { releases.push(() => resolve({ toDataURL: () => "data:image/png;base64,AAAA" })); }),
      );
      for (let index = 0; index < CAPTURE_ABANDONED_MAX; index += 1) {
        const pending = handler(args, ownedEvent);
        await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS);
        expect(await pending).toEqual({ ok: false, error: "capture timed out" });
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(await handler(args, ownedEvent)).toEqual({ ok: false, error: "capture unavailable" });
      expect(capturePage).toHaveBeenCalledTimes(CAPTURE_ABANDONED_MAX);
      // Once a hung capture finally answers, captures run again.
      releases.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      const next = handler(args, ownedEvent);
      await vi.advanceTimersByTimeAsync(0);
      expect(capturePage).toHaveBeenCalledTimes(CAPTURE_ABANDONED_MAX + 1);
      releases.at(-1)!();
      expect(await next).toEqual({ ok: true, dataUrl: "data:image/png;base64,AAAA" });
    });

    it("fails cleanly when the tab's frame goes while the capture hangs", async () => {
      vi.useFakeTimers();
      const env = setup({ left: 0, top: 0, right: 1280, bottom: 800 });
      env.capturePage.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = env.handler(args, env.ownedEvent);
      await vi.advanceTimersByTimeAsync(0);
      env.mainFrame.framesInSubtree = [env.mainFrame];
      await vi.advanceTimersByTimeAsync(CAPTURE_PAGE_TIMEOUT_MS);
      expect(await pending).toEqual({ ok: false, error: "capture timed out" });
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("Browser frame controls with a crashed frame in the window", () => {
  // Electron 45 keeps a dead renderer's frames in the tree: `isDestroyed()` is
  // true and every other read but `frameTreeNodeId` throws.
  function disposeLikeElectron(frame: FakeFrame): void {
    const gone = () => {
      throw new Error("Render frame was disposed before WebFrameMain could be accessed");
    };
    for (const key of ["name", "url", "parent", "framesInSubtree"]) {
      Object.defineProperty(frame, key, { get: gone, configurable: true });
    }
    frame.isDestroyed = () => true;
  }

  it("keeps other tabs' controls working and refuses the crashed tab", async () => {
    const { win, frames } = makeWindow([
      { name: "zeros-browser-crashed", url: "https://crashed.example/" },
      { name: "zeros-browser-live", url: "https://live.example/" },
    ]);
    const reload = vi.fn(() => true);
    Object.assign(frames[1], { reload });
    registerIframePickerCommands({ mainWindow: win as never });
    const control = commands.get("browser:control-iframe")!;
    disposeLikeElectron(frames[0]);
    await expect(
      control({ frameName: "zeros-browser-live", action: "reload" }, {}),
    ).resolves.toMatchObject({ ok: true });
    expect(reload).toHaveBeenCalledOnce();
    await expect(
      control({ frameName: "zeros-browser-crashed", action: "reload" }, {}),
    ).resolves.toMatchObject({ ok: false });
    await expect(reinjectBrowserPicker(win as never)).resolves.toBe(true);
  });
});

describe("the closed-off frames of HTML files and artifacts", () => {
  const FILE = "zeros-html-file-a1", CARD = "zeros-html-card-b2", ARTIFACT = `zeros-artifact://artifact/${"a".repeat(64)}`;
  function setup() {
    const env = makeWindow([
      { name: FILE, url: "about:srcdoc" },
      { name: CARD, url: ARTIFACT },
      { name: "zeros-browser-a", url: "https://example.com/" },
    ]);
    guardHtmlFrames(env.win.webContents as never, () => {});
    registerIframePickerCommands({ mainWindow: env.win as never });
    const emit = (event: string, ...args: unknown[]) => {
      for (const [name, listener] of env.win.webContents.on.mock.calls as unknown as [string, (...args: unknown[]) => void][])
        if (name === event) listener(...args);
    };
    for (const frame of env.frames) emit("frame-created", {}, { frame });
    return { ...env, emit, ownedEvent: { sender: env.win.webContents, senderFrame: env.mainFrame } };
  }

  it("get the picker only when the app asks for it", async () => {
    const { win, frames, ownedEvent } = setup();
    await reinjectBrowserPicker(win as never);
    expect(injectedFrames(frames)).toEqual(["zeros-browser-a"]);
    const place = commands.get("html-frame:place-picker")!;
    expect(await place({ frameName: FILE }, { sender: win.webContents, senderFrame: frames[0] })).toEqual({ ok: false });
    expect(await place({ frameName: "zeros-browser-a" }, ownedEvent)).toEqual({ ok: false });
    expect(injectedFrames(frames)).toEqual(["zeros-browser-a"]);
    expect(await place({ frameName: FILE }, ownedEvent)).toEqual({ ok: true });
    expect(injectedFrames(frames)).toEqual([FILE, "zeros-browser-a"]);
    expect(frames[0].executeJavaScript).toHaveBeenLastCalledWith(PICKER_SCRIPT, false);
  });

  it("never pass for a Browser page, whatever the page calls itself", async () => {
    const { win, frames, emit, ownedEvent } = setup();
    vi.mocked(emitEvent).mockClear();
    frames[1].name = "zeros-browser-victim";
    emit("will-frame-navigate", { frame: frames[1], url: "https://evil.example/", isMainFrame: false, preventDefault: vi.fn() });
    expect(emitEvent).not.toHaveBeenCalled();
    frames[1].url = "https://evil.example/";
    await reinjectBrowserPicker(win as never);
    expect(injectedFrames(frames)).toEqual(["zeros-browser-a"]);
    expect(await commands.get("iframe-picker:capture-region")!(
      { frameName: "zeros-browser-victim", x: 0, y: 0, width: 10, height: 10 }, ownedEvent,
    )).toMatchObject({ ok: false });
  });

  describe("in a picture", () => {
    const rect = { x: 0, y: 0, width: 1280, height: 800 };
    const box = { left: 300, top: 90, right: 1100, bottom: 760 };
    function pictures(alone: unknown = true, bounds: unknown = box) {
      const env = setup();
      const order: string[] = [];
      env.mainFrame.executeJavaScript.mockImplementation(async (code: string) => {
        order.push(code === HTML_FRAME_BACK_SCRIPT ? "back" : "aside");
        return code === HTML_FRAME_BACK_SCRIPT ? alone : bounds;
      });
      env.capturePage.mockImplementation(async () => { order.push("picture"); return { toDataURL: () => "data:image/png;base64,AAAA" }; });
      return { ...env, order, take: (frameName: string) => commands.get("iframe-picker:capture-region")!({ frameName, ...rect }, env.ownedEvent) };
    }

    it.each([FILE, CARD])("are alone in it, and cut to what is visible of them: %s", async name => {
      const { take, order, capturePage } = pictures();
      expect(await take(name)).toEqual({ ok: true, dataUrl: "data:image/png;base64,AAAA" });
      expect(capturePage).toHaveBeenCalledWith({ x: 300, y: 90, width: 800, height: 670 });
      expect(order).toEqual(["aside", "picture", "back"]);
    });

    it("are cut the same at another app zoom", async () => {
      const { take, win, capturePage } = pictures(true, { left: 100, top: 40, right: 500, bottom: 340 });
      Object.assign(win.webContents, { getZoomFactor: () => 1.25 });
      expect(await take(FILE)).toMatchObject({ ok: true });
      expect(capturePage).toHaveBeenCalledWith({ x: 125, y: 50, width: 500, height: 375 });
    });

    it("throw it away when something came over them meanwhile", async () => {
      expect(await pictures(false).take(FILE)).toEqual({ ok: false, error: "capture covered" });
    });

    it("bring everything back when there is no picture", async () => {
      const failed = pictures();
      failed.capturePage.mockRejectedValueOnce(new Error("no surface"));
      expect(await failed.take(FILE)).toEqual({ ok: false, error: "no surface" });
      expect(failed.order).toEqual(["aside", "back"]);
      const hidden = pictures(true, null);
      expect(await hidden.take(FILE)).toMatchObject({ ok: false });
      expect(hidden.order).toEqual(["aside", "back"]);
      expect(hidden.capturePage).not.toHaveBeenCalled();
    });

    it("leave a Browser page's picture as it was", async () => {
      const { take, order } = pictures();
      expect(await take("zeros-browser-a")).toMatchObject({ ok: true });
      expect(order).toEqual(["aside", "picture"]);
    });
  });
});
