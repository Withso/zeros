// One page of another computer for each Browser tab in the window: in that computer's session, laid over the window where its
// tab is, and driven from the tab's toolbar.
import { randomUUID } from "node:crypto";
import type { NativeImage, WebContents, WebContentsView } from "electron";
import { isLoopbackUrl, leadsToThisComputer } from "../../shared/loopback-url";
import { REMOTE_PAGE_EVENT, REMOTE_PAGE_PICKER_EVENT, type PageReason, type RemotePagePart, type RemotePagePicks, type RemotePageState, type RemotePageStill } from "../../shared/remote-pages";
import { frameLeaveWatchScript, parseFrameLeaveReport } from "../browser/frame-leave-asks";
import { FramePermissionAsks, FrameSitePermissions, classifyFramePermission, type FrameMediaSystemAccess } from "../browser/frame-permissions";
import { LocalCertificateAllowance, NoticeThrottle, SignInGate, httpOrigin, popupNoticeUrl } from "../browser/page-notices";
import type { TabDownloads } from "../browser/tab-downloads";
import { clampCaptureRegion, type CaptureRect } from "../iframe-picker-policy";
import type { CapturedPart } from "../page-part-capture";
import { portOf } from "./page-address";
import { PageRefused } from "./page-line";
import { PagePicker } from "./page-picker";
import { PageStills, alike } from "./page-stills";
import type { PageTab, RemotePage, RemotePages } from "./remote-pages";

/** The window's document that asked. Nobody else hears of its pages. */
export interface PageOwner { account: string; contents: number; document: number }
export interface PagePlace {
  bounds: { x: number; y: number; width: number; height: number };
  scale: number;
  /** The app shows a picture of it there. The page is as large as ever and goes on drawing. */
  aside?: boolean;
}
export type PageAppearance = "light" | "dark" | null;
/** The part of the app's window in which pages lie. */
export interface PageWindow {
  contentView: { addChildView(view: WebContentsView): void; removeChildView(view: WebContentsView): void };
  webContents: Pick<WebContents, "focus">;
  getContentSize(): number[];
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  setFullScreen(on: boolean): void;
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}
export interface PageTabsDeps {
  pages: Pick<RemotePages<WebContentsView>, "open" | "leave">;
  /** Whether this workspace is closed off there, with ports of its own. It fails with a {@link PageRefused}. */
  closedOff: (owner: PageOwner, hostId: string, workspaceId: string) => Promise<boolean>;
  /** Asks the computer itself whether this person may open pages of that workspace. It fails with a {@link PageRefused}. */
  allowed: (owner: PageOwner, hostId: string, workspaceId: string) => Promise<void>;
  tell: (owner: PageOwner, name: string, payload: unknown) => void;
  window: () => PageWindow | null;
  icon: (contents: WebContents, url: string, named: readonly string[]) => Promise<string | null>;
  picture: (contents: WebContents) => Promise<string | null>;
  part: (contents: WebContents, region: CaptureRect, fit: boolean) => Promise<CapturedPart>;
  /** The pictures that stand in for it: a new one, that for the window, and a part of one in its own pixels. */
  stills: { take: (contents: WebContents) => Promise<NativeImage | null>; pack: (image: NativeImage) => Uint8Array | null; cut: (image: NativeImage, region: CaptureRect, fit: boolean) => CapturedPart };
  /** The keys that the window keeps for itself, the menu of a right click, what the page may ask the person, and how its colors
   * are set. `openHere`: a link of that computer. */
  dress: (contents: WebContents, openHere: (url: string) => void, onScreen: () => boolean) => { appearance: (to: PageAppearance) => Promise<boolean>; outOfSight: () => void };
  media: FrameMediaSystemAccess | null;
  /** Who asks for the files that a page starts. Null: the app hasn't begun to. */
  downloads: () => Pick<TabDownloads, "watchPage" | "closeTabs" | "leavePages" | "send" | "renew"> | null;
}

/** What the window lets every page do. */
const FREE = new Set(["fullscreen", "pointerLock"]), FULL = "fullscreen";
/** The person, or the workspace, has no pages there now. */
const RIGHTS: ReadonlySet<PageReason> = new Set(["capability-not-granted", "full-terminal-required", "isolation-unavailable", "not-a-member", "no-workspace"]);
/** Told in words of its own. Anything else is a server that doesn't answer. */
const WORDS: ReadonlySet<PageReason> = new Set([...RIGHTS, "paused", "offline", "unavailable", "address", "not-allowed"]);
const NUMBERS: Partial<Record<PageReason, number>> = { closed: -102, "no-name": -105, unreadable: -370 };
/** `NO_TUNNEL`, `NO_ANSWER`: its proxy had none, and knows why. */
const BROKEN = -100, STOPPED = -3, NO_TUNNEL = -111, NO_ANSWER = -346;
/** A page that hangs doesn't keep its tab. */
const CLOSE_MS = 1_500, WATCH_AGAIN_MS = 250, HELD_MS = 1_000, ASK_AGAIN_MS = 2_000, DOING_MS = 5_000, CAME_MS = 1_000, TITLE = 1_000;
/** The page is back, and nothing on its picture is asked for any more. */
const STILLS_MS = 2_000;
/** As long as this Mac's own tabs wait for an answer. */
const LATE_MS = 30_000, TOO_LATE = -7;

