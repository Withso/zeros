import { designFrameLayers, designFrameLookRows, type DesignFrameLayer } from "@zeros/design-runtime/agent-look";
import { designMeasuredBoxes } from "@zeros/design-runtime/agent-measure";
import { designLookLines, DESIGN_TOOL_LIMITS, formatDesignAddress, formatDesignLook, parseDesignAddress, type DesignAddress, type DesignLookRow, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import { designAgentFrameRow, designAgentItemRow, designAgentPages, drawDesignAgentFrame, inDesignAgentFolder, readDesignAgentFrame, type DesignAgentFolderContent } from "./agent-frame";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace } from "./agent-target";
import type { CanvasDocument } from "./document-model";
import { readBoundedDesignFrameSource } from "./document-storage";
import { getDesignSelection } from "./selection";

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
    return listing(folders, "", rowsAfter(rows, "", after), input);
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
  return listing(folders, address.path, rowsAfter(rows, address.path, after), input);
}

/** What a look at its page says of each of these frames that is there, one line
 * each. A title that is cut there counts as read, or it would be asked for again. */
export const lookAtDesignFrames = (folder: DesignAgentFolder, files: readonly string[]): Promise<string> =>
  inDesignAgentFolder(folder, async ({ canvas }) => {
    const rows = files.filter(file => canvas.frames[file]).map(file => ({ ...designAgentFrameRow(canvas, file), depth: 0, label: `${folder.address}${file}` }));
    return listing([folder], "", rows, { depth: 1 }, true);
  });

/** The answer for a folder. What it says of a frame or a note counts as seen. */
function listing(folders: readonly DesignAgentFolder[], base: string, rows: readonly DesignLookRow[], input: Look, full?: boolean): string {
  for (const { label, ...row } of rows.slice(0, designLookLines(base, rows).length)) {
    const address = parseDesignAddress(`${base}${label}`);
    if (!address) continue;
    const { file, id, ...folder } = designAgentTarget(address, folders);
    if (file && file.endsWith("/") === (id !== undefined)) folder.memory?.listed(folder, formatDesignAddress({ path: file, id }), row, full);
  }
  return answer(base, rows, input);
}

const answer = (label: string, rows: readonly DesignLookRow[], { find, after }: Look, note?: string) =>
  [formatDesignLook(label, rows), find && !rows.length && after === undefined && `Nothing here contains ${JSON.stringify(find)}.`, note].filter(Boolean).join("\n");

function rowsAfter(rows: DesignLookRow[], base: string, after: DesignAddress | undefined): DesignLookRow[] {
  if (!after) return rows;
  const read = rows.map(row => `${base}${row.label}`).lastIndexOf(formatDesignAddress(after));
  if (read < 0) throw new DesignAgentToolError("not_found", formatDesignAddress(after));
  return rows.slice(read + 1);
}

/** Pages with their notes and frames, below the Design folder or page `top`.
 * Labels leave out `base`, which the answer's first line has. */
