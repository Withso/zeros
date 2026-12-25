import { beforeEach, expect, it, vi } from "vitest";
import type { DesignCaptureHost, DesignMeasureHost } from "../../src/engine/design/capture-service";
import { DESIGN_STATIC_RENDER_SCRIPT, designCaptureRequestSchema } from "@zeros/protocol/design-capture";
import { startElectronDesignCapture } from "../design-capture";

const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const bytes = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(266, 16);
  bytes.writeUInt32BE(2048, 20);
  const partition = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    protocol: { handle: vi.fn() },
    clearStorageData: vi.fn(),
  };
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(),
    capturePage: vi.fn(),
    debugger: { attach: vi.fn(), sendCommand: vi.fn() },
  });
  return {
    bytes,
    partition,
    contents,
    options: vi.fn(),
    destroy: vi.fn(),
    render: undefined as DesignCaptureHost | undefined,
    measure: undefined as DesignMeasureHost | undefined,
  };
});
vi.mock("electron", () => ({
  session: { fromPartition: () => mocks.partition },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  BrowserWindow: class {
    webContents = mocks.contents;
    constructor(options: unknown) {
      mocks.options(options);
    }
    loadURL = vi.fn();
    isDestroyed = () => mocks.destroy.mock.calls.length > 0;
    destroy = () => {
      mocks.destroy();
      this.webContents.emit("destroyed");
    };
  },
}));
vi.mock("../../src/engine/design/capture-service", async (original) => ({
  ...(await original<
    typeof import("../../src/engine/design/capture-service")
  >()),
  startDesignCaptureService: async (...[render, , , , measure]: Parameters<typeof import("../../src/engine/design/capture-service").startDesignCaptureService>) => {
    mocks.render = render;
    mocks.measure = measure;
    return {};
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.contents.removeAllListeners();
  mocks.contents.debugger.sendCommand
    .mockReset()
    .mockResolvedValue({ data: mocks.bytes.toString("base64") });
});

const input = () =>
  designCaptureRequestSchema.parse({
    version: 1,
    html: "<main>Phone</main>",
    revision: "revision",
    width: 266,
    height: 2048,
    layoutViewport: { width: 390, height: 3000 },
  });

it("keeps a bounded hidden window while rendering the complete layout viewport", async () => {
  await startElectronDesignCapture();
  const result = await mocks.render!(input(), new AbortController().signal);
  expect(mocks.options).toHaveBeenCalledWith(
    expect.objectContaining({ show: false, width: 266, height: 2048 }),
  );
  expect(mocks.contents.debugger.sendCommand).toHaveBeenCalledWith(
    "Emulation.setDeviceMetricsOverride",
    {
      width: 390,
      height: 3000,
      deviceScaleFactor: 1,
      mobile: false,
      viewport: { x: 0, y: 0, width: 390, height: 3000, scale: 2048 / 3000 },
    },
  );
  expect(mocks.contents.debugger.sendCommand).toHaveBeenCalledWith(
    "Page.captureScreenshot",
    expect.objectContaining({
      clip: { x: 0, y: 0, width: 390, height: 3000, scale: 2048 / 3000 },
    }),
  );
  expect(mocks.contents.capturePage).not.toHaveBeenCalled();
  expect(result.bytes).toEqual(mocks.bytes);
  expect(mocks.destroy).toHaveBeenCalledOnce();
  expect(mocks.partition.clearStorageData).toHaveBeenCalledOnce();
});

it("tells the engine the renderer its capture replies name", async () => {
  const service = await startElectronDesignCapture();
  const result = await mocks.render!(input(), new AbortController().signal);
  expect(service.renderer).toBe(result.renderer);
  expect(service.renderer).toBe(`electron-${process.versions.electron}/chromium-${process.versions.chrome}`);
});

it("disposes the capture window and rejects late pixels after cancellation", async () => {
  await startElectronDesignCapture();
  const controller = new AbortController();
  mocks.contents.debugger.sendCommand.mockImplementation(async (method) => {
    if (method === "Page.captureScreenshot")
      controller.abort(new Error("Cancelled capture"));
    return { data: mocks.bytes.toString("base64") };
  });
  await expect(mocks.render!(input(), controller.signal)).rejects.toThrow(
    "Cancelled capture",
  );
  expect(mocks.destroy).toHaveBeenCalledOnce();
  expect(mocks.partition.clearStorageData).toHaveBeenCalledOnce();
});

it("stills SMIL timelines, marquees and media before it waits for readiness and captures", async () => {
  await startElectronDesignCapture();
  await mocks.render!(input(), new AbortController().signal);
  const scripts = mocks.contents.executeJavaScript.mock.calls.map(([script]) => script);
  expect(scripts[0]).toBe(DESIGN_STATIC_RENDER_SCRIPT);
  expect(scripts).toHaveLength(2);
  const [first] = mocks.contents.executeJavaScript.mock.invocationCallOrder;
  const capture = mocks.contents.debugger.sendCommand.mock.calls.findIndex(([method]) => method === "Page.captureScreenshot");
  expect(first).toBeLessThan(mocks.contents.debugger.sendCommand.mock.invocationCallOrder[capture]!);
});


it("measures a frame at its own size in a bounded hidden window that ends with the measuring", async () => {
  await startElectronDesignCapture();
  const measurement = { layers: [["root", 0, 0, 390, 3000]] };
  mocks.contents.executeJavaScript.mockResolvedValueOnce(measurement);
  expect(await mocks.measure!({ version: 1, revision: "revision", html: "<main>Phone</main>", width: 390, height: 3000, colorScheme: "dark" }, new AbortController().signal))
    .toEqual(measurement);
  expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({ show: false, width: 266, height: 2048 }));
  expect(mocks.contents.debugger.sendCommand).toHaveBeenCalledWith("Emulation.setDeviceMetricsOverride", expect.objectContaining({ width: 390, height: 3000, deviceScaleFactor: 1 }));
  expect(mocks.contents.debugger.sendCommand).toHaveBeenCalledWith("Emulation.setEmulatedMedia", expect.objectContaining({ features: expect.arrayContaining([{ name: "prefers-color-scheme", value: "dark" }]) }));
  expect(mocks.contents.debugger.sendCommand).not.toHaveBeenCalledWith("Page.captureScreenshot", expect.anything());
  expect(mocks.contents.capturePage).not.toHaveBeenCalled();
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
});

it("pictures one layer of the measured page before its window ends", async () => {
  await startElectronDesignCapture();
  mocks.contents.executeJavaScript.mockResolvedValueOnce({ layers: [["root", 0, 0, 390, 3000], ["card", 20, 2500, 133, 1024]] });
  mocks.contents.debugger.sendCommand.mockImplementation(async (method: string) => {
    expect(mocks.destroy).not.toHaveBeenCalled();
    return method === "Page.captureScreenshot" ? { data: mocks.bytes.toString("base64") } : undefined;
  });
  const { picture } = await mocks.measure!({ version: 1, revision: "revision", html: "<main>Phone</main>", width: 390, height: 3600, colorScheme: "light", picture: { layer: "card", maxSize: 2048 } }, new AbortController().signal);
  expect(picture).toEqual({ data: mocks.bytes.toString("base64"), width: 266, height: 2048, scale: 2 });
  const clip = { x: 20, y: 2500, width: 133, height: 1024, scale: 2 };
  expect(mocks.contents.debugger.sendCommand.mock.calls.slice(-3)).toEqual([
    ["Emulation.setDefaultBackgroundColorOverride", { color: { r: 255, g: 255, b: 255, a: 1 } }],
    ["Emulation.setDeviceMetricsOverride", { width: 390, height: 3600, deviceScaleFactor: 1, mobile: false, viewport: clip }],
    ["Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false, clip }],
  ]);
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
});
