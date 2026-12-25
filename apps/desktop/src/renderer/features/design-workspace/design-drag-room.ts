import type { DesignRuntimeNodeDetails, DesignRuntimeNodeGeometry } from "@zeros/protocol/design-runtime";
import { designLocalDelta, designSelectionBox, designSelectionOverlayFrame, designTranslatedNodeGeometry } from "./design-canvas-math";
import type { DesignLayoutDrop } from "./design-layout-drag";
import { designLayoutMode } from "./design-layout-values";
import { designParentDelta } from "./design-movement-geometry";
import { paintDesignNodeOverlayGeometry } from "./design-workspace-overlays";

interface Point { x: number; y: number }
type Styles = Record<string, string | null>;
type Shape = Pick<DesignRuntimeNodeDetails, "rect" | "box" | "borderCoordinateSpace">;

/** `duration-base`, for the layers that make room and the one that lands. */
export const DESIGN_ROOM_MS = 150;
/** Past this many layers on the move at once, they change places without a slide. */
const MOST_SLIDES = 48;
const NEAR = 0.6;

/** `ease-move`, the curve of what moves on the screen: cubic-bezier(0.4, 0, 0.2, 1). */
export function designMoveEase(progress: number): number {
  if (progress <= 0 || progress >= 1) return progress <= 0 ? 0 : 1;
  let low = 0, high = 1;
  for (let step = 0; step < 20; step++) {
    const t = (low + high) / 2;
    if (3 * (1 - t) * t * ((1 - t) * 0.4 + t * 0.2) + t ** 3 < progress) low = t;
    else high = t;
  }
  return low * low * (3 - 2 * low);
}

/** A layer's own `translate` with the hand's way added to it. */
export function designHandTranslate(own: string | undefined, by: Point): string {
  const [x = "0px", y = "0px", z] = own && own !== "none" ? own.split(/\s+(?![^(]*\))/) : [];
  const add = (value: string, delta: number) => {
    const pixels = `${Math.round(delta * 1000) / 1000 || 0}px`;
    return parseFloat(value) === 0 ? pixels : `calc(${value} + ${pixels})`;
  };
  return [add(x, by.x), add(y, by.y), ...(z ? [z] : [])].join(" ");
}

/** The layers a row, a column or a grid places, in the order it places them. */
export function designRoomChildren(targets: readonly DesignRuntimeNodeDetails[], parentId: string): DesignRuntimeNodeDetails[] {
  return targets
    .filter((target) => target.layout?.parentId === parentId && target.visible && !["absolute", "fixed"].includes(target.styles.position ?? ""))
    .sort((a, b) => Number(a.styles.order || 0) - Number(b.styles.order || 0));
}

const upright = ({ childCoordinateSpace: space }: DesignRuntimeNodeDetails) => !space || (Math.abs(space[1]) < 0.001 && Math.abs(space[2]) < 0.001);
const pixels = (value: string | undefined) => parseFloat(value ?? "") || 0;

/** Where each layer of a parent stands once `nodeId` takes the place before
 * `beforeId`, from the places measured when the drag began. Null when only
 * layout can tell: uneven cells, wrapped rows of different sizes, a new layer. */
