// The 37 avatar silhouettes, drawn into a 100-unit box, with where each
// family's face or display sits and how it moves.

import type { AvatarKind, AvatarType } from "./avatar-config";

export type FamilyMotion = "bounce" | "sway" | "spin" | "jelly" | "twinkle" | "float" | "roll" | "heavy" | "stiff" | "gear" | "press" | "swing";

export interface FaceSpec {
  x: number;
  y: number;
  gap: number;
  rx: number;
  ry: number;
  s: number;
  slant: number;
  ery: number;
  pr: number;
  cg?: number;
  bl?: "on" | "opt";
  mot: FamilyMotion;
}
export interface DisplaySpec {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  eyes: 1 | 2;
  bar?: readonly [number, number, number, number];
}
export interface Family {
  kind: AvatarKind;
  face: FaceSpec;
  /** Morphological closing (units) that rounds creases between lobes. */
  close?: number;
  /** Opening (units) that rounds sharp tips. */
  round?: number;
  disp?: DisplaySpec;
  holes?: readonly (readonly [number, number, number])[];
  /** Raised keycap top: x, y, w, h, radius. */
  cap?: readonly [number, number, number, number, number];
  draw(path: Path2D): void;
}

const TAU = Math.PI * 2;
type Point = readonly [number, number];

function circ(p: Path2D, x: number, y: number, r: number): void {
  p.moveTo(x + r, y);
  p.arc(x, y, r, 0, TAU);
}
function rpoly(p: Path2D, pts: readonly Point[], r: number | readonly number[]): void {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[(i + n - 1) % n]!, b = pts[i]!, c = pts[(i + 1) % n]!;
    if (i === 0) p.moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    p.arcTo(b[0], b[1], (b[0] + c[0]) / 2, (b[1] + c[1]) / 2, typeof r === "number" ? r : r[i]!);
  }
  p.closePath();
}
function rrect(p: Path2D, x: number, y: number, w: number, h: number, r: number | readonly number[]): void {
  rpoly(p, [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], r);
}
function polar(p: Path2D, f: (a: number) => Point, n = 96): void {
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * TAU, r = f(a), x = 50 + Math.cos(a) * r[0], y = 50 + Math.sin(a) * r[1];
    if (i) p.lineTo(x, y);
    else p.moveTo(x, y);
  }
  p.closePath();
}
function ngon(n: number, r: number, rot: number, cx = 50, cy = 50, sy = 1): Point[] {
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = rot + (i / n) * TAU;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r * sy]);
  }
  return out;
}

const FACE_DEFAULTS: FaceSpec = { x: 50, y: 53, gap: 17, rx: 4.7, ry: 5.9, s: 1, slant: 0, ery: 1, pr: 0.74, mot: "bounce" };

type FamilyInput = Omit<Family, "face"> & { face: Partial<FaceSpec> };

