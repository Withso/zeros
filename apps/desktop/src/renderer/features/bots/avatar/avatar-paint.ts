// Procedural canvas-2D avatar renderer, no WebGL. A body is rasterised from
// its outline into an exact distance field, inflated (plush) or bevelled
// (mech) into a height map, then shaded per pixel with matcaps; fabric adds
// combed fur. Bodies are cached per yaw step; the face, display, glasses and
// extras are drawn per frame in the head's own frame so they follow motion.

import {
  ACCENT_COLORS,
  GLOW_COLORS,
  avatarKey,
  defaultFrame,
  isMech,
  type AccentColor,
  type AvatarGlasses,
  type AvatarHat,
  type AvatarKind,
  type AvatarShading,
  type AvatarType,
  type BotAvatarConfig,
  type EyeShape,
} from "./avatar-config";
import {
  getFur,
  getMatcap,
  getSprite,
  makeCanvas,
  SPRITE_META,
  type Matcap,
  type Point,
  type SpriteName,
} from "./avatar-assets";
import { FAMILIES, type FaceSpec, type Family, type FamilyMotion } from "./avatar-families";

type Surface = OffscreenCanvas | HTMLCanvasElement;
export type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
type Rgb = [number, number, number];

/** Saved Bots use idle, working, sleeping and failed; the New Bot gallery also shows needs, thinking and done. */
export type AvatarPose = "idle" | "working" | "needs" | "thinking" | "sleeping" | "done" | "failed";
/** A state's mark beside the head, drawn only for New Bot gallery portraits. */
export type PoseMark = "alert" | "dots" | "spark" | "sweat" | "z";

/** Everything a portrait depends on: the saved appearance plus the theme. */
export interface AvatarLook {
  key: string;
  type: AvatarType;
  kind: AvatarKind;
  color: string;
  shading: AvatarShading;
  eyeShape: EyeShape;
  blush: boolean;
  hat: AvatarHat;
  accessory: AccentColor;
  glasses: AvatarGlasses;
  frame: AccentColor;
  glowColor: string;
  theme: "dark" | "light";
}

export function lookFor(avatar: BotAvatarConfig, theme: "dark" | "light"): AvatarLook {
  const common = { key: `${avatarKey(avatar)}|${theme}`, type: avatar.type, color: avatar.color, shading: avatar.shading, theme };
  if (isMech(avatar)) {
    return { ...common, kind: "mech", eyeShape: "cute", blush: false, hat: "none", accessory: ACCENT_COLORS[0], glasses: "none", frame: ACCENT_COLORS[0], glowColor: avatar.glowColor };
  }
  return {
    ...common, kind: "plush", eyeShape: avatar.eyeShape, blush: avatar.blush, hat: avatar.hat,
    accessory: avatar.accessory, glasses: avatar.glasses, frame: avatar.frame, glowColor: GLOW_COLORS[0],
  };
}

function context(surface: Surface, willReadFrequently = false): Ctx {
  const ctx = (typeof OffscreenCanvas !== "undefined" && surface instanceof OffscreenCanvas
    ? surface.getContext("2d", { willReadFrequently })
    : (surface as HTMLCanvasElement).getContext("2d", { willReadFrequently })) as Ctx | null;
  if (!ctx) throw new Error("2D canvas unavailable");
  return ctx;
}

const TAU = Math.PI * 2;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s = (s ^ (s << 13)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ (s << 5)) >>> 0;
    return s / 4294967296;
  };
}
function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* ── Distance field ─────────────────────────────────────────── */

/** Squared distance from each inside pixel to the nearest outside pixel. */
function edt(inside: Uint8Array, w: number, h: number): Float64Array {
  const INF = 1e20, m = Math.max(w, h);
  const f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
  const g = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = inside[i] ? INF : 0;
  const pass = (n: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s: number;
      for (;;) {
        const r = v[k];
        s = (f[q] + q * q - (f[r] + r * r)) / (2 * q - 2 * r);
        if (s <= z[k] && k > 0) {
          k--;
          continue;
        }
        if (s <= z[k]) k--;
        break;
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
      if (k < 0) k = 0;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      const r = v[k];
      d[q] = (q - r) * (q - r) + f[r];
    }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    pass(h);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = g[y * w + x];
    pass(w);
    for (let x = 0; x < w; x++) g[y * w + x] = d[x];
  }
  return g;
}

interface Geometry {
  W: number;
  M: number;
  ppu: number;
  /** Signed distance in units, positive inside. */
  sd: Float32Array;
  maxd: number;
  path: Path2D;
  top: (number | null)[];
  spans: Map<number, Point>;
}

const geometryCache = new Map<string, Geometry>();
const GEOMETRY_LIMIT = 64;

function geometry(type: AvatarType, ppu: number): Geometry {
  const key = `${type}@${ppu.toFixed(3)}`;
  const hit = geometryCache.get(key);
  if (hit) return hit;
  const F = FAMILIES[type], M = 14, W = Math.ceil((100 + 2 * M) * ppu), N = W * W;
  const cv = makeCanvas(W, W), cx = context(cv, true);
  cx.setTransform(ppu, 0, 0, ppu, M * ppu, M * ppu);
  const path = new Path2D();
  F.draw(path);
  cx.fillStyle = rgbs(WHITE);
  cx.fill(path, "nonzero");
  const a = cx.getImageData(0, 0, W, W).data;
  const ins = new Uint8Array(N);
  for (let i = 0; i < N; i++) ins[i] = a[i * 4 + 3] > 127 ? 1 : 0;
  const close = (F.close ?? 0) * ppu, open = (F.round ?? 0) * ppu;
  if (close > 0.5) {
    const out = new Uint8Array(N);
    for (let i = 0; i < N; i++) out[i] = ins[i] ? 0 : 1;
    const dOut = edt(out, W, W), dil = new Uint8Array(N);
    for (let i = 0; i < N; i++) dil[i] = dOut[i] <= close * close ? 1 : 0;
    const dIn = edt(dil, W, W);
    for (let i = 0; i < N; i++) ins[i] = dIn[i] > close * close ? 1 : 0;
  }
  if (open > 0.5) {
    const dIn = edt(ins, W, W), er = new Uint8Array(N);
    for (let i = 0; i < N; i++) er[i] = dIn[i] > open * open ? 0 : 1;
    const dOut = edt(er, W, W);
    for (let i = 0; i < N; i++) ins[i] = dOut[i] <= open * open ? 1 : 0;
  }
  const dIn = edt(ins, W, W), outM = new Uint8Array(N);
  for (let i = 0; i < N; i++) outM[i] = ins[i] ? 0 : 1;
  const dOut = edt(outM, W, W);
  const sd = new Float32Array(N);
  let maxd = 0;
  for (let i = 0; i < N; i++) {
    sd[i] = ins[i] ? (Math.sqrt(dIn[i]) - 0.5) / ppu : -(Math.sqrt(dOut[i]) - 0.5) / ppu;
    if (sd[i] > maxd) maxd = sd[i];
  }
  const top: (number | null)[] = [];
  for (let x = 0; x < W; x++) {
    let t = -1;
    for (let y = 0; y < W; y++) {
      if (sd[y * W + x] > 0) {
        t = y;
        break;
      }
    }
    top.push(t < 0 ? null : t / ppu - M);
  }
  const g: Geometry = { W, M, ppu, sd, maxd, path, top, spans: new Map() };
  geometryCache.set(key, g);
  if (geometryCache.size > GEOMETRY_LIMIT) geometryCache.delete(geometryCache.keys().next().value!);
  return g;
}

