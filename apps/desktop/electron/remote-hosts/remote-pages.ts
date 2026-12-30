// Pages of other computers on this Mac: a session of its own for each computer, in which `localhost` is that computer and never
// this one. What a page keeps there is on this Mac only, and goes with the computer or the sign-in.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Session, WebContents } from "electron";
import { z } from "zod";
import { readPrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { ensurePrivateDirectory } from "./controller-identity";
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
export interface RemotePage<View> {
  readonly view: View;
  /** The person looks at it: what its session asks for from now on is asked as for this one's workspace. */
  use(): void;
  close(): Promise<void>;
}

export class RemotePages<View extends PageView> {
  private readonly sites = new Map<string, Site<View>>();
  /** What Electron holds open since the start. The folder of any other can go at once. */
  private readonly used = new Set<string>();
  private kept: Kept | null = null;

  constructor(readonly deps: RemotePagesDeps<View>) {}

  /** `refused`: what any page of this computer didn't get, and at which port of it. */
  async open(home: PageHome, workspaceId: string, refused: (port: number | null, why: PageRefused) => void = () => {}): Promise<RemotePage<View>> {
    const { account, hostId, closedOff } = home, key = JSON.stringify([account, hostId, closedOff ?? null]);
    let site = this.sites.get(key);
    if (!site) this.sites.set(key, site = new Site(this.deps, home, this.nameOf(home), name => this.used.add(name)));
    return site.open(workspaceId, refused);
  }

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

type Told = (port: number | null, why: PageRefused) => void;
/** One computer's pages, which share a session. It has a way out only while one of them is open. */
class Site<View extends PageView> {
  private session: Session | null = null;
  private proxy: PageProxy | null = null;
  /** The session was led to this proxy, and that was proven. */
  private ready = false;
  /** In the order in which they were looked at last. A view doesn't name its page any more once that is gone. */
  private readonly pages = new Map<View, { workspaceId: string; refused: Told; webContents: PageView["webContents"]; gone: Promise<void> }>();
  private turn: Promise<unknown> = Promise.resolve();
  private over = false;

  constructor(private readonly deps: RemotePagesDeps<View>, readonly home: PageHome, private readonly name: string, private readonly uses: (name: string) => void) {}

  /** Starting and stopping never overlap. */
  private next<T>(step: () => Promise<T>): Promise<T> {
    const done = this.turn.then(step, step);
    this.turn = done.catch(() => {});
    return done;
  }

  open(workspaceId: string, refused: Told): Promise<RemotePage<View>> {
    return this.next(async () => {
      if (this.over) throw new PageRefused("offline");
      if (!this.ready) try { await this.start(); } catch (error) { await this.stop().catch(() => {}); throw error; }
      const view = this.deps.view(this.session!), { webContents } = view;
      // However it goes.
      const gone = new Promise<void>(done => webContents.once("destroyed", () => { this.pages.delete(view); done(); void this.next(async () => { if (!this.pages.size) await this.stop(); }).catch(() => {}); }));
      this.pages.set(view, { workspaceId, refused, webContents, gone });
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
        close: async () => { if (!webContents.isDestroyed()) webContents.close(); await gone; await this.turn; },
      };
    });
  }

  /** The way out stands and is proven before there is a page that could ask for anything. */
  private async start(): Promise<void> {
    const session = this.session ??= await this.fresh();
    const proxy = this.proxy ??= await (this.deps.proxy ?? openPageProxy)({
      computer: async (port, family) => {
        const [page] = [...this.pages.values()].slice(-1);
        if (!page) throw new PageRefused("offline");
        return (await this.deps.line(this.home.account, this.home.hostId)).connect(page.workspaceId, port, family);
      },
      refused: (port, why) => { for (const { refused } of this.pages.values()) refused(port, why); },
    });
    await this.lead(session, { proxyRules: `http://127.0.0.1:${proxy.port}`, says: `PROXY 127.0.0.1:${proxy.port}` });
    if (await this.deps.probe(session, proxy.probe, asks => this.credentials(asks)) !== 204) throw new Error("A page's session doesn't reach its way out.");
    this.ready = true;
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
    session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    session.setPermissionCheckHandler(() => false);
    session.on("will-download", event => event.preventDefault());
    return session;
  }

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
