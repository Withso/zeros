import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Session } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageLine, PageRefused } from "../page-line";
import { openPageProxy, type PageProxy, type PageRoutes } from "../page-proxy";
import { RemotePages, type PageHome, type PageView, type RemotePagesDeps } from "../remote-pages";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) await clean(); });
const studio: PageHome = { account: "arun", hostId: "studio" };
/** Longer than anything here takes that isn't to happen. */
const settled = () => new Promise(done => setTimeout(done, 60));

/** Electron's part, with every step noted down in order. */
function world(change: Partial<RemotePagesDeps<View>> = {}, root = mkdtempSync(path.join(tmpdir(), "zrp-"))) {
  const log: string[] = [], views: View[] = [], sessions = new Map<string, ReturnType<typeof fresh>>(), proxies: PageProxy[] = [], partitions = path.join(root, "Partitions");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(partitions, { recursive: true });
  let routes!: PageRoutes, reached: string[] = [];
  const fresh = () => {
    // Electron says done, and goes the old way a little longer.
    let rules = "", before = "DIRECT", late = 0, past = false;
    const handlers: Handlers = {};
    return Object.assign(new EventEmitter(), {
      setProxy: async (config: { proxyRules: string; proxyBypassRules?: string }) => { before = rules || "DIRECT"; rules = config.proxyRules; past = !config.proxyBypassRules?.includes("<-loopback>"); late = 11; },
      resolveProxy: async (url: string) => {
        // As Chromium does unless it is told otherwise.
        if (past && /localhost|127\.|\[::1\]/.test(url)) return "DIRECT";
        if (late > 0 && --late > 0) return before.replace("http://", "PROXY ").replace("https://", "HTTPS ");
        if (late === 0) { late = -1; log.push(rules.startsWith("http://127.0.0.1:") ? "way out" : "nowhere"); }
        return rules.replace("http://", "PROXY ").replace("https://", "HTTPS ");
      },
      closeAllConnections: async () => { log.push("connections closed"); }, clearData: async () => { log.push("cleared"); },
      clearCache: async () => {}, clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, clearCodeCaches: async () => {},
      handlers, setPermissionRequestHandler: (asks: Handlers["asks"]) => { handlers.asks = asks; }, setPermissionCheckHandler: (may: Handlers["may"]) => { handlers.may = may; },
    });
  };
  const fake = (partition: string) => {
    const known = sessions.get(partition), made = known ?? fresh();
    if (known) return known;
    mkdirSync(path.join(partitions, partition.replace("persist:", "")), { recursive: true });
    log.push("session");
    sessions.set(partition, made);
    return made;
  };
  const deps: RemotePagesDeps<View> = {
    root: () => root, partitions: () => partitions, session: partition => fake(partition) as unknown as Session,
    view: () => { const view = new View(() => log.push("page closed")); views.push(view); log.push("page"); return view; },
    // As Electron does: without the word it is asked for it.
    probe: async (_session, url, credentials) => {
      const { port } = proxies.at(-1)!, word = credentials({ isProxy: true, host: "127.0.0.1", port });
      log.push("proven");
      return new Promise((done, fail) => request({ host: "127.0.0.1", port, path: url, headers: { host: "x", ...(word && { "proxy-authorization": "Basic " + Buffer.from(word.join(":")).toString("base64") }) } }, answer => { answer.resume(); done(answer.statusCode!); }).on("error", fail).end());
    },
    line: async (account, hostId) => { const line = new PageLine({ relayed: false, room: () => true, send: parts => { for (const part of parts) if (part.kind === "open") reached.push(`${account} ${hostId} ${part.workspaceId}:${part.port}`); return true; } }); cleanups.push(() => line.close()); return line; },
    proxy: async given => { routes = given; const proxy = await openPageProxy(given); proxies.push(proxy); log.push("port taken"); return { ...proxy, close: async () => { await proxy.close(); log.push("port free"); } }; },
    ...change,
  };
  const pages = new RemotePages(deps), list = () => JSON.parse(readFileSync(path.join(root, "pages.json"), "utf8")) as (PageHome & { name: string; gone?: true })[];
  cleanups.push(() => Promise.all(views.map(view => view.webContents?.close())));
  /** A file that begins to load in the session made first, from the page made last. */
  const loads = (url = "http://localhost:5173/report.csv") => { const item = Object.assign(new EventEmitter(), { getURL: () => url }); [...sessions.values()][0]!.emit("will-download", {}, item, views.at(-1)?.webContents); return item; };
  return { root, pages, log, views, sessions, proxies, list, loads, reached: () => { const was = reached; reached = []; return was; }, folders: () => readdirSync(partitions), get routes() { return routes; } };
}
interface Handlers {
  asks?: (contents: unknown, permission: string, answer: (granted: boolean) => void, details: object) => void;
  may?: (contents: unknown, permission: string, origin: string, details: object) => boolean;
}
class View implements PageView {
  /** As Electron's: a view whose page is gone doesn't name it any more. */
  get webContents(): PageView["webContents"] { return (this.gone ? undefined : this.contents) as unknown as PageView["webContents"]; }
  readonly policies: string[] = [];
  private gone = false;
  private readonly contents: EventEmitter;
  constructor(closed: () => void) {
    let over = false;
    this.contents = Object.assign(new EventEmitter(), {
      close: () => { if (over) return; over = true; setImmediate(() => { closed(); this.gone = true; this.contents.emit("destroyed"); }); }, isDestroyed: () => over,
      setWebRTCIPHandlingPolicy: (policy: string) => { this.policies.push(policy); }, setWindowOpenHandler: () => {},
    });
  }
  asks(proxy: { isProxy: boolean; host: string; port: number }) { let word: string[] | null = null; this.contents.emit("login", { preventDefault() {} }, {}, proxy, (...said: string[]) => { word = said; }); return word; }
}

