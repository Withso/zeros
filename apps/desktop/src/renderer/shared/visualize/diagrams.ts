// Draws Mermaid code as pictures. A closed-off frame (diagram-frame.ts) draws
// them one at a time and is only there while there is something to draw. What
// it sends back is shown as an image, so nothing in a diagram joins the page.

import type { ThemeVariant } from "../theme/prefs";

/** The colours a diagram is drawn in: a shipped look, or the reader's own. */
export interface DiagramLook {
  key: string;
  variant: ThemeVariant;
  colors?: Record<string, string>;
}

/** What is known of a diagram once it was drawn. The same in every look. */
export interface Diagram {
  width: number;
  height: number;
  name: string;
}

interface Picture {
  code: string;
  look: DiagramLook;
  url?: string;
  /** Not drawn in this look. Asking again tries again. */
  failed: boolean;
  /** Blocks near the view that need it. */
  holders: number;
  /** Turns further away that need its size before they enter the page. */
  ahead: number;
  /** How far from the view, in px. The nearest is drawn first. */
  distance: number;
}

const CODE_LIMIT = 50_000;
const SVG_LIMIT = 2_000_000;
const SIDE_LIMIT = 20_000;
const BOOT_MS = 15_000;
const DRAW_MS = 5_000;
const IDLE_MS = 30_000;
const PICTURE_LIMIT = 60;
const PICTURE_BYTES = 8_000_000;
const KNOWN_LIMIT = 200;

/** Oldest first, both. */
const pictures = new Map<string, Picture>();
const known = new Map<string, Diagram | null>();
const listeners = new Set<() => void>();

let shownLook = "";
let drawing = false;
/** The library or the frame did not start. The next diagram tries again. */
let stopped = false;
let frame: HTMLIFrameElement | null = null;
let requests = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
let sweep: ReturnType<typeof setTimeout> | undefined;

const keyOf = (code: string, look: DiagramLook) => look.key + "\n" + code;

export function isDrawable(code: string): boolean {
  return code.length <= CODE_LIMIT && code.trim() !== "";
}

export function subscribeDiagrams(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Undefined until it was drawn once, null when it cannot be drawn. */
export function knownDiagram(code: string): Diagram | null | undefined {
  return known.get(code);
}

/** Null when it could not be drawn in this look. */
export function diagramPicture(code: string, look: DiagramLook): string | null | undefined {
  const picture = pictures.get(keyOf(code, look));
  return picture?.failed ? null : picture?.url;
}

/** Draws the diagram, and keeps its picture until released. The appearance
 * that is not on screen is infinitely far away: drawn last. */
export function wantDiagram(code: string, look: DiagramLook, distance = 0): () => void {
  return ask(code, look, distance, "holders");
}

/** Draws the diagram for a turn that is not in the page yet, so that it enters
 * with its final height. The picture is kept like one that nobody shows. */
export function prepareDiagram(code: string, look: DiagramLook, distance: number): () => void {
  return ask(code, look, distance, "ahead");
}

function ask(code: string, look: DiagramLook, distance: number, as: "holders" | "ahead"): () => void {
  const key = keyOf(code, look);
  const picture = pictures.get(key) ?? { code, look, failed: false, holders: 0, ahead: 0, distance };
  pictures.delete(key);
  pictures.set(key, picture);
  picture.distance = picture.holders || picture.ahead ? Math.min(picture.distance, distance) : distance;
  picture[as] += 1;
  picture.failed = false;
  if (distance !== Infinity) shownLook = look.key;
  stopped = false;
  void drawNext();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    picture[as] -= 1;
    // A block that asks again right away, as on a theme switch, finds it here.
    sweep ??= setTimeout(() => {
      sweep = undefined;
      letGo();
    });
  };
}

function publish(): void {
  for (const listener of [...listeners]) listener();
}

function letGo(): void {
  const before = pictures.size;
  const held = [...pictures.values()].filter(({ holders }) => holders);
  let count = held.length;
  let bytes = held.reduce((total, { url }) => total + (url?.length ?? 0), 0);
  for (const [key, { url, failed, look, holders, ahead }] of [...pictures].reverse()) {
    if (holders || (ahead && !url && !failed)) continue;
    if (url && look.key === shownLook && count < PICTURE_LIMIT && bytes + url.length <= PICTURE_BYTES) {
      count += 1;
      bytes += url.length;
    } else pictures.delete(key);
  }
  if (pictures.size !== before) publish();
}

