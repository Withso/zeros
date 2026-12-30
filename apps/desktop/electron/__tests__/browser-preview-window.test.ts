import { beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (...args: unknown[]) => void;

const { Emitter, mocks } = vi.hoisted(() => {
  class Emitter {
    listeners = new Map<string, Listener[]>();
    on(name: string, listener: Listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
      return this;
    }
    once(name: string, listener: Listener) {
      return this.on(name, listener);
    }
    emit(name: string, ...args: unknown[]) {
      for (const listener of this.listeners.get(name) ?? []) listener(...args);
    }
  }
  return {
    Emitter,
    mocks: {
      commands: new Map<string, (args: Record<string, unknown>, event: unknown) => unknown>(),
      created: [] as Array<{ options: Record<string, unknown>; win: unknown }>,
      openExternal: vi.fn(async () => undefined),
      session: {
        resolveProxy: async () => "DIRECT",
        resolveHost: async (name: string) => ({ endpoints: [{ address: name.startsWith("this-mac.") ? "127.0.0.1" : "93.184.215.14", family: "ipv4" }] }),
      },
    },
  };
});
type Emitter = InstanceType<typeof Emitter>;

vi.mock("../ipc/router", () => ({
  setCommand: (name: string, handler: (args: Record<string, unknown>, event: unknown) => unknown) =>
    mocks.commands.set(name, handler),
}));

vi.mock("electron", () => {
  class FakeContents extends Emitter {
    readonly pid = 600 + mocks.created.length;
    readonly id = this.pid;
    readonly session = mocks.session;
    destroyed = false;
    url = "";
    windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
    openDevTools = vi.fn();
    getURL = () => this.url;
    getOSProcessId = () => this.pid;
    isDestroyed = () => this.destroyed;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
      this.windowOpenHandler = handler;
    }
  }
  class FakeWindow extends Emitter {
    webContents = new FakeContents();
    destroyed = false;
    title: string;
    loadURL = vi.fn(async (url: string) => {
      this.webContents.url = url;
    });
    show = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    isMinimized = () => false;
    isDestroyed = () => this.destroyed;
    setTitle = vi.fn((title: string) => {
      this.title = title;
    });
    close = vi.fn(() => {
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.webContents.emit("destroyed");
      this.emit("closed");
    });
    constructor(options: Record<string, unknown>) {
      super();
      this.title = String(options.title ?? "");
      mocks.created.push({ options, win: this });
    }
  }
  const display = { workArea: { x: 0, y: 0, width: 1440, height: 900 } };
  return {
    BrowserWindow: FakeWindow,
    webFrameMain: { fromId: () => null },
    screen: {
      getDisplayMatching: () => display,
      getPrimaryDisplay: () => display,
    },
    shell: { openExternal: mocks.openExternal },
  };
});

import {
  closeBrowserPreviewWindows,
  MAX_BROWSER_PREVIEW_WINDOWS,
  previewWindowTitle,
  registerBrowserPreviewWindowCommands,
} from "../browser-preview-window";
import { previewFrameAuthorizations } from "../preview-frame-authorizations";
import { rendererProcessOwners } from "../renderer-process-owners";

interface TestWindow extends Emitter {
  webContents: Emitter & {
    url: string;
    windowOpenHandler: ((details: { url: string }) => { action: string }) | null;
    openDevTools: ReturnType<typeof vi.fn>;
    session?: unknown;
    mainFrame?: unknown;
  };
  loadURL: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  close: () => void;
  title: string;
  destroyed: boolean;
}

const mainSession = mocks.session;
const mainFrame = { id: "main-frame" };

function makeMainWindow() {
  const main = new Emitter() as Emitter & Record<string, unknown>;
  main.webContents = { session: mainSession, mainFrame };
  main.isDestroyed = () => false;
  main.getBounds = () => ({ x: 0, y: 0, width: 1600, height: 1000 });
  return main;
}

let main = makeMainWindow();
let sent: unknown[] = [];

function invoke(args: Record<string, unknown>, event?: unknown) {
  const handler = mocks.commands.get("browser:open-window");
  if (!handler) throw new Error("browser:open-window not registered");
  return handler(args, event ?? { sender: main.webContents, senderFrame: mainFrame });
}

function lastWindow(): TestWindow {
  return mocks.created.at(-1)!.win as TestWindow;
}

function navigationEvent(url: string, isMainFrame = true) {
  return { url, isMainFrame, preventDefault: vi.fn() };
}

