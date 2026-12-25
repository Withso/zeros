import { designFrameLayers, designFrameLookRows, type DesignFrameLayer } from "@zeros/design-runtime/agent-look";
import { designMeasuredBoxes } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_LIMITS, formatDesignAddress, formatDesignLook, type DesignAddress, type DesignLookRow, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import { DESIGN_CANVAS_LINK_HEIGHT, DESIGN_CANVAS_SECTION_HEIGHT, type DesignCanvasItem } from "@zeros/protocol/design-canvas-items";
import type { DesignPageSummary } from "@zeros/protocol/design-pages";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace } from "./agent-target";
import { withDesignCanvasItems } from "./canvas-items";
import { measureDesignFrame } from "./capture-client";
import { designComponentRegistry } from "./component-registry";
import { withDesignDirectoryNameLease } from "./directory-registry";
import type { CanvasDocument } from "./document-model";
import { DEFAULT_FRAME_HEIGHT, DEFAULT_FRAME_WIDTH, discoverFrameFiles, readBoundedDesignFrameSource, readSharedCanvasContext } from "./document-storage";
import { designCanvasPageCatalog } from "./pages";
import { prepareFrameRenderSource } from "./render-preparation";
import { getDesignSelection } from "./selection";
import { withDesignTheme } from "./source";
import { readDesignThemeCatalog } from "./themes";

type Look = DesignToolInput<"design_look">;
type Row = Omit<DesignLookRow, "depth">;

/** What `design_look` answers. It reads and measures, and writes nothing. */
export async function lookAtDesign(input: Look, place: DesignAgentPlace, signal?: AbortSignal): Promise<string> {
  const folders = await designAgentFolders(place);
  if (!folders.length) throw new DesignAgentToolError("no_design_folder");
  const after = input.after === undefined ? undefined : readDesignAgentAddress(input.after, place);
  if (input.target === undefined) {
    const rows: DesignLookRow[] = [];
    if (!input.find) for (const folder of folders) rows.push(...await selectedRows(folder, signal));
    for (const folder of folders) rows.push(...await folderRows(folder, folder.address, "", input, signal));
    return answer("", rowsAfter(rows, "", after), input);
  }
  const address = readDesignAgentAddress(input.target, place);
  const target = designAgentTarget(address, folders);
  const label = formatDesignAddress(address);
  if (target.file && !target.file.endsWith("/")) {
    if (after && after.path !== address.path) throw new DesignAgentToolError("not_found", input.after);
    const { rows, note } = await frameRows(target, target.file, { ...input, target: target.id, after: after?.id }, signal);
    if (!rows) throw new DesignAgentToolError("not_found", input.after ?? label);
    return answer(label, rows, input, note);
  }
  if (target.id !== undefined) return itemLook(target, target.file, target.id, label);
  const rows = await folderRows(target, address.path, address.path, input, signal);
  return answer(label, rowsAfter(rows, address.path, after), input);
}

const answer = (label: string, rows: readonly DesignLookRow[], { find, after }: Look, note?: string) =>
  [formatDesignLook(label, rows), find && !rows.length && after === undefined && `Nothing here contains ${JSON.stringify(find)}.`, note].filter(Boolean).join("\n");

function rowsAfter(rows: DesignLookRow[], base: string, after: DesignAddress | undefined): DesignLookRow[] {
  if (!after) return rows;
  const read = rows.map(row => `${base}${row.label}`).lastIndexOf(formatDesignAddress(after));
  if (read < 0) throw new DesignAgentToolError("not_found", formatDesignAddress(after));
  return rows.slice(read + 1);
}

interface Folder {
  canvas: CanvasDocument;
  pages: DesignPageSummary[];
  /** Whether its pages are folders. An older one keeps every frame at its top. */
  paged: boolean;
  /** Each component's file, as its address and as the canvas has it. */
  components: ReadonlyMap<string, string>;
  mains: ReadonlyMap<string, string>;
}

const inFolder = <T>({ checkout: { root }, directory, address }: DesignAgentFolder, read: (folder: Folder) => Promise<T>) =>
  withDesignDirectoryNameLease(root, directory, async () => {
    const context = await readSharedCanvasContext(root);
    const { canvas } = context;
    const paged = context.layout?.canvasVersion === 2;
    const files = [...designComponentRegistry(canvas).files];
    return read({
      canvas, paged,
      pages: withDesignCanvasItems(canvas, designCanvasPageCatalog(canvas, await discoverFrameFiles(root, context), paged)),
      components: new Map(files.map(([name, file]) => [name, `${address}${file}`])),
      mains: new Map(files.map(([name, file]) => [file, `zd-${name}`])),
    });
  });