/** Separable box blur; removes medial-axis creases from distance-based heights. */
function boxBlur(a: Float32Array, W: number, radius: number, passes = 3): void {
  const r = Math.max(1, Math.round(radius)), t = new Float32Array(a.length), n = 2 * r + 1;
  for (let k = 0; k < passes; k++) {
    for (let y = 0; y < W; y++) {
      let acc = 0;
      const o = y * W;
      for (let x = -r; x <= r; x++) acc += a[o + clamp(x, 0, W - 1)];
      for (let x = 0; x < W; x++) {
        t[o + x] = acc / n;
        acc += a[o + Math.min(W - 1, x + r + 1)] - a[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += t[clamp(y, 0, W - 1) * W + x];
      for (let y = 0; y < W; y++) {
        a[y * W + x] = acc / n;
        acc += t[Math.min(W - 1, y + r + 1) * W + x] - t[Math.max(0, y - r) * W + x];
      }
    }
  }
}
function blurRect(a: Float32Array, w: number, h: number, radius: number): void {
  if (radius < 1) return;
  const r = Math.round(radius), t = new Float32Array(a.length), n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let acc = 0;
    const o = y * w;
    for (let x = -r; x <= r; x++) acc += a[o + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      t[o + x] = acc / n;
      acc += a[o + Math.min(w - 1, x + r + 1)] - a[o + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += t[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      a[y * w + x] = acc / n;
      acc += t[Math.min(h - 1, y + r + 1) * w + x] - t[Math.max(0, y - r) * w + x];
    }
  }
}

function sdRR(px: number, py: number, cx: number, cy: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(px - cx) - hw + r, qy = Math.abs(py - cy) - hh + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}

const EYE_SIZE: Record<AvatarKind, number> = { plush: 1, mech: 1.08 };
/** Per-material inflation chosen in review. */
const PUFF: Record<AvatarShading, number> = { fabric: 1, plastic: 1.1, crisp: 1.12, smooth: 1.08, flat: 0.96 };
const LIGHT = 300;

function gapU(face: FaceSpec, kind: AvatarKind): number {
  if (kind === "mech") return face.gap;
  return Math.max(face.cg || face.gap * 1.32, face.rx * face.s * EYE_SIZE.plush * 1.28 * 4.5);
}

function heightAt(F: Family, g: Geometry, sdv: number, ux: number, uy: number, look: AvatarLook): number {
  if (sdv <= 0) return 0;
  const puff = PUFF[look.shading];
  let h: number;
  if (F.kind === "plush" || look.shading === "fabric") {
    const e = clamp(sdv / (11 * puff), 0, 1);
    h = Math.sqrt(1 - (1 - e) * (1 - e)) * 11 * puff;
  } else {
    const b = 6.5, e = clamp(sdv / b, 0, 1);
    h = Math.sin((e * Math.PI) / 2) * b * 0.9 + Math.min(sdv / g.maxd, 1) * 1.2;
  }
  if (F.cap) {
    const [x, y, w, hh, r] = F.cap;
    const s = sdRR(ux, uy, x + w / 2, y + hh / 2, w / 2, hh / 2, r), qx = (ux - x - w / 2) / (w / 2), qy = (uy - y - hh / 2) / (hh / 2);
    h += smooth(3, -4, s) * (6 - 1.8 * (1 - clamp(qx * qx + qy * qy, 0, 1)));
  }
  const D = F.disp;
  if (D) {
    const s = sdRR(ux, uy, D.x, D.y, D.w / 2 + 2.2, D.h / 2 + 2.2, D.r + 2);
    h -= smooth(1.2, -2.2, s) * 3.2;
  }
  if (F.holes) {
    for (const [hx, hy, hr] of F.holes) {
      if (hr) h -= smooth(1.1, -1.1, Math.hypot(ux - hx, uy - hy) - hr) * 3;
    }
  }
  return h;
}

/* ── Colour ──────────────────────────────────────────────────── */

const toLin = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  toLin[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LUT = new Uint8Array(4097);
for (let i = 0; i <= 4096; i++) {
  const c = i / 4096;
  LUT[i] = Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
}
const enc = (v: number) => LUT[(clamp(v, 0, 1) * 4096) | 0];
function hex(color: string): Rgb {
  const n = parseInt(color.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/** sRGB to HSL and back; at identity it snaps lightness to the renderer's ceiling. */
function adjust(c: Rgb, bri = 1): Rgb {
  const [r, g, b] = c.map((v) => v / 255) as Rgb;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0, l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  h = (h + 1) % 1;
  s = clamp(s, 0, 1);
  l = clamp(l * bri, 0, 0.98);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t0: number) => {
    const t = (t0 + 1) % 1;
    return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((v) => Math.round(v * 255)) as Rgb;
}
/** Canvas colours are computed per pixel, so this is the one place a style string is built. */
const rgbs = (c: readonly number[], a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const WHITE: Rgb = [255, 255, 255], BLACK: Rgb = [0, 0, 0], BLUSH: Rgb = [255, 112, 138], GLINT: Rgb = [200, 230, 255];
const luma = (c: readonly number[]) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
const bodyRgb = (look: AvatarLook) => adjust(hex(look.color));

/* ── Body render, cached per yaw step ────────────────────────── */

interface BodyRender {
  cv: Surface;
  M: number;
  ppu: number;
  g: Geometry;
}

const bodyCache = new Map<string, BodyRender>();
const bodyGroups = new Map<string, Map<number, BodyRender>>();
const bodyQueue = new Map<string, () => void>();
const BODY_LIMIT = 200;
let bodyTimer = 0;

const bodyKey = (look: AvatarLook, ppu: number) =>
  [look.type, look.shading, look.color, look.theme, getMatcap(look.shading) ? 1 : 0, getFur() ? 1 : 0, ppu.toFixed(3)].join("|");

function storeBody(group: string, key: string, yaw: number, b: BodyRender): BodyRender {
  bodyCache.set(key, b);
  let g = bodyGroups.get(group);
  if (!g) bodyGroups.set(group, (g = new Map()));
  g.set(yaw, b);
  if (bodyCache.size > BODY_LIMIT) {
    const oldest = bodyCache.keys().next().value!;
    bodyCache.delete(oldest);
    const i = oldest.lastIndexOf("|"), gg = bodyGroups.get(oldest.slice(0, i));
    if (gg) {
      gg.delete(Number(oldest.slice(i + 1)));
      if (!gg.size) bodyGroups.delete(oldest.slice(0, i));
    }
  }
  return b;
}

function scheduleBodies(): void {
  if (bodyTimer) return;
  const work = (deadline?: IdleDeadline) => {
    bodyTimer = 0;
    const t0 = performance.now();
    for (const [key, job] of bodyQueue) {
      bodyQueue.delete(key);
      if (!bodyCache.has(key)) job();
      if (performance.now() - t0 > 12 || (deadline && deadline.timeRemaining() < 2)) break;
    }
    if (bodyQueue.size) scheduleBodies();
  };
  bodyTimer = typeof requestIdleCallback !== "undefined"
    ? requestIdleCallback(work)
    : window.setTimeout(() => work(), 16);
}

/** A missing yaw step renders in idle time and the nearest cached step
 * stands in, so a turn never stalls a frame. */
function body(look: AvatarLook, ppu: number, yaw: number, sync: boolean): BodyRender {
  const yb = Number((Math.round(yaw / 0.06) * 0.06).toFixed(2)), group = bodyKey(look, ppu), key = `${group}|${yb}`;
  const hit = bodyCache.get(key);
  if (hit) return hit;
  const g = bodyGroups.get(group);
  if (g && g.size && !sync) {
    if (!bodyQueue.has(key)) {
      bodyQueue.set(key, () => storeBody(group, key, yb, renderBody(look, ppu, yb)));
      scheduleBodies();
    }
    let best: BodyRender | null = null, bd = Infinity;
    for (const [y, b] of g) {
      const d = Math.abs(y - yb);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    if (best) return best;
  }
  return storeBody(group, key, yb, renderBody(look, ppu, yb));
}

function renderBody(look: AvatarLook, ppu: number, yaw: number): BodyRender {
  const F = FAMILIES[look.type], g = geometry(look.type, ppu), W = g.W, M = g.M, N = W * W;
  const tiny = ppu * 100 < 40, mat = look.shading, fabric = mat === "fabric", soft = F.kind === "plush" || fabric;
  const puff = PUFF[mat];
  const H = new Float32Array(N);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      H[i] = heightAt(F, g, g.sd[i], x / ppu - M, y / ppu - M, look);
    }
  }
  if (soft) {
    // A broad inflated dome, heavily smoothed so it never shows ridges.
    const dome = new Float32Array(N);
    for (let i = 0; i < N; i++) dome[i] = g.sd[i] > 0 ? Math.sqrt(clamp(g.sd[i] / g.maxd, 0, 1)) : 0;
    boxBlur(dome, W, g.maxd * ppu * 0.28);
    for (let i = 0; i < N; i++) if (g.sd[i] > 0) H[i] += dome[i] * g.maxd * 0.75 * puff;
  }
  boxBlur(H, W, Math.max(1, ppu * (soft ? 1.6 : 0.7)), 2);
  for (let i = 0; i < N; i++) if (g.sd[i] <= 0) H[i] = 0;
  const base = bodyRgb(look).map((v) => toLin[v]) as Rgb;
  const la = ((LIGHT - 90) * Math.PI) / 180;
  let L: Rgb = [Math.cos(la) * 0.62, Math.sin(la) * 0.62, 0.58];
  const ln = Math.hypot(...L);
  L = L.map((v) => v / ln) as Rgb;
  const yc = Math.cos(-yaw * 0.5), ys = Math.sin(-yaw * 0.5);
  L = [L[0] * yc + L[2] * ys, L[1], -L[0] * ys + L[2] * yc];
  const Rim: Point = [Math.cos(la + Math.PI * 0.72), Math.sin(la + Math.PI * 0.72)];
  const img = new ImageData(W, W), d = img.data, R = rng(hash(look.type) ^ 77);
  const grainAmt = fabric ? 0.07 : mat === "flat" ? 0.012 : 0.02;
  const noise = new Float32Array(N);
  for (let i = 0; i < N; i++) noise[i] = R() - 0.5;
  const dark = look.theme === "light" ? 0 : 1;
  const mc = getMatcap(mat), fur = getFur();
  const lr = (-(LIGHT - 300) * Math.PI) / 180, lc = Math.cos(lr), ls = Math.sin(lr);
  const D = F.disp;
  const furAt = (u: number, v: number) => {
    const n = fur!.n, x = (((u % n) + n) % n) | 0, y = (((v % n) + n) % n) | 0;
    return fur!.h[y * n + x];
  };
  for (let y = 1; y < W - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x, s = g.sd[i];
      if (s < -1 / ppu) continue;
      const cov = clamp(s * ppu + 0.5, 0, 1);
      let nx = -(H[i + 1] - H[i - 1]) * ppu * 0.5, ny = -(H[i + W] - H[i - W]) * ppu * 0.5, nz = 1;
      let furH = 0.5;
      if (fabric) {
        if (fur && !tiny) {
          const k = fur.n / 26, u = ((x / ppu) * k), v = ((y / ppu) * k);
          furH = furAt(u, v);
          nx -= (furAt(u + 1, v) - furAt(u - 1, v)) * 1.1;
          ny -= (furAt(u, v + 1) - furAt(u, v - 1)) * 1.1;
        } else {
          nx += noise[i] * 0.5;
          ny += noise[i + 1 < N ? i + 1 : i] * 0.5;
        }
      }
      const nl = Math.hypot(nx, ny, nz);
      nx /= nl;
      ny /= nl;
      nz /= nl;
      const uy = y / ppu - M, ux = x / ppu - M;
      const alb = base;
      let inScreen = 0;
      if (D) inScreen = smooth(0.6, -0.6, sdRR(ux, uy, D.x, D.y, D.w / 2, D.h / 2, D.r));
      let holeIn = 0;
      if (F.holes) {
        for (const [hx, hy, hr] of F.holes) if (hr) holeIn = Math.max(holeIn, smooth(0.2, -0.9, Math.hypot(ux - hx, uy - hy) - hr));
      }
      const nd = nx * L[0] + ny * L[1] + nz * L[2];
      const rimEdge = Math.pow(1 - nz, 1.6), rimDir = Math.max(0, (nx * Rim[0] + ny * Rim[1]) / (Math.hypot(nx, ny) + 1e-5));
      const hy2 = H[i] / (g.maxd + 1e-3);
      let r: number, gg: number, bb: number;
      if (mc) {
        // Matcap lookup by view-space normal, rotated with the light; hard
        // materials stay inside the disc and skip its dark terminator band.
        const vx = nx * yc - nz * ys;
        let rx = vx * lc - ny * ls, ry = vx * ls + ny * lc;
        const rmax = fabric ? 0.97 : mat === "crisp" ? 0.8 : 0.86;
        if (!fabric) {
          rx *= 0.92;
          ry *= 0.92;
        }
        const rl2 = Math.hypot(rx, ry);
        if (rl2 > rmax) {
          rx *= rmax / rl2;
          ry *= rmax / rl2;
        }
        const mx = clamp((rx * 0.5 + 0.5) * (mc.w - 1), 0, mc.w - 1) | 0, my = clamp((ry * 0.5 + 0.5) * (mc.w - 1), 0, mc.w - 1) | 0, j = (my * mc.w + mx) * 4;
        const k = 1 / toLin[204], vg = 1.06 - 0.14 * clamp((uy - 14) / 76, 0, 1), ao = (0.7 + 0.3 * clamp(hy2 * 2.2, 0, 1)) * vg;
        const m0 = toLin[mc.d[j]] * k * ao, m1 = toLin[mc.d[j + 1]] * k * ao, m2 = toLin[mc.d[j + 2]] * k * ao;
        const lift = fabric ? 1.04 : 1.16;
        r = alb[0] * m0 * lift;
        gg = alb[1] * Math.pow(m1, fabric ? 1.15 : 1) * lift;
        bb = alb[2] * Math.pow(m2, fabric ? 1.2 : 1) * lift;
        if (!fabric && mat !== "flat") {
          // Highlights only on raised surfaces, never in crevices.
          const spec = Math.max(0, Math.min(m0, m1, m2) - 1) * 0.9 * clamp(hy2 * 3, 0, 1);
          r += spec;
          gg += spec;
          bb += spec;
        }
        if (!fabric) {
          const rimL = rimEdge * (0.5 + 0.5 * rimDir) * (mat === "flat" ? 0 : 0.12);
          r += rimL;
          gg += rimL;
          bb += rimL * 1.04;
        }
        if (fabric) {
          const rim = rimEdge * rimDir * 0.8;
          r += rim * (alb[0] * 0.6 + 0.35);
          gg += rim * (alb[1] * 0.6 + 0.24);
          bb += rim * (alb[2] * 0.6 + 0.12);
        }
      } else {
        let dif: number, spec = 0, amb: number, sheen = 0;
        const hx = L[0], hy = L[1], hz = L[2] + 1, hl = Math.hypot(hx, hy, hz), nh = (nx * hx + ny * hy + nz * hz) / hl;
        if (fabric) {
          dif = clamp((nd + 0.38) / 1.38, 0, 1);
          dif = dif * dif * (3 - 2 * dif);
          amb = 0.16;
          sheen = rimEdge * (0.25 + 0.75 * rimDir) * 0.85;
        } else if (mat === "plastic") {
          dif = clamp((nd + 0.15) / 1.15, 0, 1);
          amb = 0.16;
          spec = Math.pow(clamp(nh, 0, 1), 90) * 1.4 + Math.pow(clamp(nh, 0, 1), 12) * 0.1;
          sheen = Math.pow(1 - nz, 3) * 0.35;
        } else if (mat === "crisp") {
          dif = smooth(0.2, 0.28, nd) * 0.7 + 0.3 * clamp(nd, 0, 1);
          amb = 0.22;
          spec = smooth(0.955, 0.965, nh) * 0.9;
        } else if (mat === "smooth") {
          dif = clamp((nd + 0.4) / 1.4, 0, 1);
          amb = 0.2;
          spec = Math.pow(clamp(nh, 0, 1), 14) * 0.28;
          sheen = Math.pow(1 - nz, 2.5) * 0.18;
        } else {
          dif = 0.86 + 0.14 * clamp(nd, 0, 1);
          amb = 0;
        }
        const vg = mat === "flat" ? 1 : 1.08 - 0.2 * clamp((uy - 14) / 76, 0, 1);
        const ao = vg * (mat === "flat" ? 0.9 + 0.1 * clamp(hy2 * 3, 0, 1) : 0.62 + 0.38 * clamp(hy2 * 2.2, 0, 1));
        const sh = fabric ? 1.25 : 1;
        const lit = (dif + amb) * ao;
        r = alb[0] * lit * (fabric ? 1 + (1 - dif) * 0.05 : 1);
        gg = alb[1] * Math.pow(lit, sh);
        bb = alb[2] * Math.pow(lit, sh * 1.06);
        const sc = fabric ? [0.55 + alb[0] * 0.9, 0.42 + alb[1] * 0.8, 0.28 + alb[2] * 0.7] : [1, 1, 1];
        const sk = fabric ? 0.55 : 1;
        r += sheen * sc[0] * sk + spec;
        gg += sheen * sc[1] * sk + spec;
        bb += sheen * sc[2] * sk + spec * 0.98;
        if (!fabric && mat !== "flat") {
          const env = clamp(-ny * 0.5 + 0.5, 0, 1) * 0.06 * (1 - nz * 0.6);
          r += env;
          gg += env;
          bb += env * 1.08;
        }
      }
      if (inScreen > 0 && D) {
        // Dark glass with a soft top reflection.
        const gl = 0.012 + 0.05 * smooth(D.y - D.h / 2 + 2, D.y - D.h / 2 - 3, uy) * (look.theme === "light" ? 1.2 : 1);
        r = lerp(r, gl, inScreen);
        gg = lerp(gg, gl * 1.05, inScreen);
        bb = lerp(bb, gl * 1.25, inScreen);
      }
      if (holeIn > 0) {
        const k = 1 - holeIn * 0.85;
        r *= k;
        gg *= k;
        bb *= k;
      }
      const gr = (1 + noise[i] * grainAmt * (tiny ? 0.3 : 1)) * (fabric && fur && !tiny ? 0.8 + 0.4 * furH : 1);
      const j = i * 4;
      d[j] = enc(r * gr);
      d[j + 1] = enc(gg * gr);
      d[j + 2] = enc(bb * gr);
      d[j + 3] = cov * 255;
    }
  }
  const cv = makeCanvas(W, W), cx = context(cv);
  const flat = makeCanvas(W, W);
  context(flat).putImageData(img, 0, 0);
  if (fabric && !tiny) furPass(cx, flat, g, H, ppu, base, Rim, R, dark);
  else {
    if (fabric) {
      cx.globalAlpha = 0.5;
      cx.filter = `blur(${Math.max(0.6, ppu * 0.7)}px)`;
      cx.drawImage(flat, 0, 0);
      cx.filter = "none";
      cx.globalAlpha = 1;
    }
    cx.drawImage(flat, 0, 0);
  }
  return { cv, M, ppu, g };
}

function furPass(cx: Ctx, flat: Surface, g: Geometry, H: Float32Array, ppu: number, base: Rgb, Rim: Point, R: () => number, dark: number): void {
  const W = g.W, src = context(flat, true).getImageData(0, 0, W, W).data;
  const len = ppu;
  // Soft halo: light scatters through the pile at the silhouette.
  cx.save();
  cx.globalAlpha = 0.55;
  cx.filter = `blur(${(1.6 * len).toFixed(1)}px)`;
  cx.drawImage(flat, 0, 0);
  cx.restore();
  cx.drawImage(flat, 0, 0);
  const mid = base.map((v) => enc(v * 0.78));
  const col = (x: number, y: number, k = 1, add = 0, m = 0) => {
    const j = (clamp(y | 0, 0, W - 1) * W + clamp(x | 0, 0, W - 1)) * 4;
    const c0 = lerp(src[j], mid[0], m), c1 = lerp(src[j + 1], mid[1], m), c2 = lerp(src[j + 2], mid[2], m);
    return [Math.min(255, c0 * k + add), Math.min(255, c1 * k + add * 0.8), Math.min(255, c2 * k + add * 0.55)];
  };
  cx.lineCap = "round";
  // Interior pile: short combed strokes, light and dark.
  const n = Math.round((g.maxd * g.maxd * 3.2 * (ppu * ppu)) / 4);
  for (let k = 0; k < n; k++) {
    const x = R() * W, y = R() * W, i = (y | 0) * W + (x | 0), s = g.sd[i];
    if (s < 1.2) continue;
    const nx = -(H[i + 1] - H[i - 1]), ny = -(H[i + W] - H[i - W]), nl = Math.hypot(nx, ny) + 1e-4;
    const out = Math.min(1, nl * 0.8), dx = (nx / nl) * out * 0.6 + (R() - 0.5) * 0.5, dy = (ny / nl) * out * 0.6 + 0.55 + (R() - 0.5) * 0.3, dl = Math.hypot(dx, dy);
    const l = len * (1.4 + R() * 1.6) * 0.5, lit = R() < 0.5;
    cx.strokeStyle = rgbs(col(x, y, lit ? 1.18 : 0.8), lit ? 0.32 : 0.26);
    cx.lineWidth = Math.max(0.5, ppu * 0.32);
    cx.beginPath();
    cx.moveTo(x, y);
    cx.lineTo(x + (dx / dl) * l, y + (dy / dl) * l);
    cx.stroke();
  }
  // Edge fringe: strands leave the silhouette along the normal and droop with gravity.
  const edges: number[] = [];
  for (let y = 1; y < W - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const s = g.sd[y * W + x];
      if (s > 0 && s < (1.1 / ppu) * 1.2 + 0.3) edges.push(y * W + x);
    }
  }
  const m = Math.min(edges.length * 1.6, 9000);
  for (let k = 0; k < m; k++) {
    const i = edges[(R() * edges.length) | 0], x = i % W, y = (i / W) | 0;
    let nx = g.sd[i - 1] - g.sd[i + 1], ny = g.sd[i - W] - g.sd[i + W];
    const nl = Math.hypot(nx, ny) + 1e-5;
    nx /= nl;
    ny /= nl;
    const rim = Math.max(0, nx * Rim[0] + ny * Rim[1]);
    const l = len * (0.8 + R() * 1.7) * (1 - 0.35 * Math.max(0, -ny)), gx = nx + (R() - 0.5) * 0.7, gy = ny + 0.35 + (R() - 0.5) * 0.4;
    const sx = x - nx * len * 0.6, sy = y - ny * len * 0.6;
    const lum = (src[(y * W + x) * 4] + src[(y * W + x) * 4 + 1]) / 510;
    cx.strokeStyle = rgbs(col(x - nx * 2, y - ny * 2, 0.98 + rim * 0.25, rim * 70 * (dark ? 1 : 0.6), 0.45), (0.22 + R() * 0.26) * (0.55 + 0.45 * Math.min(1, lum * 2.2 + rim)));
    cx.lineWidth = Math.max(0.45, ppu * (0.22 + R() * 0.2));
    cx.beginPath();
    cx.moveTo(sx, sy);
    cx.quadraticCurveTo(sx + gx * l * 0.6, sy + gy * l * 0.5, sx + gx * l, sy + (gy + 0.25) * l);
    cx.stroke();
  }
}

/* ── Motion: seamless state loops ────────────────────────────── */

export interface PoseFrame {
  y: number;
  sx: number;
  sy: number;
  roll: number;
  yaw: number;
  pitch: number;
  gx: number;
  gy: number;
  blink: number;
  lid: number;
  eye: "open" | "closed" | "sad" | "happy";
  open: number;
  glow: number;
  scan: number | null;
  brow: number;
  spin: number;
  bl: number;
  bs: number;
  fx: PoseMark | null;
  /** The mark's progress through its loop, 0 to 1. */
  fxT: number;
}

const PERIOD: Record<AvatarPose, number> = { idle: 8, working: 2.4, needs: 2.4, thinking: 4, sleeping: 6, done: 3.2, failed: 4.8 };
const easeIo = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const bump = (t: number, a: number, b: number) => (t > a && t < b ? Math.sin(((t - a) / (b - a)) * Math.PI) : 0);
function blinkAt(t: number, at: number, dur = 0.2): number {
  const x = (t - at) / dur;
  if (x <= 0 || x >= 1) return 0;
  return x < 0.35 ? easeIo(x / 0.35) : x < 0.5 ? 1 : 1 - easeOut((x - 0.5) / 0.5);
}
/** Anticipation, rise, fall, land. */
function hop(t: number, a: number, d: number, hgt: number): { y: number; sx: number; sy: number } {
  const x = (t - a) / d;
  if (x <= 0 || x >= 1) return { y: 0, sx: 1, sy: 1 };
  if (x < 0.18) {
    const k = easeIo(x / 0.18);
    return { y: 0, sx: 1 + 0.1 * k, sy: 1 - 0.12 * k };
  }
  if (x < 0.82) {
    const u = (x - 0.18) / 0.64, y = 4 * u * (1 - u), st = Math.sin(u * Math.PI), e = easeOut(Math.min(1, u / 0.16)), fl = Math.min(1, (1 - u) / 0.12);
    return { y: -hgt * y, sx: lerp(1.1, 1 - 0.05 * (1 - st) * (u < 0.5 ? 1 : fl), e), sy: lerp(0.88, 1 + 0.07 * (1 - st) * (u < 0.5 ? 1 : 0.6 * fl), e) };
  }
  const k = Math.sin(((x - 0.82) / 0.18) * Math.PI);
  return { y: 0, sx: 1 + 0.09 * k, sy: 1 - 0.1 * k };
}

export function poseAt(state: AvatarPose, t: number, type: AvatarType): PoseFrame {
  const P = PERIOD[state], u = ((t % P) + P) % P;
  const p: PoseFrame = { y: 0, sx: 1, sy: 1, roll: 0, yaw: 0, pitch: 0, gx: 0, gy: 0, blink: 0, lid: 0, eye: "open", open: 1, glow: 1, scan: null, brow: 0, spin: 0, bl: 0.36, bs: 1, fx: null, fxT: u / P };
  const br = Math.sin((u / P) * TAU * (state === "idle" ? 2 : 1));
  const w1 = Math.sin((u / P) * TAU), w2 = Math.sin((u / P) * TAU * 2);
  if (state === "idle") {
    p.sy = 1 + 0.016 * br;
    p.sx = 1 - 0.008 * br;
    const look = easeIo(clamp((u - 1.4) / 0.35, 0, 1)) - easeIo(clamp((u - 3.1) / 0.4, 0, 1)) * 2 + easeIo(clamp((u - 5.0) / 0.4, 0, 1));
    p.gx = look * 0.8;
    p.yaw = look * 0.34;
    p.roll = look * -0.03;
    p.gy = -0.1 * bump(u, 5.6, 7.6);
    p.blink = Math.max(blinkAt(u, 0.7), blinkAt(u, 3.5), blinkAt(u, 3.78, 0.18), blinkAt(u, 6.4));
    const j = hop(u, 7.0, 0.9, 7);
    p.y = j.y;
    p.sx *= j.sx;
    p.sy *= j.sy;
    p.bl = 0.34 + 0.05 * w2;
    p.bs = 1 + 0.03 * w1;
  } else if (state === "working") {
    const h = hop(u % 1.2, 0, 1.2, 3.2);
    p.y = h.y;
    p.sx = h.sx;
    p.sy = h.sy;
    p.gx = Math.sin((u / P) * TAU) * 0.5;
    p.gy = 0.45;
    p.yaw = Math.sin((u / P) * TAU) * 0.16;
    p.pitch = 0.1;
    p.lid = 0.3;
    p.blink = blinkAt(u, 1.9, 0.16);
    p.scan = u / P;
    p.bl = 0.28;
    p.bs = 0.96;
  } else if (state === "needs") {
    // Two eager hops, a wobble and wide eyes.
    const a = hop(u, 0, 0.5, 5), b = hop(u, 0.5, 0.5, 3.5);
    p.y = a.y + b.y;
    p.sx = a.sx * b.sx;
    p.sy = a.sy * b.sy;
    p.roll = Math.sin((u * TAU) / 1.2) * 0.05 * smooth(1.0, 1.3, u) * (1 - smooth(2.1, 2.4, u));
    p.open = 1.16;
    p.gy = -0.05;
    p.blink = blinkAt(u, 1.7, 0.18);
    p.glow = 0.75 + 0.25 * Math.sin((u / P) * TAU * 2);
    p.fx = "alert";
    p.bl = 0.42 + 0.1 * (0.5 + 0.5 * w2);
    p.bs = 1.04 + 0.04 * w2;
  } else if (state === "thinking") {
    // Ponders up-left, then up-right.
    const pc = Math.cos((u / P) * TAU), hold = Math.sign(pc) * Math.pow(Math.abs(pc), 0.45);
    p.gx = 0.55 * hold + 0.05;
    p.gy = -0.62;
    p.yaw = 0.16 * hold;
    p.roll = 0.045 * hold;
    p.pitch = -0.08;
    p.sy = 1 + 0.01 * br;
    p.blink = blinkAt(u, 2.9, 0.3);
    p.lid = 0.12;
    p.fx = "dots";
    p.bl = 0.34 + 0.04 * w1;
  } else if (state === "done") {
    // A happy hop, a look round and a wiggle after landing.
    const j = hop(u, 0.1, 0.8, 8);
    p.y = j.y;
    p.sx = j.sx;
    p.sy = j.sy * (1 + 0.01 * br);
    p.yaw = Math.sin(clamp((u - 0.2) / 0.9, 0, 1) * TAU) * 0.32;
    p.eye = u > 0.25 && u < 2.4 ? "happy" : "open";
    p.blink = blinkAt(u, 2.8, 0.18);
    p.roll = u > 0.9 ? 0.06 * Math.sin((u - 0.9) * TAU * 2.4) * Math.exp(-(u - 0.9) * 2.2) * (1 - smooth(2.5, 3.1, u)) : 0;
    p.fx = "spark";
    const f = Math.max(0, Math.sin(clamp(u / 1.6, 0, 1) * Math.PI));
    p.bl = 0.38 + 0.22 * f;
    p.bs = 1 + 0.14 * f;
  } else if (state === "sleeping") {
    const b = 0.5 - 0.5 * Math.cos((u / P) * TAU);
    p.eye = "closed";
    p.sy = 0.945 + 0.028 * b;
    p.sx = 1.03 - 0.014 * b;
    p.pitch = 0.16;
    p.gy = 0.45;
    p.roll = -0.035 + 0.008 * b + 0.018 * Math.sin((u / P) * TAU);
    p.glow = 0.25 + 0.1 * Math.sin((u / P) * TAU);
    p.bl = 0.46 + 0.05 * w1;
    p.bs = 1.06 + 0.03 * w1;
    p.fx = "z";
  } else {
    const sh = u > 0.4 && u < 1.2 ? Math.sin(((u - 0.4) / 0.8) * TAU * 2) * (1 - (u - 0.4) / 0.8) : 0;
    p.yaw = sh * 0.3;
    p.roll = -0.04 + sh * 0.03;
    p.sy = 0.975 + 0.008 * br;
    p.sx = 1.01;
    p.pitch = 0.12;
    p.gx = -0.15;
    p.eye = "sad";
    p.brow = 1;
    p.open = 0.9;
    p.gy = 0.5;
    p.blink = blinkAt(u, 3.4, 0.26);
    const sigh = bump(u, 2.4, 3.8);
    p.sy *= 1 - 0.035 * sigh;
    p.sx *= 1 + 0.018 * sigh;
    p.pitch += 0.06 * sigh;
    p.bl = 0.18;
    p.bs = 0.92;
    p.fx = "sweat";
  }
  return flavor(p, FAMILIES[type].face.mot, state, u, P);
}

/** Each family's own way of moving, layered on the shared state loop. */
function flavor(p: PoseFrame, mot: FamilyMotion, state: AvatarPose, u: number, P: number): PoseFrame {
  const cyc = (sec: number) => (TAU * Math.max(1, Math.round(P / sec)) * u) / P;
  const calm = state === "sleeping" ? 0.35 : state === "failed" ? 0.5 : 1;
  if (mot === "float") {
    const f = Math.sin(cyc(2.2));
    p.y = p.y * 0.55 - (state === "sleeping" ? 1.2 : 3) - 2.2 * calm * (0.5 + 0.5 * f);
    p.roll += 0.035 * calm * Math.sin(cyc(2.2) + 1);
    p.sy *= 1 + 0.012 * f;
    p.sx *= 1 - 0.008 * f;
  } else if (mot === "jelly") {
    const w = Math.sin(cyc(state === "working" ? 0.6 : 1.1)) * 0.022 * calm;
    p.sx *= 1 + w;
    p.sy *= 1 - w;
    p.sx += clamp(1 - p.sy, -0.2, 0.2) * 0.5;
  } else if (mot === "sway") {
    p.roll += 0.045 * calm * Math.sin(cyc(2.6));
  } else if (mot === "roll") {
    const r = Math.sin(cyc(3));
    p.roll += 0.07 * calm * r;
    p.gx += 0.25 * r * calm;
  } else if (mot === "spin") {
    p.spin = 0.1 * calm * Math.sin(cyc(3)) + (state === "working" ? 0.08 * Math.sin(cyc(0.6)) : 0);
  } else if (mot === "twinkle") {
    p.spin = 0.08 * calm * Math.sin(cyc(2.4));
    const tw = Math.max(0, Math.sin(cyc(2.4) * 2));
    p.sx *= 1 + 0.018 * tw * calm;
    p.sy *= 1 + 0.018 * tw * calm;
  } else if (mot === "gear") {
    // Tooth-by-tooth ratchet out and back; a gear never squashes much.
    const n = state === "working" ? 4 : 2, x = ((u / P) * n) % 1, step = Math.floor((u / P) * n), tick = step + easeIo(clamp(x / 0.35, 0, 1)), half = n / 2;
    p.spin = (tick <= half ? tick : n - tick) * (TAU / 12) * (state === "working" ? 0.5 : 0.35) * calm;
    p.sx = 1 + (p.sx - 1) * 0.5;
    p.sy = 1 + (p.sy - 1) * 0.5;
  } else if (mot === "press") {
    if (state === "working" || state === "done") {
      const x = ((u / P) * (state === "working" ? 4 : 2)) % 1, d = x < 0.12 ? easeIo(x / 0.12) : x < 0.2 ? 1 : x < 0.45 ? 1 - easeOut((x - 0.2) / 0.25) : 0;
      p.y = d * 2.6;
      p.sy = 1 - 0.1 * d;
      p.sx = 1 + 0.04 * d;
    }
    p.roll *= 0.5;
  } else if (mot === "swing") {
    p.roll += (state === "working" ? 0.12 : 0.06) * calm * Math.sin(cyc(state === "working" ? 1.2 : 2.4));
  } else if (mot === "stiff") {
    p.sx = 1 + (p.sx - 1) * 0.45;
    p.sy = 1 + (p.sy - 1) * 0.45;
    p.roll *= 0.6;
  } else if (mot === "heavy") {
    p.y *= 0.55;
    p.sx = 1 + (p.sx - 1) * 1.35;
    p.sy = 1 + (p.sy - 1) * 1.35;
  }
  return p;
}

export function mixPose(a: PoseFrame, b: PoseFrame, k: number): PoseFrame {
  const out = { ...b };
  for (const key of Object.keys(a) as (keyof PoseFrame)[]) {
    const av = a[key], bv = b[key];
    if (typeof av === "number" && typeof bv === "number") (out as Record<string, unknown>)[key] = lerp(av, bv, k);
    else (out as Record<string, unknown>)[key] = k < 0.5 ? av : bv;
  }
  return out;
}

/* ── Face: beads, cheeks and displays ────────────────────────── */

type ToScreen = (x: number, y: number) => Point;

function inkFor(look: AvatarLook): Rgb {
  return luma(bodyRgb(look)) < 104 ? [244, 242, 238] : [22, 20, 30];
}

function drawBeads(ctx: Ctx, look: AvatarLook, F: Family, p: PoseFrame, ppu: number, U: ToScreen, fx: number, fy: number, tiny: boolean, dpr: number): void {
  const face = F.face, style = look.eyeShape, darkBody = luma(bodyRgb(look)) < 110;
  const ink: Rgb = !(tiny && darkBody) ? [21, 19, 31] : inkFor(look);
  const gap = gapU(face, "plush");
  let rx = face.rx * face.s * 1.28, ry = rx * Math.max(1.15, face.ery * 0.92);
  if (style === "sparkle") {
    rx *= 1.06;
    ry *= 1.06;
  } else if (style === "pill") {
    rx *= 0.8;
    ry = rx * 1.62;
  } else if (style === "button") {
    rx *= 1.06;
    ry = rx * 1.02;
  }
  if (tiny) {
    const minR = (0.95 / ppu) * (dpr > 1 ? 1.4 : 1.2);
    rx = Math.max(rx * 1.18, minR);
    ry = Math.max(ry * 1.12, minR * 1.2);
  }
  rx *= p.open;
  ry *= p.open;
  for (const side of [-1, 1]) {
    const turnK = Math.cos(clamp(p.yaw + side * 0.32, -1.4, 1.4)) / Math.cos(0.32); // the far eye foreshortens
    const [X, Y] = U(fx + ((side * gap) / 2) * Math.cos(p.yaw), fy + side * face.slant * -2);
    const RX = rx * ppu * clamp(turnK, 0.55, 1.05), RY = ry * ppu;
    ctx.save();
    ctx.translate(X, Y);
    if (face.slant) ctx.rotate(side * face.slant);
    const close = clamp(p.blink, 0, 1);
    if (p.eye === "closed" || p.eye === "happy" || close > 0.92) {
      // Sleepy lash arc, drawn by width so tall eyes stay thin; happy eyes arch the other way.
      ctx.strokeStyle = darkBody ? rgbs([238, 234, 244], 0.9) : rgbs(ink, 0.92);
      ctx.lineWidth = Math.max(1, RX * 0.34);
      ctx.lineCap = "round";
      ctx.beginPath();
      if (p.eye === "happy") {
        ctx.moveTo(-RX * 1.05, RY * 0.25);
        ctx.quadraticCurveTo(0, -RY * 1.05, RX * 1.05, RY * 0.25);
      } else {
        const w = RX * 1.2, y0 = RY * 0.22;
        ctx.moveTo(-w, y0);
        ctx.quadraticCurveTo(0, y0 + RX * 0.95, w, y0);
      }
      ctx.stroke();
      ctx.restore();
      continue;
    }
    const sy = 1 - close * 0.92 - p.lid * 0.28, sad = p.eye === "sad";
    if (!tiny) {
      // The bead sits in the fur.
      const sg = ctx.createRadialGradient(0, RY * 0.12, RX * 0.9, 0, RY * 0.12, RX * 1.16);
      sg.addColorStop(0, rgbs(BLACK, 0.22));
      sg.addColorStop(1, rgbs(BLACK, 0));
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.ellipse(0, RY * 0.12, RX * 1.16, RY * 1.08 * sy, 0, 0, TAU);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.ellipse(0, (1 - sy) * RY * 0.35, RX, RY * sy, 0, 0, TAU);
    const gr = ctx.createRadialGradient(-RX * 0.3, -RY * 0.35, RX * 0.1, 0, 0, Math.max(RX, RY) * 1.1);
    gr.addColorStop(0, rgbs(ink.map((v) => Math.min(255, v + 14))));
    gr.addColorStop(1, rgbs(ink));
    ctx.fillStyle = gr;
    ctx.fill();
    if (darkBody && ink[0] < 128) {
      ctx.strokeStyle = rgbs(WHITE, 0.26);
      ctx.lineWidth = Math.max(0.8, RX * 0.16);
      ctx.stroke();
    }
    if (!sad) {
      // A body-colour bounce on the lower rim ties the bead to the fur.
      const bc = bodyRgb(look);
      ctx.save();
      ctx.clip();
      const bg = ctx.createRadialGradient(0, RY * sy * 1.05, 0, 0, RY * sy * 1.05, RX * 1.15);
      bg.addColorStop(0, rgbs(bc.map((v) => Math.min(255, v * 0.9 + 30)), 0.42));
      bg.addColorStop(1, rgbs(bc, 0));
      ctx.fillStyle = bg;
      ctx.fillRect(-RX * 1.2, -RY * 1.2, RX * 2.4, RY * 2.4);
      ctx.restore();
    }
    if (!tiny || RX > 1.2) {
      // Catchlights: one soft key highlight and a small fill sparkle, fixed to the light.
      const hx = -RX * 0.3 + p.gx * RX * 0.06, hy = -RY * 0.36 * sy;
      ctx.fillStyle = rgbs(WHITE, 0.93);
      ctx.beginPath();
      if (style === "sparkle" && !tiny) {
        const R = RX * 0.46, w = R * 0.2, cx = -RX * 0.2, cy = -RY * 0.26 * sy;
        ctx.moveTo(cx, cy - R);
        ctx.quadraticCurveTo(cx + w, cy - w, cx + R, cy);
        ctx.quadraticCurveTo(cx + w, cy + w, cx, cy + R);
        ctx.quadraticCurveTo(cx - w, cy + w, cx - R, cy);
        ctx.quadraticCurveTo(cx - w, cy - w, cx, cy - R);
      } else if (style === "pill") {
        ctx.ellipse(-RX * 0.05, -RY * 0.5 * sy, Math.max(0.7, RX * 0.5), Math.max(0.6, RX * 0.5 * Math.min(1, sy * 1.4)), 0, 0, TAU);
      } else if (style === "button") {
        ctx.arc(-RX * 0.32, -RY * 0.32 * sy, Math.max(0.7, RX * 0.28), 0, TAU);
      } else {
        ctx.ellipse(hx, hy, Math.max(0.7, RX * 0.3), Math.max(0.6, RY * 0.24 * sy), -0.55, 0, TAU);
      }
      ctx.fill();
      if (!tiny) {
        ctx.fillStyle = rgbs(WHITE, 0.6);
        ctx.beginPath();
        ctx.arc(RX * (style === "pill" ? 0.1 : 0.34), RY * (style === "pill" ? 0.45 : 0.3) * sy, Math.max(0.5, RX * (style === "sparkle" ? 0.14 : 0.11)), 0, TAU);
        ctx.fill();
      }
      if (style === "button" && !tiny) {
        ctx.strokeStyle = rgbs(WHITE, 0.14);
        ctx.lineWidth = Math.max(0.6, RX * 0.1);
        ctx.beginPath();
        ctx.ellipse(0, (1 - sy) * RY * 0.35, RX * 0.8, RY * 0.8 * sy, 0, 0, TAU);
        ctx.stroke();
      }
    }
    if (sad) {
      // Worried brows, inner ends raised.
      const inner = -side;
      ctx.strokeStyle = rgbs(ink, 0.9);
      ctx.lineCap = "round";
      ctx.lineWidth = Math.max(1, RX * 0.28);
      ctx.beginPath();
      ctx.moveTo(-inner * RX * 1.0, -RY * 1.45);
      ctx.quadraticCurveTo(0, -RY * 1.75, inner * RX * 1.05, -RY * 2.05);
      ctx.stroke();
    }
    ctx.restore();
  }
}

function drawCheeks(ctx: Ctx, look: AvatarLook, F: Family, p: PoseFrame, ppu: number, U: ToScreen, bx: number, by: number, tiny: boolean): void {
  const face = F.face;
  if (!face.bl || !look.blush || tiny) return;
  const gap = gapU(face, "plush"), er = face.rx * face.s * 1.28, a = p.bl, k = p.bs;
  for (const side of [-1, 1]) {
    const [X, Y] = U(bx + side * (gap / 2 + er * 0.5) * Math.cos(p.yaw), by + er * 1.7), r = er * 1.35 * k * ppu;
    const g = ctx.createRadialGradient(X, Y, 0, X, Y, r);
    g.addColorStop(0, rgbs(BLUSH, a));
    g.addColorStop(0.55, rgbs(BLUSH, a * 0.45));
    g.addColorStop(1, rgbs(BLUSH, 0));
    ctx.save();
    ctx.translate(X, Y);
    ctx.scale(Math.max(0.45, Math.cos(p.yaw + side * 0.45)), 0.6);
    ctx.translate(-X, -Y);
    ctx.fillStyle = g;
    ctx.fillRect(X - r, Y - r, r * 2, r * 2);
    ctx.restore();
  }
}

let ledTileSurface: Surface | null = null;
function ledPattern(ctx: Ctx): CanvasPattern | null {
  if (!ledTileSurface) {
    ledTileSurface = makeCanvas(4, 4);
    const x = context(ledTileSurface);
    x.fillStyle = rgbs(BLACK, 0.28);
    x.fillRect(0, 0, 4, 4);
    x.clearRect(0, 0, 3, 3);
  }
  return ctx.createPattern(ledTileSurface, "repeat");
}

function drawDisplay(ctx: Ctx, look: AvatarLook, F: Family, p: PoseFrame, ppu: number, U: ToScreen, tiny: boolean, t: number): void {
  const D = F.disp!, n = D.eyes, eyeSize = EYE_SIZE.mech;
  const col: Rgb = p.fx === "alert" ? [255, 196, 92] : p.eye === "sad" ? [255, 110, 100] : p.eye === "happy" ? [140, 255, 190] : hex(look.glowColor);
  const [X, Y] = U(D.x, D.y), W = D.w * ppu, H = D.h * ppu;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(X - W / 2, Y - H / 2, W, H, D.r * ppu);
  ctx.clip();
  const glow = p.glow, ew = (n === 1 ? D.h * 0.62 : D.h * 0.55) * ppu * eyeSize, eh = ew * 1.05 * p.open;
  const gx = p.gx * (D.w * 0.12) * ppu + Math.sin(p.yaw) * 6 * ppu, gy = p.gy * D.h * 0.14 * ppu;
  const gap = n === 1 ? 0 : Math.min(D.w * 0.5, (ew / ppu) * 1.25) * ppu;
  const close = clamp(p.blink, 0, 1);
  for (let e = 0; e < n; e++) {
    ctx.save();
    ctx.translate(X + gx + (n === 1 ? 0 : ((e ? 1 : -1) * gap) / 2), Y + gy);
    ctx.shadowColor = rgbs(col, 0.9 * glow);
    ctx.shadowBlur = tiny ? 0 : ew * 0.7;
    const sq = p.eye === "closed" ? 0.12 : 1 - close * 0.88 - p.lid * 0.3;
    const fill = rgbs(col.map((v) => lerp(v, 255, 0.55)), 0.25 + 0.75 * glow);
    ctx.fillStyle = fill;
    if (p.eye === "happy") {
      ctx.lineWidth = ew * 0.28;
      ctx.strokeStyle = fill;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-ew * 0.4, eh * 0.12);
      ctx.lineTo(0, -eh * 0.25);
      ctx.lineTo(ew * 0.4, eh * 0.12);
      ctx.stroke();
    } else if (p.eye === "sad") {
      ctx.lineWidth = ew * 0.24;
      ctx.strokeStyle = fill;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-ew * 0.32, -eh * 0.32);
      ctx.lineTo(ew * 0.32, eh * 0.32);
      ctx.moveTo(ew * 0.32, -eh * 0.32);
      ctx.lineTo(-ew * 0.32, eh * 0.32);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.roundRect(-ew / 2, (-eh * sq) / 2, ew, Math.max(eh * sq, 1), Math.min(ew, eh * sq) * 0.32);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = rgbs(WHITE, 0.55);
      ctx.beginPath();
      ctx.roundRect(-ew * 0.32, -eh * sq * 0.3, ew * 0.64, Math.max(eh * sq * 0.5, 0.5), ew * 0.15);
      ctx.fill();
    }
    ctx.restore();
  }
  if (p.eye === "closed" && !tiny) {
    // A dim screen with static.
    const b = Math.floor(t * 18);
    for (let i = 0; i < 46; i++) {
      const h1 = Math.sin((i + 1) * 12.9898 + b * 78.233) * 43758.5453, rx = h1 - Math.floor(h1);
      const h2 = Math.sin((i + 7) * 39.346 + b * 11.135) * 24634.6345, ry = h2 - Math.floor(h2);
      ctx.fillStyle = rgbs(GLINT, 0.08 + 0.16 * rx);
      ctx.fillRect(X - W / 2 + rx * W, Y - H / 2 + ry * H, ppu * 1.1, ppu * 0.8);
    }
    ctx.fillStyle = rgbs(GLINT, 0.07);
    ctx.fillRect(X - W / 2, Y - H / 2 + ((t * 0.35) % 1) * H, W, H * 0.18);
  }
  if (!tiny) {
    const pattern = ledPattern(ctx);
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(X - W / 2, Y - H / 2, W, H);
    }
  }
  if (p.scan !== null && !tiny) {
    const sx = X - W / 2 + ((p.scan * 2) % 1) * W, g2 = ctx.createLinearGradient(sx - W * 0.2, 0, sx, 0);
    g2.addColorStop(0, rgbs(col, 0));
    g2.addColorStop(1, rgbs(col, 0.18));
    ctx.fillStyle = g2;
    ctx.fillRect(sx - W * 0.2, Y - H / 2, W * 0.2, H);
  }
  const rg = ctx.createLinearGradient(0, Y - H / 2, 0, Y + H / 2);
  rg.addColorStop(0, rgbs(WHITE, 0.08));
  rg.addColorStop(0.45, rgbs(WHITE, 0));
  ctx.fillStyle = rg;
  ctx.fillRect(X - W / 2, Y - H / 2, W, H);
  ctx.restore();
  if (D.bar) {
    const [bx, by, bw, bh] = D.bar, [BX, BY] = U(bx, by);
    const lit = p.fx === "alert" ? 0.5 + 0.5 * Math.sin(p.fxT * TAU * 4) : p.scan !== null ? 0.6 + 0.4 * Math.sin(p.scan * TAU * 6) : p.eye === "closed" ? 0.15 : 0.85;
    ctx.save();
    ctx.fillStyle = rgbs(BLACK, 0.55);
    ctx.beginPath();
    ctx.roundRect(BX - (bw / 2) * ppu - ppu, BY - (bh / 2) * ppu - ppu, (bw + 2) * ppu, (bh + 2) * ppu, (bh / 2 + 1) * ppu);
    ctx.fill();
    ctx.shadowColor = rgbs([255, 255, 255], 0.8 * lit);
    ctx.shadowBlur = tiny ? 0 : bh * ppu * 1.5;
    ctx.fillStyle = rgbs(WHITE, 0.25 + 0.7 * lit);
    ctx.beginPath();
    ctx.roundRect(BX - (bw / 2) * ppu, BY - (bh / 2) * ppu, bw * ppu, bh * ppu, (bh / 2) * ppu);
    ctx.fill();
    ctx.restore();
  }
}

/* ── Glasses and extras, fitted to each silhouette ──────────── */

interface PartRender {
  cv: Surface;
  sh: Surface | null;
  x: number;
  y: number;
  move?: "face";
}

const sdG = (g: Geometry, ux: number, uy: number) => {
  const x = clamp(Math.round((ux + g.M) * g.ppu), 0, g.W - 1), y = clamp(Math.round((uy + g.M) * g.ppu), 0, g.W - 1);
  return g.sd[y * g.W + x];
};
function spanG(g: Geometry, yU: number): Point {
  const W = g.W, row = clamp(Math.round((yU + g.M) * g.ppu), 0, W - 1), hit = g.spans.get(row);
  if (hit) return hit;
  let l = -1, r = -1;
  for (let x = 0; x < W; x++) {
    if (g.sd[row * W + x] > 0) {
      if (l < 0) l = x;
      r = x;
    }
  }
  const span: Point = l < 0 ? [30, 70] : [l / g.ppu - g.M, r / g.ppu - g.M];
  g.spans.set(row, span);
  return span;
}
function topG(g: Geometry, xU: number): number {
  return g.top[clamp(Math.round((xU + g.M) * g.ppu), 0, g.top.length - 1)] ?? 12;
}
function botG(g: Geometry, xU: number): number {
  const W = g.W, col = clamp(Math.round((xU + g.M) * g.ppu), 0, W - 1);
  for (let y = W - 1; y >= 0; y--) if (g.sd[y * W + col] > 0) return y / g.ppu - g.M;
  return 90;
}
function crownG(g: Geometry): number {
  let t = 1e9;
  for (let x = 36; x <= 64; x += 1) t = Math.min(t, topG(g, x));
  return t;
}
function headWG(g: Geometry, top: number, fy: number): number {
  let w = 0;
  for (let y = top + 2; y < fy; y += 2) {
    const [l, r] = spanG(g, y);
    w = Math.max(w, r - l);
  }
  return w || 60;
}
/** Neutral metal environment when no metal matcap is loaded. */
function metalEnv(nx: number, ny: number, nz: number, L: Rgb): [number, number] {
  const rx = 2 * nz * nx, ry = 2 * nz * ny, rz = 2 * nz * nz - 1, up = -ry;
  const sky = up > 0 ? lerp(0.7, 1.55, smooth(0, 0.8, up)) : lerp(0.62, 0.3, smooth(0, 0.6, -up)), band = 1 - 0.55 * Math.exp(-Math.pow((up + 0.05) / 0.1, 2));
  return [sky * band, Math.pow(Math.max(0, rx * L[0] + ry * L[1] + rz * L[2]), 48) * 2.6];
}
function mcAt(mc: Matcap, nx: number, ny: number, lc: number, ls: number, rmax: number): Rgb {
  let rx = nx * lc - ny * ls, ry = nx * ls + ny * lc;
  const rl = Math.hypot(rx, ry);
  if (rl > rmax) {
    rx *= rmax / rl;
    ry *= rmax / rl;
  }
  const j = ((clamp((ry * 0.5 + 0.5) * (mc.w - 1), 0, mc.w - 1) | 0) * mc.w + (clamp((rx * 0.5 + 0.5) * (mc.w - 1), 0, mc.w - 1) | 0)) * 4, k = 1 / toLin[204];
  return [toLin[mc.d[j]] * k, toLin[mc.d[j + 1]] * k, toLin[mc.d[j + 2]] * k];
}

interface PartSpec {
  box: readonly [number, number, number, number];
  path: Path2D;
  fill?: false;
  stroke?: number;
  r: number;
  mat: "metal" | "plastic";
  col: Rgb;
  reach?: number;
  shade?: number;
  shadow?: false;
}

/** Rasterise and shade one generated part (a glasses frame) like a body. */
function buildPart(g: Geometry, spec: PartSpec): PartRender {
  const ppu = g.ppu, M = g.M, W = g.W;
  const pad = Math.ceil(4 * ppu) + 2, bx = spec.box;
  const x0 = clamp(Math.floor((bx[0] + M) * ppu) - pad, 0, W - 1), y0 = clamp(Math.floor((bx[1] + M) * ppu) - pad, 0, W - 1);
  const x1 = clamp(Math.ceil((bx[2] + M) * ppu) + pad, 0, W - 1), y1 = clamp(Math.ceil((bx[3] + M) * ppu) + pad, 0, W - 1);
  const w = x1 - x0 + 1, h = y1 - y0 + 1, N = w * h, ins = new Uint8Array(N);
  {
    const cv = makeCanvas(w, h), cx = context(cv, true);
    cx.setTransform(ppu, 0, 0, ppu, M * ppu - x0, M * ppu - y0);
    cx.fillStyle = cx.strokeStyle = rgbs(WHITE);
    if (spec.fill !== false) cx.fill(spec.path);
    if (spec.stroke) {
      cx.lineWidth = spec.stroke;
      cx.lineCap = cx.lineJoin = "round";
      cx.stroke(spec.path);
    }
    const a = cx.getImageData(0, 0, w, h).data;
    for (let i = 0; i < N; i++) ins[i] = a[i * 4 + 3] > 127 ? 1 : 0;
  }
  const dIn = edt(ins, w, h), out = new Uint8Array(N);
  for (let i = 0; i < N; i++) out[i] = ins[i] ? 0 : 1;
  const dOut = edt(out, w, h), sd = new Float32Array(N);
  for (let i = 0; i < N; i++) sd[i] = ins[i] ? (Math.sqrt(dIn[i]) - 0.5) / ppu : -(Math.sqrt(dOut[i]) - 0.5) / ppu;
  const R = spec.r, H = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const s = sd[i];
    if (s <= 0) continue;
    const e = clamp(s / R, 0, 1);
    H[i] = Math.sqrt(1 - (1 - e) * (1 - e)) * R;
  }
  blurRect(H, w, h, Math.max(1, ppu * 0.55));
  for (let i = 0; i < N; i++) if (sd[i] <= 0) H[i] = 0;
  const mat = spec.mat, alb = spec.col.map((v) => toLin[v]) as Rgb, la = ((LIGHT - 90) * Math.PI) / 180;
  let L: Rgb = [Math.cos(la) * 0.62, Math.sin(la) * 0.62, 0.58];
  const ln = Math.hypot(...L);
  L = L.map((v) => v / ln) as Rgb;
  const lr = (-(LIGHT - 300) * Math.PI) / 180, lc = Math.cos(lr), ls = Math.sin(lr), Rim: Point = [Math.cos(la + Math.PI * 0.72), Math.sin(la + Math.PI * 0.72)];
  const mc = getMatcap(mat);
  const img = new ImageData(w, h), d = img.data;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, s = sd[i];
      if (s < -1 / ppu) continue;
      const cov = clamp(s * ppu + 0.5, 0, 1);
      let nx = -(H[i + 1] - H[i - 1]) * ppu * 0.5, ny = -(H[i + w] - H[i - w]) * ppu * 0.5, nz = 1;
      const nl = Math.hypot(nx, ny, nz);
      nx /= nl;
      ny /= nl;
      nz /= nl;
      const hy = clamp(H[i] / R, 0, 1), ao = 0.74 + 0.26 * hy, rimEdge = Math.pow(1 - nz, 1.6), rimDir = Math.max(0, (nx * Rim[0] + ny * Rim[1]) / (Math.hypot(nx, ny) + 1e-5));
      let r: number, gg: number, bb: number;
      if (mat === "metal") {
        let v: number, sp: number;
        if (mc) {
          const m = mcAt(mc, nx, ny, lc, ls, 0.92);
          v = (m[0] + m[1] + m[2]) / 3;
          sp = Math.max(0, v - 1.05) * 1.6;
          v = Math.min(v, 1.15);
        } else [v, sp] = metalEnv(nx, ny, nz, L);
        const tint = alb.map((c) => lerp(c, 1, 0.1));
        r = tint[0] * v * 0.95 + sp * lerp(alb[0], 1, 0.55);
        gg = tint[1] * v * 0.95 + sp * lerp(alb[1], 1, 0.55);
        bb = tint[2] * v * 0.95 + sp * lerp(alb[2], 1, 0.55);
      } else if (mc) {
        const m = mcAt(mc, nx, ny, lc, ls, 0.88);
        r = alb[0] * m[0] * ao * 1.12;
        gg = alb[1] * m[1] * ao * 1.12;
        bb = alb[2] * m[2] * ao * 1.12;
        const sp = Math.max(0, Math.min(m[0], m[1], m[2]) - 1) * 0.9 * clamp(hy * 3, 0, 1);
        r += sp;
        gg += sp;
        bb += sp;
      } else {
        const sh = (0.35 + 0.75 * Math.max(0, nx * L[0] + ny * L[1] + nz * L[2])) * ao;
        r = alb[0] * sh;
        gg = alb[1] * sh;
        bb = alb[2] * sh;
      }
      const rim = rimEdge * (0.45 + 0.55 * rimDir) * 0.14;
      r += rim * (alb[0] * 0.5 + 0.4);
      gg += rim * (alb[1] * 0.5 + 0.4);
      bb += rim * (alb[2] * 0.5 + 0.42);
      const j = i * 4;
      d[j] = enc(r);
      d[j + 1] = enc(gg);
      d[j + 2] = enc(bb);
      d[j + 3] = cov * 255;
    }
  }
  const cv = makeCanvas(w, h);
  context(cv).putImageData(img, 0, 0);
  let sh: Surface | null = null;
  if (spec.shadow !== false) {
    // A soft contact shadow cast down onto the body only.
    const so = Math.round(1.1 * ppu), si = new ImageData(w, h), sdd = si.data, reach = spec.reach ?? 2.6;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const ys = y - so;
        if (ys < 0) continue;
        const a = clamp(1 + sd[ys * w + x] / reach, 0, 1);
        if (a <= 0) continue;
        const onBody = clamp(sdG(g, (x + x0) / ppu - M, (y + y0) / ppu - M) * ppu + 0.5, 0, 1);
        sdd[(y * w + x) * 4 + 3] = a * a * onBody * (spec.shade ?? 0.34) * 255;
      }
    }
    sh = makeCanvas(w, h);
    context(sh).putImageData(si, 0, 0);
  }
  return { cv, sh, x: x0, y: y0 };
}