/** What several tabs of one computer share: nobody answers a site twice, and nothing here is shared with this Mac's own pages. */
interface Site { signIn: SignInGate; certificates: LocalCertificateAllowance; asks: FramePermissionAsks }

/** Every address means another computer, so `0.0.0.0` or `[::]` as its servers print it is that one. Null: it is no page. */
function there(value: string): string | null {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return null;
    if (url.hostname === "0.0.0.0" || (leadsToThisComputer(url.href) && !isLoopbackUrl(url.href))) url.hostname = "localhost";
    return url.href;
  } catch { return null; }
}
const shown = (value: string): string => {
  try { const url = new URL(value); url.username = ""; url.password = ""; return url.href; } catch { return value; }
};

/** The same part in a picture that has more pixels. */
const drawnAt = ({ x, y, width, height }: CaptureRect, by: number): CaptureRect => {
  const left = Math.round(x * by), top = Math.round(y * by);
  return { x: left, y: top, width: Math.max(1, Math.round((x + width) * by) - left), height: Math.max(1, Math.round((y + height) * by) - top) };
};

export class PageTabs {
  private readonly tabs = new Map<string, Tab>();
  private readonly sites = new Map<string, Site>();
  private owner: PageOwner | null = null;

  constructor(readonly deps: PageTabsDeps) {}

  /** False: this is no address of a page. */
  open(owner: PageOwner, { tab, hostId, workspaceId, url }: { tab: string; hostId: string; workspaceId: string; url: string }): boolean {
    const to = there(url);
    if (!to) return false;
    if (this.owner && (this.owner.account !== owner.account || this.owner.contents !== owner.contents || this.owner.document !== owner.document)) this.leave(false);
    this.owner = owner;
    let known = this.tabs.get(tab);
    if (known && (known.hostId !== hostId || known.workspaceId !== workspaceId)) { this.close(tab); known = undefined; }
    if (known) known.sent();
    else this.tabs.set(tab, known = new Tab(this, owner, tab, hostId, workspaceId));
    known.open(to);
    return true;
  }

  get(tab: string): Tab | undefined { return this.tabs.get(tab); }

  close(tab: string): void {
    this.tabs.get(tab)?.end();
    this.tabs.delete(tab);
  }

  /** The window or the person who had them is gone. */
  leave(signedOut: boolean): void {
    for (const tab of [...this.tabs.keys()]) this.close(tab);
    this.deps.downloads()?.leavePages(signedOut);
    this.forgetSites(() => true);
    this.owner = null;
    this.deps.pages.leave();
  }

  /** A computer is gone, or these closed-off workspaces of it, and with it what the person once said to its sites. */
  forget(account: string, hostId?: string, closedOff?: readonly string[]): void {
    if (this.owner?.account !== account) return;
    const goes = (host: string, workspace: string | null) => (hostId === undefined || host === hostId) && (closedOff === undefined || (workspace !== null && closedOff.includes(workspace)));
    for (const tab of this.tabs.values()) if (goes(tab.hostId, tab.closedOff ? tab.workspaceId : null)) tab.loses(new PageRefused("offline"));
    this.forgetSites(goes);
  }

  private forgetSites(goes: (hostId: string, closedOff: string | null) => boolean): void {
    for (const [key, { asks, signIn, certificates }] of this.sites) {
      if (!goes(...JSON.parse(key) as [string, string | null])) continue;
      asks.dispose();
      signIn.clear();
      certificates.clear();
      this.sites.delete(key);
    }
  }

  /** What the person may do there changed, and with it perhaps which session is this workspace's. `removed`: they don't see these any more. */
  moved(hostId: string, changed: readonly string[], removed: readonly string[]): void {
    for (const tab of this.tabs.values()) if (tab.hostId === hostId) {
      if (removed.includes(tab.workspaceId)) tab.forbids(new PageRefused("no-workspace"));
      else if (changed.includes(tab.workspaceId)) tab.moved();
    }
  }

  async answer(id: string, allow: boolean, kinds: readonly string[]): Promise<boolean> {
    for (const { asks } of this.sites.values()) if (await asks.answer(id, allow, kinds)) return true;
    return false;
  }

  site(hostId: string, closedOff: string | null): Site {
    const key = JSON.stringify([hostId, closedOff]), known = this.sites.get(key), { owner } = this;
    if (known) return known;
    const tell = (name: string) => (payload: unknown) => { if (owner) this.deps.tell(owner, name, payload); };
    const site: Site = {
      signIn: new SignInGate(), certificates: new LocalCertificateAllowance(),
      asks: new FramePermissionAsks({
        sites: new FrameSitePermissions(), system: this.deps.media, onAsk: tell("browser-frame-permission"),
        onSettled: id => tell("browser-frame-permission-settled")({ id }), onBlocked: tell("browser-frame-permission-blocked"),
      }),
    };
    this.sites.set(key, site);
    return site;
  }

