import { beforeEach, describe, expect, it, vi } from "vitest";
import { designWorkspaceView, resetDesignWorkspaceUiForTests, useDesignWorkspaceUiStore } from "../state/design-workspace-ui";
import { resetDesignRuntimeStoreForTests, useDesignRuntimeStore } from "../state/design-runtime-store";

const mocks = vi.hoisted(() => ({ edit: vi.fn(), ready: vi.fn(), snapshots: new Map(), selectNodes: vi.fn(), selectFrame: vi.fn(), hold: vi.fn(),
  measured: vi.fn(), layers: undefined as unknown, undoing: undefined as Promise<void> | undefined, pressing: false }));
vi.mock("../state/design-workspace-cache", () => ({
  applyDesignEditCached: mocks.edit,
  settledDesignFrame: mocks.ready,
  designWorkspaceSnapshotCache: { peekSnapshot: (id: string) => ({ data: mocks.snapshots.get(id) }) },
  designHistoryRunning: () => mocks.undoing,
  designSelectsWhatItMade: () => mocks.undoing ? { explicit: false } : {},
  holdDesignHistory: mocks.hold,
  runDesignMeasuredCommand: mocks.measured,
  waitAsDesignCommand: (_: string, earlier: Promise<void>) => earlier,
}));
vi.mock("../state/design-selection", () => ({ selectDesignNodes: mocks.selectNodes, selectDesignFrame: mocks.selectFrame,
  designPressIsLooking: () => mocks.pressing,
  designLayersAfter: async (id: string, undoing: Promise<void>) => {
    await undoing;
    return mocks.layers ?? { view: designWorkspaceView(id), left: false };
  } }));
import { applyDesignNodeAction, captureDesignPendingDeletion, designPendingDeletionCurrent, designPendingDeletionFor, designRepeatedDuplicatePlacement, runDesignLayersCommand } from "../state/design-node-actions";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

const frame = { file: "a.html", sourceVersion: "a".repeat(24), title: "A", x: 0, y: 0, width: 200, height: 100, z: 0, nodeCount: 2, modifiedAt: 1 };
const other = { ...frame, file: "b.html" };
beforeEach(() => {
  vi.resetAllMocks();
  resetDesignWorkspaceUiForTests();
  resetDesignRuntimeStoreForTests();
  mocks.undoing = undefined;
  mocks.layers = undefined;
  mocks.pressing = false;
  mocks.snapshots.clear();
  mocks.snapshots.set("local", { frames: [frame, other] });
  useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "nested");
  mocks.edit.mockResolvedValue({ snapshot: { frames: [frame, other] } });
  mocks.selectNodes.mockResolvedValue(null);
  mocks.selectFrame.mockResolvedValue(undefined);
});

describe("a deletion a person confirms", () => {
  it("deletes exactly the layers it asked about, while their owner and selection stand", async () => {
    const pending = captureDesignPendingDeletion("local")!;
    expect(pending).toMatchObject({ frame: "a.html", selected: JSON.stringify([["a.html", "nested", frame.sourceVersion]]) });
    expect(designPendingDeletionCurrent(pending)).toBe(true);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete", expect: pending });
    expect(mocks.edit).toHaveBeenCalledWith("local", frame, expect.objectContaining({ operations: [expect.objectContaining({ type: "node.delete", nodeId: "nested" })] }), undefined, expect.anything());
  });

  it("deletes nothing once the selection, the frame or its generation changed", async () => {
    const pending = captureDesignPendingDeletion("local")!;
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "other-layer");
    expect(designPendingDeletionCurrent(pending)).toBe(false);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete", expect: pending });
    expect(mocks.edit).not.toHaveBeenCalled();
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "nested");
    const again = captureDesignPendingDeletion("local")!;
    mocks.snapshots.set("local", { frames: [{ ...frame, sourceVersion: "b".repeat(24) }, other] });
    expect(designPendingDeletionCurrent(again)).toBe(false);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete", expect: again });
    expect(mocks.edit).not.toHaveBeenCalled();
  });

  it("belongs to the workspace it was asked in: another workspace's canvas confirms nothing", () => {
    const pending = captureDesignPendingDeletion("local")!;
    expect(designPendingDeletionFor(pending, "local")).toBe(true);
    useDesignWorkspaceUiStore.getState().setSelection("other", "text.html", null);
    expect(designPendingDeletionFor(pending, "other")).toBe(false);
    expect(designPendingDeletionFor(pending, null)).toBe(false);
  });

  it("deletes nothing once the selection moved to another frame or the page changed", async () => {
    const pending = captureDesignPendingDeletion("local")!;
    useDesignWorkspaceUiStore.getState().setSelection("local", other.file, "elsewhere");
    expect(designPendingDeletionCurrent(pending)).toBe(false);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete", expect: pending });
    expect(mocks.edit).not.toHaveBeenCalled();
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "nested");
    const again = captureDesignPendingDeletion("local")!;
    // Another page is another owner, even with the same frame and layer named.
    expect(designPendingDeletionCurrent({ ...again, owner: { ...again.owner, pageId: "another-page" } })).toBe(false);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete", expect: { ...again, owner: { ...again.owner, pageId: "another-page" } } });
    expect(mocks.edit).not.toHaveBeenCalled();
  });
});

