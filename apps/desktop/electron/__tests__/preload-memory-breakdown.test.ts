import fs from "node:fs";
import vm from "node:vm";
import { transformSync } from "esbuild";
import { expect, it, vi } from "vitest";

it("exposes the renderer's native memory to the rendermem line in bytes, numbers only", () => {
  const source = transformSync(fs.readFileSync("apps/desktop/electron/preload.ts", "utf8"), { loader: "ts", format: "cjs" }).code;
  const exposed: Record<string, unknown> = {};
  vm.runInNewContext(source, {
    require: (name: string) => name === "electron"
      ? {
          ipcRenderer: { on: vi.fn(), sendSync: vi.fn(() => false) },
          contextBridge: { exposeInMainWorld: (key: string, value: unknown) => { exposed[key] = value; } },
          webFrame: { getResourceUsage: () => ({ images: { count: 3, size: 4_096, liveSize: 1_024 } }) },
        }
      : { isAppearanceMode: () => false },
    process: {
      argv: [],
      // Electron reports both in kilobytes.
      getHeapStatistics: () => ({ totalHeapSize: 163_840, usedHeapSize: 100_000, mallocedMemory: 512 }),
      getBlinkMemoryInfo: () => ({ allocated: 30_720, total: 40_000 }),
    },
    console: { log: vi.fn() },
    window: { addEventListener: vi.fn() },
  });
  const bridge = exposed.__ZEROS_NATIVE__ as { memoryBreakdown(): unknown };
  expect(bridge.memoryBreakdown()).toEqual({
    jsHeapTotalBytes: 160 * 1024 ** 2,
    v8MallocedBytes: 512 * 1024,
    blinkBytes: 30 * 1024 ** 2,
    imageCacheBytes: 4_096,
  });
});
