import { designDocumentBody } from "@zeros/design-web/document-body";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import postcss from "postcss";
import type { DesignFrameEdit } from "./agent-change";
import { designFrameLayers, type DesignFrameLayer } from "./agent-look";
import { DESIGN_TOOL_LIMITS } from "./agent-tools";

type Element = DefaultTreeAdapterTypes.Element;
/** `color`, `@class`, `name` and `text`: what a layer's own tag, rule and words say. */
type Values = ReadonlyMap<string, string>;

/** Something that is not as the conversation last saw it. */
export interface DesignConflict {
  /** Absent for the frame's own page. */
  layer?: string;
  /** `color`, `@class`, `name`, `text`, `head`, or where layers are: `layer`
   * for one that is new or gone, `place` for one that moved, `layers` for
   * their order. */
  property: string;
  /** Null when it is gone. */
  current: string | null;
}

/** What a conversation has not seen in a layer that goes to another frame. */
export interface DesignLayerNews {
  /** The layer and all below it, as they were there. */
  layers: readonly string[];
  found: readonly (DesignConflict & { known: string | null })[];
}

/** What one conversation knows of a frame. It says which parts of an edit
 * would write over something that someone else changed since. */
export class DesignFrameSight {
  private seen: DesignFrameVersion;
  /** Layers and values this conversation wrote, or was told of, while the
   * frame also held changes it does not know. */
  private newer = new Map<string, DesignFrameVersion>();
  private values = new Map<string, Map<string, string | null>>();
  /** Layers it put, moved or took away itself, or was told of. */
  private placed = new Set<string>();
  /** Layers that came from another frame, where someone else had added them. */
  private strange = new Set<string>();
  /** Whether it knows all of `seen`. */
  private complete = true;
  private current?: DesignFrameVersion;

  constructor(source: string) {
    this.seen = new DesignFrameVersion(source);
  }

  /** How much text this holds on to. */
  get size(): number {
    return [...new Set([this.seen, ...this.newer.values()])].reduce((sum, { source }) => sum + source.length, 0);
  }

  /** Between two calls only the text stays: a parsed page is many times larger. */
  rest(): void {
    this.current = undefined;
    for (const version of [this.seen, ...this.newer.values()]) version.forget();
  }

  /** What `edit` would write over in `source`, the frame as it is now. */
  conflicts(source: string, layer: string | undefined, edit: DesignFrameEdit): DesignConflict[] {
    if (this.knowsAll(source)) return [];
    const now = this.now(source);
    const own = now.valuesOf(layer);
    // The edit itself says that its layer is gone. One that someone else added
    // reached the agent through a picture or the person, and has no older state.
    if (!own || !this.knows(layer)) return [];
    const found: DesignConflict[] = [];
    const compare = (property: string, wanted?: string | null) => {
      const current = own.get(property) ?? null;
      if (current !== wanted && this.known(layer, property) !== current) found.push({ layer, property, current });
    };
    for (const [property, value] of Object.entries(edit.styles ?? {}))
      for (const other of this.properties(layer, own)) if (designStylesOverlap(property, other)) compare(other, other === property ? value?.trim() ?? null : undefined);
    for (const [name, value] of Object.entries(edit.attributes ?? {})) compare(nameOf(name.toLowerCase()), value);
    if (edit.name !== undefined) compare("name", edit.name);
    if (edit.text !== undefined) compare("text", oneLine(edit.text));
    if (edit.move && layer !== undefined && this.seen.has(layer) && !this.placed.has(layer) && now.placeOf(layer, this.seen) !== this.seen.placeOf(layer, now))
      found.push({ layer, property: "place", current: now.parentOf(layer) ?? null });
    if (edit.html !== undefined || edit.remove) found.push(...this.inside(now, layer, edit.remove === true || (layer === undefined && /^\s*<(?:!doctype|html)\b/i.test(edit.html!))));
    return found;
  }

