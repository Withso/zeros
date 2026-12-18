import { SceneSheetCache } from "../design-scene-cache";
import { expect, it, vi } from "vitest";
import { DesignScene, scenePoint, SCENE_CAPTURE_LIMIT } from "../design-scene";
import { DesignScenePictures } from "../design-scene-pictures";

const frames = Array.from({ length: 1000 }, (_, n) => ({ file: String(n), title: String(n),
  x: n % 40 * 100, y: Math.floor(n / 40) * 100, z: n, width: 95, height: 95 }));
const view = { panX: 0, panY: 0, zoom: 1 };
const size = { width: 400, height: 250 };
const item = { file: "a", edge: 128 as const };
const bitmap = () => ({ width: 10, height: 10, close: vi.fn() }) as unknown as ImageBitmap;

it("budgets only visible captures and prioritizes selected frames even in a thousand-frame overview", () => {
  const scene = new DesignScene(frames);
  expect(scene.demand(view, size, ["999"], 1)).toHaveLength(12);
  const all = scene.demand({ ...view, zoom: 0.1 }, size, ["999"], 2);
  expect(all).toHaveLength(SCENE_CAPTURE_LIMIT);
  expect(all[0]).toEqual({ file: "999", edge: 64 });
  expect(scene.select({ ...size, x: 0, y: 0 }, ["999"])).toHaveLength(13);
  expect(scene.select({ x: 0, y: 0, width: 4000, height: 2500 }, [])).toHaveLength(32);
});

it("hit tests authored z order in world coordinates including negative positions", () => {
  const scene = new DesignScene([{ ...frames[0]!, x: -10, z: 2 }, { ...frames[1]!, x: -10, z: 1 }]);
  const world = scenePoint({ panX: 100, panY: 10, zoom: 2 }, { x: 86, y: 20 });
  expect(world).toEqual({ x: -7, y: 5 });
  expect(scene.hit(world)?.file).toBe("0");
  expect(scene.hit({ x: 200, y: 200 })).toBeUndefined();
});

it("does no repeat work on camera paints and releases replaced and retired pixels", async () => {
  const first = bitmap(), second = bitmap();
  const read = vi.fn().mockResolvedValueOnce({ png: "x", revision: "a" }).mockResolvedValueOnce({ unchanged: true, revision: "a" })
    .mockResolvedValueOnce({ png: "y", revision: "b" });
  const pics = new DesignScenePictures(read, vi.fn(), undefined, vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second));
  pics.demand([item], 1);
  await vi.waitFor(() => expect(pics.get("a")).toBe(first));
  pics.demand([item], 1);
  expect(read).toHaveBeenCalledTimes(1);
  pics.demand([item], 2);
  await vi.waitFor(() => expect(pics.busy).toBe(false));
  expect(read.mock.calls[1]![2]).toBe("a");
  pics.demand([{ ...item, edge: 384 }], 2);
  expect(pics.get("a")).toBe(first);
  await vi.waitFor(() => expect(pics.get("a")).toBe(second));
  expect(first.close).toHaveBeenCalledOnce();
  pics.dispose();
  expect(second.close).toHaveBeenCalledOnce();
});

it("aborts obsolete work, drops queued work on hide and closes late decoded images", async () => {
  let finish!: (image: ImageBitmap) => void;
  const decode = vi.fn(() => new Promise<ImageBitmap>(resolve => { finish = resolve; }));
  const read = vi.fn().mockResolvedValue({ png: "x", revision: "a" });
  const changed = vi.fn();
  const pics = new DesignScenePictures(read, changed, undefined, decode);
  pics.demand([item, { ...item, file: "other" }], 1);
  await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
  pics.dispose();
  expect(read.mock.calls[0]![1].aborted).toBe(true);
  const late = bitmap();
  finish(late);
  await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
  expect(read).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
});