const SOURCE: Record<AvatarType, FamilyInput> = {
  clover: { kind: "plush", face: { bl: "opt", y: 56, cg: 26, mot: "sway", s: 1.06 }, close: 9, draw: (p) => { circ(p, 50, 50, 21); for (const [x, y] of [[31, 50], [69, 50], [50, 31], [50, 69]] as const) circ(p, x, y, 20); } },
  flower: { kind: "plush", face: { bl: "on", y: 56, cg: 20, s: 1.05, pr: 0.92, mot: "spin" }, close: 7, draw: (p) => { circ(p, 50, 52, 25); for (let i = 0; i < 5; i++) { const a = -Math.PI / 2 + (i / 5) * TAU; circ(p, 50 + Math.cos(a) * 23, 52 + Math.sin(a) * 23, 17); } } },
  bloom: { kind: "plush", face: { bl: "on", y: 56, cg: 22, s: 1.06, pr: 0.9, mot: "jelly" }, close: 6, draw: (p) => { circ(p, 50, 50, 27); for (let i = 0; i < 6; i++) { const a = -Math.PI / 2 + (i / 6) * TAU; circ(p, 50 + Math.cos(a) * 24.5, 50 + Math.sin(a) * 24.5, 17.5); } } },
  star: { kind: "plush", face: { y: 59, gap: 14, cg: 18, s: 1.05, ery: 1.12, pr: 0.8, mot: "twinkle" }, close: 5, draw: (p) => { const o: Point[] = []; for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + (i / 10) * TAU, r = i % 2 ? 25 : 46; o.push([50 + Math.cos(a) * r, 54 + Math.sin(a) * r]); } rpoly(p, o, o.map((_, i) => (i % 2 ? 12 : 8))); } },
  ghost: { kind: "plush", face: { bl: "on", y: 50, cg: 22, s: 1.1, ery: 1.3, mot: "float" }, close: 1.5, round: 2.5, draw: (p) => { p.moveTo(17, 80); p.lineTo(17, 46); p.arc(50, 46, 33, Math.PI, 0); p.lineTo(83, 80); for (let i = 0; i < 3; i++) { const x0 = 83 - i * 22; p.bezierCurveTo(x0, 93, x0 - 10, 94, x0 - 11, 84); p.bezierCurveTo(x0 - 12, 94, x0 - 22, 93, x0 - 22, 78); } p.closePath(); } },
  circle: { kind: "plush", face: { bl: "opt", y: 56, cg: 28, s: 1.18, mot: "roll" }, draw: (p) => circ(p, 50, 50, 40) },
  hexagon: { kind: "plush", face: { y: 56, cg: 24, pr: 0.8, s: 1.12 }, draw: (p) => rpoly(p, ngon(6, 43, -Math.PI / 2), 13) },
  square: { kind: "plush", face: { y: 55, cg: 30, s: 1.1, pr: 0.6, mot: "jelly" }, draw: (p) => rrect(p, 13, 13, 74, 74, 20) },
  triangle: { kind: "plush", face: { y: 66, gap: 15, cg: 18, s: 0.95, mot: "sway" }, draw: (p) => rpoly(p, [[50, 10], [92, 86], [8, 86]], [14, 18, 18]) },
  blob: { kind: "plush", face: { bl: "on", x: 48, y: 55, cg: 24, s: 1.05, mot: "jelly" }, draw: (p) => polar(p, (a) => { const r = 37 + 4 * Math.sin(3 * a + 1) + 2.5 * Math.sin(5 * a + 2) + 2 * Math.sin(2 * a); return [r, r * 0.97]; }) },
  drop: { kind: "plush", face: { bl: "opt", y: 67, cg: 20, s: 1.05, ery: 1.12, mot: "jelly" }, close: 2, round: 5, draw: (p) => { const cx = 50, cy = 61, r = 30, ty = 9, a = Math.asin(r / (cy - ty)); p.moveTo(cx, ty); p.lineTo(cx + r * Math.cos(a), cy - r * Math.sin(a)); p.arc(cx, cy, r, -a, Math.PI + a); p.closePath(); } },
  cloud: { kind: "plush", face: { bl: "on", y: 61, cg: 26, s: 1.0, mot: "float" }, close: 7, draw: (p) => { circ(p, 32, 60, 19); circ(p, 52, 46, 25); circ(p, 70, 58, 19); rrect(p, 18, 52, 66, 26, 13); } },
  pill: { kind: "plush", face: { bl: "opt", y: 53, cg: 28, s: 1.1, pr: 0.6, mot: "roll" }, draw: (p) => rrect(p, 12, 25, 76, 50, 25) },
  pebble: { kind: "plush", face: { bl: "opt", y: 59, cg: 26, s: 1.05, mot: "heavy" }, draw: (p) => polar(p, (a) => { const s = Math.sin(a); return [41 + 2 * Math.cos(2 * a), (s > 0 ? 29 : 35) + 1.5 * Math.sin(3 * a)]; }) },
  cat: { kind: "plush", face: { bl: "on", y: 64, cg: 24, mot: "sway" }, close: 7, draw: (p) => { circ(p, 50, 58, 34); rpoly(p, [[18, 48], [22, 12], [46, 30]], 6); rpoly(p, [[82, 48], [78, 12], [54, 30]], 6); } },
  alien: { kind: "plush", face: { y: 52, gap: 20, rx: 6.4, ry: 7.6, slant: 0.35, cg: 27, ery: 1.3, mot: "float" }, draw: (p) => { p.moveTo(50, 90); p.bezierCurveTo(28, 90, 10, 64, 11, 44); p.bezierCurveTo(12, 22, 30, 10, 50, 10); p.bezierCurveTo(70, 10, 88, 22, 89, 44); p.bezierCurveTo(90, 64, 72, 90, 50, 90); p.closePath(); } },
  bean: { kind: "plush", face: { bl: "on", x: 46, y: 53, cg: 22, mot: "roll" }, close: 4, draw: (p) => polar(p, (a) => { const r = 38 - 8 * Math.max(0, Math.cos(a - 0.2)) ** 6; return [r * 1.1, r * 0.86]; }) },
  droid: { kind: "mech", face: { y: 57, gap: 18, cg: 26, mot: "stiff" }, close: 3, disp: { x: 50, y: 52, w: 48, h: 26, r: 10, eyes: 2 }, draw: (p) => { rrect(p, 18, 20, 64, 66, [30, 30, 16, 16]); circ(p, 15, 56, 9); circ(p, 85, 56, 9); } },
  mech: { kind: "mech", face: { y: 55, gap: 19, cg: 28, mot: "stiff" }, disp: { x: 50, y: 50, w: 52, h: 26, r: 10, eyes: 2, bar: [50, 31, 18, 3] }, holes: [[19, 33, 2.6], [81, 33, 2.6], [19, 67, 2.6], [81, 67, 2.6]], draw: (p) => rpoly(p, [[22, 22], [78, 22], [92, 36], [92, 64], [78, 78], [22, 78], [8, 64], [8, 36]], 7) },
  bracket: { kind: "mech", face: { x: 50, y: 52, gap: 17, cg: 24, pr: 0.6, mot: "stiff" }, close: 8, disp: { x: 60, y: 50, w: 26, h: 24, r: 8, eyes: 1, bar: [35, 50, 15, 4.4] }, holes: [[17, 25, 3], [83, 25, 3], [17, 75, 3], [83, 75, 3]], draw: (p) => { rrect(p, 20, 30, 60, 40, 6); for (const [x, y] of [[17, 25], [83, 25], [17, 75], [83, 75]] as const) circ(p, x, y, 12); } },
  cog: { kind: "mech", face: { y: 54, gap: 15, s: 0.95, cg: 22, pr: 0.95, mot: "gear" }, close: 1.5, disp: { x: 47, y: 50, w: 24, h: 24, r: 9, eyes: 1, bar: [65, 50, 3.4, 12] }, draw: (p) => { const o: Point[] = []; for (let i = 0; i < 12; i++) { const a = (i / 12) * TAU; for (const [da, r] of [[-0.13, 34], [-0.07, 44], [0.07, 44], [0.13, 34]] as const) o.push([50 + Math.cos(a + da) * r, 50 + Math.sin(a + da) * r]); } rpoly(p, o, 2.5); } },
  keycap: { kind: "mech", face: { y: 50, gap: 16, cg: 26, pr: 0.7, mot: "press" }, cap: [20, 16, 60, 56, 10], disp: { x: 50, y: 45, w: 42, h: 22, r: 9, eyes: 2 }, draw: (p) => rrect(p, 10, 12, 80, 76, 14) },
  key: { kind: "mech", face: { x: 34, y: 52, gap: 12, s: 0.85, cg: 17, pr: 0.9, mot: "swing" }, close: 3, disp: { x: 34, y: 50, w: 22, h: 20, r: 8, eyes: 1 }, holes: [[86, 50, 0]], draw: (p) => { circ(p, 34, 50, 25); rrect(p, 52, 43, 40, 14, 3); rrect(p, 70, 52, 7, 13, 2); rrect(p, 82, 52, 8, 10, 2); } },
  hexplate: { kind: "mech", face: { y: 55, gap: 18, cg: 26, mot: "stiff" }, disp: { x: 50, y: 52, w: 44, h: 23, r: 9, eyes: 2, bar: [50, 33, 14, 3] }, draw: (p) => rpoly(p, ngon(6, 44, 0, 50, 50, 0.82), 8) },
  diamond: { kind: "mech", face: { y: 54, gap: 15, s: 0.92, cg: 20, ery: 1.1, mot: "sway" }, disp: { x: 50, y: 50, w: 22, h: 20, r: 7, eyes: 1, bar: [68, 50, 10, 3.4] }, holes: [[50, 24, 2.4], [50, 76, 2.4]], draw: (p) => rpoly(p, [[50, 14], [92, 50], [50, 86], [8, 50]], 9) },
  arch: { kind: "mech", face: { y: 63, gap: 18, cg: 28, pr: 0.65, mot: "stiff" }, round: 6, disp: { x: 50, y: 58, w: 46, h: 24, r: 10, eyes: 2, bar: [50, 40, 16, 3] }, holes: [[16, 80, 2.4], [84, 80, 2.4]], draw: (p) => { p.moveTo(8, 86); p.lineTo(8, 56); p.arc(50, 56, 42, Math.PI, 0); p.lineTo(92, 86); p.closePath(); } },
  chip: { kind: "mech", face: { y: 54, gap: 16, cg: 24, pr: 0.8, mot: "stiff" }, close: 1, disp: { x: 50, y: 50, w: 40, h: 22, r: 8, eyes: 2 }, draw: (p) => { rrect(p, 20, 20, 60, 60, 8); for (let i = 0; i < 4; i++) { const t = 29 + i * 14; rrect(p, t - 3, 9, 6, 14, 2); rrect(p, t - 3, 77, 6, 14, 2); rrect(p, 9, t - 3, 14, 6, 2); rrect(p, 77, t - 3, 14, 6, 2); } } },
  trigon: { kind: "mech", face: { y: 62, mot: "sway" }, disp: { x: 50, y: 61, w: 24, h: 22, r: 8, eyes: 1, bar: [50, 41, 10, 3] }, holes: [[50, 25, 2.2], [23, 77, 2.2], [77, 77, 2.2]], draw: (p) => rpoly(p, [[50, 9], [93, 86], [7, 86]], [12, 16, 16]) },
  shield: { kind: "mech", face: { y: 42, mot: "stiff" }, disp: { x: 50, y: 40, w: 46, h: 22, r: 9, eyes: 2 }, holes: [[21, 24, 2.2], [79, 24, 2.2]], draw: (p) => rpoly(p, [[12, 15], [88, 15], [88, 52], [50, 90], [12, 52]], [10, 10, 16, 12, 16]) },
  mushroom: { kind: "mech", face: { y: 38, mot: "sway" }, close: 4, disp: { x: 50, y: 37, w: 48, h: 22, r: 9, eyes: 2 }, holes: [[42, 78, 2], [58, 78, 2]], draw: (p) => { rrect(p, 8, 15, 84, 44, [22, 22, 12, 12]); rrect(p, 31, 50, 38, 36, 9); } },
  cloudlet: { kind: "mech", face: { y: 58, mot: "stiff" }, close: 6, disp: { x: 50, y: 59, w: 40, h: 20, r: 8, eyes: 2 }, draw: (p) => { circ(p, 30, 58, 19); circ(p, 52, 44, 24); circ(p, 72, 58, 18); rrect(p, 12, 54, 76, 30, 14); } },
  slant: { kind: "mech", face: { y: 52, mot: "stiff" }, disp: { x: 48, y: 53, w: 40, h: 22, r: 8, eyes: 2, bar: [66, 33, 12, 3] }, holes: [[21, 70, 2.2], [81, 32, 2.2]], draw: (p) => rpoly(p, [[27, 23], [93, 23], [74, 79], [7, 79]], 10) },
  stepped: { kind: "mech", face: { y: 56, mot: "press" }, disp: { x: 50, y: 57, w: 48, h: 22, r: 8, eyes: 2, bar: [50, 24, 14, 3] }, holes: [[17, 76, 2], [83, 76, 2]], draw: (p) => rpoly(p, [[28, 17], [72, 17], [72, 30], [90, 30], [90, 83], [10, 83], [10, 30], [28, 30]], [6, 6, 3, 8, 10, 10, 8, 3]) },
  blossom: { kind: "mech", face: { y: 50, mot: "gear" }, close: 5, disp: { x: 48, y: 50, w: 24, h: 22, r: 8, eyes: 1, bar: [65, 50, 3.2, 12] }, draw: (p) => { circ(p, 50, 50, 26); for (let i = 0; i < 6; i++) { const a = -Math.PI / 2 + (i / 6) * TAU; circ(p, 50 + Math.cos(a) * 25, 50 + Math.sin(a) * 25, 17); } } },
  card: { kind: "mech", face: { y: 50, mot: "stiff" }, disp: { x: 44, y: 50, w: 46, h: 22, r: 8, eyes: 2 }, holes: [[16, 28, 2], [16, 72, 2]], draw: (p) => rpoly(p, [[10, 21], [74, 21], [90, 37], [90, 50], [83, 55], [90, 60], [90, 79], [10, 79]], [8, 6, 6, 2, 2, 2, 8, 8]) },
  capsule: { kind: "mech", face: { y: 54, mot: "roll" }, close: 4, disp: { x: 50, y: 54, w: 46, h: 22, r: 10, eyes: 2 }, draw: (p) => { rrect(p, 9, 33, 82, 42, 21); circ(p, 27, 33, 9); circ(p, 73, 33, 9); } },
  pentagon: { kind: "mech", face: { y: 57, mot: "sway" }, disp: { x: 50, y: 58, w: 36, h: 21, r: 8, eyes: 2, bar: [50, 38, 12, 3] }, holes: [[50, 21, 2.2]], draw: (p) => rpoly(p, ngon(5, 44, -Math.PI / 2, 50, 55), 10) },
};

export const FAMILIES = Object.fromEntries(
  Object.entries(SOURCE).map(([type, family]) => [type, { ...family, face: { ...FACE_DEFAULTS, ...family.face } }]),
) as Record<AvatarType, Family>;

/** Where a close-up of the face or display centres, in body units. */
export function faceFocus(type: AvatarType): readonly [number, number] {
  const family = FAMILIES[type];
  return family.disp ? [family.disp.x, family.disp.y] : [family.face.x, family.face.y];
}