export function designRoomSlots(
  parent: DesignRuntimeNodeDetails,
  children: readonly DesignRuntimeNodeDetails[],
  nodeId: string,
  beforeId: string | null,
): Map<string, Point> | null {
  const node = children.find(({ oid }) => oid === nodeId);
  if (!node || !upright(parent)) return null;
  const next = children.filter((child) => child !== node);
  const at = beforeId === null ? next.length : next.findIndex(({ oid }) => oid === beforeId);
  if (at < 0) return null;
  next.splice(at, 0, node);
  const slots = (place: (child: DesignRuntimeNodeDetails, index: number) => Point) =>
    new Map(next.map((child, index) => [child.oid, place(child, index)]));
  if (next.every((child, index) => child === children[index])) return slots(({ rect }) => ({ x: rect.x, y: rect.y }));

  const flow = designLayoutMode(parent.styles.display ?? "");
  if (flow === "flex") {
    const column = (parent.styles.flexDirection ?? "row").startsWith("column");
    const axis = column ? "y" : "x", size = column ? "height" : "width";
    const scale = parent.childCoordinateSpace?.[column ? 3 : 0] ?? 1;
    const lead = (child: DesignRuntimeNodeDetails) => pixels(child.styles[column ? "marginTop" : "marginLeft"]) * scale;
    const trail = (child: DesignRuntimeNodeDetails) => pixels(child.styles[column ? "marginBottom" : "marginRight"]) * scale;
    const start = (child: DesignRuntimeNodeDetails) => child.rect[axis] - lead(child);
    const end = (child: DesignRuntimeNodeDetails) => child.rect[axis] + child.rect[size] + trail(child);
    const flipped = children[0].rect[axis] > children[1].rect[axis];
    const line = flipped ? [...children].reverse() : children;
    const gap = start(line[1]) - end(line[0]);
    // One line with the same gap everywhere keeps both in any order.
    if (line.every((child, index) => !index || (child.rect[axis] > line[index - 1].rect[axis] && Math.abs(start(child) - end(line[index - 1]) - gap) < NEAR))) {
      let edge = start(line[0]);
      const along = new Map((flipped ? [...next].reverse() : next).map((child) => {
        const place = edge + lead(child);
        edge = place + child.rect[size] + trail(child) + gap;
        return [child.oid, place];
      }));
      return slots(({ oid, rect }) => column ? { x: rect.x, y: along.get(oid)! } : { x: along.get(oid)!, y: rect.y });
    }
  }
  // Layers of one size change places without moving a cell.
  const [first] = children;
  const alike = children.every(({ rect, styles }) =>
    Math.abs(rect.width - first.rect.width) < NEAR && Math.abs(rect.height - first.rect.height) < NEAR &&
    ["marginTop", "marginRight", "marginBottom", "marginLeft"].every((side) => pixels(styles[side]) === pixels(first.styles[side])) &&
    ["gridColumnStart", "gridColumnEnd", "gridRowStart", "gridRowEnd"].every((line) => ["auto", ""].includes(styles[line] ?? "")));
  return alike ? slots((_child, index) => ({ x: children[index].rect.x, y: children[index].rect.y })) : null;
}

/** The first guess for a layer new to this parent, corrected once it is measured. */
function likelySlot(parent: DesignRuntimeNodeDetails, children: readonly DesignRuntimeNodeDetails[], node: Shape, beforeId: string | null): Point {
  const column = (parent.styles.flexDirection ?? "row").startsWith("column") && designLayoutMode(parent.styles.display ?? "") === "flex";
  const before = children.find(({ oid }) => oid === beforeId), last = children.at(-1);
  if (before) return { x: before.rect.x, y: before.rect.y };
  if (last) return column ? { x: last.rect.x, y: last.rect.y + last.rect.height } : { x: last.rect.x + last.rect.width, y: last.rect.y };
  const [a, , , d, e, f] = parent.childCoordinateSpace ?? [1, 0, 0, 1, parent.rect.x, parent.rect.y];
  return upright(parent) ? { x: e + a * pixels(parent.styles.paddingLeft), y: f + d * pixels(parent.styles.paddingTop) } : { x: node.rect.x, y: node.rect.y };
}

/** A layer that something else moves already is left out of the slides. */
const standsInPlace = (parent: DesignRuntimeNodeDetails, { layout, rect }: DesignRuntimeNodeDetails) => {
  const [a, , , d, e, f] = parent.childCoordinateSpace ?? [1, 0, 0, 1, parent.rect.x, parent.rect.y];
  return !!layout && Math.abs(e + a * layout.x - rect.x) < 1.5 && Math.abs(f + d * layout.y - rect.y) < 1.5;
};