  /** The agent has read these now, so its next try lands. */
  told(source: string, conflicts: readonly DesignConflict[]): void {
    for (const { layer, property, current } of conflicts) {
      if (property === "layers") for (const key of this.now(source).below(layer)) this.placed.add(key);
      else if (property === "place" || property === "layer") this.placed.add(layer!);
      else this.write(layer, property, current);
      if (property === "layer" && current !== null) this.newer.set(layer!, this.now(source));
    }
  }

  /** A look listed `layers`, with the styles of `styled`. Anything else that
   * someone changed is still news: other styles, and words that were cut. */
  looked(source: string, layers: Iterable<string>, styled?: string): void {
    if (this.knowsAll(source)) return;
    const now = this.now(source);
    for (const layer of layers) {
      const own = now.valuesOf(layer);
      if (!own) continue;
      this.placed.add(layer);
      if (!this.knows(layer)) this.newer.set(layer, now);
      else for (const property of layer === styled ? this.properties(layer, own) : ["name", "text"])
        if (property !== "text" || own.get("text")!.length <= DESIGN_TOOL_LIMITS.textChars) this.write(layer, property, own.get(property) ?? null);
    }
  }

  /** This conversation's own change made `after` out of `before`. `moved` are
   * the layers it put somewhere else. */
  landed(before: string, after: string, moved: Iterable<string> = []): void {
    this.current = undefined;
    if (this.knowsAll(before)) {
      this.seen = new DesignFrameVersion(after);
      this.newer.clear();
      this.values.clear();
      this.placed.clear();
      return;
    }
    const was = new DesignFrameVersion(before), now = new DesignFrameVersion(after);
    for (const key of was.keys) if (!now.has(key)) this.placed.add(key);
    for (const key of moved) for (const inside of [key, ...now.below(key)]) this.placed.add(inside);
    for (const layer of [undefined, ...now.keys]) {
      const own = now.valuesOf(layer), old = was.valuesOf(layer);
      if (!own) continue;
      if (!old) {
        this.placed.add(layer!);
        this.newer.set(layer!, now);
        this.values.delete(layer!);
      } else for (const property of new Set([...old.keys(), ...own.keys()]))
        if (old.get(property) !== own.get(property)) this.write(layer, property, own.get(property) ?? null);
    }
  }

  /** What someone else changed in a layer, for the frame that it goes to. */
  newsOf(source: string, layer: string): DesignLayerNews | undefined {
    if (this.knowsAll(source)) return undefined;
    const now = this.now(source);
    const found = this.inside(now, layer, true).map(conflict => ({ ...conflict, known: this.known(conflict.layer, conflict.property) }));
    return found.length ? { layers: [layer, ...now.below(layer)], found } : undefined;
  }

  /** This layer landed here with changes that the conversation did not see
   * where it came from. They are still news. */
  took(source: string, layer: string, { layers, found }: DesignLayerNews): void {
    const now = this.now(source), here = [layer, ...now.below(layer)];
    // It can have other ids here than there.
    const keys = new Map(here.length === layers.length ? layers.map((key, index) => [key, here[index]!]) : here.map(key => [key, key]));
    this.complete = false;
    for (const { layer, property, current, known } of found) {
      const key = keys.get(layer!);
      if (key === undefined) continue;
      if (property === "layer") {
        this.placed.delete(key);
        this.strange.add(key);
      } else if ((now.valuesOf(key)!.get(property) ?? null) === current) this.write(key, property, known);
    }
  }

