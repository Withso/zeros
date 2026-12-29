import type { DesignMeasurement, DesignMeasureRequest } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_LIMITS, type DesignLookRow } from "@zeros/design-runtime/agent-tools";
import { designCanvasItemBounds, type DesignCanvasItem } from "@zeros/protocol/design-canvas-items";
import type { DesignPageSummary } from "@zeros/protocol/design-pages";
import { DesignAgentToolError, type DesignAgentFolder } from "./agent-target";
import { withDesignCanvasItems } from "./canvas-items";
import { measureDesignFrame } from "./capture-client";
import { designComponentRegistry } from "./component-registry";
import { withDesignDirectoryNameLease } from "./directory-registry";
import type { CanvasDocument } from "./document-model";
import { DEFAULT_FRAME_HEIGHT, DEFAULT_FRAME_WIDTH, discoverFrameFiles, readBoundedDesignFrameSource, readSharedCanvasContext, type DesignCanvasReadContext } from "./document-storage";
import { designCanvasPageCatalog } from "./pages";
import { prepareFrameRenderSource } from "./render-preparation";
import { withDesignTheme } from "./source";
import { readDesignThemeCatalog } from "./themes";

export interface DesignAgentFolderContent {
  context: DesignCanvasReadContext;
  canvas: CanvasDocument;
  pages: DesignPageSummary[];
  /** Whether its pages are folders. An older one keeps every frame at its top. */
  paged: boolean;
  /** Each component's file, as its address and as the canvas has it. */
  components: ReadonlyMap<string, string>;
  mains: ReadonlyMap<string, string>;
}

/** A refusal that names the Design folder and why its canvas cannot be read. */
export const readableDesignAgentCanvas = <T>(address: string, reading: Promise<T>): Promise<T> =>
  reading.catch(error => { throw new DesignAgentToolError("unavailable", address, error instanceof Error ? error.message : String(error)); });

export const inDesignAgentFolder = <T>({ checkout: { root }, directory, address }: DesignAgentFolder, read: (folder: DesignAgentFolderContent) => Promise<T>) =>
  withDesignDirectoryNameLease(root, directory, async () => {
    const context = await readableDesignAgentCanvas(address, readSharedCanvasContext(root));
    const { canvas } = context;
    const paged = context.layout?.canvasVersion === 2;
    const files = [...designComponentRegistry(canvas).files];
    return read({
      context, canvas, paged,
      pages: withDesignCanvasItems(canvas, designCanvasPageCatalog(canvas, await discoverFrameFiles(root, context), paged)),
      components: new Map(files.map(([name, file]) => [name, `${address}${file}`])),
      mains: new Map(files.map(([name, file]) => [file, `zd-${name}`])),
    });
  });

/** The pages at `address`: all of a Design folder's, or the one it names. */
export function designAgentPages(folder: DesignAgentFolder, { pages, paged }: Pick<DesignAgentFolderContent, "pages" | "paged">, address: string): DesignPageSummary[] {
  if (address === folder.address) return pages;
  const page = paged && pages.find(page => address === `${folder.address}${page.folder}/`);
  if (!page) throw new DesignAgentToolError("not_found", address);
  return [page];
}

export const readDesignAgentFrame = (folder: DesignAgentFolder, file: string): Promise<string> =>
  readBoundedDesignFrameSource(folder.checkout.root, file).catch(() => {
    throw new DesignAgentToolError("not_found", `${folder.address}${file}`);
  });

/** What a line of a look says of something that stands on the canvas. */
export type DesignAgentCanvasRow = Pick<DesignLookRow, "tag" | "box" | "name" | "text">;

export function designAgentFrameRow(canvas: CanvasDocument, file: string): DesignAgentCanvasRow {
  const place = canvas.frames[file], info = canvas.frame_info[file];
  return { ...(place ? { box: { x: place.x, y: place.y, width: place.w, height: place.h } } : {}), ...(info ? { name: info.title } : {}) };
}

export const designAgentItemRow = (item: DesignCanvasItem): DesignAgentCanvasRow => ({
  tag: item.kind,
  box: designCanvasItemBounds(item),
  ...("title" in item && item.title ? { name: item.title } : {}),
  text: item.kind === "link" ? item.target : item.kind === "live" ? item.url : item.text,
});

export interface DesignAgentView {
  theme?: string;
  width?: number;
  height?: number;
}

/** A frame's page as the canvas shows it, unless `view` says otherwise. */
export async function composeDesignAgentFrame(folder: DesignAgentFolder, file: string, source: string, canvas: CanvasDocument, view: DesignAgentView = {}) {
  const { theme = readDesignThemeCatalog(canvas).baseId } = view;
  const place = canvas.frames[file];
  const side = (value: number) => Math.min(DESIGN_TOOL_LIMITS.layoutSide, Math.max(1, Math.round(value)));
  const width = side(view.width ?? place?.w ?? DEFAULT_FRAME_WIDTH), height = side(view.height ?? place?.h ?? DEFAULT_FRAME_HEIGHT);
  const { sanitized, sourceVersion } = await prepareFrameRenderSource(folder.checkout.root, source, { width, height }, undefined, undefined, file, canvas);
  return { theme, page: { revision: sourceVersion, html: theme === null ? sanitized : withDesignTheme(sanitized, theme), width, height } };
}

export type DesignAgentDrawing = DesignMeasurement & { theme: string | null; width: number; height: number };

/** Null when this computer has no browser. */
export async function drawDesignAgentFrame(folder: DesignAgentFolder, file: string, source: string, canvas: CanvasDocument,
  { theme: asked, width, height, ...wanted }: DesignAgentView & Partial<Pick<DesignMeasureRequest, "styles" | "picture">>, signal?: AbortSignal): Promise<DesignAgentDrawing | null> {
  const { theme, page } = await composeDesignAgentFrame(folder, file, source, canvas, { theme: asked, width, height });
  const measurement = await measureDesignFrame({ ...page, ...wanted }, signal);
  return measurement && { ...measurement, theme, width: page.width, height: page.height };
}
