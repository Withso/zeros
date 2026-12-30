import { EventEmitter } from "node:events";
import type { NativeImage, WebContentsView } from "electron";
import { expect, it, vi } from "vitest";
import { REMOTE_PAGE_EVENT, REMOTE_PAGE_PICKER_EVENT, type RemotePageState } from "../../../shared/remote-pages";
import { PageRefused } from "../page-line";
import { PageTabs, type PageTabsDeps } from "../page-tabs";
import type { PageHome, PageTab } from "../remote-pages";

const owner = { account: "arun", contents: 1, document: 1 };
const at = { tab: "zeros-browser-a", hostId: "studio", workspaceId: "shop" };
const at_ = (nth: number) => ({ ...at, tab: `${at.tab}${nth}` });
const place = { bounds: { x: 10, y: 20, width: 800, height: 500 }, scale: 1 };

/** Contents that say what Electron's do, and only when they are told to. */
class Contents extends EventEmitter {
  readonly calls: string[] = [];
  gone = false;
  url = "";
  emulated: number | null = null;
  popup: ((details: { url: string }) => { action: string }) | null = null;
  says: ((said: string[]) => void) | null = null;
  /** What its picker was told of the pictures: a number, and with a minus the one whose marks go off the page. */
  stands: unknown[] = [];
  /** What it says to that. Null: nothing. */
  stood: (() => string) | null = () => JSON.stringify([{ x: 0, y: 40 }, [{ box: { x: 1, y: 2, width: 20, height: 20 }, look: {}, text: "1" }]]);
  /** Its picker's world. */
  executeJavaScriptInIsolatedWorld(_world: number, [{ code }]: [{ code: string }]) {
    const [, still, bare] = /"zeros:picker:stand", still: (\d+), bare: (\w+)/.exec(code) ?? [];
    if (still) { this.stands.push(bare === "true" ? -still : +still); return this.stood ? Promise.resolve(this.stood()) : new Promise(() => {}); }
    const kept = /stand-kept","still":(\d+)/.exec(code);
    if (kept) this.stands.push(`kept ${kept[1]}`);
    return code.startsWith("new Promise") ? new Promise(done => { this.says = done; }) : Promise.resolve();
  }
  readonly mainFrame = { get origin() { return this.framesInSubtree[0]?.origin ?? "null"; }, framesInSubtree: [] as { origin: string }[], executeJavaScript: (code: string) => code.startsWith("new Promise") ? new Promise(done => { this.report = done; }) : Promise.resolve(void this.calls.push("script")) };
  report: ((said: unknown) => void) | null = null;
  readonly navigationHistory = { canGoBack: () => true, canGoForward: () => false, goBack: () => { this.calls.push("back"); }, goForward: () => { this.calls.push("forward"); } };
  setWindowOpenHandler(open: Contents["popup"]) { this.popup = open; }
  loadURL(url: string) { this.calls.push(`load ${url}`); return Promise.resolve(); }
  reload() { this.calls.push("reload"); }
  reloadIgnoringCache() { this.calls.push("hard"); }
  stop() { this.calls.push("stop"); }
  getURL() { return this.url; }
  isLoadingMainFrame() { return false; }
  isFocused() { return true; }
  isDestroyed() { return this.gone; }
  enableDeviceEmulation({ scale, viewSize }: { scale: number; viewSize: { width: number } }) { this.emulated = scale * viewSize.width; }
  disableDeviceEmulation() { this.emulated = null; }
  close(options?: { waitForBeforeUnload: boolean }) {
    if (options?.waitForBeforeUnload && this.unsaved && !this.asks()) return;
    if (this.gone) return;
    this.gone = true;
    this.emit("destroyed");
  }
  unsaved = false;
  /** Its question before it goes. True: it goes. */
  asks(): boolean { let goes = false; this.emit("will-prevent-unload", { preventDefault: () => { goes = true; } }); return goes; }
  starts(url: string) { this.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false }); }
  comes(url: string) { this.url = url; this.mainFrame.framesInSubtree = [{ origin: new URL(url).origin }]; this.emit("did-navigate", {}, url, 200, "OK"); this.emit("did-frame-navigate"); }
  /** Its proxy had no answer for it. */
  misses(url: string) { this.emit("did-fail-load", {}, url.startsWith("https") ? -111 : -346, "ERR", url, true); }
  settles() { this.emit("did-stop-loading"); }
}

/** A page as a picture of 4 × 3 places, each of 200 × 200 and with one letter. It has twice as many pixels as the page. */
const looks = (text: string) => Object.assign([...text.padEnd(12, ".")], {
  getSize: () => ({ width: 1_600, height: 1_200 }),
  toBitmap() { const bits = Buffer.alloc(1_600 * 1_200 * 4); for (let y = 0; y < 1_200; y += 1) for (let x = 0; x < 4; x += 1) bits.fill((this as unknown as string[])[Math.floor(y / 400) * 4 + x]!, (y * 1_600 + x * 400) * 4, (y * 1_600 + (x + 1) * 400) * 4); return bits; },
}) as unknown as NativeImage;
const letters = (image: NativeImage) => (image as unknown as string[]).join("");
const bytes = (text: string) => new TextEncoder().encode(text);

function world(change: Partial<PageTabsDeps> = {}) {
  const told: Array<[string, unknown]> = [], views: Contents[] = [], opened: Array<{ home: PageHome; tab: PageTab; used: number; bounds: unknown[] }> = [], shown = new Set<unknown>();
  const window = Object.assign(new EventEmitter(), {
    contentView: { addChildView: (view: unknown) => { shown.add(view); }, removeChildView: (view: unknown) => { shown.delete(view); } },
    webContents: { focus: vi.fn() }, getContentSize: () => [1200, 800], isDestroyed: () => false, full: false,
    isFullScreen(): boolean { return this.full; }, setFullScreen(on: boolean): void { this.full = on; },
  });
  const seen: Array<{ now: () => boolean; gone: number }> = [];
  let closedOff: () => boolean = () => false, starts: Promise<void> | null = null;
  const links: ((url: string) => void)[] = [], files: unknown[][] = [], closes: boolean[] = [];
  const tabs = new PageTabs({
    pages: {
      leave: () => {},
      open: async (home, _workspace, tab = {}) => {
        const contents = new Contents(), bounds: unknown[] = [], entry = { home, tab, used: 0, bounds };
        views.push(contents);
        opened.push(entry);
        await starts;
        return { view: { get webContents() { return contents.gone ? undefined : contents; }, bounds, setBounds: (next: unknown) => { bounds.push(next); } } as unknown as WebContentsView, use: () => { entry.used += 1; }, close: async goesOn => { closes.push(goesOn ?? true); contents.close(); } };
      },
    },
    downloads: () => ({ watchPage: (contents, name, account) => { files.push(["watch", name, account, views.indexOf(contents as unknown as Contents)]); }, closeTabs: names => { files.push(["no", ...names]); }, leavePages: signedOut => { files.push(["leave", signedOut]); }, send: name => { files.push(["sent", name]); }, renew: name => { files.push(["renewed", name]); } }),
    allowed: async () => {}, closedOff: async () => closedOff(), tell: (to, name, payload) => { expect(to).toBe(owner); told.push([name, payload]); },
    window: () => window, icon: async (_contents, url, named) => `icon ${named[0] ?? url}`, picture: async () => "data:picture", part: async () => ({ ok: false, error: "none" }), stills: { take: async () => looks("page"), pack: image => bytes(letters(image)), cut: () => ({ ok: false, error: "none" }) },
    dress: (contents, openHere, onScreen) => { const sight = { now: onScreen, gone: 0 }; seen.push(sight); links.push(openHere); (contents as unknown as Contents).calls.push("dressed"); return { outOfSight: () => { sight.gone += 1; }, appearance: async to => { (contents as unknown as Contents).calls.push(`color ${to}`); return true; } }; },
    media: null, ...change,
  });
  const state = async () => { await new Promise(done => setImmediate(done)); return told.filter(([name]) => name === REMOTE_PAGE_EVENT).at(-1)?.[1] as RemotePageState; };
  const open = async (url: string) => { const was = views.length; expect(tabs.open(owner, { ...at, url })).toBe(true); await vi.waitFor(() => expect(views.at(-1)?.calls.some(call => call.startsWith("load"))).toBe(true)); return { page: views.at(-1)!, fresh: views.length > was }; };
  return { tabs, tab: () => tabs.get(at.tab)!, told, links, files, closes, seen, views, opened, window, shown, state, open, allow: (now: () => boolean) => { closedOff = now; }, slow: (until: Promise<void> | null) => { starts = until; } };
}
const refuse = (w: ReturnType<typeof world>, port: number | null, reason: ConstructorParameters<typeof PageRefused>[0], resetIn?: number) => w.opened.at(-1)!.tab.refused!(port, new PageRefused(reason, resetIn));

