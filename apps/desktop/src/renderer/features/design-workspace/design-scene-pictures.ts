import { DESIGN_MAX_FRAMES_PER_PAGE } from "@zeros/protocol/design-pages";
import { designSheetLimit, type DesignPreviewImage, type DesignSheetTarget, type DesignPreviewSheet } from "@zeros/protocol/cloud-design";
import { designImageDecodedBytes } from "./state/design-image-residency";
import type { SceneTarget } from "./design-scene";

export type ScenePictureReader = (target: SceneTarget, signal: AbortSignal, revision?: string) =>
  Promise<DesignPreviewImage | { unchanged: true; revision: string }>;

export type SceneSheetReader = (items: DesignSheetTarget["items"], edge: DesignSheetTarget["maxDimension"],
  signal: AbortSignal) => Promise<DesignPreviewSheet>;

type Job = SceneTarget & { shrink?: boolean };
type Picture = { bitmap: ImageBitmap; bytes: number; revision?: string; edge: number; generation: number };

function decode(png: string) {
  const bytes = atob(png);
  const buffer = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index++) buffer[index] = bytes.charCodeAt(index);
  return createImageBitmap(new Blob([buffer], { type: "image/png" }));
}

/** One page of one immutable scene. A camera paint only reads this cache.
 * The host gets a new demand after input settles, never a stream of pointer events. */
export class DesignScenePictures {
  private readonly pictures = new Map<string, Picture>();
  private bytes = 0;
  private flight?: { targets: Job[]; controller: AbortController; generation: number };
  private queue: Job[] = [];
  private generation = 0;
  private readonly failed = new Set<string>();
  private disposed = false;

  constructor(private readonly read: ScenePictureReader, private readonly changed: () => void,
    private readonly readSheet?: SceneSheetReader, private readonly decodeImage = decode, private readonly budget = 48 * 1024 * 1024) {}

  get(file: string) { return this.pictures.get(file)?.bitmap; }
  error(file: string) { return this.failed.has(file); }
  get busy() { return !!this.flight || this.queue.length > 0; }

  demand(items: readonly SceneTarget[], generation: number) {
    if (this.disposed) return;
    const current = this.flight;
    if (generation !== this.generation) this.failed.clear();
    this.generation = generation;
    this.queue = [];
    // Reserve room for every requested picture before keeping extra detail
    // from a previous zoom. Otherwise the last sheet evicts visible frames.
    const reserve = (item: SceneTarget) => designImageDecodedBytes(item.edge, item.edge)!;
    let spare = this.budget - items.reduce((sum, item) => sum + reserve(item), 0);
    const shrink: Job[] = [];
    for (const item of items) {
      const cached = this.pictures.get(item.file);
      if (cached && cached.generation === generation && cached.edge >= item.edge) {
        const extra = cached.bytes - reserve(item);
        if (this.readSheet && cached.edge > item.edge && extra > 0 && extra > spare)
          shrink.push({ ...item, shrink: true });
        else spare -= extra;
        this.pictures.delete(item.file);
        this.pictures.set(item.file, cached);
      } else if (!this.failed.has(item.file)) {
        this.queue.push(item);
      }
    }
    this.queue.unshift(...shrink);
    if (current) {
      // Changing selection can reorder demand without invalidating an expensive capture.
      const edges = new Map(current.targets.map(item => [item.file, item.edge]));
      const remaining = this.queue.filter(item => edges.get(item.file) !== item.edge);
      if (current.generation === generation && !current.controller.signal.aborted &&
          remaining.length + current.targets.length === this.queue.length) this.queue = remaining;
      else current.controller.abort();
    }
    this.pump();
  }

  pause() {
    this.queue = [];
    this.flight?.controller.abort();
  }

  dispose() {
    this.disposed = true;
    this.pause();
    for (const file of this.pictures.keys()) this.remove(file);
  }

  private remove(file: string) {
    const previous = this.pictures.get(file);
    if (!previous) return;
    previous.bitmap.close();
    this.bytes -= previous.bytes;
    this.pictures.delete(file);
  }

