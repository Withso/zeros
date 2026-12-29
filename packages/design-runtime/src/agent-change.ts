import { designPartOfNodeId, designSlotOfNodeId, rebaseDesignHtmlReferences } from "@zeros/design-web";
import { designWebTransactionAdapter } from "@zeros/design-web/adapter";
import { DesignStyleAmbiguityError } from "@zeros/design-web/css";
import { designDocumentBody, withExplicitDesignBody } from "@zeros/design-web/document-body";
import { assertSafeDesignHtmlDocument, assertSafeDesignHtmlFragment, healDesignHtmlIdentities, healDesignHtmlIdentitiesForEdit, mutateDesignNodeDeleteSource } from "@zeros/design-web/html";
import { createDesignWebDocumentState } from "@zeros/design-web/revision";
import { DESIGN_DOCUMENT_BODY_ID, designNodeIdSchema, type DesignOperation } from "@zeros/design-core";
import { parse, parseFragment, Parser, type DefaultTreeAdapterTypes, type Token } from "parse5";
import { designFrameLayers, designLayerName, type DesignFrameLayer } from "./agent-look";
import { DesignAgentToolError, type DesignToolInput } from "./agent-tools";
import { assertDesignRelocationSource, carryDesignStyles } from "./layer-relocation";
import { designNodeRecords, isShadowDesignNodeElement } from "./node-identities";

type Element = DefaultTreeAdapterTypes.Element;
type Edit = NonNullable<DesignToolInput<"design_change">["edits"]>[number];
type Side = NonNullable<Edit["insert"]>["at"];

/** A layer by its key, or everything in a frame when `layer` is absent. */
export interface DesignPlace {
  file: string;
  layer?: string;
}

/** What one item does inside frames. Its place on the canvas is not here. */
export type DesignFrameEdit = Pick<Edit, "styles" | "text" | "attributes" | "name" | "html" | "insert" | "remove"> & { move?: { to: DesignPlace; at: Side } };

export interface DesignTouch extends DesignPlace {
  kind: "created" | "changed" | "moved" | "removed";
  /** Where it was before this change, when that is somewhere else. */
  was?: DesignPlace;
  /** Absent for a whole frame that is still there: its title is not in its file. */
  name?: string;
}

/** What a change made of one frame. A new one has nothing before, and one that
 * was removed nothing after. */
export interface DesignFrameResult { file: string; to: string; before: string | null; after: string | null }

interface Page { source: string; layers: readonly DesignFrameLayer[]; ids: ReadonlyMap<string, DesignFrameLayer>; ownRules: boolean }
/** A layer's start tag, and the words in it when those changed too. */
interface Written { open: string; words?: string }
interface Touch { file: string; id?: string; kind: DesignTouch["kind"]; name?: string; from?: DesignPlace }

/** The frames one change works on, as text. Nothing is read or saved here. A
 * new frame or an edit lands whole, or throws and leaves every frame as it was.
 * Addresses mean the frames as they came, or what this change added before. */
export class DesignFrameDraft {
  private sources: Map<string, string>;
  private touches = new Map<string, Touch>();
  /** New files of whole frames, by the file they had. Everything here goes by
   * that one until the end. */
  private files = new Map<string, string>();
  /** Edits inside a tag, which move nothing. They wait here so that a large
   * frame is not read again for each of them. */
  private written = new Map<string, ReadonlyMap<string, Written>>();
  private readonly came: ReadonlyMap<string, string>;
  /** New frames, as this change made them. Edits of them can follow. */
  private readonly made = new Map<string, string>();
  private readonly keys = new Map<string, ReadonlyMap<string, string>>();
  private readonly pages = new Map<string, Page>();
  private readonly skipped = new Map<string, Set<string>>();

  /** `components` are the registered ones, by name, that a layer may take along
   * into another frame. */
  constructor(frames: ReadonlyMap<string, string>, private readonly components?: ReadonlyMap<string, string>) {
    this.came = new Map(frames);
    this.sources = new Map(frames);
  }

  /** The frames this change works on, without those it took away. */
  get frames(): string[] {
    return [...this.sources.keys()];
  }

  removed(file: string): boolean {
    return !this.sources.has(file) && (this.came.has(file) || this.made.has(file));
  }