/** The first row from the crown down where the body is as wide as the hat's
 * base, so a hat never floats above a narrow tip or lobe. */
function seat(g: Geometry, top: number, fy: number, W: number, k: number): Point {
  for (let y = top + 0.5; y < fy; y += 0.5) {
    const [l, r] = spanG(g, y);
    if (r - l >= W * k) return [y, (l + r) / 2];
  }
  const [l, r] = spanG(g, fy);
  return [fy, (l + r) / 2];
}

/** Per-family tuning on top of the measured fit: size, seat shift (units) and tilt. */
const FITX: Partial<Record<AvatarType, Partial<Record<AvatarHat, { s?: number; dy?: number; t?: number }>>>> = {
  clover: { beanie: { s: 0.96 }, bucket: { s: 0.96 }, cap: { s: 0.96 }, crown: { s: 1.05 }, beret: { dy: 1.5 } },
  bloom: { beret: { dy: 2 } },
  flower: { beret: { dy: 1.5 } },
  star: { beanie: { s: 0.9 }, bucket: { s: 0.86 }, cap: { s: 0.9 }, beret: { s: 0.86 }, crown: { s: 0.8, dy: -4 } },
  ghost: { crown: { dy: 1 } },
  cat: { beanie: { s: 1.06 }, bucket: { s: 1.08 }, cap: { s: 1.12 }, beret: { s: 0.9 }, crown: { s: 0.9 }, headphones: { dy: 4 } },
  drop: { beanie: { s: 0.92 }, crown: { s: 0.78, dy: -4 }, beret: { s: 1, dy: -3 } },
  triangle: { beanie: { s: 0.96 }, bucket: { s: 0.94 }, cap: { s: 0.96 }, beret: { s: 0.94 }, crown: { s: 0.9 } },
  pill: { beret: { s: 0.9 }, bucket: { s: 0.92 } },
  alien: { crown: { s: 0.92 } },
  cloud: { beret: { s: 0.9 } },
};