  /** Every difference in a layer, with its own tag when that goes too. */
  private inside(now: DesignFrameVersion, layer: string | undefined, withTag: boolean): DesignConflict[] {
    const found: DesignConflict[] = [];
    const before = (this.newer.get(layer ?? "") ?? this.seen).below(layer).filter(key => !this.placed.has(key) && !this.strange.has(key));
    const after = now.below(layer);
    const there = new Set(after), known = new Set(before);
    for (const key of before) if (!there.has(key)) found.push({ layer: key, property: "layer", current: null });
    for (const key of after) if (!known.has(key) && !this.placed.has(key)) found.push({ layer: key, property: "layer", current: now.markupOf(key) });
    const inOrder = after.filter(key => known.has(key));
    if (before.filter(key => there.has(key)).some((key, index) => key !== inOrder[index])) found.push({ layer, property: "layers", current: inOrder.join(" ") });
    for (const key of [layer, ...after]) {
      if (!this.knows(key)) continue;
      const own = now.valuesOf(key)!;
      for (const property of key === layer && !withTag ? ["text"] : this.properties(key, own))
        if (this.known(key, property) !== (own.get(property) ?? null)) found.push({ layer: key, property, current: own.get(property) ?? null });
    }
    return found;
  }

  private knowsAll(source: string): boolean {
    return this.complete && source === this.seen.source;
  }

  private now(source: string): DesignFrameVersion {
    if (this.current?.source !== source) this.current = new DesignFrameVersion(source);
    return this.current;
  }

  /** False for a layer that someone else added since. */
  private knows(layer: string | undefined): boolean {
    return layer === undefined || this.newer.has(layer) || this.seen.has(layer);
  }

  private known(layer: string | undefined, property: string): string | null {
    const written = this.values.get(layer ?? "")?.get(property);
    if (written !== undefined) return written;
    return (this.newer.get(layer ?? "") ?? this.seen).valuesOf(layer)?.get(property) ?? null;
  }

  private properties(layer: string | undefined, own: Values): Set<string> {
    const older = (this.newer.get(layer ?? "") ?? this.seen).valuesOf(layer);
    return new Set([...own.keys(), ...older?.keys() ?? [], ...this.values.get(layer ?? "")?.keys() ?? []]);
  }

  private write(layer: string | undefined, property: string, value: string | null): void {
    const values = this.values.get(layer ?? "") ?? new Map<string, string | null>();
    this.values.set(layer ?? "", values.set(property, value));
  }
}

/** A frame's file at one moment, read when something asks. */
export class DesignFrameVersion {
  private read?: { layers: readonly DesignFrameLayer[]; places: ReadonlyMap<string, number>; rules: ReadonlyMap<string, Values> };
  private readonly facts = new Map<string | undefined, Values>();

  constructor(readonly source: string) {}

  forget(): void {
    this.read = undefined;
    this.facts.clear();
  }

  get keys(): string[] {
    return this.page.layers.map(({ key }) => key);
  }

  has(key: string): boolean {
    return this.page.places.has(key);
  }

  below(key: string | undefined): string[] {
    const { layers, places } = this.page;
    if (key === undefined) return this.keys;
    const place = places.get(key);
    return place === undefined ? [] : layers.slice(place + 1, layers[place]!.end).map(layer => layer.key);
  }

  parentOf(key: string): string | undefined {
    const { layers, places } = this.page;
    const { parent } = layers[places.get(key)!]!;
    return parent === null ? undefined : layers[parent]!.key;
  }

  /** The layers directly in this one, or in the page. */
  childrenOf(key: string | undefined): string[] {
    const { layers, places } = this.page;
    const place = key === undefined ? -1 : places.get(key);
    const keys: string[] = [];
    if (place === undefined) return keys;
    for (let index = place + 1, end = layers[place]?.end ?? layers.length; index < end; index = layers[index]!.end) keys.push(layers[index]!.key);
    return keys;
  }

  /** What it stands in, and after which of the layers that `other` has too. */
  placeOf(key: string, other: DesignFrameVersion): string {
    const { layers, places } = this.page;
    const place = places.get(key);
    if (place === undefined) return "";
    const { parent } = layers[place]!;
    const before = layers.slice(0, place).filter(layer => layer.parent === parent && other.has(layer.key) && other.parentOf(layer.key) === this.parentOf(key));
    return JSON.stringify([this.parentOf(key) ?? null, before.map(layer => layer.key)]);
  }

