import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FramePermissionAsks,
  FrameSitePermissions,
  classifyFramePermission,
  type FrameMediaKind,
  type FrameMediaSystemAccess,
} from "../browser/frame-permissions";

const ORIGIN = "http://localhost:5173";
const TAB = "zeros-browser-tab-1";

function setup(options: {
  system?: Partial<Record<FrameMediaKind, "granted" | "denied" | "not-determined">>;
  ask?: (kind: FrameMediaKind) => Promise<boolean>;
} = {}) {
  const sites = new FrameSitePermissions();
  const onAsk = vi.fn();
  const onSettled = vi.fn();
  const onBlocked = vi.fn();
  const system: FrameMediaSystemAccess = {
    status: (kind) => options.system?.[kind] ?? "granted",
    ask: options.ask ?? (async () => true),
  };
  let now = 1_000_000;
  const asks = new FramePermissionAsks({
    sites,
    system,
    onAsk,
    onSettled,
    onBlocked,
    timeoutMs: 60_000,
    now: () => now,
  });
  return {
    sites,
    asks,
    onAsk,
    onSettled,
    onBlocked,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("classifyFramePermission", () => {
  it("names camera and microphone from Chromium's media types", () => {
    expect(classifyFramePermission("media", ["video"])).toEqual({ kind: "media", kinds: ["camera"] });
    expect(classifyFramePermission("media", ["audio", "video"])).toEqual({
      kind: "media",
      kinds: ["camera", "microphone"],
    });
  });

  it("blocks location and notifications, and ignores everything else", () => {
    expect(classifyFramePermission("geolocation", undefined)).toEqual({ kind: "blocked", blocked: "location" });
    expect(classifyFramePermission("geolocation-approximate", undefined)).toEqual({
      kind: "blocked",
      blocked: "location",
    });
    expect(classifyFramePermission("notifications", undefined)).toEqual({
      kind: "blocked",
      blocked: "notifications",
    });
    for (const permission of ["display-capture", "clipboard-read", "midi", "openExternal"]) {
      expect(classifyFramePermission(permission, ["video"])).toBeNull();
    }
    expect(classifyFramePermission("media", [])).toBeNull();
    expect(classifyFramePermission("media", ["video", "screen"])).toBeNull();
  });
});

describe("FramePermissionAsks", () => {
  it("holds the page's request until Allow, then remembers the site", async () => {
    const { asks, onAsk, onSettled } = setup();
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback });
    expect(callback).not.toHaveBeenCalled();
    const ask = onAsk.mock.calls[0]![0];
    expect(ask).toMatchObject({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB] });

    await expect(asks.answer(ask.id, true, ["camera"])).resolves.toBe(true);
    expect(callback).toHaveBeenCalledExactlyOnceWith(true);
    expect(onSettled).toHaveBeenCalledWith(ask.id);
    expect(asks.allows(ORIGIN, "camera")).toBe(true);
    expect(asks.allows(ORIGIN, "microphone")).toBe(false);

    const again = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: again });
    expect(again).toHaveBeenCalledWith(true);
    expect(onAsk).toHaveBeenCalledTimes(1);
  });

  it("shows one card per site however often the page asks, and updates what it names", async () => {
    const { asks, onAsk } = setup();
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: first });
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: second });
    expect(onAsk).toHaveBeenCalledTimes(1);
    asks.request({ origin: ORIGIN, kinds: ["microphone"], frameNames: [TAB], callback: third });
    expect(onAsk).toHaveBeenCalledTimes(2);
    const ask = onAsk.mock.calls[1]![0];
    expect(ask.kinds).toEqual(["camera", "microphone"]);
    expect(ask.id).toBe(onAsk.mock.calls[0]![0].id);

    await asks.answer(ask.id, true, ["camera", "microphone"]);
    expect([first, second, third].map((cb) => cb.mock.calls)).toEqual([[[true]], [[true]], [[true]]]);
  });

  it("grants only what the card showed when the page added a device meanwhile", async () => {
    const { asks, onAsk } = setup();
    const camera = vi.fn();
    const microphone = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: camera });
    const id = onAsk.mock.calls[0]![0].id;
    asks.request({ origin: ORIGIN, kinds: ["microphone"], frameNames: [TAB], callback: microphone });
    await asks.answer(id, true, ["camera"]);
    expect(camera).toHaveBeenCalledWith(true);
    expect(microphone).toHaveBeenCalledWith(false);
    expect(asks.allows(ORIGIN, "microphone")).toBe(false);
  });

  it("denies until the site's page loads again", async () => {
    const { asks, onAsk } = setup();
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback });
    await asks.answer(onAsk.mock.calls[0]![0].id, false, ["camera"]);
    expect(callback).toHaveBeenCalledWith(false);

    const spam = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: spam });
    expect(spam).toHaveBeenCalledWith(false);
    expect(onAsk).toHaveBeenCalledTimes(1);

    asks.pageLoaded(ORIGIN);
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: vi.fn() });
    expect(onAsk).toHaveBeenCalledTimes(2);
  });

  it("denies on timeout without leaking the callback", () => {
    const { asks, onAsk, onSettled } = setup();
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback });
    vi.advanceTimersByTime(60_000);
    expect(callback).toHaveBeenCalledExactlyOnceWith(false);
    expect(onSettled).toHaveBeenCalledWith(onAsk.mock.calls[0]![0].id);
    expect(asks.pendingCount).toBe(0);
  });

  it("denies when no tab shows the site any more, and follows tabs that still do", () => {
    const { asks, onAsk } = setup();
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB, "zeros-browser-tab-2"], callback });
    asks.framesChanged(() => ["zeros-browser-tab-2"]);
    expect(onAsk).toHaveBeenLastCalledWith(expect.objectContaining({ frameNames: ["zeros-browser-tab-2"] }));
    expect(callback).not.toHaveBeenCalled();
    asks.framesChanged(() => []);
    expect(callback).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("denies everything waiting when the window closes", () => {
    const { asks } = setup();
    const callbacks = [vi.fn(), vi.fn()];
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: callbacks[0]! });
    asks.request({ origin: "https://example.com", kinds: ["microphone"], frameNames: [TAB], callback: callbacks[1]! });
    asks.dispose();
    for (const callback of callbacks) expect(callback).toHaveBeenCalledExactlyOnceWith(false);
    vi.advanceTimersByTime(120_000);
    for (const callback of callbacks) expect(callback).toHaveBeenCalledTimes(1);
  });

  it("limits a page that reloads to ask again", async () => {
    const { asks, onAsk } = setup();
    for (let index = 0; index < 5; index += 1) {
      asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: vi.fn() });
      const id = onAsk.mock.calls.at(-1)![0].id;
      await asks.answer(id, false, ["camera"]);
      asks.pageLoaded(ORIGIN);
    }
    const sixth = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: sixth });
    expect(sixth).toHaveBeenCalledWith(false);
    expect(onAsk).toHaveBeenCalledTimes(5);
  });

  it("caps callbacks held for one site", () => {
    const { asks } = setup();
    const callbacks = Array.from({ length: 10 }, () => vi.fn());
    for (const callback of callbacks) {
      asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback });
    }
    expect(callbacks.slice(8).every((callback) => callback.mock.calls[0]?.[0] === false)).toBe(true);
    expect(callbacks.slice(0, 8).every((callback) => callback.mock.calls.length === 0)).toBe(true);
  });

  it("says where to turn it on when macOS denied Zeros, instead of asking", () => {
    const { asks, onAsk, onBlocked } = setup({ system: { camera: "denied" } });
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera", "microphone"], frameNames: [TAB], callback });
    expect(callback).toHaveBeenCalledWith(false);
    expect(onAsk).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledWith({
      origin: ORIGIN,
      kinds: ["camera"],
      reason: "system",
      frameNames: [TAB],
    });
    expect(asks.allows(ORIGIN, "camera")).toBe(false);
  });

  it("asks macOS after Allow and denies when the person refuses there", async () => {
    const ask = vi.fn(async () => false);
    const { asks, onAsk, onBlocked, sites } = setup({ system: { microphone: "not-determined" }, ask });
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["microphone"], frameNames: [TAB], callback });
    await asks.answer(onAsk.mock.calls[0]![0].id, true, ["microphone"]);
    expect(ask).toHaveBeenCalledWith("microphone");
    expect(callback).toHaveBeenCalledWith(false);
    expect(sites.allows(ORIGIN, ["microphone"])).toBe(false);
    expect(onBlocked).toHaveBeenCalledWith(expect.objectContaining({ reason: "system", kinds: ["microphone"] }));
  });

  it("refuses unknown or repeated answers and malformed kinds", async () => {
    const { asks, onAsk } = setup();
    const callback = vi.fn();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback });
    const id = onAsk.mock.calls[0]![0].id;
    await expect(asks.answer("frame-permission-other", true, ["camera"])).resolves.toBe(false);
    await expect(asks.answer(id, true, ["camera", "location"])).resolves.toBe(false);
    await expect(asks.answer(id, "yes", ["camera"])).resolves.toBe(false);
    expect(callback).not.toHaveBeenCalled();
    await expect(asks.answer(id, true, ["camera"])).resolves.toBe(true);
    await expect(asks.answer(id, false, ["camera"])).resolves.toBe(false);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("says a location or notification block at most once a minute per site", () => {
    const { asks, onBlocked, advance } = setup();
    const event = { origin: ORIGIN, kinds: ["location" as const], reason: "page" as const, frameNames: [TAB] };
    asks.blocked(event);
    asks.blocked(event);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    advance(60_000);
    asks.blocked(event);
    expect(onBlocked).toHaveBeenCalledTimes(2);
  });

  it("forgets every answer when the person clears cookies or cache", async () => {
    const { asks, onAsk, sites } = setup();
    asks.request({ origin: ORIGIN, kinds: ["camera"], frameNames: [TAB], callback: vi.fn() });
    await asks.answer(onAsk.mock.calls[0]![0].id, true, ["camera"]);
    sites.clear();
    expect(asks.allows(ORIGIN, "camera")).toBe(false);
  });
});
