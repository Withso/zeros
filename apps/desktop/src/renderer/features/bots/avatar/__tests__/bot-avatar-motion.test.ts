// @vitest-environment jsdom
// The scheduler with a fake 2D canvas: portraits are still unless waking,
// working, idle or in the gallery; reduced motion and hidden documents stop
// the loop, and still portraits do no per-frame work.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const paint = vi.hoisted(() => ({ calls: [] as { size: number; scan: number | null; eye: string; t: number }[], cost: 0, clock: 0 }));

vi.mock("../avatar-paint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-paint")>();
  return {
    ...actual,
    canvas2dSupported: () => true,
    paintAvatar: (_ctx: unknown, size: number, _look: unknown, opts: { pose: { scan: number | null; eye: string }; t: number }) => {
      paint.calls.push({ size, scan: opts.pose.scan, eye: opts.pose.eye, t: opts.t });
      paint.clock += paint.cost;
    },
  };
});
vi.mock("../avatar-assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-assets")>();
  return { ...actual, avatarAssetsReady: () => true };
});

import { BotAvatar } from "../bot-avatar";
import { avatarRuntimeSnapshot, type AvatarMotion } from "../avatar-runtime";
import { AVATAR_COLORS, normalizeAvatar, type BotAvatarConfig } from "../avatar-config";

const scout: BotAvatarConfig = normalizeAvatar({ type: "clover", blush: false });
const gearbox: BotAvatarConfig = normalizeAvatar({ type: "cog", color: AVATAR_COLORS[6] });

let frames: FrameRequestCallback[] = [];
let reduced = false;
let host: HTMLDivElement;
let root: Root;