it("shows the address the person asked for at once, and else only one whose page is there", async () => {
  const w = world();
  w.tabs.open(owner, { ...at, url: "http://localhost:5173/cart" });
  expect(await w.state()).toMatchObject({ url: "http://localhost:5173/cart", loading: true, arriving: true });
  const { page } = await w.open("http://localhost:5173/cart");
  page.starts("http://localhost:5173/cart");
  page.comes("http://localhost:5173/cart");
  page.emit("page-title-updated", {}, "localhost:5173/cart", false);
  expect(await w.state()).toMatchObject({ arriving: false, title: "", back: true, forward: false });
  page.emit("page-title-updated", {}, "Your cart", true);
  page.settles();
  expect(await w.state()).toMatchObject({ title: "Your cart", loading: false, favicon: "icon http://localhost:5173/cart" });
  // Its own link says nothing about where it leads before something is there.
  page.starts("https://bank.example/");
  expect(await w.state()).toMatchObject({ url: "http://localhost:5173/cart", loading: true, arriving: true });
  page.comes("https://maya:secret@bank.example/");
  expect(await w.state()).toMatchObject({ url: "https://bank.example/", title: "", favicon: null });
  // A file to save leaves the page as it was, and so its address.
  await w.open("https://shop.example/big.zip");
  w.tabs.open(owner, { ...at, url: "https://shop.example/big.zip" });
  expect(await w.state()).toMatchObject({ url: "https://shop.example/big.zip" });
  page.starts("https://shop.example/big.zip");
  page.settles();
  expect(await w.state()).toMatchObject({ url: "https://bank.example/", loading: false });
});

it("gives up on a server that never answers, and Stop shows the page that is still there", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const w = world();
    w.tabs.open(owner, { ...at, url: "http://localhost:5173/" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await w.state()).toMatchObject({ url: "http://localhost:5173/", loading: false, arriving: false, stands: false, failed: -7 });
    // Try again asks for it anew, also where nothing was ever there.
    const [page] = w.views, loads = () => page!.calls.filter(call => call.startsWith("load")).length, before = loads();
    w.tab().reload(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(loads()).toBe(before + 1);
    expect(await w.state()).toMatchObject({ arriving: true, failed: -7 });
    page!.starts("http://localhost:5173/");
    page!.comes("http://localhost:5173/");
    page!.settles();
    expect(await w.state()).toMatchObject({ stands: true, failed: null });
    // Another address: the page stands until there is an answer, and Stop goes back to it.
    w.tabs.open(owner, { ...at, url: "http://localhost:6006/" });
    expect(await w.state()).toMatchObject({ url: "http://localhost:6006/", stands: true, arriving: true });
    w.tab().stop();
    expect(await w.state()).toMatchObject({ url: "http://localhost:5173/", stands: true, loading: false });
    // What the page itself sends may take as long as it takes.
    page!.starts("http://localhost:5173/report");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await w.state()).toMatchObject({ url: "http://localhost:5173/", stands: true, arriving: true, failed: null });
  } finally { vi.useRealTimers(); }
});

it("asks again for what was asked for in the moment before another page came", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/a"), turn = () => new Promise(done => setImmediate(done));
  page.starts("http://localhost:5173/a");
  await w.open("http://localhost:5173/b");
  await turn();
  page.calls.length = 0;
  // The first one's stop says nothing about the second.
  page.settles();
  expect(await w.state()).toMatchObject({ url: "http://localhost:5173/b", loading: true, arriving: true });
  page.comes("http://localhost:5173/a");
  page.emit("page-title-updated", {}, "A", true);
  expect(page.calls).toEqual(["stop"]);
  expect(await w.state()).toMatchObject({ url: "http://localhost:5173/b", title: "", loading: true, arriving: true, stands: true });
  await turn();
  expect(page.calls).toEqual(["stop", "load http://localhost:5173/b"]);
  // What stands is the page that came.
  w.tab().stop();
  expect(await w.state()).toMatchObject({ url: "http://localhost:5173/a", title: "A", loading: false, arriving: false, stands: true });
  // What started by itself in time isn't asked for twice.
  await w.open("http://localhost:5173/c");
  await turn();
  page.starts("http://localhost:5173/c");
  page.calls.length = 0;
  page.comes("http://localhost:5173/c");
  await turn();
  expect(page.calls).toEqual([]);
  // So does the toolbar's Reload.
  page.starts("http://localhost:5173/d");
  w.tab().reload(false);
  page.comes("http://localhost:5173/d");
  await turn();
  expect(page.calls).toEqual(["reload", "stop", "reload"]);
});

it("takes no address that isn't a page's, and `0.0.0.0` for that computer", async () => {
  const w = world();
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "zeros://open", "nonsense"]) expect(w.tabs.open(owner, { ...at, url })).toBe(false);
  const { page } = await w.open("http://0.0.0.0:8000/");
  expect(page.calls).toContain("load http://localhost:8000/");
  for (const [at, host] of ["[::]", "[::ffff:127.0.0.1]", "[::ffff:0.0.0.0]"].entries()) {
    w.tabs.open(owner, { ...at_(at), url: `http://${host}:8000/` });
    await vi.waitFor(() => expect(w.views[at + 1]?.calls).toContain("load http://localhost:8000/"));
  }
  const prevented = vi.fn();
  for (const url of ["file:///etc/passwd", "zeros://open", "about:srcdoc"]) page.emit("will-frame-navigate", { url, isMainFrame: true, preventDefault: () => prevented(url) });
  expect(prevented.mock.calls.flat()).toEqual(["file:///etc/passwd", "zeros://open"]);
});

it("opens a closed-off workspace in a session of its own, also once it becomes one", async () => {
  const w = world();
  const { page } = await w.open("http://localhost:5173/");
  w.tab().show(place);
  page.starts("http://localhost:5173/");
  page.comes("http://localhost:5173/");
  page.settles();
  w.tabs.moved("studio", ["other"], []);
  w.tabs.moved("studio", ["shop"], []);
  await w.state();
  expect([w.views.length, page.gone]).toEqual([1, false]);
  w.allow(() => true);
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(w.views[1]?.calls).toContain("load http://localhost:5173/"));
  expect([w.opened.map(({ home }) => home.closedOff), page.gone]).toEqual([[undefined, "shop"], true]);
  expect(w.shown.size).toBe(1);
});

it("ends what the page still asked when its workspace becomes a closed-off one", async () => {
  const { w } = await idle();
  w.files.length = 0;
  w.tabs.moved("studio", ["shop"], []);
  await w.state();
  expect(w.files).toEqual([]);
  // The new page is another one, and a yes for this one may not count for its files.
  w.allow(() => true);
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(w.views).toHaveLength(2));
  expect(w.files).toEqual([["renewed", at.tab], ["no", at.tab], ["watch", at.tab, "arun", 1]]);
  // Nor may a file of the old one that breaks off come again: from there it would be another. One of a closed tab may.
  w.tabs.close(at.tab);
  expect(w.closes).toEqual([false, true]);
});

