import { designShadowHostOfContent } from "@zeros/design-web";
import { identifyDesignHtmlNodes } from "@zeros/design-web/html";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { DESIGN_TOOL_LIMITS, designLayerKeys, type DesignLookRow } from "./agent-tools";
import { designNodeRecords, healDesignOids, isShadowDesignNodeElement } from "./node-identities";

type Element = DefaultTreeAdapterTypes.Element;

/** One layer a frame's file holds. Layers stand in file order, so everything
 * inside `layers[i]` is `layers[i + 1]` up to `layers[layers[i].end - 1]`. */
export interface DesignFrameLayer {
  /** What its address says after the `#`. */
  key: string;
  /** The id this layer carries in the frame's rendered page. */
  renderId: string;
  element: Element;
  parent: number | null;
  end: number;
}

/** The layers a frame's file writes. What a placed component draws inside
 * itself belongs to that component's own file. */
export function designFrameLayers(source: string): DesignFrameLayer[] {
  const document = parse(source, { sourceCodeLocationInfo: true });
  identifyDesignHtmlNodes(document);
  const elements = writtenLayers(document);
  const rendered = writtenLayers(parse(healDesignOids(source).html, { sourceCodeLocationInfo: true })).map(element => attribute(element, "data-oid") ?? "");
  const keys = designLayerKeys(elements.map((element, index) => attribute(element, "data-oid") ?? rendered[index]!));
  const places = new Map(elements.map((element, index) => [element, index]));
  const layers = elements.map((element, index): DesignFrameLayer => {
    let above = parentOf(element);
    while (above && !places.has(above)) above = parentOf(above);
    return { key: keys[index]!, renderId: rendered[index]!, element, parent: above ? places.get(above)! : null, end: index + 1 };
  });
  for (let index = layers.length - 1; index >= 0; index--) {
    const { parent, end } = layers[index]!;
    if (parent !== null) layers[parent]!.end = Math.max(layers[parent]!.end, end);
  }
  return layers;
}

export interface DesignFrameLookOptions {
  /** The key of the layer to look at. The whole frame when absent. */
  target?: string;
  depth: number;
  find?: string;
  /** List only what follows this layer. */
  after?: string;
  /** Where each layer is drawn, by its `renderId`, in the frame's own pixels:
   * null for one that is drawn without a box of its own, and no entry for one
   * that is not drawn. Absent when nothing measured the frame. */
  boxes?: ReadonlyMap<string, DesignLookRow["box"] | null>;
  /** Computed styles of the target, or of a whole frame's first layer. */
  styles?: DesignLookRow["styles"];
  /** The file of each component, by its name. */
  components?: ReadonlyMap<string, string>;
  /** Keys of the layers a person has selected. */
  selected?: ReadonlySet<string>;
}

/** What `design_look` lists of a frame, or null when `target` or `after` is
 * not in it. An unlisted layer counts as folded in the nearest one listed. */
export function designFrameLookRows(layers: readonly DesignFrameLayer[], options: DesignFrameLookOptions): DesignLookRow[] | null {
  const { target, depth, after, boxes, components } = options;
  const start = target === undefined ? 0 : layers.findIndex(layer => layer.key === target);
  const read = after === undefined ? -1 : layers.findIndex(layer => layer.key === after);
  if (start < 0 || (after !== undefined && read < 0)) return null;
  const end = target === undefined ? layers.length : layers[start]!.end;
  const words = options.find && oneLine(options.find).toLowerCase();
  const level = new Map<number, number>();
  /** The insides of a drawing, which stay folded until it is the target. */
  const strokes = new Set<number>();
  /** The row each layer shows in: its own, or the one it is folded into. */
  const holders = new Map<number, DesignLookRow>();
  const list: { index: number; row: DesignLookRow }[] = [];
  for (let index = start; index < end; index++) {
    const layer = layers[index]!;
    const isTarget = target !== undefined && index === start;
    const parent = isTarget ? null : layer.parent;
    level.set(index, isTarget ? 0 : (parent === null ? 0 : level.get(parent)!) + 1);
    if (parent !== null && (strokes.has(parent) || (layers[parent]!.element.tagName === "svg" && level.get(parent) !== 0))) strokes.add(index);
    const holder = parent === null ? undefined : holders.get(parent);
    const row = describe(layer, boxes, components);
    const listed = !strokes.has(index) && (words
      ? [row.name, row.text, row.tag, row.component].some(value => value?.toLowerCase().includes(words))
      : level.get(index)! <= depth);
    if (!listed) {
      if (!holder) continue;
      holder.folded = (holder.folded ?? 0) + 1;
      holders.set(index, holder);
      continue;
    }
    row.depth = isTarget ? 0 : (holder?.depth ?? 0) + 1;
    if (options.selected?.has(layer.key)) row.selected = true;
    if (index === start && options.styles) row.styles = options.styles;
    holders.set(index, row);
    list.push({ index, row });
  }
  return list.filter(({ index }) => index > read).map(({ row }) => row);
}

function describe(layer: DesignFrameLayer, boxes: DesignFrameLookOptions["boxes"], components: DesignFrameLookOptions["components"]): DesignLookRow {
  const { element, key, renderId } = layer;
  const row: DesignLookRow = { depth: 0, label: `#${key}`, tag: element.tagName };
  const box = boxes?.get(renderId);
  if (box) row.box = box;
  // The page's own measuring does not reach into a shadow root.
  else if (boxes && !boxes.has(renderId) && !isShadowDesignNodeElement(element)) row.hidden = true;
  const name = givenName(element);
  if (name) row.name = name;
  const text = ownText(element);
  if (text) row.text = text;
  const component = element.tagName.startsWith("zd-") && components?.get(element.tagName.slice(3));
  if (component) row.component = component;
  const line = element.sourceCodeLocation?.startTag?.startLine;
  if (line) row.line = line;
  return row;
}

const givenName = (element: Element) => attribute(element, "data-name")?.trim() || attribute(element, "aria-label")?.trim();
const ownText = (element: Element) =>
  oneLine(element.childNodes.map(child => (child.nodeName === "#text" ? (child as DefaultTreeAdapterTypes.TextNode).value : "")).join(" "));

/** What people call a layer: its name, else its words, else its tag. */
export const designLayerName = (element: Element): string =>
  givenName(element) || Array.from(ownText(element)).slice(0, DESIGN_TOOL_LIMITS.textChars).join("") || element.tagName;

/** A file breaks its lines where it likes; a search goes by what people read. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The parser adds elements nobody wrote, such as a table's body. */
const writtenLayers = (document: DefaultTreeAdapterTypes.Document) =>
  designNodeRecords(document).map(({ element }) => element).filter(element => element.sourceCodeLocation?.startTag);

function parentOf(element: Element): Element | null {
  const { parentNode } = element;
  if (!parentNode) return null;
  if ("tagName" in parentNode) return parentNode;
  return parentNode.nodeName === "#document-fragment" ? designShadowHostOfContent(parentNode) : null;
}

const attribute = (element: Element, name: string) => element.attrs.find(item => item.name === name)?.value;
