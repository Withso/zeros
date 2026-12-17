import { DesignPictureCache } from "@zeros/design-runtime/preview-cache";
import { DESIGN_MAX_FRAMES_PER_PAGE } from "@zeros/protocol/design-pages";
import { DESIGN_LIMITS, designSheetLimit, type DesignPreviewImage, type DesignSheetTarget, type DesignPreviewSheet } from "@zeros/protocol/cloud-design";
import { designImageDecodedBytes } from "./state/design-image-residency";
import type { SceneTarget } from "./design-scene";

export type ScenePictureReader = (target: SceneTarget, signal: AbortSignal, revision?: string) =>
  Promise<DesignPreviewImage | { unchanged: true; revision: string }>;

export type SceneSheetReader = (items: DesignSheetTarget["items"], edge: DesignSheetTarget["maxDimension"],
  signal: AbortSignal) => Promise<DesignPreviewSheet>;

type Job = SceneTarget & { shrink?: boolean };
type Batch = { targets: Job[]; restore?: DesignPreviewSheet };
type EncodedSheet = { png: string; tiles: DesignPreviewSheet["tiles"] };

/** Only compressed, complete sheets survive hiding. The mounted canvas key
 * includes the owner, boot, checkout, directory, page and canvas revision. */
export class SceneSheetCache extends DesignPictureCache<EncodedSheet> {
  constructor() { super(4 * 1024 * 1024, 64); }
}

function sheetKey(targets: readonly Job[]) {
  return JSON.stringify([targets[0]!.edge, targets.map(item => item.file)]);
}