  /** A frame's text as the change has it so far. */
  source(file: string): string {
    const source = this.sources.get(file);
    if (source === undefined) throw this.gone(file);
    const written = this.written.get(file);
    if (!written) return source;
    const { ids } = this.page(file);
    const spans = [...written].map(([id, { open, words }]) => {
      const { startTag, endTag } = ids.get(id)!.element.sourceCodeLocation!;
      return { start: startTag!.startOffset, end: words === undefined ? startTag!.endOffset : endTag!.startOffset, text: open + (words ?? "") };
    }).sort((a, b) => a.start - b.start);
    let at = 0;
    const next = spans.map(({ start, end, text }) => { const part = source.slice(at, start) + text; at = end; return part; }).join("") + source.slice(at);
    this.write(file, next);
    return next;
  }

  /** The file a frame gets. */
  fileNow(file: string): string {
    return this.files.get(file) ?? file;
  }

  /** The file a frame had, from the one an address names. One that was there
   * before this change is meant before one that got the same name since. */
  fileBefore(file: string): string {
    return this.came.has(file) ? file : [...this.files].find(([, now]) => now === file)?.[0] ?? file;
  }

  /** Whether the frame that had this file left it. */
  left(file: string): boolean {
    return this.removed(file) || this.fileNow(file) !== file;
  }

  /** Gives a frame another file. What it links to stays the same. */
  rename(file: string, to: string): void {
    this.together(() => {
      if (to === file) this.files.delete(file);
      else this.files.set(file, to);
      this.landed(file);
      this.touch(file, DESIGN_DOCUMENT_BODY_ID, "moved");
    });
  }

  /** Changes a frame as a whole, or only what is said about it elsewhere. */
  rewrite(file: string, change: (source: string) => string = source => source): void {
    this.write(file, change(this.source(file)));
    this.touch(file, DESIGN_DOCUMENT_BODY_ID, "changed");
  }

  removeFrame(file: string, name: string): void {
    this.source(file);
    const made = this.touches.get(`${file}\0`)?.kind === "created";
    for (const [key, touch] of [...this.touches]) if (touch.file === file) {
      // A layer that came from another frame is gone from there.
      if (touch.from && touch.id !== undefined) this.touches.set(key, { ...touch, kind: "removed", name: this.name(file, touch.id) });
      else this.touches.delete(key);
    }
    if (!made) this.touches.set(`${file}\0`, { file, kind: "removed", name });
    this.sources.delete(file);
    this.files.delete(file);
  }

  edit(target: DesignPlace, edit: DesignFrameEdit): void {
    try {
      this.together(() => this.apply(target, edit));
    } catch (error) {
      for (const html of [edit.html, edit.insert?.html]) if (html) this.skip(target.file, html);
      throw error;
    }
  }

  /** Adds a frame: `page` as it is, or with markup or a copy of a layer in it. */
  create(file: string, page: string, content?: string | DesignPlace): void {
    this.together(() => {
      this.write(file, page);
      if (typeof content === "string") this.place(file, DESIGN_DOCUMENT_BODY_ID, "end", content);
      else if (content) this.carry(content.file, this.layerId(content), file, DESIGN_DOCUMENT_BODY_ID, "end");
      this.touch(file, DESIGN_DOCUMENT_BODY_ID, "created");
      this.made.set(file, this.source(file));
    });
  }

  /** Everything in `run`, or nothing. */
  together(run: () => void): void {
    const sources = new Map(this.sources), touches = new Map(this.touches), written = new Map(this.written), files = new Map(this.files);
    try {
      run();
    } catch (error) {
      this.sources = sources;
      this.touches = touches;
      this.written = written;
      this.files = files;
      if (error instanceof DesignAgentToolError) throw error;
      throw new DesignAgentToolError("invalid", undefined, refusal(error));
    }
  }

  /** Remembers the layers of something that did not land, so that an edit of
   * one says why it is not there. */
  skip(file: string, html: string): void {
    const ids = this.skipped.get(file) ?? new Set();
    for (const element of elementsIn(parseFragment(html))) ids.add(attribute(element, "data-oid") ?? "");
    this.skipped.set(file, ids);
  }

  /** The frames that are not as they came. */
  changed(): DesignFrameResult[] {
    return [...new Set([...this.came.keys(), ...this.sources.keys()])].flatMap(file => {
      const before = this.came.get(file) ?? null, after = this.sources.has(file) ? this.landed(file) : null;
      return after === before && !this.touches.has(`${file}\0`) ? [] : [{ file, to: this.fileNow(file), before, after }];
    });
  }