it("says why there is no page: a right, the allowance, an address, or a server that doesn't answer", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/");
  const answer = async (port: number | null, reason: Parameters<typeof refuse>[2], url = "http://localhost:5173/", resetIn?: number) => {
    page.starts(url);
    refuse(w, port, reason, resetIn);
    page.misses(url);
    page.settles();
    const { failed, refused, loading } = await w.state();
    return { failed, why: refused?.why ?? null, loading };
  };
  expect(await answer(5173, "closed")).toEqual({ failed: -102, why: null, loading: false });
  for (const broken of ["too-many", "failed", "server"] as const) expect(await answer(5173, broken)).toEqual({ failed: -100, why: null, loading: false });
  expect(await answer(5173, "unreadable")).toEqual({ failed: -370, why: null, loading: false });
  expect(await answer(5173, "not-allowed")).toEqual({ failed: null, why: "not-allowed", loading: false });
  expect(await answer(5173, "offline")).toEqual({ failed: null, why: "offline", loading: false });
  expect(await answer(null, "address", "http://intranet.example/")).toEqual({ failed: null, why: "address", loading: false });
  expect(await answer(null, "address", "https://intranet.example/")).toEqual({ failed: null, why: "address", loading: false });
  expect(await answer(8443, "closed", "https://localhost:8443/")).toEqual({ failed: -102, why: null, loading: false });
  expect(await answer(null, "no-name", "https://nobody.example/")).toEqual({ failed: -105, why: null, loading: false });
  // Another port's answer is not this one's. It still says that there is no page.
  expect(await answer(3000, "closed")).toEqual({ failed: -346, why: null, loading: false });
  page.starts("https://localhost:5173/");
  page.emit("did-fail-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", "https://localhost:5173/", true);
  expect(await w.state()).toMatchObject({ failed: -202, refused: null });
});

/** A page that came and asks for nothing more. */
async function idle(url = "http://localhost:5173/", change: Partial<PageTabsDeps> = {}) {
  const w = world(change), { page } = await w.open(url);
  w.tab().show(place);
  page.starts(url);
  page.comes(url);
  page.settles();
  return { w, page };
}

it("takes a page away whose right was taken, and opens it again when the right is back", async () => {
  const { w, page } = await idle();
  refuse(w, 5173, "server");
  refuse(w, 5173, "closed");
  expect((await w.state()).refused).toBeNull();
  refuse(w, 5173, "full-terminal-required");
  expect(await w.state()).toMatchObject({ refused: { why: "full-terminal-required" }, stands: false, loading: false });
  expect([page.gone, w.shown.size]).toEqual([true, 0]);
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(w.views[1]?.calls).toContain("load http://localhost:5173/"));
  w.views[1]!.starts("http://localhost:5173/");
  w.views[1]!.comes("http://localhost:5173/");
  expect(await w.state()).toMatchObject({ stands: true, refused: null });
});

it("asks that computer at once when a right moved, also for a page that asks for nothing", async () => {
  let answer: () => Promise<void> = async () => {}, asked = 0;
  const { w, page } = await idle(undefined, { allowed: async (_owner, hostId, workspaceId) => { asked += 1; expect([hostId, workspaceId]).toEqual(["studio", "shop"]); await answer(); } });
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(asked).toBe(1));
  expect(await w.state()).toMatchObject({ stands: true, refused: null });
  // A right that somebody has again counts, and not what was asked before that.
  let first = () => {};
  answer = () => new Promise((_done, fail) => { first = () => fail(new PageRefused("full-terminal-required")); });
  w.tabs.moved("studio", ["shop"], []);
  answer = async () => {};
  w.tabs.moved("studio", ["shop"], []);
  await w.state();
  first();
  expect(await w.state()).toMatchObject({ stands: true, refused: null });
  answer = async () => { throw new PageRefused("full-terminal-required"); };
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(async () => expect(await w.state()).toMatchObject({ stands: false, loading: false, refused: { why: "full-terminal-required" } }));
  expect([page.gone, w.shown.size, w.views.length]).toEqual([true, 0, 1]);
});

it("asks again until that computer has answered whether the page may stay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let reason: ConstructorParameters<typeof PageRefused>[0] = "offline", asked = 0;
    const { w, page } = await idle(undefined, { allowed: async () => { asked += 1; throw new PageRefused(reason); } });
    w.tabs.moved("studio", ["shop"], []);
    await w.state();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toBeGreaterThan(2);
    expect(await w.state()).toMatchObject({ stands: true, refused: null });
    reason = "not-a-member";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await w.state()).toMatchObject({ stands: false, refused: { why: "not-a-member" } });
    expect(page.gone).toBe(true);
    const last = asked;
    w.tabs.close(at.tab);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toBe(last);
  } finally { vi.useRealTimers(); }
});

it("takes the page of a workspace away that the person doesn't see any more, without asking", async () => {
  const { w, page } = await idle();
  w.tabs.moved("studio", [], ["shop"]);
  expect(await w.state()).toMatchObject({ stands: false, refused: { why: "no-workspace" } });
  expect(page.gone).toBe(true);
});

it("leaves a public site where it is, unless something of that computer stands in it", async () => {
  const no = { allowed: async () => { throw new PageRefused("full-terminal-required"); } };
  const { w, page } = await idle("https://docs.example/", no);
  w.tabs.moved("studio", ["shop"], []);
  refuse(w, 5173, "full-terminal-required");
  await w.state();
  expect(await w.state()).toMatchObject({ stands: true, refused: null });
  page.mainFrame.framesInSubtree.push({ origin: "http://localhost:5173" });
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(async () => expect(await w.state()).toMatchObject({ stands: false, refused: { why: "full-terminal-required" } }));
});

it("fetches a file at a tab's address once, however often its computer or its right goes and comes", async () => {
  const url = "http://localhost:5173/report.csv", rights = { allowed: async () => { if (gone) throw new PageRefused("full-terminal-required"); } };
  let gone = false;
  const w = world(rights), { page } = await w.open(url), loads = () => w.views.flatMap(({ calls }) => calls).filter(call => call === `load ${url}`).length;
  const comes = (from: Contents) => { from.starts(url); from.settles(); };
  page.starts(url);
  refuse(w, 5173, "offline");
  page.misses(url);
  page.settles();
  expect(await w.state()).toMatchObject({ refused: { why: "offline" } });
  // It's asked for until the computer answers, and what comes is no page.
  w.tab().again();
  await vi.waitFor(() => expect(loads()).toBe(2));
  comes(page);
  const quiet = { url, stands: false, loading: false, arriving: false, failed: null, refused: null };
  expect(await w.state()).toMatchObject(quiet);
  w.tab().again();
  w.tab().renew();
  await w.state();
  expect(loads()).toBe(2);
  gone = true;
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(async () => expect(await w.state()).toMatchObject({ refused: { why: "full-terminal-required" } }));
  w.tabs.moved("studio", ["shop"], []);
  await w.state();
  expect(await w.state()).toMatchObject({ refused: { why: "full-terminal-required" } });
  gone = false;
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(async () => expect(await w.state()).toMatchObject(quiet));
  // The person may: with Reload, and with the address.
  w.tab().reload(false);
  await vi.waitFor(() => expect(loads()).toBe(3));
  comes(w.views.at(-1)!);
  await w.open(url);
  await vi.waitFor(() => expect(loads()).toBe(4));
  comes(w.views.at(-1)!);
  // Its new session is there for the next time.
  w.allow(() => true);
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(w.views.at(-1)!.gone).toBe(true));
  await w.state();
  expect([loads(), w.opened.at(-1)!.home.closedOff]).toEqual([4, undefined]);
  w.tab().reload(false);
  await vi.waitFor(() => expect([loads(), w.opened.at(-1)!.home.closedOff]).toEqual([5, "shop"]));
  // A page there is one again.
  w.views.at(-1)!.starts(url);
  w.views.at(-1)!.comes(url);
  w.views.at(-1)!.settles();
  w.tab().renew();
  expect(w.views.at(-1)!.calls).toContain("reload");
  w.views.at(-1)!.starts(url);
  w.views.at(-1)!.misses(url);
  w.tab().renew();
  await vi.waitFor(() => expect(loads()).toBe(6));
});

