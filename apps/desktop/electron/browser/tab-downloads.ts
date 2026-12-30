// Downloads of the person's own Browser tabs and of separate preview windows.
// Tabs are frames of the app window and share its session, so what the app
// saves itself (Save, Download, exports) arrives at the same place and is told
// apart here, by the frame it comes from.

import type { DownloadItem, Session, WebContents, WebFrameMain } from "electron";

import { downloadQuestion, type DownloadView, type TabDownload } from "../../shared/browser-downloads";
import { downloadSite, pageTitle } from "./download-address";
import { isPress, type DownloadClicks } from "./download-clicks";
import type { BrowserDownloads, DownloadSource } from "./downloads";
import { httpOrigin } from "./page-notices";

/** Live pages on the Design canvas are named like tabs, and are none. */
const DESIGN_FRAME = "zeros-browser-design-";
/** The files of one click arrive one by one; the sheet waits for them. */
const SHEET_WAIT_MS = 250;
const MAX_SHOWN = 200;
const MAX_TABS = 100;
const MAX_SITES = 8;
const MAX_MISSED = 20;

export interface PreviewWindow {
  /** The tab it was opened from. */
  frameName: string;
  /** Resolves true for Download. `signal` closes the sheet. */
  ask(message: string, signal: AbortSignal): Promise<boolean>;
}

export interface TabDownloadsOptions {
  downloads: BrowserDownloads;
  clicks: DownloadClicks;
  appContents(): WebContents | null;
  isAppUrl(url: string): boolean;
  /** The pinned name of a tab's own frame, or null. */
  tabFrameName(frame: WebFrameMain, mainFrame: WebFrameMain): string | null;
  previewWindow(contents: WebContents): PreviewWindow | null;
  frameById(processId: number, routingId: number): WebFrameMain | undefined;
  /** Set for the address behind a Cloud preview, which only grants access and
   * is never shown, also when it is over. `account`: who was signed in. */
  grantOf(url: string): { account: string | null } | null;
  emit(download: TabDownload): void;
}

interface Page {
  url: string;
  title(): Promise<unknown>;
}

interface Tab {
  source: DownloadSource;
  frameName: string;
  inWindow: boolean;
  page: Page;
}

export class TabDownloads {
  private readonly tabs = new Map<string, Tab>();
  private readonly sessions = new WeakSet<Session>();
  /** Cards of tabs. The agent's downloads are answered in its chat only. */
  private readonly shown = new Set<string>();
  /** The accounts of Cloud previews, also of tabs that are closed by now. */
  private readonly accounts = new WeakMap<DownloadSource, Set<string>>();
  /** The sites each tab showed lately, by its frame's name. The tab that
   * changed last comes last. */
  private readonly sites = new Map<string, readonly string[]>();
  /** What failed while no window could say so. Null: one listens. */
  private missed: TabDownload[] | null = null;

  constructor(private readonly options: TabDownloadsOptions) {}

  /** Every session whose pages are Browser tabs needs this one line. */
  watchSession(session: Session): void {
    if (this.sessions.has(session)) return;
    this.sessions.add(session);
    session.on("will-download", (event, item, contents, frame) => {
      const page = this.pageOf(item, contents, frame);
      if (page === undefined) return;
      if (page === null) {
        event.preventDefault();
        return;
      }
      void this.options.downloads.start(item, page.source);
    });
  }

  /** Counts the clicks that may start a download, and remembers which tab
   * showed which site: a server can take so long that the page moved on. */
  watchWindow(contents: WebContents): void {
    const press = (_event: unknown, input: { type: string }) => {
      if (isPress(input)) this.options.clicks.press(this.focusedPage(contents));
    };
    contents.on("before-mouse-event", press);
    contents.on("before-input-event", press);
    contents.on("did-start-navigation", ({ frame, isMainFrame, isSameDocument }) => {
      const page = this.ownPage(contents, frame, isMainFrame);
      if (page) this.options.clicks.start(page, isSameDocument);
    });
    contents.on("did-frame-navigate", (_event, url, _code, _status, isMain, processId, routingId) => {
      const frame = this.options.frameById(processId, routingId);
      const page = this.ownPage(contents, frame, isMain);
      if (page) this.options.clicks.arrive(page);
      const site = httpOrigin(url);
      const name = site && frame && this.tabName(frame, contents.mainFrame);
      if (!name) return;
      const sites = [...(this.sites.get(name) ?? []).filter((known) => known !== site), site];
      this.sites.delete(name);
      this.sites.set(name, sites.slice(-MAX_SITES));
      if (this.sites.size > MAX_TABS) this.sites.delete(this.sites.keys().next().value!);
    });
  }

  /** The person sent a tab, or a separate preview window, somewhere from
   * outside its page. */
  send(page: string | WebContents): void {
    if (typeof page !== "string") this.options.clicks.send(windowKey(page));
    else if (!page.startsWith(DESIGN_FRAME)) this.options.clicks.send(page);
  }

