// ──────────────────────────────────────────────────────────
// Design Mode picker message guard
// ──────────────────────────────────────────────────────────
//
// The Design Mode picker runs in the visited page's main world, so on an
// arbitrary website the page can read the picker and forge every message it
// sends. Nothing here authenticates the sender; instead each message is
// treated as untrusted page input: strictly shaped, size-capped, rebuilt from
// known fields only, and its geometry clamped to the iframe's own viewport.
// A forged message can therefore change only the selection UI of the frame
// that sent it. Sending to chat still requires the user's own submit.

import type { SelectedElement } from "./use-iframe-webview";
import { isLoopbackUrl } from "../../shell/workbench/tabs/localhost-url";
import { ANNOTATE_PICK_COLOR_COUNT } from "../../../../shared/annotate-colors";
import { ANNOTATE_NOTE_ITEMS_MAX } from "./annotate-model";

export type PickedElement = Omit<SelectedElement, "screenshot">;

export interface PickerViewport {
  width: number;
  height: number;
}

export interface PickerCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const STRING_MAX = 8192;
const COMPONENT_NAME_MAX = 512;
const TAG_MAX = 128;
const COORDINATE_MAX = 10_000_000;
const DEVICE_PIXEL_RATIO_MAX = 16;
const PICK_TEXT_MAX = 512;
const PICK_TEXT_KEEP = 160;
const PIN_ID_MAX = 128;
export const PICKER_BATCH_MAX = 200;
export const PICKER_PIN_MAX = 200;

/** The computed-style keys the picker reports (`STYLE_PROPS` in
 *  electron/iframe-picker-script.ts). Anything else is dropped. */
export const PICKER_STYLE_KEYS: readonly string[] = [
  "color",
  "backgroundColor",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textAlign",
  "padding",
  "margin",
  "border",
  "borderRadius",
  "display",
  "flexDirection",
  "justifyContent",
  "alignItems",
  "gap",
  "width",
  "height",
  "position",
  "opacity",
  "boxShadow",
];
const STYLE_KEY_SET = new Set(PICKER_STYLE_KEYS);

// Control and line-separator characters would let page text forge structure in
// the element blocks that are later placed into a chat draft.
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose
const HAS_CONTROL_CHAR = /[\u0000-\u001f\u007f\u2028\u2029]/;
const TAG_RE = /^[a-z][a-z0-9._:-]*$/;

function parsedHttpUrl(value: string): URL | null {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** The picker is available on any ordinary http(s) page. */
export function isPickerPageUrl(url: string): boolean {
  return typeof url === "string" && url.length <= 32_768 && parsedHttpUrl(url) !== null;
}

/** A picker message must come from an http(s) document. Error pages, opaque
 *  ("null") and non-web origins never reach the selection UI. */
export function isPickerSenderOrigin(origin: string): boolean {
  if (typeof origin !== "string" || origin.length > 2048) return false;
  const parsed = parsedHttpUrl(origin);
  return parsed !== null && parsed.origin === origin;
}

/** Whether a message comes from this frame. A page of Zeros' own, an HTML file or an artifact, sits in a closed-off
 *  frame that has no origin: it says "null", as many other frames do, so its window decides. */
export function isFromPickerFrame(
  event: Pick<MessageEvent, "source" | "origin">,
  frame: Window | null | undefined,
  closedOff = false,
): boolean {
  return !!frame && event.source === frame && isSenderOrigin(event.origin, closedOff);
}

const isSenderOrigin = (origin: string, closedOff: boolean): boolean =>
  closedOff ? origin === "null" : isPickerSenderOrigin(origin);

/** Loopback dev servers and the engine-authorized cloud preview origin are the
 *  user's own application. Flows that write page-supplied text into a chat
 *  draft without the chip review step stay limited to those origins. */
export function isLocalDevelopmentPickerOrigin(
  origin: string,
  trustedPreviewOrigin?: string,
): boolean {
  if (!isPickerSenderOrigin(origin)) return false;
  if (isLoopbackUrl(origin)) return true;
  return Boolean(trustedPreviewOrigin) && origin === trustedPreviewOrigin;
}

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length > max) return null;
  return value.replace(CONTROL_CHARS, " ");
}