const paintsGround = ({ tag, styles }: DesignRuntimeNodeDetails) => ["img", "picture", "video", "canvas"].includes(tag) ||
  (!!styles.backgroundImage && styles.backgroundImage !== "none") ||
  (!!styles.backgroundColor && !/^transparent$|^rgba\(.*,\s*0\)$|\/\s*0\)$/.test(styles.backgroundColor));

/** The area a parent cuts its layers to; a side it leaves open is endless. */
export interface DesignRoomCut {
  id: string;
  left: number; top: number; right: number; bottom: number;
  /** Top left, top right, bottom right, bottom left. */
  corners: number[];
}
const FAR = 10_000;

/** Null for a parent that shows what hangs out of it. */
export function designRoomCut({ oid, rect, styles }: Pick<DesignRuntimeNodeDetails, "oid" | "rect" | "styles">): DesignRoomCut | null {
  const [x = "visible", y = x] = (styles.overflow ?? "").split(/\s+/).filter(Boolean);
  const cutsX = (styles["overflow-x"] ?? styles.overflowX ?? x) !== "visible", cutsY = (styles["overflow-y"] ?? styles.overflowY ?? y) !== "visible";
  if (!cutsX && !cutsY) return null;
  const [top, right, bottom, left] = ["Top", "Right", "Bottom", "Left"].map((side) => pixels(styles[`border${side}Width`]));
  const round = (corner: string, ...edges: number[]) => cutsX && cutsY ? Math.max(0, pixels(styles[`border${corner}Radius`]) - Math.max(...edges)) : 0;
  return {
    id: oid,
    left: cutsX ? rect.x + left : -FAR, right: cutsX ? rect.x + rect.width - right : FAR,
    top: cutsY ? rect.y + top : -FAR, bottom: cutsY ? rect.y + rect.height - bottom : FAR,
    corners: [round("TopLeft", top, left), round("TopRight", top, right), round("BottomRight", bottom, right), round("BottomLeft", bottom, left)],
  };
}

/** What all of them leave to see, as a `clip-path`; empty when nothing cuts. */
export function designRoomClipPath(cuts: readonly DesignRoomCut[]): string {
  if (!cuts.length) return "";
  const left = Math.max(...cuts.map((cut) => cut.left)), top = Math.max(...cuts.map((cut) => cut.top));
  const right = Math.max(left, Math.min(...cuts.map((cut) => cut.right))), bottom = Math.max(top, Math.min(...cuts.map((cut) => cut.bottom)));
  const most = Math.min(right - left, bottom - top) / 2;
  // A corner is round only where it is the corner of the parent that rounds it.
  const corners = [["left", "top"], ["right", "top"], ["right", "bottom"], ["left", "bottom"]] as const;
  const [a, b, c, d] = corners.map(([x, y], index) =>
    Math.min(most, Math.max(0, ...cuts.filter((cut) => cut[x] === { left, right }[x] && cut[y] === { top, bottom }[y]).map((cut) => cut.corners[index]))));
  return `path("${roundBox(left, top, right - left, bottom - top, a, b, c, d)}")`;
}

const roundBox = (x: number, y: number, w: number, h: number, a: number, b = a, c = a, d = a) =>
  `M${x + a} ${y}h${w - a - b}a${b} ${b} 0 0 1 ${b} ${b}v${h - b - c}a${c} ${c} 0 0 1 ${-c} ${c}h${c + d - w}a${d} ${d} 0 0 1 ${-d} ${-d}v${a + d - h}a${a} ${a} 0 0 1 ${a} ${-a}z`;

const SVG = "http://www.w3.org/2000/svg";

/** While a layer is dragged inside a row, a column or a grid it stays in the
 * hand: layout gives it its new place at once, `translate` carries it from
 * there to the pointer. A dashed box shows that place, and the layers around
 * it slide out of the way. Nothing here is saved. */
