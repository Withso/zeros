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
const BLEND_FRAMES = 18;
/** A gallery portrait repaints at most this often; slow states need fewer frames. */
const GALLERY_FRAME_MS: Record<AvatarPose, number> = { idle: 50, working: 40, thinking: 50, sleeping: 100, done: 40, failed: 80 };
/** All gallery portraits together get at most 8 paints and 3ms of script per
 * animation frame, oldest first: canvas raster costs more than the script. */
const GALLERY_PAINTS = 8, GALLERY_BUDGET_MS = 3;
/** A shuffled round changes every shown gallery portrait once in about this
 * long, one portrait per step, each step 120ms to 1.5s apart. */
const ROUND_MS = 6000, STEP_MIN_MS = 120, STEP_MAX_MS = 1500;
/** A pose holds at least this long before the rotation changes it again. */
const HOLD_MS = 1000;
/** How many later portraits one that cannot change yet may let go first. */
const TURN_SWAPS = 3;
/** Gallery changes ease over this long, measured in time so a follower matches. */
const GALLERY_BLEND_MS = 350;
/** Resting poses are brief: one sleeping plush and one failed portrait at most, never a sleeping cog. */
const REST_MS: Partial<Record<AvatarPose, number>> = { sleeping: 1800, failed: 2200 };
/** A plush falls asleep again this long after the last one woke. */
const SLEEP_AGAIN_MS = 3500;
const LIVELY = { idle: 0.55, working: 0.45 } as const;
const FAILED_CHANCE = { plush: 0.025, cog: 0.008 } as const;
/** Thinking and done each keep about this share of the shown portraits, at least one each once a gallery
 * shows six. Below their share they come first; above it they still turn up now and then. */
const SHARE = { thinking: 0.14, done: 0.12 } as const;
const SPARE_CHANCE = 0.05;
const SPECIAL = ["thinking", "done"] as const;
type Special = (typeof SPECIAL)[number];
/** A gallery opens with thinking and done in every run of this many portraits, so a grid scrolled
 * down opens mixed too; the first run also holds one sleeping and one blocked plush. */
const OPENING_BLOCK = 12;
type Rested = "sleeping" | "failed";
const STILL_BUDGET_MS = 8;
const PORTRAIT_LIMIT = 160;

interface Slot {
  canvas: HTMLCanvasElement;
  look: AvatarLook | null;
  size: number;
  motion: AvatarMotion;
  /** A gallery portrait: moves in any state, within the shared gallery budget. */
  gallery: boolean;
  /** The source a gallery portrait leads in, or a follower follows. */
  source: MotionSource | null;
  key: string | null;
  /** Mirrors the source's portrait under `key`: its pose, phase, timing and easing. */
  follow: boolean;
  /** When a gallery change started, in animation-frame time. */
  blendAt: number;
  paintedAt: number;
  visible: boolean;
  /** Offsets each Bot's loop so several busy Bots never move in step. */
  phase: number;
  painted: string | null;
  pose: AvatarPose;
  blendFrom: AvatarPose | null;
  blend: number;
}

interface Rest {
  slot: Slot;
  since: number;
}

/** One gallery's motion: its portraits by key, their followers and the rotation that changes them.
 * Each New Bot owns one, so nothing is shared between galleries. */
class MotionSource {
  readonly leads = new Map<string, Slot>();
  readonly followers = new Set<Slot>();
  order: Slot[] = [];
  cursor = 0;
  nextAt = 0;
  rests: Partial<Record<AvatarPose, Rest>> = {};
  /** When the last sleeping plush woke. */
  wokeAt = -Infinity;
  /** Opening poses by mount order, and planned rests still waiting for a plush. */
  opening: AvatarPose[] = [];
  opened = 0;
  waiting = new Set<Rested>();
  /** Whether the portraits first in view have been given every state. */
  mixed = false;
}
export type AvatarMotionSource = MotionSource;
export function createAvatarMotionSource(): AvatarMotionSource {
  return new MotionSource();
}
/** Gallery portraits mounted without a source share this one. */
const looseSource = new MotionSource();