  /** A frame's text for the file it gets. */
  private landed(file: string): string {
    return rebaseDesignHtmlReferences(this.source(file), file, this.fileNow(file), { strict: true });
  }

  /** Everything the edits did, with the addresses it has now. */
  touched(): DesignTouch[] {
    for (const file of [...this.written.keys()]) this.source(file);
    return [...this.touches.values()].flatMap(({ file, id, kind, name, from }): DesignTouch[] => {
      const at = this.fileNow(file);
      if (id === undefined) return [{ file: at, ...(kind !== "moved" ? { kind } : at === file ? { kind: "changed" } : { kind, was: { file } }), ...(name === undefined ? {} : { name }) }];
      const before = from ?? this.keyBefore(file, id);
      if (kind === "removed") return [{ ...(before ?? { file, layer: id }), kind, name: name! }];
      const now = this.page(file).ids.get(id);
      // Something around it was replaced or removed later in the same change.
      if (!now) return from && from.file !== file ? [{ ...from, kind: "removed", name: name! }] : [];
      const moved = before && (before.file !== at || before.layer !== now.key);
      return [{ file: at, layer: now.key, kind, ...(moved ? { was: before } : {}), name: designLayerName(now.element) }];
    });
  }

  private apply(target: DesignPlace, { attributes, name, styles, text, html, insert, move, remove }: DesignFrameEdit): void {
    const { file } = target;
    const whole = target.layer === undefined;
    if (whole && (text !== undefined || attributes || name !== undefined || move || remove))
      throw new Error("Text and attributes belong to a layer. Name one inside this frame.");
    const id = whole ? DESIGN_DOCUMENT_BODY_ID : this.layerId(target);
    for (const [attribute, value] of Object.entries(attributes ?? {})) {
      if (/^data-zd-(?:instance|part|root|shown-state)$/i.test(attribute)) throw new Error(`Zeros sets ${attribute} itself.`);
      this.operate(file, id, { type: "node.set-attribute", nodeId: id, attribute, value });
    }
    if (name !== undefined) this.operate(file, id, { type: "node.set-attribute", nodeId: id, attribute: "data-name", value: name });
    if (styles && !this.operate(file, id, { type: "node.set-styles", nodeId: id, styles, scope: "auto", responsiveContext: "base", stateContext: "default" }) && Object.values(styles).every(value => value === null))
      throw new Error("This is not set on the layer itself, so nothing was removed. If a class sets it, give another value here or edit the class.");
    if (text !== undefined) this.operate(file, id, { type: "node.set-text", nodeId: id, text });
    if (html !== undefined) {
      if (whole && /^\s*<(?:!doctype|html)\b/i.test(html)) {
        assertSafeDesignHtmlDocument(html, file);
        this.source(file);
        this.write(file, html);
      } else this.place(file, id, "inside", html);
      this.touch(file, id, "changed");
    }
    if (insert) {
      const created = this.place(file, id, insert.at, insert.html);
      for (const layer of created) this.touch(file, layer.renderId, "created");
      if (!created.length) this.touch(file, id, "changed");
    }
    if (move) this.move(file, id, move.to, move.at);
    if (remove) {
      this.touch(file, id, "removed", this.name(file, id));
      this.remove(file, id);
    }
  }

  /** The id a layer carries through this change, saved as soon as it changes. */
  private layerId({ file, layer: key }: DesignPlace): string {
    if (designPartOfNodeId(key!) || designSlotOfNodeId(key!)) throw new DesignAgentToolError("not_allowed");
    const known = this.idsBefore(file).get(key!);
    const id = known ?? key!;
    if (!this.page(file).ids.has(id)) {
      if (!known && this.skipped.get(file)?.has(id)) throw new DesignAgentToolError("needs_skipped");
      throw new DesignAgentToolError("not_found", undefined, known ? TAKEN : undefined);
    }
    this.keepIdsOf(file, [id]);
    return id;
  }