  /** Whether the app itself saves this file, so that nothing here counts. */
  isAppDownload(item: DownloadItem, contents: WebContents | null | undefined, frame: WebFrameMain | null): boolean {
    return this.keyOf(item, contents, frame) === undefined;
  }

  answer(id: string, allow: boolean, count: number): boolean {
    return this.shown.has(id) && this.options.downloads.answer(id, allow, count);
  }

  stop(id: string): boolean {
    return this.shown.has(id) && this.options.downloads.stop(id);
  }

  savedPath(id: string): string | null {
    return this.options.downloads.savedPath(id);
  }

  /** What a window that loads now has to show: what failed meanwhile, and what
   * is still open. A preview window asks itself. */
  open(): TabDownload[] {
    const missed = this.missed ?? [];
    this.missed = null;
    return [...missed, ...this.options.downloads.views().flatMap(({ source, view }) => {
      const tab = [...this.tabs.values()].find((each) => each.source === source);
      return tab && !(tab.inWindow && view.state === "ask") ? [{ ...view, frameName: tab.frameName }] : [];
    })];
  }

  /** Nobody listens until the next `open`. */
  awaitWindow(): void {
    this.missed ??= [];
  }

  /** Tabs the person closed: their questions count as no, what they started
   * loads on. */
  closeTabs(frameNames: readonly string[]): void {
    for (const [key, tab] of [...this.tabs]) {
      if (!tab.inWindow && frameNames.includes(tab.frameName)) this.leave(key);
    }
  }

  closeAll(): void {
    this.awaitWindow();
    for (const key of [...this.tabs.keys()]) this.leave(key);
  }

  /** Nothing more comes from the Cloud previews of an account that signed out. */
  signOut(account: string): void {
    for (const source of this.options.downloads.sources()) {
      if (this.accounts.get(source)?.has(account)) this.options.downloads.stopAll(source);
    }
  }

  private leave(key: string): void {
    const tab = this.tabs.get(key);
    if (!tab) return;
    this.tabs.delete(key);
    this.options.clicks.forget(key);
    this.options.downloads.leave(tab.source, { stopLoading: false });
  }

  /** Undefined: not a page's. Null: a page's, but nobody knows of which tab.
   * `top` is null when the page is gone already. */
  private keyOf(
    item: DownloadItem,
    contents: WebContents | null | undefined,
    frame: WebFrameMain | null,
  ): { key: string; frameName: string; top: WebFrameMain | null; window: PreviewWindow | null } | null | undefined {
    // Electron names no window for a page that is gone by the time the
    // server answers.
    if (contents && contents !== this.options.appContents()) {
      const window = this.options.previewWindow(contents);
      return window && { key: windowKey(contents), frameName: window.frameName, top: contents.mainFrame, window }
        || undefined;
    }
    const top = contents ? topFrame(frame, contents.mainFrame) : null;
    if (top === "app") return undefined;
    if (!contents || top === null) {
      // The app's own frame outlives its downloads, so one that is gone was a
      // page's. Its address says so too.
      const initiator = item.getInitiatorOrigin();
      if (initiator !== "null" && (!/^https?:/.test(initiator) || this.options.isAppUrl(`${initiator}/`))) return undefined;
      const frameName = [...this.sites].reverse().find(([, sites]) => initiator === "null" || sites.includes(initiator))?.[0];
      return frameName ? { key: frameName, frameName, top: null, window: null } : null;
    }
    const frameName = this.options.tabFrameName(top, contents.mainFrame);
    if (!frameName || frameName.startsWith(DESIGN_FRAME)) return undefined;
    return { key: frameName, frameName, top, window: null };
  }

  private pageOf(item: DownloadItem, contents: WebContents | null | undefined, frame: WebFrameMain | null): Tab | null | undefined {
    const found = this.keyOf(item, contents, frame);
    if (!found) return found;
    const { key, frameName, top, window } = found;
    const url = top ? (readable(() => top.url) ?? "") : item.getInitiatorOrigin();
    const page: Page = {
      url,
      title: async () => (window ? contents?.getTitle() : top?.executeJavaScript("document.title", false)),
    };
    let tab = this.tabs.get(key);
    if (tab) tab.page = page;
    else {
      tab = { frameName, inWindow: window !== null, page, source: this.source(key, frameName, window) };
      this.tabs.set(key, tab);
      if (window) contents?.once("destroyed", () => this.leave(key));
    }
    for (const address of [url, item.getURL()]) {
      const account = this.options.grantOf(address)?.account;
      if (account) this.accounts.set(tab.source, (this.accounts.get(tab.source) ?? new Set()).add(account));
    }
    return tab;
  }