export interface AvatarSlotOptions {
  /** A gallery portrait: moves in its own changing state within the shared budget. */
  gallery?: boolean;
  /** Leads under `key` (a gallery portrait) or follows the portrait under `key`. */
  link?: { source: AvatarMotionSource; key: string };
}

export interface AvatarSlotHandle {
  update(look: AvatarLook, size: number, motion: AvatarMotion, options?: AvatarSlotOptions): void;
  destroy(): void;
}

const slots = new Set<Slot>();
const stills = new Set<Slot>();
const moving = new Set<Slot>();
const gallery = new Set<Slot>();
/** The latest animation-frame time, so changes made outside a frame share the frames' clock. */
let clock = 0;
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

/** Only the New Bot gallery and its preview draw state marks; status avatars keep their plain poses. */
const marked = (slot: Slot) => slot.gallery || slot.follow;

function stillKey(slot: Slot, px: number): string {
  return `${slot.look!.key}|${slot.size}|${px}|${slot.pose}|${marked(slot) ? "marks" : ""}`;
}

function classify(slot: Slot): void {
  if (!slot.look) return;
  const lively = !reducedMotion();
  if (slot.gallery && lively) {
    stills.delete(slot);
    moving.delete(slot);
    gallery.add(slot);
    slot.painted = null;
  } else if (lively && (slot.follow || slot.motion === "idle" || slot.motion === "waking" || slot.motion === "working")) {
    stills.delete(slot);
    gallery.delete(slot);
    moving.add(slot);
    slot.painted = null;
  } else {
    moving.delete(slot);
    gallery.delete(slot);
    if (slot.follow) {
      // A still follower draws, and reports, its leader's current pose.
      slot.pose = leaderOf(slot)?.pose ?? POSE[slot.motion];
      slot.canvas.dataset.pose = slot.pose;
    }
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
    paintAvatar(ctx, slot.size, look, { dpr: px / slot.size, pose: poseAt(slot.pose, STILL_TIME, look.type), sync: true, t: STILL_TIME, effects: marked(slot) });
    portraits.set(key, portrait);
    if (portraits.size > PORTRAIT_LIMIT) portraits.delete(portraits.keys().next().value!);
  } else {
    portraits.delete(key);
    portraits.set(key, portrait);
  }
  slotContext(slot, px)?.drawImage(portrait, 0, 0);
  slot.painted = key;
}

function leaderOf(slot: Slot): Slot | null {
  const lead = slot.follow && slot.key !== null ? slot.source?.leads.get(slot.key) : undefined;
  return lead?.look ? lead : null;
}

const ease = (k: number) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);

function paintMoving(slot: Slot, now: number): void {
  const look = slot.look!, px = Math.round(slot.size * devicePixels()), ctx = slotContext(slot, px);
  if (!ctx) return;
  // A follower takes its leader's motion and keeps its own look and size.
  const lead = leaderOf(slot) ?? slot;
  const t = now / 1000 + lead.phase * 7.3;
  let pose = poseAt(lead.pose, t, look.type);
  if (lead.gallery) {
    const k = Math.min(1, Math.max(0, (now - lead.blendAt) / GALLERY_BLEND_MS));
    if (lead.blendFrom && k < 1) pose = mixPose(poseAt(lead.blendFrom, t, look.type), pose, ease(k));
  } else if (slot.blendFrom && slot.blend < 1) {
    slot.blend = Math.min(1, slot.blend + 1 / BLEND_FRAMES);
    pose = mixPose(poseAt(slot.blendFrom, t, look.type), pose, ease(slot.blend));
  }
  if (slot.follow && slot.canvas.dataset.pose !== lead.pose) slot.canvas.dataset.pose = lead.pose;
  // A gallery portrait keeps one body render: dozens of turning bodies would outgrow the body cache.
  paintAvatar(ctx, slot.size, look, { dpr: px / slot.size, pose, sync: false, t, steadyBody: slot.gallery, effects: marked(slot) });
}

