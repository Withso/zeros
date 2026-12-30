// Downloads of the person's own Browser tabs and of separate preview windows.
// Tabs are frames of the app window and share its session, so what the app
// saves itself (Save, Download, exports) arrives at the same place and is told
// apart here, by the frame it comes from. A page of another computer has
// contents of its own, in a session that nothing else uses.

import type { DownloadItem, Session, WebContents, WebFrameMain } from "electron";

import { downloadQuestion, type DownloadView, type TabDownload } from "../../shared/browser-downloads";
import type { AccountsLeft } from "../ipc/commands/auth-session";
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
  elsewhere: boolean;
  page: Page;
}

interface Origin {
  key: string;
  frameName: string;
  /** Null when the page is gone already. */
  top: WebFrameMain | null;
  window: PreviewWindow | null;
  elsewhere: boolean;
}

export class TabDownloads {
  private readonly tabs = new Map<string, Tab>();
  private readonly sessions = new WeakSet<Session>();
  /** Cards of tabs. The agent's downloads are answered in its chat only. */
  private readonly shown = new Set<string>();
  /** The accounts of Cloud previews and of pages of other computers, also of
   * tabs that are closed by now. */
  private readonly accounts = new WeakMap<DownloadSource, Set<string>>();
  /** Pages of other computers: whose tab each is, and whose each session.
   * Null: that person signed out. */
  private readonly pages = new WeakMap<WebContents, string>();
  private readonly elsewhere = new Map<Session, string | null>();
  private readonly fromElsewhere = new WeakSet<DownloadSource>();
  /** The sites each tab showed lately, by its frame's name. The tab that
   * changed last comes last. By session, since `localhost:3000` is another
   * page on each computer. */
  private readonly sites = new WeakMap<Session, Map<string, readonly string[]>>();
  /** What failed while no window could say so. Null: one listens. */
  private missed: { source: DownloadSource; download: TabDownload }[] | null = null;

  constructor(private readonly options: TabDownloadsOptions) {}

  /** Every session whose pages are Browser tabs needs this one line. */
  watchSession(session: Session): void {
    if (this.sessions.has(session)) return;
    this.sessions.add(session);
    session.on("will-download", (event, item, contents, frame) => {
      const page = this.pageOf(session, item, contents, frame);
      if (page === undefined) return;
      if (page === null) {
        event.preventDefault();
        return;
      }
      if (this.options.clicks.replaces(page.source.key)) this.options.downloads.dropQuestions(page.source);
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
      const left = page && this.options.clicks.arrive(page) ? this.tabs.get(page) : undefined;
      if (left) this.options.downloads.dropQuestions(left.source);
      const name = this.pages.get(contents) ?? (frame && this.tabName(frame, contents.mainFrame));
      if (name) this.visited(contents.session, name, url);
    });
  }

  /** The same for a page of another computer. Call it before the page loads. */
  watchPage(contents: WebContents, frameName: string, account: string): void {
    this.pages.set(contents, frameName);
    this.elsewhere.set(contents.session, account);
    this.watchSession(contents.session);
    this.watchWindow(contents);
  }

  /** The person sent a tab, or a separate preview window, somewhere from
   * outside its page. */
  send(page: string | WebContents): void {
    if (typeof page !== "string") this.options.clicks.send(windowKey(page));
    else if (!page.startsWith(DESIGN_FRAME)) this.options.clicks.send(page);
  }

  /** The app loads a tab's page anew by itself. */
  renew(frameName: string): void {
    this.options.clicks.renew(frameName);
  }

  private visited(session: Session, frameName: string, url: string): void {
    const site = httpOrigin(url);
    if (!site) return;
    let tabs = this.sites.get(session);
    if (!tabs) this.sites.set(session, (tabs = new Map()));
    const sites = [...(tabs.get(frameName) ?? []).filter((known) => known !== site), site];
    tabs.delete(frameName);
    tabs.set(frameName, sites.slice(-MAX_SITES));
    if (tabs.size > MAX_TABS) tabs.delete(tabs.keys().next().value!);
  }

  /** The tab that showed this site last. A closed-off frame has none. */
  private lastWith(session: Session | undefined, initiator: string): string | null {
    const tabs = session && this.sites.get(session);
    return [...(tabs ?? [])].reverse().find(([, sites]) => initiator === "null" || sites.includes(initiator))?.[0] ?? null;
  }