  private store({ file, edge }: SceneTarget, revision: string | undefined, bitmap: ImageBitmap, signal: AbortSignal) {
    if (signal.aborted) { bitmap.close(); return; }
    const bytes = designImageDecodedBytes(bitmap.width, bitmap.height);
    if (!bytes || bytes > this.budget) { bitmap.close(); throw new Error("Picture exceeds display budget"); }
    this.remove(file);
    for (const key of this.pictures.keys()) {
      if (this.bytes + bytes <= this.budget && this.pictures.size < (this.readSheet ? DESIGN_MAX_FRAMES_PER_PAGE : 128)) break;
      this.remove(key);
    }
    this.pictures.set(file, { bitmap, bytes, revision, edge, generation: this.generation });
    this.bytes += bytes;
  }

  private known({ file, edge }: SceneTarget) {
    const picture = this.pictures.get(file);
    return picture?.edge === edge ? picture : undefined;
  }

  private confirm(target: SceneTarget, revision: string) {
    const previous = this.known(target);
    if (!previous || previous.revision !== revision) throw new Error("Unknown picture");
    previous.generation = this.generation;
  }

  private async load(targets: Job[], signal: AbortSignal) {
    const first = targets[0]!;
    const edge = first.edge;
    const original = this.pictures.get(first.file);
    if (first.shrink && original) {
      const { width, height } = original.bitmap;
      const scale = edge / Math.max(width, height);
      const bitmap = await createImageBitmap(original.bitmap, {
        resizeWidth: Math.max(1, Math.round(width * scale)), resizeHeight: Math.max(1, Math.round(height * scale)),
      });
      this.store(first, undefined, bitmap, signal);
      return;
    }
    if (!this.readSheet || targets.length === 1 || edge === 1280 || edge === 2048) {
      const result = await this.read(first, signal, this.known(first)?.revision);
      if (signal.aborted) return;
      if ("unchanged" in result) this.confirm(first, result.revision);
      else this.store(first, result.revision, await this.decodeImage(result.png), signal);
      return;
    }
    const items = targets.map(target => ({ frameId: target.file, knownRevision: this.known(target)?.revision }));
    const result = await this.readSheet(items, edge, signal);
    if (signal.aborted) return;
    const sheet = result.sheet ? await this.decodeImage(result.sheet) : undefined;
    try {
      if (signal.aborted) return;
      const count = result.processed ?? targets.length;
      if (!count || count > targets.length) throw new Error("Invalid sheet size");
      const tiles = new Map(result.tiles.map(tile => [tile.frameId, tile]));
      for (const target of targets.slice(0, count)) {
        const tile = tiles.get(target.file);
        if (!tile) { this.failed.add(target.file); continue; }
        if (!tile.crop) { this.confirm(target, tile.revision); continue; }
        const { x, y, width, height } = tile.crop;
        if (!sheet || x + width > sheet.width || y + height > sheet.height || width > edge || height > edge)
          throw new Error("Invalid sheet crop");
        this.store(target, tile.revision, await createImageBitmap(sheet, x, y, width, height), signal);
        if (signal.aborted) return;
      }
      this.queue.unshift(...targets.slice(count));
    } finally { sheet?.close(); }
  }

  private pump() {
    if (this.flight || this.disposed || !this.queue.length) return;
    const edge = this.queue[0]!.edge;
    const limit = this.readSheet && !this.queue[0]!.shrink ? designSheetLimit(edge) : 1;
    let count = 1;
    while (count < limit && this.queue[count]?.edge === edge) count++;
    const targets = this.queue.splice(0, count);
    const controller = new AbortController();
    this.flight = { targets, controller, generation: this.generation };
    void this.load(targets, controller.signal).catch(() => {
      if (controller.signal.aborted) return;
      for (const item of targets) this.failed.add(item.file);
      // Stop the entire sweep on transport failure. Retry belongs to Refresh.
      if (targets.length > 1) this.queue = [];
    }).finally(() => {
      this.flight = undefined;
      if (this.disposed) return;
      this.pump();
      this.changed();
    });
  }
}