function setPose(slot: Slot, pose: AvatarPose, now = clock): void {
  if (slot.look && pose !== slot.pose) {
    slot.blendFrom = slot.pose;
    slot.blend = 0;
    slot.blendAt = now;
  }
  slot.pose = pose;
  if (slot.gallery) slot.canvas.dataset.pose = pose;
  else if (!slot.follow) delete slot.canvas.dataset.pose;
  if (!slot.gallery || !slot.source || slot.key === null) return;
  for (const follower of slot.source.followers) {
    if (follower.key !== slot.key) continue;
    follower.canvas.dataset.pose = pose;
    if (!moving.has(follower)) classify(follower);
  }
}

const livelyPose = (): AvatarPose => (Math.random() < LIVELY.idle ? "idle" : "working");

function openingBlock(first: boolean): AvatarPose[] {
  const block: AvatarPose[] = Array.from({ length: OPENING_BLOCK }, livelyPose);
  const extra = SPECIAL[Math.floor(Math.random() * SPECIAL.length)]!;
  const states: AvatarPose[] = first ? ["thinking", "done", extra, "sleeping", "failed"] : ["thinking", "done", extra];
  shuffle(Array.from({ length: OPENING_BLOCK }, (_, i) => i)).slice(0, states.length).forEach((at, i) => (block[at] = states[i]!));
  return block;
}

/** A new gallery portrait's pose from the opening mix. A planned rest that lands on a cog waits for the next plush. */
function startPose(slot: Slot, source: MotionSource, cog: boolean): AvatarPose {
  if (source.opened >= source.opening.length) source.opening.push(...openingBlock(source.opened === 0));
  let pose = source.opening[source.opened++]!;
  if ((pose === "sleeping" || pose === "failed") && (cog || source.rests[pose])) {
    if (!source.rests[pose]) source.waiting.add(pose);
    pose = livelyPose();
  } else if (!cog && (pose === "idle" || pose === "working")) {
    const rest = [...source.waiting].find((state) => !source.rests[state]);
    if (rest) {
      source.waiting.delete(rest);
      pose = rest;
    }
  }
  // An opening rest counts from the first frame.
  if (pose === "sleeping" || pose === "failed") source.rests[pose] = { slot, since: -1 };
  return pose;
}

/** On a gallery's first shown frame, whichever part of the grid is in view gets every state: thinking and done at their
 * share, the opening sleeping and blocked plush, and both lively states. Nothing has been painted yet, so nothing jumps. */
function openShown(source: MotionSource, shown: Slot[], now: number): void {
  if (shown.length < 6) return;
  const counts = countPoses(shown), goal = targets(shown.length);
  const assign = (slot: Slot, pose: AvatarPose) => {
    counts.set(slot.pose, counts.get(slot.pose)! - 1);
    counts.set(pose, (counts.get(pose) ?? 0) + 1);
    const painted = slot.paintedAt !== -Infinity;
    setPose(slot, pose, now);
    if (!painted) slot.blendFrom = null;
  };
  // A tile may give up its state while another shown tile keeps it and that state is not short of its share.
  const spare = (slot: Slot) => (counts.get(slot.pose) ?? 0) > ((goal as Partial<Record<AvatarPose, number>>)[slot.pose] ?? 1)
    && slot.pose !== "sleeping" && slot.pose !== "failed";
  for (const rest of ["sleeping", "failed"] as const) {
    if (shown.some((slot) => slot.pose === rest)) continue;
    const plush = shuffle(shown.filter((slot) => slot.look?.kind !== "mech" && spare(slot)))[0];
    if (!plush) continue;
    const away = source.rests[rest]?.slot;
    if (away) setPose(away, livelyPose(), now);
    assign(plush, rest);
    source.rests[rest] = { slot: plush, since: now };
    source.waiting.delete(rest);
  }
  // Thinking and done above their share go back to lively first, so the view stays mostly lively.
  for (const pose of SPECIAL) {
    for (const slot of shuffle(shown.filter((slot) => slot.pose === pose))) {
      if ((counts.get(pose) ?? 0) <= goal[pose]) break;
      assign(slot, livelyPose());
    }
  }
  for (const pose of [...SPECIAL, "idle", "working"] as const) {
    const want = (goal as Partial<Record<AvatarPose, number>>)[pose] ?? 1;
    for (const slot of shuffle(shown.filter(spare))) {
      if ((counts.get(pose) ?? 0) >= want) break;
      if (slot.pose !== pose && spare(slot)) assign(slot, pose);
    }
  }
}