describe.runIf(process.platform !== "win32")("the session of another computer's pages", () => {
  it("has a proven way out before there is a page, and no page any more when its port goes", async () => {
    const w = world(), first = await w.pages.open(studio, "one"), second = await w.pages.open(studio, "one");
    expect(w.log).toEqual(["session", "nowhere", "port taken", "way out", "proven", "page", "page"]);
    expect(first.view.policies).toEqual(["disable_non_proxied_udp"]);
    w.log.length = 0;
    await first.close();
    expect(w.log).toEqual(["page closed"]);
    await second.close();
    expect(w.log).toEqual(["page closed", "page closed", "nowhere", "connections closed", "port free"]);
    // The next page gets another port and another password.
    w.log.length = 0;
    await w.pages.open(studio, "one");
    expect(w.log).toEqual(["port taken", "way out", "proven", "page"]);
    expect(w.proxies[1]!.password).not.toBe(w.proxies[0]!.password);
  });

  it.each<[string, Partial<RemotePagesDeps<View>>]>([
    // It says it does, for all but one kind of address.
    ["doesn't go through it", { leadMs: 60, session: () => { let rules = ""; return Object.assign(new EventEmitter(), { setProxy: async (config: { proxyRules: string }) => { rules = config.proxyRules; },
      resolveProxy: async (url: string) => rules.startsWith("https") ? rules.replace("https://", "HTTPS ") : url.includes("example") ? "DIRECT" : rules.replace("http://", "PROXY "), closeAllConnections: async () => {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) as unknown as Session; } }],
    ["isn't let through", { probe: async () => 407 }],
    ["can't be asked", { probe: async () => { throw new Error("gone"); } }],
  ])("opens no page when the session %s, and frees nothing before the session is led away", async (_, change) => {
    const w = world(change);
    await expect(w.pages.open(studio, "one")).rejects.toThrow();
    expect([w.views, w.log.at(-1)]).toEqual([[], "port free"]);
    if (!change.session) expect(w.log.slice(-3)).toEqual(["nowhere", "connections closed", "port free"]);
  });

  it("keeps the port when the session can't be led away, so that nobody else gets it", async () => {
    const w = world(), page = await w.pages.open(studio, "one"), session = [...w.sessions.values()][0]!, set = session.setProxy;
    session.setProxy = async (config: { proxyRules: string }) => { if (config.proxyRules.startsWith("https")) throw new Error("no"); return set(config); };
    await page.close();
    expect(w.log).not.toContain("port free");
    // And the next page has to have its way out proven again, over the same port, to which the session leads already.
    w.log.length = 0;
    await w.pages.open(studio, "one");
    expect([w.log.filter(step => step !== "way out"), w.proxies.length]).toEqual([["proven", "page"], 1]);
  });

  it("gives the password to its own proxy only", async () => {
    const w = world(), { view } = await w.pages.open(studio, "one"), [{ port, password }] = w.proxies as [PageProxy];
    expect(view.asks({ isProxy: true, host: "127.0.0.1", port })).toEqual(["zeros", password]);
    for (const other of [{ isProxy: false, host: "127.0.0.1", port }, { isProxy: true, host: "127.0.0.1", port: port + 1 }, { isProxy: true, host: "proxy.example", port }]) expect(view.asks(other)).toBeNull();
    // It stands in nothing that is kept.
    expect(readFileSync(path.join(w.root, "pages.json"), "utf8")).not.toContain(password);
  });

  it("asks as for the workspace whose page was looked at last, and tells only its pages what they didn't get", async () => {
    const heard: string[] = [], tab = (name: string) => ({ refused: (port: number | null, why: PageRefused) => { heard.push(`${name} ${port} ${why.reason}`); } });
    let away = false;
    const w = world({ line: async () => { if (away) throw new PageRefused("offline"); const line: PageLine = new PageLine({ relayed: false, room: () => true, send: parts => { for (const part of parts) if (part.kind === "open") { asked.push(`${part.workspaceId}:${part.port}`); setImmediate(() => line.take([{ kind: "refused", id: part.id, reason: "closed" }])); } return true; } }); return line; } }), asked: string[] = [];
    const ask = async (port: number) => { const connection = await w.routes.computer(port); await new Promise(done => connection.once("error", done)); };
    const one = await w.pages.open(studio, "one", tab("one"));
    const two = await w.pages.open(studio, "two", tab("two")), three = await w.pages.open(studio, "two", tab("three"));
    await ask(5173);
    expect([asked.splice(0), heard.splice(0).sort()]).toEqual([["two:5173"], ["three 5173 closed", "two 5173 closed"]]);
    one.use();
    await ask(5174);
    expect([asked.splice(0), heard.splice(0)]).toEqual([["one:5174"], ["one 5174 closed"]]);
    away = true;
    // The proxy hears of the same one, and an address that leads nowhere is nobody's in particular.
    w.routes.refused!(5175, await ask(5175).catch((error: PageRefused) => error) as PageRefused);
    w.routes.refused!(null, new PageRefused("address"));
    expect(heard.splice(0)).toEqual(["one 5175 offline", "two null address", "three null address", "one null address"]);
    // Only the proxy knows that what a server said was no answer.
    w.routes.refused!(5175, new PageRefused("unreadable"));
    expect(heard.splice(0)).toEqual(["two 5175 unreadable", "three 5175 unreadable", "one 5175 unreadable"]);
    away = false;
    await one.close();
    await ask(5176);
    expect([asked.splice(0), heard.splice(0).sort()]).toEqual([["two:5176"], ["three 5176 closed", "two 5176 closed"]]);
    await two.close();
    await three.close();
    await expect(ask(5177)).rejects.toMatchObject({ reason: "offline" });
  });

  it("asks a page's own tab for what the page wants of this Mac, and gives nobody else anything", async () => {
    const w = world(), answers: string[] = [];
    const one = await w.pages.open(studio, "one", { asks: (permission, _, answer) => { answers.push(permission); answer(true); return true; }, may: permission => permission === "media" });
    const two = await w.pages.open(studio, "one"), { handlers } = [...w.sessions.values()][0]!;
    const ask = (contents: unknown, permission: string) => { let said: boolean | null = null; handlers.asks!(contents, permission, granted => { said = granted; }, {}); return said; };
    expect([ask(one.view.webContents, "media"), ask(two.view.webContents, "media"), ask({}, "media"), answers]).toEqual([true, false, false, ["media"]]);
    expect([one.view.webContents, two.view.webContents, null].map(contents => handlers.may!(contents, "media", "http://localhost:5173", {}))).toEqual([true, false, false]);
  });

  it("closes every page when nobody may look at them any more, and keeps what they kept", async () => {
    const w = world();
    await w.pages.open(studio, "one");
    await w.pages.open({ ...studio, hostId: "mini" }, "one");
    w.pages.leave();
    await vi.waitFor(() => expect(w.log.filter(step => step === "port free")).toHaveLength(2));
    expect([w.views.every(view => !view.webContents), w.log.includes("cleared"), w.list().some(({ gone }) => gone)]).toEqual([true, false, false]);
    await w.pages.open(studio, "one");
    expect(w.sessions.size).toBe(2);
  });

  it("keeps the way out while a file still loads, also when its page is gone, and leads nobody else there", async () => {
    const w = world(), page = await w.pages.open(studio, "one"), first = w.loads(), second = w.loads();
    w.log.length = 0;
    await page.close();
    expect(w.log).toEqual(["page closed"]);
    await expect(w.routes.computer(3000)).rejects.toMatchObject({ reason: "offline" });
    first.emit("done");
    await settled();
    expect(w.log).toEqual(["page closed"]);
    second.emit("done");
    await vi.waitFor(() => expect(w.log).toEqual(["page closed", "nowhere", "connections closed", "port free"]));
  });

  it("lets a file that broke off come again from where it was, also when its page is gone", async () => {
    const w = world(), shop = await w.pages.open(studio, "shop"), file = w.loads("http://app.localhost:5173/big.zip"), secure = w.loads("https://127.0.0.1/a.zip");
    for (const url of ["blob:http://localhost:3000/1", "data:,hi", "https://files.example/b.zip"]) w.loads(url);
    await w.pages.open(studio, "blog").then(blog => { w.loads("http://localhost:4000/c.zip"); return blog.close(); });
    await shop.close();
    w.reached();
    for (const port of [5173, 443, 4000]) await w.routes.computer(port);
    await settled();
    expect(w.reached()).toEqual(["arun studio shop:5173", "arun studio shop:443", "arun studio blog:4000"]);
    for (const port of [3000, 80]) await expect(w.routes.computer(port), String(port)).rejects.toMatchObject({ reason: "offline" });
    file.emit("done");
    secure.emit("done");
    await expect(w.routes.computer(5173)).rejects.toMatchObject({ reason: "offline" });
    await settled();
    expect(w.reached()).toEqual([]);
  });

  it("lets it come again from nowhere once its page had to go", async () => {
    // By now its workspace may be a closed-off one, where this address is another file.
    const w = world(), page = await w.pages.open(studio, "shop");
    w.loads();
    await page.close(false);
    await expect(w.routes.computer(5173)).rejects.toMatchObject({ reason: "offline" });
    expect(w.reached()).toEqual([]);
  });

  it("goes on over the same way out when a page comes while a file loads, and stays for that page", async () => {
    const w = world(), page = await w.pages.open(studio, "one"), file = w.loads();
    await page.close();
    w.log.length = 0;
    await w.pages.open(studio, "one");
    file.emit("done");
    await settled();
    expect([w.log, w.proxies.length]).toEqual([["page"], 1]);
  });

  it("waits for no file when its computer goes", async () => {
    const w = world(), page = await w.pages.open(studio, "one");
    w.loads();
    await page.close();
    w.log.length = 0;
    w.pages.clear("arun", "studio");
    await vi.waitFor(() => expect(w.log).toEqual(["nowhere", "connections closed", "port free", "cleared"]));
  });

  it("is one of its own for each computer, account and closed-off workspace, and the same one again after a restart", async () => {
    const w = world(), homes: PageHome[] = [studio, { ...studio, hostId: "mini" }, { ...studio, account: "priya" }, { ...studio, closedOff: "one" }, { ...studio, closedOff: "two" }];
    for (const home of homes) await w.pages.open(home, "one");
    const names = [...w.sessions.keys()];
    expect(new Set(names).size).toBe(5);
    for (const name of names) expect(name).toMatch(/^persist:zeros-pages-[0-9a-f]{32}$/);
    const again = world({}, w.root);
    again.pages.sweep();
    for (const home of homes) await again.pages.open(home, "one");
    expect([...again.sessions.keys()]).toEqual(names);
    expect(statSync(path.join(w.root, "pages.json")).mode & 0o777).toBe(0o600);
  });

  it("goes with its computer: pages, what they kept, and the folder at the next start", async () => {
    const w = world();
    await w.pages.open(studio, "one");
    await w.pages.open({ ...studio, closedOff: "one" }, "one");
    await w.pages.open({ ...studio, hostId: "mini" }, "one");
    w.log.length = 0;
    w.pages.clear("arun", "studio");
    // Written down first, whatever comes next.
    expect(w.list().map(({ hostId, gone }) => [hostId, gone])).toEqual([["studio", true], ["studio", true], ["mini", undefined]]);
    await vi.waitFor(() => expect(w.log.filter(step => step === "cleared")).toHaveLength(2));
    expect([w.log.filter(step => step === "page closed").length, w.log.indexOf("page closed")]).toEqual([2, 0]);
    // Added again, it starts anew.
    await w.pages.open(studio, "one");
    expect([...w.sessions.keys()]).toHaveLength(4);
    const later = world({}, w.root);
    later.pages.sweep();
    expect([later.list().map(({ hostId, gone }) => [hostId, gone]), later.folders().length]).toEqual([[["mini", undefined], ["studio", undefined]], 2]);
  });

  it("clears at once what no page used since the start, and everything of an account that signs out", async () => {
    const w = world();
    for (const home of [studio, { ...studio, hostId: "mini" }, { account: "priya", hostId: "studio" }]) await w.pages.open(home, "one");
    const later = world({}, w.root);
    later.pages.clear("arun");
    expect([later.list().map(({ hostId }) => hostId), later.folders().length, later.log]).toEqual([["studio"], 1, []]);
    later.pages.clear("nobody");
    expect(later.folders()).toHaveLength(1);
  });

  it("clears a closed-off workspace that is gone for this person, and leaves the rest of that computer", async () => {
    const w = world();
    for (const home of [studio, { ...studio, closedOff: "one" }, { ...studio, closedOff: "two" }]) await w.pages.open(home, "one");
    w.pages.clear("arun", "studio", ["one", "three"]);
    expect(w.list().map(({ closedOff, gone }) => [closedOff, gone])).toEqual([[undefined, undefined], ["one", true], ["two", undefined]]);
    await vi.waitFor(() => expect(w.log.filter(step => step === "cleared")).toHaveLength(1));
    expect(w.views.map(view => !view.webContents)).toEqual([false, true, false]);
  });

  it("clears what a computer left that isn't this person's any more, when the app ended before it could", async () => {
    const w = world();
    for (const home of [studio, { ...studio, hostId: "mini" }, { account: "priya", hostId: "studio" }]) await w.pages.open(home, "one");
    const later = world({}, w.root);
    later.pages.sweep();
    later.pages.keep("arun", ["mini", "new"]);
    expect([later.list().map(({ account, hostId }) => [account, hostId]), later.folders().length]).toEqual([[["arun", "mini"], ["priya", "studio"]], 2]);
  });

  it("clears it also when other tabs of that computer close in the same moment", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Before, between and after the ones that it closes itself.
    for (const closing of [[0], [1], [2], [0, 1, 2]]) {
      const w = world();
      for (let at = 0; at < 3; at++) await w.pages.open(studio, "one");
      for (const at of closing) w.views[at]!.webContents.close();
      w.pages.clear("arun", "studio");
      await vi.waitFor(() => expect(w.log).toContain("cleared"));
      expect([w.log.filter(step => step === "page closed").length, w.log.lastIndexOf("page closed") < w.log.indexOf("cleared"), w.log.includes("port free")]).toEqual([3, true, true]);
    }
    expect(said).not.toHaveBeenCalled();
  });

  it("clears at once even if it can't be written down, and says so to who asked", async () => {
    const w = world();
    await w.pages.open(studio, "one");
    chmodSync(path.join(w.root), 0o755);
    expect(() => w.pages.clear("arun", "studio")).toThrow();
    await vi.waitFor(() => expect(w.log).toContain("cleared"));
    chmodSync(path.join(w.root), 0o700);
  });

  it("puts a clear that failed off until the next start, and says no name of it", async () => {
    const w = world(), said = vi.spyOn(console, "warn").mockImplementation(() => {});
    await w.pages.open(studio, "one");
    [...w.sessions.values()][0]!.clearData = async () => { throw new Error("busy"); };
    w.pages.clear("arun", "studio");
    await vi.waitFor(() => expect(said).toHaveBeenCalledWith("[remote-pages] What a page kept couldn't be cleared. It goes at the next start"));
    expect(w.list()[0]!.gone).toBe(true);
    const later = world({}, w.root);
    later.pages.sweep();
    expect([later.list(), later.folders()]).toEqual([[], []]);
  });

  it("removes every folder that nobody knows, as after a damaged list, and touches no other", () => {
    const w = world(), name = `zeros-pages-${"a".repeat(32)}`;
    for (const folder of [name, "zeros-pages-short", "somebody-else"]) mkdirSync(path.join(w.root, "Partitions", folder));
    writeFileSync(path.join(w.root, "pages.json"), "{", { mode: 0o600 });
    w.pages.sweep();
    expect(w.folders()).toEqual(["somebody-else", "zeros-pages-short"]);
    expect(existsSync(path.join(w.root, "Partitions", name))).toBe(false);
  });

  it("opens none for a computer that goes in the same moment", async () => {
    const w = world(), opening = w.pages.open(studio, "one");
    await vi.waitFor(() => expect(w.log).toContain("way out"));
    const late = w.pages.open(studio, "one").catch((error: PageRefused) => error.reason);
    w.pages.clear("arun", "studio");
    await opening;
    expect(await late).toBe("offline");
    await vi.waitFor(() => expect(w.log).toContain("cleared"));
    expect(w.views.every(view => !view.webContents)).toBe(true);
  });
});