function finite(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= COORDINATE_MAX
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function validViewport(viewport: PickerViewport): boolean {
  return (
    finite(viewport.width) &&
    finite(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > 0
  );
}

/** Intersect a page-reported element rect with the iframe viewport. */
export function clampPickerRect(
  rect: PickerCaptureRect,
  viewport: PickerViewport,
): PickerCaptureRect {
  const left = clamp(rect.x, 0, viewport.width);
  const top = clamp(rect.y, 0, viewport.height);
  const right = clamp(rect.x + rect.width, left, viewport.width);
  const bottom = clamp(rect.y + rect.height, top, viewport.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export interface PickerMessageContext {
  origin: string;
  viewport: PickerViewport;
  /** The frame shows a page of Zeros' own, without an origin. */
  closedOff?: boolean;
}

/** Validate and rebuild one picker selection. Returns null for any malformed,
 *  oversized or cross-origin payload. */
export function sanitizePickerSelection(
  value: unknown,
  context: PickerMessageContext,
): PickedElement | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!isSenderOrigin(context.origin, context.closedOff === true) || !validViewport(context.viewport))
    return null;
  const raw = value as Record<string, unknown>;

  const selector = cleanString(raw.selector, STRING_MAX);
  if (!selector) return null;
  const tag = typeof raw.tag === "string" ? raw.tag.toLowerCase() : "";
  if (tag.length === 0 || tag.length > TAG_MAX || !TAG_RE.test(tag)) return null;

  let componentName: string | null = null;
  if (raw.componentName != null) {
    const name = cleanString(raw.componentName, STRING_MAX);
    if (name === null) return null;
    componentName = name.slice(0, COMPONENT_NAME_MAX) || null;
  }

  const rawRect = raw.rect as Record<string, unknown> | null | undefined;
  if (
    !rawRect ||
    typeof rawRect !== "object" ||
    !finite(rawRect.x) ||
    !finite(rawRect.y) ||
    !finite(rawRect.width) ||
    !finite(rawRect.height) ||
    rawRect.width < 0 ||
    rawRect.height < 0
  )
    return null;
  const rect = clampPickerRect(
    {
      x: rawRect.x,
      y: rawRect.y,
      width: rawRect.width,
      height: rawRect.height,
    },
    context.viewport,
  );

  const rawClick = raw.click as Record<string, unknown> | null | undefined;
  if (
    !rawClick ||
    typeof rawClick !== "object" ||
    !finite(rawClick.x) ||
    !finite(rawClick.y)
  )
    return null;
  const click = {
    x: clamp(rawClick.x, 0, context.viewport.width),
    y: clamp(rawClick.y, 0, context.viewport.height),
  };

  if (typeof raw.altKey !== "boolean" || typeof raw.hasShadowRoot !== "boolean")
    return null;

  if (typeof raw.href !== "string" || raw.href.length > STRING_MAX) return null;
  let href = "";
  // A closed-off page has no address, and Zeros knows which page it is.
  if (raw.href && !context.closedOff) {
    const parsed = parsedHttpUrl(raw.href);
    // A page may only describe its own document, never claim another origin.
    if (!parsed || parsed.origin !== context.origin) return null;
    parsed.username = "";
    parsed.password = "";
    href = parsed.href;
  }

  let devicePixelRatio: number | undefined;
  if (raw.devicePixelRatio != null) {
    if (
      !finite(raw.devicePixelRatio) ||
      raw.devicePixelRatio <= 0 ||
      raw.devicePixelRatio > DEVICE_PIXEL_RATIO_MAX
    )
      return null;
    devicePixelRatio = raw.devicePixelRatio;
  }

  // Annotate fields are optional so an older picker still validates.
  let colorIndex: number | undefined;
  if (raw.colorIndex !== undefined) {
    if (
      typeof raw.colorIndex !== "number" ||
      !Number.isInteger(raw.colorIndex) ||
      raw.colorIndex < 0 ||
      raw.colorIndex >= ANNOTATE_PICK_COLOR_COUNT
    )
      return null;
    colorIndex = raw.colorIndex;
  }
  // Without a proper number it counts as a new one.
  const mark = Number.isSafeInteger(raw.mark) && (raw.mark as number) > 0 ? (raw.mark as number) : undefined;
  let text: string | undefined;
  if (raw.text !== undefined) {
    const cleaned = cleanString(raw.text, PICK_TEXT_MAX);
    if (cleaned === null) return null;
    text = cleaned.slice(0, PICK_TEXT_KEEP);
  }
  let around: string | undefined;
  if (raw.around !== undefined) {
    const cleaned = cleanString(raw.around, PICK_TEXT_MAX);
    if (cleaned === null) return null;
    around = cleaned;
  }
  if (raw.missing !== undefined && typeof raw.missing !== "boolean") return null;

  let styles: Record<string, string> | undefined;
  if (raw.styles != null) {
    if (typeof raw.styles !== "object" || Array.isArray(raw.styles)) return null;
    const entries = Object.entries(raw.styles as Record<string, unknown>);
    if (entries.length > 100) return null;
    styles = {};
    for (const [key, styleValue] of entries) {
      const cleaned = cleanString(styleValue, STRING_MAX);
      if (cleaned === null) return null;
      if (STYLE_KEY_SET.has(key)) styles[key] = cleaned;
    }
  }

  return {
    selector,
    tag,
    componentName,
    rect,
    click,
    ...(styles ? { styles } : {}),
    altKey: raw.altKey,
    hasShadowRoot: raw.hasShadowRoot,
    href,
    ...(devicePixelRatio !== undefined ? { devicePixelRatio } : {}),
    ...(colorIndex !== undefined ? { colorIndex } : {}),
    ...(mark !== undefined ? { mark } : {}),
    ...(text ? { text } : {}),
    ...(around !== undefined ? { around } : {}),
    ...(raw.missing === true ? { missing: true } : {}),
  };
}

/** Validate a Shift-batch. Oversized batches are dropped whole; individual
 *  malformed entries are skipped. */
export function sanitizePickerBatch(
  value: unknown,
  context: PickerMessageContext,
): PickedElement[] | null {
  if (!Array.isArray(value) || value.length > PICKER_BATCH_MAX) return null;
  const out: PickedElement[] = [];
  for (const item of value) {
    const element = sanitizePickerSelection(item, context);
    if (element) out.push(element);
  }
  return out;
}

export type PickerPicksReason =
  | "click"
  | "toggle"
  | "move"
  | "add-related"
  | "escape"
  | "resolved";
const PICKS_REASONS: ReadonlySet<string> = new Set<PickerPicksReason>([
  "click",
  "toggle",
  "move",
  "add-related",
  "escape",
  "resolved",
]);

export interface PickerPicksUpdate {
  picks: PickedElement[];
  reason: PickerPicksReason;
  /** The pick ↑/↓ act on, or -1. */
  activeIndex: number;
}

/** Validate a `picks-changed` snapshot. Unlike a batch, a snapshot is used
 *  whole or not at all: dropping one malformed pick would shift the indices
 *  the parent uses to address the rest. */
export function sanitizePickerPicks(
  value: unknown,
  context: PickerMessageContext,
): PickerPicksUpdate | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.picks) || raw.picks.length > PICKER_BATCH_MAX)
    return null;
  if (typeof raw.reason !== "string" || !PICKS_REASONS.has(raw.reason))
    return null;
  const picks: PickedElement[] = [];
  for (const item of raw.picks) {
    const pick = sanitizePickerSelection(item, context);
    if (!pick || pick.colorIndex === undefined) return null;
    picks.push(pick);
  }
  const activeIndex =
    typeof raw.active === "number" &&
    Number.isInteger(raw.active) &&
    raw.active >= 0 &&
    raw.active < picks.length
      ? raw.active
      : -1;
  return { picks, reason: raw.reason as PickerPicksReason, activeIndex };
}

