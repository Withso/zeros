import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { browserFrameName } from "../../src/renderer/features/browser/browser-frame-name";

const said = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>);
const outside = vi.hoisted(() => [] as string[]);
vi.mock("electron", () => ({ shell: { openExternal: async (url: string) => { outside.push(url); } }, webFrameMain: { fromId: () => null }, nativeImage: {}, screen: {} }));
vi.mock("../ipc/router", () => ({ setCommand: () => {} }));
vi.mock("../ipc/events", () => ({ emitEvent: (name: string, payload: Record<string, unknown>) => said.push([name, payload]) }));
vi.mock("../iframe-favicon", () => ({ declaredIframeFaviconUrls: async () => [], iframeFaviconNavigationDisposition: () => "keep", resolveIframeFaviconDataUrl: async () => null }));

import { previewFrameAuthorizations } from "../preview-frame-authorizations";
import { cameFromHere } from "../elsewhere-frames";
import { openLinkElsewhere, registerIframePickerCommands } from "../ipc/iframe-picker";

const REMOTE = "remote://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002";
const AWAY = browserFrameName("tab-1", REMOTE), HERE = browserFrameName("tab-1", "/Users/dev/web");
beforeEach(() => { said.length = outside.length = 0; });

let frames = 0, windows = 0;
/** The app's window with one tab in it, driven as Electron drives it: a stopped step is followed by nothing. */
function tab(name: string, url = "") {
  const contents = new EventEmitter(), mainFrame = { parent: null, framesInSubtree: [] as unknown[] };
  const frame = (called: string, at: string, parent: object) => ({ name: called, url: at, parent, frameTreeNodeId: ++frames, isDestroyed: () => false, executeJavaScript: async () => "Shop" });
  const own = frame(name, url, mainFrame), inside = frame("", "", own);
  mainFrame.framesInSubtree = [mainFrame, own, inside];
  registerIframePickerCommands({ mainWindow: Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: Object.assign(contents, { id: ++windows, mainFrame, session: { resolveProxy: async () => "DIRECT", resolveHost: async (name: string) => ({ endpoints: [{ address: name === "sneaky.example" ? "127.0.0.1" : "93.184.216.34" }] }) } }) }) as never });
  const step = (kind: string, to: string, at = own) => {
    const event = { url: to, frame: at, isSameDocument: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    contents.emit(kind, event);
    if (kind === "will-redirect" && !event.defaultPrevented) contents.emit("did-redirect-navigation", event);
    return event.defaultPrevented;
  };
  const answered = (to: string, ip: string, at = own) => cameFromHere({ url: to, ip, frame: at, webContentsId: windows, resourceType: "subFrame" } as never);
  return { own, inside, answered, goes: (to: string, at = own) => step("will-frame-navigate", to, at), redirects: (to: string, at = own) => step("will-redirect", to, at) };
}
const told = () => said.filter(([name]) => name === "browser-frame-elsewhere").map(([, payload]) => payload);
const shown = () => said.filter(([name]) => name === "browser-frame-navigated").map(([, payload]) => payload);
const LOOPBACK = ["http://localhost:3000/", "https://localhost/x", "http://app.localhost:3000/", "http://127.0.0.1:3000/", "http://127.9.9.9/", "http://0.0.0.0:3000/", "http://[::1]:3000/", "http://[::]:3000/", "http://[::ffff:127.0.0.1]:3000/"];

it("names a tab's frame by where its workspace runs", () => {
  expect([AWAY, HERE, browserFrameName("a", undefined)]).toEqual(["zeros-browser-elsewhere:tab-1", "zeros-browser-tab-1", "zeros-browser-a"]);
  expect(browserFrameName("a", "cloud://organization/workspace")).toBe("zeros-browser-elsewhere:a");
});

it.each(LOOPBACK)("keeps a public page of a workspace elsewhere from leading to %s here", url => {
  const { goes, redirects, inside } = tab(AWAY, "https://shop.example/");
  expect([goes(url), redirects(url), goes(url, inside), redirects(url, inside)]).toEqual([true, true, true, true]);
  // Said for the tab itself, not for a frame somewhere in its page. And no address in it.
  expect(told()).toEqual([{ frameName: AWAY }, { frameName: AWAY }]);
});