it("starts again by itself when the day's allowance does", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const w = world(), { page } = await w.open("http://localhost:5173/");
    page.starts("http://localhost:5173/");
    refuse(w, 5173, "paused", 60_000);
    expect((await w.state()).refused).toEqual({ why: "paused", until: Date.now() + 60_000 });
    page.misses("http://localhost:5173/");
    page.settles();
    await vi.advanceTimersByTimeAsync(60_000);
    await w.state();
    expect(page.calls.filter(call => call.startsWith("load"))).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

it("asks anew what the person may do there when it tries again, and never opens for a tab that is closed", async () => {
  let away = true, asked = 0, late: (() => void) | null = null;
  const w = world({ closedOff: async () => { asked += 1; if (away) throw new PageRefused("offline"); if (late) await new Promise<void>(done => { late = done; }); return false; } });
  w.tabs.open(owner, { ...at, url: "http://localhost:5173/" });
  await vi.waitFor(async () => expect(await w.state()).toMatchObject({ refused: { why: "offline" }, loading: false }));
  away = false;
  w.tab().again();
  await vi.waitFor(() => expect(w.views.at(-1)?.calls).toContain("load http://localhost:5173/"));
  expect(asked).toBe(2);
  late = () => {};
  w.tabs.open(owner, { ...at, tab: "b", url: "http://localhost:5173/" });
  await w.state();
  w.tabs.close("b");
  late();
  await w.state();
  expect([w.views.length, asked]).toEqual([1, 3]);
});

it("lets a page come that takes its time, however often it's asked for meanwhile", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    let away = true, asked = 0, answer = () => {};
    const w = world({ closedOff: async () => { asked += 1; if (away) throw new PageRefused("offline"); await new Promise<void>(done => { answer = done; }); return false; } }), url = "http://localhost:5173/";
    w.tabs.open(owner, { ...at, url });
    expect(await w.state()).toMatchObject({ refused: { why: "offline" }, arriving: false });
    away = false;
    for (let count = 0; count < 4; count += 1) { w.tab().again(); await w.state(); }
    expect(asked).toBe(2);
    answer();
    await w.state();
    const page = w.views[0]!, loads = () => page.calls.filter(call => call.startsWith("load")).length;
    page.starts(url);
    for (let count = 0; count < 4; count += 1) { w.tab().again(); await w.state(); }
    expect([loads(), await w.state()]).toEqual([1, expect.objectContaining({ arriving: true, refused: { why: "offline" } })]);

    // A new answer, and it's asked for once more.
    const misses = (...why: Parameters<typeof refuse> extends [unknown, ...infer Rest] ? Rest : never) => { refuse(w, ...why); page.misses(url); page.settles(); };
    misses(5173, "offline");
    w.tab().again();
    await w.state();
    answer();
    await w.state();
    page.starts(url);
    expect(loads()).toBe(2);
    // The same goes for one that the person asked for: neither the end of a pause nor a right that moved begins it anew.
    misses(5173, "paused", 60_000);
    w.tab().reload(false);
    await w.state();
    answer();
    await w.state();
    page.starts(url);
    await vi.advanceTimersByTimeAsync(20_000);
    w.tabs.moved("studio", ["shop"], []);
    await w.state();
    answer();
    expect([loads(), await w.state()]).toEqual([3, expect.objectContaining({ arriving: true, refused: expect.objectContaining({ why: "paused" }) })]);
    page.comes(url);
    page.settles();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([loads(), await w.state()]).toEqual([3, expect.objectContaining({ stands: true, loading: false, refused: null })]);
  } finally { vi.useRealTimers(); }
});

it("begins anew only what may have asked before a right moved", async () => {
  let away = true;
  const answers: Array<(closedOff: boolean) => void> = [], w = world({ closedOff: async () => { if (away) throw new PageRefused("offline"); return new Promise<boolean>(done => { answers.push(done); }); } });
  w.tabs.open(owner, { ...at, url: "http://localhost:5173/" });
  await w.state();
  away = false;
  w.tab().again();
  await w.state();
  w.tabs.moved("studio", ["shop"], []);
  answers[0]!(false);
  await w.state();
  answers[1]!(true);
  await vi.waitFor(() => expect(w.views[0]?.calls).toContain("load http://localhost:5173/"));
  expect(w.opened.map(({ home }) => home.closedOff)).toEqual(["shop"]);
});

it("asks again for a page that was too slow once its computer is back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const w = world(), { page } = await w.open("http://localhost:5173/"), loads = () => page.calls.filter(call => call.startsWith("load")).length;
    page.stop = () => page.settles();
    page.starts("http://localhost:5173/");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await w.state()).toMatchObject({ failed: -7, loading: false, arriving: false });
    w.tab().renew();
    await vi.advanceTimersByTimeAsync(0);
    expect([loads(), (await w.state()).arriving]).toEqual([2, true]);
  } finally { vi.useRealTimers(); }
});

it("asks no more by itself for a page that the person stopped", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), loads = () => page.calls.filter(call => call.startsWith("load")).length;
  // It says that it has stopped before the call is over.
  page.stop = () => page.settles();
  const stops = async (why: "offline" | "paused") => {
    page.starts("http://localhost:5173/");
    refuse(w, 5173, why);
    page.misses("http://localhost:5173/");
    page.settles();
    w.tab().reload(false);
    await w.state();
    w.tab().stop();
    const { refused, loading, arriving } = await w.state(), before = loads();
    w.tab().again();
    await w.state();
    return [refused?.why, loading, arriving, loads() - before];
  };
  expect(await stops("offline")).toEqual([undefined, false, false, 0]);
  // Anything else it says goes on being true, and once it isn't, only the person asks again.
  expect(await stops("paused")).toEqual(["paused", false, false, 0]);
  expect((await w.state()).refused).toBeNull();
});

it("leaves a page that the person stopped alone when its computer is back or its workspace changes", async () => {
  const url = "http://localhost:5173/", asked = (w: ReturnType<typeof world>) => w.views.flatMap(({ calls }) => calls).filter(call => /^load|^reload/.test(call)).length;
  for (const early of [true, false]) {
    const w = world(), quiet = { url, stands: false, loading: false, arriving: false, failed: null, refused: null };
    // Before there is anything of it, or while its server thinks.
    if (early) w.tabs.open(owner, { ...at, url }); else (await w.open(url)).page.starts(url);
    w.tab().stop();
    await w.state();
    const before = asked(w);
    w.tab().renew();
    w.tabs.moved("studio", ["shop"], []);
    await w.state();
    w.allow(() => true);
    w.tabs.moved("studio", ["shop"], []);
    await w.state();
    expect([asked(w) - before, await w.state()]).toEqual([0, expect.objectContaining(quiet)]);
    // The person asks for it, and it's in the right session.
    w.tab().reload(false);
    await vi.waitFor(() => expect(asked(w) - before).toBe(1));
    expect(w.opened.at(-1)!.home.closedOff).toBe("shop");
  }
});

it("knows whether the person stopped it, and loads it when its address is pressed elsewhere", async () => {
  const url = "http://localhost:5173/", w = world(), { page } = await w.open(url), asked = () => page.calls.filter(call => /^load|^reload/.test(call)).length;
  // One that is on its way comes by itself.
  w.tab().visit();
  await w.state();
  expect([asked(), (await w.state()).stopped]).toEqual([1, false]);
  page.starts(url);
  w.tab().stop();
  expect(await w.state()).toMatchObject({ stopped: true, stands: false });
  w.files.length = 0;
  w.tab().visit();
  await vi.waitFor(() => expect(asked()).toBe(2));
  // It counts like a click, as Reload does.
  expect([w.files[0], await w.state()]).toEqual([["sent", at.tab], expect.objectContaining({ stopped: false, arriving: true })]);
  // One that stands is there already, stopped or not.
  page.starts(url);
  page.comes(url);
  w.tab().stop();
  page.settles();
  w.tab().visit();
  expect([asked(), await w.state()]).toEqual([2, expect.objectContaining({ stopped: true, stands: true })]);
  // Asked for anew, it isn't stopped any more, also where nothing comes of that.
  w.tabs.open(owner, { ...at, url: `${url}cart` });
  expect((await w.state()).stopped).toBe(false);
});

it("keeps a page that came in the moment in which the person stopped it, when its workspace becomes closed off", async () => {
  const url = "http://localhost:5173/", w = world(), { page } = await w.open(url);
  page.starts(url);
  w.tab().stop();
  page.comes(url);
  page.settles();
  expect(await w.state()).toMatchObject({ stands: true, stopped: true });
  w.allow(() => true);
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(w.views[1]?.calls).toContain(`load ${url}`));
});