/** `space-held`: whether Space is pausing picking in the page. */
export function sanitizePickerSpaceHeld(value: unknown): boolean | null {
  if (!value || typeof value !== "object") return null;
  const held = (value as { held?: unknown }).held;
  return typeof held === "boolean" ? held : null;
}

function pinId(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= PIN_ID_MAX &&
    !HAS_CONTROL_CHAR.test(value)
    ? value
    : null;
}

/** `pin-hover` / `pin-click`: a pin id, or null when the pointer left a pin.
 *  Undefined for a malformed message. The id only selects among the pins the
 *  parent itself sent. */
export function sanitizePickerPinEvent(value: unknown): string | null | undefined {
  if (!value || typeof value !== "object") return undefined;
  const id = (value as { id?: unknown }).id;
  if (id === null) return null;
  return pinId(id) ?? undefined;
}

/** The viewport box a `pin-hover` / `pin-click` names, clamped to the
 *  iframe. Null when it is missing or malformed; the parent then places the
 *  note without it. */
export function sanitizePickerPinRect(
  value: unknown,
  viewport: PickerViewport,
): PickerCaptureRect | null {
  if (!value || typeof value !== "object" || !validViewport(viewport)) return null;
  const rect = (value as { rect?: unknown }).rect as Record<string, unknown> | null | undefined;
  if (
    !rect ||
    typeof rect !== "object" ||
    !finite(rect.x) ||
    !finite(rect.y) ||
    !finite(rect.width) ||
    !finite(rect.height) ||
    rect.width < 0 ||
    rect.height < 0
  )
    return null;
  return clampPickerRect(
    { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    viewport,
  );
}

/** Which pin the page could find, and a selector for each of its targets that is there. */
export interface PickerPinStatus {
  id: string;
  found: boolean;
  places?: Array<string | null>;
}

function pinPlaces(value: unknown): Array<string | null> | null {
  if (!Array.isArray(value) || value.length > ANNOTATE_NOTE_ITEMS_MAX) return null;
  const out = value.map((place) => (place === null ? null : cleanString(place, STRING_MAX)));
  // A place that is no text is refused, not taken for a part that is gone.
  return out.some((place, index) => place === "" || (place === null) !== (value[index] === null)) ? null : out;
}

/** `pins-status`: which pins the page could find. */
export function sanitizePickerPinsStatus(value: unknown): PickerPinStatus[] | null {
  if (!value || typeof value !== "object") return null;
  const list = (value as { pins?: unknown }).pins;
  if (!Array.isArray(list) || list.length > PICKER_PIN_MAX) return null;
  const out: PickerPinStatus[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") return null;
    const id = pinId((item as { id?: unknown }).id);
    const found = (item as { found?: unknown }).found;
    if (!id || typeof found !== "boolean") return null;
    const { places: said } = item as { places?: unknown };
    const places = said === undefined ? undefined : pinPlaces(said);
    if (places === null) return null;
    out.push({ id, found, ...(places ? { places } : {}) });
  }
  return out;
}

/** The address of the page that says something, as that page has it. */
export function pickerPageAddress(value: object): string | undefined {
  return cleanString((value as { page?: unknown }).page, STRING_MAX) ?? undefined;
}

/** One element under a region, as the page described it. */
export interface PickerRegionElement {
  selector: string;
  tag: string;
  componentName: string | null;
  text: string;
  hasShadowRoot: boolean;
}

export const PICKER_REGION_ELEMENTS_MAX = 12;
/** Thinner than this on either side, a drag makes no region. */
export const PICKER_REGION_MIN = 8;

export type PickerRegionDragPhase = "move" | "end" | "cancel";

export interface PickerRegionDrag {
  phase: PickerRegionDragPhase;
  /** iframe-viewport CSS px, clamped to the iframe. */
  rect: PickerCaptureRect;
  /** The page's scroll when the box was measured. */
  scroll: { x: number; y: number };
}

function scrollPoint(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  return finite(raw.x) && finite(raw.y) ? { x: raw.x, y: raw.y } : null;
}

/** `region-drag`: the box of a drag on the page. An `end` box thinner than
 *  PICKER_REGION_MIN after clamping is reported as `cancel`. */
export function sanitizePickerRegionDrag(
  value: unknown,
  viewport: PickerViewport,
): PickerRegionDrag | null {
  if (!value || typeof value !== "object" || !validViewport(viewport)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.phase !== "move" && raw.phase !== "end" && raw.phase !== "cancel") return null;
  const rect = raw.rect as Record<string, unknown> | null | undefined;
  if (
    !rect ||
    typeof rect !== "object" ||
    !finite(rect.x) ||
    !finite(rect.y) ||
    !finite(rect.width) ||
    !finite(rect.height) ||
    rect.width < 0 ||
    rect.height < 0
  )
    return null;
  const scroll = scrollPoint(raw.scroll);
  if (!scroll) return null;
  const clamped = clampPickerRect(
    { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    viewport,
  );
  const phase =
    raw.phase === "end" &&
    (clamped.width < PICKER_REGION_MIN || clamped.height < PICKER_REGION_MIN)
      ? "cancel"
      : raw.phase;
  return { phase, rect: clamped, scroll };
}

/** `page-scroll`: the page's scroll offset. */
export function sanitizePickerScroll(value: unknown): { x: number; y: number } | null {
  return scrollPoint(value);
}

function regionElement(value: unknown): PickerRegionElement | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const selector = cleanString(raw.selector, STRING_MAX);
  if (!selector) return null;
  const tag = typeof raw.tag === "string" ? raw.tag.toLowerCase() : "";
  if (tag.length === 0 || tag.length > TAG_MAX || !TAG_RE.test(tag)) return null;
  let componentName: string | null = null;
  if (raw.componentName != null) {
    const name = cleanString(raw.componentName, STRING_MAX);
    if (name === null) return null;
    componentName = name.slice(0, COMPONENT_NAME_MAX) || null;
  }
  let text = "";
  if (raw.text !== undefined) {
    const cleaned = cleanString(raw.text, PICK_TEXT_MAX);
    if (cleaned === null) return null;
    text = cleaned.slice(0, PICK_TEXT_KEEP);
  }
  if (raw.hasShadowRoot !== undefined && typeof raw.hasShadowRoot !== "boolean") return null;
  return { selector, tag, componentName, text, hasShadowRoot: raw.hasShadowRoot === true };
}

/** `capture-ready`: the answer to one of this parent's own capture requests,
 *  with the elements under the region. Null for an unknown request; malformed
 *  elements are skipped and the list is bounded. */
export function sanitizePickerCaptureReady(
  value: unknown,
  isPending: (requestId: string) => boolean,
): { requestId: string; elements: PickerRegionElement[] } | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const requestId = raw.requestId;
  if (typeof requestId !== "string" || requestId.length > 128 || !isPending(requestId))
    return null;
  const list = Array.isArray(raw.elements) ? raw.elements.slice(0, 200) : [];
  const elements: PickerRegionElement[] = [];
  for (const item of list) {
    if (elements.length >= PICKER_REGION_ELEMENTS_MAX) break;
    const element = regionElement(item);
    if (element) elements.push(element);
  }
  return { requestId, elements };
}