  /** Two layers with one id: the others take their own before one of these is
   * changed. The id would mean the next one when these leave. */
  private keepIdsOf(file: string, layers: Iterable<string>): void {
    const own = new Set(layers);
    const twins = this.page(file).layers.filter(({ element, renderId }) => !own.has(renderId) && own.has(attribute(element, "data-oid")?.trim() ?? ""));
    if (twins.length) this.write(file, healDesignHtmlIdentities(this.source(file), { native: true, only: new Set(twins.map(layer => layer.renderId)) }).source);
  }

  /** The same edit the canvas makes for a person. It keeps the tree as it is. */
  private operate(file: string, id: string, operation: TagOperation): boolean {
    const page = this.page(file);
    const layer = page.ids.get(id);
    const written = this.written.get(file)?.get(id);
    const solo = layer && !page.ownRules ? soloLayer(page.source, layer.element, id, operation.type === "node.set-text", written) : null;
    if (solo) {
      const next = operated(file, solo.before + solo.markup + solo.after, operation);
      if (next === null) return false;
      const markup = next.slice(solo.before.length, next.length - solo.after.length);
      this.written.set(file, new Map(this.written.get(file)).set(id, operation.type === "node.set-text"
        ? { open: solo.open, words: markup.slice(solo.open.length) } : { ...written, open: markup }));
    } else {
      const next = operated(file, this.source(file), operation);
      if (next === null) return false;
      this.write(file, next);
    }
    this.touch(file, id, "changed");
    return true;
  }

  private name(file: string, id: string): string {
    this.source(file);
    return designLayerName(this.page(file).ids.get(id)!.element);
  }

  /** Puts markup in or beside a layer, and answers with its outermost layers. */
  private place(file: string, id: string, at: Side | "inside", html: string, isNew = true): DesignFrameLayer[] {
    if (at === "inside") this.keepIdsOf(file, idsOf(this.below(file, id)));
    const before = this.source(file);
    const { layers, ids } = this.page(file);
    if (isNew) assertSafeMarkup(html, file, ids.get(id)?.element, at);
    const replaced = at === "inside" ? this.below(file, id) : undefined;
    const markup = withoutTakenIds(html, new Set(layers.filter(layer => !replaced?.has(layer)).map(layer => layer.renderId)));
    const spot = (written: string) => placeMarkup(written, id, at, markup);
    const { source, start, end } = spot(healDesignHtmlIdentitiesForEdit(before, new Set([id]), written => spot(written).source).source);
    const after = designFrameLayers(source);
    const added = new Set(after.filter(({ element: { sourceCodeLocation } }) => sourceCodeLocation!.startOffset >= start && sourceCodeLocation!.startOffset < end));
    const top = [...added].filter(layer => layer.parent === null || !added.has(after[layer.parent]!));
    const holder = at === "before" || at === "after" ? parentId(after, after.find(layer => layer.renderId === id)!) : id;
    for (const { element: { tagName, namespaceURI, sourceCodeLocation } } of isNew ? added : []) {
      const closed = sourceCodeLocation!.endTag ?? (namespaceURI === HTML_NAMESPACE ? MAY_STAY_OPEN.test(tagName) : source.startsWith("/>", sourceCodeLocation!.startTag!.endOffset - 2));
      if (!closed) throw new Error(`<${tagName}> is not closed.`);
    }
    if (top.some(layer => parentId(after, layer) !== holder)) throw new Error(ELSEWHERE);
    if (isNew) assertEveryTagStays(markup, documentOf(layers, before), documentOf(after, source), start);
    // Words after a stray end tag land outside, where no layer shows it.
    const around = (holder === DESIGN_DOCUMENT_BODY_ID ? designDocumentBody(parse(source, { sourceCodeLocationInfo: true })) : after.find(layer => layer.renderId === holder)!.element).sourceCodeLocation!;
    if (around.endTag && around.endTag.startOffset < end) throw new Error(UNBALANCED);
    assertSameOutline(outline(layers, replaced), outline(after, added));
    // The rest of what came in keeps its bytes: only what can be addressed is saved.
    this.write(file, healDesignHtmlIdentities(source, { native: true, only: new Set(top.map(layer => layer.renderId)) }).source);
    return top;
  }

  private remove(file: string, id: string): void {
    this.keepIdsOf(file, [id, ...idsOf(this.below(file, id))]);
    const before = this.source(file);
    const { layers, ids } = this.page(file);
    const gone = this.below(file, id).add(ids.get(id)!);
    const erase = (written: string) => mutateDesignNodeDeleteSource(written, id);
    const source = erase(healDesignHtmlIdentitiesForEdit(before, new Set([id]), erase).source);
    assertSameOutline(outline(layers, gone), outline(designFrameLayers(source)));
    this.write(file, source);
  }