function targets(count: number): Record<Special, number> {
  const least = count >= 6 ? 1 : 0;
  return { thinking: Math.max(least, Math.round(count * SHARE.thinking)), done: Math.max(least, Math.round(count * SHARE.done)) };
}

function countPoses(shown: Slot[]): Map<AvatarPose, number> {
  const counts = new Map<AvatarPose, number>();
  for (const slot of shown) counts.set(slot.pose, (counts.get(slot.pose) ?? 0) + 1);
  return counts;
}

/** The only shown portrait in a special state keeps it a little longer, so the state never leaves the screen. */
function soleSpecial(slot: Slot, counts: Map<AvatarPose, number>): boolean {
  return SPECIAL.includes(slot.pose as Special) && counts.get(slot.pose) === 1;
}

function pickPose(slot: Slot, source: MotionSource, shown: Slot[], now: number): AvatarPose {
  const cog = slot.look?.kind === "mech", counts = countPoses(shown), goal = targets(shown.length);
  let pose: AvatarPose | undefined;
  if (!cog && !source.rests.sleeping && now - source.wokeAt >= SLEEP_AGAIN_MS) pose = "sleeping";
  if (!pose) {
    const short = shuffle(SPECIAL.filter((state) => state !== slot.pose && (counts.get(state) ?? 0) < goal[state]));
    short.sort((a, b) => (counts.get(a) ?? 0) - goal[a] - ((counts.get(b) ?? 0) - goal[b]));
    pose = short[0];
  }
  if (!pose) {
    const weights: [AvatarPose, number][] = [
      ["idle", LIVELY.idle],
      ["working", LIVELY.working],
      ...SPECIAL.map((state): [AvatarPose, number] => [state, SPARE_CHANCE]),
      ["failed", source.rests.failed ? 0 : cog ? FAILED_CHANCE.cog : FAILED_CHANCE.plush],
    ];
    const open = weights.filter(([state, weight]) => state !== slot.pose && weight > 0);
    let roll = Math.random() * open.reduce((sum, [, weight]) => sum + weight, 0);
    pose = (open.find(([, weight]) => (roll -= weight) < 0) ?? open[0]!)[0];
  }
  if (REST_MS[pose]) source.rests[pose] = { slot, since: now };
  return pose;
}

/** One change per frame at most: a resting portrait wakes once its time is up, otherwise the next shown portrait in
 * the round changes. The first round is shuffled; each later round keeps the order with adjacent swaps, so a
 * portrait's turns stay about one round apart and none is starved. */
