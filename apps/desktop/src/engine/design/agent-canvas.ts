import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DesignFrameDraft, DesignPlace } from "@zeros/design-runtime/agent-change";
import { DESIGN_TOOL_LIMITS, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import { assertSafeDesignHtmlDocument, rebaseDesignHtmlReferences } from "@zeros/design-web";
import { designCanvasItemTitle, type DesignCanvasItem } from "@zeros/protocol/design-canvas-items";
import { DESIGN_MAX_PAGES } from "@zeros/protocol/design-pages";
import { designPageFolderProblem, portableDesignName } from "@zeros/protocol/design-path";
import { parse } from "parse5";
import postcss from "postcss";
import { DesignAgentToolError, type DesignAgentFolder } from "./agent-target";
import { placeDesignCanvasItem, readDesignCanvasItems, removeDesignCanvasItem } from "./canvas-items";
import { designComponentNameProblem } from "./component-registry";
import type { CanvasDocument, CanvasPage, DesignFrameGeometry } from "./document-model";
import { PAGE_SEED } from "./document-seeds";
import { DEFAULT_FRAME_HEIGHT, DEFAULT_FRAME_WIDTH, normalizeGeometry, stripLegacyFrameMeta } from "./document-storage";
import { designComponentPlacementCount, rewriteFrameTitleSource } from "./frame-lifecycle";
import { assertDesignPageHasRoom } from "./frame-limits";
import { duplicateFrameGeometry, readFrameMeta } from "./frame-metadata";
import { assertSafeDesignStoragePath } from "./metadata";
import { designPageFrameFiles } from "./pages";
import { readDesignStyleSourceCatalog } from "./style-sources";

type Change = DesignToolInput<"design_change">;
type Create = NonNullable<Change["create"]>[number];
type Edit = NonNullable<Change["edits"]>[number];
type FrameInfo = CanvasDocument["frame_info"][string] & { component?: unknown };

/** One Design folder while an agent's change is made. Nothing is written yet.
 * The canvas has a frame by the file it has now, the draft by the one it had. */
export interface DesignAgentWork {
  folder: DesignAgentFolder;
  canvas: CanvasDocument;
  draft: DesignFrameDraft;
  /** The registered components by name, and what this change adds to them. */
  components: Map<string, string>;
  /** Which frames place a component that is to go, by its main frame. */
  users: ReadonlyMap<string, readonly string[]>;
  /** Notes and other items that this changed. */
  items: Map<string, { folder: string; id: string; name: string; kind: "changed" | "removed" }>;
}

/** What a new frame is made from. */
export interface DesignAgentOrigin extends DesignPlace {
  /** How large a layer is drawn, when it could be measured. */
  size?: { width: number; height: number };
}

const invalid = (message: string) => new DesignAgentToolError("invalid", undefined, message);
/** The words of a file or folder name, for people. */
const titleOf = (name: string) => {
  const words = name.replace(/\.html$/i, "").replace(/[-_.\s]+/g, " ").trim();
  return cleanTitle(words.charAt(0).toUpperCase() + words.slice(1));
};

/** Whether a stylesheet says what a page stands on. */
function paintsPage(css: string): boolean {
  let found = false;
  try {
    postcss.parse(css).walkDecls(/^background(?:-color)?$/i, ({ parent }) => {
      found ||= parent?.type === "rule" && (parent as postcss.Rule).selectors.some(selector => /^(?:html|body|:root)$/i.test(selector.trim()));
    });
  } catch {
    // Broken CSS is a finding of its own.
  }
  return found;
}

const same = (a: string, b: string) => portableDesignName(a) === portableDesignName(b);
const stableId = (kind: string) => `${kind}_${randomUUID().replace(/-/g, "")}`;
/** One line, without half a sign where it ends. */
const cleanTitle = (title: string) => title.trim().replace(/\s+/g, " ").slice(0, 120).replace(/[\ud800-\udbff]$/, "").trim();

/** What the design tools refuse for a reason of their own is an answer too. */
function asRefusal(error: unknown): DesignAgentToolError {
  return error instanceof DesignAgentToolError ? error : invalid(error instanceof Error ? error.message : String(error));
}

/** The page that `file` goes to, unless there is none yet, and the frames
 * there without `own`, the one that takes this file. */
function newPlace({ folder: { checkout: { root }, directory, address }, canvas, draft }: DesignAgentWork, file: string, own?: string): { page?: CanvasPage; neighbours: string[] } {
  const [folder, name, ...deeper] = file.split("/") as [string, string?];
  if (!name || deeper.length) throw invalid(`A frame stands in the folder of its page, such as ${address}landing/${path.posix.basename(file)}.`);
  const problem = designPageFolderProblem(folder);
  if (problem) throw invalid(problem);
  if ((existsSync(path.join(root, directory, file)) && !draft.left(file)) || Object.keys(canvas.frames).some(other => same(other, file))) throw new DesignAgentToolError("exists");
  // Nothing goes through a folder that is a link to somewhere else.
  assertSafeDesignStoragePath(root, `${directory}/${file}`);
  const page = canvas.pages!.find(page => same(page.folder!, folder));
  if (!page) {
    if (canvas.pages!.length >= DESIGN_MAX_PAGES) throw invalid(`A Design folder holds at most ${DESIGN_MAX_PAGES} pages.`);
    return { neighbours: [] };
  }
  if (page.folder !== folder) throw invalid(`The folder of this page is ${address}${page.folder}/.`);
  const neighbours = designPageFrameFiles(canvas, page).filter(file => file !== own);
  assertDesignPageHasRoom(page.title, neighbours.length);
  return { page, neighbours };
}

function addPage(canvas: CanvasDocument, file: string): void {
  const [folder] = file.split("/") as [string];
  canvas.pages!.push({ id: stableId("page"), title: titleOf(folder), folder, frames: [] });
}

/** Where nothing stands, beside one of the page's frames. */
function freePlace(canvas: CanvasDocument, neighbours: readonly string[], size: { width: number; height: number }, beside = neighbours.at(-1)): DesignFrameGeometry {
  if (beside === undefined) return { x: 0, y: 0, w: size.width, h: size.height, z: 0 };
  return duplicateFrameGeometry(canvas.frames[beside]!, neighbours.map(file => canvas.frames[file]!), size);
}

/** Adds a frame to the draft and to the canvas, or throws and changes neither. */
export function createDesignAgentFrame(work: DesignAgentWork, { title: given, component, box, html }: Create, file: string, from?: DesignAgentOrigin): void {
  const { folder: { checkout: { root }, directory }, canvas, draft, components } = work;
  const inDirectory = (...at: string[]) => existsSync(path.join(root, directory, ...at));
  const name = path.posix.basename(file);
  const origin = from && draft.fileNow(from.file);
  const copied = origin !== undefined && from!.layer === undefined ? canvas.frame_info[origin] : undefined;
  let title = given && cleanTitle(given);
  let size = { width: DEFAULT_FRAME_WIDTH, height: DEFAULT_FRAME_HEIGHT, ...from?.size };
  try {
    const { page, neighbours } = newPlace(work, file);
    if (component !== undefined) {
      const problem = designComponentNameProblem(component);
      if (problem) throw invalid(problem);
      if (Object.values(canvas.frame_info).some((info: FrameInfo) => info.component === component) || inDirectory("components", `${component}.html`))
        throw new DesignAgentToolError("exists", undefined, `<zd-${component}> is there already. Place it, or choose another name.`);
    }
    if (copied) {
      const { w, h } = canvas.frames[origin!]!;
      size = { width: w, height: h };
      title ||= titleOf(name);
      draft.create(file, rebaseDesignHtmlReferences(rewriteFrameTitleSource(draft.source(from!.file), title), from!.file, file, { strict: true }));
    } else if (html !== undefined && /^\s*<(?:!doctype|html)\b/i.test(html)) {
      assertSafeDesignHtmlDocument(html, file);
      const document = parse(html, { sourceCodeLocationInfo: true });
      const meta = readFrameMeta(document, `${titleOf(name)}.html`);
      size = { width: meta.width, height: meta.height };
      draft.create(file, title ? rewriteFrameTitleSource(html, title) : stripLegacyFrameMeta(html, document));
      title ||= meta.title;
    } else {
      title ||= titleOf(name);
      const styles = ["tokens.css", "styles.css"].filter(name => inDirectory(name));
      // A component stands on what is around it.
      const white = component === undefined && !readDesignStyleSourceCatalog(canvas).declarations.length &&
        !styles.some(name => paintsPage(readFileSync(path.join(root, directory, name), "utf8")));
      draft.create(file, PAGE_SEED(title, styles.map(name => `../${name}`), "", white), html ?? from);
    }
    const free = freePlace(canvas, neighbours, { width: box?.width ?? size.width, height: box?.height ?? size.height }, neighbours.find(file => file === origin));
    if (!page) addPage(canvas, file);
    canvas.frames[file] = normalizeGeometry({ x: box?.x, y: box?.y }, free);
  } catch (error) {
    throw asRefusal(error);
  }
  canvas.frame_info[file] = { id: stableId("frame"), title, kind: copied?.kind ?? "frame", ...(component === undefined ? {} : { component }) } as FrameInfo;
  if (component !== undefined) components.set(component, file);
}

/** Changes a frame as a whole: what is in its page, its title, its place, its
 * file. `file` is the one it had before this change. All of it lands or none. */
export function changeDesignAgentFrame(work: DesignAgentWork, file: string, { target: _target, move: _move, name, box, remove, ...inside }: Edit, to?: string): void {
  const { canvas, draft, components } = work;
  // Refuses a frame that an earlier edit took away.
  draft.source(file);
  const now = draft.fileNow(file);
  const info: FrameInfo = canvas.frame_info[now] ?? { title: titleOf(path.posix.basename(now)), kind: "frame" };
  const component = [...components].find(([, main]) => main === now)?.[0];
  if (remove) {
    if (component !== undefined) assertUnused(work, file, component);
    draft.removeFrame(file, info.title);
    delete canvas.frames[now];
    delete canvas.frame_info[now];
    if (component !== undefined) components.delete(component);
    return;
  }
  const title = name === undefined ? info.title : cleanTitle(name);
  if (!title) throw invalid("A frame needs a title.");
  try {
    const place = to === undefined || to === now ? undefined : newPlace(work, to, now);
    const at = place ? to! : now;
    const current = canvas.frames[now]!;
    const start = path.posix.dirname(at) === path.posix.dirname(now) ? current : freePlace(canvas, place!.neighbours, { width: current.w, height: current.h });
    const geometry = box ? normalizeGeometry({ ...start, ...defined({ x: box.x, y: box.y, w: box.width, h: box.height }) }, start) : start;
    draft.together(() => {
      if (Object.keys(inside).length) draft.edit({ file }, inside);
      if (title !== info.title) draft.rewrite(file, source => rewriteFrameTitleSource(source, title));
      if (!isDeepStrictEqual(geometry, current)) draft.rewrite(file);
      if (place) draft.rename(file, at);
    });
    if (place) {
      if (!place.page) addPage(canvas, at);
      renameKey(canvas.frames, now, at);
      renameKey(canvas.frame_info, now, at);
      if (component !== undefined) components.set(component, at);
    }
    canvas.frames[at] = geometry;
    if (title !== info.title) canvas.frame_info[at] = { ...info, title };
  } catch (error) {
    throw asRefusal(error);
  }
}

const defined = <Values extends object>(values: Values) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<Values>;

/** A component that goes would leave holes where it is placed. */
function assertUnused({ folder: { address }, draft, users }: DesignAgentWork, file: string, component: string): void {
  const kept = new Set(draft.frames);
  const used = [...new Set([...users.get(file) ?? [], ...kept])].filter(user => user !== file &&
    (kept.has(user) ? designComponentPlacementCount(draft.source(user), component) > 0 : !draft.removed(user)));
  if (!used.length) return;
  const others = used.length > 1 ? ` and ${used.length - 1} more` : "";
  throw invalid(`<zd-${component}> is still placed in ${address}${draft.fileNow(used[0]!)}${others}. Change that first.`);
}

/** Keeps its place among the others: that is the order of the canvas file. */
function renameKey(record: Record<string, unknown>, from: string, to: string): void {
  const entries = Object.entries(record);
  for (const [key] of entries) delete record[key];
  for (const [key, value] of entries) record[key === from ? to : key] = value;
}

/** A note, section, link card or live page by its page folder and id. */
export function designAgentItem(canvas: CanvasDocument, folder: string, id: string): { page: CanvasPage; item: DesignCanvasItem } | undefined {
  const page = canvas.pages!.find(page => `${page.folder}/` === folder);
  const item = page && readDesignCanvasItems(canvas).get(page.id)!.items.find(item => item.id === id);
  return item && { page: page!, item };
}

export function changeDesignAgentItem({ canvas, items }: DesignAgentWork, folder: string, id: string, { target: _target, box, text, name, remove, ...others }: Edit): void {
  const found = designAgentItem(canvas, folder, id);
  if (!found) throw new DesignAgentToolError("not_found");
  if (Object.keys(others).length) throw invalid("This stands on the canvas and has only text or a name, and a box.");
  const { page, item } = found;
  let left = item;
  try {
    if (remove) removeDesignCanvasItem(canvas, page, id);
    else left = placeDesignCanvasItem(canvas, page, { ...item, ...box, ...defined({ text, title: name }) });
  } catch (error) {
    throw asRefusal(error);
  }
  if (remove || !isDeepStrictEqual(left, item))
    items.set(`${folder}#${id}`, { folder, id, name: designAgentItemName(left), kind: remove ? "removed" : "changed" });
}

export const designAgentItemName = (item: DesignCanvasItem): string =>
  Array.from(designCanvasItemTitle(item).replace(/\s+/g, " ").trim()).slice(0, DESIGN_TOOL_LIMITS.textChars).join("");
