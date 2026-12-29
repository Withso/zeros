import {
  DESIGN_RUNTIME_TREE_DEPTH_LIMIT,
  DESIGN_SELECTION_NODE_LIMIT,
  type DesignRuntimeNodeDetails,
  type DesignRuntimeTreeNode,
} from "@zeros/protocol/design-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  designSetSelection: vi.fn(async () => {}),
  designSetScreenshot: vi.fn(async () => {}),
  designSetRuntimeAudit: vi.fn(async () => {}),
  designProvenance: vi.fn(),
  designFrameRuntime: vi.fn(),
  selectionLimit: vi.fn(),
}));

vi.mock("../../../shared/ui/primitives/elements/toast", () => ({ toast: { info: mocks.selectionLimit } }));

vi.mock("../../../platform/git", () => ({
  designSetSelection: mocks.designSetSelection,
  designSetScreenshot: mocks.designSetScreenshot,
  designSetRuntimeAudit: mocks.designSetRuntimeAudit,
  designProvenance: mocks.designProvenance,
}));

vi.mock("../../../platform/bridge/design-frame-runtime", () => ({
  designFrameRuntime: mocks.designFrameRuntime,
}));

import {
  captureDesignRuntimeScreenshot,
  previewDesignNodeGeometry,
  clearDesignNodeStylePreviewTransient,
  hoverDesignNode,
  inspectDesignNodesInRect,
  inspectDesignNodeStyleProvenance,
  reconcileDesignRuntimeSnapshot,
  previewDesignNodeStylesTransient,
  previewDesignNodeTextTransient,
  clearDesignNodeTextPreviewTransient,
  resetDesignSelectionWorkflowsForTests,
  beginDesignHistorySelection,
  designHistorySelectionShown,
  designLayersAfter,
  settleDesignHistorySelection,
  rememberDesignEditSelection,
  selectDesignFrame,
  setDesignSelectionSnapshotReader,
  selectDesignNode,
  selectDesignNodes,
  selectDesignNodesInRect,
  selectDesignTargets,
  selectDesignTargetsInRect,
  clearDesignCanvasSelection,
  selectDesignNodeAtLocation,
  designPressIsLooking,
  selectDesignFrameBodyAtLocation,
  setDesignNodeVisibility,
  toggleDesignNodeSelection,
} from "../state/design-selection";
import {
  designRuntimeFrameState,
  resetDesignRuntimeStoreForTests,
  useDesignRuntimeStore,
} from "../state/design-runtime-store";
import {
  designLivePreviewValue,
  resetDesignLivePreviewForTests,
} from "../state/design-live-preview";
import {
  bindDesignWorkspacePages,
  captureDesignPageOwner,
  designWorkspaceView,
  resetDesignWorkspaceUiForTests,
  useDesignWorkspaceUiStore,
} from "../state/design-workspace-ui";
import {
  designFrameDisclosure,
  resetDesignLayerDisclosureForTests,
  settleDesignLayerReveal,
  toggleDesignFrameTreeExpanded,
  toggleDesignLayerExpanded,
  useDesignLayerDisclosureStore,
} from "../state/design-layer-disclosure";
import { designBackgroundWork } from "../state/design-background-work";

function details(
  oid: string,
  sourceVersion = "111111111111111111111111",
): DesignRuntimeNodeDetails {
  return {
    sourceVersion,
    oid,
    tag: "h1",
    name: oid,
    text: oid,
    selector: `[data-oid="${oid}"]`,
    visible: true,
    breadcrumb: [`h1 · ${oid}`],
    rect: { x: 0, y: 0, width: 100, height: 40 },
    styles: { fontSize: "32px" },
  };
}

const FRAME = {
  file: "home.html",
  title: "Home",
  width: 1440,
  height: 900,
  x: 0,
  y: 0,
  z: 0,
  nodeCount: 4,
  modifiedAt: 1,
  sourceVersion: "111111111111111111111111",
  source: "",
  srcDoc: "",
  tree: [],
};

