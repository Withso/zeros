import { EventEmitter } from "node:events";
import { networkInterfaces } from "node:os";
import { beforeEach, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ frames: new Map<number, unknown>() }));
vi.mock("electron", () => ({ webFrameMain: { fromId: (_process: number, id: number) => electron.frames.get(id) } }));
const networks = vi.hoisted(() => ({ networkInterfaces: null as unknown as typeof networkInterfaces }));
vi.mock("node:os", async original => { const os = await original<typeof import("node:os")>(); networks.networkInterfaces = os.networkInterfaces; return { ...os, networkInterfaces: () => networks.networkInterfaces() }; });

import { cameFromHere, keepFramesAway } from "../elsewhere-frames";
import { installIframeHeaderStripping } from "../iframe-headers";
import { leadsHere } from "../this-computer";

/** What the names here lead to. */
const NAMES: Record<string, string[]> = { "hosts.example": ["127.0.0.1"], "lvh.example": ["::1", "127.0.0.1"], "mac.example": ["192.168.1.7"], "mac6.example": ["fe80::7"], "shop.example": ["93.184.215.14"], "nas.example": ["192.168.1.4"] };
let proxy = "DIRECT", asked: string[] = [];
const session = {
  resolveProxy: async () => proxy,
  resolveHost: async (name: string) => { asked.push(name); if (!NAMES[name]) throw new Error("no such name"); return { endpoints: NAMES[name].map(address => ({ address, family: address.includes(":") ? "ipv6" : "ipv4" })) }; },
};
beforeEach(() => {
  proxy = "DIRECT"; asked = []; electron.frames.clear();
  vi.spyOn(networks, "networkInterfaces").mockReturnValue({ en0: [{ address: "192.168.1.7", family: "IPv4" }, { address: "fe80::7%en0", family: "IPv6" }] } as never);
});

const HERE = ["127.0.0.1", "127.8.8.8", "::1", "0.0.0.0", "::", "::ffff:127.0.0.1", "192.168.1.7", "::ffff:192.168.1.7", "fe80::7", "fe80::7%en0"];
const AWAY = ["93.184.215.14", "192.168.1.4", "10.0.0.7", "2606:4700::7", "fe80::8"];

it("goes by the address that was reached, not by the name", async () => {
  for (const address of HERE) expect(await leadsHere(session as never, "http://any.example/", address), address).toBe(true);
  for (const address of AWAY) expect(await leadsHere(session as never, "http://any.example/", address), address).toBe(false);
  // Its own address, written out: nothing to look up.
  expect(await leadsHere(session as never, "http://192.168.1.7:3000/")).toBe(true);
  expect(await leadsHere(session as never, "http://[fe80::7]:3000/")).toBe(true);
  expect(await leadsHere(session as never, "http://192.168.1.4/")).toBe(false);
  expect(asked).toEqual([]);
});

it("looks the name up when no address was named", async () => {
  for (const name of ["hosts", "lvh", "mac", "mac6"]) expect(await leadsHere(session as never, `https://${name}.example/x?code=1`), name).toBe(true);
  for (const name of ["shop", "nas", "unknown"]) expect(await leadsHere(session as never, `https://${name}.example/`), name).toBe(false);
  expect(await leadsHere(session as never, "about:blank")).toBe(false);
});

it("doesn't take a proxy on this Mac for the page behind it", async () => {
  proxy = "PROXY 127.0.0.1:8888";
  expect(await leadsHere(session as never, "http://shop.example/", "127.0.0.1")).toBe(false);
  expect(await leadsHere(session as never, "http://hosts.example/", "127.0.0.1")).toBe(true);
  // One somewhere else looks names up itself: its this computer isn't this Mac. But the Mac's own address is.
  asked = [];
  expect(await leadsHere(session as never, "http://hosts.example/", "10.0.0.7")).toBe(false);
  expect(asked).toEqual([]);
  expect(await leadsHere(session as never, "http://192.168.1.7:3000/", "10.0.0.7")).toBe(true);
});

it("waits for no name longer than five seconds", async () => {
  vi.useFakeTimers();
  const answer = leadsHere({ ...session, resolveHost: () => new Promise(() => {}) } as never, "http://slow.example/");
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(answer).resolves.toBe(false);
  vi.useRealTimers();
});