async function folderRows(folder: DesignAgentFolder, top: string, base: string, { depth, find }: Pick<Look, "depth" | "find">, signal?: AbortSignal): Promise<DesignLookRow[]> {
  try {
    return await inDesignAgentFolder(folder, async read => {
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
function folderEntries(folder: DesignAgentFolder, { canvas, pages, paged, mains }: DesignAgentFolderContent, top: string, base: string): { level: number; row: Row; file?: string }[] {
  const entries: { level: number; row: Row; file?: string }[] = base ? [] : [{ level: 1, row: { label: folder.address } }];
  const whole = top === folder.address;
  for (const page of designAgentPages(folder, { pages, paged }, top)) {
    const address = `${folder.address}${page.folder ? `${page.folder}/` : ""}`;
    let level = base ? 1 : 2;
    if (whole && paged) entries.push({ level: level++, row: { label: address.slice(base.length), name: page.title } });
    for (const item of page.items ?? []) entries.push({ level, row: { label: `${address.slice(base.length)}#${item.id}`, ...designAgentItemRow(item) } });
    for (const file of page.frameFiles)
      entries.push({ level, file, row: { label: `${folder.address}${file}`.slice(base.length), ...designAgentFrameRow(canvas, file), ...(mains.has(file) ? { component: mains.get(file)! } : {}) } });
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

/** Something on the canvas that is not a frame, with all of its text. */
const itemLook = (folder: DesignAgentFolder, page: string, id: string, label: string) => inDesignAgentFolder(folder, async ({ pages }) => {
  const item = pages.find(({ folder }) => (folder ? `${folder}/` : "") === page)?.items?.find(item => item.id === id);
  if (!item) throw new DesignAgentToolError("not_found", label);
  const row = designAgentItemRow(item);
  folder.memory?.listed(folder, `${page}#${id}`, row, true);
  return [formatDesignLook(label, [{ ...row, label: `#${id}`, depth: 0 }]), ...(row.text!.length > DESIGN_TOOL_LIMITS.textChars ? [row.text] : [])].join("\n");
});

async function frameRows(folder: DesignAgentFolder, file: string, options: Pick<Look, "depth" | "find" | "styles"> & { target?: string; after?: string }, signal?: AbortSignal): Promise<{ rows: DesignLookRow[] | null; note?: string }> {
  return inDesignAgentFolder(folder, async ({ canvas, components }) => {
    const source = await readDesignAgentFrame(folder, file);
    const layers = designFrameLayers(source);
    // One layer around everything else has the frame's own looks.
    const first = options.target === undefined ? layers[0] : layers.find(layer => layer.key === options.target);
    const own = options.styles && (options.target !== undefined || first?.end === layers.length) ? first?.renderId : undefined;
    const { boxes, styles, note } = await measured(folder, file, source, canvas, own, signal);
    const { target, depth, find, after } = options;
    const rows = designFrameLookRows(layers, { target, depth, find, after, boxes, styles, components, selected: selectedKeys(folder, file, layers) });
    if (rows) remember(folder, file, source, rows.slice(0, designLookLines(formatDesignAddress({ path: `${folder.address}${file}`, id: target }), rows).length));
    return { rows, note };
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
    return await inDesignAgentFolder(folder, async ({ canvas, components }) => {
      const source = await readDesignAgentFrame(folder, frame);
      if (!nodeIds.length) return [{ ...designAgentFrameRow(canvas, frame), depth: 0, label, selected: true }];
      const layers = designFrameLayers(source);
      const selected = selectedKeys(folder, frame, layers);
      const chosen = layers.filter(layer => selected.has(layer.key));
      if (!chosen.length) return [];
      const { boxes, styles } = await measured(folder, frame, source, canvas, chosen[0]!.renderId, signal);
      const rows = chosen.flatMap((layer, index) => designFrameLookRows(layers, { target: layer.key, depth: 0, boxes, components, selected, ...(index ? {} : { styles }) })!);
      remember(folder, frame, source, rows);
      return rows.map(row => ({ ...row, label: `${label}${row.label}` }));
    });
  } catch (error) {
    // What was selected can be gone since. The list still says what is there.
    if (signal?.aborted) throw error;
    return [];
  }
}

const remember = (folder: DesignAgentFolder, file: string, source: string, rows: readonly DesignLookRow[]) =>
  folder.memory?.saw(folder, file, source).looked(source, rows.map(({ label }) => label.slice(1)), rows.find(({ styles }) => styles)?.label.slice(1));

function selectedKeys(folder: DesignAgentFolder, file: string, layers: readonly DesignFrameLayer[]): ReadonlySet<string> {
  const selection = getDesignSelection(folder.checkout.workspaceId);
  if (selection?.filePath !== `${folder.directory}/${file}`) return new Set();
  return new Set(layers.filter(layer => selection.nodeIds.includes(layer.renderId)).map(layer => layer.key));
}

/** Without a browser the list still stands, and `note` says why it has no sizes. */
async function measured(folder: DesignAgentFolder, file: string, source: string, canvas: CanvasDocument, styles: string | undefined, signal?: AbortSignal) {
  try {
    const drawn = await drawDesignAgentFrame(folder, file, source, canvas, { styles }, signal);
    if (drawn) return { boxes: designMeasuredBoxes(drawn), styles: drawn.styles };
    return { note: "No sizes: this computer has no browser to measure with." };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { note: `No sizes: ${error instanceof Error ? error.message : String(error)}` };
  }
}
