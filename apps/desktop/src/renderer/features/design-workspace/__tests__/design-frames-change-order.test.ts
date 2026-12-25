import { beforeEach, describe, expect, it, vi } from "vitest";

const frame = (file: string, x: number) => ({ file, x, y: 0, width: 100, height: 100, z: 0, sourceVersion: file });
const state = vi.hoisted(() => ({ frames: [] as unknown[], undoing: undefined as Promise<void> | undefined, held: undefined as Promise<unknown> | undefined }));
const moves = vi.hoisted(() => vi.fn(async () => ({ frames: [] })));
vi.mock("../state/design-workspace-cache", () => ({
  designWorkspaceSnapshotCache: { peekSnapshot: () => ({ data: { frames: state.frames } }) },
  designHistoryRunning: () => state.undoing,
  holdDesignHistory: (_workspace: string, ready: Promise<unknown>) => { state.held = ready; },
  moveDesignFramesCached: moves,
  applyDesignEditCached: vi.fn(),
}));
vi.mock("../state/design-frame-view", () => ({
  designFrameViews: (snapshot: { frames: unknown[] }) => snapshot.frames, isPreparedDesignFrame: () => true,
}));
vi.mock("../design-workspace-overlays", () => ({
  frameGeometry: ({ x, y, width: w, height: h, z }: ReturnType<typeof frame>) => ({ x, y, w, h, z }), paintDesignFrameGeometryPreview: vi.fn(),
}));
vi.mock("../state/design-frame-roots", () => ({ knownDesignFrameRoot: () => null, readDesignFrameRoots: vi.fn() }));

import { changeDesignFrames } from "../state/design-frames-change";

const files = ["a.html", "b.html"];

describe("a change to several frames", () => {
  beforeEach(() => { moves.mockClear(); state.undoing = state.held = undefined; });

  it("waits for an undo that still runs, and starts where that leaves the frames", async () => {
    state.frames = [frame("a.html", 0), frame("b.html", 400)];
    let through = () => {};
    state.undoing = new Promise((resolve) => { through = resolve; });
    const changing = changeDesignFrames("w", files, { type: "gap", axis: "x", to: 20 });
    let next = false;
    void state.held!.then(() => { next = true; });
    await new Promise((resolve) => setTimeout(resolve));
    expect(moves).not.toHaveBeenCalled();
    expect(next).toBe(false);
    state.frames = [frame("a.html", 1_000), frame("b.html", 2_000)];
    through();
    await changing;
    expect(moves).toHaveBeenCalledTimes(1);
    expect(moves.mock.calls[0]).toEqual(["w", [expect.objectContaining({ frame: "b.html", from: expect.objectContaining({ x: 2_000 }), to: expect.objectContaining({ x: 1_120 }) })]]);
    await state.held;
    expect(next).toBe(true);
  });
});
