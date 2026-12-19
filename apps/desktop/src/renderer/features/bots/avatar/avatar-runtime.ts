// One scheduler for every avatar on screen. Still portraits are painted once,
// in small budgeted batches on animation frames so a gallery never blocks
// first paint, and reused from a bounded bitmap cache. Moving portraits share
// one requestAnimationFrame loop that runs only while at least one of them is
// visible, the document is shown and reduced motion is off.

import { avatarAssetsReady, makeCanvas, onAvatarAssets } from "./avatar-assets";
import {
  canvas2dSupported,
  mixPose,
  paintAvatar,
  poseAt,
  STILL_TIME,
  type AvatarLook,
  type AvatarPose,
  type Ctx,
} from "./avatar-paint";

/** `idle` is the lively loop for a portrait the owner is choosing; saved Bots use the other states. */
export type AvatarMotion = "still" | "idle" | "waking" | "working" | "sleeping" | "failed";

const POSE: Record<AvatarMotion, AvatarPose> = { still: "idle", idle: "idle", waking: "idle", working: "working", sleeping: "sleeping", failed: "failed" };
const BLEND_FRAMES = 18;
const STILL_BUDGET_MS = 8;
const PORTRAIT_LIMIT = 160;

interface Slot {
  canvas: HTMLCanvasElement;
  look: AvatarLook | null;
  size: number;
  motion: AvatarMotion;
  visible: boolean;
  /** Offsets each Bot's loop so several busy Bots never move in step. */
  phase: number;
  painted: string | null;
  pose: AvatarPose;
  blendFrom: AvatarPose | null;
  blend: number;
}

export interface AvatarSlotHandle {
  update(look: AvatarLook, size: number, motion: AvatarMotion): void;
  destroy(): void;
}

const slots = new Set<Slot>();
const stills = new Set<Slot>();
const moving = new Set<Slot>();
const portraits = new Map<string, OffscreenCanvas | HTMLCanvasElement>();
let frame = 0;
let listening = false;
let observer: IntersectionObserver | null = null;
const observed = new WeakMap<Element, Slot>();

function reducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
const devicePixels = () => Math.min(3, Math.max(1, typeof devicePixelRatio === "number" ? devicePixelRatio : 1));
const documentHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

function phaseOf(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return (h % 97) / 97;
}

function requestFrame(): void {
  if (!frame && typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
}

function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  document.addEventListener("visibilitychange", requestFrame);
  if (typeof window.matchMedia === "function") {
    window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", reclassifyAll);
  }
  watchResolution();
  onAvatarAssets(requestFrame);
  if (typeof IntersectionObserver !== "undefined") {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const slot = observed.get(entry.target);
        if (slot) slot.visible = entry.isIntersecting;
      }
      requestFrame();
    });
  }
}

// A window moving to a display with another pixel ratio repaints every portrait.
function watchResolution(): void {
  if (typeof window.matchMedia !== "function") return;
  const query = window.matchMedia(`(resolution: ${devicePixels()}dppx)`);
  query.addEventListener("change", () => {
    reclassifyAll();
    watchResolution();
  }, { once: true });
}

function reclassifyAll(): void {
  for (const slot of slots) classify(slot);
}

function stillKey(slot: Slot, px: number): string {
  return `${slot.look!.key}|${slot.size}|${px}|${POSE[slot.motion]}`;
}

function classify(slot: Slot): void {
  if (!slot.look) return;
  const animate = (slot.motion === "idle" || slot.motion === "waking" || slot.motion === "working") && !reducedMotion();
  if (animate) {
    stills.delete(slot);
    moving.add(slot);
    slot.painted = null;
  } else {
    moving.delete(slot);
    if (slot.painted !== stillKey(slot, Math.round(slot.size * devicePixels()))) stills.add(slot);
  }
  requestFrame();
}

function slotContext(slot: Slot, px: number): Ctx | null {
  const canvas = slot.canvas;
  if (canvas.width !== px || canvas.height !== px) {
    canvas.width = px;
    canvas.height = px;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, px, px);
  return ctx;
}

