import { expect, it, vi } from "vitest";
import { SceneSheetCache, type SceneSheetStorage } from "../design-scene-cache";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAACQd1Pe";
const tile = (frameId: string, n = 0) => ({ frameId, revision: "a".repeat(64), crop: { x: n, y: 0, width: 1, height: 1 } });
const targets = ["a", "b"].map(file => ({ file, edge: 32 as const }));
function storage() {
  const rows = new Map<string, unknown>();
  const store: SceneSheetStorage = {
    read: vi.fn(async key => rows.get(key)),
    save: vi.fn(async (key, value) => { rows.clear(); rows.set(key, structuredClone(value)); }),
  };
  return { rows, store };
}

it("restores only the latest exact owner and page and persists just changed cells", async () => {
  const { store } = storage();
  const cache = new SceneSheetCache("owner/a", store);
  await cache.ready;
  cache.remember(targets, { sheet: png, tiles: [tile("a"), tile("b", 1)] });
  await cache.flush();
  await cache.flush();
  expect(store.save).toHaveBeenCalledOnce();
  const fresh = new SceneSheetCache("owner/a", store);
  await fresh.ready;
  expect(fresh.restore(targets)).toHaveLength(1);
  const other = new SceneSheetCache("owner/b", store);
  await other.ready;
  expect(other.restore(targets)).toEqual([]);
  fresh.remember(targets, { sheet: png, tiles: [{ ...tile("a"), revision: "b".repeat(64) }, { frameId: "b", revision: tile("b").revision }] });
  await fresh.flush();
  const final = new SceneSheetCache("owner/a", store);
  await final.ready;
  expect(final.restore(targets).flatMap(part => part.restore.tiles.map(t => [t.frameId, t.revision]))).toEqual([
    ["b", "a".repeat(64)], ["a", "b".repeat(64)],
  ]);
  final.remember(targets, { tiles: [] });
  expect(final.restore(targets)).toEqual([]);
});

it("ignores malformed data, failed storage and different levels", async () => {
  const { rows, store } = storage();
  rows.set("key", [{ edge: 32, sheet: "unsafe", tiles: [tile("a")] }]);
  const cache = new SceneSheetCache("key", store);
  await cache.ready;
  expect(cache.restore(targets)).toEqual([]);
  cache.remember(targets, { sheet: png, tiles: [tile("a"), tile("b", 1)] });
  expect(cache.restore([{ file: "a", edge: 64 }])).toEqual([]);
  vi.mocked(store.save).mockRejectedValueOnce(new Error("quota"));
  await cache.flush();
  expect(cache.restore(targets)).toHaveLength(1);
});

it("a neighbourhood capture cannot erase a saved overview while storage opens", async () => {
  const { store } = storage();
  const cache = new SceneSheetCache("page", store);
  cache.remember(targets.map(item => ({ ...item, edge: 384 })), { sheet: png, tiles: [tile("a"), tile("b", 1)] });
  await cache.flush();
  expect(store.save).not.toHaveBeenCalled();
});

it("evicts the oldest groups within the sheet limit without losing the most recent cells", () => {
  const cache = new SceneSheetCache();
  const items = Array.from({ length: 65 }, (_, i) => ({ file: "f" + i, edge: 32 as const }));
  for (const item of items) cache.remember([item], { sheet: png, tiles: [tile(item.file)] });
  expect(cache.restore(items)).toHaveLength(64);
  expect(cache.restore(items.slice(0, 1))).toEqual([]);
  expect(cache.restore(items.slice(-1))).toHaveLength(1);
});
