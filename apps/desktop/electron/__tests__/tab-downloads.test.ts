import { EventEmitter } from "node:events";
import type { DownloadItem, WebContents, WebFrameMain } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DownloadView, TabDownload } from "../../shared/browser-downloads";
import { DownloadClicks } from "../browser/download-clicks";
import type { BrowserDownloads, DownloadSource } from "../browser/downloads";
import { TabDownloads, type PreviewWindow } from "../browser/tab-downloads";

const APP = "file:///Applications/Zeros.app/dist/index.html";
const GRANT = "https://grant-7f3a.preview.example";

interface Frame {
  name: string;
  url: string;
  parent: Frame | null;
  executeJavaScript?: (code: string, gesture: boolean) => Promise<unknown>;
}
const frame = (name: string, url: string, parent: Frame | null): Frame => ({
  name, url, parent, executeJavaScript: async () => "Orders",
});
const gone = (): Frame =>
  Object.defineProperty(frame("", "", null), "parent", {
    get() { throw new Error("Render frame was disposed before WebFrameMain could be accessed"); },
  });

const view = (state: DownloadView["state"], input: Partial<DownloadView> = {}): DownloadView => ({
  id: "download-1", state, fileName: "report.csv", count: 1, site: "http://localhost:3000",
  receivedBytes: 0, totalBytes: 0, folder: "Downloads", ...input,
});

function setup() {
  const session = new EventEmitter();
  const contentsOf = (mainFrame: Frame) =>
    Object.assign(new EventEmitter(), { mainFrame, focusedFrame: null as Frame | null, session, getTitle: () => "Popup" });
  const mainFrame = frame("", APP, null);
  const app = contentsOf(mainFrame);
  const popup = contentsOf(frame("", "http://localhost:3000/popup", null));
  const other = contentsOf(frame("", "http://localhost:9/", null));
  const started: DownloadSource[] = [];
  const emitted: TabDownload[] = [];
  const downloads = {
    start: vi.fn(async (_item: unknown, source: DownloadSource) => { started.push(source); }),
    sources: vi.fn((): DownloadSource[] => []),
    answer: vi.fn(() => true), stop: vi.fn(() => true), stopAll: vi.fn(), leave: vi.fn(), savedPath: vi.fn(() => null),
    views: vi.fn((): { source: DownloadSource; view: DownloadView }[] => []),
  };
  const ask = vi.fn<PreviewWindow["ask"]>();
  const clicks = new DownloadClicks();
  const frames = new Map<number, Frame>();
  const tabs = new TabDownloads({
    downloads: downloads as unknown as BrowserDownloads,
    clicks,
    appContents: () => app as unknown as WebContents,
    isAppUrl: (url) => url === APP || url.startsWith("http://localhost:5193/"),
    tabFrameName: (candidate, main) => {
      const known = candidate as unknown as Frame;
      return known.parent === (main as unknown as Frame) && known.name.startsWith("zeros-browser-") ? known.name : null;
    },
    isGrantAddress: (url) => url.startsWith(GRANT),
    frameById: (_process, id) => frames.get(id) as unknown as WebFrameMain | undefined,
    emit: (download) => emitted.push(download),
    previewWindow: (contents) =>
      contents === (popup as unknown as WebContents) ? { frameName: "zeros-browser-tab-1", ask } : null,
  });
  tabs.watchSession(session as never);
  const start = (from: Frame | null, input: { url?: string; contents?: EventEmitter | null; initiator?: string } = {}) => {
    const event = { preventDefault: vi.fn() };
    const item = {
      getURL: () => input.url ?? "http://localhost:3000/report.csv",
      getInitiatorOrigin: () => input.initiator ?? "",
    } as unknown as DownloadItem;
    session.emit("will-download", event, item, input.contents === null ? undefined : input.contents ?? app, from);
    return { event, item, source: started.at(-1) };
  };
  tabs.watchWindow(app as unknown as WebContents);
  /** A frame of the window shows a new page. */
  const shows = (from: Frame, url = from.url) => {
    frames.set(frames.size + 1, from);
    app.emit("did-frame-navigate", {}, url, 200, "OK", false, 1, frames.size);
  };
  return { shows, session, app, popup, other, mainFrame, downloads, started, emitted, tabs, start, ask, clicks };
}

let page: ReturnType<typeof setup>;
beforeEach(() => { page = setup(); });
afterEach(() => { vi.useRealTimers(); });