function remember(code: string, diagram: Diagram | null): void {
  known.delete(code);
  known.set(code, diagram);
  if (known.size > KNOWN_LIMIT) known.delete(known.keys().next().value!);
}

function nearest(): Picture | undefined {
  return [...pictures.values()]
    .filter(({ code, url, failed, holders, ahead }) => (holders || ahead) && !url && !failed && known.get(code) !== null)
    .reduce<Picture | undefined>((best, picture) => best && best.distance <= picture.distance ? best : picture, undefined);
}

async function drawNext(): Promise<void> {
  if (drawing || stopped) return;
  clearTimeout(idle);
  if (!nearest()) {
    idle = setTimeout(removeFrame, IDLE_MS);
    return;
  }
  drawing = true;
  try {
    frame ??= await openFrame();
    // Asked again: something nearer may have come while the frame opened.
    const next = nearest();
    const drawn = next && await draw(frame, next);
    if (next) {
      next.url = drawn?.url;
      next.failed = !drawn;
      // Only the look on screen says that a diagram cannot be drawn, and only
      // while it was never drawn.
      if (!known.has(next.code) && (drawn || next.look.key === shownLook)) remember(next.code, drawn?.diagram ?? null);
      publish();
    }
  } catch {
    stopped = true;
  }
  drawing = false;
  if (!stopped) letGo();
  void drawNext();
}

function removeFrame(): void {
  frame?.remove();
  frame = null;
}

/** The first message from `source` that `accept` takes, or null in time. */
function reply(source: () => Window | null, limit: number, accept: (data: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown> | null>((resolve) => {
    const settle = (data: Record<string, unknown> | null) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(data);
    };
    const receive = ({ source: from, data }: MessageEvent) => {
      if (from && from === source() && data?.type === "zeros-diagram" && accept(data)) settle(data);
    };
    const timer = setTimeout(() => settle(null), limit);
    window.addEventListener("message", receive);
  });
}

async function openFrame(): Promise<HTMLIFrameElement> {
  const { diagramFrameHtml } = await import("./diagram-frame");
  const html = await diagramFrameHtml();
  const element = document.createElement("iframe");
  element.setAttribute("sandbox", "allow-scripts");
  element.setAttribute("aria-hidden", "true");
  element.referrerPolicy = "no-referrer";
  element.tabIndex = -1;
  // Laid out, because a diagram measures its own text, but never seen. Charts
  // take the frame's width; this one stays readable in a narrow chat.
  element.style.cssText = "position:fixed;top:0;left:-200vw;width:640px;height:480px;border:0;visibility:hidden;pointer-events:none";
  element.srcdoc = html;
  const started = reply(() => element.contentWindow, BOOT_MS, ({ ready }) => ready === true);
  document.body.append(element);
  if (await started) return element;
  element.remove();
  throw new Error("The diagram frame did not start");
}

async function draw(target: HTMLIFrameElement, { code, look }: Picture): Promise<{ url: string; diagram: Diagram } | null> {
  const id = ++requests;
  const answered = reply(() => target.contentWindow, DRAW_MS, (data) => data.id === id);
  // The frame has no origin of its own to address.
  target.contentWindow?.postMessage({ id, code, variant: look.variant, colors: look.colors }, "*");
  const answer = await answered;
  if (!answer) {
    // It may be stuck in this diagram, so the next one gets a new frame.
    removeFrame();
    return null;
  }
  const { svg, width, height, name } = answer;
  if (typeof svg !== "string" || !svg.startsWith("<svg") || svg.length > SVG_LIMIT || !isSide(width) || !isSide(height)) return null;
  const url = "data:image/svg+xml," + encodeURIComponent(svg);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    return null;
  }
  return { url, diagram: { width, height, name: typeof name === "string" && name.trim().slice(0, 200) || "Diagram" } };
}

function isSide(value: unknown): value is number {
  return typeof value === "number" && value >= 1 && value <= SIDE_LIMIT;
}