  /** Whether the app itself saves this file, so that nothing here counts. */
  isAppDownload(item: DownloadItem, contents: WebContents | null | undefined, frame: WebFrameMain | null): boolean {
    return this.originOf(null, item, contents, frame) === undefined;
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
    const missed = (this.missed ?? []).map(({ download }) => download);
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

  /** The person may not see pages of other computers any more: their questions
   * count as no. What loads ends with the connection, or here without a word
   * when the person signed out. */
  leavePages(signedOut: boolean): void {
    for (const [key, tab] of [...this.tabs]) if (tab.elsewhere) this.leave(key);
    if (!signedOut) return;
    // A click of the last moment: its file comes when the page is gone.
    for (const session of this.elsewhere.keys()) this.elsewhere.set(session, null);
    for (const source of this.options.downloads.sources()) {
      if (this.fromElsewhere.has(source)) this.options.downloads.stopAll(source);
    }
  }

  /** Nothing more comes from the pages of an account that isn't signed in any
   * more, and nobody who signs in next hears of its files. */
  signOut(left: AccountsLeft): void {
    const isGone = (source: DownloadSource) => [...(this.accounts.get(source) ?? [])]
      .some((account) => "signedOut" in left ? account === left.signedOut : !left.held.includes(account));
    if (this.missed) this.missed = this.missed.filter(({ source }) => !isGone(source));
    for (const source of this.options.downloads.sources()) if (isGone(source)) this.options.downloads.stopAll(source);
  }

  private leave(key: string): void {
    const tab = this.tabs.get(key);
    if (!tab) return;
    this.tabs.delete(key);
    this.options.clicks.forget(key);
    this.options.downloads.leave(tab.source, { stopLoading: false });
  }

  /** Undefined: not a page's. Null: a page's, but nobody knows of which tab.
   * `session`: null for the app window's own. */
  private originOf(
    session: Session | null,
    item: DownloadItem,
    contents: WebContents | null | undefined,
    frame: WebFrameMain | null,
  ): Origin | null | undefined {
    // Electron names no window for a page that is gone by the time the
    // server answers.
    if (session && this.elsewhere.has(session)) {
      if (this.elsewhere.get(session) === null) return null;
      const known = contents ? this.pages.get(contents) : undefined;
      const frameName = known ?? this.lastWith(session, item.getInitiatorOrigin());
      if (!frameName) return null;
      return { key: frameName, frameName, top: (known && contents?.mainFrame) || null, window: null, elsewhere: true };
    }
    if (contents && contents !== this.options.appContents()) {
      const window = this.options.previewWindow(contents);
      return window
        ? { key: windowKey(contents), frameName: window.frameName, top: contents.mainFrame, window, elsewhere: false }
        : undefined;
    }
    const top = contents ? topFrame(frame, contents.mainFrame) : null;
    if (top === "app") return undefined;
    if (!contents || top === null) {
      // The app's own frame outlives its downloads, so one that is gone was a
      // page's. Its address says so too.
      const initiator = item.getInitiatorOrigin();
      if (initiator !== "null" && (!/^https?:/.test(initiator) || this.options.isAppUrl(`${initiator}/`))) return undefined;
      const frameName = this.lastWith(session ?? this.options.appContents()?.session, initiator);
      return frameName ? { key: frameName, frameName, top: null, window: null, elsewhere: false } : null;
    }
    const frameName = this.options.tabFrameName(top, contents.mainFrame);
    if (!frameName || frameName.startsWith(DESIGN_FRAME)) return undefined;
    return { key: frameName, frameName, top, window: null, elsewhere: false };
  }

  private pageOf(
    session: Session,
    item: DownloadItem,
    contents: WebContents | null | undefined,
    frame: WebFrameMain | null,
  ): Tab | null | undefined {
    const found = this.originOf(session, item, contents, frame);
    if (!found) return found;
    const { key, frameName, top, window, elsewhere } = found;
    const url = top ? (readable(() => top.url) ?? "") : item.getInitiatorOrigin();
    const page: Page = {
      url,
      title: async () => (window || elsewhere ? contents?.getTitle() : top?.executeJavaScript("document.title", false)),
    };
    let tab = this.tabs.get(key);
    if (tab) tab.page = page;
    else {
      tab = { frameName, inWindow: window !== null, elsewhere, page, source: this.source(key, frameName, window, elsewhere) };
      this.tabs.set(key, tab);
      if (elsewhere) this.fromElsewhere.add(tab.source);
      if (window) contents?.once("destroyed", () => this.leave(key));
    }
    // There, an address of a preview here is another page.
    const accounts = elsewhere
      ? [this.elsewhere.get(session)]
      : [url, item.getURL()].map((address) => this.options.grantOf(address)?.account);
    for (const account of accounts) {
      if (account) this.accounts.set(tab.source, (this.accounts.get(tab.source) ?? new Set()).add(account));
    }
    return tab;
  }

  private source(key: string, frameName: string, window: PreviewWindow | null, elsewhere: boolean): DownloadSource {
    const page = () => this.tabs.get(key)?.page;
    const emit = (view: DownloadView) => {
      this.shown.add(view.id);
      while (this.shown.size > MAX_SHOWN) this.shown.delete(this.shown.values().next().value!);
      const download = { ...view, frameName };
      if (this.missed && view.state === "failed") this.missed = [...this.missed, { source, download }].slice(-MAX_MISSED);
      else this.options.emit(download);
    };
    const sheet = window && new Sheet(window, (id, allow, count) => this.options.downloads.answer(id, allow, count));
    const source: DownloadSource = {
      key,
      isNewClick: (gesture) => this.options.clicks.isNew(key, gesture),
      answered: () => this.options.clicks.answered(key),
      site: (url) => {
        const site = downloadSite(url, page()?.url ?? "");
        return site && !elsewhere && this.options.grantOf(site) ? null : site;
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
    return source;
  }

  private focusedPage(contents: WebContents): string | null {
    const elsewhere = this.pages.get(contents);
    if (elsewhere) return elsewhere;
    const window = contents === this.options.appContents() ? null : this.options.previewWindow(contents);
    if (window) return windowKey(contents);
    return readable(() => this.tabName(contents.focusedFrame, contents.mainFrame));
  }

  /** The page whose own frame this is, not one inside it. */
  private ownPage(contents: WebContents, frame: WebFrameMain | null | undefined, isMain: boolean): string | null {
    if (contents !== this.options.appContents()) return isMain ? (this.pages.get(contents) ?? windowKey(contents)) : null;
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