/** Pages with their notes and frames, below the Design folder or page `top`.
 * Labels leave out `base`, which the answer's first line has. */
async function folderRows(folder: DesignAgentFolder, top: string, base: string, { depth, find }: Pick<Look, "depth" | "find">, signal?: AbortSignal): Promise<DesignLookRow[]> {
  try {
    return await inFolder(folder, async read => {
      const entries = folderEntries(folder, read, top, base);
      if (!find) return folded(entries, depth, base ? 1 : 0);
      const words = find.replace(/\s+/g, " ").trim().toLowerCase();
      const rows: DesignLookRow[] = [];
      for (const { row, file } of entries) {
        signal?.throwIfAborted();
        const inside = file ? await matchingLayers(folder, file, words, read.components) : [];
        if (!inside.length && ![row.label, row.name, row.text, row.tag, row.component].some(value => value?.toLowerCase().includes(words))) continue;
        const place = base ? 1 : 0;
        rows.push({ ...row, depth: place }, ...inside.map(layer => ({ ...layer, label: `${row.label}${layer.label}`, depth: place + layer.depth })));
      }
      return rows;
    });
  } catch (error) {
    // One folder that cannot be read must not hide the others.
    if (base || signal?.aborted) throw error;
    return [{ depth: 0, label: folder.address, text: error instanceof Error ? error.message : String(error) }];
  }
}

/** Everything a folder lists in order, with the level it stands on. */
function folderEntries(folder: DesignAgentFolder, { canvas, pages, paged, mains }: Folder, top: string, base: string): { level: number; row: Row; file?: string }[] {
  const entries: { level: number; row: Row; file?: string }[] = base ? [] : [{ level: 1, row: { label: folder.address } }];
  const whole = top === folder.address;
  const listed = pages.filter(page => whole || (paged && top === `${folder.address}${page.folder}/`));
  if (!whole && !listed.length) throw new DesignAgentToolError("not_found", top);
  for (const page of listed) {
    const address = `${folder.address}${page.folder ? `${page.folder}/` : ""}`;
    let level = base ? 1 : 2;
    if (whole && paged) entries.push({ level: level++, row: { label: address.slice(base.length), name: page.title } });
    for (const item of page.items ?? []) entries.push({ level, row: itemRow(item, address.slice(base.length)) });
    for (const file of page.frameFiles) {
      const place = canvas.frames[file];
      entries.push({ level, file, row: {
        label: `${folder.address}${file}`.slice(base.length),
        ...(place ? { box: { x: place.x, y: place.y, width: place.w, height: place.h } } : {}),
        ...(canvas.frame_info[file] ? { name: canvas.frame_info[file].title } : {}),
        ...(mains.has(file) ? { component: mains.get(file)! } : {}),
      } });
    }
  }
  return entries;
}

function folded(entries: readonly { level: number; row: Row }[], depth: number, first: number): DesignLookRow[] {
  const rows: DesignLookRow[] = [];
  let holder: DesignLookRow | undefined;
  for (const { level, row } of entries) {
    if (level > depth) {
      holder!.folded = (holder!.folded ?? 0) + 1;
      continue;
    }
    holder = { ...row, depth: first + level - 1 };
    rows.push(holder);
  }
  return rows;
}

async function matchingLayers(folder: DesignAgentFolder, file: string, words: string, components: ReadonlyMap<string, string>): Promise<DesignLookRow[]> {
  // A frame whose file is missing still has its own line.
  const source = await readBoundedDesignFrameSource(folder.checkout.root, file).catch(() => "");
  const written = source.toLowerCase();
  // Reading a file costs far less than parsing it. An entity can hide a letter.
  const possible = written.includes("&") || words.split(" ").every(word => written.includes(word)) ||
    [...components].some(([name, address]) => address.toLowerCase().includes(words) && written.includes(`zd-${name}`));
  return possible ? designFrameLookRows(designFrameLayers(source), { depth: 1, find: words, components })! : [];
}

const itemRow = (item: DesignCanvasItem, folder: string): Row => ({
  label: `${folder}#${item.id}`,
  tag: item.kind,
  box: { x: item.x, y: item.y, width: item.width,
    height: "height" in item ? item.height : item.kind === "link" ? DESIGN_CANVAS_LINK_HEIGHT : DESIGN_CANVAS_SECTION_HEIGHT },
  ...("title" in item && item.title ? { name: item.title } : {}),
  text: item.kind === "link" ? item.target : item.kind === "live" ? item.url : item.text,
});