it("doesn't load a page anew that stands and was stopped, until the person goes on in it", async () => {
  const url = "http://localhost:5173/", { w, page } = await idle(url), reloads = () => page.calls.filter(call => call === "reload").length;
  page.starts(url);
  w.tab().stop();
  w.tab().renew();
  expect([reloads(), await w.state()]).toEqual([0, expect.objectContaining({ url, stands: true, loading: false })]);
  // By Reload, and by a link in it.
  w.tab().reload(false);
  expect(reloads()).toBe(1);
  page.starts(url);
  w.tab().stop();
  page.starts(`${url}cart`);
  page.comes(`${url}cart`);
  page.settles();
  w.tab().renew();
  expect(reloads()).toBe(2);
  // Where the workspace becomes closed off it can't stay as it is, and what the person sees doesn't just go.
  page.starts(url);
  w.tab().stop();
  w.allow(() => true);
  w.tabs.moved("studio", ["shop"], []);
  await vi.waitFor(() => expect(w.views[1]?.calls).toContain(`load ${url}cart`));
});

it("tells the end of a pause to a page that isn't on its way only", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const w = world(), { page } = await w.open("http://localhost:5173/"), loads = () => page.calls.filter(call => call.startsWith("load")).length;
    page.starts("http://localhost:5173/");
    refuse(w, 5173, "paused", 10_000);
    page.misses("http://localhost:5173/");
    page.settles();
    w.tab().reload(false);
    await w.state();
    page.starts("http://localhost:5173/");
    await vi.advanceTimersByTimeAsync(15_000);
    expect([loads(), await w.state()]).toEqual([2, expect.objectContaining({ arriving: true })]);
  } finally { vi.useRealTimers(); }
});

it("starts anew where a workspace becomes closed off before its first page is there", async () => {
  const url = "http://localhost:5173/", loads = (w: ReturnType<typeof world>) => w.opened.map(({ home }, at) => [home.closedOff, w.views[at]!.calls.filter(call => call.startsWith("load")).length, w.views[at]!.gone]);
  // While it was asked for, and the answer is an old one.
  const answers: Array<(closedOff: boolean) => void> = [], asks = world({ closedOff: () => new Promise<boolean>(done => { answers.push(done); }) });
  asks.tabs.open(owner, { ...at, url });
  await asks.state();
  asks.tabs.moved("studio", ["shop"], []);
  answers[0]!(false);
  await asks.state();
  answers[1]!(true);
  await vi.waitFor(() => expect(loads(asks)).toEqual([["shop", 1, false]]));

  // While its session starts: what comes of that is never led anywhere.
  let ready = () => {};
  const starts = world();
  starts.slow(new Promise(done => { ready = done; }));
  starts.tabs.open(owner, { ...at, url });
  await starts.state();
  starts.allow(() => true);
  starts.tabs.moved("studio", ["shop"], []);
  ready();
  await vi.waitFor(() => expect(loads(starts)).toEqual([[undefined, 0, true], ["shop", 1, false]]));
  expect(await starts.state()).toMatchObject({ url, arriving: true, refused: null });
});

it("starts anew where a workspace becomes closed off while another page is on its way", async () => {
  const url = "http://localhost:5173/", next = "http://localhost:6006/", answers: Array<(closedOff: boolean) => void> = [], w = world({ closedOff: () => new Promise<boolean>(done => { answers.push(done); }) });
  w.tabs.open(owner, { ...at, url });
  await w.state();
  answers[0]!(false);
  await w.state();
  const page = w.views[0]!;
  page.starts(url);
  page.comes(url);
  page.settles();
  w.tabs.moved("studio", ["shop"], []);
  w.tabs.open(owner, { ...at, url: next });
  await w.state();
  w.tabs.moved("studio", ["shop"], []);
  expect(answers).toHaveLength(4);
  // What the page asked for before that is answered first, and is old.
  answers[2]!(false);
  await w.state();
  answers[3]!(true);
  await w.state();
  answers[4]!(true);
  await vi.waitFor(() => expect(w.views[1]?.calls).toContain(`load ${next}`));
  expect([page.gone, w.opened.map(({ home }) => home.closedOff)]).toEqual([true, [undefined, "shop"]]);
});

it("lies over the window only while its tab shows it, keeps its width when it is small, and fills the window in full screen", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), tab = w.tab();
  expect(w.shown.size).toBe(0);
  tab.show(place);
  const [view] = [...w.shown] as Array<{ bounds: unknown[] }>;
  expect([view!.bounds.at(-1), page.emulated, w.opened[0]!.used]).toEqual([place.bounds, null, 1]);
  tab.show({ bounds: { x: 900, y: 600, width: 200, height: 125 }, scale: 0.25 });
  expect(page.emulated).toBe(200);
  // Electron forgets it with every new page.
  page.emulated = null;
  page.starts("http://localhost:5173/two");
  page.comes("http://localhost:5173/two");
  expect(page.emulated).toBe(200);
  page.emit("enter-html-full-screen");
  expect([view!.bounds.at(-1), page.emulated]).toEqual([{ x: 0, y: 0, width: 1200, height: 800 }, null]);
  page.emit("leave-html-full-screen");
  expect(page.emulated).toBe(200);
  tab.show(place);
  expect(page.emulated).toBeNull();
  tab.hide(false);
  expect([w.shown.size, w.window.webContents.focus.mock.calls.length, w.window.listenerCount("resize")]).toEqual([0, 1, 0]);
  page.emit("enter-html-full-screen");
  expect(w.shown.size).toBe(0);
});

/** As Electron does it: the page asks first, and its window fills the screen with it. */
function fills(w: ReturnType<typeof world>, page: Contents): boolean {
  let may = false;
  w.opened.at(-1)!.tab.asks!("fullscreen", { requestingUrl: "http://localhost:5173/" } as never, granted => { may = granted; });
  if (!may) return false;
  w.window.full = true;
  page.emit("enter-html-full-screen");
  return true;
}
const bounds = (w: ReturnType<typeof world>) => ([...w.shown] as Array<{ bounds: unknown[] }>).map(view => view.bounds.at(-1));
const WHOLE = { x: 0, y: 0, width: 1200, height: 800 };

it("gives the window back when a page in full screen closes itself, and the next one lies where its tab is", async () => {
  const { w, page } = await idle(), clock = vi.spyOn(performance, "now");
  try {
    expect([fills(w, page), bounds(w)]).toEqual([true, [WHOLE]]);
    const now = performance.now();
    clock.mockImplementation(() => now + 1_500);
    page.close();
    await vi.waitFor(() => expect(w.views[1]?.calls).toContain("load http://localhost:5173/"));
    expect([w.window.full, bounds(w)]).toEqual([false, [place.bounds]]);
    w.window.emit("resize");
    w.tab().show(place);
    expect(bounds(w)).toEqual([place.bounds]);
    // Whose window filled the screen before keeps it that way.
    w.window.full = true;
    fills(w, w.views[1]!);
    w.tabs.close(at.tab);
    expect([w.window.full, w.shown.size]).toEqual([true, 0]);
  } finally { clock.mockRestore(); }
});

it.each([
  ["its right is taken", (w: ReturnType<typeof world>) => w.tabs.moved("studio", [], ["shop"])],
  ["its tab closes", (w: ReturnType<typeof world>) => w.tabs.close(at.tab)],
  ["the person signs out", (w: ReturnType<typeof world>) => w.tabs.leave(true)],
])("gives the window back when %s while its page is in full screen", async (_, ends) => {
  const { w, page } = await idle();
  fills(w, page);
  ends(w);
  await w.state();
  expect([w.window.full, w.shown.size, page.gone]).toEqual([false, 0, true]);
});

it("stays in full screen while the app moves on behind it, until the person leaves that, and never begins out of sight", async () => {
  const { w, page } = await idle();
  fills(w, page);
  w.tab().hide(false);
  expect(bounds(w)).toEqual([WHOLE]);
  w.window.emit("resize");
  expect(bounds(w)).toEqual([WHOLE]);
  page.emit("leave-html-full-screen");
  expect([w.shown.size, w.window.listenerCount("resize")]).toEqual([0, 0]);
  w.window.full = false;
  expect([fills(w, page), w.shown.size]).toEqual([false, 0]);
  w.tab().show(place);
  expect(bounds(w)).toEqual([place.bounds]);
});