describe("whose download it is", () => {
  it("leaves the app's own saves alone", () => {
    const { mainFrame, other, start, tabs, app } = page;
    for (const url of [`blob:${APP}/1`, "data:text/html,x", "http://localhost:3000/report.csv"]) {
      expect(start(mainFrame, { url }).event.preventDefault).not.toHaveBeenCalled();
    }
    start(frame("design-frame", "about:srcdoc", mainFrame));
    start(frame("zeros-browser-design-ab12-1", "http://localhost:3000/", mainFrame));
    // Another window of the app, such as the one that draws a Design export.
    start(frame("", "about:blank", null), { contents: other });
    expect(page.started).toEqual([]);
    expect(tabs.isAppDownload({ getInitiatorOrigin: () => "" } as never, app as never, mainFrame as never)).toBe(true);
  });

  it.each([
    ["the page", (tab: Frame) => tab],
    ["a frame inside the page", (tab: Frame) => frame("ad", "https://ads.example/", frame("mid", "about:srcdoc", tab))],
  ])("takes a download of %s, with any kind of address", (_name, from) => {
    const tab = frame("zeros-browser-tab-1", "http://localhost:3000/orders", page.mainFrame);
    for (const url of ["http://localhost:3000/a.csv", "blob:http://localhost:3000/1", "blob:null/1", "data:text/csv,a"]) {
      const { source, item } = page.start(from(tab), { url });
      expect(source?.key).toBe("zeros-browser-tab-1");
      expect(page.tabs.isAppDownload(item, page.app as never, from(tab) as never)).toBe(false);
    }
    expect(new Set(page.started).size).toBe(1);
  });

  it("refuses a page's download when its frame is gone, never the app's own", () => {
    for (const lost of [null, gone()]) {
      expect(page.start(lost, { initiator: "http://localhost:3000" }).event.preventDefault).toHaveBeenCalled();
      expect(page.start(lost, { initiator: "null" }).event.preventDefault).toHaveBeenCalled();
      for (const initiator of ["", "file://", "http://localhost:5193"]) {
        expect(page.start(lost, { initiator }).event.preventDefault).not.toHaveBeenCalled();
      }
    }
    expect(page.started).toEqual([]);
  });

  it("belongs to the tab whose page started it, also when that page is gone by then", () => {
    const first = frame("zeros-browser-tab-1", "http://localhost:3000/orders", page.mainFrame);
    const second = frame("zeros-browser-tab-2", "https://shop.example/", page.mainFrame);
    page.shows(first);
    page.shows(second);
    page.shows(frame("ad", "https://ads.example/", second));
    page.shows(first, "http://localhost:3000/thanks");
    const { event, source, item } = page.start(null, { initiator: "http://localhost:3000", url: "data:text/csv,a", contents: null });
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(source!.key).toBe("zeros-browser-tab-1");
    expect(source!.site("data:text/csv,a")).toBe("http://localhost:3000");
    expect(page.tabs.isAppDownload(item, page.app as never, null)).toBe(false);
    expect(page.start(gone(), { initiator: "https://ads.example" }).source!.key).toBe("zeros-browser-tab-2");
    // Without a page or a window, the app's own is told by its address.
    expect(page.start(null, { initiator: "file://", contents: null }).event.preventDefault).not.toHaveBeenCalled();
    expect(page.started).toHaveLength(2);
    // A closed-off frame has no site: the page that changed last had it.
    expect(page.start(null, { initiator: "null" }).source!.key).toBe("zeros-browser-tab-1");
  });

  it("watches a session once", () => {
    page.tabs.watchSession(page.session as never);
    expect(page.session.listenerCount("will-download")).toBe(1);
  });
});

describe("where a file comes from", () => {
  const siteOf = (url: string, pageUrl = "http://localhost:3000/orders") => {
    const { source } = page.start(frame("zeros-browser-tab-1", pageUrl, page.mainFrame), { url });
    return source!.site(url);
  };

  it("is the page for a file it built, and the link's own site for any other", () => {
    expect(siteOf("blob:http://localhost:3000/1")).toBe("http://localhost:3000");
    expect(siteOf("data:text/csv,a")).toBe("http://localhost:3000");
    expect(siteOf("blob:null/1")).toBe("http://localhost:3000");
    expect(siteOf("https://cdn.example/a.zip")).toBe("https://cdn.example");
  });

  it("is never the address that only grants access to a Cloud preview", () => {
    expect(siteOf(`${GRANT}/a.csv`, `${GRANT}/orders`)).toBeNull();
    expect(siteOf(`blob:${GRANT}/1`, `${GRANT}/orders`)).toBeNull();
    expect(siteOf("data:text/csv,a", `${GRANT}/orders`)).toBeNull();
    expect(siteOf("https://cdn.example/a.zip", `${GRANT}/orders`)).toBe("https://cdn.example");
  });

  it("names a file after the page's title", async () => {
    const { source } = page.start(frame("zeros-browser-tab-1", "http://localhost:3000/", page.mainFrame));
    expect(await source!.title()).toBe("Orders");
  });
});

