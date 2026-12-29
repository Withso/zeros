import { describe, expect, it, vi } from "vitest";
import { lazyModule } from "../lazy-module";

const settled = () => new Promise((resolve) => setTimeout(resolve));

describe("a lazily loaded module", () => {
  it("imports once for every surface that asks, and tells them all", async () => {
    const importModule = vi.fn(async () => "library");
    const module = lazyModule(importModule);
    const listeners = [vi.fn(), vi.fn()];
    const stop = module.subscribe(listeners[0]);
    module.subscribe(listeners[1]);
    expect(importModule).not.toHaveBeenCalled();
    stop();
    module.load();
    module.load();
    expect(module.current()).toBeNull();
    await settled();
    module.load();
    expect(module.current()).toBe("library");
    expect(importModule).toHaveBeenCalledTimes(1);
    expect(listeners.map((listener) => listener.mock.calls.length)).toEqual([0, 1]);
  });

  it("stays empty after a failed import and tries again when next needed", async () => {
    const importModule = vi.fn(async () => "library").mockRejectedValueOnce(new Error("missing chunk"));
    const module = lazyModule(importModule);
    module.load();
    await settled();
    expect(module.current()).toBeNull();
    module.load();
    await settled();
    expect(module.current()).toBe("library");
    expect(importModule).toHaveBeenCalledTimes(2);
  });
});
