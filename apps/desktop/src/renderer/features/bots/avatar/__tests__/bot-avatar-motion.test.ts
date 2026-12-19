// @vitest-environment jsdom
// The scheduler with a fake 2D canvas: portraits are still unless waking,
// working, idle or in the gallery; reduced motion and hidden documents stop
// the loop, and still portraits do no per-frame work.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const paint = vi.hoisted(() => ({ calls: [] as { size: number; scan: number | null; eye: string; t: number; pose: Record<string, unknown> }[], cost: 0, clock: 0 }));

vi.mock("../avatar-paint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-paint")>();
  return {
    ...actual,
    canvas2dSupported: () => true,
    paintAvatar: (_ctx: unknown, size: number, _look: unknown, opts: { pose: { scan: number | null; eye: string }; t: number }) => {
      paint.calls.push({ size, scan: opts.pose.scan, eye: opts.pose.eye, t: opts.t, pose: opts.pose });
      paint.clock += paint.cost;
    },
  };
});
vi.mock("../avatar-assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-assets")>();
  return { ...actual, avatarAssetsReady: () => true };
});

import { BotAvatar } from "../bot-avatar";
import { avatarRuntimeSnapshot, createAvatarMotionSource, type AvatarMotion } from "../avatar-runtime";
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
    const STATES = ["idle", "working"] as const;
    // Each tile has its own size, so a paint names its tile; even tiles are cogs, odd tiles plush.
    const gallery = (count: number, motions: readonly AvatarMotion[] = STATES) => createElement("div", null, Array.from({ length: count }, (_, i) =>
      createElement(BotAvatar, { key: i, avatar: i % 2 ? scout : gearbox, size: size * 100 + i, motion: motions[i % motions.length], ambient: true })));
    /** Runs frames 16ms apart, calling `each` after every frame. */
    const simulate = (ms: number, each: (now: number) => void = () => {}) => {
      for (let now = 1000; now <= 1000 + ms; now += 16) {
        runFrame(now);
        each(now);
      }
    };
    const poses = () => [...host.querySelectorAll("canvas")].map((canvas) => canvas.dataset.pose);
    const tileOf = (call: { size: number }) => call.size - size * 100;
    const clock = () => vi.spyOn(performance, "now").mockImplementation(() => paint.clock);

    it("moves every tile in its own state", async () => {
      await render(gallery(4));
      expect(avatarRuntimeSnapshot()).toMatchObject({ ambient: 4, moving: 0 });
      expect(poses()).toEqual(["idle", "working", "idle", "working"]);
      runFrame(1000);
      expect(paint.calls.map(tileOf)).toEqual([0, 1, 2, 3]);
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

    it("caps paints per frame however cheap they are, and paints calmer states less often", async () => {
      await render(gallery(12));
      runFrame(1000);
      expect(paint.calls).toHaveLength(8);
      runFrame(1016);
      expect(paint.calls).toHaveLength(12);
      // Working tiles (odd) repaint after 40ms, idle tiles (even) after 50ms.
      runFrame(1048);
      expect(paint.calls.slice(12).map(tileOf)).toEqual([1, 3, 5, 7]);
    });

    it("starts lively: a sleeping or failed tile starts idle", async () => {
      await render(gallery(4, ["sleeping", "failed"]));
      expect(poses()).toEqual(["idle", "idle", "idle", "idle"]);
    });

    it("changes one tile at a time in a shuffled round that reaches every shown tile about every 6s", async () => {
      await render(gallery(30));
      let last = poses();
      const first = new Map<number, number>();
      const counts = Array.from({ length: 30 }, () => 0);
      const changedAt = Array.from({ length: 30 }, () => 1000);
      let longest = 0, shortest = Infinity;
      simulate(60_000, (now) => {
        const next = poses();
        const changed = next.flatMap((pose, i) => (pose !== last[i] ? [i] : []));
        expect(changed.length).toBeLessThanOrEqual(1);
        for (const i of changed) {
          counts[i]!++;
          if (!first.has(i)) first.set(i, now);
          else shortest = Math.min(shortest, now - changedAt[i]!);
          longest = Math.max(longest, now - changedAt[i]!);
          changedAt[i] = now;
        }
        last = next;
      });
      // No portrait waits much more than a round between changes, and every pose holds at least a second.
      expect(longest).toBeLessThanOrEqual(7_500);
      expect(shortest).toBeGreaterThanOrEqual(1_000);
      expect(first.size).toBe(30);
      expect(Math.max(...first.values())).toBeLessThanOrEqual(1000 + 7_500);
      // Random, not in document order, and fair: no tile is starved or favoured.
      const order = [...first.keys()];
      expect(order).not.toEqual([...order].sort((a, b) => a - b));
      expect(Math.min(...counts)).toBeGreaterThanOrEqual(8);
      expect(Math.max(...counts)).toBeLessThanOrEqual(14);
    });

    it("never sleeps a cog, sleeps one plush at most and briefly, and keeps failure rare", async () => {
      await render(gallery(30));
      const asleep = new Map<number, number>(), down = new Map<number, number>();
      let sleptLongest = 0, downLongest = 0, slept = 0, lively = 0, all = 0, cogFailed = 0;
      simulate(120_000, (now) => {
        const next = poses();
        const sleeping = next.flatMap((pose, i) => (pose === "sleeping" ? [i] : []));
        const failed = next.flatMap((pose, i) => (pose === "failed" ? [i] : []));
        expect(sleeping.length).toBeLessThanOrEqual(1);
        expect(sleeping.every((i) => i % 2 === 1)).toBe(true);
        expect(failed.length).toBeLessThanOrEqual(1);
        for (const [i, pose] of next.entries()) {
          all++;
          if (pose === "idle" || pose === "working") lively++;
          if (pose === "failed" && i % 2 === 0) cogFailed++;
          for (const [state, since] of [["sleeping", asleep], ["failed", down]] as const) {
            if (pose === state && !since.has(i)) {
              since.set(i, now);
              if (state === "sleeping") slept++;
            } else if (pose !== state && since.has(i)) {
              const lasted = now - since.get(i)!;
              if (state === "sleeping") sleptLongest = Math.max(sleptLongest, lasted);
              else downLongest = Math.max(downLongest, lasted);
              since.delete(i);
            }
          }
        }
      });
      expect(slept).toBeGreaterThan(0);
      expect(sleptLongest).toBeLessThanOrEqual(2_100);
      expect(downLongest).toBeLessThanOrEqual(2_600);
      expect(lively / all).toBeGreaterThan(0.95);
      expect(cogFailed / all).toBeLessThan(0.005);
    });

    it("draws each tile still in its own state with reduced motion", async () => {
      reduced = true;
      await render(gallery(4));
      runFrame();
      runFrame(5000);
      expect(avatarRuntimeSnapshot()).toMatchObject({ ambient: 0, moving: 0 });
      expect(paint.calls.map((call) => call.scan !== null)).toEqual([false, true, false, true]);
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

  describe("a preview following a gallery tile", () => {
    const pair = (source = createAvatarMotionSource(), key = "clover", other = createAvatarMotionSource()) => createElement("div", null,
      createElement(BotAvatar, { key: "tile", avatar: scout, size: size * 10, motion: "working", ambient: true, link: { source, key } }),
      createElement(BotAvatar, { key: "preview", avatar: scout, size: size * 10 + 1, motion: "idle", link: { source, key } }),
      // Another New Bot's preview under the same key follows nothing here.
      createElement(BotAvatar, { key: "elsewhere", avatar: scout, size: size * 10 + 2, motion: "idle", link: { source: other, key } }));
    const callsAt = (from: number) => {
      const recent = paint.calls.slice(from);
      return { tile: recent.filter((c) => c.size === size * 10), preview: recent.filter((c) => c.size === size * 10 + 1), elsewhere: recent.filter((c) => c.size === size * 10 + 2) };
    };

    it("shares the tile's pose, phase and timing every frame, through every change", async () => {
      await render(pair());
      const [tile, preview, elsewhere] = [...host.querySelectorAll("canvas")];
      expect(preview!.dataset.follow).toBe("clover");
      let compared = 0, changes = 0, lastPose = tile!.dataset.pose;
      for (let now = 1000; now <= 30_000; now += 16) {
        const from = paint.calls.length;
        runFrame(now);
        expect(preview!.dataset.pose).toBe(tile!.dataset.pose);
        if (tile!.dataset.pose !== lastPose) {
          changes++;
          lastPose = tile!.dataset.pose;
        }
        const { tile: t, preview: p, elsewhere: e } = callsAt(from);
        // The preview paints every frame at full size; whenever the tile paints too, they match exactly.
        expect(p).toHaveLength(1);
        if (t.length) {
          expect(p[0]!.t).toBe(t[0]!.t);
          expect(p[0]!.pose).toEqual(t[0]!.pose);
          compared++;
        }
        expect(e[0]?.pose.scan ?? null).toBeNull();
      }
      expect(changes).toBeGreaterThan(2);
      expect(compared).toBeGreaterThan(100);
      expect(elsewhere!.dataset.pose).toBe("idle");
    });

    it("draws still in the tile's pose with reduced motion", async () => {
      reduced = true;
      await render(pair());
      runFrame(1000);
      const { tile, preview } = callsAt(0);
      expect(preview).toHaveLength(1);
      expect(preview[0]!.scan).not.toBeNull();
      expect(tile[0]!.scan).not.toBeNull();
      expect(frames).toHaveLength(0);
    });
  });

  it("with reduced motion, a preview switching tiles draws and reports the new tile's pose", async () => {
    reduced = true;
    const source = createAvatarMotionSource();
    const view = (key: string) => createElement("div", null,
      createElement(BotAvatar, { key: "ghost", avatar: scout, size: size * 10, motion: "working", ambient: true, link: { source, key: "ghost" } }),
      createElement(BotAvatar, { key: "cog", avatar: gearbox, size: size * 10 + 1, motion: "idle", ambient: true, link: { source, key: "cog" } }),
      createElement(BotAvatar, { key: "preview", avatar: key === "cog" ? gearbox : scout, size: size * 10 + 2, motion: "idle", link: { source, key } }));
    await render(view("ghost"));
    runFrame(1000);
    const preview = host.querySelectorAll("canvas")[2]!;
    const drawn = () => paint.calls.filter((call) => call.size === size * 10 + 2).at(-1)!;
    expect(preview.dataset.pose).toBe("working");
    expect(drawn().scan).not.toBeNull();
    await render(view("cog"));
    runFrame(1016);
    expect(preview.dataset.pose).toBe("idle");
    expect(drawn().scan).toBeNull();
    expect(frames).toHaveLength(0);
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
