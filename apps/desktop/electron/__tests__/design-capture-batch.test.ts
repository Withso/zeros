import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { designBatchCaptureRequestSchema, type DesignBatchCaptureRequest } from "@zeros/protocol/design-capture";

const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const windows: Array<{ destroyed: boolean; loads: string[]; sizes: Array<[number, number]> }> = [];
  const state = {
    windows,
    handler: undefined as ((request: Request) => Response) | undefined,
    // The display renders capture surfaces at twice their CSS size.
    captureScale: 2,
    blankCaptures: 0,
    blankCells: [] as number[],
    repaints: 0,
    failLoad: (_url: string) => false,
    onCapture: () => {},
    /** One-pixel reads and waits for painted frames, in order. */
    painting: [] as string[],
    readPixel: async () => {},
    /** Whether a sheet's frame has anything in its body. */
    filled: (_index: number) => true,
  };
  class Window {
    record = { destroyed: false, loads: [] as string[], sizes: [] as Array<[number, number]> };
    width = 64; height = 64;
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async (script: string) => {
        if (script.includes("requestAnimationFrame")) state.painting.push("frames");
        if (script.includes("childElementCount")) return Array.from({ length: 64 }, (_, index) => state.filled(index));
        return script === "devicePixelRatio" ? 2 : 1;
      }),
      debugger: { attach: vi.fn(), sendCommand: vi.fn(async () => ({})) },
      invalidate: () => { state.repaints++; },
      capturePage: vi.fn(async (rect: { width: number; height: number }) => {
        if (rect.width === 1 && rect.height === 1) { state.painting.push("pixel"); await state.readPixel(); return image(1, 1); }
        state.onCapture();
        const width = this.width * state.captureScale, height = this.height * state.captureScale;
        return image(width, height, state.blankCaptures-- > 0);
      }),
    });
    constructor() { windows.push(this.record); }
    loadURL = vi.fn(async (url: string) => {
      this.record.loads.push(url);
      if (state.failLoad(url)) throw new Error("sheet failed to load");
    });
    setContentSize = (width: number, height: number) => { this.width = width; this.height = height; this.record.sizes.push([width, height]); };
    isDestroyed = () => this.record.destroyed;
    destroy = () => { if (this.record.destroyed) return; this.record.destroyed = true; this.webContents.emit("destroyed"); };
  }
  // A PNG-like image whose crops and resizes keep exact dimensions.
  function image(width: number, height: number, blank = false): {
    getSize(): { width: number; height: number };
    crop(rect: { x: number; width: number; height: number }): ReturnType<typeof image>;
    resize(size: { width: number; height: number }): ReturnType<typeof image>;
    toPNG(): Buffer;
    toBitmap(): Buffer;
  } {
    return {
      getSize: () => ({ width, height }),
      crop: (rect) => image(rect.width, rect.height, blank || rect.x === state.blankCells[0] && state.blankCells.shift() !== undefined),
      resize: (size) => image(size.width, size.height, blank),
      toBitmap: () => Buffer.from([0, 0, 0, 0, blank ? 0 : 200, 0, 0, 0]),
      toPNG: () => {
        const bytes = Buffer.alloc(24);
        Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
        bytes.write("IHDR", 12);
        bytes.writeUInt32BE(width, 16);
        bytes.writeUInt32BE(height, 20);
        return Buffer.concat([bytes, Buffer.from([blank ? 0 : 1])]);
      },
    };
  }
  return { state, Window };
});
vi.mock("electron", () => ({ BrowserWindow: mocks.Window }));
vi.mock("../renderer-process-owners", () => ({ rendererProcessOwners: { track: vi.fn() } }));
const { createElectronDesignBatchCapture } = await import("../design-capture-batch");