let ids = 0;
/** A window whose frames may or may not show this Mac's pages, with the listener its session has. */
function page(elsewhere = true) {
  const refused = vi.fn(), contents = Object.assign(new EventEmitter(), { id: ++ids, session, loadURL: vi.fn(async () => {}) });
  const top = { frameTreeNodeId: ++ids, parent: null, url: "", isDestroyed: () => false, executeJavaScript: vi.fn(async () => {}) };
  const child = { ...top, frameTreeNodeId: ++ids, parent: top, executeJavaScript: vi.fn(async () => {}) };
  for (const frame of [top, child]) electron.frames.set(frame.frameTreeNodeId, frame);
  keepFramesAway(contents as never, () => elsewhere ? refused : null);
  const listen = vi.fn();
  installIframeHeaderStripping({ webRequest: { onBeforeSendHeaders: vi.fn(), onHeadersReceived: listen } } as never, undefined, cameFromHere);
  const answers = async (url: string, ip: string | undefined, resourceType = "subFrame", frame: object | null = child) => {
    const callback = vi.fn();
    listen.mock.calls[0]![1]({ url, ip, resourceType, frame, webContentsId: contents.id, statusLine: "HTTP/1.1 200 OK", responseHeaders: { "X-Frame-Options": ["DENY"], Server: ["dev"] } }, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
    return callback.mock.calls[0]![0] as { statusLine?: string; responseHeaders?: Record<string, string[]> };
  };
  const shows = async (url: string, frame = child) => {
    frame.url = url;
    contents.emit("did-frame-navigate", {}, url, 200, "OK", !frame.parent, 1, frame.frameTreeNodeId);
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  return { answers, shows, refused, contents, top, child };
}
const STAYS = { statusLine: "HTTP/1.1 204 No Content", responseHeaders: {} };

it("answers a page from this Mac with nothing, so the frame stays where it is", async () => {
  const { answers, refused } = page();
  expect(await answers("http://hosts.example/?code=1", "127.0.0.1")).toEqual(STAYS);
  expect(await answers("http://mac.example/", "192.168.1.7", "mainFrame")).toEqual(STAYS);
  // From the cache no address is named.
  expect(await answers("http://hosts.example/", undefined)).toEqual(STAYS);
  expect(refused).toHaveBeenCalledTimes(3);
  // A page from anywhere else goes on as before, without what forbids to frame it.
  expect(await answers("http://shop.example/", "93.184.215.14")).toEqual({ cancel: false, responseHeaders: { Server: ["dev"] } });
  expect(refused).toHaveBeenCalledTimes(3);
});

it("leaves what a page asks for itself as it is, and every page of a workspace here", async () => {
  const { answers, refused } = page();
  for (const kind of ["xhr", "script", "image"]) expect(await answers("http://hosts.example/", "127.0.0.1", kind)).toEqual({ cancel: false });
  const local = page(false);
  expect(await local.answers("http://hosts.example/", "127.0.0.1")).toEqual({ cancel: false, responseHeaders: { Server: ["dev"] } });
  await local.shows("http://hosts.example/");
  expect([refused, local.refused, local.child.executeJavaScript].map(call => call.mock.calls.length)).toEqual([0, 0, 0]);
  expect(asked).toEqual([]);
});

it("empties a frame whose page was kept on this Mac and answered without a request", async () => {
  const { shows, answers, refused, child, top, contents } = page();
  await shows("https://hosts.example/kept");
  expect(child.executeJavaScript).toHaveBeenCalledExactlyOnceWith("location.replace('about:blank')");
  await shows("https://mac.example/kept", top as never);
  expect(contents.loadURL).toHaveBeenCalledExactlyOnceWith("about:blank");
  expect(refused).toHaveBeenCalledTimes(2);
  // A page whose answer was judged already, and one of a public site.
  asked = [];
  await answers("https://shop.example/", "93.184.215.14");
  await shows("https://shop.example/");
  expect(asked).toEqual([]);
  await shows("https://shop.example/kept");
  expect(asked).toEqual(["shop.example"]);
  expect(child.executeJavaScript).toHaveBeenCalledTimes(1);
});