beforeEach(() => {
  closeBrowserPreviewWindows();
  previewFrameAuthorizations.clear();
  mocks.created.length = 0;
  mocks.commands.clear();
  mocks.openExternal.mockClear();
  main = makeMainWindow();
  sent = [];
  registerBrowserPreviewWindowCommands({
    mainWindow: main as never,
    onSend: (contents) => sent.push(contents),
    isAppUrl: (url) => url.startsWith("http://localhost:5193"),
  });
});

describe("browser:open-window request validation", () => {
  it("attributes the preview renderer until its window closes", () => {
    expect(invoke({ key: "zeros-browser-attribution", url: "https://example.test/preview" })).toEqual({ ok: true, reused: false });
    expect(rendererProcessOwners.ownersByPid().get(600)).toBe("Browser preview");
    lastWindow().close();
    expect(rendererProcessOwners.ownersByPid().has(600)).toBe(false);
  });
  it("rejects senders other than the app window's main frame", () => {
    expect(
      invoke(
        { key: "zeros-browser-tab-1", url: "https://example.com/" },
        { sender: main.webContents, senderFrame: { id: "child-iframe" } },
      ),
    ).toEqual({ ok: false, reason: "unauthorized" });
    expect(mocks.created).toHaveLength(0);
  });

  it.each([
    [{ key: "tab-1", url: "https://example.com/" }],
    [{ key: "zeros-browser-", url: "https://example.com/" }],
    [{ key: "zeros-browser-tab 1", url: "https://example.com/" }],
    [{ key: `zeros-browser-${"a".repeat(301)}`, url: "https://example.com/" }],
  ])("rejects malformed requests %#", (args) => {
    expect(invoke(args)).toEqual({ ok: false, reason: "invalid-request" });
    expect(mocks.created).toHaveLength(0);
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "zeros://open",
    "https://user:pass@example.com/",
    " https://example.com/",
    "http://localhost:5193/",
    42,
  ])("rejects non-web or app-document URL %s", (url) => {
    expect(invoke({ key: "zeros-browser-tab-1", url })).toEqual({
      ok: false,
      reason: "unsupported-url",
    });
    expect(mocks.created).toHaveLength(0);
  });
});

describe("browser:open-window windows", () => {
  it("opens a hardened preview window on the shared session and shows it when ready", () => {
    expect(
      invoke({ key: "zeros-browser-tab-1", url: "https://www.apple.com/in/", title: "Apple (India)" }),
    ).toEqual({ ok: true, reused: false });
    const { options } = mocks.created[0]!;
    expect(options).toMatchObject({
      show: false,
      width: 1024,
      height: 768,
      x: 208,
      y: 66,
      title: "Preview · Apple (India)",
      webPreferences: {
        session: mainSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
      },
    });
    expect((options.webPreferences as Record<string, unknown>).preload).toBeUndefined();
    const win = lastWindow();
    expect(win.loadURL).toHaveBeenCalledWith("https://www.apple.com/in/");
    expect(win.show).not.toHaveBeenCalled();
    win.emit("ready-to-show");
    expect(win.show).toHaveBeenCalledTimes(1);
  });

  it("titles the window from page-title-updated", () => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
    const win = lastWindow();
    expect(win.title).toBe("Preview · example.com");
    const event = { preventDefault: vi.fn() };
    win.webContents.emit("page-title-updated", event, "Example\u0000 Domain");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(win.title).toBe("Preview · Example  Domain");
    expect(previewWindowTitle(null, "not a url")).toBe("Preview · not a url");
  });

  it("reuses and focuses the window for a key, navigating only when the requested URL changes", () => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
    const win = lastWindow();
    // A redirect inside the window must not be undone by a repeat request.
    win.webContents.url = "https://www.example.com/landing";
    expect(invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" })).toEqual({
      ok: true,
      reused: true,
    });
    expect(mocks.created).toHaveLength(1);
    expect(win.loadURL).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalled();
    expect(sent).toEqual([]);
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/docs" });
    expect(win.loadURL).toHaveBeenLastCalledWith("https://example.com/docs");
    expect(sent).toEqual([win.webContents]);
    invoke({ key: "zeros-browser-tab-2", url: "https://example.com/" });
    expect(mocks.created).toHaveLength(2);
  });

  it("never opens DevTools: Open DevTools inspects the tab's own iframe instead", () => {
    expect(
      invoke({ key: "zeros-browser-tab-1", url: "https://example.com/", devTools: true }),
    ).toEqual({ ok: true, reused: false });
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/", devTools: true });
    expect(lastWindow().webContents.openDevTools).not.toHaveBeenCalled();
  });

  it("forgets a closed window and creates a fresh one for the key", () => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
    lastWindow().close();
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
    expect(mocks.created).toHaveLength(2);
  });

  it("bounds the number of open preview windows", () => {
    for (let i = 0; i < MAX_BROWSER_PREVIEW_WINDOWS; i += 1) {
      expect(invoke({ key: `zeros-browser-tab-${i}`, url: "https://example.com/" })).toMatchObject({ ok: true });
    }
    expect(invoke({ key: "zeros-browser-tab-extra", url: "https://example.com/" })).toEqual({
      ok: false,
      reason: "too-many-windows",
    });
  });

  it("closes every preview when the app window closes and re-registers idempotently", () => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
    const first = lastWindow();
    main.emit("closed");
    expect(first.destroyed).toBe(true);
    const next = makeMainWindow();
    registerBrowserPreviewWindowCommands({ mainWindow: next as never, isAppUrl: () => false });
    main = next;
    expect(invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" })).toMatchObject({
      ok: true,
      reused: false,
    });
  });

  it("never lets a page's beforeunload block closing", () => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
    const event = { preventDefault: vi.fn() };
    lastWindow().webContents.emit("will-prevent-unload", event);
    expect(event.preventDefault).toHaveBeenCalled();
  });
});