const partition = {
  protocol: { handle: (_scheme: string, handler: (request: Request) => Response) => { mocks.state.handler = handler; } },
  clearStorageData: vi.fn(async () => {}),
};
const css = "body{color:red}";
const hash = createHash("sha256").update(css).digest("hex");
const request = (count: number, maxDimension = 128): DesignBatchCaptureRequest => designBatchCaptureRequestSchema.parse({
  version: 1, revision: "batch", colorScheme: "light", stylesheets: { [hash]: css },
  items: Array.from({ length: count }, (_, index) => ({ id: `f${index}`, maxDimension,
    html: `<html><head><link rel="stylesheet" href="zeros-capture://css/${hash}"></head><body>${index}</body></html>`,
    viewport: { width: 1440, height: index % 2 ? 900 : 1400 } })),
});
const pngSize = (bytes: Uint8Array) => { const data = Buffer.from(bytes); return [data.readUInt32BE(16), data.readUInt32BE(20)]; };

beforeEach(() => {
  vi.useFakeTimers();
  mocks.state.windows.length = 0;
  mocks.state.captureScale = 2;
  mocks.state.blankCaptures = 0;
  mocks.state.blankCells = [];
  mocks.state.repaints = 0;
  mocks.state.failLoad = () => false;
  mocks.state.onCapture = () => {};
  mocks.state.painting = [];
  mocks.state.readPixel = async () => {};
  mocks.state.filled = () => true;
});
afterEach(() => { vi.useRealTimers(); });

it("renders every frame at its exact size across a bounded pool and retires idle windows", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 2, idleMs: 10_000 });
  const reply = await host(request(64), new AbortController().signal);
  expect(reply.items).toHaveLength(64);
  for (const [index, item] of reply.items.entries()) {
    expect("bytes" in item).toBe(true);
    // 1440 x 1400 fits 128 x 124; 1440 x 900 fits 128 x 80.
    expect(pngSize((item as { bytes: Uint8Array }).bytes)).toEqual(index % 2 ? [128, 80] : [128, 124]);
  }
  expect(mocks.state.windows.length).toBeLessThanOrEqual(2);
  expect(host.usage()).toEqual({ windows: mocks.state.windows.length, idle: mocks.state.windows.length });
  // A second batch reuses the idle windows instead of starting processes.
  await host(request(8), new AbortController().signal);
  expect(mocks.state.windows.length).toBeLessThanOrEqual(2);
  vi.advanceTimersByTime(10_000);
  expect(mocks.state.windows.every(window => window.destroyed)).toBe(true);
  expect(host.usage()).toEqual({ windows: 0, idle: 0 });
  expect(partition.clearStorageData).toHaveBeenCalled();
});

it("serves only the rendering batch's sheet documents and verified stylesheets", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  let served: number[] = [];
  mocks.state.onCapture = () => {
    const sheet = mocks.state.windows[0]!.loads.at(-1)!;
    served = [mocks.state.handler!(new Request(sheet)).status, mocks.state.handler!(new Request(`zeros-capture://css/${hash}`)).status];
  };
  await host(request(2), new AbortController().signal);
  expect(served).toEqual([200, 200]);
  const sheet = mocks.state.windows[0]!.loads.at(-1)!;
  // Once the batch ends, neither its document nor its stylesheet is served.
  expect(mocks.state.handler!(new Request(sheet)).status).toBe(404);
  expect(mocks.state.handler!(new Request(`zeros-capture://css/${hash}`)).status).toBe(404);
  expect(mocks.state.handler!(new Request("zeros-capture://other/x")).status).toBe(404);
});

it("reports a failed sheet's frames as errors, drops that window, and renders the other sheets", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  let loads = 0;
  mocks.state.failLoad = (url) => url.startsWith("zeros-capture://sheet/") && ++loads === 1;
  const reply = await host(request(64), new AbortController().signal);
  const failed = reply.items.filter(item => "error" in item);
  expect(failed.length).toBe(50);
  expect(failed[0]).toEqual({ id: "f0", error: "sheet failed to load" });
  expect(reply.items.slice(50).every(item => "bytes" in item)).toBe(true);
  expect(mocks.state.windows[0]!.destroyed).toBe(true);
});