function paintStill(slot: Slot): void {
  const look = slot.look!, px = Math.round(slot.size * devicePixels()), key = stillKey(slot, px);
  let portrait = portraits.get(key);
  if (!portrait) {
    portrait = makeCanvas(px, px);
    const ctx = portrait.getContext("2d") as Ctx | null;
    if (!ctx) return;
    paintAvatar(ctx, slot.size, look, { dpr: px / slot.size, pose: poseAt(POSE[slot.motion], STILL_TIME, look.type), sync: true, t: STILL_TIME });
    portraits.set(key, portrait);
    if (portraits.size > PORTRAIT_LIMIT) portraits.delete(portraits.keys().next().value!);
  } else {
    portraits.delete(key);
    portraits.set(key, portrait);
  }
  slotContext(slot, px)?.drawImage(portrait, 0, 0);
  slot.painted = key;
}

function paintMoving(slot: Slot, seconds: number): void {
  const look = slot.look!, px = Math.round(slot.size * devicePixels()), ctx = slotContext(slot, px);
  if (!ctx) return;
  const t = seconds + slot.phase * 7.3;
  let pose = poseAt(slot.pose, t, look.type);
  if (slot.blendFrom && slot.blend < 1) {
    slot.blend = Math.min(1, slot.blend + 1 / BLEND_FRAMES);
    const k = slot.blend < 0.5 ? 2 * slot.blend * slot.blend : 1 - Math.pow(-2 * slot.blend + 2, 2) / 2;
    pose = mixPose(poseAt(slot.blendFrom, t, look.type), pose, k);
  }
  paintAvatar(ctx, slot.size, look, { dpr: px / slot.size, pose, sync: false, t });
}

function guarded(slot: Slot, paint: () => void): void {
  try {
    paint();
  } catch {
    // A portrait that cannot render stays an empty box rather than retrying every frame.
    slot.painted = slot.look ? stillKey(slot, Math.round(slot.size * devicePixels())) : null;
    stills.delete(slot);
    moving.delete(slot);
  }
}

function tick(now: number): void {
  frame = 0;
  let again = false;
  const started = performance.now();
  for (const slot of stills) {
    if (!slot.look || !slot.canvas.isConnected) {
      stills.delete(slot);
      continue;
    }
    if (!avatarAssetsReady(slot.look.hat)) continue;
    if (performance.now() - started > STILL_BUDGET_MS) {
      again = true;
      break;
    }
    stills.delete(slot);
    guarded(slot, () => paintStill(slot));
  }
  if (!documentHidden()) {
    for (const slot of moving) {
      if (!slot.look || !slot.visible || !slot.canvas.isConnected || !avatarAssetsReady(slot.look.hat)) continue;
      guarded(slot, () => paintMoving(slot, now / 1000));
      again = true;
    }
  }
  if (again) requestFrame();
}

export function mountAvatarSlot(canvas: HTMLCanvasElement): AvatarSlotHandle | null {
  if (!canvas2dSupported()) return null;
  listen();
  const slot: Slot = { canvas, look: null, size: 0, motion: "still", visible: !observer, phase: 0, painted: null, pose: "idle", blendFrom: null, blend: 1 };
  slots.add(slot);
  if (observer) {
    observed.set(canvas, slot);
    observer.observe(canvas);
  }
  return {
    update(look, size, motion) {
      // An equal avatar from a fresh object keeps its portrait.
      if (slot.look?.key === look.key && slot.size === size && slot.motion === motion) return;
      const pose = POSE[motion];
      if (slot.look && pose !== slot.pose) {
        slot.blendFrom = slot.pose;
        slot.blend = 0;
      }
      slot.pose = pose;
      slot.phase = phaseOf(look.key);
      slot.look = look;
      slot.size = size;
      slot.motion = motion;
      classify(slot);
    },
    destroy() {
      slots.delete(slot);
      stills.delete(slot);
      moving.delete(slot);
      observer?.unobserve(canvas);
    },
  };
}

/** Scheduler state for tests and diagnostics. */
export function avatarRuntimeSnapshot(): { mounted: number; moving: number; queued: number; frameRequested: boolean } {
  return { mounted: slots.size, moving: moving.size, queued: stills.size, frameRequested: frame !== 0 };
}