type Lens = readonly ["c", number, number, number] | readonly ["r", number, number, number, number, number];
interface GlassPlan {
  frame: PartSpec[];
  lens: Lens[];
  tint: "black" | [number, number, number, number] | null;
}

/** Frames are a shaded part; lenses are drawn live so they can tint. */
function glassSpec(kind: Exclude<AvatarGlasses, "none">, face: FaceSpec, gap: number, col: Rgb): GlassPlan {
  const gb = [face.x - gap * 1.05, face.y - gap * 0.6, face.x + gap * 1.05, face.y + gap * 1.3] as const;
  const cy = face.y, L = face.x - gap / 2, R = face.x + gap / 2, fr = new Path2D(), lens: Lens[] = [];
  const ring = (x: number, rr: number) => {
    fr.moveTo(x + rr, cy);
    fr.arc(x, cy, rr, 0, TAU);
    lens.push(["c", x, cy, rr]);
  };
  const box = (x: number, w: number, h: number, rr: number) => {
    fr.roundRect(x - w / 2, cy - h / 2, w, h, rr);
    lens.push(["r", x - w / 2, cy - h / 2, w, h, rr]);
  };
  let mat: PartSpec["mat"] = "metal", lw = 1.1;
  let tint: GlassPlan["tint"] = null;
  if (kind === "round" || kind === "tea") {
    const rr = gap * (kind === "tea" ? 0.27 : 0.34);
    ring(L, rr);
    ring(R, rr);
    fr.moveTo(L + rr * 0.96, cy - rr * 0.22);
    fr.quadraticCurveTo(face.x, cy - rr * 0.72, R - rr * 0.96, cy - rr * 0.22);
    for (const [x, sg] of [[L - rr, -1], [R + rr, 1]] as const) {
      fr.moveTo(x, cy - rr * 0.1);
      fr.lineTo(x + sg * 2.2, cy - rr * 0.2);
    }
    lw = kind === "tea" ? 1.05 : 1.35;
    if (kind === "tea") tint = [...col, 0.24];
  } else if (kind === "square" || kind === "shades") {
    const w = gap * (kind === "shades" ? 0.8 : 0.74), h = gap * (kind === "shades" ? 0.56 : 0.6);
    box(L, w, h, gap * 0.14);
    box(R, w, h, gap * 0.14);
    fr.moveTo(L + w / 2, cy - h * 0.18);
    fr.quadraticCurveTo(face.x, cy - h * 0.34, R - w / 2, cy - h * 0.18);
    for (const [x, sg] of [[L - w / 2, -1], [R + w / 2, 1]] as const) {
      fr.moveTo(x, cy - h * 0.3);
      fr.lineTo(x + sg * 2.2, cy - h * 0.34);
    }
    mat = "plastic";
    lw = 2.1;
    if (kind === "shades") tint = "black";
  } else {
    const rr = gap * 0.36;
    ring(R, rr);
    const chain = new Path2D();
    for (let k = 0; k < 9; k++) {
      const t = k / 8, x = R + rr * 0.74 + t * rr * 0.7 + Math.sin(t * 3) * 0.6, y = cy + rr * 0.74 + t * rr * 1.9;
      chain.moveTo(x + 0.5, y);
      chain.arc(x, y, 0.5, 0, TAU);
    }
    return {
      frame: [
        { box: gb, path: fr, fill: false, stroke: 1.3, r: 0.7, mat, col, reach: 1.6, shade: 0.26 },
        { box: gb, path: chain, r: 0.5, mat, col, shadow: false },
      ],
      lens,
      tint,
    };
  }
  return { frame: [{ box: gb, path: fr, fill: false, stroke: lw, r: lw * 0.55, mat, col, reach: 1.6, shade: 0.26 }], lens, tint };
}