it("keeps a useful in-flight capture when the priority order changes", async () => {
  const read = vi.fn().mockImplementation((_target, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const pics = new DesignScenePictures(read, vi.fn());
  const next = { ...item, file: "b" };
  pics.demand([item, next], 0);
  pics.demand([next, item], 0);
  expect(read.mock.calls[0]![1].aborted).toBe(false);
  pics.dispose();
});

it("retires least recently viewed pictures within the decoded budget and retries failures only on refresh", async () => {
  const images = [bitmap(), bitmap(), bitmap()];
  const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ png: "x", revision: "a" });
  const pics = new DesignScenePictures(read, vi.fn(), undefined, vi.fn().mockResolvedValueOnce(images[0])
    .mockResolvedValueOnce(images[1]).mockResolvedValueOnce(images[2]), 1600);
  pics.demand([item], 0);
  await vi.waitFor(() => expect(pics.error("a")).toBe(true));
  pics.demand([item], 0);
  expect(read).toHaveBeenCalledTimes(1);
  pics.demand([item, { ...item, file: "b" }], 1);
  await vi.waitFor(() => expect(pics.busy).toBe(false));
  expect(pics.error("a")).toBe(false);
  pics.demand([item, { ...item, file: "c" }], 1);
  await vi.waitFor(() => expect(pics.busy).toBe(false));
  expect(pics.get("a")).toBe(images[0]);
  expect(images[1]!.close).toHaveBeenCalledOnce();
  expect(pics.get("b")).toBeUndefined();
  pics.dispose();
});

it("covers every visible frame at overview scale only when sheets are supported", () => {
  const scene = new DesignScene(frames);
  const all = scene.demand({ ...view, zoom: 0.1 }, size, ["999"], 2, true);
  expect(all).toHaveLength(1000);
  expect(all[0]!.file).toBe("999");
  expect(all.every(item => item.edge === 32)).toBe(true);
  expect(scene.demand(view, size, [], 1, true)).toHaveLength(12);
});

it("keeps only one sheet in flight and never continues after an unavailable host", async () => {
  const read = vi.fn(), sheets = vi.fn().mockRejectedValue(new Error("host offline"));
  const pics = new DesignScenePictures(read, vi.fn(), sheets);
  pics.demand(frames.map(frame => ({ file: frame.file, edge: 64 })), 0);
  await vi.waitFor(() => expect(pics.busy).toBe(false));
  expect(sheets).toHaveBeenCalledOnce();
  expect(sheets.mock.calls[0]![0]).toHaveLength(24);
  expect(read).not.toHaveBeenCalled();
  expect(pics.error("0")).toBe(true);
  pics.dispose();
});

it("splits and releases dense sheets, keeps all 1,000 decoded miniatures warm and verifies the same revisions", async () => {
  const sprites: ImageBitmap[] = [];
  const read = vi.fn();
  const sheets = vi.fn(async (items: { frameId: string; knownRevision?: string }[]) => ({
    sheet: items.every(item => item.knownRevision) ? undefined : "sheet",
    tiles: items.map(({ frameId, knownRevision }, i) => ({
      frameId, revision: frameId,
      crop: knownRevision ? undefined : { x: 32 * i, y: 0, width: 32, height: 32 },
    })),
  }));
  const decode = async () => {
    const image = { ...bitmap(), width: 768, height: 32 };
    sprites.push(image);
    return image;
  };
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ ...bitmap(), width: 32, height: 32 })));
  const encoded = new SceneSheetCache();
  const pics = new DesignScenePictures(read, vi.fn(), sheets, decode, undefined, encoded);
  const reopened = new DesignScenePictures(read, vi.fn(), sheets, decode, undefined, encoded);
  try {
    const targets = frames.map(frame => ({ file: frame.file, edge: 32 as const }));
    pics.demand(targets, 0);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    expect(sheets).toHaveBeenCalledTimes(42);
    expect(sprites.every(sprite => vi.mocked(sprite.close).mock.calls.length === 1)).toBe(true);
    expect(targets.every(item => pics.get(item.file))).toBe(true);
    pics.demand(targets, 0);
    expect(sheets).toHaveBeenCalledTimes(42);
    pics.dispose();
    reopened.demand(targets, 0);
    reopened.demand(targets, 0);
    await vi.waitFor(() => expect(reopened.busy).toBe(false));
    expect(sheets).toHaveBeenCalledTimes(84);
    expect(sheets.mock.calls.slice(42).every(([items]) => items.every(item => item.knownRevision === item.frameId))).toBe(true);
    reopened.demand(targets, 1);
    await vi.waitFor(() => expect(reopened.busy).toBe(false));
    expect(sheets).toHaveBeenCalledTimes(126);
    expect(sprites).toHaveLength(84);
    expect(read).not.toHaveBeenCalled();
  } finally {
    pics.dispose();
    reopened.dispose();
    vi.unstubAllGlobals();
  }
});