it("destroys working capture windows on cancellation and never returns late pixels", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 2 });
  const controller = new AbortController();
  mocks.state.onCapture = () => controller.abort(new Error("batch cancelled"));
  await expect(host(request(64), controller.signal)).rejects.toThrow("batch cancelled");
  expect(mocks.state.windows.every(window => window.destroyed)).toBe(true);
});

it.each([[0, 128], [1, 128], [0, 512], [1, 512]])("rechecks a uniform compositor surface before splitting it (%i blank captures, %i px)", async (blanks, size) => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  const capture = vi.fn();
  mocks.state.blankCaptures = blanks;
  mocks.state.onCapture = capture;
  const reply = await host(request(14, size), new AbortController().signal);
  expect(capture).toHaveBeenCalledTimes(blanks ? 2 : 1);
  expect(mocks.state.repaints).toBe(blanks ? 1 : 0);
  expect(reply.items).toHaveLength(14);
  for (const item of reply.items) expect("bytes" in item && item.bytes.at(-1)).toBe(1);
  host.retire();
});

/** Pages loaded after about:blank, and the last byte of each picture. */
const sheets = () => mocks.state.windows.flatMap(window => window.loads).filter(url => url !== "about:blank").length;
const drawn = (reply: { items: Array<{ bytes: Uint8Array } | { error: string }> }) => reply.items.map(item => "bytes" in item && item.bytes.at(-1));

it("draws frames that stay blank once more, a few in a page of their own", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  mocks.state.blankCaptures = 2;
  const reply = await host(request(6), new AbortController().signal);
  expect(sheets()).toBe(3);
  expect(reply.items.map(item => item.id)).toEqual(["f0", "f1", "f2", "f3", "f4", "f5"]);
  expect(drawn(reply)).toEqual([1, 1, 1, 1, 1, 1]);
  host.retire();
});

it("keeps the picture of a frame that really is one color after one more try", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  mocks.state.blankCaptures = Infinity;
  const reply = await host(request(3), new AbortController().signal);
  expect(sheets()).toBe(2);
  expect(drawn(reply)).toEqual([0, 0, 0]);
  host.retire();
});

it("does not draw a frame with an empty body again", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  mocks.state.blankCaptures = Infinity;
  mocks.state.filled = () => false;
  const reply = await host(request(3), new AbortController().signal);
  expect(sheets()).toBe(1);
  expect(drawn(reply)).toEqual([0, 0, 0]);
  host.retire();
});

it("keeps the first pictures when the page of their own fails", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  mocks.state.blankCaptures = Infinity;
  let loads = 0;
  mocks.state.failLoad = url => url.startsWith("zeros-capture://sheet/") && ++loads === 2;
  const reply = await host(request(3), new AbortController().signal);
  expect(sheets()).toBe(2);
  expect(drawn(reply)).toEqual([0, 0, 0]);
  host.retire();
});

it.each([
  ["answers", async () => {}],
  ["fails", async () => { throw new Error("no frame yet"); }],
  ["never answers", () => new Promise<void>(() => {})],
])("asks a hidden sheet for a pixel beside every wait for its frames, whether that read %s or not", async (_name, readPixel) => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  mocks.state.readPixel = readPixel;
  mocks.state.blankCaptures = 1;
  const reply = await host(request(3), new AbortController().signal);
  // Once for the sheet and once for its repaint.
  expect(mocks.state.painting).toEqual(["pixel", "frames", "pixel", "frames"]);
  expect(reply.items.map(item => "bytes" in item && item.bytes.at(-1))).toEqual([1, 1, 1]);
  host.retire();
});

it("repaints only suspect cells when a sheet has both good and blank pictures", async () => {
  const host = createElectronDesignBatchCapture(partition as never, { windows: 1 });
  // The second cell is blank on the first capture. The first is blank on the second.
  mocks.state.blankCells = [128, 0];
  const reply = await host(request(3), new AbortController().signal);
  expect(mocks.state.repaints).toBe(1);
  expect(reply.items.map(item => "bytes" in item && item.bytes.at(-1))).toEqual([1, 1, 1]);
  host.retire();
});