export type PickerRegionKey = "pen" | "ellipse" | "rect" | "arrow" | "undo";
const REGION_KEYS: ReadonlySet<string> = new Set<PickerRegionKey>([
  "pen",
  "ellipse",
  "rect",
  "arrow",
  "undo",
]);

/** `region-key`: a drawing tool's key, or ⌘Z, pressed in the page. */
export function sanitizePickerRegionKey(value: unknown): PickerRegionKey | null {
  if (!value || typeof value !== "object") return null;
  const key = (value as { key?: unknown }).key;
  return typeof key === "string" && REGION_KEYS.has(key) ? (key as PickerRegionKey) : null;
}

export interface CaptureRegionInput {
  /** iframe.getBoundingClientRect() in main-window CSS px. */
  frame: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  /** iframe.offsetWidth/offsetHeight: unscaled layout size. */
  layout: { width: number; height: number };
  /** Element rect in iframe-viewport CSS px (already viewport-clamped). */
  element: PickerCaptureRect;
  /** Window viewport size. */
  window: { width: number; height: number };
  /** Bounds of overflow-clipping ancestors, per clipped axis. */
  clips?: ReadonlyArray<{
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
  }>;
}

/** Translate a picked element rect into main-window coordinates, intersected
 *  with the iframe, every clipping ancestor and the window. Returns null when
 *  nothing of the element is visibly inside the iframe. */