export function createDesignDragRoom({ article, node, reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches }: {
  article: HTMLElement;
  /** Where the layer stood, with the styles its own `translate`, order in depth and corners are read from. */
  node: DesignRuntimeNodeDetails;
  reducedMotion?: () => boolean;
}) {
  const chrome = document.createElement("div");
  chrome.className = "zd-design-drag-room";
  chrome.dataset.designDragRoom = "";
  chrome.hidden = true;
  const lift = document.createElement("div"), slotBox = document.createElement("div");
  const corners = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"].map((corner) => pixels(node.styles[corner]));
  lift.dataset.designDragLift = "";
  lift.className = "absolute";
  const shadow = document.createElement("div");
  shadow.className = "zd-design-drag-shadow";
  shadow.style.borderRadius = corners.map((corner) => `calc(${corner}px * var(--design-canvas-zoom))`).join(" ");
  shadow.hidden = !paintsGround(node);
  lift.append(shadow);
  slotBox.dataset.designDragSlot = "";
  slotBox.className = "absolute";
  const dashes = document.createElementNS(SVG, "svg"), edge = document.createElementNS(SVG, "rect");
  dashes.setAttribute("class", "zd-design-drag-slot");
  edge.setAttribute("rx", String(Math.min(...corners)));
  dashes.append(edge);
  slotBox.append(dashes);
  chrome.append(slotBox, lift);
  article.append(chrome);

  const measured = new Map<string, Point>();
  const uneven = new Set<string>();
  const slides = new Map<string, { by: Point; since: number; space: DesignRuntimeNodeDetails["childCoordinateSpace"] }>();
  /** The layers beside the dragged one that carry a style of the drag. */
  const touched = new Set<string>();
  let shape: Shape = node;
  let place: { key: string; parent: DesignRuntimeNodeDetails; slot: Point; slots: Map<string, Point> | null } | null = null;
  const resting: string[] = [];

  const left = (id: string, now: number): Point => {
    const slide = slides.get(id);
    const share = slide ? 1 - designMoveEase((now - slide.since) / DESIGN_ROOM_MS) : 0;
    return { x: (slide?.by.x ?? 0) * share, y: (slide?.by.y ?? 0) * share };
  };
  const stopSliding = () => {
    resting.push(...slides.keys());
    slides.clear();
  };
  const local = (space: DesignRuntimeNodeDetails["childCoordinateSpace"], by: Point) => designParentDelta(space ?? [1, 0, 0, 1, 0, 0], by);
  const others = (now: number) => {
    const updates = resting.splice(0).filter((id) => !slides.has(id)).map((nodeId) => ({ nodeId, styles: { translate: "none" } as Styles }));
    for (const [nodeId, slide] of slides) {
      touched.add(nodeId);
      const by = left(nodeId, now);
      if (now - slide.since >= DESIGN_ROOM_MS) slides.delete(nodeId);
      updates.push({ nodeId, styles: { translate: now - slide.since >= DESIGN_ROOM_MS ? "none" : designHandTranslate(undefined, local(slide.space, by)) } });
    }
    return updates;
  };
  const at = (origin: Point): Shape => designTranslatedNodeGeometry(shape, origin.x - shape.rect.x, origin.y - shape.rect.y);

  return {
    touched,
    /** Whether a layer is still on its way to its new place. */
    get moving() { return slides.size > 0 || resting.length > 0; },
    /** Where layout puts the layer, without the hand. */
    get slot(): Point | null { return place?.slot ?? null; },
    geometry: <Node extends Shape>(from: Node, origin: Point): Node => ({ ...from, ...at(origin) }),
    /** The styles that show `drop` with the layer at `hand`. */
    carry(drop: Pick<DesignLayoutDrop, "parentId" | "beforeId" | "styles">, hand: Point, targets: readonly DesignRuntimeNodeDetails[], now = performance.now()) {
      const key = `${drop.parentId} ${drop.beforeId}`;
      const parent = targets.find(({ oid }) => oid === drop.parentId)!;
      if (place?.key !== key) {
        const children = designRoomChildren(targets, parent.oid);
        const slots = uneven.has(parent.oid) ? null : designRoomSlots(parent, children, node.oid, drop.beforeId);
        // The first place is the one the layer was picked up from.
        const from = place ? (place.parent.oid === parent.oid ? place.slots : null)
          : node.layout?.parentId === parent.oid ? new Map(children.map(({ oid, rect }) => [oid, { x: rect.x, y: rect.y }])) : null;
        const ways = !slots || !from || reducedMotion() ? [] : children.flatMap((child) => {
          const old = from.get(child.oid), to = slots.get(child.oid)!, rest = left(child.oid, now);
          if (child.oid === node.oid || !old || !standsInPlace(parent, child)) return [];
          const by = { x: old.x + rest.x - to.x, y: old.y + rest.y - to.y };
          return Math.hypot(by.x, by.y) < NEAR ? [] : [{ id: child.oid, by }];
        });
        stopSliding();
        if (ways.length <= MOST_SLIDES) for (const { id, by } of ways) slides.set(id, { by, since: now, space: parent.childCoordinateSpace });
        place = { key, parent, slots, slot: measured.get(key) ?? slots?.get(node.oid) ??
          likelySlot(parent, children.filter(({ oid }) => oid !== node.oid), shape, drop.beforeId) };
      }
      const { slot } = place;
      return {
        own: { translate: designHandTranslate(drop.styles.translate ?? node.styles.translate, local(parent.childCoordinateSpace, { x: hand.x - slot.x, y: hand.y - slot.y })), "z-index": "2147483647" } as Styles,
        others: others(now),
      };
    },
    /** Layout's answer for the layer drawn at `hand`. True when it stands
     * elsewhere than expected and has to be drawn again. */
    settled(geometry: DesignRuntimeNodeGeometry, hand: Point): boolean {
      if (!place) return false;
      const off = { x: geometry.rect.x - hand.x, y: geometry.rect.y - hand.y };
      const slot = { x: place.slot.x + off.x, y: place.slot.y + off.y };
      shape = geometry;
      measured.set(place.key, slot);
      if (Math.hypot(off.x, off.y) < NEAR) return false;
      if (place.slots) {
        uneven.add(place.parent.oid);
        stopSliding();
      }
      place = { ...place, slot, slots: null };
      return true;
    },
    /** The styles that give every layer back to layout. A free layer that
     * landed in a row may have lost its own `translate` to it. */
    rest(translate: string | null = null) {
      const lifted = place !== null;
      stopSliding();
      place = null;
      chrome.hidden = true;
      return {
        own: (lifted ? { translate: translate ?? (node.styles.translate || "none"), "z-index": node.styles.zIndex || "auto" } : {}) as Styles,
        others: others(0),
      };
    },
    /** Draw the place and the shadow; `strength` fades both out as the layer lands. */
    paint(hand: Point, strength = 1) {
      chrome.hidden = !place;
      if (!place) return;
      const slotFrame = designSelectionOverlayFrame(designSelectionBox(at(place.slot)));
      paintDesignNodeOverlayGeometry(slotBox, slotFrame);
      paintDesignNodeOverlayGeometry(lift, designSelectionOverlayFrame(designSelectionBox(at(hand))));
      slotBox.style.opacity = strength < 1 ? "0" : "";
      shadow.style.opacity = strength < 1 ? String(strength) : "";
      // The dashes run behind the layer in the hand, though they are drawn above the document.
      const { width, height } = slotFrame, by = designLocalDelta({ x: hand.x - place.slot.x, y: hand.y - place.slot.y }, slotFrame.rotation);
      const radius = Math.min(...corners, width / 2, height / 2);
      dashes.style.clipPath = `path(evenodd, "${roundBox(-FAR, -FAR, 2 * FAR + width, 2 * FAR + height, 0)}${roundBox(by.x, by.y, width, height, radius)}")`;
    },
    /** Shadow and dashes end where the document cuts the layer itself. */
    cut(cuts: readonly DesignRoomCut[]) { chrome.style.clipPath = designRoomClipPath(cuts); },
    remove() { chrome.remove(); },
  };
}

export type DesignDragRoom = ReturnType<typeof createDesignDragRoom>;