  private move(file: string, id: string, to: DesignPlace, at: Side): void {
    const target = to.layer === undefined ? DESIGN_DOCUMENT_BODY_ID : this.layerId(to);
    this.keepIdsOf(file, [id, ...idsOf(this.below(file, id))]);
    const before = this.source(file);
    const { layers, ids } = this.page(file);
    const inside = this.below(file, id);
    if (file === to.file && (target === id || [...inside].some(layer => layer.renderId === target))) throw new Error("A layer cannot move into or beside itself.");
    if (file !== to.file) return this.moveAcross(file, id, to.file, target, at);
    const relocate = (written: string) => {
      const markup = withoutSlot(written, id, target, at);
      return placeMarkup(mutateDesignNodeDeleteSource(written, id), target, at, markup).source;
    };
    const source = relocate(healDesignHtmlIdentitiesForEdit(before, new Set([id, target]), relocate).source);
    const after = designFrameLayers(source);
    const moved = after.find(layer => layer.renderId === id);
    const holder = at === "before" || at === "after" ? parentId(after, after.find(layer => layer.renderId === target)!) : target;
    if (!moved || parentId(after, moved) !== holder) throw new Error(ELSEWHERE);
    const below = new Set(after.slice(after.indexOf(moved), moved.end));
    assertSameOutline(outline(layers, new Set([...inside, ids.get(id)!])), outline(after, below));
    // A layer that already stands there keeps every byte around it.
    if (outline(layers).join() === outline(after).join()) return;
    this.write(file, source);
    this.touch(file, id, "moved");
  }

  /** Copies a layer into another frame, with the styles it needs there. */
  private carry(from: string, id: string, to: string, target: string, at: Side): DesignFrameLayer {
    const own = new Set([id, ...[...this.below(from, id)].map(layer => layer.renderId)]);
    const source = healDesignHtmlIdentities(this.source(from), { native: true, only: own }).source;
    assertDesignRelocationSource(source, id, this.components);
    const span = findLayer(source, id).sourceCodeLocation!;
    const [copy] = this.place(to, target, at, rebaseDesignHtmlReferences(withoutSlot(source, id), from, to, { strict: true }), false);
    if (!copy) throw new Error(ELSEWHERE);
    this.write(to, carryDesignStyles(parse(source, { sourceCodeLocationInfo: true }), source, from, [span], this.source(to), to, assertSafeDesignHtmlFragment));
    return copy;
  }

  private moveAcross(from: string, id: string, to: string, target: string, at: Side): void {
    const moved = this.carry(from, id, to, target, at);
    this.remove(from, id);
    const known = this.touches.get(`${from}\0${id}`);
    this.touches.delete(`${from}\0${id}`);
    this.touch(to, moved.renderId, known?.kind === "created" ? "created" : "moved", designLayerName(moved.element), known?.from ?? this.keyBefore(from, id));
  }

  private below(file: string, id: string): Set<DesignFrameLayer> {
    const { layers, ids } = this.page(file);
    if (id === DESIGN_DOCUMENT_BODY_ID) return new Set(layers);
    const layer = ids.get(id)!;
    return new Set(layers.slice(layers.indexOf(layer) + 1, layer.end));
  }

  private write(file: string, source: string): void {
    this.sources.set(file, source);
    this.written.delete(file);
  }

  private touch(file: string, id: string, kind: DesignTouch["kind"], name?: string, from?: DesignPlace): void {
    const layer = id === DESIGN_DOCUMENT_BODY_ID ? undefined : id;
    const key = `${file}\0${layer ?? ""}`;
    const known = this.touches.get(key);
    // A new frame speaks for all that is in it, but not for a layer that came from elsewhere.
    if (!known && !from && layer !== undefined && this.touches.get(`${file}\0`)?.kind === "created") return;
    if (known?.kind === "created" && kind === "removed") this.touches.delete(key);
    else if (known && RANK[known.kind] >= RANK[kind]) return;
    else this.touches.set(key, { file, ...(layer === undefined ? {} : { id: layer }), kind, ...(name === undefined ? {} : { name }), ...(from ?? known?.from ? { from: from ?? known!.from! } : {}) });
  }