  private source(key: string, frameName: string, window: PreviewWindow | null): DownloadSource {
    const page = () => this.tabs.get(key)?.page;
    const emit = (view: DownloadView) => {
      this.shown.add(view.id);
      while (this.shown.size > MAX_SHOWN) this.shown.delete(this.shown.values().next().value!);
      if (this.missed && view.state === "failed") this.missed = [...this.missed, { ...view, frameName }].slice(-MAX_MISSED);
      else this.options.emit({ ...view, frameName });
    };
    const sheet = window && new Sheet(window, (id, allow, count) => this.options.downloads.answer(id, allow, count));
    return {
      key,
      isNewClick: (gesture) => this.options.clicks.isNew(key, gesture),
      answered: () => this.options.clicks.answered(key),
      site: (url) => {
        const site = downloadSite(url, page()?.url ?? "");
        return site && this.options.grantOf(site) ? null : site;
      },
      title: async () => {
        const { url, title } = page() ?? {};
        const text = await title?.();
        return typeof text === "string" ? pageTitle(text, url ?? "") : "";
      },
      show: (view) => {
        if (sheet?.show(view)) return;
        emit(view);
      },
    };
  }

  private focusedPage(contents: WebContents): string | null {
    const window = contents === this.options.appContents() ? null : this.options.previewWindow(contents);
    if (window) return windowKey(contents);
    return readable(() => this.tabName(contents.focusedFrame, contents.mainFrame));
  }

  /** The page whose own frame this is, not one inside it. */
  private ownPage(contents: WebContents, frame: WebFrameMain | null | undefined, isMain: boolean): string | null {
    if (contents !== this.options.appContents()) return isMain ? windowKey(contents) : null;
    return frame && readable(() => frame.parent) === contents.mainFrame ? this.tabName(frame, contents.mainFrame) : null;
  }

  private tabName(frame: WebFrameMain | null, mainFrame: WebFrameMain): string | null {
    const top = topFrame(frame, mainFrame);
    const name = top && top !== "app" ? this.options.tabFrameName(top, mainFrame) : null;
    return name && !name.startsWith(DESIGN_FRAME) ? name : null;
  }
}

/** A separate preview window asks with the Mac's own sheet. Its results show
 * in the tab it came from. */
class Sheet {
  private open: { id: string; count: number; close: AbortController } | null = null;
  private waiting: { view: DownloadView; timer: NodeJS.Timeout } | null = null;
  private readonly next: DownloadView[] = [];

  constructor(
    private readonly window: PreviewWindow,
    private readonly answer: (id: string, allow: boolean, count: number) => boolean,
  ) {}

  /** True when the view was for the sheet. */
  show(view: DownloadView): boolean {
    if (view.state === "ask") {
      const current = this.open?.id ?? this.waiting?.view.id ?? view.id;
      if (current === view.id) {
        this.schedule(view);
        return true;
      }
      const known = this.next.findIndex(({ id }) => id === view.id);
      if (known >= 0) this.next[known] = view;
      else this.next.push(view);
      return true;
    }
    if (view.state !== "gone") return false;
    this.drop(view.id);
    return false;
  }

  private schedule(view: DownloadView): void {
    clearTimeout(this.waiting?.timer);
    this.waiting = { view, timer: setTimeout(() => void this.ask(view), SHEET_WAIT_MS) };
  }

  private async ask(view: DownloadView): Promise<void> {
    this.waiting = null;
    this.open?.close.abort();
    const close = new AbortController();
    const open = { id: view.id, count: view.count, close };
    this.open = open;
    const message = downloadQuestion(view, view.site ?? "this page");
    const allow = await this.window.ask(message, close.signal).catch(() => false);
    if (this.open !== open || close.signal.aborted) return;
    this.open = null;
    this.answer(view.id, allow, view.count);
    this.advance();
  }

  private drop(id: string): void {
    const queued = this.next.findIndex((view) => view.id === id);
    if (queued >= 0) this.next.splice(queued, 1);
    if (this.waiting?.view.id === id) {
      clearTimeout(this.waiting.timer);
      this.waiting = null;
    }
    if (this.open?.id === id) {
      this.open.close.abort();
      this.open = null;
      this.advance();
    }
  }

  private advance(): void {
    if (this.open || this.waiting) return;
    const view = this.next.shift();
    if (view) this.schedule(view);
  }
}

const windowIds = new WeakMap<WebContents, string>();
let windowCount = 0;
function windowKey(contents: WebContents): string {
  let key = windowIds.get(contents);
  if (!key) windowIds.set(contents, (key = `preview-window-${(windowCount += 1)}`));
  return key;
}

/** The child of the app's own frame that `frame` is in, "app" for the app's
 * frame itself, null when it is gone. */
function topFrame(frame: WebFrameMain | null, mainFrame: WebFrameMain): WebFrameMain | "app" | null {
  if (!frame) return null;
  if (frame === mainFrame) return "app";
  try {
    let top = frame;
    while (top.parent && top.parent !== mainFrame) top = top.parent;
    return top.parent === mainFrame ? top : null;
  } catch {
    return null;
  }
}

function readable<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    // The frame is gone: every read of it throws.
    return null;
  }
}