/** The extras follow the body material: the render's own shading is remapped
 * per material so a hat reads as the same finish as the plush wearing it. */
const SMAT: Record<AvatarShading, (t: number) => number> = {
  fabric: (t) => (t > 1 ? 1 + (t - 1) * 0.5 : Math.pow(t, 0.92)),
  plastic: (t) => (t > 1 ? 1 + (t - 1) * 1.35 : Math.pow(t, 1.18)),
  smooth: (t0) => {
    const t = lerp(t0, 1, 0.32);
    return t > 1 ? 1 + (t - 1) * 0.7 : t;
  },
  crisp: (t) => {
    const L = [0.5, 0.8, 1, 1.32], E = [0.62, 0.9, 1.16];
    let v = L[0];
    for (let i = 0; i < 3; i++) v = lerp(v, L[i + 1], smooth(E[i] - 0.04, E[i] + 0.04, t));
    return v;
  },
  flat: (t) => lerp(Math.min(t, 1.05), 1, 0.8),
};

const tinted = new Map<string, Surface>();
const TINT_LIMIT = 40;

/** Tint a render in linear light through its mask, keeping its shading. */
function tintSprite(name: SpriteName, col: string, mat: AvatarShading): Surface | null {
  const key = `${name}${col}${mat}`, hit = tinted.get(key);
  if (hit) return hit;
  const sprite = getSprite(name);
  if (!sprite) return null;
  const B = sprite.beauty, Mk = sprite.mask;
  const c = hex(col).map((v) => toLin[v]) as Rgb, refL = toLin[Math.round(SPRITE_META[name].ref * 255)];
  const out = new ImageData(B.width, B.height), b = B.data, m = Mk.data, d = out.data, f = SMAT[mat], W = B.width;
  const sat = mat === "plastic" ? 1.08 : mat === "flat" ? 1.04 : 1;
  const l0 = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const cs = c.map((v) => clamp(l0 + (v - l0) * sat, 0, 1));
  for (let i = 0; i < b.length; i += 4) {
    d[i + 3] = b[i + 3];
    const k = m[i + 3] / 255;
    if (k <= 0) {
      d[i] = b[i];
      d[i + 1] = b[i + 1];
      d[i + 2] = b[i + 2];
      continue;
    }
    let t = f((0.2126 * toLin[b[i]] + 0.7152 * toLin[b[i + 1]] + 0.0722 * toLin[b[i + 2]]) / refL);
    if (mat === "fabric") {
      // Fine felt grain.
      const p = i >> 2, hh = Math.sin((p % W) * 12.9898 + ((p / W) | 0) * 78.233) * 43758.5453;
      t *= 0.95 + 0.1 * (hh - Math.floor(hh));
    }
    const hi = t > 1 ? Math.min(1, (t - 1) / (1 / refL - 1)) * (mat === "plastic" ? 1 : 0.85) : 0;
    for (let ch = 0; ch < 3; ch++) {
      const v = enc(t > 1 ? cs[ch] + (1 - cs[ch]) * hi : cs[ch] * t);
      d[i + ch] = b[i + ch] + (v - b[i + ch]) * k;
    }
  }
  const cv = makeCanvas(B.width, B.height);
  context(cv).putImageData(out, 0, 0);
  if (tinted.size > TINT_LIMIT) tinted.clear();
  tinted.set(key, cv);
  return cv;
}