function rotate(source: MotionSource, shown: Slot[], now: number): void {
  if (!source.mixed) {
    source.mixed = true;
    openShown(source, shown, now);
    return;
  }
  if (wake(source, now)) return;
  const step = Math.min(STEP_MAX_MS, Math.max(STEP_MIN_MS, ROUND_MS / shown.length));
  if (!source.nextAt) source.nextAt = now + step;
  if (now < source.nextAt) return;
  const visible = new Set(shown), counts = countPoses(shown), goal = targets(shown.length);
  joinRound(source, shown);
  let slot: Slot | undefined;
  for (let tries = 0; !slot && tries <= shown.length; tries++) {
    if (source.cursor >= source.order.length) nextRound(source, shown, visible);
    const order = source.order, i = source.cursor;
    // A portrait that changed a moment ago (one that just woke) lets one of the next few go first and keeps its place;
    // so does the last shown in a special state that has not yet waited a round. Holding is firm: when none of
    // them has held long enough, the step tries again next frame.
    const turns = order.slice(i, i + TURN_SWAPS + 1), held = (slot: Slot) => now - slot.blendAt >= HOLD_MS;
    const keeps = (slot: Slot) => soleSpecial(slot, counts) && goal[slot.pose as Special] > 0 && now - slot.blendAt < ROUND_MS;
    const pick = turns.find((slot) => held(slot) && !keeps(slot)) ?? turns.find(held);
    if (!pick) return;
    const at = order.indexOf(pick, i);
    if (at !== i) order.splice(i, 0, ...order.splice(at, 1));
    const next = order[source.cursor++]!;
    if (visible.has(next)) slot = next;
  }
  // Steps keep their own cadence rather than drifting by a frame each time.
  source.nextAt = Math.max(source.nextAt + step, now);
  if (slot) setPose(slot, pickPose(slot, source, shown, now), now);
}

/** Portraits newly in view join the current round at random places among the turns still to come, so none waits
 * for the next round to start. */
function joinRound(source: MotionSource, shown: Slot[]): void {
  if (source.cursor >= source.order.length) return;
  const queued = new Set(source.order);
  for (const slot of shown) {
    if (queued.has(slot)) continue;
    const at = source.cursor + Math.floor(Math.random() * (source.order.length - source.cursor + 1));
    source.order.splice(at, 0, slot);
  }
}

function nextRound(source: MotionSource, shown: Slot[], visible: Set<Slot>): void {
  const kept = source.order.filter((slot) => visible.has(slot));
  const order = kept.length ? kept : shuffle([...shown]);
  // Portraits newly shown join at random places.
  for (const slot of shown) if (!order.includes(slot)) order.splice(Math.floor(Math.random() * (order.length + 1)), 0, slot);
  if (kept.length) {
    for (let i = 0; i + 1 < order.length; i++) {
      if (Math.random() < 0.5) {
        [order[i], order[i + 1]] = [order[i + 1]!, order[i]!];
        i++;
      }
    }
  }
  source.order = order;
  source.cursor = 0;
}

/** Wakes a resting portrait whose time is up, shown or not; true when one woke. */
function wake(source: MotionSource, now: number): boolean {
  for (const pose of ["sleeping", "failed"] as const) {
    const rest = source.rests[pose];
    if (!rest) continue;
    if (rest.since < 0) rest.since = now;
    if (!gallery.has(rest.slot) || rest.slot.pose !== pose) {
      delete source.rests[pose];
      if (pose === "sleeping") source.wokeAt = now;
    } else if (now - rest.since >= REST_MS[pose]!) {
      delete source.rests[pose];
      if (pose === "sleeping") source.wokeAt = now;
      setPose(rest.slot, livelyPose(), now);
      return true;
    }
  }
  return false;
}

function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}