// Group first, then schedule by viewport priority. Removing warm frames or
// sorting by distance before partitioning can invalidate every sheet on return.
function batches(items: readonly SceneTarget[], missing: ReadonlySet<string>, sheets: boolean): Batch[] {
  const ordered = [...items];
  const dense = sheets && items.length > designSheetLimit(32);
  const rank = new Map(items.map((item, index) => [item.file, index]));
  if (dense) ordered.sort((a, b) => a.edge - b.edge || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const result: (Batch & { priority: number })[] = [];
  for (let start = 0; start < ordered.length;) {
    const edge = ordered[start]!.edge;
    const limit = sheets ? designSheetLimit(edge) : 1;
    let end = start + 1;
    while (end - start < limit && ordered[end]?.edge === edge) end++;
    const group = ordered.slice(start, end);
    const needed = group.filter(item => missing.has(item.file));
    if (needed.length) result.push({
      targets: dense ? group : needed,
      priority: Math.min(...needed.map(item => rank.get(item.file)!)),
    });
    start = end;
  }
  if (dense) result.sort((a, b) => a.priority - b.priority);
  return result;
}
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
  private readonly flights = new Map<Batch, { controller: AbortController; generation: number }>();
  private overlap: "cold" | "ready" | "slow" = "cold";
  private queue: Batch[] = [];
  private cold = true;
  private generation = 0;
  private readonly failed = new Set<string>();
  private disposed = false;

  constructor(private readonly read: ScenePictureReader, private readonly changed: () => void,
    private readonly readSheet?: SceneSheetReader, private readonly decodeImage = decode, private readonly budget = 48 * 1024 * 1024,
    private readonly encoded?: SceneSheetCache) {}

  get(file: string) { return this.pictures.get(file)?.bitmap; }
  error(file: string) { return this.failed.has(file); }
  get busy() { return this.flights.size > 0 || this.queue.length > 0; }

  demand(items: readonly SceneTarget[], generation: number) {
    if (this.disposed) return;
    if (generation !== this.generation) {
      this.overlap = "cold";
      this.failed.clear();
      this.encoded?.clear();
    }
    this.generation = generation;
    const missing = new Set<string>();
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
        missing.add(item.file);
      }
    }
    this.queue = batches(items, missing, !!this.readSheet);
    const warm: Batch[] = [];
    if (this.cold && this.encoded) {
      for (const { targets } of this.queue) {
        const entry = this.encoded.get(sheetKey(targets));
        if (entry) warm.push({ targets, restore: { sheet: entry.png, tiles: entry.tiles } });
      }
    }
    this.cold = false;
    this.queue.unshift(...shrink.map(item => ({ targets: [item] })), ...warm);
    for (const [active, current] of this.flights) {
      const index = this.queue.findIndex(batch => !batch.restore &&
        batch.targets[0]?.shrink === active.targets[0]?.shrink &&
        sheetKey(batch.targets) === sheetKey(active.targets));
      if (current.generation === generation && !current.controller.signal.aborted && index >= 0) this.queue.splice(index, 1);
      else current.controller.abort();
    }
    this.pump();
  }

  pause() {
    this.queue = [];
    for (const flight of this.flights.values()) flight.controller.abort();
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

  private store({ file, edge }: SceneTarget, revision: string | undefined, bitmap: ImageBitmap, signal: AbortSignal, generation = this.generation) {
    if (signal.aborted) { bitmap.close(); return; }
    const bytes = designImageDecodedBytes(bitmap.width, bitmap.height);
    if (!bytes || bytes > this.budget) { bitmap.close(); throw new Error("Picture exceeds display budget"); }
    this.remove(file);
    for (const key of this.pictures.keys()) {
      if (this.bytes + bytes <= this.budget && this.pictures.size < (this.readSheet ? DESIGN_MAX_FRAMES_PER_PAGE : 128)) break;
      this.remove(key);
    }
    this.pictures.set(file, { bitmap, bytes, revision, edge, generation });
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

  private async load({ targets, restore }: Batch, signal: AbortSignal) {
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
    const result = restore ?? await this.readSheet(items, edge, signal);
    if (signal.aborted) return;
    // A mixed reply can supersede one cell while omitting all unchanged pixels.
    if (!restore && (result.sheet || result.tiles.length !== targets.length))
      this.encoded?.delete(sheetKey(targets));
    const sheet = result.sheet ? await this.decodeImage(result.sheet) : undefined;
    try {
      if (signal.aborted) return;
      const count = result.processed ?? targets.length;
      if (!count || count > targets.length) throw new Error("Invalid sheet size");
      const tiles = new Map(result.tiles.map(tile => [tile.frameId, tile]));
      for (const target of targets.slice(0, count)) {
        const current = this.pictures.get(target.file);
        // A warm, higher-resolution frame can share a group with a cold neighbour.
        if (current?.generation === this.generation && current.edge >= edge) continue;
        const tile = tiles.get(target.file);
        if (!tile) { this.failed.add(target.file); continue; }
        if (!tile.crop) { this.confirm(target, tile.revision); continue; }
        const { x, y, width, height } = tile.crop;
        if (!sheet || x + width > sheet.width || y + height > sheet.height || width > edge || height > edge)
          throw new Error("Invalid sheet crop");
        this.store(target, tile.revision, await createImageBitmap(sheet, x, y, width, height), signal, restore ? -1 : this.generation);
        if (signal.aborted) return;
      }
      if (count < targets.length) this.queue.unshift({ targets: targets.slice(count) });
      if (!restore && this.encoded && result.sheet && result.tiles.length === targets.length &&
          result.tiles.every(tile => tile.crop)) {
        this.encoded.put(sheetKey(targets), { png: result.sheet, tiles: result.tiles }, 2 * JSON.stringify(result.tiles).length);
      }
    } finally { sheet?.close(); }
  }

  private pump() {
    if (this.disposed || !this.queue.length || this.flights.size >= 2) return;
    const batch = this.queue[0]!;
    const { targets } = batch;
    const small = (job: Batch) => !job.restore && job.targets.length > 1 && job.targets[0]!.edge <= 64;
    if (this.flights.size && (this.overlap !== "ready" || !small(batch) || ![...this.flights.keys()].every(small))) return;
    this.queue.shift();
    const controller = new AbortController();
    // A queued reply includes the preceding capture. Give that pair more
    // headroom than a single job, still inside the same transport deadline.
    const overlapBudget = DESIGN_LIMITS.timeoutMs * (this.flights.size ? 0.7 : 0.5);
    this.flights.set(batch, { controller, generation: this.generation });
    const started = performance.now();
    void this.load(batch, controller.signal).then(() => {
      if (!controller.signal.aborted && small(batch) && this.overlap !== "slow")
        this.overlap = performance.now() - started < overlapBudget ? "ready" : "slow";
    }).catch(() => {
      if (controller.signal.aborted || batch.restore) return;
      for (const item of targets) this.failed.add(item.file);
      // Stop the entire sweep on transport failure. Retry belongs to Refresh.
      if (targets.length > 1) { this.overlap = "slow"; this.pause(); }
    }).finally(() => {
      this.flights.delete(batch);
      if (this.disposed) return;
      this.pump();
      this.changed();
    });
    if (this.overlap === "ready" && small(batch)) this.pump();
  }
}