describe("design selection workflows", () => {
  beforeEach(() => {
    resetDesignSelectionWorkflowsForTests();
    resetDesignRuntimeStoreForTests();
    resetDesignLivePreviewForTests();
    resetDesignWorkspaceUiForTests();
    resetDesignLayerDisclosureForTests();
    mocks.designFrameRuntime.mockReset();
    vi.clearAllMocks();
  });

  it("publishes repeated explicit selection events but not resting frame refreshes", async () => {
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    const first = designWorkspaceView("workspace-a").selectionEvent;
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    expect(designWorkspaceView("workspace-a").selectionEvent).toBeGreaterThan(first!);
    const second = designWorkspaceView("workspace-a").selectionEvent;
    await selectDesignFrame("workspace-a", FRAME, { selected: true, explicit: false });
    expect(designWorkspaceView("workspace-a").selectionEvent).toBe(second);
  });

  it("keeps explicit frame and node references across additive clicks", async () => {
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    const other = { ...FRAME, file: "other.html" };
    await toggleDesignNodeSelection({ workspaceId: "workspace-a", folder: "/design", frame: other, nodeId: "nested", details: details("nested") });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: "other.html", nodeId: "nested" }, { frame: FRAME.file }]);
    await selectDesignFrame("workspace-a", FRAME, { selected: true, additive: true });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: "other.html", nodeId: "nested" }]);
  });

  it("reveals the remaining cold frame when an additive selection is toggled off", async () => {
    const description = (file: string) => ({ file, title: file, width: 100, height: 100, x: 0, y: 0, z: 0, preparation: "unprepared" as const });
    const first = description("first.html");
    const second = description("second.html");
    const snapshot = { frames: [], preparation: { revision: "catalog", epoch: 1,
      descriptions: [first, second], current: [], errors: {} } } as unknown as import("../../../platform/git").DesignWorkspaceSnapshotWire;
    setDesignSelectionSnapshotReader(() => snapshot);
    try {
      await selectDesignFrame("workspace-a", first, { selected: true });
      await selectDesignFrame("workspace-a", second, { selected: true, additive: true });
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: second.file }, { frame: first.file }]);
      await selectDesignFrame("workspace-a", second, { selected: true, additive: true });
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: first.file }]);
      expect(useDesignLayerDisclosureStore.getState().revealByWorkspace["workspace-a"]?.frame).toBe(first.file);
      expect(mocks.designFrameRuntime).not.toHaveBeenCalled();
      expect(mocks.designSetSelection).toHaveBeenLastCalledWith("workspace-a", null, expect.any(Number));
    } finally {
      setDesignSelectionSnapshotReader(() => undefined);
    }
  });

  it("selects every intersecting scene frame from an outer marquee", async () => {
    const other = { ...FRAME, file: "other.html", x: 1600 };
    await selectDesignTargetsInRect({ workspaceId: "workspace-a", folder: "/design", frames: [FRAME, other], rect: { x: -1, y: -1, width: 3200, height: 1000 } });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: "home.html" }, { frame: "other.html" }]);
    expect(mocks.designFrameRuntime).not.toHaveBeenCalled();
  });

  it.each(["targets", "marquee", "clear"])("rejects a foreign workspace owner before %s publication", async operation => {
    useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, "selected");
    const before = designWorkspaceView("workspace-a");
    const owner = captureDesignPageOwner("workspace-b");
    if (operation === "targets") await selectDesignTargets({ workspaceId: "workspace-a", folder: "/design", targets: [], owner });
    else if (operation === "marquee") await selectDesignTargetsInRect({ workspaceId: "workspace-a", folder: "/design", frames: [], rect: { x: 0, y: 0, width: 100, height: 100 }, owner });
    else clearDesignCanvasSelection("workspace-a", owner, [{ frame: FRAME.file, nodeId: "selected" }]);
    expect(designWorkspaceView("workspace-a")).toBe(before);
    expect(mocks.designSetSelection).not.toHaveBeenCalled();
    expect(mocks.designFrameRuntime).not.toHaveBeenCalled();
  });

  it("keeps a held inner marquee from restoring selection after composer removal", async () => {
    let release!: (nodes: DesignRuntimeNodeDetails[]) => void;
    mocks.designFrameRuntime.mockReturnValue({ getElementsInRect: () => new Promise(resolve => { release = resolve; }) });
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    const pending = selectDesignTargetsInRect({ workspaceId: "workspace-a", folder: "/design", frames: [FRAME], startFrame: FRAME, rect: { x: 0, y: 0, width: 100, height: 100 } });
    clearDesignCanvasSelection("workspace-a", captureDesignPageOwner("workspace-a"), [{ frame: FRAME.file }]);
    release([details("late")]);
    expect(await pending).toBeNull();
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([]);
  });

  it("does not allocate explicit intent when frame deletion activates an empty fallback", async () => {
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    const event = designWorkspaceView("workspace-a").selectionEvent;
    await selectDesignFrame("workspace-a", null, { explicit: false });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([]);
    expect(designWorkspaceView("workspace-a").selectedFrame).toBeNull();
    expect(designWorkspaceView("workspace-a").selectionEvent).toBe(event);
  });

  it("retires a held marquee when removing an unlinked parked reference without changing unrelated membership or intent", async () => {
    let release!: (nodes: DesignRuntimeNodeDetails[]) => void;
    mocks.designFrameRuntime.mockReturnValue({ getElementsInRect: () => new Promise(resolve => { release = resolve; }) });
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    const before = designWorkspaceView("workspace-a");
    const pending = selectDesignTargetsInRect({ workspaceId: "workspace-a", folder: "/design", frames: [FRAME], startFrame: FRAME, rect: { x: 0, y: 0, width: 100, height: 100 } });
    clearDesignCanvasSelection("workspace-a", captureDesignPageOwner("workspace-a"), [{ frame: "parked.html" }]);
    release([details("late")]);
    expect(await pending).toBeNull();
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual(before.selectedTargets);
    expect(designWorkspaceView("workspace-a").selectionEvent).toBe(before.selectionEvent);
  });

  it("queries an inner marquee's owner after item 32 before bounding surrounding frames", async () => {
    const frames = Array.from({ length: 40 }, (_, index) => ({ ...FRAME, file: `frame-${index}.html`, x: index * 10 }));
    const getElementsInRect = vi.fn(async () => [details("owned")]);
    mocks.designFrameRuntime.mockReturnValue({ getElementsInRect });
    await selectDesignTargetsInRect({ workspaceId: "workspace-a", folder: "/design", frames, startFrame: frames[39], rect: { x: 0, y: 0, width: 2000, height: 1000 } });
    expect(getElementsInRect).toHaveBeenCalledOnce();
    expect(designWorkspaceView("workspace-a").selectedTargets[0]).toEqual({ frame: frames[39].file, nodeId: "owned" });
    expect(designWorkspaceView("workspace-a").selectedTargets).toHaveLength(DESIGN_SELECTION_NODE_LIMIT);
    expect(mocks.selectionLimit).toHaveBeenCalledWith("Selection limited to 32 targets", expect.anything());
  });

  it("removes only corresponding targets and preserves the remaining selection", async () => {
    const store = useDesignWorkspaceUiStore.getState();
    store.setSelection("workspace-a", FRAME.file, "parent");
    store.setSelection("workspace-a", "other.html", null, [], { additive: true, frameSelected: true });
    store.setSelection("workspace-b", FRAME.file, "unrelated");
    clearDesignCanvasSelection("workspace-a", captureDesignPageOwner("workspace-a"), [{ frame: "other.html" }]);
    expect(designWorkspaceView("workspace-a")).toMatchObject({ selectedTargets: [{ frame: FRAME.file, nodeId: "parent" }], selectedFrame: FRAME.file, selectedNodeId: "parent" });
    expect(designWorkspaceView("workspace-b").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "unrelated" }]);
  });

  it("prunes a deleted secondary node without discarding the primary frame", async () => {
    const store = useDesignWorkspaceUiStore.getState();
    store.setSelection("workspace-a", FRAME.file, "deleted");
    store.setSelection("workspace-a", "other.html", null, [], { additive: true, frameSelected: true });
    reconcileDesignRuntimeSnapshot({ workspaceId: "workspace-a", folder: "/design", frame: FRAME, snapshot: {
      sourceVersion: FRAME.sourceVersion, revision: 1, frame: details("root"), tree: [], warnings: [],
      viewport: { width: FRAME.width, height: FRAME.height, scrollX: 0, scrollY: 0 },
    } });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: "other.html" }]);
  });

  describe("selection across history", () => {
    const BEFORE = "a".repeat(24);
    const AFTER = "b".repeat(24);
    const node = (oid: string): DesignRuntimeTreeNode => ({ oid, tag: "button", name: oid, text: oid, visible: true, children: [] });
    const show = (sourceVersion: string, oids: string[]) => reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a", folder: "/design", frame: { ...FRAME, sourceVersion }, snapshot: {
        sourceVersion, revision: 1, frame: details("root", sourceVersion), tree: oids.map(node), warnings: [],
        viewport: { width: FRAME.width, height: FRAME.height, scrollX: 0, scrollY: 0 },
      } });
    const select = (nodeId: string) => useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, nodeId);
    // The person selects the button, then duplicates it; the copy is selected.
    const duplicate = () => {
      show(BEFORE, ["button"]);
      select("button");
      show(AFTER, ["button", "button-copy"]);
      select("button-copy");
    };

    it("brings back the selection each undo and redo returns to, as Figma does", () => {
      duplicate();
      // Undo returns the frame to its earlier bytes, where the copy is gone.
      const asked = beginDesignHistorySelection("workspace-a");
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "button" }]);
      // Redo restores the copy and selects it again.
      settleDesignHistorySelection("workspace-a", FRAME.file, beginDesignHistorySelection("workspace-a"));
      show(AFTER, ["button", "button-copy"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "button-copy" }]);
    });

    it("keeps a selection the person made after asking for the undo", () => {
      duplicate();
      const asked = beginDesignHistorySelection("workspace-a");
      // The undo is still saving when the person selects the frame instead.
      useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, null, [], { frameSelected: true });
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file }]);
    });

    it("keeps a selection made after an undo, though the next undo was asked for before that one was through", () => {
      duplicate();
      const first = beginDesignHistorySelection("workspace-a");
      useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, null, [], { frameSelected: true });
      beginDesignHistorySelection("workspace-a");
      settleDesignHistorySelection("workspace-a", FRAME.file, first);
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file }]);
    });

    it.each(["layer", "frame"])("remembers a quick %s click against the save it follows", async (clicked) => {
      show(BEFORE, ["first", "second"]);
      select("first");
      rememberDesignEditSelection("workspace-a", FRAME.file, BEFORE);
      let version = BEFORE;
      let finish!: () => void;
      const saving = new Promise<void>(resolve => { finish = resolve; });
      setDesignSelectionSnapshotReader(
        () => ({ frames: [{ ...FRAME, sourceVersion: version }] }) as never,
        () => saving,
      );
      try {
        if (clicked === "layer") select("second");
        else {
          // Delete cleared the selection. The next click picked the frame,
          // then Delete cleared it again before the first save returned.
          const ui = useDesignWorkspaceUiStore.getState();
          ui.setSelectedTargets("workspace-a", []);
          ui.setSelection("workspace-a", FRAME.file, null, [], { frameSelected: true });
          ui.setSelectedTargets("workspace-a", []);
        }
        version = AFTER;
        finish();
        await saving;
      } finally {
        setDesignSelectionSnapshotReader(() => undefined);
      }
      if (clicked === "frame") show(AFTER, ["second"]);
      settleDesignHistorySelection("workspace-a", FRAME.file, beginDesignHistorySelection("workspace-a"));
      show(clicked === "layer" ? BEFORE : AFTER, ["first", "second"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([
        clicked === "layer" ? { frame: FRAME.file, nodeId: "first" } : { frame: FRAME.file },
      ]);
    });

    it("brings back the selection an edit was made with, though the runtime still showed the newer generation", () => {
      duplicate();
      // Undo back to BEFORE is still showing AFTER when the person selects the button and edits it.
      select("button");
      rememberDesignEditSelection("workspace-a", FRAME.file, BEFORE);
      show(AFTER, ["button", "button-copy"]);
      select("button-copy");
      const asked = beginDesignHistorySelection("workspace-a");
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "button" }]);
    });

    it("brings back the frame itself when the frame was what was selected at that generation", () => {
      show(BEFORE, ["button"]);
      select("button");
      // The person then selects the frame and changes it (a component option, say).
      useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, null, [], { frameSelected: true });
      show(AFTER, ["button"]);
      select("button");
      const asked = beginDesignHistorySelection("workspace-a");
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file }]);
    });

    it("restores when the frame's runtime reaches the generation before the engine's reply", () => {
      duplicate();
      const asked = beginDesignHistorySelection("workspace-a");
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([]);
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "button" }]);
    });

    it("restores in a frame that shows only its picture and sends no snapshot", () => {
      duplicate();
      const asked = beginDesignHistorySelection("workspace-a");
      setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, sourceVersion: BEFORE }] }) as never);
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      setDesignSelectionSnapshotReader(() => undefined);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "button" }]);
    });

    it("selects a deleted layer on undo even when its live document disappears before showing the restored source", () => {
      show(BEFORE, ["button", "other"]);
      select("button");
      useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, null, [], { removed: true });
      show(AFTER, ["other"]);
      // With the pointer away, undo briefly wakes the document that still
      // shows the deletion. It can go back to its picture without another tree.
      mocks.designFrameRuntime.mockReturnValue({ sourceVersion: AFTER, isActive: () => true });
      setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, sourceVersion: BEFORE }] }) as never);
      try {
        settleDesignHistorySelection("workspace-a", FRAME.file, beginDesignHistorySelection("workspace-a"));
        expect(designWorkspaceView("workspace-a").selectedNodeIds).toEqual(["button"]);
      } finally {
        setDesignSelectionSnapshotReader(() => undefined);
      }
    });

    it("tells a command that waited for the undo what that brought back, though another layer is selected by then", async () => {
      show(BEFORE, ["button", "other"]);
      select("button");
      show(AFTER, ["button", "button-copy", "other"]);
      select("button-copy");
      const asked = beginDesignHistorySelection("workspace-a");
      let undone = () => {};
      const waiting = designLayersAfter("workspace-a", new Promise((resolve) => { undone = resolve; }));
      select("other");
      setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, sourceVersion: BEFORE }] }) as never);
      settleDesignHistorySelection("workspace-a", FRAME.file, asked);
      undone();
      expect(await waiting).toMatchObject({ left: true, view: { selectedFrame: FRAME.file, selectedNodeIds: ["button"] } });
      setDesignSelectionSnapshotReader(() => undefined);
      expect(designWorkspaceView("workspace-a").selectedNodeIds).toEqual(["other"]);
    });

    it("lets a command wait until the frame shows what the undo brought back, and no longer", async () => {
      duplicate();
      mocks.designFrameRuntime.mockReturnValue({ sourceVersion: AFTER, isActive: () => true });
      setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, sourceVersion: BEFORE }] }) as never);
      settleDesignHistorySelection("workspace-a", FRAME.file, beginDesignHistorySelection("workspace-a"));
      let shown = false;
      const waiting = designHistorySelectionShown("workspace-a").then(() => { shown = true; });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(shown).toBe(false);
      show(BEFORE, ["button"]);
      await waiting;
      expect(designWorkspaceView("workspace-a").selectedNodeIds).toEqual(["button"]);
      // Nothing is on its way any more.
      await designHistorySelectionShown("workspace-a");
      setDesignSelectionSnapshotReader(() => undefined);
    });

    it("restores only in the frame the history step changed", () => {
      duplicate();
      const asked = beginDesignHistorySelection("workspace-a");
      settleDesignHistorySelection("workspace-a", "other.html", asked);
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([]);
    });

    it("leaves a removed selection empty when no history step returned the frame there", () => {
      duplicate();
      // Deleting the copy also returns the frame to its earlier bytes.
      show(BEFORE, ["button"]);
      expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([]);
    });
  });

  it("does not treat an incomplete runtime tree as proof that selected references were deleted", () => {
    const store = useDesignWorkspaceUiStore.getState();
    store.setSelection("workspace-a", FRAME.file, "deep-node");
    store.setSelection("workspace-a", "other.html", null, [], { additive: true, frameSelected: true });
    reconcileDesignRuntimeSnapshot({ workspaceId: "workspace-a", folder: "/design", frame: FRAME, snapshot: {
      sourceVersion: FRAME.sourceVersion, revision: 1, frame: details("root"), tree: [],
      warnings: [{ ruleId: "layer-tree-limit", oid: "root", message: "Bounded tree", fix: "Split the frame" }],
      viewport: { width: FRAME.width, height: FRAME.height, scrollX: 0, scrollY: 0 },
    } });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: "other.html" }, { frame: FRAME.file, nodeId: "deep-node" }]);
  });

  it.each(["saturated warnings", "maximum depth", "maximum nodes"])("does not infer completeness from warning absence at %s", boundary => {
    const node: DesignRuntimeTreeNode = { oid: "root", tag: "div", name: "Root", text: null, visible: true, children: [] };
    let tree = [node];
    if (boundary === "maximum depth") for (let depth = DESIGN_RUNTIME_TREE_DEPTH_LIMIT - 1; depth >= 0; depth--) tree = [{ ...node, oid: `depth-${depth}`, children: tree }];
    if (boundary === "maximum nodes") tree = Array.from({ length: 20_000 }, (_, index) => ({ ...node, oid: `node-${index}` }));
    const warnings = boundary === "saturated warnings" ? Array.from({ length: 128 }, (_, index) => ({ ruleId: "spacing-scale" as const, oid: `warning-${index}`, message: "Spacing", fix: "Use a token" })) : [];
    useDesignWorkspaceUiStore.getState().setSelection("workspace-a", FRAME.file, "deep-node");
    reconcileDesignRuntimeSnapshot({ workspaceId: "workspace-a", folder: "/design", frame: FRAME, snapshot: {
      sourceVersion: FRAME.sourceVersion, revision: 1, frame: details("root"), tree, warnings,
      viewport: { width: FRAME.width, height: FRAME.height, scrollX: 0, scrollY: 0 },
    } });
    expect(designWorkspaceView("workspace-a").selectedTargets).toEqual([{ frame: FRAME.file, nodeId: "deep-node" }]);
  });

  it("ignores a late frame activation and null reply owned by a page the user left", async () => {
    const workspaceId = "workspace-a";
    bindDesignWorkspacePages(workspaceId, "design", [
      { id: "a", title: "A", folder: "a", frameFiles: ["a/home.html"] },
      { id: "b", title: "B", folder: "b", frameFiles: ["b/home.html"] },
    ]);
    const owner = captureDesignPageOwner(workspaceId);
    useDesignWorkspaceUiStore.getState().setActivePage(workspaceId, "b", "design");
    const before = designWorkspaceView(workspaceId);
    await selectDesignFrame(workspaceId, { ...FRAME, file: "a/home.html", pageId: "a" }, { owner, selected: true });
    await selectDesignFrame(workspaceId, null, { owner });
    expect(designWorkspaceView(workspaceId)).toBe(before);
    expect(mocks.designSetSelection).not.toHaveBeenCalled();
  });

  it("retires a pending hit test when the active page changes", async () => {
    const workspaceId = "workspace-a";
    bindDesignWorkspacePages(workspaceId, "design", [
      { id: "a", title: "A", folder: "a", frameFiles: ["a/home.html"] },
      { id: "b", title: "B", folder: "b", frameFiles: ["b/home.html"] },
    ]);
    let release!: (node: DesignRuntimeNodeDetails) => void;
    mocks.designFrameRuntime.mockReturnValue({ getElementAtLoc: () => new Promise(resolve => { release = resolve; }) });
    const pending = selectDesignNodeAtLocation({ workspaceId, folder: "/design/a", frame: { ...FRAME, file: "a/home.html", pageId: "a" }, x: 1, y: 1 });
    useDesignWorkspaceUiStore.getState().setActivePage(workspaceId, "b", "design");
    const before = designWorkspaceView(workspaceId);
    release(details("late"));
    expect(await pending).toBeNull();
    expect(designWorkspaceView(workspaceId)).toBe(before);
  });

  it("retries a click against the adopted generation when a style save settles during hit testing", async () => {
    const nextVersion = "2".repeat(24);
    const node = details("clicked", nextVersion);
    const runtime = {
      sourceVersion: FRAME.sourceVersion,
      getElementAtLoc: vi.fn(async () => node),
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unused");
      }),
    };
    runtime.getElementAtLoc.mockImplementationOnce(async () => {
      runtime.sourceVersion = nextVersion;
      // The document is ahead of the published save for a moment.
      setTimeout(() => setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, sourceVersion: nextVersion }] }) as never), 40);
      return details("clicked", FRAME.sourceVersion);
    });
    mocks.designFrameRuntime.mockReturnValue(runtime);
    const selected = await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 10,
      y: 10,
      intent: "deepest",
    });
    expect(selected?.oid).toBe("clicked");
    expect(selected?.sourceVersion).toBe(nextVersion);
    expect(runtime.getElementAtLoc).toHaveBeenCalledTimes(2);
    setDesignSelectionSnapshotReader(() => undefined);
  });

  it("keeps a press whose document is replaced by the one with the typed words", async () => {
    const typed = "3".repeat(24);
    const loaded = { sourceVersion: typed, getElementAtLoc: vi.fn(async () => details("clicked", typed)), captureScreenshot: vi.fn(async () => null) };
    const looking: boolean[] = [];
    setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, sourceVersion: typed }] }) as never);
    mocks.designFrameRuntime.mockReturnValue({
      sourceVersion: FRAME.sourceVersion,
      getElementAtLoc: vi.fn(async () => {
        looking.push(designPressIsLooking("workspace-a"));
        mocks.designFrameRuntime.mockReturnValue(null);
        setTimeout(() => mocks.designFrameRuntime.mockReturnValue(loaded), 40);
        throw new Error("The document was replaced.");
      }),
    });
    const selected = await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a", folder: "/design/a", frame: FRAME, x: 10, y: 10, intent: "deepest",
    });
    expect(selected).toMatchObject({ oid: "clicked", sourceVersion: typed });
    expect(looking).toEqual([true]);
    expect(designPressIsLooking("workspace-a")).toBe(false);
    setDesignSelectionSnapshotReader(() => undefined);
  });

  it.each(["opening", "hit testing"])("keeps the click after Delete when the frame refreshes during %s", async (stage) => {
    const workspaceId = "workspace-a";
    await selectDesignFrame(workspaceId, FRAME, { removed: true });
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    mocks.designFrameRuntime.mockReturnValue({
      sourceVersion: FRAME.sourceVersion,
      getElementAtLoc: async () => { await ready; return details("next-row"); },
      captureScreenshot: async () => null,
    });
    const press = selectDesignFrameBodyAtLocation({
      workspaceId, folder: "/design/a", frame: FRAME, x: 10, y: 10, intent: "deepest", reading: stage === "opening",
      open: async (wanted, found) => {
        await ready;
        return wanted() ? found(FRAME) : null;
      },
    });
    await selectDesignFrame(workspaceId, FRAME, { selected: false, explicit: false });
    release();
    await press;
    expect(designWorkspaceView(workspaceId).selectedNodeId).toBe("next-row");
  });

  it("reopens a frame that goes back to its picture during a deep click after Delete", async () => {
    const workspaceId = "workspace-a";
    await selectDesignFrame(workspaceId, FRAME, { removed: true });
    mocks.designFrameRuntime.mockReturnValue({
      sourceVersion: FRAME.sourceVersion,
      getElementAtLoc: async () => {
        mocks.designFrameRuntime.mockReturnValue(null);
        throw new Error("The document was closed.");
      },
    });
    await selectDesignFrameBodyAtLocation({
      workspaceId, folder: "/design/a", frame: FRAME, x: 10, y: 10, intent: "deepest",
      open: async (wanted, found) => {
        if (!wanted()) return null;
        mocks.designFrameRuntime.mockReturnValue({
          sourceVersion: FRAME.sourceVersion,
          getElementAtLoc: async () => details("next-row"),
          captureScreenshot: async () => null,
        });
        return found(FRAME);
      },
    });
    expect(designWorkspaceView(workspaceId).selectedNodeId).toBe("next-row");
  });

  it("opens a frame at rest for a deep press and never selects the frame meanwhile", async () => {
    const workspaceId = "workspace-a", press = { workspaceId, folder: "/design/a", frame: FRAME, y: 10, intent: "deepest" as const };
    const runtime = { sourceVersion: FRAME.sourceVersion, getElementAtLoc: vi.fn(async (x: number) => details(x === 10 ? "first" : "second")), captureScreenshot: vi.fn(async () => null) };
    let ready!: () => void;
    const running = new Promise<void>((resolve) => { ready = () => { mocks.designFrameRuntime.mockReturnValue(runtime); resolve(); }; });
    const open: Parameters<typeof selectDesignFrameBodyAtLocation>[0]["open"] = async (wanted, found) => { await running; return wanted() ? found(FRAME) : null; };
    mocks.designFrameRuntime.mockReturnValue(null);
    const first = selectDesignFrameBodyAtLocation({ ...press, x: 10, open });
    const second = selectDesignFrameBodyAtLocation({ ...press, x: 20, open });
    expect(designWorkspaceView(workspaceId).selectedFrame).toBeNull();
    ready();
    expect(await first).toBeNull();
    expect((await second)?.oid).toBe("second");
    expect(runtime.getElementAtLoc).toHaveBeenCalledTimes(1);
    expect(designWorkspaceView(workspaceId)).toMatchObject({ selectedFrame: FRAME.file, selectedNodeId: "second", frameSelected: false });
  });

  it("leaves the selection alone when a frame at rest keeps closing under a deep press", async () => {
    const workspaceId = "workspace-a";
    mocks.designFrameRuntime.mockReturnValue(null);
    const open = vi.fn(async (_wanted: () => boolean, found: (frame: typeof FRAME) => Promise<DesignRuntimeNodeDetails | null>) => found(FRAME));
    expect(await selectDesignFrameBodyAtLocation({ workspaceId, folder: "/design/a", frame: FRAME, x: 10, y: 10, intent: "deepest", open })).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
    expect(designWorkspaceView(workspaceId).selectedFrame).toBeNull();
    await selectDesignFrameBodyAtLocation({ workspaceId, folder: "/design/a", frame: FRAME, x: 10, y: 10, intent: "plain", open });
    expect(designWorkspaceView(workspaceId)).toMatchObject({ selectedFrame: FRAME.file, frameSelected: true });
  });

  it("selects a frame that can't open at a deep press, unless it is gone or something else was picked", async () => {
    const workspaceId = "workspace-a", { sourceVersion: _source, ...broken } = FRAME;
    const view = { ...broken, preparation: "unprepared" as const, previous: FRAME };
    let snapshot = { frames: [], preparation: { revision: "r".repeat(64), epoch: 2, current: [], errors: { [FRAME.file]: "It has an error." }, descriptions: [view] } };
    const press = { workspaceId, folder: "/design/a", frame: FRAME, reading: true, x: 10, y: 10, intent: "deepest" as const };
    mocks.designFrameRuntime.mockReturnValue(null);
    setDesignSelectionSnapshotReader(() => snapshot as never);
    try {
      expect(await selectDesignFrameBodyAtLocation({ ...press, open: async () => null })).toBeNull();
      expect(designWorkspaceView(workspaceId)).toMatchObject({ selectedFrame: FRAME.file, selectedNodeId: null, frameSelected: true });
      await selectDesignFrame(workspaceId, null);
      await selectDesignFrameBodyAtLocation({ ...press, open: async () => { await selectDesignFrame(workspaceId, null); return null; } });
      expect(designWorkspaceView(workspaceId).selectedFrame).toBeNull();
      snapshot = { ...snapshot, preparation: { ...snapshot.preparation, descriptions: [] } };
      await selectDesignFrameBodyAtLocation({ ...press, open: async () => null });
      expect(designWorkspaceView(workspaceId).selectedFrame).toBeNull();
    } finally { setDesignSelectionSnapshotReader(() => undefined); }
  });

  it("hydrates the pasted group without retiring the next Ungroup command", async () => {
    const workspaceId = "workspace-a";
    useDesignWorkspaceUiStore.getState().setSelection(workspaceId, FRAME.file, "copy-group");
    const event = designWorkspaceView(workspaceId).selectionEvent;
    const input = { workspaceId, folder: "/design/a", frame: FRAME, nodeId: "copy-group", details: details("copy-group") };
    await selectDesignNode({ ...input, explicit: false });
    expect(designWorkspaceView(workspaceId).selectionEvent).toBe(event);
    await selectDesignNode(input);
    expect(designWorkspaceView(workspaceId).selectionEvent).not.toBe(event);
  });

  it("enters a selected instance on a double-click, picks the part under the pointer, and leaves with a click outside", async () => {
    const { designComponentPartNodeId } = await import("@zeros/protocol/design-runtime");
    const bindings = { layers: { "cc-send": { text: ["label"] }, "cc-chip": { visible: ["attachments"] } } };
    const instances = { key: "0".repeat(16), components: { chat: { elements: [], reach: {}, file: "main.html", frame: true, bindings } },
      hosts: { inst: { component: "chat", attributes: {} } } };
    const frame = { ...FRAME, instances };
    const send = designComponentPartNodeId("inst", "cc-send");
    const chip = designComponentPartNodeId("inst", "cc-chip#1");
    const runtime = {
      sourceVersion: FRAME.sourceVersion,
      supports: (method: string) => method === "getComponentPartAtLoc",
      getElementAtLoc: vi.fn(async (x: number) => details(x < 50 ? "inst" : "other")),
      getComponentPartAtLoc: vi.fn(async (x: number) => (x < 50 ? details(x < 20 ? send : chip) : null)),
      getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => null),
    };
    mocks.designFrameRuntime.mockReturnValue(runtime);
    const input = { workspaceId: "workspace-a", folder: "/design/a", frame, y: 10 };
    await selectDesignNode({ ...input, nodeId: "inst", details: details("inst") });
    expect((await selectDesignFrameBodyAtLocation({ ...input, x: 10, intent: "descend" }))?.oid).toBe(send);
    expect(runtime.getComponentPartAtLoc).toHaveBeenLastCalledWith(10, 10, "inst", undefined, ["cc-chip", "cc-send"]);
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe(send);
    // Inside the instance, a click picks another part, and so does a press
    // that may become a drag: the drag then finds a part, which never moves.
    expect((await selectDesignFrameBodyAtLocation({ ...input, x: 30, intent: "plain" }))?.oid).toBe(chip);
    expect((await selectDesignFrameBodyAtLocation({ ...input, x: 10, intent: "plain", layersOnly: true }))?.oid).toBe(send);
    expect((await selectDesignFrameBodyAtLocation({ ...input, x: 30, intent: "plain" }))?.oid).toBe(chip);
    // Outside it, the instance is left behind.
    expect((await selectDesignFrameBodyAtLocation({ ...input, x: 90, intent: "plain" }))?.oid).toBe("other");
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("other");
    // Hover inside the entered instance outlines the part under the pointer.
    const { hoverDesignNodeAtLocation } = await import("../state/design-selection");
    await selectDesignNode({ ...input, nodeId: send, details: details(send) });
    await hoverDesignNodeAtLocation({ ...input, x: 30 });
    expect(useDesignRuntimeStore.getState().byWorkspace["workspace-a"]?.hoveredNodeId).toBe(chip);
    // A frame without instances asks the runtime for no part.
    runtime.getComponentPartAtLoc.mockClear();
    await selectDesignNode({ ...input, frame: FRAME, nodeId: "inst", details: details("inst") });
    await selectDesignFrameBodyAtLocation({ ...input, frame: FRAME, x: 10, intent: "descend" });
    expect(runtime.getComponentPartAtLoc).not.toHaveBeenCalled();
  });

  it("enters only parts a control drives, and none when the component has no bindings", async () => {
    const { designComponentPartNodeId } = await import("@zeros/protocol/design-runtime");
    const wrapper = designComponentPartNodeId("inst", "cc-wrapper");
    const runtime = {
      sourceVersion: FRAME.sourceVersion,
      supports: (method: string) => method === "getComponentPartAtLoc",
      // An older runtime ignores the list and answers the deepest part.
      getElementAtLoc: vi.fn(async () => details("inst")),
      getComponentPartAtLoc: vi.fn(async () => details(wrapper)),
      getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => null),
    };
    mocks.designFrameRuntime.mockReturnValue(runtime);
    for (const bindings of [{ layers: { "cc-send": { text: ["label"] } } }, undefined]) {
      const frame = { ...FRAME, instances: { key: "0".repeat(16),
        components: { chat: { elements: [], reach: {}, file: "main.html", frame: true, ...(bindings ? { bindings } : {}) } },
        hosts: { inst: { component: "chat", attributes: {} } } } };
      const input = { workspaceId: "workspace-a", folder: "/design/a", frame, y: 10 };
      await selectDesignNode({ ...input, nodeId: "inst", details: details("inst") });
      await selectDesignFrameBodyAtLocation({ ...input, x: 10, intent: "descend" });
      expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("inst");
      expect(runtime.getComponentPartAtLoc).toHaveBeenLastCalledWith(10, 10, "inst", undefined, bindings ? ["cc-send"] : []);
    }
    // A deep select that reaches such a part lands on its instance too.
    runtime.getElementAtLoc.mockImplementation(async () => details(wrapper));
    const frame = { ...FRAME, instances: { key: "0".repeat(16),
      components: { chat: { elements: [], reach: {}, file: "main.html", frame: true, bindings: { layers: { "cc-send": { text: ["label"] } } } } },
      hosts: { inst: { component: "chat", attributes: {} } } } };
    const input = { workspaceId: "workspace-a", folder: "/design/a", frame, y: 10 };
    await selectDesignNode({ ...input, nodeId: "other", details: details("other") });
    await selectDesignFrameBodyAtLocation({ ...input, x: 10, intent: "deepest" });
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("inst");
  });

  it("deep-selects and deep-hovers an instance's deepest bound part, and the instance when none is under the pointer", async () => {
    const { designComponentPartNodeId } = await import("@zeros/protocol/design-runtime");
    const { hoverDesignNodeAtLocation } = await import("../state/design-selection");
    const send = designComponentPartNodeId("inst", "cc-send");
    const frame = { ...FRAME, instances: { key: "0".repeat(16),
      components: { chat: { elements: [], reach: {}, file: "main.html", frame: true, bindings: { layers: { "cc-send": { text: ["label"] } } } } },
      hosts: { inst: { component: "chat", attributes: {} } } } };
    const runtime = {
      sourceVersion: FRAME.sourceVersion,
      supports: (method: string) => method === "getComponentPartAtLoc",
      getElementAtLoc: vi.fn(async () => details("inst")),
      getComponentPartAtLoc: vi.fn(async (x: number) => (x < 20 ? details(send) : null)),
      getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => null),
    };
    mocks.designFrameRuntime.mockReturnValue(runtime);
    const input = { workspaceId: "workspace-a", folder: "/design/a", frame, y: 10 };
    await selectDesignNode({ ...input, nodeId: "other", details: details("other") });
    await selectDesignFrameBodyAtLocation({ ...input, x: 10, intent: "deepest" });
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe(send);
    expect(runtime.getComponentPartAtLoc).toHaveBeenLastCalledWith(10, 10, "inst", undefined, ["cc-send"]);
    await selectDesignNode({ ...input, nodeId: "other", details: details("other") });
    await selectDesignFrameBodyAtLocation({ ...input, x: 30, intent: "deepest" });
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("inst");
    // ⌘/Ctrl-hover outlines the same target, with one part hit test per move.
    await selectDesignNode({ ...input, nodeId: "other", details: details("other") });
    runtime.getComponentPartAtLoc.mockClear();
    runtime.getElementAtLoc.mockClear();
    await hoverDesignNodeAtLocation({ ...input, x: 10, deepest: true });
    expect(useDesignRuntimeStore.getState().byWorkspace["workspace-a"]?.hoveredNodeId).toBe(send);
    expect(runtime.getElementAtLoc).toHaveBeenCalledTimes(1);
    expect(runtime.getComponentPartAtLoc).toHaveBeenCalledTimes(1);
  });

  it("checks a selection restored before its frame was prepared once the frame is", async () => {
    const { designComponentPartNodeId } = await import("@zeros/protocol/design-runtime");
    const { notifyDesignSelectionSnapshot } = await import("../state/design-selection");
    const wrapper = designComponentPartNodeId("inst", "cc-wrapper");
    const frame = { ...FRAME, instances: { key: "0".repeat(16),
      components: { chat: { elements: [], reach: {}, file: "main.html", frame: true, bindings: { layers: { "cc-send": { text: ["label"] } } } } },
      hosts: { inst: { component: "chat", attributes: {} } } } };
    mocks.designFrameRuntime.mockReturnValue({ sourceVersion: FRAME.sourceVersion, getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => null) });
    // Restored while the frame was only described.
    useDesignWorkspaceUiStore.getState().setSelectedTargets("workspace-a", [{ frame: FRAME.file, nodeId: wrapper }]);
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe(wrapper);
    setDesignSelectionSnapshotReader(() => ({ frames: [frame] }) as never);
    notifyDesignSelectionSnapshot("workspace-a");
    await vi.waitFor(() => expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("inst"));
  });

  it("lands a restored selection of a part no control drives on its instance", async () => {
    const { designComponentPartNodeId } = await import("@zeros/protocol/design-runtime");
    const { selectDesignTargets } = await import("../state/design-selection");
    const frame = { ...FRAME, instances: { key: "0".repeat(16),
      components: { chat: { elements: [], reach: {}, file: "main.html", frame: true, bindings: { layers: { "cc-send": { text: ["label"] } } } } },
      hosts: { inst: { component: "chat", attributes: {} } } } };
    mocks.designFrameRuntime.mockReturnValue({ sourceVersion: FRAME.sourceVersion, getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => null) });
    const send = designComponentPartNodeId("inst", "cc-send");
    await selectDesignTargets({ workspaceId: "workspace-a", folder: "/design/a", frames: [frame] as never,
      targets: [{ frame: FRAME.file, nodeId: designComponentPartNodeId("inst", "cc-wrapper") }], explicit: false });
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("inst");
    await selectDesignTargets({ workspaceId: "workspace-a", folder: "/design/a", frames: [frame] as never,
      targets: [{ frame: FRAME.file, nodeId: send }], explicit: false });
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe(send);
  });

  it("captures no still of a main component frame while it shows a variant", async () => {
    const { showDesignComponentVariant } = await import("../state/design-component-variants");
    const component = { elements: [{ tag: "zd-variant", attributes: [{ name: "name", value: "compact" }] }], reach: {} };
    setDesignSelectionSnapshotReader(() => ({ frames: [{ ...FRAME, component }] }) as never);
    const captureScreenshot = vi.fn(async () => ({ sourceVersion: FRAME.sourceVersion, nodeId: null, mimeType: "image/png",
      dataUrl: "data:image/png;base64,iVBORw==", width: 1, height: 1, scale: 1 }));
    mocks.designFrameRuntime.mockReturnValue({ sourceVersion: FRAME.sourceVersion, captureScreenshot });
    try {
      showDesignComponentVariant("workspace-a", "home.html", "compact");
      expect(await captureDesignRuntimeScreenshot("workspace-a", "/design/a", "home.html", FRAME.sourceVersion, null, 1)).toBeNull();
      expect(captureScreenshot).not.toHaveBeenCalled();
      showDesignComponentVariant("workspace-a", "home.html", null);
      expect(await captureDesignRuntimeScreenshot("workspace-a", "/design/a", "home.html", FRAME.sourceVersion, null, 1)).not.toBeNull();
    } finally {
      showDesignComponentVariant("workspace-a", "home.html", null);
      setDesignSelectionSnapshotReader(() => undefined);
    }
  });

  it("serializes raster captures across frames instead of cloning several documents together", async () => {
    const releases: Array<() => void> = [];
    const captureScreenshot = vi.fn(
      () =>
        new Promise((resolve) =>
          releases.push(() =>
            resolve({
              sourceVersion: FRAME.sourceVersion,
              nodeId: null,
              mimeType: "image/png",
              dataUrl: "data:image/png;base64,iVBORw==",
              width: 100,
              height: 100,
              scale: 1,
            }),
          ),
        ),
    );
    mocks.designFrameRuntime.mockReturnValue({
      sourceVersion: FRAME.sourceVersion,
      captureScreenshot,
    });
    const first = captureDesignRuntimeScreenshot(
      "workspace-a",
      "/design/a",
      "home.html",
      FRAME.sourceVersion,
      null,
      1,
    );
    const second = captureDesignRuntimeScreenshot(
      "workspace-a",
      "/design/a",
      "other.html",
      FRAME.sourceVersion,
      null,
      1,
    );
    try {
      await vi.waitFor(() =>
        expect(captureScreenshot).toHaveBeenCalledTimes(1),
      );
      releases.shift()!();
      await first;
      await vi.waitFor(() =>
        expect(captureScreenshot).toHaveBeenCalledTimes(2),
      );
      releases.shift()!();
      await second;
    } finally {
      releases.forEach((release) => release());
    }
  });

  it.each(["geometry", "cancel"] as const)(
    "keeps a %s reply when the same mounted runtime adopts a save while it is in flight",
    async (operation) => {
      const nextVersion = "2".repeat(24);
      const result = {
        ...details("heading", nextVersion),
        box: {
          x: 0, y: 0, width: 100, height: 40,
          rotation: 0, scaleX: 1, scaleY: 1,
        },
        children: [],
      };
      const runtime = {
        sourceVersion: FRAME.sourceVersion,
        supports: () => true,
        previewGeometry: async () => {
          runtime.sourceVersion = nextVersion;
          return result;
        },
        clearPreviewStyles: async () => {
          runtime.sourceVersion = nextVersion;
          return result;
        },
      };
      mocks.designFrameRuntime.mockReturnValue(runtime);
      const request = () =>
        operation === "geometry"
          ? previewDesignNodeGeometry({
              workspaceId: "workspace-a",
              frame: FRAME,
              nodeId: "heading",
              styles: { width: "100px" },
            })
          : clearDesignNodeStylePreviewTransient({
              workspaceId: "workspace-a",
              frame: FRAME.file,
              sourceVersion: FRAME.sourceVersion,
              nodeId: "heading",
            });
      await expect(request()).resolves.toMatchObject({
        sourceVersion: nextVersion,
      });
      // A replacement document cannot borrow that reply, even at the same key.
      mocks.designFrameRuntime
        .mockReturnValueOnce(runtime)
        .mockReturnValue({ ...runtime });
      await expect(request()).rejects.toThrow("changed");
    },
  );

  it.each(["preview", "cancel"] as const)(
    "keeps an old text edit's %s away from a replacement runtime",
    async operation => {
      const old = { sourceVersion: FRAME.sourceVersion,
        previewText: vi.fn(async () => details("heading")),
        clearPreviewText: vi.fn(async () => details("heading")),
      };
      const replacement = { sourceVersion: "2".repeat(24),
        previewText: vi.fn(async () => details("heading", "2".repeat(24))),
        clearPreviewText: vi.fn(async () => details("heading", "2".repeat(24))),
      };
      mocks.designFrameRuntime.mockReturnValue(replacement);
      const input = { workspaceId: "workspace-a", frame: FRAME.file,
        sourceVersion: FRAME.sourceVersion, nodeId: "heading", text: "old queued draft",
        runtime: old as unknown as import("../../../platform/bridge/design-frame-runtime").DesignFrameRuntimeConnection,
      };
      const request = () => operation === "preview"
        ? previewDesignNodeTextTransient(input) : clearDesignNodeTextPreviewTransient(input);
      await expect(request()).rejects.toThrow("changed");
      expect(replacement.previewText).not.toHaveBeenCalled();
      expect(replacement.clearPreviewText).not.toHaveBeenCalled();
      expect(old.previewText).not.toHaveBeenCalled();
      expect(old.clearPreviewText).not.toHaveBeenCalled();
      mocks.designFrameRuntime.mockReturnValue(old);
      await expect(request()).resolves.toMatchObject({ sourceVersion: FRAME.sourceVersion });
    },
  );

  it.each(["preview", "cancel"] as const)(
    "allows text %s after the same document adopts a style generation, while fencing replacement replies",
    async operation => {
      const runtime = { sourceVersion: "2".repeat(24),
        previewText: vi.fn(async () => details("heading", runtime.sourceVersion)),
        clearPreviewText: vi.fn(async () => details("heading", runtime.sourceVersion)),
      };
      const input = { workspaceId: "workspace-a", frame: FRAME.file,
        sourceVersion: FRAME.sourceVersion, nodeId: "heading", text: "current draft",
        runtime: runtime as unknown as import("../../../platform/bridge/design-frame-runtime").DesignFrameRuntimeConnection,
      };
      const request = () => operation === "preview"
        ? previewDesignNodeTextTransient(input) : clearDesignNodeTextPreviewTransient(input);
      mocks.designFrameRuntime.mockReturnValue(runtime);
      await expect(request()).resolves.toMatchObject({ sourceVersion: runtime.sourceVersion });
      mocks.designFrameRuntime.mockReturnValueOnce(runtime).mockReturnValue({ ...runtime });
      await expect(request()).rejects.toThrow("changed");
    },
  );

  it("drops a queued capture when its retained canvas becomes inactive", async () => {
    const runtime = {
      sourceVersion: FRAME.sourceVersion,
      active: true,
      isActive() {
        return this.active;
      },
      captureScreenshot: vi.fn(async () => null),
    };
    mocks.designFrameRuntime.mockReturnValue(runtime);
    const resume = designBackgroundWork.pause();
    const capture = captureDesignRuntimeScreenshot(
      "workspace-a",
      "/design/a",
      FRAME.file,
      FRAME.sourceVersion,
      null,
      1,
    );
    runtime.active = false;
    resume();
    await expect(capture).resolves.toBeNull();
    expect(runtime.captureScreenshot).not.toHaveBeenCalled();
    expect(mocks.designSetScreenshot).not.toHaveBeenCalled();
  });

  it("makes confirmed frame pixels available before durable screenshot persistence settles", async () => {
    const screenshot = {
      sourceVersion: FRAME.sourceVersion,
      nodeId: null,
      mimeType: "image/png" as const,
      dataUrl: "data:image/png;base64,iVBORw==",
      width: 1440,
      height: 900,
      scale: 1,
    };
    useDesignRuntimeStore.getState().publishSnapshot(
      "workspace-a",
      "/design/a",
      FRAME.file,
      {
        sourceVersion: FRAME.sourceVersion,
        revision: 1,
        tree: [],
        frame: details("frame"),
        warnings: [],
        viewport: {
          width: FRAME.width,
          height: FRAME.height,
          scrollX: 0,
          scrollY: 0,
        },
      },
      FRAME.sourceVersion,
    );
    mocks.designFrameRuntime.mockReturnValue({
      captureScreenshot: vi.fn(async () => screenshot),
    });
    let finishPersistence!: () => void;
    mocks.designSetScreenshot.mockReturnValue(
      new Promise<void>((resolve) => {
        finishPersistence = () => resolve();
      }),
    );

    const capture = captureDesignRuntimeScreenshot(
      "workspace-a",
      "/design/a",
      FRAME.file,
      FRAME.sourceVersion,
      null,
      1,
    );
    await vi.waitFor(() =>
      expect(mocks.designSetScreenshot).toHaveBeenCalledTimes(1),
    );

    expect(
      designRuntimeFrameState("workspace-a", FRAME.file)?.screenshotsByNode[""],
    ).toMatchObject(screenshot);

    finishPersistence();
    await expect(capture).resolves.toMatchObject(screenshot);
  });

  it("bounds persisted key styles without discarding full inspector details", async () => {
    const computedStyles = Object.fromEntries(
      Array.from({ length: 96 }, (_, index) => [
        `computedProperty${index}`,
        `${index}px`,
      ]),
    );
    const selectedDetails = {
      ...details("heading"),
      styles: computedStyles,
    };

    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
      details: selectedDetails,
    });

    const persistedSelection = (
      mocks.designSetSelection.mock.calls[0] as unknown as
        | [string, { keyComputedStyles: Record<string, string> }, number]
        | undefined
    )?.[1];
    expect(
      Object.keys(persistedSelection?.keyComputedStyles ?? {}),
    ).toHaveLength(64);
    expect(
      designRuntimeFrameState("workspace-a", "home.html")?.detailsByNode.heading
        ?.styles,
    ).toEqual(computedStyles);
  });

  it("keeps the current local selection when durable publication loses an exact-source race", async () => {
    mocks.designSetSelection.mockRejectedValueOnce(
      new Error(
        "Design selection source changed before publication: home.html",
      ),
    );

    await expect(
      selectDesignFrame("workspace-a", FRAME),
    ).resolves.toBeUndefined();
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: FRAME.file,
      selectedNodeId: null,
    });

    mocks.designSetSelection.mockRejectedValueOnce(
      new Error(
        "Design selection source changed before publication: home.html",
      ),
    );
    await expect(
      selectDesignNode({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeId: "heading",
        details: details("heading"),
      }),
    ).resolves.toMatchObject({ oid: "heading" });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: FRAME.file,
      selectedNodeId: "heading",
    });
  });

  it("separates selecting a frame from merely activating it", async () => {
    // Label/Layers-row selection paints frame chrome…
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: FRAME.file,
      frameSelected: true,
      selectedNodeId: null,
    });
    // …an empty-canvas click activates the same frame with nothing selected…
    await selectDesignFrame("workspace-a", FRAME);
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: FRAME.file,
      frameSelected: false,
      selectedNodeId: null,
    });
    // …and selecting a node always steals the selection from the frame.
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
      details: details("heading"),
    });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedNodeId: "heading",
      frameSelected: false,
    });
  });

  it("rejects an old node response after a newer exact selection wins", async () => {
    let resolveFirst!: (value: DesignRuntimeNodeDetails) => void;
    let resolveSecond!: (value: DesignRuntimeNodeDetails) => void;
    const first = new Promise<DesignRuntimeNodeDetails>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<DesignRuntimeNodeDetails>((resolve) => {
      resolveSecond = resolve;
    });
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails: vi
        .fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    const selectingFirst = selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "first",
    });
    const selectingSecond = selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "second",
    });
    resolveSecond(details("second"));
    await expect(selectingSecond).resolves.toMatchObject({ oid: "second" });
    resolveFirst(details("first"));
    await expect(selectingFirst).resolves.toBeNull();

    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: "home.html",
      selectedNodeId: "second",
    });
    expect(
      designRuntimeFrameState("workspace-a", "home.html")?.detailsByNode,
    ).toEqual({ second: expect.objectContaining({ oid: "second" }) });
    expect(mocks.designSetSelection).toHaveBeenCalledTimes(1);
    expect(mocks.designSetSelection).toHaveBeenCalledWith(
      "workspace-a",
      expect.objectContaining({ nodeIds: ["second"] }),
      expect.any(Number),
    );
  });

  it("opens the Layers path to a selection in the same transition", async () => {
    // A canvas click has to leave its layer row reachable; the panel must not
    // repair a half-published destination in a later effect.
    useDesignRuntimeStore.getState().publishSnapshot(
      "workspace-a",
      "/design/a",
      FRAME.file,
      {
        sourceVersion: FRAME.sourceVersion,
        revision: 1,
        warnings: [],
        tree: [
          {
            oid: "body",
            tag: "body",
            name: "body",
            text: null,
            visible: true,
            children: [
              {
                oid: "main",
                tag: "main",
                name: "main",
                text: null,
                visible: true,
                children: [
                  {
                    oid: "heading",
                    tag: "h1",
                    name: "heading",
                    text: "Hello",
                    visible: true,
                    children: [],
                  },
                ],
              },
            ],
          },
        ],
        frame: details("body", FRAME.sourceVersion),
        viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 },
      },
      FRAME.sourceVersion,
    );

    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
      details: details("heading"),
    });

    // The frame opens and the path down to the row opens with it.
    expect(designFrameDisclosure("workspace-a", FRAME.file)).toEqual({
      treeExpanded: true,
      expandedNodeIds: ["body", "main"],
    });
  });

  describe("Layers reveal", () => {
    const tree = [
      {
        oid: "body",
        tag: "body",
        name: "body",
        text: null,
        visible: true,
        children: [
          {
            oid: "main",
            tag: "main",
            name: "main",
            text: null,
            visible: true,
            children: [
              {
                oid: "heading",
                tag: "h1",
                name: "heading",
                text: "Hello",
                visible: true,
                children: [],
              },
            ],
          },
        ],
      },
    ];
    const snapshot = {
      sourceVersion: FRAME.sourceVersion,
      revision: 1,
      warnings: [],
      tree,
      frame: details("body", FRAME.sourceVersion),
      viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 },
    };
    const reveal = () =>
      useDesignLayerDisclosureStore.getState().revealByWorkspace["workspace-a"];
    const selectHeading = () =>
      selectDesignNode({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeId: "heading",
        details: details("heading"),
      });

    beforeEach(() => {
      useDesignRuntimeStore
        .getState()
        .publishSnapshot(
          "workspace-a",
          "/design/a",
          FRAME.file,
          snapshot,
          FRAME.sourceVersion,
        );
    });

    it("asks Layers to bring the row into view again when the same layer is clicked again", async () => {
      await selectHeading();
      const first = reveal();
      expect(first).toMatchObject({
        frame: FRAME.file,
        nodeIds: ["heading"],
        pendingNodeIds: [],
      });
      // The user folds the frame and scrolls away; clicking the layer on the
      // canvas again reopens it and asks for the row once more.
      toggleDesignFrameTreeExpanded("workspace-a", FRAME.file);
      await selectHeading();
      expect(reveal()!.nonce).toBeGreaterThan(first!.nonce);
      expect(designFrameDisclosure("workspace-a", FRAME.file).treeExpanded).toBe(
        true,
      );
    });

    it("keeps the user's folds when a runtime refresh re-selects the same layer", async () => {
      await selectHeading();
      const requested = reveal();
      // The user folds the container that holds the selection.
      toggleDesignLayerExpanded("workspace-a", FRAME.file, "main");
      expect(
        designFrameDisclosure("workspace-a", FRAME.file).expandedNodeIds,
      ).not.toContain("main");

      // A fresh runtime snapshot (after any edit) re-selects the node to read
      // its new details. That is not a reveal: the fold stays folded and the
      // list is not asked to scroll.
      reconcileDesignRuntimeSnapshot({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        snapshot: { ...snapshot, revision: 2 },
      });
      await Promise.resolve();
      expect(
        designFrameDisclosure("workspace-a", FRAME.file).expandedNodeIds,
      ).not.toContain("main");
      expect(reveal()).toBe(requested);
    });

    it("opens a path the tree did not hold yet once a tree contains it", async () => {
      await selectDesignNode({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeId: "fresh",
        details: details("fresh"),
      });
      // The frame opens at once; the unknown node's path waits.
      expect(designFrameDisclosure("workspace-a", FRAME.file).treeExpanded).toBe(
        true,
      );
      const pending = reveal();
      expect(pending?.pendingNodeIds).toEqual(["fresh"]);

      const nextTree = [
        {
          ...tree[0]!,
          children: [
            {
              ...tree[0]!.children[0]!,
              children: [
                ...tree[0]!.children[0]!.children,
                {
                  oid: "fresh",
                  tag: "div",
                  name: "fresh",
                  text: null,
                  visible: true,
                  children: [],
                },
              ],
            },
          ],
        },
      ];
      settleDesignLayerReveal("workspace-a", FRAME.file, nextTree);
      expect(
        designFrameDisclosure("workspace-a", FRAME.file).expandedNodeIds,
      ).toEqual(["body", "main"]);
      // Settling completes the same request; it never scrolls a second time.
      expect(reveal()?.nonce).toBe(pending?.nonce);
      expect(reveal()?.pendingNodeIds).toEqual([]);
    });

    it("reveals the frame row for its root without unfolding the frame", async () => {
      await selectDesignNode({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeId: "body",
        details: details("body"),
      });
      expect(designFrameDisclosure("workspace-a", FRAME.file).treeExpanded).toBe(
        false,
      );
      expect(reveal()).toMatchObject({ nodeIds: ["body"], pendingNodeIds: [] });
    });

    it("brings the frame row back for every click on the frame body", async () => {
      mocks.designFrameRuntime.mockReturnValue(undefined);
      const click = () =>
        selectDesignFrameBodyAtLocation({
          workspaceId: "workspace-a",
          folder: "/design/a",
          frame: FRAME,
          x: 20,
          y: 20,
          intent: "plain",
        });
      await click();
      const first = reveal();
      expect(first).toMatchObject({ frame: FRAME.file, nodeIds: [] });
      // The frame is already selected: the list may have scrolled away since,
      // so a second click asks for its row again.
      await click();
      expect(reveal()!.nonce).toBeGreaterThan(first!.nonce);
      expect(designFrameDisclosure("workspace-a", FRAME.file).treeExpanded).toBe(
        false,
      );
    });

    it("scrolls to a frame only for a user gesture, never for the resting activation", async () => {
      await selectDesignFrame("workspace-a", FRAME, { selected: true });
      expect(reveal()).toBeUndefined();
      await selectDesignFrame("workspace-a", FRAME, {
        selected: true,
        reveal: true,
      });
      expect(reveal()).toMatchObject({ frame: FRAME.file, nodeIds: [] });
      // Frame selection never unfolds the frame's own tree.
      expect(designFrameDisclosure("workspace-a", FRAME.file).treeExpanded).toBe(
        false,
      );
    });
  });

  it("publishes one atomic bounded selection for multiple runtime nodes", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails: vi.fn(async (nodeId: string) => ({
        ...details(nodeId),
        rect: {
          x: nodeId === "heading" ? 10 : 140,
          y: 20,
          width: 100,
          height: 40,
        },
      })),
    });

    await expect(
      selectDesignNodes({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeIds: ["heading", "copy"],
        primaryNodeId: "copy",
      }),
    ).resolves.toMatchObject([{ oid: "copy" }, { oid: "heading" }]);

    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: "home.html",
      selectedNodeId: "copy",
      selectedNodeIds: ["copy", "heading"],
    });
    expect(mocks.designSetSelection).toHaveBeenCalledWith(
      "workspace-a",
      expect.objectContaining({
        nodeIds: ["copy", "heading"],
        rects: [
          { x: 140, y: 20, width: 100, height: 40 },
          { x: 10, y: 20, width: 100, height: 40 },
        ],
      }),
      expect.any(Number),
    );
  });

  it("publishes selections larger than the former sixteen-node engine limit", async () => {
    const nodeIds = Array.from({ length: 20 }, (_, index) => `layer-${index}`);
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    await expect(
      selectDesignNodes({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeIds,
      }),
    ).resolves.toHaveLength(20);

    expect(designWorkspaceView("workspace-a").selectedNodeIds).toEqual(nodeIds);
    expect(mocks.designSetSelection).toHaveBeenCalledWith(
      "workspace-a",
      expect.objectContaining({
        nodeIds,
        rects: expect.arrayContaining([{ x: 0, y: 0, width: 100, height: 40 }]),
      }),
      expect.any(Number),
    );
  });

  it("keeps a newly toggled primary when an additive selection is at the cap", async () => {
    const selectedNodeIds = Array.from(
      { length: DESIGN_SELECTION_NODE_LIMIT },
      (_, index) => `layer-${index}`,
    );
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    await selectDesignNodes({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeIds: selectedNodeIds,
      primaryNodeId: selectedNodeIds[0],
    });
    mocks.designSetSelection.mockClear();

    const addedNodeId = `layer-${DESIGN_SELECTION_NODE_LIMIT}`;
    await expect(
      toggleDesignNodeSelection({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeId: addedNodeId,
        details: details(addedNodeId),
      }),
    ).resolves.toHaveLength(DESIGN_SELECTION_NODE_LIMIT);

    const expectedNodeIds = [
      addedNodeId,
      ...selectedNodeIds.slice(0, DESIGN_SELECTION_NODE_LIMIT - 1),
    ];
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedNodeId: addedNodeId,
      selectedNodeIds: expectedNodeIds,
    });
    expect(designWorkspaceView("workspace-a").selectedNodeIds).not.toContain(
      selectedNodeIds.at(-1),
    );
    expect(mocks.designSetSelection).toHaveBeenCalledWith(
      "workspace-a",
      expect.objectContaining({ nodeIds: expectedNodeIds }),
      expect.any(Number),
    );
  });

  it("aligns group node ids with the persisted and engine validation contract", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails: vi.fn(async (nodeId: string) => details(nodeId)),
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    await expect(
      selectDesignNodes({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        nodeIds: ["heading", `invalid\u0000node`, "x".repeat(257)],
      }),
    ).resolves.toMatchObject([{ oid: "heading" }]);

    expect(designWorkspaceView("workspace-a").selectedNodeIds).toEqual([
      "heading",
    ]);
    expect(mocks.designSetSelection).toHaveBeenCalledWith(
      "workspace-a",
      expect.objectContaining({ nodeIds: ["heading"] }),
      expect.any(Number),
    );
  });

  it("clears an unconfirmed live scalar when its runtime preview rejects", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      previewStyles: vi.fn(async () => {
        throw new Error("Element not found");
      }),
    });

    const preview = previewDesignNodeStylesTransient({
      workspaceId: "workspace-a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      nodeId: "heading",
      styles: { left: "48px" },
    });
    expect(
      designLivePreviewValue("workspace-a", FRAME.file, "heading", "left"),
    ).toBe("48px");

    await expect(preview).rejects.toThrow("Element not found");
    expect(
      designLivePreviewValue("workspace-a", FRAME.file, "heading", "left"),
    ).toBeUndefined();
  });

  it("does not let an older rejected preview clear a newer live scalar", async () => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<DesignRuntimeNodeDetails>((_, reject) => {
      rejectFirst = reject;
    });
    mocks.designFrameRuntime.mockReturnValue({
      previewStyles: vi
        .fn()
        .mockReturnValueOnce(first)
        .mockResolvedValueOnce(details("heading")),
    });

    const older = previewDesignNodeStylesTransient({
      workspaceId: "workspace-a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      nodeId: "heading",
      styles: { left: "48px" },
    });
    await previewDesignNodeStylesTransient({
      workspaceId: "workspace-a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      nodeId: "heading",
      styles: { left: "64px" },
    });
    rejectFirst(new Error("stale preview failed"));
    await expect(older).rejects.toThrow("stale preview failed");

    expect(
      designLivePreviewValue("workspace-a", FRAME.file, "heading", "left"),
    ).toBe("64px");
  });

  it("accepts child geometry from the mounted runtime generation during a hot style commit", async () => {
    const hotSourceVersion = "222222222222222222222222";
    const getElementsInRect = vi.fn(async () => [
      details("heading", hotSourceVersion),
      details("copy", FRAME.sourceVersion),
    ]);
    mocks.designFrameRuntime.mockReturnValue({
      sourceVersion: hotSourceVersion,
      getElementsInRect,
    });

    await expect(
      inspectDesignNodesInRect({
        workspaceId: "workspace-a",
        frame: FRAME,
        rect: { x: 0, y: 0, width: 400, height: 400 },
        scopeNodeId: "main",
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        oid: "heading",
        sourceVersion: hotSourceVersion,
      }),
    ]);
    expect(getElementsInRect).toHaveBeenCalledWith(
      { x: 0, y: 0, width: 400, height: 400 },
      "main",
    );
  });

  it.each([
    "node", "frame", "directory", "runtime", "source", "inactive",
  ] as const)(
    "ignores a pending marquee when its %s owner changes",
    async (change) => {
      let release!: (result: DesignRuntimeNodeDetails[]) => void;
      const runtime = {
        sourceVersion: FRAME.sourceVersion,
        isActive: vi.fn(() => true),
        getElementsInRect: vi.fn(
          () => new Promise<DesignRuntimeNodeDetails[]>((resolve) => {
            release = resolve;
          }),
        ),
      };
      mocks.designFrameRuntime.mockReturnValue(runtime);
      const pending = selectDesignNodesInRect({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        rect: { x: 0, y: 0, width: 400, height: 400 },
      });
      if (change === "node") {
        await selectDesignNode({
          workspaceId: "workspace-a",
          folder: "/design/a",
          frame: FRAME,
          nodeId: "copy",
          details: details("copy"),
        });
      } else if (change === "frame") {
        await selectDesignFrame("workspace-a", { ...FRAME, file: "other.html" });
      } else if (change === "directory") {
        useDesignWorkspaceUiStore
          .getState()
          .bindDirectory("workspace-a", "other-directory");
      } else if (change === "runtime") {
        mocks.designFrameRuntime.mockReturnValue({ ...runtime });
      } else if (change === "source") {
        runtime.sourceVersion = "2".repeat(24);
      } else {
        runtime.isActive.mockReturnValue(false);
      }
      const before = designWorkspaceView("workspace-a");
      const writes = mocks.designSetSelection.mock.calls.length;
      release([details("heading")]);
      expect(await pending).toBeNull();
      expect(designWorkspaceView("workspace-a")).toBe(before);
      expect(mocks.designSetSelection).toHaveBeenCalledTimes(writes);
    },
  );

  it("adds a current marquee to its own frame selection without leaking another workspace", async () => {
    const getElementsInRect = vi.fn(async () => [details("heading")]);
    mocks.designFrameRuntime.mockReturnValue({ getElementsInRect });
    await selectDesignNodes({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeIds: ["copy"],
      details: [details("copy")],
    });
    await selectDesignFrame("workspace-b", { ...FRAME, file: "other.html" });
    await selectDesignNodesInRect({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      rect: { x: 0, y: 0, width: 400, height: 400 },
      additive: true,
    });
    expect(designWorkspaceView("workspace-a").selectedNodeIds).toEqual([
      "heading",
      "copy",
    ]);
    expect(designWorkspaceView("workspace-b").selectedFrame).toBe("other.html");
  });

  it("collapses an additive selection when its primary layer is clicked", async () => {
    await selectDesignNodes({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeIds: ["heading", "copy"],
      primaryNodeId: "heading",
      details: [details("heading"), details("copy")],
    });

    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
    });

    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: "home.html",
      selectedNodeId: "heading",
      selectedNodeIds: ["heading"],
    });
  });

  it("rejects an old hit-test response after a newer canvas click wins", async () => {
    let resolveFirst!: (value: DesignRuntimeNodeDetails) => void;
    let resolveSecond!: (value: DesignRuntimeNodeDetails) => void;
    const first = new Promise<DesignRuntimeNodeDetails>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<DesignRuntimeNodeDetails>((resolve) => {
      resolveSecond = resolve;
    });
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi
        .fn()
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second),
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    const selectingFirst = selectDesignNodeAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 10,
      y: 10,
    });
    const selectingSecond = selectDesignNodeAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
    });
    resolveSecond(details("second"));
    await expect(selectingSecond).resolves.toMatchObject({ oid: "second" });
    resolveFirst(details("first"));
    await expect(selectingFirst).resolves.toBeNull();

    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: "home.html",
      selectedNodeId: "second",
    });
    expect(mocks.designSetSelection).toHaveBeenCalledTimes(1);
  });

  it("selects the outer frame synchronously without waiting for its runtime", async () => {
    const getElementAtLoc = vi.fn();
    mocks.designFrameRuntime.mockReturnValue({ getElementAtLoc });
    const selecting = selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "plain",
    });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: FRAME.file,
      frameSelected: true,
      selectedNodeId: null,
    });
    expect(getElementAtLoc).not.toHaveBeenCalled();
    await selecting;
  });

  it("does not carry nesting depth across frames with identical node ids", async () => {
    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
      details: details("heading"),
    });
    mocks.designFrameRuntime.mockReturnValue(undefined);
    await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: { ...FRAME, file: "other.html" },
      x: 20,
      y: 20,
      intent: "plain",
    });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: "other.html",
      frameSelected: true,
      selectedNodeId: null,
    });
  });

  it.each([false, true])(
    "rejects a delayed body hit after frame selection (additive: %s)",
    async (additive) => {
      let resolveHit!: (value: DesignRuntimeNodeDetails) => void;
      mocks.designFrameRuntime.mockReturnValue({
        getElementAtLoc: vi.fn(
          () =>
            new Promise<DesignRuntimeNodeDetails>((resolve) => {
              resolveHit = resolve;
            }),
        ),
      });
      const onLocalSelection = vi.fn();
      const pending = selectDesignFrameBodyAtLocation({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        x: 20,
        y: 20,
        intent: "deepest",
        additive,
        onLocalSelection,
      });
      await selectDesignFrame(
        "workspace-a",
        { ...FRAME, file: "other.html" },
        { selected: true },
      );
      resolveHit(details("heading"));
      expect(await pending).toBeNull();
      expect(onLocalSelection).not.toHaveBeenCalled();
      expect(designWorkspaceView("workspace-a")).toMatchObject({
        selectedFrame: "other.html",
        frameSelected: true,
        selectedNodeId: null,
      });
      expect(mocks.designSetSelection).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a pending canvas hit from reselecting after an outside click", async () => {
    let resolveHit!: (value: DesignRuntimeNodeDetails | null) => void;
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi.fn(
        () =>
          new Promise<DesignRuntimeNodeDetails | null>((resolve) => {
            resolveHit = resolve;
          }),
      ),
    });
    const pending = selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "descend",
    });
    await selectDesignFrame("workspace-a", FRAME);
    resolveHit(null);
    await pending;
    expect(designWorkspaceView("workspace-a").frameSelected).toBe(false);
  });

  it("rejects a hit from a replaced source without publishing its node id", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi.fn(async () =>
        details("old", "222222222222222222222222"),
      ),
    });
    await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "deepest",
    });
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBeNull();
    expect(mocks.designSetSelection).not.toHaveBeenCalled();
  });

  it("maps deep selection of document plumbing to the outer frame", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi.fn(async () => ({ ...details("body"), tag: "body" })),
    });
    await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "deepest",
    });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      frameSelected: true,
      selectedNodeId: null,
    });
  });

  it("keeps Shift-click on empty frame space from replacing a nested selection", async () => {
    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
      details: details("heading"),
    });
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi.fn(async () => null),
    });
    await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "plain",
      additive: true,
    });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedNodeId: "heading",
      frameSelected: false,
    });
  });

  it("toggles the selected outer frame with Shift-click", async () => {
    await selectDesignFrame("workspace-a", FRAME, { selected: true });
    await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "plain",
      additive: true,
    });
    expect(designWorkspaceView("workspace-a").frameSelected).toBe(false);
  });

  it("descends past the frame owner when the deepest hit is missing from the bounded tree", async () => {
    const root = { ...details("frame-root"), tag: "main" };
    const child = { ...details("container"), tag: "div" };
    const leaf = { ...details("beyond-tree-limit"), tag: "div" };
    useDesignRuntimeStore.getState().publishSnapshot(
      "workspace-a",
      "/design/a",
      FRAME.file,
      {
        sourceVersion: FRAME.sourceVersion,
        revision: 1,
        frame: root,
        tree: [
          {
            ...root,
            children: [{ ...child, children: [] }],
          },
        ],
        warnings: [],
        viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 },
      },
      FRAME.sourceVersion,
    );
    const getElementAtLoc = vi.fn(
      async (
        _x: number,
        _y: number,
        options: { mode: string; selectedNodeId?: string | null },
      ) =>
        options.mode === "deepest"
          ? leaf
          : options.selectedNodeId === root.oid
            ? child
            : root,
    );
    mocks.designFrameRuntime.mockReturnValue({ getElementAtLoc });
    await selectDesignFrame("workspace-a", FRAME, { selected: true });

    await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "descend",
    });

    expect(getElementAtLoc).toHaveBeenLastCalledWith(20, 20, {
      mode: "descend",
      selectedNodeId: root.oid,
    });
    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedNodeId: child.oid,
      frameSelected: false,
    });
  });

  it("publishes local text selection before its engine write settles", async () => {
    let finishPersistence!: () => void;
    mocks.designSetSelection.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishPersistence = resolve;
      }),
    );
    const text = { ...details("heading"), textEditable: true };
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi.fn(async () => text),
    });
    const onLocalSelection = vi.fn(() => {
      expect(designWorkspaceView("workspace-a").selectedNodeId).toBe(text.oid);
      expect(
        designRuntimeFrameState("workspace-a", FRAME.file)?.detailsByNode[
          text.oid
        ],
      ).toMatchObject(text);
    });
    let settled = false;
    const selecting = selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      x: 20,
      y: 20,
      intent: "descend",
      onLocalSelection,
    }).then((result) => {
      settled = true;
      return result;
    });

    try {
      await vi.waitFor(() => expect(onLocalSelection).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
    } finally {
      finishPersistence();
      await selecting;
    }
    expect(onLocalSelection).toHaveBeenCalledExactlyOnceWith(text);
  });

  it("keeps standalone text directly selectable", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      getElementAtLoc: vi.fn(async () => details("text")),
      captureScreenshot: vi.fn(async () => {
        throw new Error("unavailable");
      }),
    });
    const selected = await selectDesignFrameBodyAtLocation({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: { ...FRAME, kind: "text" },
      x: 20,
      y: 20,
      intent: "plain",
    });
    expect(selected?.oid).toBe("text");
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("text");
  });

  it("selects the frame when a cached canvas has no live iframe runtime", async () => {
    mocks.designFrameRuntime.mockReturnValue(undefined);

    await expect(
      selectDesignNodeAtLocation({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME,
        x: 20,
        y: 20,
      }),
    ).resolves.toBeNull();

    expect(designWorkspaceView("workspace-a")).toMatchObject({
      selectedFrame: "home.html",
      selectedNodeId: null,
    });
    expect(mocks.designSetSelection).toHaveBeenCalledTimes(1);
    expect(mocks.designSetSelection).toHaveBeenCalledWith(
      "workspace-a",
      expect.objectContaining({
        frame: "home.html",
        updatedAt: expect.any(Number),
      }),
      expect.any(Number),
    );
  });

  it("rejects details returned by the iframe generation being replaced", async () => {
    const stale = details("stale", "111111111111111111111111");
    const result = await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: { ...FRAME, sourceVersion: "222222222222222222222222" },
      nodeId: stale.oid,
      details: stale,
    });

    expect(result).toBeNull();
    expect(designWorkspaceView("workspace-a").selectedNodeId).toBe("stale");
    expect(mocks.designSetSelection).not.toHaveBeenCalled();
  });

  it("hides a layer on the mounted generation while a replacement iframe loads", async () => {
    const mountedSourceVersion = "111111111111111111111111";
    const hidden = {
      ...details("copy", mountedSourceVersion),
      visible: false,
    };
    const setNodeVisibility = vi.fn(async () => hidden);
    mocks.designFrameRuntime.mockReturnValue({
      sourceVersion: mountedSourceVersion,
      setNodeVisibility,
    });

    // The workspace snapshot already names the incoming generation; the write
    // lands on the painted one, so it must not be reported as a failure.
    await expect(
      setDesignNodeVisibility({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME.file,
        sourceVersion: "222222222222222222222222",
        nodeId: "copy",
        visible: false,
      }),
    ).resolves.toEqual(hidden);
    expect(setNodeVisibility).toHaveBeenCalledWith("copy", false);
    expect(
      designRuntimeFrameState("workspace-a", FRAME.file)?.detailsByNode["copy"]
        ?.visible,
    ).toBe(false);
  });

  it("treats a disappearing hover target as transient", async () => {
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails: vi.fn(async () => {
        throw new Error("Element not found");
      }),
    });

    await expect(
      hoverDesignNode({
        workspaceId: "workspace-a",
        folder: "/design/a",
        frame: FRAME.file,
        sourceVersion: FRAME.sourceVersion,
        nodeId: "removed",
      }),
    ).resolves.toBeUndefined();
  });

  it("coalesces rapid uncached layer hovers to the active and latest runtime reads", async () => {
    let resolveFirst!: (value: DesignRuntimeNodeDetails) => void;
    const first = new Promise<DesignRuntimeNodeDetails>((resolve) => {
      resolveFirst = resolve;
    });
    const getNodeDetails = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockImplementation(async (nodeId: string) => details(nodeId));
    mocks.designFrameRuntime.mockReturnValue({ getNodeDetails });

    const hoveringFirst = hoverDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      nodeId: "first",
    });
    const hoveringMiddle = hoverDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      nodeId: "middle",
    });
    const hoveringLatest = hoverDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      nodeId: "latest",
    });

    expect(getNodeDetails).toHaveBeenCalledTimes(1);
    resolveFirst(details("first"));
    await Promise.all([hoveringFirst, hoveringMiddle, hoveringLatest]);

    expect(getNodeDetails).toHaveBeenCalledTimes(2);
    expect(getNodeDetails.mock.calls.map(([nodeId]) => nodeId)).toEqual([
      "first",
      "latest",
    ]);
  });

  it("correlates exact-source runtime matches through authored provenance", async () => {
    const computedRed = "rgb(255, 0, 0)"; // check:ui ignore-line (CSSOM protocol fixture)
    mocks.designFrameRuntime.mockReturnValue({
      getMatchedStyles: vi.fn(async () => ({
        sourceVersion: FRAME.sourceVersion,
        nodeId: "heading",
        property: "color",
        computedValue: computedRed,
        matched: [
          {
            property: "color",
            value: "red",
            important: false,
            inherited: false,
            active: true,
          },
        ],
        truncated: false,
      })),
    });
    mocks.designProvenance.mockResolvedValue({
      nodeId: "heading",
      property: "color",
      computedValue: computedRed,
      winner: null,
      candidates: [],
      origin: "computed",
      confidence: "computed-only",
      reason: "No authored declaration",
    });

    await inspectDesignNodeStyleProvenance({
      workspaceId: "workspace-a",
      frame: FRAME.file,
      sourceVersion: FRAME.sourceVersion,
      expectedRevision: "authored-revision",
      nodeId: "heading",
      property: "color",
    });

    expect(mocks.designProvenance).toHaveBeenCalledWith("workspace-a", {
      frame: FRAME.file,
      nodeId: "heading",
      property: "color",
      expectedRevision: "authored-revision",
      computedValue: computedRed,
      matched: [expect.objectContaining({ value: "red" })],
    });
  });

  it("does not retry a rejected runtime-audit fingerprint on every snapshot", async () => {
    mocks.designSetRuntimeAudit.mockRejectedValue(
      new Error("permanent validation failure"),
    );
    const snapshot = {
      sourceVersion: FRAME.sourceVersion,
      revision: 1,
      tree: [],
      frame: details("frame"),
      warnings: [
        {
          ruleId: "overflow" as const,
          oid: "removed",
          message: "Stale warning",
          fix: "Refresh",
        },
      ],
      viewport: {
        width: FRAME.width,
        height: FRAME.height,
        scrollX: 0,
        scrollY: 0,
      },
    };

    reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      snapshot,
    });
    await vi.waitFor(() =>
      expect(mocks.designSetRuntimeAudit).toHaveBeenCalledTimes(1),
    );
    await Promise.resolve();
    reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      snapshot,
    });
    await Promise.resolve();

    expect(mocks.designSetRuntimeAudit).toHaveBeenCalledTimes(1);
  });

  it("refreshes selected computed details when the runtime revision changes", async () => {
    const tree = [
      {
        oid: "hero",
        tag: "main",
        name: "Hero",
        text: null,
        visible: true,
        children: [
          {
            oid: "heading",
            tag: "h1",
            name: "Heading",
            text: "Hello",
            visible: true,
            children: [],
          },
        ],
      },
    ];
    const snapshot = (revision: number) => ({
      sourceVersion: FRAME.sourceVersion,
      revision,
      tree,
      frame: details("frame"),
      warnings: [],
      viewport: {
        width: FRAME.width,
        height: FRAME.height,
        scrollX: 0,
        scrollY: 0,
      },
    });
    const refreshed = {
      ...details("heading"),
      styles: { fontSize: "40px" },
    };
    const getNodeDetails = vi.fn(async () => refreshed);
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails,
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      snapshot: snapshot(1),
    });
    await selectDesignNode({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeId: "heading",
      details: details("heading"),
    });

    reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      snapshot: snapshot(2),
    });

    await vi.waitFor(() => expect(getNodeDetails).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(
        designRuntimeFrameState("workspace-a", "home.html")?.detailsByNode
          .heading?.styles.fontSize,
      ).toBe("40px"),
    );
  });

  it("refreshes every selected node when only the runtime revision changes", async () => {
    const tree = [
      {
        oid: "hero",
        tag: "main",
        name: "Hero",
        text: null,
        visible: true,
        children: ["heading", "copy"].map((oid) => ({
          oid,
          tag: "p",
          name: oid,
          text: oid,
          visible: true,
          children: [],
        })),
      },
    ];
    const snapshot = (revision: number) => ({
      sourceVersion: FRAME.sourceVersion,
      revision,
      tree,
      frame: details("frame"),
      warnings: [],
      viewport: {
        width: FRAME.width,
        height: FRAME.height,
        scrollX: 0,
        scrollY: 0,
      },
    });
    const getNodeDetails = vi.fn(async (nodeId: string) => ({
      ...details(nodeId),
      styles: { fontSize: nodeId === "heading" ? "40px" : "24px" },
    }));
    mocks.designFrameRuntime.mockReturnValue({
      getNodeDetails,
      captureScreenshot: vi.fn(async () => {
        throw new Error("capture unavailable in unit test");
      }),
    });

    reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      snapshot: snapshot(1),
    });
    await selectDesignNodes({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      nodeIds: ["heading", "copy"],
      details: [details("heading"), details("copy")],
    });
    getNodeDetails.mockClear();

    reconcileDesignRuntimeSnapshot({
      workspaceId: "workspace-a",
      folder: "/design/a",
      frame: FRAME,
      snapshot: snapshot(2),
    });

    await vi.waitFor(() => expect(getNodeDetails).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(
        designRuntimeFrameState("workspace-a", "home.html")?.detailsByNode,
      ).toMatchObject({
        heading: { styles: { fontSize: "40px" } },
        copy: { styles: { fontSize: "24px" } },
      }),
    );
  });
});