function paintGallery(now: number): boolean {
  const shown = new Map<MotionSource, Slot[]>();
  for (const slot of gallery) {
    if (!slot.look || !slot.canvas.isConnected) {
      gallery.delete(slot);
      continue;
    }
    const source = slot.source ?? looseSource;
    if (!shown.has(source)) shown.set(source, []);
    if (slot.visible && avatarAssetsReady(slot.look.hat)) shown.get(source)!.push(slot);
  }
  const due: Slot[] = [];
  for (const [source, list] of shown) {
    if (!list.length) {
      source.nextAt = 0;
      wake(source, now);
      continue;
    }
    rotate(source, list, now);
    due.push(...list);
  }
  if (!due.length) return false;
  due.sort((a, b) => a.paintedAt - b.paintedAt);
  const started = performance.now();
  let painted = 0;
  for (const slot of due) {
    if (painted === GALLERY_PAINTS || performance.now() - started > GALLERY_BUDGET_MS) break;
    // A change eases at full rate so it stays smooth.
    if (now - slot.paintedAt < (slot.blendFrom && now - slot.blendAt < GALLERY_BLEND_MS ? GALLERY_FRAME_MS.working : GALLERY_FRAME_MS[slot.pose])) continue;
    slot.paintedAt = now;
    painted++;
    guarded(slot, () => paintMoving(slot, now));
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
  clock = now;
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
    // The gallery changes state first, so a following preview paints the same frame.
    if (paintGallery(now)) again = true;
    for (const slot of moving) {
      if (!slot.look || !slot.visible || !slot.canvas.isConnected || !avatarAssetsReady(slot.look.hat)) continue;
      guarded(slot, () => paintMoving(slot, now));
      again = true;
    }
  }
  if (again) requestFrame();
}

export function mountAvatarSlot(canvas: HTMLCanvasElement): AvatarSlotHandle | null {
  if (!canvas2dSupported()) return null;
  listen();
  const slot: Slot = {
    canvas, look: null, size: 0, motion: "still", gallery: false, source: null, key: null, follow: false, blendAt: -Infinity,
    paintedAt: -Infinity, visible: !observer, phase: 0, painted: null, pose: "idle", blendFrom: null, blend: 1,
  };
  const unlink = () => {
    if (slot.source && slot.key !== null && slot.source.leads.get(slot.key) === slot) slot.source.leads.delete(slot.key);
    slot.source?.followers.delete(slot);
  };
  slots.add(slot);
  if (observer) {
    observed.set(canvas, slot);
    observer.observe(canvas);
  }
  return {
    update(look, size, motion, options = {}) {
      const isGallery = options.gallery ?? false, source = options.link?.source ?? null, key = options.link?.key ?? null;
      // An equal avatar from a fresh object keeps its portrait, and a gallery portrait its current state.
      if (slot.look?.key === look.key && slot.size === size && slot.motion === motion && slot.gallery === isGallery
        && slot.source === source && slot.key === key) return;
      if (slot.source !== source || slot.key !== key || slot.gallery !== isGallery) {
        unlink();
        slot.source = source;
        slot.key = key;
        slot.follow = !isGallery && source !== null;
        if (source && key !== null) {
          if (isGallery) source.leads.set(key, slot);
          else source.followers.add(slot);
        }
      }
      // Gallery portraits start at their own random moment; other portraits follow their avatar.
      if (isGallery && !slot.gallery) slot.phase = Math.random();
      else if (!isGallery) slot.phase = phaseOf(look.key);
      if (slot.motion !== motion || slot.gallery !== isGallery || !slot.look) {
        slot.gallery = isGallery;
        setPose(slot, isGallery ? startPose(slot, source ?? looseSource, look.kind === "mech") : POSE[motion]);
      }
      slot.look = look;
      slot.size = size;
      slot.motion = motion;
      classify(slot);
      // A new leader appears under a follower's key: the follower picks it up.
      if (isGallery && source && key !== null) for (const follower of source.followers) if (follower.key === key) classify(follower);
    },
    destroy() {
      slots.delete(slot);
      stills.delete(slot);
      moving.delete(slot);
      gallery.delete(slot);
      unlink();
      observer?.unobserve(canvas);
    },
  };
}

/** Scheduler state for tests and diagnostics. */
export function avatarRuntimeSnapshot(): { mounted: number; moving: number; ambient: number; queued: number; frameRequested: boolean } {
  return { mounted: slots.size, moving: moving.size, ambient: gallery.size, queued: stills.size, frameRequested: frame !== 0 };
}
