// @vitest-environment jsdom
// The scheduler with a fake 2D canvas: portraits are still unless waking or
// working, reduced motion and hidden documents stop the loop, and still
// portraits do no per-frame work.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const paint = vi.hoisted(() => ({ calls: [] as { size: number; scan: number | null; t: number }[] }));

vi.mock("../avatar-paint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../avatar-paint")>();
  return {
    ...actual,
    canvas2dSupported: () => true,
    paintAvatar: (_ctx: unknown, size: number, _look: unknown, opts: { pose: { scan: number | null }; t: number }) => {
      paint.calls.push({ size, scan: opts.pose.scan, t: opts.t });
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
