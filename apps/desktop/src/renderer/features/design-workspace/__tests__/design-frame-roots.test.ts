// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ designFrameRuntime: vi.fn(), waitForDesignFrameRuntime: vi.fn() }));
vi.mock("../../../platform/bridge/design-frame-runtime", () => mocks);
vi.mock("../state/design-workspace-cache", () => ({
  designWorkspaceSnapshotCache: {
    peekSnapshot: () => ({ data: { frames: [{ file: "home.html", sourceVersion: "1".repeat(24) }] } }),
    subscribe: () => () => {},
  },
  hasPendingDesignEdits: () => false,
}));

import { readOpenedDesignFrame, useDesignFramesToRead, whileDesignFrameOpen } from "../state/design-frame-roots";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("a frame that opens to be read", () => {
  let opened!: (runtime: unknown) => void;
  beforeEach(() => {
    const runtime = new Promise((resolve) => { opened = resolve; });
    mocks.waitForDesignFrameRuntime.mockReset().mockReturnValue(runtime);
    mocks.designFrameRuntime.mockReset().mockReturnValue(null);
  });

  it("stays open until everybody who reads from it is done", async () => {
    let running: readonly string[] = [];
    const root = createRoot(document.createElement("div"));
    const Canvas = () => { running = useDesignFramesToRead("workspace"); return null; };
    act(() => root.render(createElement(Canvas)));
    let done!: () => void;
    const reads: Promise<unknown>[] = [];
    let first = true;
    act(() => {
      reads.push(readOpenedDesignFrame("workspace", "home.html", () => first, async () => "first"));
      first = false;
      reads.push(readOpenedDesignFrame("workspace", "home.html", () => true, () => new Promise((resolve) => { done = () => resolve("second"); })));
    });
    expect(running).toEqual(["home.html", "home.html"]);
    await act(async () => { opened({}); await reads[0]; });
    expect(await reads[0], "nobody waits for the first any more").toBeNull();
    expect(running).toEqual(["home.html"]);
    await act(async () => { done(); await reads[1]; });
    expect(await reads[1]).toBe("second");
    expect(running).toEqual([]);
    act(() => root.unmount());
  });

  it("says so when the frame doesn't open in time, unless nobody waits any more", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      mocks.waitForDesignFrameRuntime.mockImplementation(async () => { vi.advanceTimersByTime(11_000); return null; });
      await expect(readOpenedDesignFrame("workspace", "home.html", () => true, async () => "read")).rejects.toThrow("in time");
      let current = true;
      mocks.waitForDesignFrameRuntime.mockImplementation(async () => { current = false; return null; });
      await expect(readOpenedDesignFrame("workspace", "home.html", () => current, async () => "read")).resolves.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("runs what needs it open once, closed when it takes too long, and not at all when nobody waits", async () => {
    vi.useFakeTimers();
    try {
      const act = vi.fn(async () => {});
      mocks.waitForDesignFrameRuntime.mockResolvedValue({});
      const read = whileDesignFrameOpen("workspace", "home.html", () => true, act);
      await vi.advanceTimersByTimeAsync(1_500);
      await read;
      expect(act).toHaveBeenCalledTimes(1);
      mocks.waitForDesignFrameRuntime.mockImplementation(async () => { await vi.advanceTimersByTimeAsync(1_000); return null; });
      await whileDesignFrameOpen("workspace", "home.html", () => true, act);
      expect(act).toHaveBeenCalledTimes(2);
      await whileDesignFrameOpen("workspace", "home.html", () => false, act);
      expect(act).toHaveBeenCalledTimes(2);
      mocks.designFrameRuntime.mockReturnValue({});
      mocks.waitForDesignFrameRuntime.mockClear();
      await whileDesignFrameOpen("workspace", "home.html", () => true, act);
      expect(act).toHaveBeenCalledTimes(3);
      expect(mocks.waitForDesignFrameRuntime).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