  showing(site: Site, origin: string): string[] {
    return [...this.tabs].filter(([, tab]) => tab.site === site && tab.shows(origin)).map(([name]) => name);
  }
}

export class Tab {
  site: Site | null = null;
  private page: RemotePage<WebContentsView> | null = null;
  closedOff = false;
  /** Whether that is still so has to be asked again. */
  private unsure = true;
  /** Moved on by whatever makes an opening under way pointless. */
  private turn = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private over = false;
  private missed: { port: number | null; why: PageRefused } | null = null;
  /** What its tab said of the page that is still there while another is asked for. */
  private before: Pick<RemotePageState, "url" | "title" | "favicon"> | null = null;
  /** Its address gave a file to save or nothing, or the person stopped it before there was a page. */
  private gave = false;
  private place: PagePlace | null = null;
  private window: PageWindow | null = null;
  private full = false;
  /** Its window filled the screen before the page did. */
  private wasFull = false;
  /** Something of the app lies over it, and its tab is still in front. */
  private covered = false;
  private scaled = false;
  /** How large it was when it was last laid over the window. */
  private laid: { width: number; height: number; scale: number } | null = null;
  private picker: PagePicker | null = null;
  private readonly stills = new PageStills<NativeImage>();
  private clears: NodeJS.Timeout | null = null;
  /** What Annotate marks is off the page, and in the window over its picture. */
  private bare = false;
  /** The left button went down in it and isn't up again. */
  private pressed = false;
  private lets: Array<() => void> = [];
  /** Moved on each time it is laid somewhere, or goes out of sight. */
  private laying = 0;
  private pages = 0;
  private dressed: ReturnType<PageTabsDeps["dress"]> | null = null;
  private appearance: PageAppearance = null;
  private waits: NodeJS.Timeout | null = null;
  /** The last question whether the page may stay, and when it is asked again. */
  private asked = 0;
  private asks: NodeJS.Timeout | null = null;
  private late: NodeJS.Timeout | null = null;
  /** Until its page counts as loaded even though it isn't, as in this Mac's own tabs. */
  private loads: NodeJS.Timeout | null = null;
  private telling = false;
  private icons = 0;
  /** What the toolbar did last and hasn't begun, and what the page held back. `to`: the address it asks for. */
  private doing: { run: () => void; what: "page" | "tab"; at: number; to?: string } | null = null;
  private held: (() => void) | null = null;
  private heldAt = -Infinity;
  private leaving = false;
  private refuseClose: (() => void) | null = null;
  /** Its tab closes. */
  private shuts = false;
  private came = 0;
  private document = {};
  private state: RemotePageState;

  constructor(private readonly tabs: PageTabs, private readonly owner: PageOwner, private readonly name: string, readonly hostId: string, readonly workspaceId: string) {
    this.state = { tab: name, url: "", title: "", favicon: null, loading: false, arriving: false, stands: false, back: false, forward: false, failed: null, refused: null, stopped: false, holds: false, signIn: null, loaded: 0 };
  }

  private get stands(): boolean { return this.state.stands; }
  /** Said of each page that comes, and of one that goes. Its picker goes with it. */
  private set stands(stands: boolean) {
    this.picker?.left();
    if (this.loads) clearTimeout(this.loads);
    this.loads = stands && !this.over ? setTimeout(() => this.settles(!this.state.arriving), LATE_MS) : null;
    this.loads?.unref();
    this.set({ stands, loaded: 0 });
  }

  /** Null once it is gone. Its view then no longer names it. */
  private contents: WebContents | null = null;

  open(url: string): void {
    // The same address again keeps what it says about it until there is an answer.
    const again = this.state.url === shown(url);
    if (this.state.refused) this.unsure = true;
    this.missed = null;
    this.gave = false;
    if (this.stands && !this.state.arriving) this.before = { url: this.state.url, title: this.state.title, favicon: this.state.favicon };
    this.set({ url: shown(url), loading: true, arriving: true, signIn: null, stopped: false, holds: false, ...(!again && { title: "", favicon: null, failed: null, refused: null }) });
    this.waitFor(true);
    const turn = ++this.turn, current = () => turn === this.turn && !this.over;
    const go = () => { void this.contents?.loadURL(url).catch(() => {}); };
    this.chain = this.chain.then(async () => {
      if (!current()) return;
      if (!this.contents || this.unsure) {
        const closedOff = await this.tabs.deps.closedOff(this.owner, this.hostId, this.workspaceId);
        if (!current()) return;
        this.unsure = false;
        if (this.contents && this.closedOff !== closedOff) await this.drop();
        if (!this.contents) await this.enter(closedOff);
      }
      if (current()) this.does(go, "page", url);
    }).catch(error => { if (current()) this.fails(error instanceof PageRefused ? error : new PageRefused("failed")); });
  }