it("leaves everything as it is for Local, and for a public page anywhere", () => {
  const local = tab(HERE, "https://shop.example/");
  for (const url of LOOPBACK) expect([local.goes(url), local.redirects(url), local.goes(url, local.inside)]).toEqual([false, false, false]);
  const away = tab(AWAY);
  for (const url of ["https://shop.example/", "http://192.168.1.4/", "https://localhost.example/"]) expect([away.goes(url), away.redirects(url)]).toEqual([false, false]);
  expect(told()).toEqual([]);
});

it("opens a link from a page's menu in the person's own browser, unless it leads to this Mac from a workspace elsewhere", async () => {
  const away = tab(AWAY, "https://shop.example/"), settle = () => new Promise(done => setImmediate(done));
  for (const url of [...LOOPBACK, "http://sneaky.example/"]) for (const frame of [away.own, away.inside]) expect(openLinkElsewhere(frame as never, url)).toBe(true);
  await vi.waitFor(() => expect(told()).toHaveLength(2 * LOOPBACK.length + 2));
  expect(told().every(({ frameName }) => frameName === AWAY)).toBe(true);
  expect(outside).toEqual([]);
  expect(openLinkElsewhere(away.own as never, "https://docs.example/")).toBe(true);
  await vi.waitFor(() => expect(outside).toEqual(["https://docs.example/"]));
  const local = tab(HERE, "https://shop.example/");
  for (const url of LOOPBACK) expect(openLinkElsewhere(local.own as never, url)).toBe(false);
  await settle();
  expect(outside).toHaveLength(1);
});

it("goes by the name the frame was made with, whatever its page calls itself later", () => {
  const { own, goes } = tab(AWAY);
  goes("https://shop.example/");
  own.name = HERE;
  expect(goes("http://localhost:3000/")).toBe(true);
});

it("lets the tab rest where it is, since nothing more is heard of what was stopped", async () => {
  // A redirect of what the address bar asked for: back to the page before.
  const first = tab(AWAY, "https://before.example/");
  first.goes("https://shop.example/to");
  first.redirects("http://localhost:3000/");
  expect(shown().slice(0, 2)).toMatchObject([
    { frameName: AWAY, url: "https://shop.example/to", loading: true },
    { frameName: AWAY, url: "https://before.example/", title: "", loading: false, cancelled: true, cancelledUrl: "https://shop.example/to" },
  ]);
  // A page that is there and only still loading its pictures: it stays, and is done.
  said.length = 0;
  const second = tab(AWAY, "https://before.example/");
  second.goes("https://shop.example/");
  second.own.url = "https://shop.example/";
  second.goes("http://localhost:3000/");
  await vi.waitFor(() => expect(shown().at(-1)).toMatchObject({ url: "https://shop.example/", loading: false }));
  expect(shown().some(payload => payload.cancelled)).toBe(false);
});

it("keeps a page from this Mac away whatever its name is, and lets the tab rest where it was", async () => {
  const { goes, answered, inside } = tab(AWAY, "https://before.example/");
  goes("http://this-mac.example:3000/");
  expect(await answered("http://this-mac.example:3000/", "127.0.0.1")).toBe(true);
  expect(told()).toEqual([{ frameName: AWAY }]);
  expect(shown().slice(0, 2)).toMatchObject([{ loading: true }, { url: "https://before.example/", loading: false, cancelled: true, cancelledUrl: "http://this-mac.example:3000/" }]);
  // Inside its page: kept away as well, and nothing is said.
  expect(await answered("http://this-mac.example:3000/", "127.0.0.1", inside)).toBe(true);
  expect(told()).toHaveLength(1);
  expect(await answered("https://shop.example/", "93.184.215.14")).toBe(false);
  expect(tab(HERE).answered("http://this-mac.example:3000/", "127.0.0.1")).toBeNull();
});

it("lets a preview through that Zeros gave this very tab", () => {
  const { goes } = tab(AWAY), url = "https://preview.localhost:8443/";
  expect(goes(url)).toBe(true);
  previewFrameAuthorizations.authorize({ frameName: AWAY, origin: "https://preview.localhost:8443" }, Date.now(), null);
  expect(goes(url)).toBe(false);
  previewFrameAuthorizations.clear();
});