it("resumes after a partial sheet and isolates a missing frame", async () => {
  const read = vi.fn();
  const sheets = vi.fn().mockResolvedValueOnce({ processed: 2, tiles: [] }).mockResolvedValueOnce({ tiles: [] });
  const pics = new DesignScenePictures(read, vi.fn(), sheets);
  pics.demand(frames.slice(0, 5).map(frame => ({ file: frame.file, edge: 64 })), 0);
  await vi.waitFor(() => expect(pics.busy).toBe(false));
  expect(sheets.mock.calls[1]![0].map((item: { frameId: string }) => item.frameId)).toEqual(["2", "3", "4"]);
  expect(pics.error("0")).toBe(true);
  pics.dispose();
});

it("ignores an entire late sheet on camera movement or teardown", async () => {
  let finish!: (value: { tiles: []; sheet: string }) => void;
  const sheets = vi.fn(() => new Promise<{ tiles: []; sheet: string }>(resolve => { finish = resolve; }));
  const decode = vi.fn();
  const pics = new DesignScenePictures(vi.fn(), vi.fn(), sheets, decode);
  pics.demand(frames.map(frame => ({ file: frame.file, edge: 64 })), 0);
  pics.pause();
  finish({ tiles: [], sheet: "expired" });
  await vi.waitFor(() => expect(pics.busy).toBe(false));
  expect(decode).not.toHaveBeenCalled();
  expect(sheets).toHaveBeenCalledOnce();
  pics.dispose();
});

it("shrinks previously zoomed pictures locally before they can evict overview frames", async () => {
  const large = { ...bitmap(), width: 64, height: 64 };
  const decode = vi.fn().mockResolvedValueOnce(large).mockResolvedValue({ ...bitmap(), width: 64, height: 32 });
  const read = vi.fn().mockResolvedValue({ png: "large", revision: "large" });
  const sheet = vi.fn().mockResolvedValue({ sheet: "png", tiles: ["b", "c"].map((frameId, index) => ({
    frameId, revision: frameId, crop: { x: index * 32, y: 0, width: 32, height: 32 },
  })) });
  const crop = vi.fn(async () => ({ ...bitmap(), width: 32, height: 32 }));
  vi.stubGlobal("createImageBitmap", crop);
  const pics = new DesignScenePictures(read, vi.fn(), sheet, decode, 64 * 64 * 8);
  try {
    pics.demand([{ file: "a", edge: 64 }], 0);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    const overview = ["a", "b", "c"].map(file => ({ file, edge: 32 as const }));
    pics.demand(overview, 0);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    expect(overview.map(item => pics.get(item.file)?.width)).toEqual([32, 32, 32]);
    expect(large.close).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(sheet).toHaveBeenCalledOnce();
  } finally {
    pics.dispose();
    vi.unstubAllGlobals();
  }
});