  /** The layers a frame has now. Edits that still wait change none of them. */
  private page(file: string): Page {
    const source = this.sources.get(file);
    if (source === undefined) throw this.gone(file);
    let page = this.pages.get(file);
    if (page?.source !== source) {
      const layers = designFrameLayers(source);
      this.pages.set(file, page = { source, layers, ids: new Map(layers.map(layer => [layer.renderId, layer])), ownRules: rulesNameLayers(source) });
    }
    return page;
  }

  private gone(file: string): DesignAgentToolError {
    return new DesignAgentToolError("not_found", file, this.came.has(file) || this.made.has(file) ? TAKEN : undefined);
  }

  /** The id of each layer as the frame came, by its key. */
  private idsBefore(file: string): ReadonlyMap<string, string> {
    let ids = this.keys.get(file);
    if (!ids) {
      const came = this.came.get(file) ?? this.made.get(file) ?? "";
      const layers = this.sources.get(file) === came ? this.page(file).layers : designFrameLayers(came);
      this.keys.set(file, ids = new Map(layers.map(layer => [layer.key, layer.renderId])));
    }
    return ids;
  }

  private keyBefore(file: string, id: string): DesignPlace | undefined {
    for (const [layer, renderId] of this.idsBefore(file)) if (renderId === id) return { file, layer };
    return undefined;
  }
}

type TagOperation<Operation = Extract<DesignOperation, { type: "node.set-styles" | "node.set-text" | "node.set-attribute" }>> = Operation extends unknown ? Omit<Operation, "operationId"> : never;

const RANK = { changed: 0, moved: 1, created: 2, removed: 3 } as const;
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml", SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** Elements HTML lets stand without an end tag. */
const MAY_STAY_OPEN = /^(?:area|br|col|embed|hr|img|input|link|meta|param|source|track|wbr|li|dt|dd|p|rt|rp|optgroup|option|colgroup|caption|thead|tbody|tfoot|tr|td|th)$/;

const TAKEN = "Something else in this change took it away.";
const ELSEWHERE = "It does not fit there: a browser would put it somewhere else.";
const UNBALANCED = "This HTML would change what is around it. Close every tag it opens, and only those.";

const attribute = (element: Element, name: string) => element.attrs.find(item => item.name === name)?.value;
const idsOf = (layers: Iterable<DesignFrameLayer>) => Array.from(layers, ({ renderId }) => renderId);
const parentId = (layers: readonly DesignFrameLayer[], layer: DesignFrameLayer) => (layer.parent === null ? DESIGN_DOCUMENT_BODY_ID : layers[layer.parent]!.renderId);

function refusal(error: unknown): string {
  if (error instanceof DesignStyleAmbiguityError)
    return `${error.property} comes from more than this layer's own styles. Set another value here, or edit the rule that sets it.`;
  return error instanceof Error ? error.message : String(error);
}

/** Null when the edit changes nothing. */
function operated(file: string, source: string, operation: TagOperation): string | null {
  const state = createDesignWebDocumentState({ documentId: "frame", entryFile: file, files: { [file]: source } });
  const { changed, state: next } = designWebTransactionAdapter.apply(state, { ...operation, operationId: "edit" } as DesignOperation);
  return changed ? next.files[file]! : null;
}

/** Rules for one layer by its id, which an edit of its styles goes to. */
const rulesNameLayers = (source: string) => source.split(/<style\b/i).slice(1).some(css => css.split(/<\/style/i, 1)[0]!.includes("data-oid"));

/** One layer's tag, and its words when they are to change, as a page of its
 * own. Null for one that a parser only keeps in its place. */