it("lets only a page on screen ask something, also while something of the app lies over it", async () => {
  const { w, page } = await idle(), [sight] = w.seen as [{ now: () => boolean; gone: number }];
  expect([sight.now(), sight.gone]).toEqual([true, 0]);
  w.tab().hide(true);
  expect([sight.now(), sight.gone, w.shown.size]).toEqual([true, 0, 0]);
  w.tab().hide(false);
  expect([sight.now(), sight.gone]).toEqual([false, 1]);
  w.tab().show(place);
  fills(w, page);
  w.tab().hide(false);
  expect([sight.now(), sight.gone]).toEqual([true, 1]);
  page.emit("leave-html-full-screen");
  expect([sight.now(), sight.gone]).toEqual([false, 2]);
});

it("forgets what a removed computer was trusted with, and nothing of another", async () => {
  const w = world(), there = (tab: string, hostId: string) => w.tabs.open(owner, { ...at, tab, hostId, url: "https://localhost:5443/" });
  const trusted = (page: Contents) => { let yes = false; page.emit("certificate-error", { preventDefault: () => {} }, "https://localhost:5443/", "ERR", { fingerprint: "one" }, (answer: boolean) => { yes = answer; }); return yes; };
  for (const [nth, [tab, hostId]] of ([["a", "studio"], ["b", "mini"]] as const).entries()) {
    there(tab, hostId);
    await vi.waitFor(() => expect(w.views[nth]).toBeDefined());
    const page = w.views[nth]!;
    page.starts("https://localhost:5443/");
    expect(trusted(page)).toBe(false);
    expect([w.tabs.get(tab)!.trust(), trusted(page)]).toEqual([true, true]);
    page.comes("https://localhost:5443/");
  }
  w.tabs.forget("priya", "studio");
  expect(trusted(w.views[0]!)).toBe(true);
  w.tabs.forget("arun", "studio");
  expect([w.views[0]!.gone, w.views[1]!.gone, trusted(w.views[1]!)]).toEqual([true, false, true]);
  await w.state();
  expect(w.views).toHaveLength(2);
  // It was added again.
  there("a", "studio");
  await vi.waitFor(() => expect(w.views).toHaveLength(3));
  expect(trusted(w.views[2]!)).toBe(false);
});

it("keeps its place when its page closes itself, which brings back one that was there for a while and no other", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), clock = vi.spyOn(performance, "now");
  try {
    w.tab().show(place);
    page.starts("http://localhost:5173/");
    page.comes("http://localhost:5173/");
    const now = performance.now();
    clock.mockImplementation(() => now + 1_500);
    page.close();
    await vi.waitFor(() => expect(w.views[1]?.calls).toContain("load http://localhost:5173/"));
    expect(w.shown.size).toBe(1);
    w.views[1]!.starts("http://localhost:5173/");
    w.views[1]!.comes("http://localhost:5173/");
    w.views[1]!.close();
    await w.state();
    expect([w.views.length, w.shown.size, (await w.state()).loading]).toEqual([2, 0, false]);
  } finally { clock.mockRestore(); }
});

it("asks before it leaves a page that isn't saved, whoever wanted to leave", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), tab = w.tab();
  const stands = () => { page.starts("http://localhost:5173/"); page.comes("http://localhost:5173/"); page.settles(); };
  stands();
  tab.back();
  expect([page.asks(), (await w.state()).holds]).toEqual([false, "page"]);
  tab.goOn(false);
  expect([page.calls.filter(call => call === "back").length, (await w.state()).holds]).toEqual([1, false]);
  tab.back();
  page.asks();
  tab.goOn(true);
  expect([page.asks(), page.calls.filter(call => call === "back").length]).toEqual([true, 3]);
  stands();
  // Its own link: only the page knows where that led.
  expect(page.asks()).toBe(false);
  expect((await w.state()).holds).toBe(false);
  page.report!({ kind: "link", url: "http://localhost:5173/away", back: false, forward: false, active: true });
  await vi.waitFor(async () => expect((await w.state()).holds).toBe("page"));
  tab.goOn(true);
  expect(page.calls.at(-1)).toBe("load http://localhost:5173/away");
  stands();
  page.unsaved = true;
  expect([await tab.closing(), (await w.state()).holds, page.gone]).toEqual([false, "tab", false]);
  tab.goOn(true);
  expect(page.gone).toBe(true);
  expect(await tab.closing()).toBe(true);
});

it("opens a link of that computer from the right-click menu beside its own tab, never on this Mac", async () => {
  const w = world();
  await w.open("http://localhost:5173/");
  w.links[0]!("http://0.0.0.0:6006/docs?code=1");
  w.links[0]!("file:///etc/hosts");
  expect(w.told.filter(([name]) => name === "browser-frame-link")).toEqual([["browser-frame-link", { frameName: at.tab, url: "http://localhost:6006/docs?code=1" }]]);
  // Its tab is closed: nobody waits for it any more.
  w.tabs.close(at.tab);
  w.links[0]!("http://localhost:6006/");
  expect(w.told.filter(([name]) => name === "browser-frame-link")).toHaveLength(1);
});

it("passes on a pop-up, a crash, a sign-in and what it wants of this Mac, and lets a page have nothing by itself", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), tab = w.tab(), { asks, may } = w.opened[0]!.tab, said = (name: string) => w.told.filter(([event]) => event === name).map(([, payload]) => payload);
  page.starts("http://localhost:5173/");
  page.comes("http://localhost:5173/");
  expect([page.popup!({ url: "http://0.0.0.0:6006/" }), page.popup!({ url: "javascript:alert(1)" })]).toEqual([{ action: "deny" }, { action: "deny" }]);
  expect(said("browser-frame-popup")).toEqual([{ frameNames: [at.tab], url: "http://localhost:6006/" }]);
  page.emit("render-process-gone", {}, { reason: "crashed" });
  expect(said("browser-frame-crashed")).toEqual([{ frameName: at.tab }]);
  const signs = () => { const word: string[] = []; page.emit("login", { preventDefault: () => {} }, { url: "http://localhost:5173/admin" }, { isProxy: false }, (...given: string[]) => word.push(...given)); return word; };
  expect([signs(), (await w.state()).signIn]).toEqual([[], "http://localhost:5173"]);
  expect([tab.signIn("http://localhost:3000", "maya", "pw"), tab.signIn("http://localhost:5173", "maya", "pw")]).toEqual([false, true]);
  expect([signs(), signs(), page.calls.at(-1)]).toEqual([["maya", "pw"], [], "reload"]);
  tab.show(place);
  const granted: boolean[] = [], ask = (permission: string, details: object = {}) => asks!(permission, { requestingUrl: "http://localhost:5173/", ...details } as never, yes => { granted.push(yes); });
  expect([ask("fullscreen"), ask("usb"), ask("openExternal"), ask("notifications"), granted]).toEqual([true, false, false, true, [true, false]]);
  expect(said("browser-frame-permission-blocked")).toHaveLength(1);
  const camera = { mediaTypes: ["video"] }, check = { securityOrigin: "http://localhost:5173/", requestingUrl: "http://localhost:5173/", mediaType: "video" } as never;
  expect([ask("media", { ...camera, requestingUrl: "https://other.example/" }), ask("media", { ...camera, securityOrigin: "https://other.example" }), may!("media", "http://localhost:5173", check), ask("media", camera)]).toEqual([false, false, false, true]);
  const [{ id }] = said("browser-frame-permission") as [{ id: string }];
  expect([await w.tabs.answer("another", true, ["camera"]), await w.tabs.answer(id, true, ["camera"]), granted.at(-1), may!("media", "http://localhost:5173", check)]).toEqual([false, true, true, true]);
});

it("trusts a certificate for that port of that computer only", async () => {
  const w = world(), { page } = await w.open("https://localhost:5173/"), tab = w.tab();
  const trusted = (contents: Contents, url: string) => { let yes = false; contents.emit("certificate-error", { preventDefault: () => {} }, url, "ERR", { fingerprint: "a" }, (answer: boolean) => { yes = answer; }); return yes; };
  expect(trusted(page, "https://localhost:5173/")).toBe(false);
  expect(trusted(page, "https://localhost:3000/")).toBe(false);
  expect([tab.trust(), trusted(page, "https://localhost:5173/"), trusted(page, "https://localhost:3000/")]).toEqual([true, true, false]);
  w.tabs.open(owner, { ...at, tab: "b", hostId: "mini", url: "https://localhost:5173/" });
  await vi.waitFor(() => expect(w.views).toHaveLength(2));
  await w.state();
  expect(trusted(w.views[1]!, "https://localhost:5173/")).toBe(false);
});

