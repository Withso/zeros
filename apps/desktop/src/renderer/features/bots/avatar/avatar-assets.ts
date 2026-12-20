// Look-dev assets for the avatar renderer: matcaps per material, the fur
// height tile and the tintable accessory renders (beauty plus tint mask).
// They are decoded on first use. Portraits wait for them so a Bot never
// paints once without its material and again with it.

import furHeightUrl from "./assets/fur-height.webp";
import matcapCrispUrl from "./assets/matcap-crisp.webp";
import matcapFabricUrl from "./assets/matcap-fabric.webp";
import matcapFlatUrl from "./assets/matcap-flat.webp";
import matcapMetalUrl from "./assets/matcap-metal.webp";
import matcapPlasticUrl from "./assets/matcap-plastic.webp";
import matcapSmoothUrl from "./assets/matcap-smooth.webp";
import extraBeanieMaskUrl from "./assets/extra-beanie-m.webp";
import extraBeanieUrl from "./assets/extra-beanie.webp";
import extraBeretMaskUrl from "./assets/extra-beret-m.webp";
import extraBeretUrl from "./assets/extra-beret.webp";
import extraBowMaskUrl from "./assets/extra-bow-m.webp";
import extraBowUrl from "./assets/extra-bow.webp";
import extraBowtieMaskUrl from "./assets/extra-bowtie-m.webp";
import extraBowtieUrl from "./assets/extra-bowtie.webp";
import extraBucketMaskUrl from "./assets/extra-bucket-m.webp";
import extraBucketUrl from "./assets/extra-bucket.webp";
import extraCapMaskUrl from "./assets/extra-cap-m.webp";
import extraCapUrl from "./assets/extra-cap.webp";
import extraCrownMaskUrl from "./assets/extra-crown-m.webp";
import extraCrownUrl from "./assets/extra-crown.webp";
import extraHpBandMaskUrl from "./assets/extra-hp-band-m.webp";
import extraHpBandUrl from "./assets/extra-hp-band.webp";
import extraHpCupMaskUrl from "./assets/extra-hp-cup-m.webp";
import extraHpCupUrl from "./assets/extra-hp-cup.webp";
import type { AvatarHat } from "./avatar-config";

export type MatcapName = "fabric" | "plastic" | "crisp" | "smooth" | "flat" | "metal";
export type SpriteName = "x_beanie" | "x_bucket" | "x_cap" | "x_beret" | "x_crown" | "x_bow" | "x_bowtie" | "x_hp_band" | "x_hp_cup";
export type Point = readonly [number, number];

export interface Matcap {
  w: number;
  d: Uint8ClampedArray;
}
export interface HeightTile {
  n: number;
  h: Float32Array;
}
/** Render size and the anchors each fit measures from, in sprite pixels.
 * `ref` is the luminance of the untinted base colour. */
export interface SpriteMeta {
  w: number;
  h: number;
  ref: number;
  a: Readonly<Record<string, Point>>;
}

export const SPRITE_META: Readonly<Record<SpriteName, SpriteMeta>> = {
  x_beanie: { w: 336, h: 200, ref: 0.855, a: { baseL: [33.5, 172.9], baseR: [302.5, 172.9], top: [168, 5] } },
  x_bucket: { w: 336, h: 143, ref: 0.868, a: { baseL: [74.6, 96], baseR: [261.4, 96], top: [168, 3.7], brimL: [3, 127.6], brimR: [333, 123.3] } },
  x_cap: { w: 336, h: 209, ref: 0.897, a: { baseL: [29.7, 145.9], baseR: [306.7, 145.9], top: [168.2, 3.9], brimL: [2.5, 184.7], brimR: [333.9, 184.7] } },
  x_beret: { w: 336, h: 144, ref: 0.829, a: { baseL: [47.1, 92.6], baseR: [251.6, 136], top: [178.1, 7.5] } },
  x_crown: { w: 336, h: 208, ref: 0.6, a: { baseL: [49.4, 200.1], baseR: [286.6, 200.1], top: [168, 4] } },
  x_bow: { w: 336, h: 236, ref: 0.741, a: { center: [168, 111.1] } },
  x_bowtie: { w: 336, h: 182, ref: 0.734, a: { center: [168, 91] } },
  x_hp_band: { w: 336, h: 228, ref: 0.761, a: { endL: [11.9, 218.9], endR: [324.1, 218.9], top: [168, 3.4] } },
  x_hp_cup: { w: 179, h: 336, ref: 0.816, a: { hinge: [94.2, 13.1], center: [94.2, 176.7] } },
};