describe("browser:open-window navigation and popup policy", () => {
  beforeEach(() => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/" });
  });

  it("limits top-level navigation and redirects to ordinary http(s) pages", () => {
    const contents = lastWindow().webContents;
    for (const [eventName, url, blocked] of [
      ["will-frame-navigate", "https://example.org/", false],
      ["will-frame-navigate", "file:///Users/me/secret", true],
      ["will-frame-navigate", "zeros://auth", true],
      ["will-frame-navigate", "http://localhost:5193/", true],
      ["will-redirect", "http://example.org/", false],
      ["will-redirect", "data:text/html,hi", true],
    ] as const) {
      const event = navigationEvent(url);
      contents.emit(eventName, event);
      expect(event.preventDefault, `${eventName} ${url}`).toHaveBeenCalledTimes(blocked ? 1 : 0);
    }
  });

  it("allows ordinary subframe content but no privileged schemes", () => {
    const contents = lastWindow().webContents;
    for (const [url, blocked] of [
      ["https://cdn.example.org/embed", false],
      ["about:blank", false],
      ["data:text/html,hi", false],
      ["file:///etc/hosts", true],
      ["zeros-design://frame", true],
    ] as const) {
      const event = navigationEvent(url, false);
      contents.emit("will-frame-navigate", event);
      expect(event.preventDefault, url).toHaveBeenCalledTimes(blocked ? 1 : 0);
    }
  });

  it("denies popups and opens vetted http(s) targets externally, like the app window", () => {
    const contents = lastWindow().webContents;
    expect(contents.windowOpenHandler!({ url: "https://example.org/login" })).toEqual({ action: "deny" });
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.org/login");
    expect(contents.windowOpenHandler!({ url: "file:///etc/hosts" })).toEqual({ action: "deny" });
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
  });
});