interface SpritePlacement {
  name: SpriteName;
  col: string;
  mat: AvatarShading;
  /** Anchor in sprite pixels, placed at `at` (body units). */
  a: Point;
  at: Point;
  /** Units per sprite pixel. */
  s: number;
  sy?: number;
  rot?: number;
  flip?: boolean;
  move?: "face";
}

function spritePart(g: Geometry, pl: SpritePlacement): PartRender | null {
  const M2 = SPRITE_META[pl.name], img = tintSprite(pl.name, pl.col, pl.mat);
  if (!img) return null;
  const ppu = g.ppu, M = g.M, k = pl.s * ppu, sy = pl.sy ?? 1, rot = pl.rot ?? 0, fx = pl.flip ? -1 : 1;
  const Px = (pl.at[0] + M) * ppu, Py = (pl.at[1] + M) * ppu, c = Math.cos(rot), s = Math.sin(rot);
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const [u, v] of [[0, 0], [M2.w, 0], [0, M2.h], [M2.w, M2.h]] as const) {
    const lx = (u - pl.a[0]) * k * fx, ly = (v - pl.a[1]) * k * sy, X = Px + lx * c - ly * s, Y = Py + lx * s + ly * c;
    x0 = Math.min(x0, X);
    x1 = Math.max(x1, X);
    y0 = Math.min(y0, Y);
    y1 = Math.max(y1, Y);
  }
  const pad = Math.ceil(3 * ppu) + 2;
  x0 = Math.floor(x0) - pad;
  y0 = Math.floor(y0) - pad;
  const w = Math.ceil(x1) + pad - x0, h = Math.ceil(y1) + pad - y0;
  if (w <= 0 || h <= 0 || w * h > 4e6) return null;
  const cv = makeCanvas(w, h), cx = context(cv, true);
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = "high";
  cx.translate(Px - x0, Py - y0);
  cx.rotate(rot);
  cx.scale(k * fx, k * sy);
  cx.translate(-pl.a[0], -pl.a[1]);
  cx.drawImage(img, 0, 0);
  const a = cx.getImageData(0, 0, w, h).data, A = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) A[i] = a[i * 4 + 3] / 255;
  blurRect(A, w, h, Math.max(1, ppu * 1.1));
  blurRect(A, w, h, Math.max(1, ppu * 0.8));
  const so = Math.round(1.2 * ppu), si = new ImageData(w, h), sd = si.data;
  for (let y = so; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = A[(y - so) * w + x];
      if (v <= 0.01) continue;
      const onBody = clamp(sdG(g, (x + x0) / ppu - M, (y + y0) / ppu - M) * ppu + 0.5, 0, 1);
      sd[(y * w + x) * 4 + 3] = Math.min(1, v * 1.4) * onBody * 0.36 * 255;
    }
  }
  const sh = makeCanvas(w, h);
  context(sh).putImageData(si, 0, 0);
  return { cv, sh, x: x0, y: y0, move: pl.move };
}

const mid2 = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
let bandThickness: number | null = null;
/** The headband's own thickness at its crown, measured from its render. */
function bandThick(): number {
  if (bandThickness !== null) return bandThickness;
  const meta = SPRITE_META.x_hp_band, px = getSprite("x_hp_band")?.beauty;
  if (!px) return meta.h * 0.07;
  const x = Math.round(meta.a.top![0]);
  let y0 = -1, y1 = -1;
  for (let y = 0; y < px.height; y++) {
    const a = px.data[(y * px.width + x) * 4 + 3];
    if (a > 128) {
      if (y0 < 0) y0 = y;
      y1 = y;
    } else if (y0 >= 0) break;
  }
  return (bandThickness = y0 < 0 ? meta.h * 0.07 : y1 - y0 + 1);
}