describe("cards of a tab", () => {
  it("answers only what a tab showed", () => {
    const { source } = page.start(frame("zeros-browser-tab-1", "http://localhost:3000/", page.mainFrame));
    expect(page.tabs.answer("download-1", true, 1)).toBe(false);
    source!.show(view("ask"));
    expect(page.emitted).toEqual([{ ...view("ask"), frameName: "zeros-browser-tab-1" }]);
    expect(page.tabs.answer("download-1", true, 1)).toBe(true);
    expect(page.downloads.answer).toHaveBeenCalledExactlyOnceWith("download-1", true, 1);
    expect(page.tabs.stop("download-of-an-agent")).toBe(false);
  });

  it("ends the questions of a closed tab and lets its downloads go on", () => {
    const { source } = page.start(frame("zeros-browser-tab-1", "http://localhost:3000/", page.mainFrame));
    page.start(frame("zeros-browser-tab-2", "http://localhost:3000/", page.mainFrame));
    page.tabs.closeTabs(["zeros-browser-tab-1", "zeros-browser-unknown"]);
    expect(page.downloads.leave).toHaveBeenCalledExactlyOnceWith(source, { stopLoading: false });
  });

  it("ends a Cloud preview's downloads when the person signs out, also of a closed tab, and no others", () => {
    const { source: cloud } = page.start(frame("zeros-browser-tab-1", `${GRANT}/`, page.mainFrame), { url: "data:text/csv,a" });
    const { source: closed } = page.start(frame("zeros-browser-tab-3", `${GRANT}/`, page.mainFrame));
    const { source: local } = page.start(frame("zeros-browser-tab-2", "http://localhost:3000/", page.mainFrame));
    page.downloads.sources.mockReturnValue([cloud!, closed!, local!]);
    page.tabs.closeTabs(["zeros-browser-tab-3"]);
    page.tabs.signOut();
    expect(page.downloads.stopAll.mock.calls).toEqual([[cloud], [closed]]);
  });
});

describe("clicks", () => {
  it("counts a click for the page it went to", () => {
    const tab = frame("zeros-browser-tab-1", "http://localhost:3000/", page.mainFrame);
    const press = vi.spyOn(page.clicks, "press");
    page.app.focusedFrame = frame("inner", "about:srcdoc", tab);
    page.app.emit("before-mouse-event", {}, { type: "mouseMove" });
    page.app.emit("before-mouse-event", {}, { type: "mouseDown", clickCount: 1 });
    page.app.emit("before-mouse-event", {}, { type: "mouseUp", clickCount: 1 });
    page.app.focusedFrame = page.mainFrame;
    page.app.emit("before-input-event", {}, { type: "keyDown", key: "Enter" });
    page.app.focusedFrame = gone();
    page.app.emit("before-mouse-event", {}, { type: "mouseUp", clickCount: 1 });
    expect(press.mock.calls).toEqual([["zeros-browser-tab-1"], [null], [null]]);
  });
});

describe("a separate preview window", () => {
  beforeEach(() => vi.useFakeTimers());
  const open = () => page.start(page.popup.mainFrame, { contents: page.popup }).source!;

  it("asks in its own window, with one sheet for the files of a click", async () => {
    page.ask.mockResolvedValue(true);
    const source = open();
    source.show(view("ask"));
    source.show(view("ask", { count: 2 }));
    expect(page.ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(page.ask).toHaveBeenCalledExactlyOnceWith("Download 2 files from localhost:3000?", expect.any(AbortSignal));
    expect(page.downloads.answer).toHaveBeenCalledExactlyOnceWith("download-1", true, 2);
    expect(page.emitted).toEqual([]);
    source.show(view("done"));
    // The end shows in the tab the window came from.
    expect(page.emitted).toEqual([{ ...view("done"), frameName: "zeros-browser-tab-1" }]);
  });

  it("changes an open sheet when one more file comes, and keeps the next question for later", async () => {
    const answers: Array<(allow: boolean) => void> = [];
    page.ask.mockImplementation((_message, signal) => new Promise((resolve) => {
      answers.push(resolve);
      signal.addEventListener("abort", () => resolve(false));
    }));
    const source = open();
    source.show(view("ask"));
    await vi.advanceTimersByTimeAsync(300);
    source.show(view("ask", { count: 2 }));
    source.show(view("ask", { id: "download-2", fileName: "next.csv" }));
    await vi.advanceTimersByTimeAsync(300);
    expect(page.ask.mock.calls.map(([message]) => message)).toEqual([
      "Download report.csv from localhost:3000?", "Download 2 files from localhost:3000?",
    ]);
    expect(page.downloads.answer).not.toHaveBeenCalled();
    answers[1]!(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(page.downloads.answer).toHaveBeenCalledExactlyOnceWith("download-1", false, 2);
    expect(page.ask.mock.lastCall?.[0]).toBe("Download next.csv from localhost:3000?");
  });

  it("closes the sheet of a question that ended, and leaves with its window", async () => {
    let signal: AbortSignal | undefined;
    page.ask.mockImplementation((_message, given) => { signal = given; return new Promise(() => undefined); });
    const source = open();
    source.show(view("ask"));
    await vi.advanceTimersByTimeAsync(300);
    source.show(view("gone"));
    expect(signal?.aborted).toBe(true);
    page.tabs.closeTabs(["zeros-browser-tab-1"]);
    expect(page.downloads.leave).not.toHaveBeenCalled();
    page.popup.emit("destroyed");
    expect(page.downloads.leave).toHaveBeenCalledExactlyOnceWith(source, { stopLoading: false });
  });
});
