import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ views: [] as FakeView[] }));
interface FakeView {
  options: { webPreferences: Record<string, unknown> };
  webContents: EventEmitter & { focus: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; pages: string[]; isDestroyed(): boolean; openHandler?: () => { action: string } };
  bounds?: object;
}
vi.mock("electron", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    WebContentsView: class {
      webContents;
      bounds?: object;
      constructor(readonly options: FakeView["options"]) {
        const pages: string[] = [];
        let destroyed = false;
        this.webContents = Object.assign(new Emitter(), {
          pages, focus: vi.fn(), isDestroyed: () => destroyed,
          close: vi.fn(() => { destroyed = true; }),
          loadURL: async (url: string) => { pages.push(url); },
          setWindowOpenHandler: (handler: () => { action: string }) => { this.webContents.openHandler = handler; },
        }) as unknown as FakeView["webContents"];
        h.views.push(this as unknown as FakeView);
      }
      setBounds(bounds: object) { this.bounds = bounds; }
      setBackgroundColor() {}
    },
  };
});
import { createStoppedPage, stoppedPageHtml } from "../main-window-stopped-page";

class Win extends EventEmitter {
  size = { x: 40, y: 60, width: 1200, height: 800 };
  focused = true;
  destroyed = false;
  webContents = { focus: vi.fn(), isDestroyed: () => false };
  contentView = {
    children: [] as unknown[],
    addChildView: vi.fn((view: unknown) => { this.contentView.children = [...this.contentView.children.filter(child => child !== view), view]; }),
    removeChildView: vi.fn((view: unknown) => { this.contentView.children = this.contentView.children.filter(child => child !== view); }),
  };
  getContentBounds() { return this.size; }
  isFocused() { return this.focused; }
  isDestroyed() { return this.destroyed; }
}
function open(agents = false) {
  const win = new Win(), state = { agents }, reload = vi.fn(), showLogs = vi.fn();
  const page = createStoppedPage(win as never, { agentsRunning: () => state.agents, reload, showLogs });
  return { win, state, reload, showLogs, page };
}
const shown = (view: FakeView) => decodeURIComponent(view.webContents.pages.at(-1)!.replace(/^data:[^,]*,/, ""));
const words = (html: string) => html.replace(/<(style|title)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, "\n").split("\n").map(line => line.trim()).filter(Boolean);
const click = (view: FakeView, url: string) => { const event = { preventDefault: vi.fn() }; view.webContents.emit("will-navigate", event, url); return event.preventDefault; };

beforeEach(() => { vi.useFakeTimers(); h.views.length = 0; });
afterEach(() => { vi.useRealTimers(); });

describe("the plain page", () => {
  it("says only what was drawn, and names agents only when they work", () => {
    expect(words(stoppedPageHtml(true))).toEqual(["This window stopped working", "Your agents are still running.", "Reload", "Show logs"]);
    expect(words(stoppedPageHtml(false))).toEqual(["This window stopped working", "Reload", "Show logs"]);
  });

  it("needs nothing from the app: no script, no file and no address outside itself", () => {
    const html = stoppedPageHtml(true);
    expect(html).not.toMatch(/<script|<img|<link|src=|url\(|https?:|file:|\son[a-z]+=/i);
    const { page } = open(true);
    page.show();
    const { webPreferences } = h.views[0]!.options;
    expect(webPreferences).toMatchObject({ javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(webPreferences).not.toHaveProperty("preload");
    expect(h.views[0]!.webContents.openHandler?.()).toEqual({ action: "deny" });
  });

  it("covers the whole window, above everything in it, and follows its size", () => {
    const { win, page } = open();
    const browserView = {}, bar = {};
    win.contentView.addChildView(browserView);
    page.show();
    const view = h.views[0]!;
    expect(win.contentView.children.at(-1)).toBe(view);
    expect(view.bounds).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
    win.size = { ...win.size, width: 900, height: 700 };
    win.emit("resize");
    expect(view.bounds).toEqual({ x: 0, y: 0, width: 900, height: 700 });
    win.contentView.addChildView(bar);
    vi.advanceTimersByTime(2_000);
    expect(win.contentView.children.at(-1)).toBe(view);
  });

  it("goes back to one view when it is asked for again, and leaves nothing behind", () => {
    const { win, page } = open();
    page.show(); page.show();
    expect(h.views).toHaveLength(1);
    expect(h.views[0]!.webContents.pages).toHaveLength(1);
    page.hide(); page.hide();
    expect(win.contentView.children).toEqual([]);
    expect(h.views[0]!.webContents.close).toHaveBeenCalledOnce();
    expect(win.listenerCount("resize")).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
    page.show();
    expect(h.views).toHaveLength(2);
  });

  it("follows the agents while it is up", () => {
    const { state, page } = open(true);
    page.show();
    const view = h.views[0]!;
    expect(shown(view)).toContain("Your agents are still running.");
    vi.advanceTimersByTime(10_000);
    expect(view.webContents.pages).toHaveLength(1);
    state.agents = false;
    vi.advanceTimersByTime(2_000);
    expect(shown(view)).not.toContain("Your agents are still running.");
    expect(view.webContents.pages).toHaveLength(2);
  });

  it("runs its two buttons and never leaves the page", () => {
    const { page, reload, showLogs } = open();
    page.show();
    const view = h.views[0]!;
    expect(shown(view)).toContain('action="zeros-window:reload"');
    expect(shown(view)).toContain('action="zeros-window:logs"');
    expect(click(view, "zeros-window:reload?")).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(click(view, "zeros-window:logs?")).toHaveBeenCalledOnce();
    expect(showLogs).toHaveBeenCalledOnce();
    expect(click(view, "https://example.test/")).toHaveBeenCalledOnce();
    expect(click(view, "file:///dropped.html")).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(showLogs).toHaveBeenCalledOnce();
  });

  it("takes the keyboard only in the window the person is in, and gives it back", () => {
    const { win, page } = open();
    page.show();
    expect(h.views[0]!.webContents.focus).toHaveBeenCalledOnce();
    page.hide();
    expect(win.webContents.focus).toHaveBeenCalledOnce();
    win.focused = false;
    page.show(); page.hide();
    expect(h.views[1]!.webContents.focus).not.toHaveBeenCalled();
    expect(win.webContents.focus).toHaveBeenCalledOnce();
  });

  it("is made again when its own process ends", () => {
    const { win, state, page } = open(true);
    page.show();
    const view = h.views[0]!, end = () => view.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    vi.advanceTimersByTime(3_000);
    state.agents = false;
    end();
    vi.advanceTimersByTime(1);
    expect(win.contentView.children).toEqual([view]);
    expect(view.webContents.pages).toHaveLength(2);
    expect(words(shown(view))).toEqual(["This window stopped working", "Reload", "Show logs"]);
    // Never faster than it looks after itself, should it keep ending.
    for (let i = 0; i < 5; i++) { end(); vi.advanceTimersByTime(100); }
    expect(view.webContents.pages).toHaveLength(2);
    vi.advanceTimersByTime(2_000);
    expect(view.webContents.pages).toHaveLength(3);
    end();
    page.hide();
    vi.advanceTimersByTime(60_000);
    expect(view.webContents.pages).toHaveLength(3);
    expect(win.contentView.children).toEqual([]);
  });

  it("makes no trouble when the window is gone", () => {
    const { win, page } = open();
    page.show(); page.hide(); page.show();
    expect(h.views).toHaveLength(2);
    win.destroyed = true;
    expect(() => { page.hide(); page.show(); }).not.toThrow();
    expect(h.views).toHaveLength(2);
  });
});