it("keeps the look the person chose for the tab, and gives a picture and the tools for it", async () => {
  const w = world();
  w.tabs.open(owner, { ...at, url: "http://localhost:5173/" });
  await w.tab().color("dark");
  await vi.waitFor(() => expect(w.views[0]?.calls).toContain("color dark"));
  expect(await w.tab().picture()).toBe("data:picture");
});

it("ends every page with the window or the person, and tells nobody of it", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/");
  w.tab().show(place);
  await w.state();
  const before = w.told.length;
  w.tabs.leave(false);
  await w.state();
  expect([page.gone, w.shown.size, w.tabs.get(at.tab), w.told.length]).toEqual([true, 0, undefined, before]);
});

it("has the files of a page asked for in its tab, before the page asks for anything", async () => {
  const w = world();
  await w.open("http://localhost:5173/");
  expect(w.files).toEqual([["watch", at.tab, "arun", 0]]);
  // Its tab may only be out of sight. The window says when it closed.
  w.tabs.close(at.tab);
  expect(w.files).toHaveLength(1);
});

it("answers a page's open question about a file with no once the person may not see it any more", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/");
  page.starts("http://localhost:5173/");
  page.comes("http://localhost:5173/");
  refuse(w, 5173, "full-terminal-required");
  expect(w.files.at(-1)).toEqual(["no", at.tab]);
  w.files.length = 0;
  w.tabs.forget("arun", "studio");
  expect(w.files).toEqual([["no", at.tab]]);
});

it("counts what the person does to a page from outside it like a click in it, and nothing that the app does", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), tab = w.tab(), sent = () => w.files.splice(0).filter(([what]) => what === "sent").length;
  expect(sent()).toBe(0);
  page.comes("http://localhost:5173/");
  for (const act of [() => tab.back(), () => tab.forward(), () => tab.reload(false), () => tab.reload(true), () => w.tabs.open(owner, { ...at, url: "http://localhost:5173/cart" })]) {
    act();
    expect(sent()).toBe(1);
  }
  page.emit("login", { preventDefault: () => {} }, { url: "http://localhost:5173/admin" }, { isProxy: false }, () => {});
  expect([tab.signIn("http://localhost:3000", "maya", "pw"), sent(), tab.signIn("http://localhost:5173", "maya", "pw"), sent()]).toEqual([false, 0, true, 1]);
  page.calls.length = 0;
  // It loads anew because its computer is back.
  tab.reload(false);
  sent();
  w.files.length = 0;
  tab.renew();
  expect(w.files.splice(0)).toEqual([["renewed", at.tab]]);
  expect([sent(), page.calls.filter(call => call === "reload").length]).toEqual([0, 2]);
  refuse(w, 5173, "paused", 60_000);
  tab.again();
  tab.moved();
  await w.state();
  expect(sent()).toBe(0);
});

it("counts the answer to a page that asks before it is left, only when it is left", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), tab = w.tab();
  page.comes("http://localhost:5173/");
  tab.back();
  page.asks();
  w.files.length = 0;
  tab.goOn(false);
  expect(w.files).toEqual([]);
  tab.back();
  page.asks();
  w.files.length = 0;
  tab.goOn(true);
  expect(w.files).toEqual([["sent", at.tab]]);
});

it("ends the questions of its pages with the window, and says whether the person signed out", async () => {
  const w = world({ tell: () => {} });
  for (const signedOut of [false, true]) {
    await w.open("http://localhost:5173/");
    w.tabs.leave(signedOut);
  }
  await w.open("http://localhost:5173/");
  // The next document of the same window.
  w.tabs.open({ ...owner, document: 2 }, { ...at, url: "http://localhost:5173/" });
  expect(w.files.filter(([what]) => what === "leave")).toEqual([["leave", false], ["leave", true], ["leave", false]]);
});

it("puts the picker into each page once it has loaded, and passes on what that says with whose page it is", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/cart"), picks = () => w.told.filter(([name]) => name === REMOTE_PAGE_PICKER_EVENT).map(([, payload]) => payload), scripts = () => page.calls.filter(call => call === "script").length;
  page.starts("http://localhost:5173/cart");
  page.comes("http://localhost:5173/cart");
  expect(await w.state()).toMatchObject({ loaded: 0 });
  expect(scripts()).toBe(0);
  page.settles();
  expect([(await w.state()).loaded, scripts()]).toEqual([1, 1]);
  page.says!(['{"type":"zeros:picker:ready"}']);
  await vi.waitFor(() => expect(picks()).toEqual([{ tab: at.tab, origin: "http://localhost:5173", keys: true, said: ['{"type":"zeros:picker:ready"}'] }]));
  // A frame in it that loads again leaves what was picked alone.
  page.settles();
  expect([(await w.state()).loaded, scripts()]).toEqual([1, 1]);
  // Asked for a file to save, the page stays, and with it its picker.
  page.starts("http://localhost:5173/big.zip");
  page.settles();
  expect((await w.state()).loaded).toBe(1);
  page.starts("http://localhost:5173/pay");
  page.comes("http://localhost:5173/pay");
  expect((await w.state()).loaded).toBe(0);
  page.settles();
  expect([(await w.state()).loaded, scripts()]).toEqual([2, 2]);
  // Said as it was closed.
  w.tabs.close(at.tab);
  page.says?.(['{"type":"zeros:picker:exited"}']);
  await new Promise(done => setTimeout(done, 40));
  expect(picks()).toHaveLength(1);
});

it("stops waiting for a page that never finishes loading, as this Mac's own tabs do", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/slow"), scripts = () => page.calls.filter(call => call === "script").length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    page.starts("http://localhost:5173/slow");
    page.comes("http://localhost:5173/slow");
    vi.advanceTimersByTime(29_000);
    expect([await w.state(), scripts()]).toMatchObject([{ loading: true, loaded: 0 }, 0]);
    vi.advanceTimersByTime(1_000);
    expect([await w.state(), scripts()]).toMatchObject([{ loading: false, stands: true, loaded: 1 }, 1]);
    // It finishes after all: what was picked in it stays.
    page.settles();
    expect([(await w.state()).loaded, scripts()]).toEqual([1, 1]);
    // Each page has its own time, and one that is gone has none.
    page.starts("http://localhost:5173/");
    page.comes("http://localhost:5173/");
    vi.advanceTimersByTime(20_000);
    page.starts("http://localhost:5173/slow");
    page.comes("http://localhost:5173/slow");
    vi.advanceTimersByTime(20_000);
    expect((await w.state()).loaded).toBe(0);
    page.starts("http://localhost:5173/next");
    vi.advanceTimersByTime(10_000);
    // The next one is asked for meanwhile, and still on its way.
    expect(await w.state()).toMatchObject({ loading: true, arriving: true, loaded: 2 });
    page.misses("http://localhost:5173/next");
    vi.advanceTimersByTime(60_000);
    expect(await w.state()).toMatchObject({ stands: false, loaded: 0 });
  } finally { vi.useRealTimers(); }
});

it("gives a picture of a part of the page and of nothing beside it, however small the page is drawn", async () => {
  const parts: unknown[] = [], w = world({ part: async (_contents, region, fit) => { parts.push([region, fit]); return { ok: true, dataUrl: "data:part" }; } });
  const { page } = await w.open("http://localhost:5173/cart");
  page.comes("http://localhost:5173/cart");
  expect(await w.tab().part({ x: 0, y: 0, width: 10, height: 10 }, false)).toEqual({});
  w.tab().show(place);
  expect(await w.tab().part({ x: 780, y: 10, width: 100, height: 40 }, false)).toEqual({ dataUrl: "data:part", box: { x: 780, y: 10, width: 20, height: 40 } });
  // It floats at half its size. The page's own pixels are the ones it says.
  w.tab().show({ bounds: { x: 0, y: 0, width: 400, height: 250 }, scale: 0.5 });
  expect(await w.tab().part({ x: 100, y: 100, width: 200, height: 1_000 }, true)).toEqual({ dataUrl: "data:part", box: { x: 100, y: 100, width: 200, height: 400 } });
  // Something of the app lies over it: it's the same page.
  w.tab().hide(true);
  expect(await w.tab().part({ x: 0, y: 0, width: 50, height: 50 }, false)).toMatchObject({ dataUrl: "data:part" });
  expect(parts).toEqual([[{ x: 780, y: 10, width: 20, height: 40 }, false], [{ x: 50, y: 50, width: 100, height: 200 }, true], [{ x: 0, y: 0, width: 25, height: 25 }, false]]);
  expect(await w.tab().part({ x: 900, y: 0, width: 50, height: 50 }, false)).toEqual({});
  page.gone = true;
  page.emit("destroyed");
  expect(await w.tab().part({ x: 0, y: 0, width: 50, height: 50 }, false)).toEqual({});
});

