import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { lockVisualZoom } from "../visual-zoom-lock";

class Contents extends EventEmitter {
  destroyed = false;
  setVisualZoomLevelLimits = vi.fn(async (_min: number, _max: number) => {});
  isDestroyed() { return this.destroyed; }
}

describe("the main window's visual zoom lock (A11: UNHANDLED 'Render frame was disposed' at launch)", () => {
  it("applies at creation and again after each load, so a frame that was not ready yet still gets the lock", async () => {
    const contents = new Contents();
    lockVisualZoom(contents);
    contents.emit("did-finish-load");
    expect(contents.setVisualZoomLevelLimits.mock.calls).toEqual([[1, 1], [1, 1]]);
  });

  it("never leaves a rejection unhandled when the frame is disposed, and skips a destroyed window", async () => {
    const contents = new Contents(), unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      contents.setVisualZoomLevelLimits.mockRejectedValue(new Error("Render frame was disposed before WebFrameMain could be accessed"));
      lockVisualZoom(contents);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      contents.destroyed = true;
      contents.emit("did-finish-load");
      expect(contents.setVisualZoomLevelLimits).toHaveBeenCalledTimes(1);
    } finally { process.off("unhandledRejection", unhandled); }
  });
});