  private async enter(closedOff: boolean): Promise<void> {
    const { deps } = this.tabs, { account } = this.owner, { hostId, workspaceId } = this;
    this.closedOff = closedOff;
    this.site = this.tabs.site(hostId, closedOff ? workspaceId : null);
    const page = await deps.pages.open({ account, hostId, ...(closedOff && { closedOff: workspaceId }) }, workspaceId, this.hooks);
    if (this.over) return void page.close();
    this.page = page;
    const contents = this.contents = page.view.webContents;
    this.picker = new PagePicker(contents, said => {
      try { deps.tell(this.owner, REMOTE_PAGE_PICKER_EVENT, { tab: this.name, origin: contents.mainFrame.origin, keys: contents.isFocused(), said } satisfies RemotePagePicks); } catch { /* It went in this moment. */ }
    });
    this.listen(contents);
    this.dressed = deps.dress(contents, url => {
      const to = there(url);
      if (to && !this.over) deps.tell(this.owner, "browser-frame-link", { frameName: this.name, url: to });
    }, () => this.contents === contents && this.onScreen());
    if (this.appearance) void this.dressed.appearance(this.appearance);
    this.lay();
  }

  private async drop(): Promise<void> {
    const { page } = this;
    this.tabs.deps.downloads()?.closeTabs([this.name]);
    this.lift();
    this.leavesFull();
    this.page = this.contents = this.laid = null;
    this.bare = false;
    this.stills.clear();
    this.letGo();
    this.stands = false;
    await page?.close(false);
  }

  private readonly hooks: PageTab = {
    refused: (port, why) => {
      if (this.state.arriving) this.missed = { port, why };
      if (RIGHTS.has(why.reason)) return this.forbids(why);
      if (why.reason === "paused" || why.reason === "unavailable") {
        if (this.state.loading) this.stands = false;
        if (why.reason !== "paused") this.unsure = true;
        this.says(why);
      }
    },
    asks: (permission, { requestingUrl, ...details }, answer) => {
      if (permission === FULL) {
        const may = this.onScreen();
        if (may && !this.full) this.wasFull = this.tabs.deps.window()?.isFullScreen() ?? false;
        answer(may);
        return true;
      }
      if (FREE.has(permission)) { answer(true); return true; }
      const { mediaTypes, securityOrigin } = details as { mediaTypes?: unknown; securityOrigin?: string };
      const origin = httpOrigin(requestingUrl), asked = classifyFramePermission(permission, mediaTypes), { site } = this;
      if (!site || !origin || !asked || (asked.kind === "media" && securityOrigin !== undefined && httpOrigin(securityOrigin) !== origin)) return false;
      const frameNames = this.tabs.showing(site, origin);
      if (!frameNames.length) return false;
      if (asked.kind === "media") site.asks.request({ origin, kinds: asked.kinds, frameNames, callback: answer });
      else { answer(false); site.asks.blocked({ origin, kinds: [asked.blocked], reason: "page", frameNames }); }
      return true;
    },
    may: (permission, asking, { securityOrigin, requestingUrl, mediaType }) => {
      if (FREE.has(permission)) return true;
      const origin = httpOrigin(securityOrigin ?? asking), kind = mediaType === "video" ? "camera" : mediaType === "audio" ? "microphone" : null;
      return permission === "media" && !!origin && !!kind && (requestingUrl === undefined || httpOrigin(requestingUrl) === origin) && !!this.site?.asks.allows(origin, kind) && this.shows(origin);
    },
  };

  shows(origin: string): boolean {
    try { return this.contents?.mainFrame.framesInSubtree.some(frame => httpOrigin(frame.origin) === origin) ?? false; } catch { return false; }
  }