/** Something on the canvas that is not a frame, with all of its text. */
const itemLook = (folder: DesignAgentFolder, page: string, id: string, label: string) => inFolder(folder, async ({ pages }) => {
  const item = pages.find(({ folder }) => (folder ? `${folder}/` : "") === page)?.items?.find(item => item.id === id);
  if (!item) throw new DesignAgentToolError("not_found", label);
  const row = itemRow(item, "");
  return [formatDesignLook(label, [{ ...row, depth: 0 }]), ...(row.text!.length > DESIGN_TOOL_LIMITS.textChars ? [row.text] : [])].join("\n");
});

async function frameRows(folder: DesignAgentFolder, file: string, options: Pick<Look, "depth" | "find" | "styles"> & { target?: string; after?: string }, signal?: AbortSignal): Promise<{ rows: DesignLookRow[] | null; note?: string }> {
  return inFolder(folder, async ({ canvas, components }) => {
    const source = await readFrame(folder, file);
    const layers = designFrameLayers(source);
    // One layer around everything else has the frame's own looks.
    const first = options.target === undefined ? layers[0] : layers.find(layer => layer.key === options.target);
    const own = options.styles && (options.target !== undefined || first?.end === layers.length) ? first?.renderId : undefined;
    const { boxes, styles, note } = await measured(folder, file, source, canvas, own, signal);
    const { target, depth, find, after } = options;
    return { rows: designFrameLookRows(layers, { target, depth, find, after, boxes, styles, components, selected: selectedKeys(folder, file, layers) }), note };
  });
}

/** What the person has selected, before everything else and with the first
 * one's styles: a small change usually starts there and needs no other look. */
async function selectedRows(folder: DesignAgentFolder, signal?: AbortSignal): Promise<DesignLookRow[]> {
  const selection = getDesignSelection(folder.checkout.workspaceId);
  if (!selection || selection.filePath !== `${folder.directory}/${selection.frame}`) return [];
  const { frame, nodeIds } = selection;
  const label = `${folder.address}${frame}`;
  try {
    return await inFolder(folder, async ({ canvas, components }) => {
      const source = await readFrame(folder, frame);
      if (!nodeIds.length) return [{ depth: 0, label, selected: true }];
      const layers = designFrameLayers(source);
      const selected = selectedKeys(folder, frame, layers);
      const chosen = layers.filter(layer => selected.has(layer.key));
      if (!chosen.length) return [];
      const { boxes, styles } = await measured(folder, frame, source, canvas, chosen[0]!.renderId, signal);
      return chosen.flatMap((layer, index) =>
        designFrameLookRows(layers, { target: layer.key, depth: 0, boxes, components, selected, ...(index ? {} : { styles }) })!
          .map(row => ({ ...row, label: `${label}${row.label}` })));
    });
  } catch (error) {
    // What was selected can be gone since. The list still says what is there.
    if (signal?.aborted) throw error;
    return [];
  }
}

function selectedKeys(folder: DesignAgentFolder, file: string, layers: readonly DesignFrameLayer[]): ReadonlySet<string> {
  const selection = getDesignSelection(folder.checkout.workspaceId);
  if (selection?.filePath !== `${folder.directory}/${file}`) return new Set();
  return new Set(layers.filter(layer => selection.nodeIds.includes(layer.renderId)).map(layer => layer.key));
}

const readFrame = (folder: DesignAgentFolder, file: string) => readBoundedDesignFrameSource(folder.checkout.root, file).catch(() => {
  throw new DesignAgentToolError("not_found", `${folder.address}${file}`);
});

/** Lays the frame out as the canvas shows it. Without a browser the list still
 * stands, and `note` says why it has no sizes. */
async function measured(folder: DesignAgentFolder, file: string, source: string, canvas: CanvasDocument, styles: string | undefined, signal?: AbortSignal) {
  const place = canvas.frames[file];
  const side = (value: number) => Math.min(DESIGN_TOOL_LIMITS.layoutSide, Math.max(1, Math.round(value)));
  const width = side(place?.w ?? DEFAULT_FRAME_WIDTH), height = side(place?.h ?? DEFAULT_FRAME_HEIGHT);
  try {
    const { sanitized, sourceVersion } = await prepareFrameRenderSource(folder.checkout.root, source, { width, height }, undefined, undefined, file, canvas);
    const theme = readDesignThemeCatalog(canvas).baseId;
    const measurement = await measureDesignFrame({ revision: sourceVersion, html: theme === null ? sanitized : withDesignTheme(sanitized, theme), width, height, ...(styles === undefined ? {} : { styles }) }, signal);
    if (measurement) return { boxes: designMeasuredBoxes(measurement), styles: measurement.styles };
    return { note: "No sizes: this computer has no browser to measure with." };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { note: `No sizes: ${error instanceof Error ? error.message : String(error)}` };
  }
}