it("keeps a page that stands aside in the window, laid out as it was, and gives the app the keyboard", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/");
  const lies = () => w.opened.at(-1)!.bounds.at(-1), bounds = { x: 400, y: 80, width: 800, height: 700 };
  w.tab().show({ bounds, scale: 1 });
  expect(w.window.webContents.focus).not.toHaveBeenCalled();
  expect(await w.tab().show({ bounds, scale: 1, aside: true })).toBe(true);
  // One pixel of it, so that it goes on drawing: a page that is out of the window doesn't.
  expect([lies(), w.shown.size, w.window.webContents.focus.mock.calls.length, page.calls.filter(call => call.startsWith("load")).length]).toEqual([{ x: 1199, y: 799, width: 800, height: 700 }, 1, 1, 1]);
  w.window.emit("resize");
  expect(lies()).toMatchObject({ x: 1199, y: 799 });
  // It fills the window, whatever the app shows in its place.
  page.emit("enter-html-full-screen");
  expect(lies()).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
  page.emit("leave-html-full-screen");
  await w.tab().show({ bounds, scale: 1 });
  expect(lies()).toEqual(bounds);
  w.tab().hide(true);
  expect(w.shown.size).toBe(0);
});

it("cuts what is sent from the picture the person saw, on which nothing is marked", async () => {
  let page = "ABCDEFGHIJKL";
  const cuts: unknown[] = [], w = world({ stills: { take: async () => looks(page), pack: image => bytes(letters(image)), cut: (image, region, fit) => { cuts.push([letters(image), region, fit]); return { ok: true, dataUrl: "data:cut" }; } } });
  const { page: there } = await w.open("http://localhost:5173/cart");
  const bounds = { x: 0, y: 0, width: 800, height: 600 }, scroll = { x: 0, y: 40 }, marks = [{ box: { x: 1, y: 2, width: 20, height: 20 }, look: {}, text: "1" }];
  there.starts("http://localhost:5173/cart");
  there.comes("http://localhost:5173/cart");
  there.settles();
  await w.tab().show({ bounds, scale: 1 });
  // The page itself is in sight, and goes on showing them.
  expect(await w.tab().still()).toEqual({ number: 1, picture: bytes("ABCDEFGHIJKL"), scroll });
  await w.tab().show({ bounds, scale: 1, aside: true });
  expect(await w.tab().still(1)).toEqual({ number: 2, marks, scroll });
  page = "ABCDEFxHIJKL";
  expect(await w.tab().still(2)).toEqual({ number: 3, picture: bytes("ABCDEFxHIJKL"), marks, scroll });
  expect(there.stands).toEqual([1, "kept 1", -2, "kept 2", -3, "kept 3"]);
  page = "nothing here";
  // The person still sees the one before.
  expect(await w.tab().part({ x: 400, y: 200, width: 100, height: 50 }, true, 2)).toEqual({ dataUrl: "data:cut", box: { x: 400, y: 200, width: 100, height: 50 } });
  expect(cuts).toEqual([["ABCDEFGHIJKL", { x: 800, y: 400, width: 200, height: 100 }, true]]);
  // Three of them are kept. Once the page is out of sight it's only the last, for a note that stays open.
  await w.tab().still();
  await w.tab().still();
  const has = async (still: number) => "dataUrl" in await w.tab().part({ x: 0, y: 0, width: 10, height: 10 }, true, still);
  expect([await has(2), await has(3), await has(5)]).toEqual([false, true, true]);
  w.tab().hide(true);
  expect(await has(3)).toBe(true);
  w.tab().hide(false);
  expect([await has(4), await has(5)]).toEqual([false, true]);
  // Its marks are back before it is.
  let laid = false;
  there.stood = () => { expect(w.opened.at(-1)!.bounds.at(-1)).not.toEqual(bounds); laid = true; return "[]"; };
  expect(await w.tab().show({ bounds, scale: 1 })).toBe(true);
  expect([laid, there.stands.at(-1), w.opened.at(-1)!.bounds.at(-1)]).toEqual([true, 0, bounds]);
  // Asked for once.
  await w.tab().show({ bounds, scale: 1 });
  expect(there.stands.filter(still => still === 0)).toHaveLength(1);
  w.tabs.close(at.tab);
});

it("has no picture for certain without a word of the picker, and none that belongs to another place", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), bounds = { x: 0, y: 0, width: 800, height: 600 };
  page.starts("http://localhost:5173/");
  page.comes("http://localhost:5173/");
  page.settles();
  await w.tab().show({ bounds, scale: 1 });
  page.stood = null;
  // Its own look is enough while it is in sight.
  expect(await w.tab().still()).toEqual({ number: 1, picture: bytes("page........"), scroll: undefined });
  await w.tab().show({ bounds, scale: 1, aside: true });
  expect(await w.tab().still(1)).toBeNull();
  const answers: Array<(said: string) => void> = [];
  page.executeJavaScriptInIsolatedWorld = () => new Promise(done => { answers.push(done as (said: string) => void); });
  const picture = w.tab().still(1), back = w.tab().show({ bounds, scale: 1 });
  for (const answer of answers) answer('[{"x":0,"y":0},[]]');
  expect([await picture, await back]).toEqual([null, true]);
});

it("puts a page aside only once the button is up that went down in it, and not when it was laid anew by then", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), bounds = { x: 400, y: 80, width: 800, height: 600 };
  const lies = () => w.opened.at(-1)!.bounds.at(-1) as typeof bounds, mouse = (type: string, more: object = {}) => page.emit("before-mouse-event", {}, { type, button: "left", ...more });
  let went: boolean | null = null;
  page.starts("http://localhost:5173/");
  page.comes("http://localhost:5173/");
  page.settles();
  w.tab().inject();
  const aside = () => { went = null; void w.tab().show({ bounds, scale: 1, aside: true }).then(done => { went = done; }); return settle(); }, settle = (ms = 20) => new Promise(done => setTimeout(done, ms));
  w.tab().show({ bounds, scale: 1 });
  mouse("mouseDown");
  await aside();
  // A move says which button is down, and nothing else.
  mouse("mouseMove");
  mouse("mouseUp", { button: "right" });
  await settle(300);
  expect([went, lies()]).toEqual([null, bounds]);
  mouse("mouseUp");
  // The page is told of it only after this.
  await settle();
  expect([went, lies()]).toEqual([null, bounds]);
  await vi.waitFor(() => expect([went, lies().x]).toEqual([true, 1_199]));
  await w.tab().show({ bounds, scale: 1 });
  mouse("mouseDown");
  await aside();
  w.tab().show({ bounds, scale: 1 });
  // Let go where the page didn't hear of it.
  mouse("mouseMove", { button: "none" });
  await vi.waitFor(() => expect([went, lies()]).toEqual([false, bounds]));
  // Another button never keeps it.
  mouse("mouseDown", { button: "right" });
  void aside();
  await vi.waitFor(() => expect(went).toBe(true));
});

it("puts no picker where no page is, and has no picture of one that goes while it's drawn", async () => {
  const w = world(), { page } = await w.open("http://localhost:5173/"), scripts = () => page.calls.filter(call => call === "script").length;
  page.starts("http://localhost:5173/");
  page.url = "http://localhost:5173/";
  w.tab().inject();
  expect(scripts()).toBe(0);
  page.comes("http://localhost:5173/");
  page.settles();
  w.tab().inject();
  w.tab().show(place);
  expect([scripts(), (await w.tab().still())?.picture]).toEqual([2, bytes("page........")]);
  const picture = w.tab().still();
  page.gone = true;
  page.emit("destroyed");
  expect(await picture).toBeNull();
});