describe("browser:open-window workspaces elsewhere", () => {
  const scope = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const remoteScope = "remote://aaaaaaaa-1111-4111-8111-111111111111/bbbbbbbb-2222-4222-8222-222222222222";

  it.each(["http://localhost:3000/", "http://127.0.0.1:5173/app", "http://[::1]:8080/", "http://app.localhost/"])(
    "refuses a cloud workspace's logical loopback URL %s",
    async (url) => {
      expect(await invoke({ key: "zeros-browser-tab-1", url, scope })).toEqual({
        ok: false,
        reason: "cloud-preview-unsupported",
      });
      expect(mocks.created).toHaveLength(0);
    },
  );

  it("opens external sites from cloud workspaces and loopback URLs from Local workspaces", async () => {
    expect(await invoke({ key: "zeros-browser-tab-1", url: "https://www.apple.com/in/", scope })).toMatchObject({ ok: true });
    expect(invoke({ key: "zeros-browser-tab-2", url: "http://localhost:3000/", scope: "/Users/me/project" })).toMatchObject({
      ok: true,
    });
  });

  it.each([
    "http://localhost:3000/", "http://127.0.0.1:5173/app", "http://[::1]:8080/", "http://app.localhost/",
    "http://localhost.:3000/", "http://0.0.0.0:3000/", "http://[::]:3000/", "http://[::ffff:127.0.0.1]:3000/",
  ])("refuses %s from a workspace on another computer", async (url) => {
    for (const scope of [remoteScope, remoteScope.toUpperCase(), `${remoteScope}/packages/app`]) {
      expect(await invoke({ key: "zeros-browser-tab-1", url, scope }), scope).toEqual({ ok: false, reason: "cloud-preview-unsupported" });
    }
    expect(mocks.created).toHaveLength(0);
  });

  it.each([["a cloud", scope], ["another computer's", remoteScope]])(
    "keeps a window of %s workspace away from this computer's own pages",
    async (_name, from) => {
      expect(await invoke({ key: "zeros-browser-tab-1", url: "https://example.com/", scope: from })).toMatchObject({ ok: true });
      const contents = lastWindow().webContents;
      for (const name of ["will-frame-navigate", "will-redirect"]) {
        for (const isMainFrame of [true, false]) {
          const local = navigationEvent("http://localhost:3000/", isMainFrame);
          contents.emit(name, local);
          expect(local.preventDefault, name).toHaveBeenCalledTimes(1);
          const site = navigationEvent("https://example.org/", isMainFrame);
          contents.emit(name, site);
          expect(site.preventDefault, name).not.toHaveBeenCalled();
        }
      }
      expect(contents.windowOpenHandler!({ url: "http://localhost:3000/" })).toEqual({ action: "deny" });
      expect(mocks.openExternal).not.toHaveBeenCalled();
      // Nor to one that only goes by another name.
      contents.windowOpenHandler!({ url: "http://this-mac.example:3000/" });
      contents.windowOpenHandler!({ url: "https://example.org/" });
      await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalled());
      expect(mocks.openExternal.mock.calls).toEqual([["https://example.org/"]]);
    },
  );

  it("lets a Local workspace's window go to this computer's pages, and follows the workspace that asked last", async () => {
    invoke({ key: "zeros-browser-tab-1", url: "https://example.com/", scope: "/Users/me/project" });
    const contents = lastWindow().webContents;
    const goes = () => {
      const event = navigationEvent("http://localhost:3000/");
      contents.emit("will-frame-navigate", event);
      return event.preventDefault.mock.calls.length === 0;
    };
    expect(goes()).toBe(true);
    contents.windowOpenHandler!({ url: "http://localhost:3000/" });
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(await invoke({ key: "zeros-browser-tab-1", url: "https://example.com/", scope: remoteScope })).toEqual({ ok: true, reused: true });
    expect(goes()).toBe(false);
  });

  it("opens no window for a name that leads to this computer, and tells the same", async () => {
    const url = "http://this-mac.example:3000/";
    for (const from of [scope, remoteScope]) expect(await invoke({ key: "zeros-browser-tab-1", url, scope: from })).toEqual({ ok: false, reason: "cloud-preview-unsupported" });
    expect(mocks.created).toHaveLength(0);
    expect(invoke({ key: "zeros-browser-tab-1", url, scope: "/Users/me/project" })).toEqual({ ok: true, reused: false });
  });

  it("opens nothing once the app window went away meanwhile", async () => {
    const opening = invoke({ key: "zeros-browser-tab-1", url: "https://example.com/", scope });
    main.emit("closed");
    expect(await opening).toEqual({ ok: false, reason: "unavailable" });
    expect(mocks.created).toHaveLength(0);
  });

  it("never loads or navigates into an admitted volatile preview origin", () => {
    expect(
      previewFrameAuthorizations.authorize({
        frameName: "zeros-browser-tab-9",
        origin: "https://p-abc.preview.example.dev",
      }),
    ).toBe(true);
    expect(invoke({ key: "zeros-browser-tab-1", url: "https://p-abc.preview.example.dev/" })).toEqual({
      ok: false,
      reason: "cloud-preview-unsupported",
    });
    invoke({ key: "zeros-browser-tab-2", url: "https://example.com/" });
    const contents = lastWindow().webContents;
    const top = navigationEvent("https://p-abc.preview.example.dev/app");
    contents.emit("will-frame-navigate", top);
    expect(top.preventDefault).toHaveBeenCalled();
    const sub = navigationEvent("https://p-abc.preview.example.dev/app", false);
    contents.emit("will-redirect", sub);
    expect(sub.preventDefault).toHaveBeenCalled();
  });
});