describe("canvas node commands", () => {
  describe("a notice while the selected layer is still on screen", () => {
    beforeEach(() => {
      mocks.snapshots.set("local", { frames: [frame], preparation: { descriptions: [{ file: frame.file }], current: [] } });
      mocks.ready.mockResolvedValue(frame);
    });

    it.each(["delete", "duplicate"] as const)("keeps the %s target and leaves a newer selection alone", async action => {
      const done = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action });
      expect(mocks.edit).not.toHaveBeenCalled();
      useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "another");
      await done;
      expect(mocks.edit.mock.calls[0]![2].operations).toEqual([expect.objectContaining({ type: `node.${action}`, nodeId: "nested" })]);
      expect(designWorkspaceView("local").selectedNodeIds).toEqual(["another"]);
      expect(mocks.selectNodes).not.toHaveBeenCalled();
      expect(mocks.selectFrame).not.toHaveBeenCalled();
    });

    it("never deletes a layer with the same name in a different version", async () => {
      mocks.ready.mockResolvedValue({ ...frame, sourceVersion: "b".repeat(24) });
      await expect(applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" })).rejects.toThrow("The frame changed. Try again.");
      expect(mocks.edit).not.toHaveBeenCalled();
    });

    it.each(["page", "workspace"])("drops a Delete after leaving the %s", async change => {
      const controller = new AbortController();
      const done = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete", signal: controller.signal });
      if (change === "page") useDesignWorkspaceUiStore.getState().setActivePage("local", "another-page");
      else controller.abort();
      await done;
      expect(mocks.edit).not.toHaveBeenCalled();
    });

    it("keeps Delete after Duplicate on the copy when both wait for the same check", async () => {
      const copying = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
      const deleting = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
      await Promise.all([copying, deleting]);
      const copy = mocks.edit.mock.calls[0]![2].operations[0].duplicateNodeId;
      expect(mocks.edit.mock.calls[1]![2].operations[0]).toMatchObject({ type: "node.delete", nodeId: copy });
    });
  });

  it.each(["duplicate", "delete"] as const)("%s waits for an undo that still runs and takes the layer it selects", async (action) => {
    let undone = () => {};
    mocks.undoing = new Promise<void>((resolve) => { undone = resolve; });
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "copy");
    const done = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action });
    await Promise.resolve();
    expect(mocks.edit).not.toHaveBeenCalled();
    // The next undo has to come after this command.
    expect(mocks.hold).toHaveBeenCalledWith("local", expect.any(Promise));
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "original");
    undone();
    await done;
    expect(mocks.edit.mock.calls[0]![2].operations[0]).toMatchObject({ nodeId: "original" });
  });

  it("deletes what the undo brought back, not what the person selected after the key", async () => {
    mocks.undoing = Promise.resolve();
    const deleting = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "another");
    mocks.layers = { left: true, view: { ...designWorkspaceView("local"), selectedNodeIds: ["original"] } };
    await deleting;
    expect(mocks.edit.mock.calls[0]![2]().operations).toEqual([expect.objectContaining({ nodeId: "original" })]);
    expect(designWorkspaceView("local").selectedNodeIds).toEqual(["another"]);
    expect(mocks.selectFrame).not.toHaveBeenCalled();
  });

  it("empties the selection as no newer choice when the next undo was asked for already", async () => {
    let undone = () => {};
    mocks.undoing = new Promise<void>((resolve) => { undone = resolve; });
    const { selectionEvent } = designWorkspaceView("local");
    const deleting = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    undone();
    await deleting;
    expect(designWorkspaceView("local")).toMatchObject({ selectedNodeIds: [], selectionEvent });
  });

  describe("a command that measures first", () => {
    const seen: string[][] = [];
    const run = () => runDesignLayersCommand("local", () => true, async (_, layers) => { seen.push([...layers.selectedNodeIds]); return undefined; });
    beforeEach(() => {
      seen.length = 0;
      mocks.measured.mockImplementation(async (_: string, file: unknown, __: unknown, measure: (file: unknown) => Promise<void>) => {
        await Promise.resolve();
        await measure(file);
      });
    });

    it("keeps its layers when another one is selected meanwhile, and leaves that selected", async () => {
      const { done, follows } = run();
      expect(follows()).toBe(true);
      useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "another");
      await done;
      expect(seen).toEqual([["nested"]]);
      expect(follows()).toBe(false);
    });

    it("comes after a Delete that waits itself, so it doesn't group what that takes away", async () => {
      let undone = () => {};
      mocks.undoing = new Promise<void>((resolve) => { undone = resolve; });
      const deleting = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
      const { done } = run();
      undone();
      await Promise.all([deleting, done]);
      expect(mocks.edit).toHaveBeenCalledOnce();
      expect(seen).toEqual([]);
    });

    it("comes after an undo that still runs, with the layers that one selects", async () => {
      let undone = () => {};
      mocks.undoing = new Promise<void>((resolve) => { undone = resolve; });
      const { done, follows } = run();
      expect(mocks.hold).toHaveBeenCalledWith("local", expect.any(Promise));
      expect(mocks.measured).not.toHaveBeenCalled();
      useDesignWorkspaceUiStore.getState().setSelection("local", other.file, "original");
      undone();
      await done;
      expect(mocks.measured.mock.calls[0]![1]).toBe(other);
      expect(seen).toEqual([["original"]]);
      expect(follows()).toBe(true);
    });
  });

  const layer = (oid: string, x: number, y: number, position = "absolute") => ({ oid, sourceVersion: frame.sourceVersion,
    tag: "div", name: oid, text: null, selector: "", visible: true, breadcrumb: [], rect: { x, y, width: 40, height: 20 },
    styles: { position, left: `${x}px`, top: `${y}px` }, layout: { x, y, parentId: "root" } }) as unknown as DesignRuntimeNodeDetails;
  const know = (...details: DesignRuntimeNodeDetails[]) => details.forEach(item =>
    useDesignRuntimeStore.getState().publishNodeDetails("local", "/design", frame.file, item, frame.sourceVersion));

  it("steps a free layer's copy by the move its previous copy made", () => {
    expect(designRepeatedDuplicatePlacement({ x: 10, y: 10 }, layer("copy", 60, 10)))
      .toEqual({ left: "110px", top: "10px", right: "auto", bottom: "auto" });
    expect(designRepeatedDuplicatePlacement({ x: 10, y: 10 }, layer("copy", 10, 10))).toBeNull();
    expect(designRepeatedDuplicatePlacement({ x: 10, y: 10 }, layer("copy", 60, 10, "static"))).toBeNull();
    expect(designRepeatedDuplicatePlacement(null, layer("copy", 60, 10))).toBeNull();
    // A copy stretched between both side insets keeps its width as it steps.
    const stretched = { ...layer("copy", 60, 10), authoredStyleProperties: ["position", "left", "right", "top"] };
    stretched.styles = { ...stretched.styles, right: "100px" };
    expect(designRepeatedDuplicatePlacement({ x: 10, y: 10 }, stretched))
      .toEqual({ left: "110px", right: "50px", top: "10px", bottom: "auto" });
    // A bottom-pinned copy keeps its pin and steps only that edge.
    const pinned = { ...layer("copy", 10, 40), authoredStyleProperties: ["position", "left", "bottom"] };
    pinned.styles = { ...pinned.styles, bottom: "60px" };
    expect(designRepeatedDuplicatePlacement({ x: 10, y: 10 }, pinned))
      .toEqual({ left: "10px", right: "auto", bottom: "30px" });
  });

  it("duplicates in place, then repeats the offset after the copy moved", async () => {
    know(layer("nested", 10, 10));
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    const copyId = mocks.edit.mock.calls[0]![2].operations[0].duplicateNodeId;
    expect(mocks.edit.mock.calls[0]![2].operations).toHaveLength(1);
    know(layer(copyId, 60, 30));
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, copyId);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    const [duplicate, placed] = mocks.edit.mock.calls[1]![2].operations;
    expect(duplicate).toMatchObject({ type: "node.duplicate", nodeId: copyId });
    expect(placed).toMatchObject({ type: "node.set-styles", nodeId: duplicate.duplicateNodeId,
      styles: { left: "110px", top: "50px", right: "auto", bottom: "auto" } });
    // Another layer's duplicate starts over in place.
    know(layer("elsewhere", 0, 0));
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "elsewhere");
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    expect(mocks.edit.mock.calls[2]![2].operations).toHaveLength(1);
  });
  it("keeps repeating from the moved copy after a refused duplicate", async () => {
    know(layer("nested", 10, 10));
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    const copyId = mocks.edit.mock.calls[0]![2].operations[0].duplicateNodeId;
    know(layer(copyId, 60, 10));
    useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, copyId);
    mocks.edit.mockRejectedValueOnce(new Error("conflict"));
    await expect(applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" })).rejects.toThrow("conflict");
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    const [duplicate, placed] = mocks.edit.mock.calls[2]![2].operations;
    expect(duplicate).toMatchObject({ type: "node.duplicate", nodeId: copyId });
    expect(placed).toMatchObject({ type: "node.set-styles", styles: { left: "110px", top: "10px" } });
  });

  it("uses the current semantic frame after a transfer, without a rendered-closure fallback", async () => {
    useDesignWorkspaceUiStore.getState().setSelection("local", other.file, "nested");
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    expect(mocks.edit).toHaveBeenCalledWith("local", other, expect.objectContaining({ operations: [expect.objectContaining({ type: "node.delete", nodeId: "nested" })] }), undefined, expect.anything());
  });

  it("never substitutes the first frame when the selected frame has disappeared", async () => {
    mocks.snapshots.set("local", { frames: [other] });
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    expect(mocks.edit).not.toHaveBeenCalled();
  });

  it("admits repeated duplicate intents while an earlier save is held", async () => {
    let release!: (value: unknown) => void;
    mocks.edit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    const second = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    expect(mocks.edit).toHaveBeenCalledTimes(2);
    await second;
    release({ snapshot: { frames: [frame] } });
    await first;
    expect(mocks.selectNodes).toHaveBeenCalledTimes(1);
    expect(mocks.selectNodes.mock.calls[0]![0].nodeIds).toEqual([mocks.edit.mock.calls[1]![2].operations[0].duplicateNodeId]);
  });

  it("clears a deleted selection immediately and does not submit it again", async () => {
    let release!: (value: unknown) => void;
    mocks.edit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    expect(designWorkspaceView("local").selectedNodeIds).toEqual([]);
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    expect(mocks.edit).toHaveBeenCalledTimes(1);
    release({ snapshot: { frames: [frame] } });
    await first;
  });

  it("selects the copies as no newer choice when an undo was asked for during the save", async () => {
    let release!: (value: unknown) => void;
    mocks.edit.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const copying = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    await vi.waitFor(() => expect(mocks.edit).toHaveBeenCalled());
    mocks.undoing = new Promise(() => {});
    release({ snapshot: { frames: [frame] } });
    await copying;
    mocks.undoing = undefined;
    expect(mocks.selectNodes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ explicit: false }));
  });

  it("counts as no new selection once it is saved, so an undo asked meanwhile selects the layers again", async () => {
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    expect(mocks.selectFrame).toHaveBeenCalledExactlyOnceWith("local", frame, expect.objectContaining({ removed: true, explicit: false }));
  });

  it("says which layers were selected, so an undo selects them though the frame never showed them alone", async () => {
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    expect(mocks.edit.mock.calls[0]![4]).toMatchObject({ selected: [{ frame: frame.file, nodeId: "nested" }] });
  });

  it.each([false, true])("deletes the pending copy unless the user explicitly reselected the original (%s)", async reselected => {
    let release!: (value: unknown) => void;
    mocks.edit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const copying = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    const copyId = mocks.edit.mock.calls[0]![2].operations[0].duplicateNodeId;
    if (reselected) useDesignWorkspaceUiStore.getState().setSelection("local", frame.file, "nested", undefined, { explicit: true });
    await applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" });
    try {
      expect(mocks.edit.mock.calls[1]![2].operations).toEqual([expect.objectContaining({ type: "node.delete", nodeId: reselected ? "nested" : copyId })]);
    } finally {
      release({ snapshot: { frames: [frame] } });
      await copying;
    }
    expect(mocks.selectNodes).not.toHaveBeenCalled();
  });

  it.each(["selection", "press", "owner"])("does not steal a later %s when a duplicate confirms", async change => {
    let release!: (value: unknown) => void;
    mocks.edit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "duplicate" });
    if (change === "selection") useDesignWorkspaceUiStore.getState().setSelection("local", other.file, "other");
    else if (change === "press") mocks.pressing = true;
    else useDesignWorkspaceUiStore.setState(state => ({ byWorkspace: { ...state.byWorkspace,
      local: { ...state.byWorkspace.local!, ownerRevision: (state.byWorkspace.local!.ownerRevision ?? 0) + 2 } } }));
    release({ snapshot: { frames: [frame] } });
    await pending;
    expect(mocks.selectNodes).not.toHaveBeenCalled();
    expect(mocks.selectFrame).not.toHaveBeenCalled();
  });

  it("restores the exact selection after a refused deletion", async () => {
    mocks.edit.mockRejectedValue(new Error("conflict"));
    await expect(applyDesignNodeAction({ workspaceId: "local", folder: "/design", action: "delete" })).rejects.toThrow("conflict");
    expect(mocks.selectNodes).toHaveBeenCalledWith(expect.objectContaining({ frame, nodeIds: ["nested"] }));
  });
});
