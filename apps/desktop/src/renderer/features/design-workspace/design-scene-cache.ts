import { DesignPreviewSheetSchema, type DesignPreviewSheet } from "@zeros/protocol/cloud-design";
import { createIndexedDbRecordStore } from "../../platform/indexeddb-record-store";
import type { SceneTarget } from "./design-scene";

const MAX_SHEETS = 64;
const MAX_BYTES = 4 * 1024 * 1024;
type Part = { edge: number; sheet: string; tiles: DesignPreviewSheet["tiles"] };
type Page = { key: string; parts: Part[] };

export interface SceneSheetStorage {
  read(key: string): Promise<unknown>;
  save(key: string, parts: Part[]): Promise<void>;
}

const database = createIndexedDbRecordStore<Page, { key: string }>({
  factory: typeof indexedDB === "undefined" ? undefined : indexedDB,
  database: "zeros:design-overview:v1", records: "pages", keyPath: "key",
  isEntry: (entry): entry is { key: string } => typeof (entry as Page)?.key === "string",
  record(value, key) {
    const page = value as Page | undefined;
    return page?.key === key && Array.isArray(page.parts) ? page : null;
  },
});

const storage: SceneSheetStorage | undefined = database ? {
  async read(key) { return (await database.read([key]))[0]?.parts; },
  // One atomic slot per desktop profile, including across concurrent windows.
  save(key, parts) { return database.commit({ clear: true, put: [{ record: { key, parts }, entry: { key } }] }); },
} : undefined;

function cost(part: Part) {
  return part.sheet.length + 2 * JSON.stringify(part.tiles).length;
}

/** Only compressed pictures survive hiding. Every restored cell still
 * needs a revision check on the authorized connection before confirmation. */
export class SceneSheetCache {
  private parts: Part[] = [];
  private dirty = false;
  readonly ready?: Promise<void>;
  loading = false;

  constructor(private readonly key?: string, private readonly store = storage) {
    if (!key || !store) return;
    this.loading = true;
    this.ready = store.read(key).then(rows => {
      if (!Array.isArray(rows) || rows.length > MAX_SHEETS || this.dirty) return;
      let bytes = 0;
      const parsed: Part[] = [];
      for (const row of rows) {
        if (row?.edge !== 32 && row?.edge !== 64) return;
        const result = DesignPreviewSheetSchema.safeParse({ sheet: row.sheet, tiles: row.tiles });
        if (!result.success || !result.data.sheet || result.data.tiles.some(t => !t.crop)) return;
        const part = { edge: row.edge, sheet: result.data.sheet, tiles: result.data.tiles };
        if ((bytes += cost(part)) > MAX_BYTES) return;
        parsed.push(part);
      }
      this.retain([...parsed, ...this.parts]);
    }).catch(() => {}).finally(() => { this.loading = false; });
  }

  revision(target: SceneTarget) {
    for (const part of this.parts) {
      if (part.edge !== target.edge) continue;
      const tile = part.tiles.find(candidate => candidate.frameId === target.file);
      if (tile) return tile.revision;
    }
    return undefined;
  }

  restore(targets: SceneTarget[]) {
    const wanted = new Map(targets.map(item => [item.file, item]));
    const batches: { targets: SceneTarget[]; restore: DesignPreviewSheet }[] = [];
    for (const part of this.parts) {
      const tiles = part.tiles.filter(tile => wanted.get(tile.frameId)?.edge === part.edge);
      if (tiles.length) batches.push({
        targets: tiles.map(tile => wanted.get(tile.frameId)!),
        restore: { sheet: part.sheet, tiles },
      });
    }
    return batches;
  }

  remember(targets: SceneTarget[], result: DesignPreviewSheet) {
    const edge = targets[0]!.edge;
    const replaced = new Set(targets.slice(0, result.processed ?? targets.length).map(item => item.file));
    for (const tile of result.tiles) if (!tile.crop) replaced.delete(tile.frameId);
    if (!replaced.size) return;
    // A partial response can replace one crop without resending its neighbours.
    const next: Part[] = [];
    for (const part of this.parts) {
      const tiles = part.edge === edge ? part.tiles.filter(tile => !replaced.has(tile.frameId)) : part.tiles;
      if (edge <= 64 && tiles.length !== part.tiles.length) this.dirty = true;
      if (tiles.length) next.push({ ...part, tiles });
    }
    if (result.sheet) {
      const tiles = result.tiles.filter(tile => tile.crop && replaced.has(tile.frameId));
      if (tiles.length) {
        next.push({ edge, sheet: result.sheet, tiles });
        if (edge <= 64) this.dirty = true;
      }
    }
    this.retain(next);
  }

  private retain(next: Part[]) {
    let bytes = next.reduce((sum, part) => sum + cost(part), 0);
    while (next.length > MAX_SHEETS || bytes > MAX_BYTES) {
      const detail = next.findIndex(part => part.edge > 64);
      bytes -= cost(next.splice(Math.max(0, detail), 1)[0]!);
    }
    this.parts = next;
  }

  async flush() {
    if (!this.dirty || !this.store || !this.key) return;
    this.dirty = false;
    await this.store.save(this.key, this.parts.filter(part => part.edge <= 64)).catch(() => {});
  }
}
