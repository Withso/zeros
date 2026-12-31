// Pages of other computers on this Mac: a session of its own for each computer, in which `localhost` is that computer and never
// this one. What a page keeps there is on this Mac only, and goes with the computer or the sign-in.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DownloadItem, PermissionCheckHandlerHandlerDetails, PermissionRequest, Session, WebContents } from "electron";
import { z } from "zod";
import { readPrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { ensurePrivateDirectory } from "./controller-identity";
import { portOf } from "./page-address";
import { PageRefused, type PageLine } from "./page-line";
import { openPageProxy, type PageProxy } from "./page-proxy";

/** Whose pages, and of which computer. `closedOff`: of this workspace there, whose ports are its own. */
export interface PageHome { account: string; hostId: string; closedOff?: string }

const FILE = "pages.json", NAME = /^zeros-pages-[0-9a-f]{32}$/;
const Kept = z.array(z.strictObject({
  name: z.string().regex(NAME), account: z.string().min(1), hostId: z.string().min(1), closedOff: z.string().min(1).optional(),
  /** It has to go. Its folder does at the next start, before anything uses it. */
  gone: z.literal(true).optional(),
}));
type Kept = z.infer<typeof Kept>;
/** Nothing answers there, and nothing could that has no certificate for it. */
const NOWHERE = { proxyRules: "https://zeros.invalid:1", says: "HTTPS zeros.invalid:1" };
/** How long a session may take to go another way. */
const LEAD_MS = 5_000;
const ASKED = ["http://localhost/", "https://localhost/", "ws://localhost/", "wss://localhost/", "http://127.0.0.1/", "http://[::1]/", "http://app.localhost/", "https://example.com/"];

/** What this needs of one page's view. */
export interface PageView { readonly webContents: Pick<WebContents, "on" | "once" | "close" | "isDestroyed" | "setWebRTCIPHandlingPolicy" | "setWindowOpenHandler"> }
export interface RemotePagesDeps<View extends PageView> {
  /** A private folder for the list, and the one in which Electron keeps the sessions' folders. */
  root: () => string;
  partitions: () => string;
  session: (partition: string) => Session;
  view: (session: Session) => View;
  /** Asks for this address in the session, answers its proxy's question, and says the status. */
  probe: (session: Session, url: string, credentials: (proxy: { isProxy: boolean; host: string; port: number }) => [username: string, password: string] | null) => Promise<number>;
  /** The line to that computer. It fails with a {@link PageRefused} while there is none. */
  line: (account: string, hostId: string) => Promise<PageLine>;
  proxy?: typeof openPageProxy;
  leadMs?: number;
}
/** What a page's tab hears, and what it answers. */
export interface PageTab {
  /** What the pages of its workspace didn't get, and at which port there. No port: an address that didn't lead there. */
  refused?(port: number | null, why: PageRefused): void;
  /** Its page asks for something of this Mac. False: nobody gets that. */
  asks?(permission: string, details: PermissionRequest, answer: (granted: boolean) => void): boolean;
  may?(permission: string, origin: string, details: PermissionCheckHandlerHandlerDetails): boolean;
}
export interface RemotePage<View> {
  readonly view: View;
  /** The person looks at it: what its session asks for from now on is asked as for this one's workspace. */
  use(): void;
  /** `goesOn`: a file of it that breaks off may come again, although the page is gone. */
  close(goesOn?: boolean): Promise<void>;
}

export class RemotePages<View extends PageView> {
  private readonly sites = new Map<string, Site<View>>();
  /** What Electron holds open since the start. The folder of any other can go at once. */
  private readonly used = new Set<string>();
  private kept: Kept | null = null;

  constructor(readonly deps: RemotePagesDeps<View>) {}

  async open(home: PageHome, workspaceId: string, tab: PageTab = {}): Promise<RemotePage<View>> {
    const { account, hostId, closedOff } = home, key = JSON.stringify([account, hostId, closedOff ?? null]);
    let site = this.sites.get(key);
    if (!site) this.sites.set(key, site = new Site(this.deps, home, this.nameOf(home), name => this.used.add(name)));
    return site.open(workspaceId, tab);
  }

  /** Every page closes: nobody may look at them any more. What they kept stays. */
  leave(): void { for (const site of this.sites.values()) site.leave(); }

  /**
   * Everything that pages of this computer kept, or of all computers of this account, or of these closed-off workspaces.
   * That it has to go is written down before anything else, so a crash or a failure only puts it off until the next start.
   */
  clear(account: string, hostId?: string, closedOff?: readonly string[]): void {
    const goes = (home: PageHome) => home.account === account && (hostId === undefined || home.hostId === hostId) &&
      (closedOff === undefined || (home.closedOff !== undefined && closedOff.includes(home.closedOff)));
    const list = this.list();
    let failed: { error: unknown } | null = null;
    try {
      if (list.some(entry => goes(entry) && !entry.gone)) this.write(list.map(entry => goes(entry) ? { ...entry, gone: true as const } : entry));
      this.sweep();
    } catch (error) { failed = { error }; }
    for (const [key, site] of this.sites) if (goes(site.home)) {
      this.sites.delete(key);
      void site.clear().catch(() => console.warn("[remote-pages] What a page kept couldn't be cleared. It goes at the next start"));
    }
    if (failed) throw failed.error;
  }

  /** This account has these computers. What pages of any other kept was missed by a clear that the app's end cut short. */
  keep(account: string, hostIds: readonly string[]): void {
    for (const hostId of new Set(this.list().filter(entry => entry.account === account && !entry.gone && !hostIds.includes(entry.hostId)).map(entry => entry.hostId))) this.clear(account, hostId);
  }

  /** Removes what has to go and isn't in use, and what nobody knows any more. Also at every start. */
  sweep(): void {
    const list = this.list(), stays = new Set([...list.filter(entry => !entry.gone).map(entry => entry.name), ...this.used]);
    let found: string[] = [];
    try { found = readdirSync(this.deps.partitions()); } catch { /* there are none yet */ }
    const left = found.filter(name => NAME.test(name) && !stays.has(name)).filter(name => {
      try { rmSync(path.join(this.deps.partitions(), name), { recursive: true, force: true }); return false; } catch { return true; }
    });
    const next = list.filter(entry => !entry.gone || left.includes(entry.name) || this.used.has(entry.name));
    if (next.length !== list.length) this.write(next);
  }

  private nameOf({ account, hostId, closedOff }: PageHome): string {
    const list = this.list(), known = list.find(entry => !entry.gone && entry.account === account && entry.hostId === hostId && entry.closedOff === closedOff);
    if (known) return known.name;
    const name = `zeros-pages-${randomBytes(16).toString("hex")}`;
    this.write([...list, { name, account, hostId, ...(closedOff && { closedOff }) }]);
    return name;
  }

  private list(): Kept {
    if (this.kept) return this.kept;
    let text: string | null = null;
    try { text = readPrivateFile(this.deps.root(), FILE, 1024 * 1024); return this.kept = text === null ? [] : Kept.parse(JSON.parse(text)); }
    // Whose they are is lost, so the next sweep removes them all.
    catch { return this.kept = []; }
  }

  private write(list: Kept): void {
    writePrivateFile(ensurePrivateDirectory(this.deps.root()), FILE, JSON.stringify(list), { exclusive: false });
    this.kept = list;
  }
}

/** One computer's pages, which share a session. It has a way out only while one of them is open, or a file of one still loads. */
class Site<View extends PageView> {
  private session: Session | null = null;
  private proxy: PageProxy | null = null;
  /** The session was led to this proxy, and that was proven. */
  private ready = false;
  /** Files that still load, and from where. A person closes the tab of a download that goes on. */
  private readonly loads = new Map<DownloadItem, { view: View; workspaceId: string; port: number } | null>();
  /** In the order in which they were looked at last. A view doesn't name its page any more once that is gone. */
  private readonly pages = new Map<View, { workspaceId: string; tab: PageTab; webContents: PageView["webContents"]; gone: Promise<void> }>();
  private turn: Promise<unknown> = Promise.resolve();
  private over = false;

  constructor(private readonly deps: RemotePagesDeps<View>, readonly home: PageHome, private readonly name: string, private readonly uses: (name: string) => void) {}

  /** Starting and stopping never overlap. */
  private next<T>(step: () => Promise<T>): Promise<T> {
    const done = this.turn.then(step, step);
    this.turn = done.catch(() => {});
    return done;
  }

  open(workspaceId: string, tab: PageTab): Promise<RemotePage<View>> {
    return this.next(async () => {
      if (this.over) throw new PageRefused("offline");
      if (!this.ready) try { await this.start(); } catch (error) { await this.stop().catch(() => {}); throw error; }
      const view = this.deps.view(this.session!), { webContents } = view;
      // However it goes.
      const gone = new Promise<void>(done => webContents.once("destroyed", () => { this.pages.delete(view); done(); this.rest(); }));
      this.pages.set(view, { workspaceId, tab, webContents, gone });
      // Nothing of a page goes past the proxy, a call between browsers included.
      webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      webContents.on("login", (event, _details, asks, answer) => {
        const word = this.credentials(asks);
        if (!word) return;
        event.preventDefault();
        answer(...word);
      });
      return {
        view,
        use: () => { const page = this.pages.get(view); if (page) { this.pages.delete(view); this.pages.set(view, page); } },
        close: async (goesOn = true) => {
          if (!goesOn) for (const [item, from] of this.loads) if (from?.view === view) this.loads.set(item, null);
          if (!webContents.isDestroyed()) webContents.close();
          await gone;
          await this.turn;
        },
      };
    });
  }

  /** Without a page, a file that still loads keeps the connection it has, and nothing else gets a new one. */
  private rest(): void { void this.next(async () => { if (!this.pages.size && !this.loads.size) await this.stop(); }).catch(() => {}); }

  /** The way out stands and is proven before there is a page that could ask for anything. */
  private async start(): Promise<void> {
    const session = this.session ??= await this.fresh(), told = new WeakSet<PageRefused>();
    const proxy = this.proxy ??= await (this.deps.proxy ?? openPageProxy)({
      computer: async (port, family) => {
        // The browser asks for the rest of a file that broke off, also when nobody has its page open any more.
        const from = [...this.pages.values()].at(-1) ?? [...this.loads.values()].find(file => file?.port === port);
        if (!from) throw new PageRefused("offline");
        const { workspaceId } = from, no = (error: unknown) => { if (error instanceof PageRefused) { told.add(error); this.refused(port, error, workspaceId); } };
        try { return (await this.deps.line(this.home.account, this.home.hostId)).connect(workspaceId, port, family).once("error", no); } catch (error) { no(error); throw error; }
      },
      refused: (port, why) => { if (!told.has(why)) this.refused(port, why); },
    });
    await this.lead(session, { proxyRules: `http://127.0.0.1:${proxy.port}`, says: `PROXY 127.0.0.1:${proxy.port}` });
    if (await this.deps.probe(session, proxy.probe, asks => this.credentials(asks)) !== 204) throw new Error("A page's session doesn't reach its way out.");
    this.ready = true;
  }

  private refused(port: number | null, why: PageRefused, workspaceId?: string): void {
    for (const page of this.pages.values()) if (workspaceId === undefined || page.workspaceId === workspaceId) page.tab.refused?.(port, why);
  }

  /** Electron calls this done before the session goes that way, and until then it may go straight to this Mac. So it is asked until it does. */
  private async lead(session: Session, { proxyRules, says }: typeof NOWHERE): Promise<void> {
    await session.setProxy({ mode: "fixed_servers", proxyRules, proxyBypassRules: "<-loopback>" });
    for (const until = performance.now() + (this.deps.leadMs ?? LEAD_MS); ; await delay(5)) {
      if ((await Promise.all(ASKED.map(url => session.resolveProxy(url)))).every(way => way === says)) return;
      if (performance.now() > until) throw new Error("A page's session goes another way.");
    }
  }

  private async fresh(): Promise<Session> {
    this.uses(this.name);
    const session = this.deps.session(`persist:${this.name}`);
    // It starts without a way out, whatever a page left behind in it.
    await this.lead(session, NOWHERE);
    session.setPermissionRequestHandler((contents, permission, answer, details) => { if (!this.tabOf(contents)?.asks?.(permission, details, answer)) answer(false); });
    session.setPermissionCheckHandler((contents, permission, origin, details) => this.tabOf(contents)?.may?.(permission, origin, details) ?? false);
    session.on("will-download", (_event, item, contents) => {
      const [view, page] = [...this.pages].find(([, { webContents }]) => webContents === contents) ?? [], url = item.getURL(), port = URL.canParse(url) ? portOf(url) : null;
      this.loads.set(item, view && page && port !== null ? { view, workspaceId: page.workspaceId, port } : null);
      item.once("done", () => { this.loads.delete(item); this.rest(); });
    });
    return session;
  }

  private tabOf(contents: WebContents | null): PageTab | undefined { return [...this.pages.values()].find(({ webContents }) => webContents === contents)?.tab; }

  /** Only to this very proxy. */
  private credentials({ isProxy, host, port }: { isProxy: boolean; host: string; port: number }): [string, string] | null {
    const { proxy } = this;
    return proxy && isProxy && host === "127.0.0.1" && port === proxy.port ? [proxy.username, proxy.password] : null;
  }

  /**
   * First the pages, then the session's way out, and the port last: another program that takes it finds nobody who asks there.
   * If the session can't be led away, the port stays taken.
   */
  private async stop(): Promise<void> {
    const { session, proxy } = this;
    this.ready = false;
    for (const { webContents } of this.pages.values()) if (!webContents.isDestroyed()) webContents.close();
    if (!session || !proxy) return;
    await this.lead(session, NOWHERE);
    await session.closeAllConnections();
    this.proxy = null;
    await proxy.close();
  }

  leave(): void { for (const { webContents } of [...this.pages.values()]) if (!webContents.isDestroyed()) webContents.close(); }

  clear(): Promise<void> {
    this.over = true;
    return this.next(async () => {
      for (const { webContents, gone } of [...this.pages.values()]) { if (!webContents.isDestroyed()) webContents.close(); await gone; }
      await this.stop();
      const { session } = this;
      if (!session) return;
      await session.clearData();
      await Promise.all([session.clearCache(), session.clearAuthCache(), session.clearHostResolverCache(), session.clearCodeCaches({})]);
    });
  }
}