it("keeps overview sheet membership stable across prior zoom, selection changes and reopen", async () => {
  const targets = frames.map(frame => ({ file: frame.file, edge: 32 as const }));
  const sheetKeys: string[] = [];
  const read = vi.fn().mockResolvedValue({ png: "detail", revision: "detail" });
  const sheets = vi.fn(async (items: { frameId: string }[]) => {
    sheetKeys.push(JSON.stringify(items.map(i => i.frameId).sort()));
    return { sheet: "png", tiles: items.map(({ frameId }) => ({
      frameId, revision: frameId, crop: { x: 0, y: 0, width: 10, height: 10 },
    })) };
  });
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  const make = () => new DesignScenePictures(read, vi.fn(), sheets, async () => bitmap());
  const original = make(), reopened = make();
  try {
    original.demand([{ file: "999", edge: 1280 }], 0);
    await vi.waitFor(() => expect(original.busy).toBe(false));
    original.demand(targets, 0);
    await vi.waitFor(() => expect(original.busy).toBe(false));
    const first = sheetKeys.splice(0).sort();
    reopened.demand([...targets].reverse(), 0);
    await vi.waitFor(() => expect(reopened.busy).toBe(false));
    expect(sheetKeys).toHaveLength(42);
    expect(sheetKeys.sort()).toEqual(first);
  } finally {
    original.dispose();
    reopened.dispose();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("restores sheets before VM verification, including repeated demand during decode (%s)", async repeat => {
  const targets = ["a", "b"].map(file => ({ file, edge: 32 as const }));
  const result = { sheet: "first", tiles: targets.map(({file}) => ({
    frameId: file, revision: file, crop: { x: 0, y: 0, width: 10, height: 10 },
  })) };
  let finish!: (v: unknown) => void;
  const sheets = vi.fn().mockResolvedValueOnce(result).mockImplementationOnce(() =>
    new Promise(resolve => { finish = resolve; }));
  const encoded = new SceneSheetCache();
  const make = () => new DesignScenePictures(vi.fn(), vi.fn(), sheets, async () => bitmap(), undefined, encoded);
  const first = make(), second = make();
  const crop = vi.fn(async () => bitmap());
  vi.stubGlobal("createImageBitmap", crop);
  try {
    first.demand(targets, 0);
    await vi.waitFor(() => expect(first.busy).toBe(false));
    const before = first.get("a")!;
    first.dispose();
    expect(before.close).toHaveBeenCalledOnce();
    second.demand(targets, 0);
    if (repeat) second.demand(targets, 0);
    await vi.waitFor(() => expect(sheets).toHaveBeenCalledTimes(2));
    const warm = second.get("a")!;
    expect(warm).toBeDefined();
    expect(warm).not.toBe(before);
    expect(sheets.mock.calls[1]![0]).toEqual([{ frameId: "a", knownRevision: "a" }, { frameId: "b", knownRevision: "b" }]);
    finish({ sheet: "changed", tiles: [{ ...result.tiles[0], revision: "new" }, { frameId: "b", revision: "b" }] });
    await vi.waitFor(() => expect(second.busy).toBe(false));
    expect(warm.close).toHaveBeenCalledOnce();
    expect(crop).toHaveBeenCalledTimes(5);
    // The complete original sheet contains superseded pixels for a.
    second.dispose();
    sheets.mockResolvedValueOnce(result);
    const third = make();
    try {
      third.demand(targets, 0);
      await vi.waitFor(() => expect(third.busy).toBe(false));
      expect(sheets.mock.calls[2]![0].map((item: { knownRevision: string }) => item.knownRevision)).toEqual(["new", "b"]);
    } finally { third.dispose(); }
  } finally {
    first.dispose();
    second.dispose();
    vi.unstubAllGlobals();
  }
});

it("overlaps at most two overview sheets after the first success, and aborts both on movement", async () => {
  const pending: AbortSignal[] = [];
  const reader = vi.fn().mockResolvedValueOnce({tiles: []}).mockImplementation((_items, _edge, signal: AbortSignal) => {
    pending.push(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const pictures = new DesignScenePictures(vi.fn(), vi.fn(), reader);
  pictures.demand(frames.map(frame => ({ file: frame.file, edge: 32 })), 0);
  await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
  const count = pending.length;
  pictures.pause();
  expect(pending.every(signal => signal.aborted)).toBe(true);
  await vi.waitFor(() => expect(pictures.busy).toBe(false));
  expect(count).toBe(2);
  expect(reader).toHaveBeenCalledTimes(3);
  pictures.dispose();
});

it("stays serial when one sheet alone consumes most of the response deadline", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const read = vi.fn().mockImplementationOnce(async () => { now += 9_000; return { tiles: [] }; })
    .mockImplementation((_items, _edge, signal: AbortSignal) => new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason))));
  const pictures = new DesignScenePictures(vi.fn(), vi.fn(), read);
  try {
    pictures.demand(frames.map(frame => ({ file: frame.file, edge: 32 })), 0);
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    pictures.dispose();
    clock.mockRestore();
  }
});

it("accounts for queue time on a sheet sent while its neighbour was still painting", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const replies: (() => void)[] = [];
  const read = vi.fn((_items, _edge, signal: AbortSignal) => new Promise<{tiles: []}>((resolve, reject) => {
    replies.push(() => resolve({ tiles: [] }));
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  const pictures = new DesignScenePictures(vi.fn(), vi.fn(), read);
  try {
    pictures.demand(frames.map(frame => ({ file: frame.file, edge: 32 })), 0);
    now = 3_000;
    replies[0]!();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    now += 4_000;
    replies[1]!();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    now += 2_500;
    replies[2]!();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(5));
  } finally {
    pictures.dispose();
    clock.mockRestore();
  }
});

it("preserves verified overview sheets across refresh and restores them on a later Fit All", async () => {
  const targets = ["a", "b"].map(file => ({ file, edge: 32 as const }));
  const sheets = vi.fn(async (items: { frameId: string; knownRevision?: string }[]) => ({
    sheet: items.every(item => item.knownRevision) ? undefined : "sheet",
    tiles: items.map(({frameId, knownRevision}) => ({frameId, revision: frameId,
      crop: knownRevision ? undefined : { x: 0, y: 0, width: 10, height: 10 }})),
  }));
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  const cache = new SceneSheetCache();
  const make = () => new DesignScenePictures(vi.fn(async () => ({ png: "test", revision: "x" })), vi.fn(), sheets, async () => bitmap(), undefined, cache);
  const first = make(), second = make();
  try {
    for (const generation of [0, 1]) {
      first.demand(targets, generation);
      await vi.waitFor(() => expect(first.busy).toBe(false));
    }
    first.dispose();
    second.demand([{ file: "x", edge: 128 }], 0);
    await vi.waitFor(() => expect(second.busy).toBe(false));
    second.demand(targets, 0);
    await vi.waitFor(() => expect(second.busy).toBe(false));
    expect(sheets.mock.calls.at(-1)![0].map(item => item.knownRevision)).toEqual(["a", "b"]);
  } finally { first.dispose(); second.dispose(); vi.unstubAllGlobals(); }
});

it("fences a pending profile read on hide and verifies a restored crop even after regrouping", async () => {
  const targets = ["a", "b"].map(file => ({ file, edge: 32 as const }));
  const revision = "a".repeat(64);
  const tile = (frameId: string) => ({ frameId, revision, crop: { x: 0, y: 0, width: 1, height: 1 } });
  let resolve!: (rows: unknown) => void;
  const read = new Promise<unknown>(done => { resolve = done; });
  const cache = new SceneSheetCache("owner", { read: () => read, save: vi.fn(async () => {}) });
  const sheets = vi.fn().mockResolvedValue({ sheet: "new", tiles: [{ frameId: "a", revision }, tile("b")] });
  const draw = vi.fn();
  const make = () => new DesignScenePictures(vi.fn(), draw, sheets, async () => bitmap(), undefined, cache);
  const hidden = make(), active = make();
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  try {
    hidden.demand(targets, 0);
    hidden.dispose();
    active.demand(targets, 0);
    expect(active.busy).toBe(true);
    expect(sheets).not.toHaveBeenCalled();
    resolve([{ edge: 32, sheet: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAACQd1Pe", tiles: [tile("a")] }]);
    await vi.waitFor(() => expect(active.busy).toBe(false));
    expect(hidden.get("a")).toBeUndefined();
    expect(sheets).toHaveBeenCalledOnce();
    expect(sheets.mock.calls[0]![0]).toEqual([{ frameId: "a", knownRevision: revision }, { frameId: "b", knownRevision: undefined }]);
    expect(targets.every(target => active.get(target.file))).toBe(true);
  } finally { active.dispose(); vi.unstubAllGlobals(); }
});

it("sends the cached overview revision for a newly visible group with a sharper resident neighbour", async () => {
  const targets = frames.slice(0, 30).map(frame => ({ file: frame.file, edge: 32 as const }));
  const cache = new SceneSheetCache();
  cache.remember(targets.slice(0, 1), { sheet: "sheet", tiles: [
    { frameId: "0", revision: "mini", crop: { x: 0, y: 0, width: 5, height: 5 } },
  ] });
  const sheets = vi.fn().mockResolvedValue({ tiles: [] });
  const read = vi.fn().mockResolvedValue({ png: "detail", revision: "large" });
  const pictures = new DesignScenePictures(read, vi.fn(), sheets, async () => bitmap(), undefined, cache);
  try {
    pictures.demand([{ file: "0", edge: 384 }], 0);
    await vi.waitFor(() => expect(pictures.busy).toBe(false));
    const detail = pictures.get("0");
    pictures.demand(targets, 0);
    await vi.waitFor(() => expect(pictures.busy).toBe(false));
    expect(sheets.mock.calls[0]![0][0]).toEqual({ frameId: "0", knownRevision: "mini" });
    expect(pictures.get("0")).toBe(detail);
  } finally { pictures.dispose(); }
});

it("replaces a cached cell after a single-picture read without dropping its former neighbour", async () => {
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  const targets = ["a", "b"].map(file => ({ file, edge: 32 as const }));
  const cache = new SceneSheetCache();
  cache.remember(targets, { sheet: "old", tiles: targets.map(({ file }) =>
    ({ frameId: file, revision: "old", crop: { x: 0, y: 0, width: 10, height: 10 } })) });
  const pictures = new DesignScenePictures(async () => ({ png: "new", revision: "new" }),
    vi.fn(), vi.fn(), async () => bitmap(), undefined, cache);
  try {
    pictures.demand(targets.slice(0, 1), 0);
    await vi.waitFor(() => expect(pictures.busy).toBe(false));
    expect(targets.map(target => cache.revision(target))).toEqual(["new", "old"]);
  } finally { pictures.dispose(); vi.unstubAllGlobals(); }
});

it("opens the small viewport before sharpening its visible frames, then warms one nearby sheet without decoding it", async () => {
  const items = ["a", "b", "c"].map(file => ({ file, edge: 384 as const }));
  const nearby = ["d", "e"].map(file => ({ file, edge: 32 as const }));
  const calls: string[][] = [];
  const read = vi.fn(async ({ file }) => { calls.push([file]); return { png: "lead", revision: file }; });
  const sheets = vi.fn(async (targets: { frameId: string }[]) => {
    calls.push(targets.map(item => item.frameId));
    return { sheet: "rest", tiles: targets.map(({frameId}) => ({ frameId, revision: frameId,
      crop: { x: 0, y: 0, width: 10, height: 10 } })) };
  });
  const cache = new SceneSheetCache();
  const pics = new DesignScenePictures(read, vi.fn(), sheets, async () => bitmap(), undefined, cache);
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  try {
    pics.demand(items, 0, { opening: true, nearby });
    await vi.waitFor(() => expect(calls).toEqual([["a", "b", "c"], ["a", "b", "c"], ["d", "e"]]));
    expect(pics.get("d")).toBeUndefined();
    expect(cache.revision(nearby[0]!)).toBe("d");
    pics.demand(items, 0, { opening: false, nearby });
    expect(calls).toHaveLength(3);
  } finally { pics.dispose(); vi.unstubAllGlobals(); }
});

it("shows the nearby miniature before detail arrives and drops speculative work on camera motion", async () => {
  const cache = new SceneSheetCache();
  const targets = ["a", "b"].map(file => ({file, edge: 32 as const}));
  cache.remember(targets, { sheet: "tiny", tiles: targets.map(({ file }) =>
    ({frameId: file, revision: "low", crop: {x: 0, y: 0, width: 10, height: 10}})) });
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  let finish!: (value: { png: string; revision: string }) => void;
  const detail = vi.fn(() => new Promise<{ png: string; revision: string }>(resolve => { finish = resolve; }));
  const sheet = vi.fn().mockImplementation(() => new Promise(() => {}));
  const pics = new DesignScenePictures(detail, vi.fn(), sheet, async () => bitmap(), undefined, cache);
  try {
    pics.demand([{ file: "a", edge: 384 }], 0, { opening: true, nearby: [{file: "c", edge: 32}] });
    await vi.waitFor(() => expect(detail).toHaveBeenCalledOnce());
    expect(pics.get("a")).toBeDefined();
    expect(sheet).not.toHaveBeenCalled();
    finish({ png: "high", revision: "hd" });
    await vi.waitFor(() => expect(sheet).toHaveBeenCalledOnce());
    expect(pics.busy).toBe(false);
    pics.pause();
    expect(sheet.mock.calls[0]![2].aborted).toBe(true);
  } finally { pics.dispose(); vi.unstubAllGlobals(); }
});

it.each([1, 2, 9, 10])("bounds the first thumbnail request for %i visible frames", count => {
  const items = frames.slice(0, count).map(({file}) => ({ file, edge: 384 as const }));
  const read = vi.fn().mockImplementation(() => new Promise(() => {}));
  const sheets = vi.fn().mockImplementation(() => new Promise(() => {}));
  const pics = new DesignScenePictures(read, vi.fn(), sheets);
  try {
    pics.demand(items, 0, { opening: true, nearby: [] });
    if (count === 1) expect(read.mock.calls[0]![0].edge).toBe(128);
    else {
      expect(sheets.mock.calls[0]![0]).toHaveLength(count < 10 ? count : 6);
      expect(sheets.mock.calls[0]![1]).toBe(count < 10 ? 128 : 384);
    }
  } finally { pics.dispose(); }
});

it("checks saved miniatures instead of recapturing detail neighbours when the overview refreshes", async () => {
  const targets = frames.slice(0, 30).map(frame => ({ file: frame.file, edge: 32 as const }));
  const cache = new SceneSheetCache();
  const sheets = vi.fn(async (items: {frameId: string; knownRevision?: string}[]) => ({
    sheet: items.some(item => !item.knownRevision) ? "small" : undefined,
    tiles: items.map(({ frameId, knownRevision }) => ({frameId, revision: "low" + frameId,
      crop: knownRevision ? undefined : { x: 0, y: 0, width: 10, height: 10 }})),
  }));
  const read = vi.fn(async () => ({ png: "detail", revision: "large" }));
  const pics = new DesignScenePictures(read, vi.fn(), sheets, async () => bitmap(), undefined, cache);
  vi.stubGlobal("createImageBitmap", async () => bitmap());
  try {
    pics.demand([{file: "0", edge: 384}], 0);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    pics.demand(targets, 0);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    sheets.mockClear();
    pics.demand(targets, 1);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    const checked = sheets.mock.calls.flatMap(([keys]) => keys);
    expect(checked).toHaveLength(30);
    expect(checked.every(t => t.knownRevision === "low" + t.frameId)).toBe(true);
  } finally { pics.dispose(); vi.unstubAllGlobals(); }
});