function soloLayer(source: string, element: Element, id: string, withWords: boolean, written?: Written) {
  const { startTag, endTag } = element.sourceCodeLocation!;
  const drawing = element.namespaceURI === SVG_NAMESPACE;
  if ((!drawing && element.namespaceURI !== HTML_NAMESPACE) || /^(?:caption|col|colgroup|tbody|thead|tfoot|tr|td|th)$/.test(element.tagName)) return null;
  if (withWords && (!endTag || element.childNodes.some(child => "tagName" in child))) return null;
  const saved = Boolean(element.sourceCodeLocation!.attrs?.["data-oid"]);
  if (saved && attribute(element, "data-oid")?.trim() !== id) return null;
  let open = written?.open ?? source.slice(startTag!.startOffset, startTag!.endOffset);
  if (!saved && !written) {
    const rest = open.slice(0, open.endsWith("/>") ? -2 : -1).trimEnd();
    open = `${rest} data-oid="${id}"${open.slice(rest.length)}`;
  }
  const words = withWords ? written?.words ?? source.slice(startTag!.endOffset, endTag!.startOffset) : "";
  const inDrawing = drawing && element.tagName !== "svg";
  return { open, markup: open + words, before: inDrawing ? "<svg>" : "", after: (endTag ? `</${element.tagName}>` : "") + (inDrawing ? "</svg>" : "") };
}

function elementsIn(node: DefaultTreeAdapterTypes.ParentNode): Element[] {
  return node.childNodes.flatMap(child => {
    if (!("tagName" in child)) return [];
    const inside = child.tagName === "template" ? elementsIn((child as DefaultTreeAdapterTypes.Template).content) : [];
    return [child, ...inside, ...elementsIn(child)];
  });
}

/** Markup whose ids are free in its new frame. A layer that had to give one up
 * gets its own. */
function withoutTakenIds(html: string, taken: ReadonlySet<string>): string {
  const used = new Set(taken);
  return withoutAttributes(html, "data-oid", element => {
    const id = attribute(element, "data-oid")!.trim();
    if (id.startsWith("::") || used.has(id) || !designNodeIdSchema.safeParse(id).success) return true;
    used.add(id);
    return false;
  });
}

/** A layer's own source, for its new place. It leaves its slot behind when it
 * leaves the instance that has the slot. */
function withoutSlot(source: string, id: string, target?: string, at?: Side): string {
  const element = findLayer(source, id);
  const { startOffset, endOffset } = element.sourceCodeLocation!;
  const markup = source.slice(startOffset, endOffset);
  const host = element.parentNode as Element;
  if (!host.tagName?.startsWith("zd-")) return markup;
  const holder = target === undefined || target === DESIGN_DOCUMENT_BODY_ID ? undefined : findLayer(source, target);
  const next = at === "before" || at === "after" ? holder?.parentNode as Element | undefined : holder;
  if (next && attribute(next, "data-oid") === attribute(host, "data-oid")) return markup;
  return withoutAttributes(markup, "slot", ({ sourceCodeLocation }) => sourceCodeLocation!.startOffset === 0);
}

function withoutAttributes(html: string, name: string, drop: (element: Element) => boolean): string {
  const spans = elementsIn(parseFragment(html, { sourceCodeLocationInfo: true })).flatMap(element => {
    const span = element.sourceCodeLocation?.attrs?.[name];
    return span && drop(element) ? [span] : [];
  });
  for (const { startOffset, endOffset } of spans.sort((a, b) => b.startOffset - a.startOffset))
    html = html.slice(0, startOffset).trimEnd() + html.slice(endOffset);
  return html;
}

function findLayer(source: string, id: string): Element {
  const found = designNodeRecords(parse(source, { sourceCodeLocationInfo: true })).find(({ element }) => attribute(element, "data-oid")?.trim() === id);
  if (!found) throw new DesignAgentToolError("not_found");
  return found.element;
}

function assertSafeMarkup(html: string, file: string, anchor: Element | undefined, at: Side | "inside"): void {
  if (/<(?:!doctype|\/?(?:html|head|body))\b/i.test(html)) throw new Error("Give only what goes there, not a whole page.");
  const holder = at === "before" || at === "after" ? anchor?.parentNode as Element : anchor;
  const drawing = holder?.namespaceURI && holder.namespaceURI !== HTML_NAMESPACE && holder.tagName !== "foreignObject";
  assertSafeDesignHtmlFragment(drawing ? `<svg>${html}</svg>` : html, file);
}

