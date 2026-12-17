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
  const pics = new DesignScenePictures(read, vi.fn(), sheets, decode);
  try {
    const targets = frames.map(frame => ({ file: frame.file, edge: 32 as const }));
    pics.demand(targets, 0);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    expect(sheets).toHaveBeenCalledTimes(42);
    expect(sprites.every(sprite => vi.mocked(sprite.close).mock.calls.length === 1)).toBe(true);
    expect(targets.every(item => pics.get(item.file))).toBe(true);
    pics.demand(targets, 0);
    expect(sheets).toHaveBeenCalledTimes(42);
    pics.demand(targets, 1);
    await vi.waitFor(() => expect(pics.busy).toBe(false));
    expect(sheets).toHaveBeenCalledTimes(84);
    expect(sprites).toHaveLength(42);
    expect(read).not.toHaveBeenCalled();
  } finally {
    pics.dispose();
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
