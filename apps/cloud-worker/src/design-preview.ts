import { readLiveResource } from "./design-live-network";
import type { LiveRequest } from "./design-live";
import { readDesignCanvasPageItems } from "@zeros/protocol/design-canvas-items";
import { createHash } from "node:crypto";
import { DesignPictureCache } from "@zeros/design-runtime/preview-cache";
import { PreviewDependencies } from "@zeros/design-runtime/preview-dependencies";
import { extname } from "node:path";
import { previewScene, previewStyles, registeredFrameSource } from "@zeros/design-runtime/canvas-file";
import { designComponentRegistry } from "@zeros/design-runtime/component-registry";
import { parseDesignManifest } from "@zeros/design-runtime/manifest";
import { designStyleSourcePathError } from "@zeros/design-runtime/style-source-path";
import { DESIGN_ASSET_MIME_TYPES, DESIGN_FONT_MIME_TYPES, MAX_ASSET_BYTES } from "@zeros/design-runtime/assets";
import { MAX_DESIGN_TEXT_BYTES } from "@zeros/design-runtime/render-budget";
import { DesignSourceConflict } from "@zeros/design-runtime/source-store";
import { layoutDesignCaptureSheets, type DesignCaptureSheet } from "@zeros/design-runtime/capture-sheet";
import type { DesignBatchCaptureRequest } from "@zeros/protocol/design-capture";
import { DESIGN_LIMITS, type DesignLayerRequest, type DesignLayerBox, type DesignLayers, type DesignPreviewSheet, type DesignSheetTarget, type DesignPreviewCatalog, type DesignPreviewImage, type DesignPreviewRequest } from "@zeros/protocol/cloud-design";
import { sanitizeDesignDirectoryName } from "@zeros/protocol/design-path";
import type { FileService } from "./workspace/files";

export type SheetItem = DesignBatchCaptureRequest["items"][number];
export interface PreviewHost {
  warm?(): void;
  inspectStyles?(html: string, viewport: { width: number; height: number }, signal: AbortSignal,
    target: import("@zeros/protocol/cloud-design").DesignInspectionTarget): Promise<DesignPreviewImage>;
  interact?(request: LiveRequest, signal: AbortSignal): Promise<DesignPreviewImage>;
  play?(owner: string, source: string, viewport: { width: number; height: number }, signal: AbortSignal): Promise<DesignPreviewImage>;
  next?(owner: string, token: string, signal: AbortSignal): Promise<DesignPreviewImage | undefined>;
  release?(owner: string, token: string): Promise<void>;
  inspect?(html: string, viewport: { width: number; height: number }, signal: AbortSignal, tools: boolean | 2):
    Promise<{ boxes: (DesignLayerBox & { id: string })[]; styleTable?: DesignLayers["styleTable"] }>;
  captureSheet?(sheet: DesignCaptureSheet, items: Map<string, SheetItem>, signal: AbortSignal): Promise<Buffer>;
  capture(html: string, viewport: { width: number; height: number }, signal: AbortSignal, maxDimension?: number): Promise<Buffer>;
  dispose(): Promise<void>;
}

function previewViewport(frame: { width: number; height: number }) {
  const viewport = { width: Math.round(frame.width), height: Math.round(frame.height) };
  if (viewport.width * viewport.height > 16_777_216) throw new Error("Frame too large.");
  return viewport;
}