function spritePlan(kind: Exclude<AvatarHat, "none">, g: Geometry, face: FaceSpec, col: string, type: AvatarType, mat: AvatarShading): SpritePlacement[] {
  const top = crownG(g), fy = face.y, headW = headWG(g, top, fy), X = FITX[type]?.[kind] ?? {}, sc = X.s ?? 1, dy = X.dy ?? 0;
  const eyeR = face.rx * face.s * 1.28 * Math.max(1.15, face.ery * 0.92);
  if (kind === "headphones") {
    const yc = Math.max(top + 17, fy - 4) + dy, [l, r] = spanG(g, yc), ch = clamp((fy - top + 16) * 0.46, 20, 30) * sc;
    const B = SPRITE_META.x_hp_band, C = SPRITE_META.x_hp_cup;
    const cs = ch / C.h, cw = C.w * cs, cxL = l - cw * 0.1, cxR = r + cw * 0.1, hingeY = yc - (C.a.center![1] - C.a.hinge![1]) * cs;
    const bs = (cxR - cxL) / (B.a.endR![0] - B.a.endL![0]);
    // The band's inner edge rests just above the highest point of this head between the cups.
    let hi = 1e9;
    for (let x = cxL + 2; x <= cxR - 2; x += 0.5) hi = Math.min(hi, topG(g, x));
    const inner = (B.a.endL![1] - B.a.top![1] - bandThick()) * bs, sy = clamp((hingeY - hi + 1.4) / inner, 0.35, 1.6);
    return [
      { name: "x_hp_band", col, mat, a: mid2(B.a.endL!, B.a.endR!), at: [(cxL + cxR) / 2, hingeY], s: bs, sy },
      { name: "x_hp_cup", col, mat, a: C.a.center!, at: [cxL, yc], s: cs },
      { name: "x_hp_cup", col, mat, a: C.a.center!, at: [cxR, yc], s: cs, flip: true },
    ];
  }
  const name: SpriteName = `x_${kind}`, M2 = SPRITE_META[name];
  if (kind === "bow") {
    // Upper right of the head; drops onto the contour but never over the right eye.
    const eyeTop = fy - eyeR * 1.1 - 2.4, x = 50 + headW * 0.3, below = ((M2.h - M2.a.center![1]) / M2.w) * 1.05;
    let wU = clamp(headW / 56, 0.8, 1.25) * 30 * sc, y = topG(g, x) + headW * 0.06 + dy;
    if (y + below * wU > eyeTop) {
      y = Math.max(topG(g, x) - 2, eyeTop - below * wU);
      if (y + below * wU > eyeTop) wU = Math.max(18, (eyeTop - y) / below);
    }
    return [{ name, col, mat, a: M2.a.center!, at: [x, y], s: wU / M2.w, rot: 0.32 + (X.t ?? 0) }];
  }
  if (kind === "bowtie") {
    // Under the face; on short bodies it shrinks so its top stays clear of the eyes.
    const cx0 = face.x, bot = botG(g, cx0), [l, r] = spanG(g, bot - 7), eyeB = fy + eyeR + 3.2, ar = M2.h / M2.w;
    let wU = clamp((r - l) * 0.5, 22, 34) * sc;
    const room = bot - eyeB;
    if (wU * ar * 0.8 > room) wU = room / (ar * 0.8);
    wU = Math.max(wU, 18);
    const hU = wU * ar;
    return [{ name, col, mat, a: M2.a.center!, at: [cx0, Math.max(eyeB + hU * 0.5, bot - hU * 0.55 - 1.6) + dy], s: wU / M2.w, move: "face" }];
  }
  const hat = (W: number, k: number, sink: number, dx = 0): SpritePlacement[] => {
    const [sy0, cx] = seat(g, top, fy, W, k), sy = sy0 + dy + sink, A = M2.a, baseP = mid2(A.baseL!, A.baseR!);
    let s = W / (A.baseR![0] - A.baseL![0]);
    // Tall heads get a slightly larger hat rather than poking through.
    const crownH = baseP[1] - A.top![1];
    if (sy - crownH * s > top - 1.2) s = Math.min(s * 1.15, (sy - top + 1.2) / crownH);
    // A brim never reaches the eyes, but the hat never shrinks so far the head pokes out above it.
    const eyeTop = fy - eyeR * 1.1 - 1.2, below = (M2.h - baseP[1]) * s;
    if (sy + below > eyeTop) s = Math.max(s * clamp((eyeTop - sy) / below, 0.7, 1), (sy - top + 1.2) / crownH);
    return [{ name, col, mat, a: baseP, at: [cx + dx * W, sy], s, rot: X.t ?? 0 }];
  };
  if (kind === "beanie") return hat(clamp(headW * 0.78, 32, 60) * sc, 0.94, 1);
  if (kind === "bucket") return hat(clamp(headW * 0.7, 30, 54) * sc, 0.98, 0.5);
  if (kind === "cap") return hat(clamp(headW * 0.8, 34, 60) * sc, 0.95, 0.8);
  if (kind === "beret") return hat(clamp(headW * 0.56, 24, 44) * sc, 0.9, 3.2, -0.04);
  return hat(clamp(headW * 0.5, 22, 38) * sc, 0.92, 1.2);
}

interface Parts {
  hat: PartRender[];
  glasses: { frame: PartRender[]; lens: Lens[]; tint: GlassPlan["tint"] } | null;
}
const partsCache = new Map<string, Parts>();
const PARTS_LIMIT = 60;

function partsFor(look: AvatarLook, F: Family, B: BodyRender): Parts {
  const key = [look.type, look.shading, B.ppu.toFixed(3), look.hat, look.accessory, look.glasses, look.frame, getMatcap("metal") ? 1 : 0, getMatcap("plastic") ? 1 : 0].join("|");
  const hit = partsCache.get(key);
  if (hit) return hit;
  const g = B.g, face = F.face;
  // An untouched dark frame on a dark body would vanish.
  let fcol = hex(look.frame);
  if (look.frame === defaultFrame(look.glasses) && luma(bodyRgb(look)) < 95 && luma(fcol) < 95) fcol = [232, 228, 220];
  const gl = look.glasses !== "none" ? glassSpec(look.glasses, face, gapU(face, "plush"), fcol) : null;
  const plan = look.hat !== "none" ? spritePlan(look.hat, g, face, look.accessory, look.type, look.shading) : [];
  const parts: Parts = {
    hat: plan.map((pl) => spritePart(g, pl)).filter((part): part is PartRender => part !== null),
    glasses: gl && { frame: gl.frame.map((spec) => buildPart(g, spec)), lens: gl.lens, tint: gl.tint },
  };
  partsCache.set(key, parts);
  if (partsCache.size > PARTS_LIMIT) partsCache.delete(partsCache.keys().next().value!);
  return parts;
}

function drawPart(ctx: Ctx, B: BodyRender, pt: PartRender, dx: number, dy: number, sx = 1, ax = 0): void {
  const off = (B.M + 50) * B.ppu, X = pt.x - off + dx, Y = pt.y - off + dy;
  if (sx !== 1) {
    ctx.save();
    ctx.translate(ax, 0);
    ctx.scale(sx, 1);
    ctx.translate(-ax, 0);
  }
  if (pt.sh) ctx.drawImage(pt.sh, X, Y);
  ctx.drawImage(pt.cv, X, Y);
  if (sx !== 1) ctx.restore();
}

/** Clear lenses stay see-through, shades are solid black and tea lenses take
 * a light wash of the frame colour. */
function drawLenses(ctx: Ctx, parts: Parts, ppu: number, U: ToScreen, dx: number, dy: number, sx: number, ax: number): void {
  const t = parts.glasses?.tint;
  if (!parts.glasses || !t) return;
  ctx.save();
  ctx.translate(ax, 0);
  ctx.scale(sx, 1);
  ctx.translate(-ax, 0);
  for (const lens of parts.glasses.lens) {
    const path = new Path2D(), [X, Y] = U(lens[1], lens[2]);
    let cy: number, rr: number;
    if (lens[0] === "c") {
      path.arc(X + dx, Y + dy, lens[3] * ppu, 0, TAU);
      cy = Y + dy;
      rr = lens[3] * ppu;
    } else {
      path.roundRect(X + dx, Y + dy, lens[3] * ppu, lens[4] * ppu, lens[5] * ppu);
      cy = Y + dy + (lens[4] * ppu) / 2;
      rr = (lens[4] * ppu) / 2;
    }
    if (t === "black") {
      const g = ctx.createLinearGradient(0, cy - rr, 0, cy + rr);
      g.addColorStop(0, rgbs([11, 11, 16]));
      g.addColorStop(1, rgbs([29, 29, 38]));
      ctx.fillStyle = g;
    } else ctx.fillStyle = rgbs(t, t[3]);
    ctx.fill(path);
  }
  ctx.restore();
}

/* ── Frame ──────────────────────────────────────────────────── */

/** Headroom above the body for tall hats; the body keeps its size and cache. */
const ROOM: Partial<Record<AvatarHat, number>> = { crown: 0.12, beanie: 0.14, bucket: 0.08, cap: 0.08, beret: 0.05 };

export interface PaintOptions {
  dpr: number;
  pose: PoseFrame;
  /** Render a missing body now instead of standing in the nearest yaw. */
  sync: boolean;
  t: number;
  /** Keep the body's front-facing render while the face still turns. */
  steadyBody?: boolean;
  /** Draw the pose's mark (alert, thought, sparkle, sweat, sleep) beside the head: New Bot gallery only. */
  effects?: boolean;
}

/* ── State marks, ported from the Avatar Studio ── */

function markShade(ctx: Ctx, path: Path2D, x: number, y: number, r: number, c: Rgb, shadow = true): void {
  ctx.save();
  if (shadow) {
    ctx.shadowColor = rgbs(BLACK, 0.28);
    ctx.shadowBlur = r * 0.6;
    ctx.shadowOffsetY = r * 0.18;
  }
  const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.45, r * 0.1, x, y, r * 1.15);
  g.addColorStop(0, rgbs(c.map((v) => lerp(v, 255, 0.45))));
  g.addColorStop(0.55, rgbs(c));
  g.addColorStop(1, rgbs(c.map((v) => v * 0.68)));
  ctx.fillStyle = g;
  ctx.fill(path);
  ctx.restore();
}
function markCircle(x: number, y: number, r: number): Path2D {
  const P = new Path2D();
  P.arc(x, y, r, 0, TAU);
  return P;
}
/** A puffy star: rounded tips and soft valleys. */
function markStar(x: number, y: number, r: number, rot: number): Path2D {
  const P = new Path2D(), pt = (i: number, rr: number): Point => {
    const a = rot - Math.PI / 2 + (i / 10) * TAU;
    return [x + Math.cos(a) * rr, y + Math.sin(a) * rr];
  };
  for (let i = 0; i < 10; i += 2) {
    const [ax, ay] = pt(i - 1, r * 0.56), [tx, ty] = pt(i, r * 1.08), [bx, by] = pt(i + 1, r * 0.56);
    if (!i) P.moveTo(ax, ay);
    P.quadraticCurveTo(tx, ty, bx, by);
  }
  P.closePath();
  return P;
}
function markLed(ctx: Ctx, x: number, y: number, r: number, col: Rgb, a: number): void {
  ctx.save();
  ctx.shadowColor = rgbs(col, 0.9 * a);
  ctx.shadowBlur = r * 2.4;
  ctx.fillStyle = rgbs(col.map((v) => lerp(v, 255, 0.35)), 0.25 + 0.75 * a);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
  ctx.restore();
}
function markPill(ctx: Ctx, x: number, y: number, w: number, h: number): void {
  const P = new Path2D();
  P.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
  markShade(ctx, P, x, y, Math.max(w, h) * 0.5, [52, 55, 64]);
}