const MATCAP_URLS: Record<MatcapName, string> = {
  fabric: matcapFabricUrl, plastic: matcapPlasticUrl, crisp: matcapCrispUrl,
  smooth: matcapSmoothUrl, flat: matcapFlatUrl, metal: matcapMetalUrl,
};
const SPRITE_URLS: Record<SpriteName, readonly [beauty: string, mask: string]> = {
  x_beanie: [extraBeanieUrl, extraBeanieMaskUrl],
  x_bucket: [extraBucketUrl, extraBucketMaskUrl],
  x_cap: [extraCapUrl, extraCapMaskUrl],
  x_beret: [extraBeretUrl, extraBeretMaskUrl],
  x_crown: [extraCrownUrl, extraCrownMaskUrl],
  x_bow: [extraBowUrl, extraBowMaskUrl],
  x_bowtie: [extraBowtieUrl, extraBowtieMaskUrl],
  x_hp_band: [extraHpBandUrl, extraHpBandMaskUrl],
  x_hp_cup: [extraHpCupUrl, extraHpCupMaskUrl],
};

export function spritesForHat(hat: AvatarHat): readonly SpriteName[] {
  if (hat === "none") return [];
  if (hat === "headphones") return ["x_hp_band", "x_hp_cup"];
  return [`x_${hat}`];
}

type Surface = OffscreenCanvas | HTMLCanvasElement;

export function makeCanvas(w: number, h: number): Surface {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

async function decode(url: string): Promise<ImageData> {
  const image = new Image();
  image.decoding = "async";
  image.src = url;
  await image.decode();
  const canvas = makeCanvas(image.naturalWidth, image.naturalHeight);
  const ctx = canvas.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (!ctx) throw new Error("2D canvas unavailable");
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, image.naturalWidth, image.naturalHeight);
}

function heights(data: ImageData): HeightTile {
  const n = data.width, h = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) h[i] = data.data[i * 4]! / 255;
  return { n, h };
}

const matcaps: Partial<Record<MatcapName, Matcap>> = {};
const sprites = new Map<SpriteName, { beauty: ImageData; mask: ImageData }>();
let fur: HeightTile | null = null;
let base: Promise<void> | null = null;
let baseSettled = false;
const pendingSprites = new Map<SpriteName, Promise<void>>();
const settledSprites = new Set<SpriteName>();
const listeners = new Set<() => void>();

// A failed decode settles too: the renderer then shades procedurally or omits
// that extra instead of waiting forever.
function settle<T>(work: Promise<T>, done: (value: T) => void): Promise<void> {
  return work.then(done, () => undefined);
}
function notify(): void {
  for (const listener of [...listeners]) listener();
}

function loadBase(): void {
  if (base) return;
  const jobs = (Object.keys(MATCAP_URLS) as MatcapName[]).map((name) =>
    settle(decode(MATCAP_URLS[name]), (data) => { matcaps[name] = { w: data.width, d: data.data }; }));
  jobs.push(settle(decode(furHeightUrl), (data) => { fur = heights(data); }));
  base = Promise.all(jobs).then(() => {
    baseSettled = true;
    notify();
  });
}

function loadSprite(name: SpriteName): void {
  if (pendingSprites.has(name)) return;
  const [beautyUrl, maskUrl] = SPRITE_URLS[name];
  pendingSprites.set(name, settle(Promise.all([decode(beautyUrl), decode(maskUrl)]), ([beauty, mask]) => {
    sprites.set(name, { beauty, mask });
  }).then(() => {
    settledSprites.add(name);
    notify();
  }));
}

/** True once everything a portrait with this extra needs has settled;
 * otherwise starts loading it and returns false. */
export function avatarAssetsReady(hat: AvatarHat): boolean {
  loadBase();
  let ready = baseSettled;
  for (const name of spritesForHat(hat)) {
    loadSprite(name);
    ready &&= settledSprites.has(name);
  }
  return ready;
}

export function onAvatarAssets(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getMatcap = (name: MatcapName): Matcap | null => matcaps[name] ?? null;
export const getFur = (): HeightTile | null => fur;
export const getSprite = (name: SpriteName): { beauty: ImageData; mask: ImageData } | null => sprites.get(name) ?? null;