/** Puts markup in a frame, on a line of its own where its neighbours have one. */
function placeMarkup(source: string, anchor: string, at: Side | "inside", markup: string): { source: string; start: number; end: number } {
  const beside = at === "before" || at === "after";
  const body = anchor === DESIGN_DOCUMENT_BODY_ID;
  if (body && beside) throw new Error("Nothing goes before or after a frame. Use start or end.");
  if (body) source = withExplicitDesignBody(source);
  const element = body ? designDocumentBody(parse(source, { sourceCodeLocationInfo: true })) : findLayer(source, anchor);
  if (isShadowDesignNodeElement(element)) throw new Error("This layer is inside a shadow root. Edit the file to add something there.");
  const { startTag, endTag, startOffset, endOffset } = element.sourceCodeLocation!;
  if (!beside && (!startTag || !endTag)) throw new Error(`<${element.tagName}> holds nothing.`);
  const write = (from: number, to: number, before = "", after = "") => ({
    source: source.slice(0, from) + before + markup + after + source.slice(to),
    start: from + before.length, end: from + before.length + markup.length,
  });
  if (at === "inside") return write(startTag!.endOffset, endTag!.startOffset);
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const indent = (offset: number) => /(?:^|\n)([ \t]*)$/.exec(source.slice(0, offset))?.[1];
  const endsLine = (offset: number) => /^[ \t]*\r?(?:\n|$)/.test(source.slice(offset));
  if (beside) {
    const own = indent(startOffset);
    if (at === "before") return own === undefined ? write(startOffset, startOffset) : write(startOffset, startOffset, "", newline + own);
    return own === undefined || !endsLine(endOffset) ? write(endOffset, endOffset) : write(endOffset, endOffset, newline + own);
  }
  const children = element.childNodes.filter((node): node is Element => "tagName" in node && !!node.sourceCodeLocation);
  const near = at === "start" ? children[0] : children.at(-1);
  const own = near && indent(near.sourceCodeLocation!.startOffset);
  if (at === "start") {
    const start = startTag!.endOffset;
    return own === undefined || !endsLine(start) ? write(start, start) : write(start, start, newline + own);
  }
  const last = endTag!.startOffset;
  const closing = indent(last);
  if (closing === undefined) return write(last, last);
  const line = last - closing.length;
  return write(line, line, own ?? `${closing}  `, newline);
}

/** Which layers there are, in order, and what each one stands in. */
const outline = (layers: readonly DesignFrameLayer[], without?: ReadonlySet<DesignFrameLayer>) =>
  layers.filter(layer => !without?.has(layer)).map(layer => `${layer.renderId}\0${parentId(layers, layer)}`);

/** A browser skips a tag that has no place where it stands, such as a table's
 * row beside a paragraph, and makes an empty paragraph of a lone `</p>`. */
function assertEveryTagStays(markup: string, before: DefaultTreeAdapterTypes.Document, after: DefaultTreeAdapterTypes.Document, start: number): void {
  const drawn = elementsIn(after);
  const there = new Set(drawn.map(({ sourceCodeLocation }) => sourceCodeLocation?.startTag?.startOffset));
  const skipped = startTagsIn(markup).find(({ location }) => !there.has(start + location!.startOffset));
  if (skipped) throw new Error(`<${skipped.tagName}> does not fit there: a browser would leave it out.`);
  for (const tag of ["p", "br"]) {
    const lone = (elements: readonly Element[]) => elements.filter(({ tagName, sourceCodeLocation }) => tagName === tag && !sourceCodeLocation).length;
    if (lone(drawn) > lone(elementsIn(before))) throw new Error(`</${tag}> closes nothing here.`);
  }
}

/** Every start tag as written, also those that make no element. */
function startTagsIn(markup: string): readonly Token.TagToken[] {
  const tags: Token.TagToken[] = [];
  class Reader extends Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> {
    override onStartTag(token: Token.TagToken): void {
      tags.push(token);
      super.onStartTag(token);
    }
  }
  Reader.getFragmentParser(null, { sourceCodeLocationInfo: true }).tokenizer.write(markup, true);
  return tags;
}

/** The page that these layers were read from. */
function documentOf(layers: readonly DesignFrameLayer[], source: string): DefaultTreeAdapterTypes.Document {
  let node: DefaultTreeAdapterTypes.ParentNode | null | undefined = layers[0]?.element;
  while (node && "parentNode" in node) node = node.parentNode;
  return node?.nodeName === "#document" ? node as DefaultTreeAdapterTypes.Document : parse(source, { sourceCodeLocationInfo: true });
}

/** Unbalanced markup moves layers that nobody named. */
function assertSameOutline(before: readonly string[], after: readonly string[]): void {
  if (before.length !== after.length || before.some((layer, index) => layer !== after[index]))
    throw new Error(UNBALANCED);
}