function drawMarks(ctx: Ctx, look: AvatarLook, p: PoseFrame, S: number, u: number, baseY: number, small: boolean): void {
  const t = p.fxT, mech = look.kind === "mech", lift = p.y * u * 0.6;
  // Top right of the head; badges grow around this anchor so they read at gallery sizes.
  const x0 = S / 2 + 28 * u, y0 = baseY - 35 * u + lift, grow = small ? 1.9 : 1.55;
  const badge = (fn: () => void) => {
    ctx.save();
    ctx.translate(x0, y0);
    ctx.scale(grow, grow);
    ctx.translate(-x0, -y0);
    fn();
    ctx.restore();
  };
  ctx.save();
  if (p.fx === "alert") badge(() => {
    const pop = easeOut(clamp(t * 6, 0, 1)), bob = Math.sin(t * TAU * 2) * 1.2 * u, sc = pop * (1 + 0.06 * Math.sin(t * TAU * 4));
    if (mech) {
      markPill(ctx, x0, y0 + 6 * u + bob, 9 * u, 5 * u);
      const dome = new Path2D();
      dome.arc(x0, y0 + 3.6 * u + bob, 3.2 * u * sc, Math.PI, 0);
      dome.closePath();
      markLed(ctx, x0, y0 + 2.4 * u + bob, 2.4 * u * sc, [255, 176, 60], 0.55 + 0.45 * Math.max(0, Math.sin(t * TAU * 4)));
      markShade(ctx, dome, x0, y0 + 2.4 * u + bob, 3.2 * u, [255, 186, 80], false);
    } else {
      // A small round bubble with a round tail dot and an exclamation mark.
      const r = 5 * u * sc, x = x0, y = y0 + bob;
      markShade(ctx, markCircle(x - r * 0.95, y + r * 1.05, r * 0.26), x - r * 0.95, y + r * 1.05, r * 0.26, [245, 180, 74]);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(Math.sin(t * TAU) * 0.08);
      ctx.translate(-x, -y);
      markShade(ctx, markCircle(x, y, r), x, y, r, [247, 184, 80]);
      ctx.strokeStyle = "#4a3010";
      ctx.fillStyle = "#4a3010";
      ctx.lineCap = "round";
      ctx.lineWidth = r * 0.25;
      ctx.beginPath();
      ctx.moveTo(x, y - r * 0.45);
      ctx.lineTo(x, y + r * 0.08);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y + r * 0.46, r * 0.14, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  });
  if (p.fx === "dots") badge(() => {
    if (mech) {
      const y = y0 + 4 * u;
      markPill(ctx, x0 - 2 * u, y, 18 * u, 6.4 * u);
      for (let i = 0; i < 3; i++) markLed(ctx, x0 - 7 * u + i * 5 * u, y, 1.35 * u, [159, 232, 255], clamp(Math.sin((t * 3 - i * 0.22) * Math.PI), 0, 1));
      return;
    }
    const c: Rgb = [240, 242, 250];
    for (let i = 0; i < 2; i++) {
      const a = clamp(t * 4 - i * 0.3, 0, 1);
      if (a <= 0) continue;
      const r = (1.1 + i * 0.7) * u * easeOut(a), x = x0 - 8 * u + i * 3.6 * u, y = y0 + 8 * u - i * 3.4 * u;
      markShade(ctx, markCircle(x, y, r), x, y, r, c);
    }
    const a = easeOut(clamp(t * 4 - 0.7, 0, 1));
    if (a <= 0) return;
    const cx = x0 + 3 * u, cy = y0 - 2 * u + Math.sin(t * TAU) * 0.8 * u, P = new Path2D();
    for (const [dx, dy, r] of [[-3.4, 0.9, 2.9], [-0.6, -1.2, 3.5], [2.8, -0.4, 3.1], [3.9, 1.4, 2.4], [0.2, 1.6, 3]] as const) {
      const X = cx + dx * u * a, Y = cy + dy * u * a, R = r * u * a;
      P.moveTo(X + R, Y);
      P.arc(X, Y, R, 0, TAU);
    }
    markShade(ctx, P, cx, cy, 5.5 * u * a, c);
    for (let i = 0; i < 3; i++) {
      const k = clamp(Math.sin((t * 2.2 - i * 0.18) * TAU) * 0.5 + 0.5, 0, 1);
      ctx.fillStyle = rgbs([120, 126, 150], 0.35 + 0.5 * k);
      ctx.beginPath();
      ctx.arc(cx - 2.4 * u * a + i * 2.4 * u * a, cy + 0.3 * u - k * 0.5 * u, 0.62 * u * a, 0, TAU);
      ctx.fill();
    }
  });
  if (p.fx === "spark") {
    if (mech) badge(() => {
      const k = clamp(t * 3.4, 0, 1), sc = k < 0.6 ? easeOut(k / 0.6) * 1.12 : 1.12 - 0.12 * easeIo((k - 0.6) / 0.4), r = 4.6 * u * sc;
      ctx.globalAlpha = 1 - smooth(0.8, 1, t);
      markShade(ctx, markCircle(x0, y0 + 2 * u, r), x0, y0 + 2 * u, r, [46, 52, 60]);
      ctx.shadowColor = "rgba(120,255,170,.9)";
      ctx.shadowBlur = r;
      ctx.strokeStyle = "rgb(150,255,190)";
      ctx.lineWidth = r * 0.26;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(x0 - r * 0.4, y0 + 2 * u);
      ctx.lineTo(x0 - r * 0.08, y0 + 2 * u + r * 0.32);
      ctx.lineTo(x0 + r * 0.45, y0 + 2 * u - r * 0.3);
      ctx.stroke();
    });
    else {
      // A gold star stays beside the head, with a brief burst of small ones as it lands.
      for (let i = 0; i < 3; i++) {
        const k = clamp(t * 3.2 - i * 0.16, 0, 1), a = Math.sin(k * Math.PI);
        if (a <= 0.02) continue;
        const ang = -1.3 + i * 0.95, r = (12 + k * 10) * u, x = S / 2 + Math.cos(ang) * (30 * u + r * 0.5), y = baseY - 30 * u + Math.sin(ang) * r + lift;
        const rr = (2.6 + (i === 1 ? 1 : 0)) * u * a;
        markShade(ctx, markStar(x, y, rr, k * 0.8 - 0.4), x, y, rr, [255, 210, 94]);
      }
      badge(() => {
        const k = clamp(t * 4, 0, 1), pop = k < 0.6 ? easeOut(k / 0.6) * 1.15 : 1.15 - 0.15 * easeIo((k - 0.6) / 0.4);
        const r = 5.2 * u * pop * (1 + 0.05 * Math.sin(t * TAU * 3)), rot = Math.sin(t * TAU) * 0.18;
        markShade(ctx, markStar(x0, y0, r, rot), x0, y0, r, [255, 204, 80]);
      });
    }
  }
  if (p.fx === "sweat") {
    if (mech) for (let i = 0; i < 3; i++) {
      const k = (t * 1.5 + i / 3) % 1, r = (2.8 + k * 5.5) * u, x = x0 - 6 * u + k * 5 * u + Math.sin(k * 6 + i) * u, y = y0 + 2 * u - k * 14 * u;
      ctx.globalAlpha = Math.sin(k * Math.PI) * 0.55;
      markShade(ctx, markCircle(x, y, r), x, y, r, [196, 200, 210], false);
      ctx.globalAlpha = 1;
    }
    else {
      const k = (t * 1.2) % 1, x = S * 0.5 + 26 * u, y = baseY - 24 * u + k * 9 * u + lift, r = 4.4 * u * (small ? 1.35 : 1), P = new Path2D();
      P.moveTo(x, y - r * 1.5);
      P.quadraticCurveTo(x + r * 1.1, y + r * 0.1, x, y + r * 0.9);
      P.quadraticCurveTo(x - r * 1.1, y + r * 0.1, x, y - r * 1.5);
      ctx.globalAlpha = Math.sin(k * Math.PI) * 0.95;
      markShade(ctx, P, x, y, r, [196, 232, 255]);
      ctx.strokeStyle = rgbs(WHITE, 0.75);
      ctx.lineWidth = Math.max(0.6, r * 0.14);
      ctx.stroke(P);
      ctx.globalAlpha = 1;
    }
  }
  if (p.fx === "z") {
    if (mech) badge(() => {
      const x = x0, y = y0 + 4 * u, k = (t * 2) % 1;
      markPill(ctx, x, y, 13 * u, 8 * u);
      for (let i = 0; i < 3; i++) {
        const on = k < 0.55 && i <= 2 - Math.floor((k / 0.55) * 3), h = (1.6 + i * 1.3) * u;
        ctx.fillStyle = on ? "rgba(170,236,255,.95)" : "rgba(170,236,255,.16)";
        ctx.fillRect(x - 4 * u + i * 3 * u, y + 2.4 * u - h, 1.8 * u, h);
      }
    });
    else {
      // Zs rise from the top of the head, clear of the body so they read on any colour.
      const ex = S / 2 + 18 * u, ey = baseY - 26 * u + lift, g0 = small ? 1.4 : 1;
      for (let i = 0; i < 3; i++) {
        const k = (t + i / 3) % 1, a = Math.sin(k * Math.PI);
        if (a < 0.03) continue;
        const sz = (3.6 + k * 4.4) * u * g0, x = ex + k * 14 * u + Math.sin(k * 5 + i) * 1.2 * u, y = ey - k * 22 * u, P = new Path2D();
        P.moveTo(x - sz * 0.5, y - sz * 0.5);
        P.lineTo(x + sz * 0.5, y - sz * 0.5);
        P.lineTo(x - sz * 0.5, y + sz * 0.5);
        P.lineTo(x + sz * 0.5, y + sz * 0.5);
        ctx.save();
        ctx.globalAlpha = a;
        ctx.lineWidth = sz * 0.34;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.shadowColor = rgbs(BLACK, 0.22);
        ctx.shadowBlur = sz * 0.4;
        ctx.shadowOffsetY = sz * 0.12;
        const g = ctx.createLinearGradient(x - sz, y - sz, x + sz, y + sz);
        g.addColorStop(0, "rgb(238,240,255)");
        g.addColorStop(1, "rgb(176,182,226)");
        ctx.strokeStyle = g;
        ctx.stroke(P);
        ctx.restore();
      }
    }
  }
  ctx.restore();
}

/** Paint one frame of `look` at `size` CSS pixels into a cleared context. */
export function paintAvatar(ctx: Ctx, size: number, look: AvatarLook, opts: PaintOptions): void {
  const F = FAMILIES[look.type], S = size * opts.dpr, tiny = size <= 24;
  const roomTop = ROOM[look.hat] ?? 0;
  const ppu = (S * (tiny ? 1.0 : 0.88) * (1 - roomTop * 0.55)) / 100;
  let p = opts.pose;
  if (tiny) p = { ...p, yaw: p.yaw * 0.6, y: p.y * 0.5, roll: p.roll * 0.6 };
  const B = body(look, ppu, opts.steadyBody ? 0 : clamp(p.yaw, -0.6, 0.6), opts.sync);
  const cx = S / 2, baseY = S * (0.5 + roomTop * 0.45) + (tiny ? 0 : S * 0.02);
  ctx.save();
  if (!tiny || size >= 20) {
    // Contact shadow.
    const lift = clamp(-p.y / 10, 0, 1), sw = 32 * ppu * (1 - lift * 0.35), shY = baseY + 40 * ppu;
    const gr = ctx.createRadialGradient(cx, shY, 0, cx, shY, sw);
    gr.addColorStop(0, rgbs(BLACK, (look.theme === "light" ? 0.16 : 0.38) * (1 - lift * 0.6)));
    gr.addColorStop(1, rgbs(BLACK, 0));
    ctx.save();
    ctx.translate(cx, shY);
    ctx.scale(1, 0.22);
    ctx.translate(-cx, -shY);
    ctx.fillStyle = gr;
    ctx.fillRect(cx - sw, shY - sw, sw * 2, sw * 2);
    ctx.restore();
  }
  // The head frame: everything below follows the body.
  ctx.translate(cx, baseY + p.y * ppu + 40 * ppu);
  ctx.rotate(p.roll);
  ctx.scale(p.sx, p.sy);
  ctx.translate(0, -40 * ppu);
  const off = (B.M + 50) * B.ppu;
  if (p.spin) {
    ctx.save();
    ctx.rotate(p.spin);
    ctx.drawImage(B.cv, -off, -off);
    ctx.restore();
  } else ctx.drawImage(B.cv, -off, -off);
  const U: ToScreen = (x, y) => [(x - 50) * ppu, (y - 50) * ppu];
  const face = F.face, yaw = p.yaw, soft = F.kind === "plush" || look.shading === "fabric", depth = soft ? 26 : 9;
  const display = F.kind === "mech" && F.disp;
  if (display) drawDisplay(ctx, look, F, p, ppu, U, tiny, opts.t);
  else {
    const fx = face.x + Math.sin(yaw) * depth + p.gx * 2.2, fy = face.y + Math.sin(p.pitch) * depth * 0.8 + p.gy * 1.6;
    drawCheeks(ctx, look, F, p, ppu, U, face.x + Math.sin(yaw) * depth * 0.82, face.y + Math.sin(p.pitch) * depth * 0.45, tiny);
    drawBeads(ctx, look, F, p, ppu, U, fx, fy, tiny, opts.dpr);
  }
  if (F.kind !== "mech" && (look.glasses !== "none" || look.hat !== "none")) {
    const parts = partsFor(look, F, B), ex = Math.sin(yaw) * depth * ppu, ey = Math.sin(p.pitch) * depth * 0.8 * ppu, ax = U(face.x, 0)[0] + ex, sx = Math.cos(yaw);
    if (parts.glasses) {
      // Glasses wrap the head: on a turn the far lens ends at the silhouette.
      ctx.save();
      if (p.spin) ctx.rotate(p.spin);
      ctx.translate(-50 * ppu, -50 * ppu);
      ctx.scale(ppu, ppu);
      ctx.clip(B.g.path);
      ctx.scale(1 / ppu, 1 / ppu);
      ctx.translate(50 * ppu, 50 * ppu);
      if (p.spin) ctx.rotate(-p.spin);
      drawLenses(ctx, parts, ppu, U, ex, ey, sx, ax);
      for (const pt of parts.glasses.frame) drawPart(ctx, B, pt, ex, ey, sx, ax);
      ctx.restore();
    }
    // Hats ride the body's spin.
    ctx.save();
    if (p.spin) ctx.rotate(p.spin);
    for (const pt of parts.hat) drawPart(ctx, B, pt, pt.move === "face" ? ex * 0.6 : ex * 0.12, 0);
    ctx.restore();
  }
  ctx.restore();
  if (opts.effects && p.fx && !tiny) drawMarks(ctx, look, p, S, ppu, baseY, size <= 64);
}

/** Still portraits use one fixed moment of their pose. */
export const STILL_TIME = 1.2;

export function canvas2dSupported(): boolean {
  if (supported === null) {
    try {
      supported = typeof OffscreenCanvas !== "undefined" && typeof Path2D !== "undefined" && typeof ImageData !== "undefined"
        && new OffscreenCanvas(1, 1).getContext("2d") !== null;
    } catch {
      supported = false;
    }
  }
  return supported;
}
let supported: boolean | null = null;