function runFrame(now = 1000): void {
  const pending = frames;
  frames = [];
  for (const callback of pending) callback(now);
}
async function render(element: ReturnType<typeof createElement>) {
  await act(async () => root.render(element));
}
// Portraits are cached across tests by size, so each test draws its own size.
let size = 20;
const avatar = (motion?: AvatarMotion, extra: Record<string, unknown> = {}) =>
  createElement(BotAvatar, { avatar: scout, size, motion, ...extra });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = [];
  reduced = false;
  paint.calls = [];
  paint.cost = 0;
  paint.clock = 0;
  size += 1;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion") ? reduced : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  const fakeContext = { setTransform: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeContext as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  // Let the scheduler settle so the next test starts without a pending frame.
  runFrame();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("BotAvatar motion", () => {
  it("is still by default: one paint and no further frames", async () => {
    await render(avatar());
    expect(avatarRuntimeSnapshot()).toMatchObject({ mounted: 1, moving: 0, queued: 1, frameRequested: true });
    runFrame();
    expect(paint.calls).toHaveLength(1);
    expect(avatarRuntimeSnapshot()).toMatchObject({ moving: 0, queued: 0 });
    expect(frames).toHaveLength(0);
  });

  it("keeps a sidebar of still avatars free of per-frame work", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => createElement(BotAvatar, { key: i, avatar: i % 2 ? scout : gearbox, size, motion: (["still", "sleeping", "failed"] as const)[i % 3] }));
    await render(createElement("div", null, rows));
    runFrame();
    expect(frames).toHaveLength(0);
    expect(avatarRuntimeSnapshot()).toMatchObject({ mounted: 20, moving: 0, queued: 0 });
    // Equal avatars share one cached portrait per pose, so most paints are copies.
    expect(paint.calls.length).toBeLessThanOrEqual(6);
  });

  it.each(["waking", "working", "idle"] as const)("animates while %s", async (motion) => {
    await render(avatar(motion));
    expect(avatarRuntimeSnapshot().moving).toBe(1);
    runFrame(1000);
    runFrame(1016);
    runFrame(1032);
    expect(paint.calls).toHaveLength(3);
    expect(new Set(paint.calls.map((call) => call.t)).size).toBe(3);
    expect(frames).toHaveLength(1);
    if (motion === "working") expect(paint.calls.at(-1)!.scan).not.toBeNull();
  });

  it.each(["still", "sleeping", "failed"] as const)("%s is a still pose", async (motion) => {
    await render(avatar(motion));
    runFrame();
    runFrame();
    expect(avatarRuntimeSnapshot().moving).toBe(0);
    expect(paint.calls).toHaveLength(1);
  });

  it("reduced motion draws the idle preview still", async () => {
    reduced = true;
    await render(avatar("idle"));
    runFrame();
    runFrame();
    expect(avatarRuntimeSnapshot().moving).toBe(0);
    expect(paint.calls).toHaveLength(1);
    expect(frames).toHaveLength(0);
  });

  it("pauses the idle loop while the document is hidden", async () => {
    await render(avatar("idle"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    runFrame();
    expect(paint.calls).toHaveLength(0);
    expect(frames).toHaveLength(0);
  });

  it("reduced motion draws busy Bots still", async () => {
    reduced = true;
    await render(avatar("working"));
    runFrame();
    expect(avatarRuntimeSnapshot().moving).toBe(0);
    expect(paint.calls).toHaveLength(1);
    expect(frames).toHaveLength(0);
  });

  it("stops the loop while the document is hidden and when motion ends", async () => {
    await render(avatar("working"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    runFrame();
    expect(paint.calls).toHaveLength(0);
    expect(frames).toHaveLength(0);
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ setTransform() {}, clearRect() {}, drawImage() {} }) as never);
    await render(avatar("still"));
    runFrame();
    expect(avatarRuntimeSnapshot().moving).toBe(0);
    expect(frames).toHaveLength(0);
  });

  describe("in the gallery", () => {
    const STATES = ["idle", "working", "sleeping", "failed"] as const;
    // Each tile has its own size, so a paint names its tile.
    const gallery = (count: number) => createElement("div", null, Array.from({ length: count }, (_, i) =>
      createElement(BotAvatar, { key: i, avatar: i % 2 ? scout : gearbox, size: size * 100 + i, motion: STATES[i % 4], ambient: true })));
    const poses = () => [...host.querySelectorAll("canvas")].map((canvas) => canvas.dataset.pose);
    const tileOf = (call: { size: number }) => call.size - size * 100;
    const clock = () => vi.spyOn(performance, "now").mockImplementation(() => paint.clock);

    it("moves every tile in its own state", async () => {
      await render(gallery(4));
      expect(avatarRuntimeSnapshot()).toMatchObject({ ambient: 4, moving: 0 });
      expect(poses()).toEqual([...STATES]);
      runFrame(1000);
      expect(paint.calls.map(tileOf)).toEqual([0, 1, 2, 3]);
      expect(paint.calls[2]!.eye).toBe("closed");
      expect(paint.calls[1]!.scan).not.toBeNull();
      // Tiles start at their own moments, so equal states never move in step.
      expect(new Set(paint.calls.map((call) => call.t)).size).toBe(4);
      expect(frames).toHaveLength(1);
    });

    it("bounds the work: a budget per frame, a frame rate per tile, oldest first", async () => {
      clock();
      paint.cost = 1;
      await render(gallery(12));
      runFrame(1000);
      const first = paint.calls.map(tileOf);
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThanOrEqual(4);
      runFrame(1016);
      runFrame(1032);
      // Every tile is painted once before any tile is painted twice.
      expect(paint.calls.map(tileOf).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i));
      // No tile repaints within its frame interval, then the oldest go first.
      runFrame(1036);
      expect(paint.calls).toHaveLength(12);
      runFrame(1048);
      const again = paint.calls.slice(12).map(tileOf);
      expect(again.length).toBeGreaterThan(0);
      expect(again.every((tile) => first.includes(tile))).toBe(true);
    });

    it("caps paints per frame however cheap they are, and paints sleeping tiles less often", async () => {
      await render(gallery(12));
      runFrame(1000);
      expect(paint.calls).toHaveLength(8);
      runFrame(1016);
      expect(paint.calls).toHaveLength(12);
      // Idle and working are due again by 1060; sleeping (tiles 2, 6, 10) waits 100ms.
      runFrame(1060);
      runFrame(1076);
      expect(paint.calls.slice(12).map(tileOf).filter((tile) => tile % 4 === 2)).toEqual([]);
    });

    it("changes one tile's state at a time, smoothly and at random", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      await render(gallery(6));
      const start = poses();
      runFrame(1000);
      runFrame(2000);
      expect(poses()).toEqual(start);
      runFrame(2600);
      const changed = poses().filter((pose, i) => pose !== start[i]);
      expect(changed).toHaveLength(1);
      runFrame(5000);
      expect(poses().filter((pose, i) => pose !== start[i]).length).toBeLessThanOrEqual(2);
    });

    it("draws each tile still in its own state with reduced motion", async () => {
      reduced = true;
      await render(gallery(4));
      runFrame();
      runFrame(5000);
      expect(avatarRuntimeSnapshot()).toMatchObject({ ambient: 0, moving: 0 });
      expect(paint.calls.map((call) => call.eye)).toContain("closed");
      expect(paint.calls).toHaveLength(4);
      expect(frames).toHaveLength(0);
    });

    it("does nothing while the document is hidden", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      await render(gallery(4));
      const start = poses();
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      runFrame(1000);
      runFrame(9000);
      expect(paint.calls).toHaveLength(0);
      expect(poses()).toEqual(start);
      expect(frames).toHaveLength(0);
    });
  });

  it("is decorative without a label and an image with one", async () => {
    await render(avatar());
    const canvas = host.querySelector("canvas")!;
    expect(canvas.getAttribute("aria-hidden")).toBe("true");
    expect(canvas.getAttribute("role")).toBeNull();
    await render(avatar("still", { label: "Scout" }));
    expect(canvas.getAttribute("role")).toBe("img");
    expect(canvas.getAttribute("aria-label")).toBe("Scout");
    expect(canvas.getAttribute("aria-hidden")).toBeNull();
    expect(canvas.style.width).toBe(`${size}px`);
  });

  it("accepts a loose wire avatar with unknown values", async () => {
    await render(createElement(BotAvatar, { avatar: { version: 1, type: "retired", color: "x", shading: "velvet", hat: "tophat" }, size }));
    runFrame();
    expect(paint.calls).toHaveLength(1);
  });
});