  markupOf(key: string): string {
    const { startOffset, endOffset } = this.elementOf(key)!.sourceCodeLocation!;
    return this.source.slice(startOffset, endOffset);
  }

  /** The element of a layer, or the page's own. */
  elementOf(key: string | undefined): Element | undefined {
    if (key === undefined) return designDocumentBody(parse(this.source, { sourceCodeLocationInfo: true }));
    return this.page.layers[this.page.places.get(key) ?? -1]?.element;
  }

  /** What a layer's own tag, words and rule say. */
  valuesOf(key: string | undefined): Values | undefined {
    const known = this.facts.get(key);
    if (known) return known;
    const element = this.elementOf(key);
    if (!element) return undefined;
    const values = new Map(this.page.rules.get(key === undefined ? "" : attribute(element, "data-oid")?.trim() ?? ""));
    for (const { name, value } of element.attrs)
      if (name === "style") declared(`a{${value}}`, ({ prop, value, important }) => values.set(property(prop), important ? `${value} !important` : value));
      else if (name !== "data-oid") values.set(nameOf(name), value);
    values.set("text", oneLine(element.childNodes.map(node => ("value" in node ? node.value : " ")).join("")));
    // The body's tag can be missing, and then the page starts with its first layer.
    if (key === undefined) values.set("head", this.source.slice(0, element.sourceCodeLocation?.startTag?.startOffset ?? 0));
    this.facts.set(key, values);
    return values;
  }

  private get page() {
    if (!this.read) {
      const layers = designFrameLayers(this.source);
      this.read = { layers, places: new Map(layers.map(({ key }, index) => [key, index])), rules: ownRules(this.source) };
    }
    return this.read;
  }
}

/** The values of rules that are for one layer alone, by its id. The page's own
 * have no id. */
function ownRules(source: string): Map<string, Values> {
  const rules = new Map<string, Map<string, string>>();
  for (const css of source.split(/<style\b/i).slice(1)) {
    const text = css.slice(css.indexOf(">") + 1).split(/<\/style/i, 1)[0]!;
    declared(text, ({ parent, prop, value }) => {
      if (parent?.type !== "rule" || parent.parent?.type !== "root") return;
      const selector = (parent as postcss.Rule).selector.trim();
      const id = selector === "body" ? "" : /^\[\s*data-oid\s*=\s*(?:"([^"]*)"|'([^']*)')\s*\]$/i.exec(selector)?.slice(1).find(value => value !== undefined);
      if (id === undefined) return;
      const values = rules.get(id) ?? new Map<string, string>();
      rules.set(id, values.set(property(prop), value));
    });
  }
  return rules;
}

function declared(css: string, visit: (declaration: postcss.Declaration) => void): void {
  try {
    postcss.parse(css).walkDecls(visit);
  } catch {
    // Broken CSS says nothing about single values. An edit of it is refused.
  }
}

const attribute = (element: Element, name: string) => element.attrs.find(item => item.name === name)?.value;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const nameOf = (attribute: string) => (attribute === "data-name" ? "name" : `@${attribute}`);
const property = (name: string) => (name.startsWith("--") ? name : name.toLowerCase());

/** Whether setting one CSS property can change what the other one says. */
export function designStylesOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^(?:@|--)|^(?:name|text|head)$/.test(b) || a.startsWith("--")) return false;
  return a.startsWith(`${b}-`) || b.startsWith(`${a}-`) || whole(a) === b || whole(b) === a;
}

/** The property that sets this one together with the other sides. */
function whole(name: string): string {
  if (/^(?:top|right|bottom|left)$/.test(name)) return "inset";
  if (name === "line-height") return "font";
  return name.replace(/^(?:row|column)-/, "").replace(/-(?:top|right|bottom|left|inline|block|start|end)\b/g, "");
}