export function computePickerCaptureRegion(
  input: CaptureRegionInput,
): PickerCaptureRect | null {
  return computePickerCaptureBox(input)?.window ?? null;
}

/** computePickerCaptureRegion's rect, and the same visible part back in
 *  iframe-viewport CSS px, so drawings line up with what was captured. */
export function computePickerCaptureBox(
  input: CaptureRegionInput,
): { window: PickerCaptureRect; viewport: PickerCaptureRect } | null {
  const { frame, layout, element } = input;
  // Canvas Mode transforms the iframe wrapper. Picker rects remain in the
  // iframe's unscaled CSS coordinates, while capturePage expects main-window
  // coordinates, so apply the live transform scale on both axes.
  const scaleX = layout.width > 0 ? frame.width / layout.width : 1;
  const scaleY = layout.height > 0 ? frame.height / layout.height : 1;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY)) return null;
  const elLeft = frame.left + element.x * scaleX;
  const elTop = frame.top + element.y * scaleY;
  const elRight = elLeft + element.width * scaleX;
  const elBottom = elTop + element.height * scaleY;

  let clipLeft = Math.max(0, frame.left);
  let clipTop = Math.max(0, frame.top);
  let clipRight = Math.min(input.window.width, frame.right);
  let clipBottom = Math.min(input.window.height, frame.bottom);
  for (const clip of input.clips ?? []) {
    if (clip.left !== undefined) clipLeft = Math.max(clipLeft, clip.left);
    if (clip.right !== undefined) clipRight = Math.min(clipRight, clip.right);
    if (clip.top !== undefined) clipTop = Math.max(clipTop, clip.top);
    if (clip.bottom !== undefined) clipBottom = Math.min(clipBottom, clip.bottom);
  }
  const x = Math.max(clipLeft, elLeft);
  const y = Math.max(clipTop, elTop);
  const right = Math.min(clipRight, elRight);
  const bottom = Math.min(clipBottom, elBottom);
  const width = right - x;
  const height = bottom - y;
  if (!(width > 0) || !(height > 0)) return null;
  return {
    window: { x, y, width, height },
    viewport: {
      x: (x - frame.left) / scaleX,
      y: (y - frame.top) / scaleY,
      width: width / scaleX,
      height: height / scaleY,
    },
  };
}

