// @vitest-environment jsdom
// The New Bot gallery opens mixed in whatever part of the grid is first in view.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => {
  const state = { callback: null as ((entries: { target: Element; isIntersecting: boolean }[]) => void) | null, targets: [] as Element[] };
  class FakeObserver {
    constructor(callback: typeof state.callback, _options?: IntersectionObserverInit) {
      state.callback = callback;
    }
    observe(target: Element) {
      state.targets.push(target);
    }
    unobserve(target: Element) {
      state.targets = state.targets.filter((el) => el !== target);
    }
    disconnect() {}
  }
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeObserver;
  return state;
});

vi.mock("../avatar-paint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-paint")>();
  return { ...actual, canvas2dSupported: () => true, paintAvatar: () => {} };
});
vi.mock("../avatar-assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-assets")>();
  return { ...actual, avatarAssetsReady: () => true };
});

import { BotAvatar } from "../bot-avatar";
import { createAvatarMotionSource } from "../avatar-runtime";
import { AVATAR_COLORS, normalizeAvatar } from "../avatar-config";

const plush = normalizeAvatar({ type: "clover" });
const cog = normalizeAvatar({ type: "cog", color: AVATAR_COLORS[6] });
const ALL = ["idle", "working", "thinking", "sleeping", "done", "failed"];
let frames: FrameRequestCallback[] = [];
let host: HTMLDivElement;
let root: Root;

const runFrame = (now: number) => {
  const pending = frames;
  frames = [];
  for (const callback of pending) callback(now);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ setTransform() {}, clearRect() {}, drawImage() {} }) as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  runFrame(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the New Bot gallery opening", () => {
  // Even tiles are cogs, odd tiles plush, as in a shuffled gallery.
  const gallery = (source = createAvatarMotionSource()) => createElement("div", null, Array.from({ length: 37 }, (_, i) =>
    createElement(BotAvatar, { key: i, avatar: i % 2 ? plush : cog, size: 50, motion: "idle", ambient: true, link: { source, key: String(i) } })));
  const poses = () => [...host.querySelectorAll("canvas")].map((canvas) => canvas.dataset.pose!);

  it.each([[0, 24], [13, 25], [19, 37], [8, 20]])("shows every state in tiles %i to %i when they are first in view", async (from, to) => {
    for (let run = 0; run < 15; run++) {
      await act(async () => root.render(gallery()));
      const canvases = [...host.querySelectorAll("canvas")];
      // A frame before the first visibility report does nothing.
      runFrame(1000);
      io.callback!(canvases.map((target, i) => ({ target, isIntersecting: i >= from && i < to })));
      runFrame(1016);
      const now = poses(), shown = now.slice(from, to);
      expect(new Set(shown)).toEqual(new Set(ALL));
      for (const rest of ["sleeping", "failed"]) {
        expect(now.filter((pose) => pose === rest)).toHaveLength(1);
        expect((from + shown.indexOf(rest)) % 2).toBe(1);
      }
      expect(shown.filter((pose) => pose === "idle" || pose === "working").length).toBeGreaterThanOrEqual(shown.length / 2);
      await act(async () => root.render(createElement("div")));
    }
  });


  it("reaches tiles that come into view mid-round, early resting tiles included, within a round", async () => {
    for (let run = 0; run < 6; run++) {
      await act(async () => root.render(gallery()));
      const canvases = [...host.querySelectorAll("canvas")];
      const show = (from: number, to: number) => io.callback!(canvases.map((target, i) => ({ target, isIntersecting: i >= from && i < to })));
      runFrame(1000);
      // The grid comes into view in parts, as it does while the panel opens and lays out.
      show(0, 12);
      runFrame(1016);
      let last = poses();
      const since = Array.from({ length: 37 }, () => 1016);
      let longest = 0;
      for (let now = 1032; now < 40_000; now += 16) {
        if (now === 2_008) show(0, 30);
        if (now === 4_008) show(4, 34);
        runFrame(now);
        const next = poses();
        for (let i = 0; i < 37; i++) {
          const visible = now >= 4_008 ? i >= 4 && i < 34 : now >= 2_008 ? i < 30 : i < 12;
          if (!visible) since[i] = now;
          else if (next[i] !== last[i]) since[i] = now;
          else longest = Math.max(longest, now - since[i]!);
        }
        last = next;
      }
      expect(longest).toBeLessThanOrEqual(7_500);
      await act(async () => root.render(createElement("div")));
    }
  });

});