  private listen(contents: WebContents): void {
    const { deps } = this.tabs, mine = () => this.contents === contents, popups = new NoticeThrottle();
    deps.downloads()?.watchPage(contents, this.name, this.owner.account);
    const history = () => ({ back: contents.navigationHistory.canGoBack(), forward: contents.navigationHistory.canGoForward() });
    contents.setWindowOpenHandler(({ url }) => {
      const to = popupNoticeUrl(there(url) ?? "");
      if (to && popups.take()) deps.tell(this.owner, "browser-frame-popup", { frameNames: [this.name], url: to });
      return { action: "deny" };
    });
    contents.on("will-frame-navigate", details => { if (details.isMainFrame && !/^(https?|blob):|^about:(blank|srcdoc)$/i.test(details.url)) details.preventDefault(); });
    contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame || !mine()) return;
      const asked = this.doing !== null || !this.stands;
      this.doing = this.held = null;
      this.leaving = false;
      if (!isSameDocument) { this.missed = null; this.gave = false; }
      this.set({ holds: false, ...(!isSameDocument && { loading: true, arriving: true, signIn: null, stopped: false }) });
      if (!isSameDocument) this.waitFor(asked);
    });
    contents.on("did-navigate", (_event, url) => {
      if (!mine()) return;
      const { doing } = this;
      this.stands = true;
      this.gave = false;
      this.came = performance.now();
      this.icons += 1;
      if (doing?.to !== undefined) {
        this.before = { url: shown(url), title: "", favicon: null };
        this.set(history());
      } else {
        this.before = null;
        this.set({ url: shown(url), title: "", ...(httpOrigin(url) !== httpOrigin(this.state.url) && { favicon: null }), arriving: false, failed: null, refused: null, ...history() });
      }
      if (doing) {
        // Asked for in the moment before this page came. The old page's answer to whether it may be left is lost then, and waited for forever.
        contents.stop();
        setImmediate(() => { if (mine() && this.doing === doing) doing.run(); });
      }
      // A new page starts without what was set for the last one.
      this.scaled = false;
      this.lay();
      const origin = httpOrigin(url);
      if (origin) this.site?.asks.pageLoaded(origin);
      void this.watch(contents);
    });
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => { if (isMainFrame && mine()) this.set({ url: shown(url), ...history() }); });
    contents.on("did-frame-navigate", () => this.framesMoved());
    contents.on("did-fail-load", (_event, code, _words, url, isMainFrame) => {
      if (!isMainFrame || code === STOPPED || !mine()) return;
      this.stands = false;
      const missed = code === NO_TUNNEL || code === NO_ANSWER ? this.why(url) : null;
      this.set({ ...(url && { url: shown(url) }), title: "", favicon: null, arriving: false, failed: code, refused: null, ...history() });
      if (missed) this.says(missed);
    });
    contents.on("did-start-loading", () => { if (mine()) this.set({ loading: true }); });
    contents.on("did-stop-loading", () => {
      if (!mine() || this.doing?.to !== undefined) return;
      // It asked for something that isn't a page, a file to save for one, and shows what it showed before.
      if (this.state.arriving && !this.stands) { this.gave = true; this.set({ failed: null, refused: null }); }
      this.set({ loading: false, ...(this.state.arriving && this.stays()), arriving: false, ...history() });
      if (this.stands && !this.state.favicon) this.icon(contents, []);
      this.settles();
    });
    contents.on("page-title-updated", (_event, title, own) => {
      if (!own || !mine()) return;
      if (this.before) this.before.title = title.slice(0, TITLE);
      else this.set({ title: title.slice(0, TITLE) });
    });
    contents.on("page-favicon-updated", (_event, named) => { if (mine()) this.icon(contents, named); });
    contents.on("login", (event, { url }, { isProxy }, answer) => {
      const origin = httpOrigin(url);
      if (isProxy || !origin || !this.site) return;
      const word = this.site.signIn.challenge(origin);
      if (word) { event.preventDefault(); answer(word.username, word.password); } else this.set({ signIn: origin });
    });
    contents.on("certificate-error", (event, url, _error, { fingerprint }, answer) => { if (this.site?.certificates.check(url, fingerprint)) { event.preventDefault(); answer(true); } });
    contents.on("will-prevent-unload", event => {
      if (this.leaving) return event.preventDefault();
      if (this.doing && performance.now() - this.doing.at < DOING_MS) return this.holds(this.doing.what, this.doing.run);
      // Its own link or form. What that was, only the page can say, and does so next.
      this.heldAt = performance.now();
    });
    // Told before the page has it. A move names the button that is down, so one that nobody told of its end shows with the next.
    contents.on("before-mouse-event", (_event, { type, button }) => {
      if (type === "mouseDown") this.pressed ||= button === "left";
      else if (type === (button === "left" ? "mouseUp" : "mouseMove")) this.letGo();
    });
    contents.on("enter-html-full-screen", () => { if (mine()) { const seen = this.onScreen(); this.full = true; if (seen) this.lay(); else this.leavesFull(); } });
    contents.on("leave-html-full-screen", () => {
      if (!mine()) return;
      this.full = false;
      if (this.place) this.lay(); else this.hide(this.covered);
    });
    contents.on("render-process-gone", (_event, { reason }) => {
      if (reason === "clean-exit" || !mine()) return;
      this.set({ loading: false, arriving: false });
      deps.tell(this.owner, "browser-frame-crashed", { frameName: this.name });
    });
    contents.once("destroyed", () => {
      this.framesMoved();
      if (!mine()) return;
      this.lift();
      this.leavesFull();
      this.page = this.contents = null;
      const closed = this.stands && !this.over && !this.shuts;
      this.stands = false;
      this.set({ loading: false, arriving: false });
      // It closed itself, which in this Mac's own tabs a page can't. So it is there again, once.
      if (closed && performance.now() - this.came > CAME_MS) this.open(this.state.url);
    });
  }

  private framesMoved(): void { const { site } = this; if (site?.asks.pendingCount) site.asks.framesChanged(origin => this.tabs.showing(site, origin)); }

  private why(url: string): PageRefused | null { try { return this.missed && this.missed.port === portOf(url) ? this.missed.why : null; } catch { return null; } }

  private fails(why: PageRefused): void {
    this.stands = false;
    this.set({ loading: false, arriving: false });
    this.says(why);
  }

  private says({ reason, resetIn }: PageRefused): void {
    if (!WORDS.has(reason)) return this.set({ failed: NUMBERS[reason] ?? BROKEN, refused: null });
    this.set({ failed: null, refused: { why: reason, ...(resetIn !== undefined && { until: Date.now() + resetIn }) } });
    if (this.waits) clearTimeout(this.waits);
    this.waits = reason === "paused" && resetIn !== undefined ? setTimeout(() => this.again(), resetIn) : null;
    this.waits?.unref();
  }

  /** What was refused may be allowed by now. A page that still stands goes on where it was, and one that is on its way comes:
   * its server may need longer than from one time this is asked to the next. */
  again(): void {
    if (!this.state.refused || this.state.arriving) return;
    if (this.stands && !this.unsure) this.set({ refused: null });
    else this.reopens();
  }

  /** By itself. A file that came isn't fetched once more for that, nor what was stopped: only the person asks for it again. */
  private reopens(): void {
    if (this.gave) return this.set({ failed: null, refused: null });
    this.tabs.deps.downloads()?.renew(this.name);
    this.open(this.state.url);
  }

  /** What stands of that computer goes: the person may not see it any more. A public site came from elsewhere. */
  forbids(why: PageRefused): void {
    this.unsure = true;
    if (this.stands && !this.state.arriving && !this.theirs()) return;
    this.loses(why);
  }

  /** The page is gone, whatever it was doing. */
  loses(why: PageRefused): void {
    this.unsure = true;
    this.asked += 1;
    this.before = this.doing = this.held = null;
    this.set({ holds: false, signIn: null });
    this.fails(why);
    void this.drop();
  }

  private theirs(): boolean {
    const there = (value: string) => { try { return portOf(value) !== null; } catch { return false; } };
    try { return this.contents!.mainFrame.framesInSubtree.some(({ origin, url }) => there(origin) || there(url)); } catch { return true; }
  }

  moved(): void {
    this.unsure = true;
    const { contents, state: { refused, arriving }, tabs: { deps } } = this;
    // What is on its way without a page yet may have asked before this, and would start in the wrong session.
    if (!contents && !this.gave) { if (refused || arriving) this.reopens(); return; }
    const mine = ++this.asked, still = () => mine === this.asked && !this.over && this.contents === contents;
    void Promise.all([deps.allowed(this.owner, this.hostId, this.workspaceId), deps.closedOff(this.owner, this.hostId, this.workspaceId)]).then(([, closedOff]) => {
      if (!still()) return;
      if (closedOff !== this.closedOff) {
        // A page that is on its way may have been sure of the old one since.
        this.unsure = true;
        if (this.gave) void this.drop();
        return this.reopens();
      }
      this.unsure = false;
      if (this.state.refused) this.again();
    }).catch(error => {
      if (!still()) return;
      if (error instanceof PageRefused && RIGHTS.has(error.reason)) return this.forbids(error);
      // Nobody has answered, and the page asks for nothing by itself.
      if (this.asks) clearTimeout(this.asks);
      this.asks = setTimeout(() => { if (still()) this.moved(); }, ASK_AGAIN_MS);
      this.asks.unref();
    });
  }

  /** The person did it, from outside the page. */
  sent(): void { this.tabs.deps.downloads()?.send(this.name); }
  back(): void { this.sent(); this.does(() => this.contents?.navigationHistory.goBack()); }
  forward(): void { this.sent(); this.does(() => this.contents?.navigationHistory.goForward()); }
  reload(hard: boolean): void { this.sent(); this.gave = false; this.set({ stopped: false }); this.renew(hard); }
  /** The person pressed its address elsewhere. What they had stopped comes now, and a page that is there stays as it is. */
  visit(): void { if (this.state.stopped && !this.stands) this.reload(false); }
  /** Its computer is back, or the person asked. */
  renew(hard = false): void {
    const { state: { failed, refused } } = this;
    if (!this.contents || !this.stands || failed !== null || refused) this.reopens();
    else if (!this.state.stopped) {
      this.tabs.deps.downloads()?.renew(this.name);
      this.does(() => hard ? this.contents?.reloadIgnoringCache() : this.contents?.reload());
    }
  }
  stop(): void {
    const { arriving, loading, refused } = this.state;
    this.turn += 1;
    this.doing = null;
    if (arriving && !this.stands) this.gave = true;
    // That computer was away the last time. Said any longer, it would be asked for again.
    this.set({ loading: false, ...(loading && { stopped: true }), ...(arriving && this.stays()), arriving: false, ...(arriving && refused?.why === "offline" && { refused: null }) });
    // It says at once that it stopped, which would read like a file that came.
    this.contents?.stop();
  }

  /** Not for a page that sends something of its own: it stands until there is an answer. */
  private waitFor(asked: boolean): void {
    if (this.late) clearTimeout(this.late);
    this.late = asked && !this.over ? setTimeout(() => this.isLate(), LATE_MS) : null;
    this.late?.unref();
  }

  private isLate(): void {
    this.turn += 1;
    this.doing = null;
    this.before = null;
    this.stands = false;
    this.set({ loading: false, arriving: false, title: "", favicon: null, failed: TOO_LATE, refused: null });
    this.contents?.stop();
  }

  private does(run: () => void, what: "page" | "tab" = "page", to?: string): void {
    this.doing = { run, what, at: performance.now(), ...(to !== undefined && { to }) };
    this.leaving = false;
    run();
  }

  private holds(what: "page" | "tab", run: () => void): void {
    const contents = this.contents;
    this.doing = null;
    this.held = run;
    this.shuts = false;
    this.refuseClose?.();
    // The address is the page's own again.
    this.set({ holds: what, loading: contents?.isLoadingMainFrame() ?? false, arriving: false, ...this.stays() });
  }

  /** What was asked for didn't take the place of the page that is there. */
  private stays(): Partial<RemotePageState> {
    const { before } = this;
    this.before = null;
    return this.stands && before ? { ...before, failed: null, refused: null } : {};
  }

  /** The person's answer to what the page held back. */
  goOn(leave: boolean): void {
    const run = this.held;
    this.held = null;
    this.set({ holds: false });
    if (!leave || !run) return;
    this.sent();
    this.leaving = true;
    run();
  }

  private async watch(contents: WebContents): Promise<void> {
    const document = this.document = {}, still = () => this.document === document && this.contents === contents;
    while (still()) {
      const again = `zeros-${randomUUID()}`;
      const report = parseFrameLeaveReport(await contents.mainFrame.executeJavaScript(frameLeaveWatchScript(again), false).catch(() => null));
      if (!report || !still()) return;
      const history = contents.navigationHistory, { kind, url } = report;
      if (report.active && !this.held && performance.now() - this.heldAt < HELD_MS) this.holds("page", kind === "form"
        ? () => { void contents.mainFrame.executeJavaScript(`window.dispatchEvent(new Event(${JSON.stringify(again)}))`, false).catch(() => {}); }
        : kind === "reload" ? () => contents.reload() : kind === "history" ? () => report.back ? history.goBack() : history.goForward()
        : () => { if (url && there(url)) void contents.loadURL(url).catch(() => {}); });
      await new Promise(done => setTimeout(done, WATCH_AGAIN_MS));
    }
  }

  /** True: nothing keeps its tab. */
  closing(): Promise<boolean> {
    const { contents } = this;
    if (!contents) return Promise.resolve(true);
    return new Promise(done => {
      const over = (may: boolean) => { clearTimeout(late); this.refuseClose = null; done(may); };
      const late = setTimeout(over, CLOSE_MS, true);
      this.refuseClose = () => over(false);
      contents.once("destroyed", () => over(true));
      this.does(() => { this.shuts = true; contents.close({ waitForBeforeUnload: true }); }, "tab");
    });
  }

  trust(): boolean { return this.site?.certificates.allow(this.state.url) ?? false; }
  signIn(origin: string, username: string, password: string): boolean {
    if (!this.site?.signIn.provide(origin, username, password)) return false;
    this.set({ signIn: null });
    this.sent();
    this.contents?.reload();
    return true;
  }
  inspect(): boolean { this.contents?.openDevTools({ mode: "detach" }); return !!this.contents; }
  color(to: PageAppearance): Promise<boolean> { this.appearance = to; return this.dressed?.appearance(to) ?? Promise.resolve(true); }
  private settles(over = false): void {
    if (!this.stands || this.state.loaded) return;
    this.set({ loaded: this.pages += 1, ...(over && { loading: false }) });
    this.inject();
  }

  /** Its picker, also when it lost it. */
  inject(): void { if (this.state.loaded) this.picker?.load(); }
  say(message: object): void { this.picker?.say(message); }
  /** What it shows there, or what that picture of it did. `rect` is in its own pixels, as its picker has it. */
  async part(rect: CaptureRect, fit: boolean, still?: number): Promise<RemotePagePart> {
    const { contents } = this, seen = this.stills.at(still), laid = still === undefined ? this.laid : seen?.laid;
    if (!contents || !laid) return {};
    const { width, height, scale } = laid, sized = ({ x, y, width, height }: CaptureRect, by: number) => ({ x: x * by, y: y * by, width: width * by, height: height * by });
    const region = clampCaptureRegion(sized(rect, scale), { left: 0, top: 0, right: width, bottom: height }, { width, height });
    if (!region) return {};
    const taken = seen ? this.tabs.deps.stills.cut(seen.image, drawnAt(region, seen.image.getSize().width / width), fit) : await this.tabs.deps.part(contents, region, fit);
    return taken.ok ? { dataUrl: taken.dataUrl, box: sized(region, 1 / scale) } : { error: taken.error };
  }
  async picture(): Promise<string | null> { return this.contents ? this.tabs.deps.picture(this.contents) : null; }

  /** The picture that stands in its place, with everything its picker was told to mark: on it while the page itself is still in
   * sight, and else beside it. `than`: that one isn't told again when the page still looks the same. */
  async still(than?: number): Promise<RemotePageStill | null> {
    const { contents, bare } = this, { take, pack } = this.tabs.deps.stills, number = this.stills.next(), stood = await this.picker?.stand(number, bare);
    const image = contents && contents === this.contents && (stood || !bare) ? await take(contents) : null, { laid } = this;
    if (!image || !laid || contents !== this.contents || bare !== this.bare) return null;
    const seen = this.stills.at(than), same = seen && alike(seen.image, image), picture = same ? null : pack(image);
    if (!same && !picture) return null;
    this.stills.keep({ number, image: same ? seen.image : image, laid });
    this.say({ type: "zeros:picker:stand-kept", still: number });
    return { number, ...(picture && { picture }), ...(bare && { marks: stood?.marks }), scroll: stood?.scroll };
  }

  /** `aside`: what somebody still holds or draws in it ends there first, and is heard. False: it was laid elsewhere by then. */
  async show(place: PagePlace): Promise<boolean> {
    const mine = this.laying += 1;
    if (place.aside && this.place && !this.place.aside) {
      do {
        if (this.pressed) {
          await new Promise<void>(done => { this.lets.push(done); });
          // By then the page has it too.
          await this.picker?.drawn();
        }
        await this.picker?.heard();
        if (mine !== this.laying) return false;
      } while (this.pressed);
    }
    if (!place.aside && this.bare) {
      this.bare = false;
      await this.picker?.stand(0, false);
      if (mine !== this.laying) return false;
    }
    this.place = place;
    this.bare = !!place.aside;
    this.covered = false;
    if (this.clears) clearTimeout(this.clears);
    this.clears = place.aside ? null : setTimeout(() => this.stills.clear(), STILLS_MS);
    this.clears?.unref();
    this.lay();
    this.tell();
    return true;
  }

  private letGo(): void {
    this.pressed = false;
    for (const done of this.lets.splice(0)) done();
  }

  /** `covered`: by something of the app. In full screen it stays until the person ends that: nothing of the app is seen then. */
  hide(covered: boolean): void {
    this.laying += 1;
    this.place = null;
    this.covered = covered;
    if (this.full) return;
    this.lift();
    if (covered) return;
    // A note can stay open without its page. What is framed for it then is cut from what the person saw of that last.
    this.stills.keepLast();
    this.dressed?.outOfSight();
  }

  private onScreen(): boolean { return this.place !== null || this.covered || this.full; }

  /** A page that goes in full screen doesn't say so any more, and would leave its window filling the screen for nobody. */
  private leavesFull(): void {
    const window = this.tabs.deps.window();
    if (this.full && !this.wasFull && window && !window.isDestroyed()) window.setFullScreen(false);
    this.full = false;
  }

  /** The next page lies where this one was. */
  private lift(): void {
    const { window, page, contents } = this;
    this.window = null;
    window?.off("resize", this.lay);
    if (!window || !page || window.isDestroyed()) return;
    const focused = contents && !contents.isDestroyed() && contents.isFocused();
    window.contentView.removeChildView(page.view);
    if (focused) window.webContents.focus();
  }

  private readonly lay = (): void => {
    const { place, page, contents } = this, window = this.tabs.deps.window();
    if (!place && !this.full) return;
    if (!page || !contents || !window || window.isDestroyed()) return;
    if (this.window !== window) {
      this.window = window;
      window.contentView.addChildView(page.view);
      window.on("resize", this.lay);
      page.use();
    }
    const [width = 0, height = 0] = window.getContentSize(), { bounds, scale } = place ?? { bounds: { x: 0, y: 0, width, height }, scale: 1 };
    const lies = this.full ? { x: 0, y: 0, width, height } : bounds, scales = scale !== 1 && !this.full;
    // A page that is out of the window's sight draws nothing any more, so one pixel stays.
    const aside = !!place?.aside && !this.full;
    page.view.setBounds(aside ? { ...lies, x: width - 1, y: height - 1 } : lies);
    if (aside && contents.isFocused()) window.webContents.focus();
    this.laid = { width: lies.width, height: lies.height, scale: scales ? scale : 1 };
    if (scales) {
      // It keeps the width it had, so that it looks the same when it is small.
      const size = { width: Math.round(bounds.width / scale), height: Math.round(bounds.height / scale) };
      contents.enableDeviceEmulation({ screenPosition: "desktop", screenSize: size, viewSize: size, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, scale });
    } else if (this.scaled) contents.disableDeviceEmulation();
    this.scaled = scales;
  };

  private icon(contents: WebContents, named: readonly string[]): void {
    const mine = ++this.icons;
    void this.tabs.deps.icon(contents, contents.getURL(), named).catch(() => null).then(favicon => { if (favicon && mine === this.icons && this.contents === contents) this.set({ favicon }); });
  }

  private set(change: Partial<RemotePageState>): void {
    if ((Object.keys(change) as (keyof RemotePageState)[]).every(key => this.state[key] === change[key])) return;
    this.state = { ...this.state, ...change };
    if (!this.state.arriving && this.late) this.waitFor(false);
    this.tell();
  }

  /** One answer for everything that changed at once. */
  private tell(): void {
    if (this.telling) return;
    this.telling = true;
    setImmediate(() => { this.telling = false; if (!this.over) this.tabs.deps.tell(this.owner, REMOTE_PAGE_EVENT, this.state); });
  }

  end(): void {
    this.over = true;
    this.turn += 1;
    if (this.waits) clearTimeout(this.waits);
    if (this.asks) clearTimeout(this.asks);
    if (this.loads) clearTimeout(this.loads);
    if (this.clears) clearTimeout(this.clears);
    this.stills.clear();
    this.letGo();
    this.waitFor(false);
    this.lift();
    this.leavesFull();
    void this.page?.close();
    this.framesMoved();
  }
}