/** ⌘⇧D forwarded from inside the page is honored only while the user is
 *  actually focused in that iframe, and at most once per interval. */
export function createPickerToggleGate(minIntervalMs = 300) {
  let lastAcceptedAt = Number.NEGATIVE_INFINITY;
  return (context: {
    tabActive: boolean;
    windowFocused: boolean;
    frameFocused: boolean;
    now: number;
  }): boolean => {
    if (!context.tabActive || !context.windowFocused || !context.frameFocused)
      return false;
    if (context.now - lastAcceptedAt < minIntervalMs) return false;
    lastAcceptedAt = context.now;
    return true;
  };
}

/** A key the page forwards (`region-key`, `regions-escape`) counts only
 *  while the user is in that iframe: the picker sends one only from a real
 *  keydown there, so a page script cannot undo the user's drawings or clear
 *  their regions while they work elsewhere. */
export function pickerPageKeyAllowed(context: {
  tabActive: boolean;
  windowFocused: boolean;
  frameFocused: boolean;
}): boolean {
  return context.tabActive && context.windowFocused && context.frameFocused;
}

/** Sliding-window limiter for page-originated selection messages, each of
 *  which can trigger screenshot IPC. */
export function createPickerRateLimiter(maxEvents = 20, windowMs = 1000) {
  const timestamps: number[] = [];
  return (now: number): boolean => {
    while (timestamps.length > 0 && now - timestamps[0] >= windowMs)
      timestamps.shift();
    if (timestamps.length >= maxEvents) return false;
    timestamps.push(now);
    return true;
  };
}
