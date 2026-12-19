// One scheduler for every avatar on screen. Still portraits are painted once,
// in small budgeted batches on animation frames so a gallery never blocks
// first paint, and reused from a bounded bitmap cache. Moving portraits share
// one requestAnimationFrame loop that runs only while at least one of them is
// visible, the document is shown and reduced motion is off. Gallery
// portraits share a capped number of paints per frame and each has a frame
// rate cap, so a grid of them stays bounded however many are on screen.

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
const GALLERY_POSES: readonly AvatarPose[] = ["idle", "working", "sleeping", "failed"];
const BLEND_FRAMES = 18;
/** A gallery portrait repaints at most this often; slow states need fewer frames. */
const GALLERY_FRAME_MS: Record<AvatarPose, number> = { idle: 50, working: 40, sleeping: 100, failed: 80 };
/** All gallery portraits together get at most 8 paints and 3ms of script per
 * animation frame, oldest first: canvas raster costs more than the script. */
const GALLERY_PAINTS = 8, GALLERY_BUDGET_MS = 3;
/** One gallery portrait changes state every 1.4 to 3.2 seconds. */
const SHIFT_MIN_MS = 1400, SHIFT_SPREAD_MS = 1800;
const STILL_BUDGET_MS = 8;
const PORTRAIT_LIMIT = 160;

interface Slot {
  canvas: HTMLCanvasElement;
  look: AvatarLook | null;
  size: number;
  motion: AvatarMotion;
  /** A gallery portrait: moves in any state, within the shared gallery budget. */
  gallery: boolean;
  paintedAt: number;
  visible: boolean;
  /** Offsets each Bot's loop so several busy Bots never move in step. */
  phase: number;
  painted: string | null;
  pose: AvatarPose;
  blendFrom: AvatarPose | null;
  blend: number;
}

export interface AvatarSlotHandle {
  update(look: AvatarLook, size: number, motion: AvatarMotion, gallery?: boolean): void;
  destroy(): void;
}

const slots = new Set<Slot>();
const stills = new Set<Slot>();
const moving = new Set<Slot>();
const gallery = new Set<Slot>();
let nextShift = 0;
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
  return `${slot.look!.key}|${slot.size}|${px}|${slot.pose}`;
}

function classify(slot: Slot): void {
  if (!slot.look) return;
  const lively = !reducedMotion();
  if (slot.gallery && lively) {
    stills.delete(slot);
    moving.delete(slot);
    gallery.add(slot);
    slot.painted = null;
  } else if (lively && (slot.motion === "idle" || slot.motion === "waking" || slot.motion === "working")) {
    stills.delete(slot);
    gallery.delete(slot);
    moving.add(slot);
    slot.painted = null;
  } else {
    moving.delete(slot);
    gallery.delete(slot);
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
    paintAvatar(ctx, slot.size, look, { dpr: px / slot.size, pose: poseAt(slot.pose, STILL_TIME, look.type), sync: true, t: STILL_TIME });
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
  // A gallery portrait keeps one body render: dozens of turning bodies would outgrow the body cache.
  paintAvatar(ctx, slot.size, look, { dpr: px / slot.size, pose, sync: false, t, steadyBody: slot.gallery });
}

function setPose(slot: Slot, pose: AvatarPose): void {
  if (slot.look && pose !== slot.pose) {
    slot.blendFrom = slot.pose;
    slot.blend = 0;
  }
  slot.pose = pose;
  if (slot.gallery) slot.canvas.dataset.pose = pose;
  else delete slot.canvas.dataset.pose;
}

const shiftDelay = () => SHIFT_MIN_MS + Math.random() * SHIFT_SPREAD_MS;

/** Every so often one shown gallery portrait, picked at random, eases into another state. */
function shiftOne(shown: Slot[], now: number): void {
  if (!nextShift) nextShift = now + shiftDelay();
  if (now < nextShift) return;
  nextShift = now + shiftDelay();
  const slot = shown[Math.floor(Math.random() * shown.length)]!;
  const next = GALLERY_POSES.filter((pose) => pose !== slot.pose);
  setPose(slot, next[Math.floor(Math.random() * next.length)]!);
}

function paintGallery(now: number): boolean {
  const shown: Slot[] = [];
  for (const slot of gallery) {
    if (!slot.look || !slot.canvas.isConnected) gallery.delete(slot);
    else if (slot.visible && avatarAssetsReady(slot.look.hat)) shown.push(slot);
  }
  if (!shown.length) {
    nextShift = 0;
    return false;
  }
  shiftOne(shown, now);
  shown.sort((a, b) => a.paintedAt - b.paintedAt);
  const started = performance.now();
  let painted = 0;
  for (const slot of shown) {
    if (painted === GALLERY_PAINTS || performance.now() - started > GALLERY_BUDGET_MS) break;
    // A blend eases at full rate so a change of state stays smooth.
    if (now - slot.paintedAt < (slot.blend < 1 ? GALLERY_FRAME_MS.working : GALLERY_FRAME_MS[slot.pose])) continue;
    slot.paintedAt = now;
    painted++;
    guarded(slot, () => paintMoving(slot, now / 1000));
  }
  return true;
}

function guarded(slot: Slot, paint: () => void): void {
  try {
    paint();
  } catch {
    // A portrait that cannot render stays an empty box rather than retrying every frame.
    slot.painted = slot.look ? stillKey(slot, Math.round(slot.size * devicePixels())) : null;
    stills.delete(slot);
    moving.delete(slot);
    gallery.delete(slot);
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
    if (paintGallery(now)) again = true;
  }
  if (again) requestFrame();
}

export function mountAvatarSlot(canvas: HTMLCanvasElement): AvatarSlotHandle | null {
  if (!canvas2dSupported()) return null;
  listen();
  const slot: Slot = {
    canvas, look: null, size: 0, motion: "still", gallery: false, paintedAt: -Infinity, visible: !observer,
    phase: 0, painted: null, pose: "idle", blendFrom: null, blend: 1,
  };
  slots.add(slot);
  if (observer) {
    observed.set(canvas, slot);
    observer.observe(canvas);
  }
  return {
    update(look, size, motion, isGallery = false) {
      // An equal avatar from a fresh object keeps its portrait, and a gallery portrait its current state.
      if (slot.look?.key === look.key && slot.size === size && slot.motion === motion && slot.gallery === isGallery) return;
      // Gallery portraits start at their own random moment; other portraits follow their avatar.
      if (isGallery && !slot.gallery) slot.phase = Math.random();
      else if (!isGallery) slot.phase = phaseOf(look.key);
      if (slot.motion !== motion || slot.gallery !== isGallery || !slot.look) {
        slot.gallery = isGallery;
        setPose(slot, POSE[motion]);
      }
      slot.look = look;
      slot.size = size;
      slot.motion = motion;
      classify(slot);
    },
    destroy() {
      slots.delete(slot);
      stills.delete(slot);
      moving.delete(slot);
      gallery.delete(slot);
      observer?.unobserve(canvas);
    },
  };
}

/** Scheduler state for tests and diagnostics. */
export function avatarRuntimeSnapshot(): { mounted: number; moving: number; ambient: number; queued: number; frameRequested: boolean } {
  return { mounted: slots.size, moving: moving.size, ambient: gallery.size, queued: stills.size, frameRequested: frame !== 0 };
}