function checkSurface<T extends { imageBytes: number; nodes: number }>(cost: T | null): asserts cost is T {
  if (!cost || cost.imageBytes > 64 * 1024 * 1024 || cost.nodes > 50_000) throw new Error("Frame exceeds preview budget.");
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function registration(files: FileService, directory: string) {
  const manifest = parseDesignManifest(await files.readDesignText(`${directory}/meta/design.toml`));
  if (manifest?.version !== 3) throw new Error("Unsupported Design registration.");
  const canvas = await files.readDesignText(`${directory}/meta/${manifest.canvas}`);
  return { directoryId: manifest.id, revision: digest(canvas), canvas };
}

async function catalog(files: FileService, check: () => void, includePlacement: boolean, board = false, interaction = false): Promise<DesignPreviewCatalog> {
  const directories: DesignPreviewCatalog["directories"] = [];
  let bytes = 0;
  for (const directory of await files.designDirectories()) {
    check();
    if (sanitizeDesignDirectoryName(directory) !== directory || directory.includes(":") || directory.length > 512) continue;
    try {
      const { canvas, ...identity } = await registration(files, directory);
      const scene = previewScene(canvas, includePlacement);
      const pages: DesignPreviewCatalog["directories"][number]["pages"] = scene.pages;
      if (board) {
        const doc = JSON.parse(canvas);
        const reserved = new Set(Object.keys(doc.frames));
        const registry = designComponentRegistry({ frame_info: scene.components });
        for (const [index, page] of pages.entries()) {
          const items = readDesignCanvasPageItems(doc.pages[index].items, reserved).items
            .filter(item => item.kind === "note" || item.kind === "live");
          if (items.length) page.items = items;
          for (const frame of page.frames) {
            if (interaction) frame.file = doc.frames[frame.id].source;
            const name = doc.frames[frame.id]?.component;
            if (typeof name === "string" && registry.files.get(name) === doc.frames[frame.id].source) frame.component = name;
          }
        }
      }
      const entry = { directory, ...identity, pages };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      directories.push(entry);
    } catch { continue; } // A broken registration must not hide another directory.
    if (bytes > DESIGN_LIMITS.bytes - 1024) throw new Error("Design catalog too large.");
  }
  return { directories };
}

/** Resolve only dependencies requested by shared preparation, scoped to this registration.
 * A component or stylesheet cannot traverse an alias, even to another checkout file. */
function snapshot(files: FileService, directory: string, check: () => void) {
  const dependencies = new PreviewDependencies();
  const reads = new Map<string, Promise<Buffer | null>>();
  let remaining = 24 * 1024 * 1024;
  const read = async (relative: string, limit: number) => {
    check();
    if (relative.split("/").some(part => !part || part === "." || part === ".." || part === ".git") || relative.includes("\\")) return null;
    const path = directory ? `${directory}/${relative}` : relative;
    const file = await files.checked.file(path).catch(() => null);
    if (!file) return null;
    try {
      try { await files.checked.assertExact(file, path); } catch { return null; }
      const { size } = await file.stat();
      if (size > limit || size > remaining) throw new Error("Design dependency too large.");
      remaining -= size;
      const buffer = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(buffer);
      await files.checked.assertExact(file, path);
      if (bytesRead !== size) throw new DesignSourceConflict();
      return buffer.subarray(0, size);
    } finally { await file.close(); }
  };
  function once(path: string, limit: number) {
    const known = reads.get(path);
    if (known) return known;
    if (reads.size >= 384) throw new Error("Too many Design dependencies.");
    const pending = read(path, limit).then(bytes => {
      dependencies.record(path, limit, bytes);
      return bytes;
    });
    reads.set(path, pending);
    return pending;
  }
  function cell() {
    const used = new PreviewDependencies();
    const paths = new Set<string>();
    async function input(path: string, limit: number) {
      const bytes = await once(path, limit);
      if (!paths.has(path)) {
        paths.add(path);
        used.record(path, limit, bytes);
      }
      return bytes;
    }
    return {
      used,
      sources: Object.create(null) as Record<string, string>,
      async readText(path: string) {
        if (!/\.(css|html)$/i.test(path)) return null;
        return (await input(path, MAX_DESIGN_TEXT_BYTES))?.toString("utf8") ?? null;
      },
      async readAsset(path: string) {
        const extension = extname(path).toLowerCase();
        if (!Object.hasOwn(DESIGN_ASSET_MIME_TYPES, extension) && !Object.hasOwn(DESIGN_FONT_MIME_TYPES, extension)) return null;
        return input(path, MAX_ASSET_BYTES);
      },
    };
  }
  return { dependencies, read, once, cell, release: () => reads.clear() };
}

type CellInputs = { version: string; design: PreviewDependencies; repository: PreviewDependencies };

function prepareFrames(files: FileService, canvas: string, target: {
  workspaceId: string; repository: string;
  directory: string; directoryId: string; revision: string; maxDimension?: number;
}, check: () => void, cells: Map<string, CellInputs>) {
  const { workspaceId, repository, directory, directoryId, revision, maxDimension } = target;
  const { components, pages } = previewScene(canvas);
  const frames = new Map(pages.flatMap(page => page.frames).map(frame => [frame.id, frame]));
  const registry = designComponentRegistry({ frame_info: components }).files;
  const inputs = snapshot(files, directory, check);
  const repo = snapshot(files, "", check);
  const cellKey = (id: string) => digest(JSON.stringify([workspaceId, repository, directory, directoryId, revision, maxDimension, id]));
  const unchanged = async (id: string, known: string) => {
    const cell = cells.get(cellKey(id));
    return cell?.version === known && await cell.design.matches(inputs.once) && await cell.repository.matches(repo.once);
  };
  const prepare = async (frameId: string) => {
    check();
    const file = registeredFrameSource(canvas, frameId);
    const frame = frames.get(frameId)!;
    const viewport = previewViewport(frame);
    const design = inputs.cell(), stylesheets = repo.cell();
    const source = await design.readText(file);
    if (source === null) throw new Error("Frame missing.");
    const styles = previewStyles(canvas, frameId);
    const { createSnapshotRuntime } = await import("@zeros/design-runtime/snapshot-runtime");
    const runtime = createSnapshotRuntime({
      ...design, registry,
      async frameStyleSources(_root, _canvas, _file, options) {
        const sheets = [];
        let bytes = 0;
        const read = (path: string) => designStyleSourcePathError(path) ? Promise.resolve(null) : stylesheets.readText(path);
        for (const { id, kind, path } of styles) {
          // Never invoke a repository build command or load a checkout plugin.
          if (kind !== "css" && kind !== "tailwind") continue;
          const content = await read(path);
          if (!content) continue;
          let css = content;
          if (kind === "tailwind") {
            const { compileDesignTailwind, designTailwindCandidates } = await import("@zeros/design-runtime/style-tailwind");
            const compiler = await compileDesignTailwind({ file: path, content }, read);
            css = compiler.build(designTailwindCandidates(options.html, options.stylesheetVariables));
          }
          bytes += Buffer.byteLength(css);
          if (bytes > MAX_DESIGN_TEXT_BYTES) throw new Error("Design styles too large.");
          sheets.push({ id, css, revision: digest(css) });
        }
        return sheets;
      },
    });
    const { sanitized, surfaceCost, instances } = await runtime.prepare(file, source, viewport);
    check();
    checkSurface(surfaceCost);
    const version = digest(JSON.stringify([workspaceId, repository, directory, directoryId, revision, frameId, viewport, ...(maxDimension ? [maxDimension] : [])]) + sanitized);
    // Keep only dependency hashes. The next viewport can group a cell with
    // different neighbours, so the complete sheet key alone cannot verify it.
    if (maxDimension && maxDimension <= 64 && design.used.metadataBytes + stylesheets.used.metadataBytes <= 2048) {
      const key = cellKey(frameId);
      cells.delete(key);
      if (cells.size >= 1024) cells.delete(cells.keys().next().value!);
      cells.set(key, { version, design: design.used, repository: stylesheets.used });
    }
    return { viewport, sanitized, surfaceCost, version, source, instances };
  };
  return { prepare, inputs, repo, unchanged };
}

async function renderSheet(host: PreviewHost, frames: ReturnType<typeof prepareFrames>,
  target: DesignSheetTarget, check: () => void, signal: AbortSignal, acquireCapture: () => Promise<void>): Promise<DesignPreviewSheet> {
  if (!host.captureSheet) throw new Error("Sheet capture unavailable.");
  const items = new Map<string, SheetItem>();
  const tiles: DesignPreviewSheet["tiles"] = [];
  let nodes = 0, images = 0, bytes = 0, area = 0, processed = 0;
  for (const { frameId, knownRevision } of target.items) {
    if (knownRevision && await frames.unchanged(frameId, knownRevision).catch(() => { check(); return false; })) {
      check();
      tiles.push({ frameId, revision: knownRevision });
      processed++;
      continue;
    }
    const frame = await frames.prepare(frameId).catch(() => { check(); return null; });
    if (!frame) {
      // A missing or unsafe frame must not suppress its neighbours.
      processed++;
      continue;
    }
    const { viewport, sanitized, surfaceCost, version } = frame;
    if (version !== knownRevision) {
      nodes += surfaceCost.nodes;
      images += surfaceCost.imageBytes;
      bytes += Buffer.byteLength(sanitized);
      area += viewport.width * viewport.height;
      if (nodes > 50_000 || images > 64 * 1024 * 1024 || bytes > 16 * 1024 * 1024 || area > 64 * 1024 * 1024) {
        if (!processed) processed++;
        break;
      }
      if (!items.size) host.warm?.();
      items.set(frameId, { id: frameId, html: sanitized, viewport, maxDimension: target.maxDimension });
    }
    tiles.push({ frameId, revision: version });
    processed++;
  }
  if (!items.size) return { tiles, processed };
  frames.inputs.release();
  frames.repo.release();
  await acquireCapture();
  // A photographic sheet can exceed the wire budget. Keep the original
  // raster scale and let the caller resume at the first unserved frame.
  while (items.size) {
    const [layout, extra] = layoutDesignCaptureSheets([...items.values()]);
    if (!layout || extra || layout.width * layout.height > 2_000_000) throw new Error("Sheet too large.");
    check();
    const sheet = (await host.captureSheet(layout, items, signal)).toString("base64");
    check();
    if (sheet.length <= DESIGN_LIMITS.pngChars) {
      for (const { id, x, y, width, height } of layout.cells)
        tiles.find(tile => tile.frameId === id)!.crop = { x, y, width, height };
      return { tiles, sheet, processed };
    }
    if (items.size === 1) break;
    const drop = layout.cells[Math.ceil(items.size / 2)]!.id;
    processed = target.items.findIndex(item => item.frameId === drop);
    for (const tile of tiles.splice(tiles.findIndex(tile => tile.frameId === drop))) items.delete(tile.frameId);
  }
  throw new Error("Sheet exceeds transfer budget.");
}

type CachedPreview = {
  png: string;
  design: PreviewDependencies;
  repository: PreviewDependencies;
} & ({ revision: string } | { tiles: DesignPreviewSheet["tiles"] });

// Check on demand only. Worker RSS excludes the Chromium child processes,
// so also reserve headroom for browsers and agents on the same VM.
export function designPreviewUnderPressure(rss = process.memoryUsage.rss(), available = process.availableMemory?.()) {
  const MiB = 1024 * 1024;
  return rss >= 768 * MiB || (available !== undefined && available < 1024 * MiB);
}

/** Across all sockets, one small sheet may prepare while Chromium paints
 * the preceding one. Larger requests keep exclusive access to both stages. */
export class DesignPreviews {
  private preparation = Promise.resolve();
  private capture = Promise.resolve();
  private pending = 0;
  private opened = false;
  private readonly stop = new AbortController();
  private readonly pictures = new DesignPictureCache<CachedPreview>(8 * 1024 * 1024, 64);

  private readonly cells = new Map<string, CellInputs>();

  constructor(private readonly host: PreviewHost,
    private readonly underPressure = designPreviewUnderPressure) {}

  inspect(files: FileService, params: DesignLayerRequest["params"], live: () => boolean, signal: AbortSignal, optionsOnly = false) {
    return this.schedule(live, signal, false, async (check, deadline) => {
      const identity = await registration(files, params.directory);
      if (identity.directoryId !== params.directoryId || identity.revision !== params.revision) throw new DesignSourceConflict();
      const prepared = await prepareFrames(files, identity.canvas, params, check, this.cells).prepare(params.frameId);
      const measured = !optionsOnly && this.host.inspect
        ? await this.host.inspect(prepared.sanitized, prepared.viewport, deadline, params.tools === 3 ? 2 : params.tools ?? false) : { boxes: [] };
      check();
      return { ...measured, source: prepared.source, instances: prepared.instances };
    });
  }

  private async schedule<T>(live: () => boolean, signal: AbortSignal, small: boolean,
    run: (check: () => void, deadline: AbortSignal, acquireCapture: () => Promise<void>) => Promise<T>) {
    if (this.pending >= DESIGN_LIMITS.pending) throw new Error("Design busy.");
    this.pending++;
    const deadline = AbortSignal.any([signal, this.stop.signal, AbortSignal.timeout(DESIGN_LIMITS.timeoutMs - 1000)]);
    const check = () => { deadline.throwIfAborted(); if (!live()) throw new Error("Design session ended."); };
    const previous = this.preparation;
    let finishPreparation!: () => void;
    this.preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
    let finishCapture: (() => void) | undefined;
    const acquireCapture = async () => {
      if (!small) return;
      await this.capture;
      check();
      this.capture = new Promise<void>(resolve => { finishCapture = resolve; });
      finishPreparation();
    };
    try {
      await previous;
      if (small && this.underPressure()) small = false;
      if (!small) await this.capture;
      check();
      return await run(check, deadline, acquireCapture);
    } finally {
      finishCapture?.();
      finishPreparation();
      this.pending--;
    }
  }

  async run(files: FileService, request: DesignPreviewRequest, live: () => boolean, signal: AbortSignal):
    Promise<DesignPreviewCatalog | DesignPreviewSheet | DesignPreviewImage | { revision: string; unchanged: true }> {
    const liveOwner = request.op === "design.preview.live" ? JSON.stringify([request.params.workspaceId, request.params.repository,
      request.params.directory, request.params.directoryId, request.params.pageId, request.params.revision, request.params.itemId, request.params.url])
      : request.op === "design.preview.render" && request.params.playback ? JSON.stringify([request.params.workspaceId, request.params.repository,
        request.params.directory, request.params.directoryId, request.params.revision, request.params.frameId]) : undefined;
    const command = request.op === "design.preview.live" ? request.params.input
      : request.op === "design.preview.render" ? request.params.playback : undefined;
    // A waiting picture cannot hold the queue that admits user input.
    // The ticket pins the previously checked page, even during teardown.
    if (liveOwner && command && (command.kind === "next" || command.kind === "close") && "revision" in request.params) {
      if (!live()) throw new DesignSourceConflict();
      const unchanged = { unchanged: true, revision: request.params.revision } as const;
      if (command.kind === "close") {
        await this.host.release?.(liveOwner, command.session);
        return unchanged;
      }
      if (!this.host.next) throw new DesignSourceConflict();
      const picture = await this.host.next(liveOwner, command.session,
        AbortSignal.any([signal, this.stop.signal, AbortSignal.timeout(6000)]));
      if (!live()) throw new DesignSourceConflict();
      return picture ?? unchanged;
    }
    const small = request.op === "design.preview.sheet" && request.params.maxDimension <= 64;
    return this.schedule(live, signal, small, async (check, deadline, acquireCapture) => {
      if (request.op === "design.preview.catalog") {
        if (request.params.tools) {
          const conflicts = await files.designConflicts();
          check();
          if (conflicts.length) return { directories: [], conflicts };
        }
        const interaction = !!(request.params.interaction && request.params.board && this.host.interact);
        const result = await catalog(files, check, request.params.canvas === true, request.params.board, interaction);
        if (interaction) result.interaction = true;
        if (interaction && this.host.next && request.params.liveApp) result.liveApp = true;
        if (request.params.board) result.board = true;
        if (request.params.board && request.params.editing) result.editing = true;
        if (request.params.sheets && this.host.captureSheet) result.sheets = true;
        if (request.params.canvas && request.params.layers) result.layers = true;
        check();
        // Hide browser launch behind the first catalog round trip. A later
        // refresh or return may only need hashes and must not restart Chrome.
        if (!this.opened && request.params.canvas && result.sheets && result.directories[0]?.pages[0]?.frames.length) {
          this.opened = true;
          if (!this.underPressure()) this.host.warm?.();
        }
        return result;
      }
      this.opened = true;
      const { directory, directoryId, revision } = request.params;
      const identity = await registration(files, directory);
      if (identity.directoryId !== directoryId || identity.revision !== revision) throw new DesignSourceConflict();
      if (request.op === "design.preview.live") {
        const { pageId, itemId, url } = request.params;
        const doc = JSON.parse(identity.canvas);
        const page = doc.pages.find((entry: { id: string }) => entry.id === pageId);
        const item = readDesignCanvasPageItems(page?.items, new Set(Object.keys(doc.frames))).items.find(item => item.id === itemId);
        if (item?.kind !== "live" || item.url !== url) throw new DesignSourceConflict();
        check();
        const viewport = previewViewport(item);
        const { input } = request.params;
        let html: string | undefined, cookies: string[] | undefined;
        if (!input || input.kind === "open") {
          const initial = await readLiveResource(item.url, deadline, DESIGN_LIMITS.source, true);
          html = initial.body.toString("utf8");
          cookies = initial.cookies;
          check();
          const { designSurfaceCost } = await import("@zeros/design-runtime/surface-document");
          checkSurface(designSurfaceCost(html));
          check();
        }
        if (input) {
          if (!this.host.interact) throw new Error("Interactive preview unavailable.");
          const reply = await this.host.interact({ owner: liveOwner!, url, viewport, html, cookies, input }, deadline);
          check();
          return reply;
        }
        const bytes = await this.host.capture(html!, viewport, deadline, 1280);
        check();
        if (bytes.length * 4 > DESIGN_LIMITS.pngChars * 3) throw new Error("Page preview too large.");
        return { png: bytes.toString("base64"), revision: digest(html!) };
      }
      if (request.op === "design.preview.render" && request.params.inspect) {
        if (!this.host.inspectStyles) throw new DesignSourceConflict();
        const frame = await prepareFrames(files, identity.canvas, request.params, check, this.cells).prepare(request.params.frameId);
        check();
        return this.host.inspectStyles(frame.sanitized, frame.viewport, deadline, request.params.inspect);
      }
      if (request.op === "design.preview.render" && request.params.playback?.kind === "start") {
        if (!this.host.play || !liveOwner) throw new DesignSourceConflict();
        const frame = await prepareFrames(files, identity.canvas, request.params, check, this.cells).prepare(request.params.frameId);
        check();
        return this.host.play(liveOwner, frame.sanitized, frame.viewport, deadline);
      }
      const { workspaceId, repository, maxDimension } = request.params;
      const ids = request.op === "design.preview.sheet" ? request.params.items.map(item => item.frameId).sort() : request.params.frameId;
      const key = JSON.stringify([workspaceId, repository, directory, directoryId, revision, ids, maxDimension]);
      const cached = this.pictures.get(key);
      // A changed file can exceed the read budget. Fall through to per-cell
      // validation so an unsafe dependency cannot blank a whole sheet.
      const matches = (dependencies: PreviewDependencies, root: string) =>
        dependencies.matches(snapshot(files, root, check).read).catch(() => { check(); return false; });
      if (cached && await matches(cached.design, directory) && await matches(cached.repository, "")) {
        check();
        if ("tiles" in cached && request.op === "design.preview.sheet") {
          // Priority changes can reorder a batch. Tile coordinates and revisions follow the frame ID.
          const known = new Map(request.params.items.map(item => [item.frameId, item.knownRevision]));
          if (cached.tiles.every(tile => tile.revision === known.get(tile.frameId)))
            return { tiles: cached.tiles.map(({ frameId, revision }) => ({ frameId, revision })) };
          return { tiles: cached.tiles, sheet: cached.png, processed: cached.tiles.length };
        }
        if ("revision" in cached && request.op === "design.preview.render")
          return request.params.knownRevision === cached.revision ? { revision: cached.revision, unchanged: true as const }
            : { revision: cached.revision, png: cached.png };
      }
      const frames = prepareFrames(files, identity.canvas, request.params, check, this.cells);
      const { prepare, inputs, repo } = frames;
      if (request.op === "design.preview.sheet") {
        const result = await renderSheet(this.host, frames, request.params, check, deadline, acquireCapture);
        if (result.sheet && result.tiles.length === request.params.items.length && result.tiles.every(tile => tile.crop))
          this.pictures.put(key, { tiles: result.tiles, png: result.sheet, design: inputs.dependencies, repository: repo.dependencies },
            inputs.dependencies.metadataBytes + repo.dependencies.metadataBytes + 2 * JSON.stringify(result.tiles).length);
        return result;
      }
      const { frameId, knownRevision } = request.params;
      const { sanitized, viewport, version } = await prepare(frameId);
      if (knownRevision === version) return { revision: version, unchanged: true as const };
      const png = cached && "revision" in cached && cached.revision === version ? cached.png : (await this.host.capture(sanitized, viewport, deadline, maxDimension)).toString("base64");
      check();
      if (png.length > DESIGN_LIMITS.pngChars) throw new Error("Preview exceeds transfer budget.");
      this.pictures.put(key, { revision: version, png, design: inputs.dependencies, repository: repo.dependencies },
        inputs.dependencies.metadataBytes + repo.dependencies.metadataBytes);
      return { revision: version, png };
    });
  }

  async dispose() {
    this.stop.abort();
    await this.preparation;
    await this.capture;
    this.pictures.clear();
    this.cells.clear();
    await this.host.dispose();
  }
}
