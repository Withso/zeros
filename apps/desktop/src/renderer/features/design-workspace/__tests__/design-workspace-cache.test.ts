import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignTransaction } from "@zeros/design-core";
import {
  EMPTY_DESIGN_FRAME_DISCLOSURE,
  designFrameDisclosure,
  requestDesignLayerReveal,
  settleDesignLayerReveal,
  toggleDesignFrameTreeExpanded,
  useDesignLayerDisclosureStore,
} from "../state/design-layer-disclosure";

const platformMocks = vi.hoisted(() => ({
  applyTransaction: vi.fn(),
  foundationOpen: vi.fn(),
  frame: vi.fn(),
  history: vi.fn(),
  readSnapshot: vi.fn(),
  readNavigation: vi.fn(),
  setRuntimeAudit: vi.fn(),
  setSelection: vi.fn(),
  updateToken: vi.fn(),
  updateCanvas: vi.fn(),
  updateStyles: vi.fn(),
  writeHtml: vi.fn(),
  createFrame: vi.fn(),
  duplicateFrame: vi.fn(),
  createPage: vi.fn(),
  renamePage: vi.fn(),
  deletePage: vi.fn(),
}));

const runtimeMocks = vi.hoisted(() => ({
  designFrameRuntime: vi.fn(),
  waitForDesignFrameRuntime: vi.fn(),
  commitStyles: vi.fn(),
}));

const bridgeMocks = vi.hoisted(() => ({
  connectedListener: null as
    | ((client: unknown, info: { initial: boolean }) => void)
    | null,
}));

vi.mock("../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/git")>()),
  designApplyTransaction: platformMocks.applyTransaction,
  designFoundationOpen: platformMocks.foundationOpen,
  designFrame: platformMocks.frame,
  designHistory: platformMocks.history,
  designSnapshot: platformMocks.readSnapshot,
  designSetRuntimeAudit: platformMocks.setRuntimeAudit,
  designSetSelection: platformMocks.setSelection,
  designUpdateToken: platformMocks.updateToken,
  designUpdateCanvas: platformMocks.updateCanvas,
  designUpdateStyles: platformMocks.updateStyles,
  designWriteHtml: platformMocks.writeHtml,
  designCreateFrame: platformMocks.createFrame,
  designDuplicateFrame: platformMocks.duplicateFrame,
  designCreatePage: platformMocks.createPage,
  designRenamePage: platformMocks.renamePage,
  designDeletePage: platformMocks.deletePage,
}));

vi.mock("../../../platform/bridge/design-frame-runtime", () => ({
  designFrameRuntime: runtimeMocks.designFrameRuntime,
  waitForDesignFrameRuntime: runtimeMocks.waitForDesignFrameRuntime,
}));

vi.mock("../../../platform/bridge/active-bridge", () => ({
  getActiveBridge: () => null,
  onActiveBridgeConnected: vi.fn(
    (listener: (client: unknown, info: { initial: boolean }) => void) => {
      bridgeMocks.connectedListener = listener;
      return () => {};
    },
  ),
}));

vi.mock("../state/design-workspace-preparation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/design-workspace-preparation")>()),
  readDesignNavigation: platformMocks.readNavigation,
}));

import type {
  DesignFoundationOpenWire,
  DesignWorkspaceSnapshotWire,
} from "../../../platform/git";
import {
  designFrameVersionHolds,
  designFrameVersionSince,
  applyDesignFramesChange,
  applyDesignWorkspaceRefreshVersion,
  appendDesignNodeHtmlCached,
  applyDesignHistoryCached,
  applyDesignEditCached,
  applyDesignTransactionCached,
  prepareDesignMovementFrame,
  runDesignMeasuredCommand,
  designSelectsWhatItMade,
  designFoundationCache,
  designFoundationKey,
  designWorkspaceSnapshotCache,
  fetchDesignWorkspaceSnapshot,
  fetchDesignFoundation,
  invalidateDesignWorkspaceSnapshot,
  observeDesignDirectory,
  reconcileDesignWorkspaceRuntimeAudit,
  refreshDesignWorkspaceSnapshot,
  warmDesignWorkspaceSnapshot,
  resetDesignWorkspaceCacheForTests,
  stabilizeDesignWorkspaceSnapshot,
  updateDesignNodeStylesCached,
  updateDesignTokenCached,
  updateDesignFrameGeometryCached,
  createDesignFrameAndRefresh,
  duplicateDesignFrameCached,
  createDesignPageCached,
  renameDesignPageCached,
  deleteDesignPageCached,
  primeDesignWorkspaceSnapshot,
} from "../state/design-workspace-cache";
import {
  designWorkspaceSnapshotMatchesPath,
  readDesignWorkspaceBootSnapshots,
  safeDesignWorkspaceBootSnapshot,
} from "../state/design-workspace-boot-cache";
import { presentDesignWorkspaceSnapshotRead } from "../state/use-design-workspace";
import {
  designRuntimeFrameState,
  resetDesignRuntimeStoreForTests,
  useDesignRuntimeStore,
} from "../state/design-runtime-store";
import {
  designLivePreviewValue,
  publishDesignLivePreviewStyles,
  resetDesignLivePreviewForTests,
} from "../state/design-live-preview";
import {
  resetDesignWorkspaceUiForTests,
  useDesignWorkspaceUiStore,
} from "../state/design-workspace-ui";
import { resetDesignSelectionWorkflowsForTests } from "../state/design-selection";
import {
  commitDesignInstanceAllOverridesReset,
} from "../state/design-component-options";

function snapshot(
  frames: Array<{ file: string; x?: number }> = [{ file: "home.html" }],
): DesignWorkspaceSnapshotWire {
  return {
    protocolCapability: "c".repeat(64),
    frames: frames.map(({ file, x = 0 }, index) => ({
      file,
      title: file.replace(".html", ""),
      width: 1440,
      height: 900,
      x,
      y: 0,
      z: index,
      nodeCount: 1,
      modifiedAt: 10,
      sourceVersion: `${index}`.padStart(24, "0"),
    })),
    tokens: [
      {
        name: "--accent",
        syntax: "<color>",
        inherits: true,
        initialValue: "blue",
        value: "blue",
        themeValues: { dark: "deepskyblue" },
        usageCount: 1,
        line: 1,
      },
    ],
    tokenSourceVersion: "tokens-generation-000001",
    assets: [
      {
        path: "assets/mark.png",
        name: "mark.png",
        mimeType: "image/png",
        size: 4,
        modifiedAt: 10,
        dataUrl: "data:image/png;base64,iVBORw==",
      },
    ],
    lint: {
      workspacePath: "/work/design",
      checkedFiles: frames.map((frame) => frame.file),
      violations: [],
      healedOids: 0,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function lazySnapshot(pageFiles: string[], preparedFile?: string): DesignWorkspaceSnapshotWire {
  const value = snapshot(preparedFile ? [{ file: preparedFile, x: 37 }] : []);
  value.directoryId = "design_stage3";
  value.pages = [{ id: "main", title: "Main", folder: "", frameFiles: pageFiles }];
  const prepared = value.frames[0];
  value.preparation = {
    revision: "d".repeat(64),
    epoch: 1,
    current: prepared ? [prepared.file] : [],
    errors: {},
    descriptions: pageFiles.map((file, index) => ({
      file,
      title: file,
      x: index * 100,
      y: 0,
      width: 1440,
      height: 900,
      z: index,
      frameId: `frame_${index}`,
      pageId: "main",
      preparation: "unprepared" as const,
    })),
  };
  return value;
}

function stubBootStorage() {
  const storage = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => {
    storage.set(key, value);
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem,
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  } satisfies Storage);
  return { storage, setItem };
}

describe("design workspace cache", () => {
  it("waits for source preparation instead of authorizing a retained movement cover", async () => {
    const workspaceId = "local/preparing-movement";
    const before = snapshot();
    before.directoryId = "design-a";
    const frame = before.frames[0]!;
    const { file, title, x, y, width, height, z } = frame;
    const pending = { ...before, preparation: { epoch: 2, revision: "b".repeat(64),
      descriptions: [{ preparation: "unprepared" as const, file, title, x, y, width, height, z, frameId: "home", pageId: "page" }],
      current: [], errors: {} } };
    designWorkspaceSnapshotCache.setData(workspaceId, pending);
    let completed = false;
    const movement = prepareDesignMovementFrame(workspaceId, frame).then(result => { completed = true; return result; });
    // Drain promise callbacks without a timer standing in for preparation.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(false);
    // A page read that lands meanwhile restarts the preparation.
    const reread = { ...pending, preparation: { ...pending.preparation, epoch: 3 } };
    designWorkspaceSnapshotCache.setData(workspaceId, reread);
    await Promise.resolve();
    expect(completed).toBe(false);
    designWorkspaceSnapshotCache.setData(workspaceId, { ...reread, preparation: { ...reread.preparation, current: [file] } });
    await expect(movement).resolves.toBe(frame);
  });

  it("retires pending movement preparation when the directory is replaced", async () => {
    const workspaceId = "local/retired-movement";
    const before = snapshot();
    before.directoryId = "design-a";
    const frame = before.frames[0]!;
    const { file, title, x, y, width, height, z } = frame;
    const pending = { ...before, preparation: { epoch: 3, revision: "b".repeat(64),
      descriptions: [{ preparation: "unprepared" as const, file, title, x, y, width, height, z, frameId: "home", pageId: "page" }],
      current: [], errors: {} } };
    designWorkspaceSnapshotCache.setData(workspaceId, pending);
    const movement = prepareDesignMovementFrame(workspaceId, frame);
    const refused = expect(movement).rejects.toThrow(/directory changed|frame changed/);
    await Promise.resolve();
    await Promise.resolve();
    designWorkspaceSnapshotCache.setData(workspaceId, { ...before, directoryId: "design-b" });
    await refused;
  });

  it.each(["workspace-a", "cloud://org/workspace-a"])(
    "prepares movement after its local acknowledgement but rejects foreign source or scene changes in %s",
    async (workspaceId) => {
      const before = snapshot();
      const frame = before.frames[0]!;
      const after = structuredClone(before);
      after.frames[0]!.sourceVersion = "b".repeat(24);
      designWorkspaceSnapshotCache.setData(workspaceId, before);
      const reply = { frame: after.frames[0]!, snapshot: after };
      let release!: (result: typeof reply) => void;
      platformMocks.updateStyles.mockReturnValue(
        new Promise<typeof reply>((resolve) => {
          release = resolve;
        }),
      );
      const save = updateDesignNodeStylesCached(workspaceId, {
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: "heading",
        styles: { left: "1px" },
      });
      await vi.waitFor(() =>
        expect(platformMocks.updateStyles).toHaveBeenCalledTimes(1),
      );
      let settled = false;
      const prepared = prepareDesignMovementFrame(workspaceId, frame).then(
        (result) => {
          settled = true;
          return result;
        },
      );
      await Promise.resolve();
      expect(settled).toBe(false);
      release(reply);
      await save;
      await expect(prepared).resolves.toEqual(after.frames[0]);
      const foreign = structuredClone(after);
      foreign.frames[0]!.sourceVersion = "c".repeat(24);
      designWorkspaceSnapshotCache.setData(workspaceId, foreign);
      await expect(
        prepareDesignMovementFrame(workspaceId, after.frames[0]!),
      ).rejects.toThrow("frame changed");
      const moved = structuredClone(after);
      moved.frames[0]!.x += 1;
      designWorkspaceSnapshotCache.setData(workspaceId, moved);
      await expect(
        prepareDesignMovementFrame(workspaceId, after.frames[0]!),
      ).rejects.toThrow("frame changed");
    },
  );

  it("carries imported style sources and keeps unchanged ones by reference", () => {
    const source = {
      id: "app", title: "App", kind: "css", path: "styles/app.css", status: "ready" as const,
      messages: [], themes: ["light"], bytes: 24, revision: "a".repeat(24),
      tokens: [{ name: "--brand", value: "1px", themeValues: { light: "2px" } }],
    };
    const previous = { ...snapshot([]), styleSources: [source], styleSourceErrors: [] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    const failed = { ...previous, styleSources: [{ ...source, status: "error" as const, revision: null, messages: [{ level: "error" as const, text: "missing" }] }] };
    const published = stabilizeDesignWorkspaceSnapshot(previous, failed);
    expect(published).not.toBe(previous);
    expect(published.styleSources).toEqual(failed.styleSources);
    // An older engine sends no sources at all; that is a stable empty list.
    const legacy = snapshot([]);
    expect(stabilizeDesignWorkspaceSnapshot(legacy, structuredClone(legacy))).toBe(legacy);
    expect(stabilizeDesignWorkspaceSnapshot(previous, legacy).styleSources).toEqual([]);
  });

  it("publishes a page whose canvas items changed and keeps unchanged items by reference", () => {
    const section = { id: "s1", kind: "section" as const, x: 0, y: 0, width: 200, text: "Flow" };
    const note = { id: "n1", kind: "note" as const, x: 0, y: 40, width: 200, height: 80, text: "Hi" };
    const page = { id: "main", title: "Design", folder: "", frameFiles: ["home.html"] };
    const previous = { ...snapshot(), pages: [{ ...page, items: [section, note] }] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    const moved = stabilizeDesignWorkspaceSnapshot(previous, { ...structuredClone(previous),
      pages: [{ ...page, items: [section, { ...note, x: 10 }] }] });
    expect(moved).not.toBe(previous);
    expect(moved.pages![0]!.items![0]).toBe(previous.pages[0]!.items[0]);
    expect(moved.pages![0]!.items![1]).toEqual({ ...note, x: 10 });
    const hiddenChanged = stabilizeDesignWorkspaceSnapshot(previous, { ...structuredClone(previous),
      pages: [{ ...page, items: [section, note], itemsNotShown: 2 }] });
    expect(hiddenChanged).not.toBe(previous);
    expect(hiddenChanged.pages![0]!.items).toBe(previous.pages![0]!.items);
    expect(hiddenChanged.pages![0]!.itemsNotShown).toBe(2);
    expect(stabilizeDesignWorkspaceSnapshot(hiddenChanged, structuredClone(hiddenChanged))).toBe(hiddenChanged);
    const linked = { id: "l1", kind: "link" as const, x: 0, y: 0, width: 240, target: "README.md" };
    const withLink = { ...snapshot(), pages: [{ ...page, items: [linked] }] };
    expect(stabilizeDesignWorkspaceSnapshot(withLink, { ...structuredClone(withLink), pages: [{ ...page, items: [{ ...linked, missing: true as const }] }] }).pages![0]!.items)
      .toEqual([{ ...linked, missing: true }]);
    expect(stabilizeDesignWorkspaceSnapshot(previous, { ...structuredClone(previous), pages: [page] }).pages![0]).not.toHaveProperty("items");
  });

  it("publishes a frame whose instances changed under the same generation", () => {
    const instances = { key: "0".repeat(16), components: {}, hosts: { inst: { component: "chat", attributes: {} } } };
    const base = snapshot();
    const previous = { ...base, frames: [{ ...base.frames[0]!, instances }] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    // A component's label changed in its own file: same output, new rows.
    const relabelled = { ...previous, frames: [{ ...previous.frames[0]!, instances: { ...instances, key: "1".repeat(16) } }] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, relabelled).frames[0]!.instances?.key).toBe("1".repeat(16));
  });

  it("replaces a cached legacy frame when a negotiated identity arrives", () => {
    const legacy = snapshot();
    const ordinary = { ...legacy, frames: [{ ...legacy.frames[0]!, componentIdentity: null }] };
    const refreshed = stabilizeDesignWorkspaceSnapshot(legacy, ordinary);
    expect(refreshed).not.toBe(legacy);
    expect(refreshed.frames[0]?.componentIdentity).toBeNull();
    const registered = { ...ordinary, frames: [{ ...ordinary.frames[0]!, componentIdentity: { kind: "main" as const, name: "card-main" } }] };
    expect(stabilizeDesignWorkspaceSnapshot(refreshed, registered).frames[0]?.componentIdentity)
      .toEqual({ kind: "main", name: "card-main" });
  });

  it("publishes a theme rename even when nothing else changed", () => {
    const previous = { ...snapshot([]), themes: [{ id: "dark", label: "Base", base: true as const }] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    const renamed = { ...previous, themes: [{ id: "dark", label: "Dark", base: true as const }] };
    const published = stabilizeDesignWorkspaceSnapshot(previous, renamed);
    expect(published).not.toBe(previous);
    expect(published.themes).toEqual(renamed.themes);
    expect(stabilizeDesignWorkspaceSnapshot(previous, snapshot([])).themes).toEqual([]);
  });

  it("keeps the previous snapshot while each frame's style sources and token descriptions are unchanged", () => {
    const previous = {
      ...snapshot([]),
      tokens: [{
        name: "--surface", syntax: "*", inherits: true, initialValue: "", value: "white",
        themeValues: {}, usageCount: 0, line: 1, description: "Card background",
      }],
      frameStyleSources: { home: ["app"], pricing: ["brand"] },
    };
    expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    const reordered = { ...previous, frameStyleSources: { pricing: ["brand"], home: ["app"] } };
    expect(stabilizeDesignWorkspaceSnapshot(previous, reordered)).toBe(previous);
    const moved = { ...previous, frameStyleSources: { home: ["app", "brand"], pricing: ["brand"] } };
    const published = stabilizeDesignWorkspaceSnapshot(previous, moved);
    expect(published).not.toBe(previous);
    expect(published.frameStyleSources).toEqual(moved.frameStyleSources);
    expect(published.tokens).toBe(previous.tokens);
    const described = { ...previous, tokens: [{ ...previous.tokens[0]!, description: "Raised card" }] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, described).tokens).toEqual(described.tokens);
    const legacy = snapshot([]);
    expect(stabilizeDesignWorkspaceSnapshot(legacy, structuredClone(legacy))).toBe(legacy);
  });

  it("retains identical catalogs but publishes changed registered IDs even without rendered frames", () => {
    const previous = { ...snapshot([]), pages: [{ id: "a", title: "A", folder: "a", frameFiles: ["a/missing.html"], frameIds: ["before"] }] };
    expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    const changed = { ...previous, pages: [{ ...previous.pages[0], frameIds: ["after"] }] };
    const published = stabilizeDesignWorkspaceSnapshot(previous, changed);
    expect(published.pages).not.toBe(previous.pages);
    expect(published.pages?.[0]).toBe(changed.pages[0]);
    expect(safeDesignWorkspaceBootSnapshot(previous)?.pages).toEqual(previous.pages);
  });
  it("forwards the submitted page through frame creation and duplicate without a read", async () => {
    const result = { frame: snapshot().frames[0], snapshot: snapshot() };
    platformMocks.createFrame.mockResolvedValue(result);
    platformMocks.duplicateFrame.mockResolvedValue(result);
    await createDesignFrameAndRefresh("workspace-a", "Home", undefined, undefined, "a");
    await duplicateDesignFrameCached("workspace-a", "a/home.html", "a");
    expect(platformMocks.createFrame).toHaveBeenCalledWith("workspace-a", "Home", undefined, undefined, "a");
    expect(platformMocks.duplicateFrame).toHaveBeenCalledWith("workspace-a", "a/home.html", "a");
    expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
  });

  it("publishes confirmed page lifecycle replies without a second snapshot request", async () => {
    const page = { id: "a", title: "A", folder: "a", frameFiles: [], frameIds: [] };
    platformMocks.createPage.mockResolvedValue({ page, snapshot: { ...snapshot(), pages: [page] } });
    platformMocks.renamePage.mockResolvedValue({ page: { ...page, title: "New" }, snapshot: { ...snapshot(), pages: [{ ...page, title: "New" }] } });
    platformMocks.deletePage.mockResolvedValue({ snapshot: snapshot() });
    expect((await createDesignPageCached("workspace-a")).page).toBe(page);
    await renameDesignPageCached("workspace-a", "a", "New");
    await deleteDesignPageCached("workspace-a", "a", ["registered_missing"]);
    expect(platformMocks.deletePage).toHaveBeenCalledWith("workspace-a", "a", ["registered_missing"]);
    expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    platformMocks.applyTransaction.mockReset();
    platformMocks.foundationOpen.mockReset();
    platformMocks.frame.mockReset();
    platformMocks.history.mockReset();
    platformMocks.readSnapshot.mockReset();
    platformMocks.readNavigation.mockReset().mockResolvedValue(null);
    platformMocks.setRuntimeAudit.mockReset();
    platformMocks.setSelection.mockReset().mockResolvedValue(undefined);
    platformMocks.updateToken.mockReset();
    platformMocks.updateCanvas.mockReset();
    platformMocks.updateStyles.mockReset();
    platformMocks.writeHtml.mockReset();
    runtimeMocks.designFrameRuntime.mockReset();
    runtimeMocks.waitForDesignFrameRuntime.mockReset();
    runtimeMocks.commitStyles.mockReset();
    resetDesignWorkspaceCacheForTests();
    resetDesignRuntimeStoreForTests();
    resetDesignLivePreviewForTests();
    resetDesignWorkspaceUiForTests();
    resetDesignSelectionWorkflowsForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("edits with asynchronous document metadata", () => {
    const workspaceId = "ws_loading_edit";
    const draft = (): Omit<
      DesignTransaction,
      "documentId" | "baseRevision"
    > => ({
      schemaVersion: 1,
      transactionId: "desktop:loading-edit",
      actor: { kind: "human", id: "desktop" },
      intent: "Align selected layers",
      createdAt: 1,
      operations: ["heading", "copy"].map((nodeId) => ({
        operationId: `align:${nodeId}`,
        type: "node.set-styles",
        nodeId,
        styles: { left: "20px" },
        scope: "auto",
        responsiveContext: "base",
        stateContext: "default",
      })),
    });
    const opened = (
      documentId: string,
      revision: string,
    ): DesignFoundationOpenWire => ({
      summary: {
        apiVersion: 1,
        documentId,
        revision,
        entryFile: "home.html",
        fileCount: 1,
        nodeCount: 2,
        valid: true,
        diagnostics: [],
        lastValidRevision: revision,
        history: {
          canUndo: false,
          canRedo: false,
          undoDepth: 0,
          redoDepth: 0,
          retainedBytes: 0,
          retainedReceiptBytes: 0,
          revision,
          lastReconciliationReason: null,
        },
      },
      foundation: {
        documentId,
        revision,
        manifest: {
          schemaVersion: 1,
          parameters: [],
          variants: [],
          components: [],
        },
        keyframes: [],
      },
    });

    it("awaits an asynchronous intent factory at the mutation lane turn", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: current });
      const intent = vi.fn(async () => draft());

      await expect(applyDesignEditCached(workspaceId, frame, intent)).resolves.toMatchObject({
        result: null,
      });

      expect(intent).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations).toEqual(
        draft().operations,
      );
    });

    it("returns the existing null reply for an intentional no-op", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);

      await expect(applyDesignEditCached(workspaceId, frame, () => null)).resolves.toEqual({
        result: null,
      });

      expect(platformMocks.foundationOpen).not.toHaveBeenCalled();
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
    });

    it("reprepares an async intent against the refreshed generation on stale retry", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      const fresh = {
        ...current,
        frames: [{ ...frame, width: 1_600, sourceVersion: "a".repeat(24) }],
      };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction
        .mockRejectedValueOnce(new Error(
          "Design frame changed before the mutation: home.html. Re-read it and retry.",
        ))
        .mockResolvedValueOnce({ result: null, snapshot: fresh });
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:2"));
      const intent = vi.fn(() => {
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [{
            ...draft().operations[0]!,
            styles: { left: `${latest.width}px` },
          }],
        };
      });

      await applyDesignEditCached(workspaceId, frame, intent);

      expect(intent).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations[0]).toMatchObject({
        styles: { left: "1440px" },
      });
      expect(platformMocks.applyTransaction.mock.calls[1]![2].operations[0]).toMatchObject({
        styles: { left: "1600px" },
      });
    });

    it("recovers a preview before stale reprepare and keeps the next edit behind a retry no-op", async () => {
      const workspaceId = "ws_stale_retry_recovery";
      const current = snapshot();
      const frame = current.frames[0]!;
      const freshSourceVersion = "f".repeat(24);
      const fresh = {
        ...current,
        frames: [{ ...frame, width: 1_600, sourceVersion: freshSourceVersion }],
      };
      const events: string[] = [];
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, freshSourceVersion),
        opened("document:home", "home:2"),
      );
      platformMocks.readNavigation.mockResolvedValue({ ...current, preparation: {
        revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {},
      } });
      platformMocks.readSnapshot.mockImplementation(async () => {
        events.push("refresh");
        return fresh;
      });
      platformMocks.applyTransaction
        .mockImplementationOnce(async () => {
          events.push("apply:first");
          throw new Error("Design frame changed before the mutation: home.html. Re-read it and retry.");
        })
        .mockImplementationOnce(async () => {
          events.push("apply:later");
          return { result: null, snapshot: fresh };
        });
      let beginRecovery!: () => void;
      let finishRecovery!: () => void;
      const recoveryStarted = new Promise<void>((resolve) => { beginRecovery = resolve; });
      const recoveryGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
      const intent = vi.fn(() => {
        const firstAttempt = intent.mock.calls.length === 1;
        events.push(firstAttempt ? "prepare:first" : "prepare:retry");
        return firstAttempt ? draft() : null;
      });
      const pending = applyDesignEditCached(workspaceId, frame, intent, undefined, {
        recover: async ({ assertCurrent }) => {
          assertCurrent();
          events.push("recover:start");
          beginRecovery();
          await recoveryGate;
          assertCurrent();
          events.push("recover:complete");
        },
      });

      const firstStep = await Promise.race([
        recoveryStarted.then(() => "recovery"),
        pending.then(() => "settled", () => "settled"),
      ]);
      expect(firstStep).toBe("recovery");
      const laterIntent = vi.fn(() => {
        events.push("prepare:later");
        return draft();
      });
      const later = applyDesignEditCached(workspaceId, frame, laterIntent);
      expect(laterIntent).not.toHaveBeenCalled();
      finishRecovery();
      await expect(pending).resolves.toMatchObject({ result: null });
      await later;

      expect(events).toEqual([
        "prepare:first",
        "apply:first",
        "recover:start",
        "recover:complete",
        "refresh",
        "prepare:retry",
        "prepare:later",
        "apply:later",
      ]);
      expect(intent).toHaveBeenCalledTimes(2);
      expect(laterIntent).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
    });

    it("does not repaint or refresh after the owner changes during stale retry recovery", async () => {
      const workspaceId = "ws_stale_retry_recovery_owner";
      const current = { ...snapshot(), directoryId: "design-a" };
      const frame = current.frames[0]!;
      const fresh = {
        ...current,
        frames: [{ ...frame, sourceVersion: "f".repeat(24) }],
      };
      const replacement = { ...snapshot(), directoryId: "design-b" };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      observeDesignDirectory(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, fresh.frames[0]!.sourceVersion),
        opened("document:home", "home:2"),
      );
      platformMocks.readNavigation.mockResolvedValue({ ...current, preparation: {
        revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {},
      } });
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.applyTransaction
        .mockRejectedValueOnce(
          new Error("Design frame changed before the mutation: home.html. Re-read it and retry."),
        )
        .mockResolvedValueOnce({ result: null, snapshot: fresh });
      let beginRecovery!: () => void;
      let finishRecovery!: () => void;
      let repainted = false;
      const recoveryStarted = new Promise<void>((resolve) => { beginRecovery = resolve; });
      const recoveryGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
      const intent = vi.fn(() => draft());
      const pending = applyDesignEditCached(workspaceId, frame, intent, undefined, {
        recover: async ({ assertCurrent }) => {
          assertCurrent();
          beginRecovery();
          await recoveryGate;
          assertCurrent();
          repainted = true;
        },
      });

      const firstStep = await Promise.race([
        recoveryStarted.then(() => "recovery"),
        pending.then(() => "settled", () => "settled"),
      ]);
      expect(firstStep).toBe("recovery");
      designWorkspaceSnapshotCache.setData(workspaceId, replacement);
      observeDesignDirectory(workspaceId, replacement);
      finishRecovery();

      await expect(pending).rejects.toThrow("The active Design directory changed");
      expect(repainted).toBe(false);
      expect(intent).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
    });

    it("reprepares an async intent when the exact frame generation changes during preparation", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      const freshSourceVersion = "a".repeat(24);
      const fresh = {
        ...current,
        frames: [{ ...frame, sourceVersion: freshSourceVersion }],
      };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, freshSourceVersion),
        opened("document:home", "home:2"),
      );
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: fresh });
      let beginPreparation!: () => void;
      let finishPreparation!: () => void;
      const started = new Promise<void>((resolve) => { beginPreparation = resolve; });
      const waiting = new Promise<void>((resolve) => { finishPreparation = resolve; });
      const intent = vi.fn(async () => {
        if (intent.mock.calls.length === 1) {
          beginPreparation();
          await waiting;
        }
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [{
            ...draft().operations[0]!,
            styles: { left: latest.sourceVersion },
          }],
        };
      });

      const mutation = applyDesignEditCached(workspaceId, frame, intent);
      await started;
      designWorkspaceSnapshotCache.setData(workspaceId, fresh);
      finishPreparation();
      await mutation;

      expect(intent).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations[0]).toMatchObject({
        styles: { left: freshSourceVersion },
      });
    });

    it("reprepares when the exact frame generation changes while resolving the base revision", async () => {
      const current = snapshot([{ file: "home.html" }, { file: "other.html" }]);
      const frame = current.frames[0]!;
      const otherFrame = current.frames[1]!;
      const preparedSourceVersion = "a".repeat(24);
      const freshSourceVersion = "b".repeat(24);
      frame.sourceVersion = preparedSourceVersion;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: current });

      await applyDesignTransactionCached(workspaceId, otherFrame.file, {
        ...draft(),
        documentId: "document:other",
        baseRevision: "other:1",
      });

      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockClear();
      const fresh = structuredClone(current);
      fresh.frames[0]!.sourceVersion = freshSourceVersion;
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: fresh });
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:2"));
      let beginBaseRead!: () => void;
      let finishBaseRead!: () => void;
      const baseReadStarted = new Promise<void>((resolve) => {
        beginBaseRead = resolve;
      });
      const originalLoad = designFoundationCache.load.bind(designFoundationCache);
      let loadCount = 0;
      const loadSpy = vi.spyOn(designFoundationCache, "load").mockImplementation((key, fetcher, options) => {
        const loaded = originalLoad(key, fetcher, options);
        if (++loadCount !== 2) return loaded;
        return loaded.then((value) => new Promise<typeof value>((resolve) => {
          finishBaseRead = () => resolve(value);
          beginBaseRead();
        }));
      });
      const intent = vi.fn(() => {
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [{
            ...draft().operations[0]!,
            styles: { left: latest.sourceVersion },
          }],
        };
      });

      const mutation = applyDesignEditCached(workspaceId, frame, intent);
      try {
        await baseReadStarted;
        designWorkspaceSnapshotCache.setData(workspaceId, fresh);
        finishBaseRead();
        await mutation;
      } finally {
        finishBaseRead?.();
        loadSpy.mockRestore();
      }

      expect(intent).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations[0]).toMatchObject({
        styles: { left: freshSourceVersion },
      });
    });

    it("fences an async intent when its directory owner changes during preparation", async () => {
      const current = snapshot();
      current.directoryId = "design-a";
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      useDesignWorkspaceUiStore.getState().bindDirectory(workspaceId, "design-a");
      let startPreparation!: () => void;
      let finishPreparation!: () => void;
      const started = new Promise<void>((resolve) => { startPreparation = resolve; });
      const held = new Promise<void>((resolve) => { finishPreparation = resolve; });
      const intent = vi.fn(async (context?: { assertCurrent(): void }) => {
        startPreparation();
        await held;
        context?.assertCurrent();
        return draft();
      });

      const pending = applyDesignEditCached(workspaceId, frame, intent);
      await started;
      useDesignWorkspaceUiStore.getState().bindDirectory(workspaceId, "design-b");
      finishPreparation();

      await expect(pending).rejects.toThrow("The active Design directory changed");
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
    });

    it("recomputes the current reset factory after a stale transaction retry", async () => {
      const workspace = "ws_reset_lane";
      const sourceVersion = "1".repeat(24);
      const freshSourceVersion = "2".repeat(24);
      const component = {
        elements: [{ tag: "zd-option", attributes: [
          { name: "name", value: "label" },
          { name: "type", value: "text" },
          { name: "default", value: "Default" },
        ] }],
        reach: { label: "structure" as const },
        file: "components/card.html",
        frame: false,
      };
      const makeSnapshot = (version: string, part: string) => ({
        ...snapshot(),
        frames: [{ ...snapshot().frames[0]!, sourceVersion, instances: {
          key: version.slice(0, 16),
          components: { card: component },
          hosts: { host: { component: "card", attributes: { label: "Override" }, overrides: { [part]: "color: red" }, style: "width: 200px" } },
        } }].map((frame) => ({ ...frame, sourceVersion: version })),
      });
      const current = makeSnapshot(sourceVersion, "old-part");
      const fresh = makeSnapshot(freshSourceVersion, "new-part");
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspace, current);
      designFoundationCache.setData(designFoundationKey(workspace, frame.file, sourceVersion), opened("document:home", "home:1"));
      designFoundationCache.setData(designFoundationKey(workspace, frame.file, freshSourceVersion), opened("document:home", "home:2"));
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:2"));
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      let release!: () => void;
      const deferred = new Promise<void>((resolve) => { release = resolve; });
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      platformMocks.applyTransaction
        .mockImplementationOnce(async () => {
          started();
          await deferred;
          throw new Error("Design frame changed before the mutation: home.html. Re-read it and retry.");
        })
        .mockResolvedValueOnce({ result: null, snapshot: fresh });

      const pending = commitDesignInstanceAllOverridesReset(workspace, frame, "host");
      await startedPromise;
      designWorkspaceSnapshotCache.setData(workspace, fresh);
      release();
      await pending;

      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ attribute: "zd-style-old-part" }),
      ]));
      expect(platformMocks.applyTransaction.mock.calls[1]![2].operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ attribute: "zd-style-new-part" }),
      ]));
      expect(platformMocks.applyTransaction.mock.calls[1]![2].operations).not.toContainEqual(expect.objectContaining({ attribute: "zd-style-old-part" }));
    });

    it.each([
      {
        name: "ordinary to legacy",
        beforeVersion: "3".repeat(24),
        afterVersion: "4".repeat(24),
        beforeStyle: "position: relative; width: 200px",
        afterStyle: "position: absolute; left: 10px; top: 20px; transform: matrix(1, 0, 0, 1, 6, 8); width: 200px",
        expectsRuntime: true,
      },
      {
        name: "legacy to ordinary",
        beforeVersion: "5".repeat(24),
        afterVersion: "6".repeat(24),
        beforeStyle: "position: absolute; left: 10px; top: 20px; transform: matrix(1, 0, 0, 1, 6, 8); width: 200px",
        afterStyle: "position: relative; width: 200px",
        expectsRuntime: false,
      },
    ])("uses the generation restored by preceding deferred Undo for reset placement ($name)", async ({ beforeVersion, afterVersion, beforeStyle, afterStyle, expectsRuntime }) => {
      const workspace = `ws_reset_undo_${beforeVersion.slice(0, 2)}`;
      useDesignWorkspaceUiStore.getState().bindDirectory(workspace, "design-a");
      useDesignWorkspaceUiStore.getState().bindPages(workspace, "design-a", [{
        id: "page",
        title: "Home",
        folder: "",
        frameFiles: ["home.html"],
        frameIds: ["frame"],
      }]);
      const component = {
        elements: [],
        reach: {},
        file: "components/card.html",
        frame: false,
      };
      const makeSnapshot = (version: string, style: string) => ({
        ...snapshot(),
        frames: [{ ...snapshot().frames[0]!, pageId: "page", frameId: "frame", sourceVersion: version, instances: {
          key: version.slice(0, 16),
          components: { card: component },
          hosts: { host: { component: "card", attributes: {}, style } },
        } }],
      });
      const before = makeSnapshot(beforeVersion, beforeStyle);
      const after = makeSnapshot(afterVersion, afterStyle);
      const frame = before.frames[0]!;
      const runtime = {
        sourceVersion: afterVersion,
        getNodeDetails: vi.fn(async () => ({
          sourceVersion: afterVersion,
          oid: "host",
          tag: "div",
          name: "Host",
          text: null,
          selector: '[data-oid="host"]',
          visible: true,
          breadcrumb: [],
          rect: { x: 0, y: 0, width: 200, height: 100 },
          layout: { x: 10, y: 20, parentId: "parent", parentWidth: 400, parentHeight: 300, parentDisplay: "block", parentPosition: "relative", isContainingBlock: true },
          styles: { position: "absolute", left: "10px", top: "20px", right: "auto", bottom: "auto", transform: "matrix(1, 0, 0, 1, 6, 8)", transformOrigin: "0px 0px", width: "200px", height: "100px" },
          authoredStyleProperties: ["left", "top", "transform"],
          authoredStyles: { transform: { origin: "inline", value: "matrix(1, 0, 0, 1, 6, 8)" } },
        })),
      };
      designWorkspaceSnapshotCache.setData(workspace, before);
      for (const version of [beforeVersion, afterVersion])
        designFoundationCache.setData(designFoundationKey(workspace, frame.file, version), opened("document:home", `home:${version.slice(0, 1)}`));
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:latest"));
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: after });
      let releaseHistory!: () => void;
      let historyStarted!: () => void;
      const historyHeld = new Promise<void>((resolve) => { releaseHistory = resolve; });
      const historyBegan = new Promise<void>((resolve) => { historyStarted = resolve; });
      platformMocks.history.mockImplementation(async () => {
        historyStarted();
        await historyHeld;
        return { result: null, snapshot: after, historyFrame: after.frames[0] };
      });
      runtimeMocks.designFrameRuntime.mockReturnValue(runtime);
      runtimeMocks.waitForDesignFrameRuntime.mockResolvedValue(runtime);

      const undo = applyDesignHistoryCached(workspace, frame.file, "undo");
      await historyBegan;
      const reset = commitDesignInstanceAllOverridesReset(workspace, frame, "host");
      await Promise.resolve();
      expect(runtimeMocks.waitForDesignFrameRuntime).not.toHaveBeenCalled();
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
      releaseHistory();
      await Promise.all([undo, reset]);

      expect(designWorkspaceSnapshotCache.peekSnapshot(workspace).data?.frames[0]?.sourceVersion).toBe(afterVersion);
      expect(runtimeMocks.waitForDesignFrameRuntime).toHaveBeenCalledTimes(expectsRuntime ? 1 : 0);
      if (expectsRuntime) {
        expect(platformMocks.applyTransaction.mock.calls.at(-1)![2].operations).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "node.set-styles", styles: expect.objectContaining({ left: "16px", top: "28px" }) }),
        ]));
      }
    });

    it("recomputes legacy pins from the fresh source after a stale reset attempt", async () => {
      const workspace = "ws_reset_undo_retry";
      const oldVersion = "7".repeat(24);
      const freshVersion = "8".repeat(24);
      const component = { elements: [], reach: {}, file: "components/card.html", frame: false };
      const makeSnapshot = (version: string) => ({
        ...snapshot(),
        frames: [{ ...snapshot().frames[0]!, frameId: "frame", sourceVersion: version, instances: {
          key: version.slice(0, 16),
          components: { card: component },
          hosts: { host: { component: "card", attributes: {}, style: "position: absolute; left: 10px; top: 20px; transform: matrix(1, 0, 0, 1, 6, 8); width: 200px" } },
        } }],
      });
      const oldSnapshot = makeSnapshot(oldVersion);
      const freshSnapshot = makeSnapshot(freshVersion);
      const oldRuntime = { sourceVersion: oldVersion, getNodeDetails: vi.fn(async () => ({
        sourceVersion: oldVersion, oid: "host", tag: "div", name: "Host", text: null,
        selector: '[data-oid="host"]', visible: true, breadcrumb: [], rect: { x: 0, y: 0, width: 200, height: 100 },
        layout: { x: 10, y: 20, parentId: "parent", parentWidth: 400, parentHeight: 300, parentDisplay: "block", parentPosition: "relative", isContainingBlock: true },
        styles: { position: "absolute", left: "10px", top: "20px", right: "auto", bottom: "auto", transform: "matrix(1, 0, 0, 1, 6, 8)", transformOrigin: "0px 0px", width: "200px", height: "100px" },
        authoredStyleProperties: ["left", "top", "transform"], authoredStyles: { transform: { origin: "inline", value: "matrix(1, 0, 0, 1, 6, 8)" } },
      })) };
      const freshRuntime = { sourceVersion: freshVersion, getNodeDetails: vi.fn(async () => ({
        sourceVersion: freshVersion, oid: "host", tag: "div", name: "Host", text: null,
        selector: '[data-oid="host"]', visible: true, breadcrumb: [], rect: { x: 0, y: 0, width: 200, height: 100 },
        layout: { x: 10, y: 20, parentId: "parent", parentWidth: 400, parentHeight: 300, parentDisplay: "block", parentPosition: "relative", isContainingBlock: true },
        styles: { position: "absolute", left: "10px", top: "20px", right: "auto", bottom: "auto", transform: "matrix(1, 0, 0, 1, 20, 30)", transformOrigin: "0px 0px", width: "200px", height: "100px" },
        authoredStyleProperties: ["left", "top", "transform"], authoredStyles: { transform: { origin: "inline", value: "matrix(1, 0, 0, 1, 20, 30)" } },
      })) };
      let currentRuntime: typeof oldRuntime | typeof freshRuntime = oldRuntime;
      designWorkspaceSnapshotCache.setData(workspace, oldSnapshot);
      for (const version of [oldVersion, freshVersion])
        designFoundationCache.setData(designFoundationKey(workspace, "home.html", version), opened("document:home", `home:${version.slice(0, 1)}`));
      runtimeMocks.designFrameRuntime.mockImplementation(() => currentRuntime);
      runtimeMocks.waitForDesignFrameRuntime.mockImplementation(async () => currentRuntime);
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:latest"));
      platformMocks.readSnapshot.mockResolvedValue(freshSnapshot);
      let release!: () => void;
      let started!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const began = new Promise<void>((resolve) => { started = resolve; });
      platformMocks.applyTransaction
        .mockImplementationOnce(async () => {
          started();
          await held;
          throw new Error("Design frame changed before the mutation: home.html. Re-read it and retry.");
        })
        .mockResolvedValueOnce({ result: null, snapshot: freshSnapshot });

      const pending = commitDesignInstanceAllOverridesReset(workspace, oldSnapshot.frames[0]!, "host");
      await began;
      currentRuntime = freshRuntime;
      designWorkspaceSnapshotCache.setData(workspace, freshSnapshot);
      release();
      await pending;

      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "node.set-styles", styles: expect.objectContaining({ left: "16px", top: "28px" }) }),
      ]));
      expect(platformMocks.applyTransaction.mock.calls[1]![2].operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "node.set-styles", styles: expect.objectContaining({ left: "30px", top: "50px" }) }),
      ]));
      expect(platformMocks.applyTransaction.mock.calls[1]![2].operations).not.toContainEqual(expect.objectContaining({
        type: "node.set-styles", styles: expect.objectContaining({ left: "16px", top: "28px" }),
      }));
    });

    it("aborts reset after Undo removes its captured host", async () => {
      const workspace = "ws_reset_undo_missing_host";
      useDesignWorkspaceUiStore.getState().bindDirectory(workspace, "design-a");
      useDesignWorkspaceUiStore.getState().bindPages(workspace, "design-a", [{
        id: "page",
        title: "Home",
        folder: "",
        frameFiles: ["home.html"],
        frameIds: ["frame"],
      }]);
      const version = "9".repeat(24);
      const nextVersion = "a".repeat(24);
      const before = snapshot();
      before.frames[0] = { ...before.frames[0]!, pageId: "page", frameId: "frame", sourceVersion: version, instances: {
        key: version.slice(0, 16),
        components: {}, hosts: { host: { component: "card", attributes: {}, style: "width: 200px" } },
      } };
      const after = { ...snapshot(), frames: [{ ...snapshot().frames[0]!, pageId: "page", frameId: "frame", sourceVersion: nextVersion, instances: { key: nextVersion.slice(0, 16), components: {}, hosts: {} } }] };
      designWorkspaceSnapshotCache.setData(workspace, before);
      let releaseHistory!: () => void;
      let historyStarted!: () => void;
      const historyHeld = new Promise<void>((resolve) => { releaseHistory = resolve; });
      const historyBegan = new Promise<void>((resolve) => { historyStarted = resolve; });
      platformMocks.history.mockImplementation(async () => {
        historyStarted();
        await historyHeld;
        return { result: null, snapshot: after, historyFrame: after.frames[0] };
      });
      const undo = applyDesignHistoryCached(workspace, "home.html", "undo");
      await historyBegan;
      const reset = commitDesignInstanceAllOverridesReset(workspace, before.frames[0]!, "host");
      await Promise.resolve();
      expect(runtimeMocks.waitForDesignFrameRuntime).not.toHaveBeenCalled();
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
      releaseHistory();
      await undo;
      await expect(reset).rejects.toThrow(/no longer available/);
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
    });

    it("cancels a captured reset when its owner changes, but not when selection changes", async () => {
      const workspace = "ws_reset_owner_selection";
      const version = "b".repeat(24);
      const component = { elements: [], reach: {}, file: "components/card.html", frame: false };
      const current = { ...snapshot(), frames: [{ ...snapshot().frames[0]!, frameId: "frame", sourceVersion: version, instances: {
        key: version.slice(0, 16),
        components: { card: component },
        hosts: { host: { component: "card", attributes: {}, style: "position: absolute; transform: matrix(1, 0, 0, 1, 6, 8)" } },
      } }] };
      const details = {
        sourceVersion: version, oid: "host", tag: "div", name: "Host", text: null, selector: '[data-oid="host"]', visible: true, breadcrumb: [],
        rect: { x: 0, y: 0, width: 200, height: 100 },
        layout: { x: 0, y: 0, parentId: "parent", parentWidth: 400, parentHeight: 300, parentDisplay: "block", parentPosition: "relative", isContainingBlock: true },
        styles: { position: "absolute", left: "0px", top: "0px", right: "auto", bottom: "auto", transform: "matrix(1, 0, 0, 1, 6, 8)", transformOrigin: "0px 0px", width: "200px", height: "100px" },
        authoredStyleProperties: ["transform"], authoredStyles: { transform: { origin: "inline", value: "matrix(1, 0, 0, 1, 6, 8)" } },
      };
      const runtime = { sourceVersion: version, getNodeDetails: vi.fn(async () => details) };
      designWorkspaceSnapshotCache.setData(workspace, current);
      designFoundationCache.setData(designFoundationKey(workspace, "home.html", version), opened("document:home", "home:b"));
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:b"));
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: current });
      runtimeMocks.designFrameRuntime.mockReturnValue(runtime);
      let release!: () => void;
      runtimeMocks.waitForDesignFrameRuntime.mockReturnValue(new Promise((resolve) => { release = () => resolve(runtime); }));

      const pending = commitDesignInstanceAllOverridesReset(workspace, current.frames[0]!, "host");
      await vi.waitFor(() => expect(runtimeMocks.waitForDesignFrameRuntime).toHaveBeenCalledOnce());
      useDesignWorkspaceUiStore.getState().setSelection(workspace, "home.html", "other");
      release();
      await pending;
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeId: "host" }),
      ]));

      platformMocks.applyTransaction.mockReset();
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: current });
      runtimeMocks.waitForDesignFrameRuntime.mockReturnValue(new Promise((resolve) => { release = () => resolve(runtime); }));
      const cancelled = commitDesignInstanceAllOverridesReset(workspace, current.frames[0]!, "host");
      await vi.waitFor(() => expect(runtimeMocks.waitForDesignFrameRuntime).toHaveBeenCalledTimes(2));
      useDesignWorkspaceUiStore.getState().bindDirectory(workspace, "other-directory");
      release();
      await expect(cancelled).rejects.toThrow(/active Design directory changed/);
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
    });

    it("awaits an asynchronous intent factory at the mutation lane turn", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: current });
      const intent = vi.fn(async () => draft());

      await expect(applyDesignEditCached(workspaceId, frame, intent)).resolves.toMatchObject({
        result: null,
      });

      expect(intent).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations).toEqual(
        draft().operations,
      );
    });

    it("returns the existing null reply for an intentional no-op", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);

      await expect(applyDesignEditCached(workspaceId, frame, () => null)).resolves.toEqual({
        result: null,
      });

      expect(platformMocks.foundationOpen).not.toHaveBeenCalled();
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
    });

    it("reprepares an async intent against the refreshed generation on stale retry", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      const fresh = {
        ...current,
        frames: [{ ...frame, width: 1_600, sourceVersion: "a".repeat(24) }],
      };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction
        .mockRejectedValueOnce(new Error(
          "Design frame changed before the mutation: home.html. Re-read it and retry.",
        ))
        .mockResolvedValueOnce({ result: null, snapshot: fresh });
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:2"));
      const intent = vi.fn(() => {
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [{
            ...draft().operations[0]!,
            styles: { left: `${latest.width}px` },
          }],
        };
      });

      await applyDesignEditCached(workspaceId, frame, intent);

      expect(intent).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations[0]).toMatchObject({
        styles: { left: "1440px" },
      });
      expect(platformMocks.applyTransaction.mock.calls[1]![2].operations[0]).toMatchObject({
        styles: { left: "1600px" },
      });
    });

    it("recovers a preview before stale reprepare and keeps the next edit behind a retry no-op", async () => {
      const workspaceId = "ws_stale_retry_recovery";
      const current = snapshot();
      const frame = current.frames[0]!;
      const freshSourceVersion = "f".repeat(24);
      const fresh = {
        ...current,
        frames: [{ ...frame, width: 1_600, sourceVersion: freshSourceVersion }],
      };
      const events: string[] = [];
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, freshSourceVersion),
        opened("document:home", "home:2"),
      );
      platformMocks.readNavigation.mockResolvedValue({ ...current, preparation: {
        revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {},
      } });
      platformMocks.readSnapshot.mockImplementation(async () => {
        events.push("refresh");
        return fresh;
      });
      platformMocks.applyTransaction
        .mockImplementationOnce(async () => {
          events.push("apply:first");
          throw new Error("Design frame changed before the mutation: home.html. Re-read it and retry.");
        })
        .mockImplementationOnce(async () => {
          events.push("apply:later");
          return { result: null, snapshot: fresh };
        });
      let beginRecovery!: () => void;
      let finishRecovery!: () => void;
      const recoveryStarted = new Promise<void>((resolve) => { beginRecovery = resolve; });
      const recoveryGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
      const intent = vi.fn(() => {
        const firstAttempt = intent.mock.calls.length === 1;
        events.push(firstAttempt ? "prepare:first" : "prepare:retry");
        return firstAttempt ? draft() : null;
      });
      const pending = applyDesignEditCached(workspaceId, frame, intent, undefined, {
        recover: async ({ assertCurrent }) => {
          assertCurrent();
          events.push("recover:start");
          beginRecovery();
          await recoveryGate;
          assertCurrent();
          events.push("recover:complete");
        },
      });

      const firstStep = await Promise.race([
        recoveryStarted.then(() => "recovery"),
        pending.then(() => "settled", () => "settled"),
      ]);
      expect(firstStep).toBe("recovery");
      const laterIntent = vi.fn(() => {
        events.push("prepare:later");
        return draft();
      });
      const later = applyDesignEditCached(workspaceId, frame, laterIntent);
      expect(laterIntent).not.toHaveBeenCalled();
      finishRecovery();
      await expect(pending).resolves.toMatchObject({ result: null });
      await later;

      expect(events).toEqual([
        "prepare:first",
        "apply:first",
        "recover:start",
        "recover:complete",
        "refresh",
        "prepare:retry",
        "prepare:later",
        "apply:later",
      ]);
      expect(intent).toHaveBeenCalledTimes(2);
      expect(laterIntent).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
    });

    it("does not repaint or refresh after the owner changes during stale retry recovery", async () => {
      const workspaceId = "ws_stale_retry_recovery_owner";
      const current = { ...snapshot(), directoryId: "design-a" };
      const frame = current.frames[0]!;
      const fresh = {
        ...current,
        frames: [{ ...frame, sourceVersion: "f".repeat(24) }],
      };
      const replacement = { ...snapshot(), directoryId: "design-b" };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      observeDesignDirectory(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, fresh.frames[0]!.sourceVersion),
        opened("document:home", "home:2"),
      );
      platformMocks.readNavigation.mockResolvedValue({ ...current, preparation: {
        revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {},
      } });
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.applyTransaction
        .mockRejectedValueOnce(
          new Error("Design frame changed before the mutation: home.html. Re-read it and retry."),
        )
        .mockResolvedValueOnce({ result: null, snapshot: fresh });
      let beginRecovery!: () => void;
      let finishRecovery!: () => void;
      let repainted = false;
      const recoveryStarted = new Promise<void>((resolve) => { beginRecovery = resolve; });
      const recoveryGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
      const intent = vi.fn(() => draft());
      const pending = applyDesignEditCached(workspaceId, frame, intent, undefined, {
        recover: async ({ assertCurrent }) => {
          assertCurrent();
          beginRecovery();
          await recoveryGate;
          assertCurrent();
          repainted = true;
        },
      });

      const firstStep = await Promise.race([
        recoveryStarted.then(() => "recovery"),
        pending.then(() => "settled", () => "settled"),
      ]);
      expect(firstStep).toBe("recovery");
      designWorkspaceSnapshotCache.setData(workspaceId, replacement);
      observeDesignDirectory(workspaceId, replacement);
      finishRecovery();

      await expect(pending).rejects.toThrow("The active Design directory changed");
      expect(repainted).toBe(false);
      expect(intent).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
    });

    it("reprepares an async intent when the exact frame generation changes during preparation", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      const freshSourceVersion = "a".repeat(24);
      const fresh = {
        ...current,
        frames: [{ ...frame, sourceVersion: freshSourceVersion }],
      };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, freshSourceVersion),
        opened("document:home", "home:2"),
      );
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: fresh });
      let beginPreparation!: () => void;
      let finishPreparation!: () => void;
      const started = new Promise<void>((resolve) => { beginPreparation = resolve; });
      const waiting = new Promise<void>((resolve) => { finishPreparation = resolve; });
      const intent = vi.fn(async () => {
        if (intent.mock.calls.length === 1) {
          beginPreparation();
          await waiting;
        }
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [{
            ...draft().operations[0]!,
            styles: { left: latest.sourceVersion },
          }],
        };
      });

      const mutation = applyDesignEditCached(workspaceId, frame, intent);
      await started;
      designWorkspaceSnapshotCache.setData(workspaceId, fresh);
      finishPreparation();
      await mutation;

      expect(intent).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations[0]).toMatchObject({
        styles: { left: freshSourceVersion },
      });
    });

    it("reprepares when the exact frame generation changes while resolving the base revision", async () => {
      const current = snapshot([{ file: "home.html" }, { file: "other.html" }]);
      const frame = current.frames[0]!;
      const otherFrame = current.frames[1]!;
      const preparedSourceVersion = "a".repeat(24);
      const freshSourceVersion = "b".repeat(24);
      frame.sourceVersion = preparedSourceVersion;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: current });

      await applyDesignTransactionCached(workspaceId, otherFrame.file, {
        ...draft(),
        documentId: "document:other",
        baseRevision: "other:1",
      });

      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockClear();
      const fresh = structuredClone(current);
      fresh.frames[0]!.sourceVersion = freshSourceVersion;
      platformMocks.readSnapshot.mockResolvedValue(fresh);
      platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: fresh });
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:2"));
      let beginBaseRead!: () => void;
      let finishBaseRead!: () => void;
      const baseReadStarted = new Promise<void>((resolve) => {
        beginBaseRead = resolve;
      });
      const originalLoad = designFoundationCache.load.bind(designFoundationCache);
      let loadCount = 0;
      const loadSpy = vi.spyOn(designFoundationCache, "load").mockImplementation((key, fetcher, options) => {
        const loaded = originalLoad(key, fetcher, options);
        if (++loadCount !== 2) return loaded;
        return loaded.then((value) => new Promise<typeof value>((resolve) => {
          finishBaseRead = () => resolve(value);
          beginBaseRead();
        }));
      });
      const intent = vi.fn(() => {
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [{
            ...draft().operations[0]!,
            styles: { left: latest.sourceVersion },
          }],
        };
      });

      const mutation = applyDesignEditCached(workspaceId, frame, intent);
      try {
        await baseReadStarted;
        designWorkspaceSnapshotCache.setData(workspaceId, fresh);
        finishBaseRead();
        await mutation;
      } finally {
        finishBaseRead?.();
        loadSpy.mockRestore();
      }

      expect(intent).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]![2].operations[0]).toMatchObject({
        styles: { left: freshSourceVersion },
      });
    });

    it("fences an async intent when its directory owner changes during preparation", async () => {
      const current = snapshot();
      current.directoryId = "design-a";
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      useDesignWorkspaceUiStore.getState().bindDirectory(workspaceId, "design-a");
      let startPreparation!: () => void;
      let finishPreparation!: () => void;
      const started = new Promise<void>((resolve) => { startPreparation = resolve; });
      const held = new Promise<void>((resolve) => { finishPreparation = resolve; });
      const intent = vi.fn(async (context?: { assertCurrent(): void }) => {
        startPreparation();
        await held;
        context?.assertCurrent();
        return draft();
      });

      const pending = applyDesignEditCached(workspaceId, frame, intent);
      await started;
      useDesignWorkspaceUiStore.getState().bindDirectory(workspaceId, "design-b");
      finishPreparation();

      await expect(pending).rejects.toThrow("The active Design directory changed");
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
    });

    it.each(["ws_exact_move", "cloud://org-a/workspace-a"])(
      "retires measured movement while its metadata read is held in %s",
      async (owner) => {
        const current = snapshot();
        const frame = current.frames[0]!;
        designWorkspaceSnapshotCache.setData(owner, current);
        let finish!: (value: DesignFoundationOpenWire) => void;
        let active = true;
        platformMocks.foundationOpen.mockReturnValue(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        platformMocks.applyTransaction.mockResolvedValue({ result: null });
        const pending = applyDesignEditCached(owner, frame, draft(), {
          movementGuard: { sourceVersion: frame.sourceVersion },
          isCurrent: () => active,
        });
        await vi.waitFor(() =>
          expect(platformMocks.foundationOpen).toHaveBeenCalledOnce(),
        );
        active = false;
        const refused = expect(pending).rejects.toThrow(/changed|retired/);
        finish(opened("document:home", "home:1"));
        await refused;
        expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
      },
    );

    it("remeasures Ungroup when an inspector rotation confirms during its first measurement", async () => {
      const before = snapshot(), frame = before.frames[0]!;
      const after = structuredClone(before);
      after.frames[0]!.sourceVersion = "b".repeat(24);
      designWorkspaceSnapshotCache.setData(workspaceId, before);
      platformMocks.updateStyles.mockResolvedValue({ frame: after.frames[0], snapshot: after });
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:2"));
      platformMocks.applyTransaction.mockResolvedValue({ result: null });
      const measuredVersions: string[] = [];
      await runDesignMeasuredCommand(workspaceId, frame, () => true, async measured => {
        measuredVersions.push(measured.sourceVersion);
        if (measuredVersions.length === 1) {
          await updateDesignNodeStylesCached(workspaceId, { frame: frame.file, sourceVersion: frame.sourceVersion,
            nodeId: "group", styles: { rotate: "90deg" } });
        }
        await applyDesignEditCached(workspaceId, measured, draft(), {
          movementGuard: { sourceVersion: measured.sourceVersion }, isCurrent: () => true,
        });
      });
      expect(measuredVersions).toEqual([frame.sourceVersion, after.frames[0]!.sourceVersion]);
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction.mock.calls[0]?.at(-1)).toMatchObject({ sourceVersion: after.frames[0]!.sourceVersion });
    });

    it("lets an undo pressed while the command still measures take the command back", async () => {
      const current = snapshot(), frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:1"));
      const operations: string[] = [];
      platformMocks.applyTransaction.mockImplementation(async () => { operations.push("group"); return { result: null, snapshot: current }; });
      platformMocks.history.mockImplementation(async () => { operations.push("undo"); return { result: null, snapshot: current }; });
      let measured!: () => void;
      let selecting: { explicit?: false } | undefined;
      const grouping = runDesignMeasuredCommand(workspaceId, frame, () => true, async (fresh) => {
        await new Promise<void>((resolve) => { measured = resolve; });
        await applyDesignEditCached(workspaceId, fresh, draft());
        selecting = designSelectsWhatItMade(workspaceId);
      });
      await vi.waitFor(() => expect(measured).toBeTypeOf("function"));
      const undo = applyDesignHistoryCached(workspaceId, frame.file, "undo");
      measured();
      await Promise.all([grouping, undo]);
      expect(operations).toEqual(["group", "undo"]);
      expect(selecting).toEqual({ explicit: false });
      expect(designSelectsWhatItMade(workspaceId)).toEqual({});
    });

    it("refuses a foreign generation and never retries a submitted grouping transaction", async () => {
      const before = snapshot(), frame = before.frames[0]!;
      const foreign = structuredClone(before);
      foreign.frames[0]!.sourceVersion = "f".repeat(24);
      designWorkspaceSnapshotCache.setData(workspaceId, before);
      const measure = vi.fn(async () => {
        designWorkspaceSnapshotCache.setData(workspaceId, foreign);
        await applyDesignEditCached(workspaceId, frame, draft(), {
          movementGuard: { sourceVersion: frame.sourceVersion }, isCurrent: () => true,
        });
      });
      await expect(runDesignMeasuredCommand(workspaceId, frame, () => true, measure)).rejects.toThrow(/frame changed/);
      expect(measure).toHaveBeenCalledOnce();
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();

      designWorkspaceSnapshotCache.setData(workspaceId, before);
      platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:1"));
      platformMocks.applyTransaction.mockRejectedValue(new Error("Connection closed"));
      await expect(runDesignMeasuredCommand(workspaceId, frame, () => true, async measured => {
        await applyDesignEditCached(workspaceId, measured, draft(), {
          movementGuard: { sourceVersion: measured.sourceVersion }, isCurrent: () => true,
        });
      })).rejects.toThrow("Connection closed");
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
    });

    it("does not replay measured geometry against a fresh source revision", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockRejectedValue(
        new Error(
          "Design frame changed before the mutation: home.html. Re-read it and retry.",
        ),
      );
      platformMocks.readSnapshot.mockResolvedValue(current);
      await expect(
        applyDesignEditCached(workspaceId, frame, draft(), {
          movementGuard: { sourceVersion: frame.sourceVersion },
          isCurrent: () => true,
        }),
      ).rejects.toThrow(/changed/);
      expect(platformMocks.applyTransaction).toHaveBeenCalledOnce();
      expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
    });

    it.each([
      ["ws_restored", "outside edit"],
      ["ws_restored", "local save"],
      ["cloud://org-a/workspace-a", "outside edit"],
      ["cloud://org-a/workspace-a", "local save"],
    ] as const)(
      "opens the restored document before Delete in %s after %s",
      async (owner, previous) => {
        const original = lazySnapshot(["home.html"], "home.html"), frame = original.frames[0]!;
        const key = designFoundationKey(owner, frame.file, frame.sourceVersion);
        const sibling = designFoundationKey(owner, "other.html", frame.sourceVersion);
        designWorkspaceSnapshotCache.setData(owner, original);
        designFoundationCache.setData(sibling, opened("document:other", "other:1"));
        const changed = structuredClone(original);
        changed.frames[0]!.sourceVersion = "b".repeat(24);
        if (previous === "local save") {
          designFoundationCache.setData(key, opened("document:home", "home:1"));
          platformMocks.applyTransaction.mockResolvedValueOnce({ snapshot: changed, result: {
            revision: "home:2", receipt: { beforeRevision: "home:1", afterRevision: "home:2" },
          } });
          await applyDesignEditCached(owner, frame, draft());
          platformMocks.applyTransaction.mockClear();
        } else {
          // The document read sees the outside edit before the canvas switches keys.
          platformMocks.foundationOpen.mockResolvedValueOnce(opened("document:home", "home:2"));
          await designFoundationCache.load(key, () => fetchDesignFoundation(key));
          designWorkspaceSnapshotCache.setData(owner, changed);
        }
        platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:1"));
        applyDesignFramesChange(owner, { directoryId: original.directoryId!, frames: [frame.file], sequence: 2, catalog: false, all: false });
        designWorkspaceSnapshotCache.setData(owner, original);
        platformMocks.applyTransaction.mockResolvedValue({ result: null });

        await applyDesignEditCached(owner, frame, { ...draft(), operations: [
          { type: "node.delete", nodeId: "heading", operationId: "delete" },
        ] });

        expect(platformMocks.applyTransaction.mock.calls.map(call => call[2].baseRevision)).toEqual(["home:1"]);
        expect(designFoundationCache.peekSnapshot(sibling).invalidationVersion).toBe(0);
      },
    );

    it("waits for the receipt when a notice overtakes a save, then retires the previous document", async () => {
      const before = lazySnapshot(["home.html"], "home.html"), frame = before.frames[0]!;
      const key = designFoundationKey(workspaceId, frame.file, frame.sourceVersion);
      const saved = structuredClone(before);
      saved.frames[0]!.sourceVersion = "b".repeat(24);
      designWorkspaceSnapshotCache.setData(workspaceId, before);
      designFoundationCache.setData(key, opened("document:home", "home:1"));
      const release = deferred<void>();
      platformMocks.applyTransaction.mockImplementationOnce(async () => {
        await release.promise;
        return { snapshot: saved, result: {
          revision: "home:2", receipt: { beforeRevision: "home:1", afterRevision: "home:2" },
        } };
      });
      const save = applyDesignEditCached(workspaceId, frame, draft());
      await vi.waitFor(() => expect(platformMocks.applyTransaction).toHaveBeenCalledOnce());
      applyDesignFramesChange(workspaceId, { directoryId: before.directoryId!, frames: [frame.file], sequence: 1, catalog: false, all: false });
      const during = designFoundationCache.peekSnapshot(key);
      release.resolve();
      await save;
      expect(during.invalidationVersion).toBe(0);
      expect(designFoundationCache.peekSnapshot(key).invalidationVersion).toBe(1);
    });

    it.each([
      ["save, read pending", false, "home:2", "home:2", 1],
      ["save, read complete", true, "home:2", "home:2", 1],
      ["save then outside restore", false, "home:2", "home:1", 2],
      ["outside revision, read complete", true, "home:3", "home:3", 2],
      ["outside revision, read pending", false, "home:3", "home:3", 2],
      ["no receipt", true, "home:1", "home:3", 2],
    ] as const)(
      "checks one notice against the save receipt before Delete (%s)",
      async (scenario, ready, readRevision, current, reads) => {
        const before = lazySnapshot(["home.html"], "home.html"), frame = before.frames[0]!;
        const saved = structuredClone(before), next = saved.frames[0]!;
        next.sourceVersion = "b".repeat(24);
        designWorkspaceSnapshotCache.setData(workspaceId, before);
        designFoundationCache.setData(designFoundationKey(workspaceId, frame.file, frame.sourceVersion), opened("document:home", "home:1"));
        platformMocks.applyTransaction.mockResolvedValueOnce({ snapshot: saved, result: scenario === "no receipt" ? null : {
          revision: "home:2", receipt: { beforeRevision: "home:1", afterRevision: "home:2" },
        } }).mockResolvedValue({ result: null });
        await applyDesignEditCached(workspaceId, frame, draft());

        const key = designFoundationKey(workspaceId, next.file, next.sourceVersion);
        const pending = deferred<DesignFoundationOpenWire>();
        // An outside write between the save and its notice can restore the old
        // file, or change the revision under the same rendered source key.
        const answer = opened("document:home", readRevision);
        platformMocks.foundationOpen.mockReturnValueOnce(pending.promise)
          .mockResolvedValue(opened("document:home", current));
        const read = designFoundationCache.load(key, () => fetchDesignFoundation(key));
        await vi.waitFor(() => expect(platformMocks.foundationOpen).toHaveBeenCalledOnce());
        if (ready) {
          pending.resolve(answer);
          await read;
        }
        applyDesignFramesChange(workspaceId, { directoryId: saved.directoryId!, frames: [next.file], sequence: 1, catalog: false, all: false });
        // Even a notice just after our save must still prepare the frame.
        expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.preparation?.current).toEqual([]);
        const shown = current === "home:1" ? before : saved;
        designWorkspaceSnapshotCache.setData(workspaceId, shown);
        pending.resolve(answer);
        await read;
        await applyDesignEditCached(workspaceId, shown.frames[0]!, { ...draft(), operations: [
          { type: "node.delete", nodeId: "heading", operationId: "delete" },
        ] });

        expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(reads);
        expect(platformMocks.applyTransaction.mock.calls.map(call => call[2].baseRevision)).toEqual(["home:1", current]);
      },
    );

    it.each(["ws_rejected", "cloud://org-a/workspace-a"])(
      "reopens the document on a refused Delete even when the snapshot still shows the same source in %s",
      async (owner) => {
        const current = snapshot(), frame = current.frames[0]!;
        designWorkspaceSnapshotCache.setData(owner, current);
        const key = designFoundationKey(owner, frame.file, frame.sourceVersion);
        designFoundationCache.setData(key, opened("document:home", "home:2"));
        platformMocks.readSnapshot.mockResolvedValue(current);
        platformMocks.foundationOpen.mockResolvedValue(opened("document:home", "home:1"));
        platformMocks.applyTransaction.mockImplementation(async (_workspace, _frame, edit) => {
          if (edit.baseRevision !== "home:1")
            throw new Error("Design document document:home changed: expected home:2, current home:1.");
          return { result: null };
        });

        await applyDesignEditCached(owner, frame, { ...draft(), operations: [
          { type: "node.delete", nodeId: "heading", operationId: "delete" },
        ] });

        expect(platformMocks.applyTransaction.mock.calls.map(call => call[2].baseRevision)).toEqual(["home:2", "home:1"]);
        expect(platformMocks.foundationOpen).toHaveBeenCalledOnce();
        expect(designFoundationCache.peekSnapshot(key).data?.summary.revision).toBe("home:1");
      },
    );

    it.each([
      ["ws_revision", "before"],
      ["ws_revision", "after"],
      ["cloud://org-a/workspace-a", "before"],
      ["cloud://org-a/workspace-a", "after"],
    ])("refreshes a measured save in %s when the document reply came %s the outside change notification",
      async (owner, timing) => {
        const before = snapshot(), frame = before.frames[0]!;
        const changed = structuredClone(before);
        changed.frames[0]!.sourceVersion = "b".repeat(24);
        designWorkspaceSnapshotCache.setData(owner, before);
        const key = designFoundationKey(owner, frame.file, frame.sourceVersion);
        let finish!: (value: DesignFoundationOpenWire) => void;
        platformMocks.foundationOpen
          .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
          .mockResolvedValueOnce(opened("document:home", "home:1"));
        const reading = designFoundationCache.load(key, () => fetchDesignFoundation(key));
        await vi.waitFor(() => expect(platformMocks.foundationOpen).toHaveBeenCalledOnce());
        if (timing === "after") designWorkspaceSnapshotCache.setData(owner, changed);
        finish(opened("document:home", "home:2"));
        await reading;
        if (timing === "before") designWorkspaceSnapshotCache.setData(owner, changed);
        designWorkspaceSnapshotCache.setData(owner, before);
        platformMocks.applyTransaction
          .mockRejectedValueOnce(new Error("Design document document:home changed: expected home:2, current home:1."))
          .mockResolvedValueOnce({ result: null });
        await applyDesignEditCached(owner, frame, draft(), {
          movementGuard: { sourceVersion: frame.sourceVersion }, isCurrent: () => true,
        });
        expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(2);
        const calls = platformMocks.applyTransaction.mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[0]![2].baseRevision).toBe("home:2");
        expect(calls[1]).toEqual([owner, frame.file, { ...calls[0]![2], baseRevision: "home:1" }, false, { sourceVersion: frame.sourceVersion }]);
        expect(designFoundationCache.peekSnapshot(key).data?.summary.revision).toBe("home:1");
      },
    );

    it.each(["changed source", "second refusal"])(
      "stops a measured revision retry on a %s",
      async (reason) => {
        const before = snapshot(), frame = before.frames[0]!;
        designWorkspaceSnapshotCache.setData(workspaceId, before);
        const key = designFoundationKey(workspaceId, frame.file, frame.sourceVersion);
        designFoundationCache.setData(key, opened("document:home", "home:1"));
        platformMocks.applyTransaction.mockRejectedValue(
          new Error("Design document document:home changed: expected home:1, current home:2."),
        );
        platformMocks.foundationOpen.mockImplementationOnce(async () => {
          if (reason === "changed source") {
            const after = structuredClone(before);
            after.frames[0]!.sourceVersion = "b".repeat(24);
            designWorkspaceSnapshotCache.setData(workspaceId, after);
          }
          return opened("document:home", "home:2");
        });
        await expect(applyDesignEditCached(workspaceId, frame, draft(), {
          movementGuard: { sourceVersion: frame.sourceVersion }, isCurrent: () => true,
        })).rejects.toThrow(/changed/);
        expect(platformMocks.foundationOpen).toHaveBeenCalledOnce();
        expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(reason === "changed source" ? 1 : 2);
      },
    );

    it("joins the exact in-flight document read before committing the original targets once", async () => {
      const current = snapshot([
        { file: "home.html" },
        { file: "pricing.html" },
      ]);
      const frame = current.frames[0]!;
      const key = designFoundationKey(
        workspaceId,
        frame.file,
        frame.sourceVersion,
      );
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(
          workspaceId,
          "pricing.html",
          current.frames[1]!.sourceVersion,
        ),
        opened("document:pricing", "pricing:1"),
      );
      let finishRead!: (value: DesignFoundationOpenWire) => void;
      platformMocks.foundationOpen.mockReturnValue(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      );
      platformMocks.applyTransaction.mockResolvedValue({ result: null });
      const projection = designFoundationCache.load(key, () =>
        fetchDesignFoundation(key),
      );
      const intent = draft();
      const edit = applyDesignEditCached(workspaceId, frame, intent);

      await vi.waitFor(() =>
        expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(1),
      );
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
      expect(designFoundationCache.getSnapshot(key).data).toBeUndefined();
      finishRead(opened("document:home", "home:1"));
      await Promise.all([projection, edit]);

      expect(platformMocks.foundationOpen).toHaveBeenCalledExactlyOnceWith(
        workspaceId,
        "home.html",
      );
      expect(platformMocks.applyTransaction).toHaveBeenCalledExactlyOnceWith(
        workspaceId,
        "home.html",
        {
          ...intent,
          documentId: "document:home",
          baseRevision: "home:1",
        },
      );
    });

    it("builds a queued edit from the geometry the preceding edit confirmed", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      const widened = {
        ...current,
        frames: [{ ...frame, width: 1_600, sourceVersion: "a".repeat(24) }],
      };
      platformMocks.foundationOpen.mockResolvedValue(
        opened("document:home", "home:2"),
      );
      let finishFirst!: () => void;
      platformMocks.applyTransaction
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishFirst = () => resolve({ result: null, snapshot: widened });
            }),
        )
        .mockResolvedValueOnce({ result: null, snapshot: widened });
      // W and H commit back to back, before the first save replies. Each edit
      // merges only its own axis into the frame the lane has confirmed.
      const resize = (key: "width" | "height", value: number) => () => {
        const latest = designWorkspaceSnapshotCache
          .peekSnapshot(workspaceId)
          .data!.frames.find((candidate) => candidate.file === frame.file)!;
        return {
          ...draft(),
          operations: [
            {
              operationId: `geometry:${key}`,
              type: "frame.set-geometry" as const,
              frame: frame.file,
              geometry: {
                x: latest.x,
                y: latest.y,
                z: latest.z,
                width: latest.width,
                height: latest.height,
                [key]: value,
              },
            },
          ],
        };
      };
      const first = applyDesignEditCached(
        workspaceId,
        frame,
        resize("width", 1_600),
      );
      const second = applyDesignEditCached(
        workspaceId,
        frame,
        resize("height", 1_000),
      );
      await vi.waitFor(() =>
        expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(1),
      );
      finishFirst();
      await Promise.all([first, second]);
      expect(
        platformMocks.applyTransaction.mock.calls[1]![2].operations[0].geometry,
      ).toMatchObject({ width: 1_600, height: 1_000 });
    });

    it("keeps a metadata wait ahead of Undo in the workspace mutation lane", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      let finishRead!: (value: DesignFoundationOpenWire) => void;
      platformMocks.foundationOpen.mockReturnValue(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      );
      const operations: string[] = [];
      platformMocks.applyTransaction.mockImplementation(async () => {
        operations.push("edit");
        return { result: null, snapshot: current };
      });
      platformMocks.history.mockImplementation(async () => {
        operations.push("undo");
        return { result: null, snapshot: current };
      });

      const edit = applyDesignEditCached(workspaceId, frame, draft());
      const undo = applyDesignHistoryCached(workspaceId, frame.file, "undo");
      await vi.waitFor(() =>
        expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(1),
      );
      expect(platformMocks.history).not.toHaveBeenCalled();
      finishRead(opened("document:home", "home:1"));
      await Promise.all([edit, undo]);
      expect(operations).toEqual(["edit", "undo"]);
    });

    it("isolates same-named files in another workspace without blocking its ready edit", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      const otherWorkspaceId = "ws_other_edit";
      for (const owner of [workspaceId, otherWorkspaceId])
        designWorkspaceSnapshotCache.setData(owner, current);
      designFoundationCache.setData(
        designFoundationKey(otherWorkspaceId, frame.file, frame.sourceVersion),
        opened("document:other", "other:1"),
      );
      let finishRead!: (value: DesignFoundationOpenWire) => void;
      platformMocks.foundationOpen.mockReturnValue(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      );
      platformMocks.applyTransaction.mockResolvedValue({ result: null });
      const pending = applyDesignEditCached(workspaceId, frame, draft());
      await applyDesignEditCached(otherWorkspaceId, frame, draft());
      expect(platformMocks.applyTransaction).toHaveBeenCalledExactlyOnceWith(
        otherWorkspaceId,
        frame.file,
        expect.objectContaining({
          documentId: "document:other",
          baseRevision: "other:1",
        }),
      );
      finishRead(opened("document:home", "home:1"));
      await pending;
      expect(platformMocks.applyTransaction).toHaveBeenLastCalledWith(
        workspaceId,
        frame.file,
        expect.objectContaining({
          documentId: "document:home",
          baseRevision: "home:1",
        }),
      );
      expect(platformMocks.foundationOpen).toHaveBeenCalledExactlyOnceWith(
        workspaceId,
        frame.file,
      );
    });

    it("opens the generation confirmed by a preceding style edit instead of a captured old projection", async () => {
      const current = snapshot();
      const frame = current.frames[0]!;
      const next = {
        ...current,
        frames: [{ ...frame, sourceVersion: "a".repeat(24) }],
      };
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.updateStyles.mockResolvedValue({
        mutation: {
          changed: true,
          frame: {
            ...next.frames[0],
            source: "<main></main>",
            srcDoc: "<main></main>",
            tree: [],
          },
          lint: next.lint,
        },
        snapshot: next,
        foundationRevision: { before: "home:1", after: "home:2" },
      });
      platformMocks.foundationOpen.mockResolvedValue(
        opened("document:home", "home:2"),
      );
      platformMocks.applyTransaction.mockResolvedValue({ result: null });

      await Promise.all([
        updateDesignNodeStylesCached(workspaceId, {
          frame: frame.file,
          nodeId: "hero",
          sourceVersion: frame.sourceVersion,
          styles: { width: "320px" },
        }),
        applyDesignEditCached(workspaceId, frame, draft()),
      ]);

      expect(platformMocks.applyTransaction).toHaveBeenCalledExactlyOnceWith(
        workspaceId,
        frame.file,
        expect.objectContaining({ baseRevision: "home:2" }),
      );
      expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(1);
      expect(
        designFoundationCache.getSnapshot(
          designFoundationKey(
            workspaceId,
            frame.file,
            next.frames[0]!.sourceVersion,
          ),
        ).data?.summary.revision,
      ).toBe("home:2");
    });

    it("reuses a warm exact projection without introducing another read", async () => {
      const frame = snapshot().frames[0]!;
      designFoundationCache.setData(
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockResolvedValue({ result: null });
      await applyDesignEditCached(workspaceId, frame, draft());
      expect(platformMocks.foundationOpen).not.toHaveBeenCalled();
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(1);
    });

    it("reports a real metadata failure without writing and allows the next edit to recover", async () => {
      const frame = snapshot().frames[0]!;
      platformMocks.foundationOpen
        .mockRejectedValueOnce(new Error("Document read failed."))
        .mockResolvedValue(opened("document:home", "home:1"));
      platformMocks.applyTransaction.mockResolvedValue({ result: null });
      await expect(
        applyDesignEditCached(workspaceId, frame, draft()),
      ).rejects.toThrow("Document read failed.");
      expect(platformMocks.applyTransaction).not.toHaveBeenCalled();
      await applyDesignEditCached(workspaceId, frame, draft());
      expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(2);
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(1);
    });

    it("does not replay a write with an ambiguous transport failure after metadata becomes ready", async () => {
      const frame = snapshot().frames[0]!;
      platformMocks.foundationOpen.mockResolvedValue(
        opened("document:home", "home:1"),
      );
      platformMocks.applyTransaction.mockRejectedValue(
        new Error("Request timeout: WORKSPACE_REQUEST"),
      );
      await expect(
        applyDesignEditCached(workspaceId, frame, draft()),
      ).rejects.toThrow("Request timeout: WORKSPACE_REQUEST");
      expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(1);
      expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
    });
  });

  it("does not supersede a cold snapshot already queued for the first bridge connection", async () => {
    const workspaceId = "ws_cold_bridge_connect";
    let finishFirstRead: (value: DesignWorkspaceSnapshotWire) => void = () => {
      throw new Error("The first Design snapshot read did not start.");
    };
    platformMocks.readSnapshot
      .mockImplementationOnce(
        () =>
          new Promise<DesignWorkspaceSnapshotWire>((resolve) => {
            finishFirstRead = resolve;
          }),
      )
      .mockResolvedValue(snapshot());

    const first = designWorkspaceSnapshotCache.load(workspaceId, () =>
      platformMocks.readSnapshot(workspaceId),
    );
    await vi.waitFor(() => {
      expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(1);
    });

    bridgeMocks.connectedListener?.({} as never, { initial: false });
    const observedInvalidation = designWorkspaceSnapshotCache.load(
      workspaceId,
      () => platformMocks.readSnapshot(workspaceId),
    );
    finishFirstRead(snapshot());

    await Promise.all([first, observedInvalidation]);

    expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(1);
    expect(
      designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data,
    ).toBeDefined();
  });

  it("recovers a cold idempotent snapshot read from one transient engine timeout", async () => {
    const expected = snapshot();
    platformMocks.readSnapshot
      .mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"))
      .mockResolvedValueOnce(expected);

    await expect(
      fetchDesignWorkspaceSnapshot("ws_cold_timeout"),
    ).resolves.toEqual(expected);
    expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(2);
  });

  it("retains the confirmed canvas during a partial native save and recovers on the next file event", async () => {
    const workspaceId = "ws_native_save";
    const confirmed = snapshot();
    const repaired = snapshot([{ file: "welcome.html" }]);
    platformMocks.readSnapshot.mockResolvedValueOnce(confirmed)
      .mockRejectedValueOnce(new Error("Design canvas metadata contains invalid JSON."))
      .mockResolvedValueOnce(repaired);
    await fetchDesignWorkspaceSnapshot(workspaceId);
    const previous = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    applyDesignWorkspaceRefreshVersion(workspaceId, 1);
    await expect(refreshDesignWorkspaceSnapshot(workspaceId)).rejects.toThrow(/invalid JSON/);
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).toBe(previous);
    expect(designWorkspaceSnapshotCache.peekSnapshot("another-workspace").data).toBeUndefined();
    applyDesignWorkspaceRefreshVersion(workspaceId, 2);
    await refreshDesignWorkspaceSnapshot(workspaceId);
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[0].file).toBe("welcome.html");
  });

  it("re-reads a stale generation and replays the rejected mutation once", async () => {
    const workspaceId = "ws_stale_generation_retry";
    const stale = snapshot();
    const staleFrame = stale.frames[0]!;
    const freshSourceVersion = "f".repeat(24);
    const fresh = {
      ...snapshot(),
      frames: [{ ...staleFrame, sourceVersion: freshSourceVersion }],
    };
    const committed = {
      ...snapshot(),
      frames: [{ ...staleFrame, sourceVersion: "a".repeat(24) }],
    };
    designWorkspaceSnapshotCache.setData(workspaceId, stale);
    // Ordinary navigation can carry the old image as a cover; a rejected
    // write must still read a fresh, authoritative source generation.
    platformMocks.readNavigation.mockResolvedValue({ ...stale, preparation: {
      revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {},
    } });
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.readSnapshot.mockResolvedValue(fresh);
    platformMocks.updateStyles
      .mockRejectedValueOnce(
        new Error(
          "Design frame changed before the mutation: home.html. Re-read it and retry.",
        ),
      )
      .mockImplementationOnce(async (_workspaceId, input) => {
        // The replay must carry the freshly confirmed generation, not the
        // stale lineage-resolved one that was just rejected.
        expect(input.sourceVersion).toBe(freshSourceVersion);
        return {
          mutation: {
            changed: true,
            frame: {
              ...committed.frames[0]!,
              source: "<main></main>",
              srcDoc: "<main></main>",
              tree: [],
            },
            lint: committed.lint,
          },
          snapshot: committed,
          foundationRevision: { before: "revision:1", after: "revision:2" },
        };
      });

    const mutation = await updateDesignNodeStylesCached(workspaceId, {
      frame: staleFrame.file,
      nodeId: "hero",
      sourceVersion: staleFrame.sourceVersion,
      styles: { color: "red" },
    });

    expect(mutation.changed).toBe(true);
    expect(platformMocks.updateStyles).toHaveBeenCalledTimes(2);
    expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(1);
    expect(
      designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[0]
        ?.sourceVersion,
    ).toBe("a".repeat(24));
  });

  it("does not publish or retry a stale source refresh after the directory owner changes", async () => {
    const workspaceId = "ws_stale_refresh_owner";
    const stale = { ...snapshot(), directoryId: "design-a" };
    const staleFrame = stale.frames[0]!;
    const fresh = {
      ...stale,
      frames: [{ ...staleFrame, sourceVersion: "f".repeat(24) }],
    };
    const replacement = { ...snapshot(), directoryId: "design-b" };
    designWorkspaceSnapshotCache.setData(workspaceId, stale);
    observeDesignDirectory(workspaceId, stale);
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.updateStyles.mockRejectedValueOnce(
      new Error("Design frame changed before the mutation: home.html. Re-read it and retry."),
    );
    let releaseRefresh!: (value: DesignWorkspaceSnapshotWire) => void;
    platformMocks.readSnapshot.mockReturnValueOnce(
      new Promise((resolve) => { releaseRefresh = resolve; }),
    );

    const mutation = updateDesignNodeStylesCached(workspaceId, {
      frame: staleFrame.file,
      sourceVersion: staleFrame.sourceVersion,
      nodeId: "hero",
      styles: { color: "red" },
    });
    await vi.waitFor(() => expect(platformMocks.readSnapshot).toHaveBeenCalledOnce());
    designWorkspaceSnapshotCache.setData(workspaceId, replacement);
    observeDesignDirectory(workspaceId, replacement);
    releaseRefresh(fresh);

    await expect(mutation).rejects.toThrow("The active Design directory changed");
    expect(platformMocks.updateStyles).toHaveBeenCalledOnce();
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).toBe(replacement);
    expect(useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId]?.directoryId).toBe("design-b");
  });

  it("serializes rapid history around an interleaved edit that refreshes a stale source", async () => {
    const workspaceId = "ws_stale_history_lane";
    const stale = snapshot();
    const staleFrame = stale.frames[0]!;
    const freshSourceVersion = "f".repeat(24);
    const fresh = { ...snapshot(), frames: [{ ...staleFrame, sourceVersion: freshSourceVersion }] };
    const committed = { ...snapshot(), frames: [{ ...staleFrame, sourceVersion: "a".repeat(24) }] };
    designWorkspaceSnapshotCache.setData(workspaceId, stale);
    platformMocks.readNavigation.mockResolvedValue({ ...stale, preparation: {
      revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {},
    } });
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.readSnapshot.mockResolvedValue(fresh);

    let releaseUndo!: (reply: { result: null }) => void;
    platformMocks.history
      .mockReturnValueOnce(new Promise((resolve) => { releaseUndo = resolve; }))
      .mockResolvedValue({ result: null });
    platformMocks.updateStyles
      .mockRejectedValueOnce(new Error("Design frame changed before the mutation: home.html. Re-read it and retry."))
      .mockImplementationOnce(async (_workspaceId, input) => {
        expect(input.sourceVersion).toBe(freshSourceVersion);
        return {
          mutation: {
            changed: true,
            frame: { ...committed.frames[0]!, source: "<main></main>", srcDoc: "<main></main>", tree: [] },
            lint: committed.lint,
          },
          snapshot: committed,
        };
      });

    const undo = applyDesignHistoryCached(workspaceId, staleFrame.file, "undo");
    await vi.waitFor(() => expect(platformMocks.history).toHaveBeenCalledOnce());
    const edit = updateDesignNodeStylesCached(workspaceId, {
      frame: staleFrame.file, nodeId: "hero", sourceVersion: staleFrame.sourceVersion, styles: { color: "red" },
    });
    const redo = applyDesignHistoryCached(workspaceId, staleFrame.file, "redo");
    const nextUndo = applyDesignHistoryCached(workspaceId, staleFrame.file, "undo");
    const nextRedo = applyDesignHistoryCached(workspaceId, staleFrame.file, "redo");
    releaseUndo({ result: null });
    await Promise.all([undo, edit, redo, nextUndo, nextRedo]);

    expect(platformMocks.history.mock.calls.map(([, , direction]) => direction)).toEqual(["undo", "redo", "undo", "redo"]);
    expect(platformMocks.updateStyles).toHaveBeenCalledTimes(2);
    expect(platformMocks.readSnapshot).toHaveBeenCalledOnce();
    const order = [
      platformMocks.history.mock.invocationCallOrder[0]!,
      platformMocks.updateStyles.mock.invocationCallOrder[0]!,
      platformMocks.updateStyles.mock.invocationCallOrder[1]!,
      platformMocks.history.mock.invocationCallOrder[1]!,
    ];
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[0]?.sourceVersion).toBe("a".repeat(24));
  });

  it("never replays failures whose write may have landed", async () => {
    const workspaceId = "ws_transport_no_retry";
    const current = snapshot();
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.updateStyles.mockRejectedValue(
      new Error("Request timeout: WORKSPACE_REQUEST"),
    );

    await expect(
      updateDesignNodeStylesCached(workspaceId, {
        frame: current.frames[0]!.file,
        nodeId: "hero",
        sourceVersion: current.frames[0]!.sourceVersion,
        styles: { color: "red" },
      }),
    ).rejects.toThrow("Request timeout: WORKSPACE_REQUEST");

    expect(platformMocks.updateStyles).toHaveBeenCalledTimes(1);
    expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
  });

  it("serializes rapid local style writes and rebases their source generation", async () => {
    const workspaceId = "ws_rapid_styles";
    let current = snapshot();
    const frame = current.frames[0]!;
    let expectedSourceVersion = frame.sourceVersion;
    let write = 0;
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.updateStyles.mockImplementation(
      async (_workspaceId, input) => {
        expect(input.sourceVersion).toBe(expectedSourceVersion);
        write += 1;
        const nextSourceVersion = (write === 1 ? "a" : "b").repeat(24);
        current = {
          ...current,
          frames: current.frames.map((candidate) =>
            candidate.file === frame.file
              ? {
                  ...candidate,
                  sourceVersion: nextSourceVersion,
                  modifiedAt: candidate.modifiedAt + 1,
                }
              : candidate,
          ),
        };
        expectedSourceVersion = nextSourceVersion;
        return {
          mutation: {
            changed: true,
            frame: {
              ...current.frames[0]!,
              source: "<main></main>",
              srcDoc: "<main></main>",
              tree: [],
            },
            lint: current.lint,
          },
          snapshot: current,
        };
      },
    );

    await Promise.all([
      updateDesignNodeStylesCached(workspaceId, {
        frame: frame.file,
        nodeId: "hero",
        sourceVersion: frame.sourceVersion,
        styles: { width: "320px" },
      }),
      updateDesignNodeStylesCached(workspaceId, {
        frame: frame.file,
        nodeId: "hero",
        sourceVersion: frame.sourceVersion,
        styles: { height: "180px" },
      }),
    ]);

    expect(platformMocks.updateStyles).toHaveBeenCalledTimes(2);
    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data?.frames[0]
        ?.sourceVersion,
    ).toBe("b".repeat(24));
    // The first save lives on in the second one, and in what others make of it.
    const since = (saved: string) => designFrameVersionSince(workspaceId, frame.file, saved);
    const show = (sourceVersion: string) => designWorkspaceSnapshotCache.setData(workspaceId, { ...current, frames: [{ ...current.frames[0]!, sourceVersion }] });
    expect(since("a".repeat(24))).toBe("b".repeat(24));
    show("c".repeat(24));
    expect(since("b".repeat(24))).toBe("c".repeat(24));
    // A view from before the save doesn't hold it yet.
    show("a".repeat(24));
    expect(since("b".repeat(24))).toBe("b".repeat(24));
    // Of several saves in a row the frame may show one in the middle.
    const holds = (saved: string, shown?: string) => designFrameVersionHolds(workspaceId, frame.file, saved, shown);
    expect(holds("a".repeat(24), "b".repeat(24))).toBe(true);
    expect(holds("b".repeat(24), "a".repeat(24))).toBe(false);
    expect(holds("a".repeat(24), "d".repeat(24))).toBe(false);
    expect(holds("a".repeat(24))).toBe(false);
  });

  it("starts a replacement directory's Layers folded, without the old directory's pending reveal", () => {
    const workspaceId = "ws_replaced_directory_layers";
    const current = { ...snapshot(), directoryId: "design_original" };
    observeDesignDirectory(workspaceId, current);
    toggleDesignFrameTreeExpanded(workspaceId, "same.html");
    requestDesignLayerReveal({
      workspaceId,
      frame: "same.html",
      nodeIds: ["same-child"],
      tree: undefined,
    });
    // A rename keeps the stable ID, so nothing is forgotten.
    observeDesignDirectory(workspaceId, current);
    expect(designFrameDisclosure(workspaceId, "same.html").treeExpanded).toBe(
      true,
    );

    observeDesignDirectory(workspaceId, {
      ...current,
      directoryId: "design_replacement",
    });
    expect(designFrameDisclosure(workspaceId, "same.html")).toBe(
      EMPTY_DESIGN_FRAME_DISCLOSURE,
    );
    expect(
      useDesignLayerDisclosureStore.getState().revealByWorkspace[workspaceId],
    ).toBeUndefined();
    // A colliding tree in the new directory opens nothing on its own.
    settleDesignLayerReveal(workspaceId, "same.html", [
      {
        oid: "new-parent",
        tag: "div",
        name: "new-parent",
        text: null,
        visible: true,
        children: [
          {
            oid: "same-child",
            tag: "div",
            name: "same-child",
            text: null,
            visible: true,
            children: [],
          },
        ],
      },
    ]);
    expect(designFrameDisclosure(workspaceId, "same.html")).toBe(
      EMPTY_DESIGN_FRAME_DISCLOSURE,
    );
  });

  it("does not retarget a queued edit when a different directory has identical frame source", async () => {
    const workspaceId = "ws_replaced_directory_queue";
    const current = { ...snapshot(), directoryId: "design_original" };
    const frame = current.frames[0]!;
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    observeDesignDirectory(workspaceId, current);
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.updateStyles.mockResolvedValue({
      mutation: { changed: false, frame: { ...frame, source: "<main></main>", srcDoc: "<main></main>", tree: [] }, lint: current.lint },
      snapshot: current,
    });

    const edit = updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file, nodeId: "hero", sourceVersion: frame.sourceVersion,
      styles: { color: "red" },
    });
    observeDesignDirectory(workspaceId, { ...current, directoryId: "design_replacement" });

    await expect(edit).rejects.toThrow("Design directory changed");
    expect(platformMocks.updateStyles).not.toHaveBeenCalled();
  });

  it("publishes one exact structural snapshot for a canvas text insertion", async () => {
    const workspaceId = "ws_text_insert";
    const current = snapshot();
    const frame = current.frames[0]!;
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: "f".repeat(24),
      modifiedAt: 20,
    };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    platformMocks.writeHtml.mockResolvedValue({
      mutation: {
        changed: true,
        frame: {
          ...next.frames[0]!,
          source: '<main><div data-oid="text-new">Hello</div></main>',
          srcDoc: '<main><div data-oid="text-new">Hello</div></main>',
          tree: [],
        },
        lint: next.lint,
      },
      snapshot: next,
    });

    const result = await appendDesignNodeHtmlCached(workspaceId, {
      frame: frame.file,
      nodeId: "root",
      sourceVersion: frame.sourceVersion,
      html: '<div data-oid="text-new">Hello</div>',
    });

    expect(platformMocks.writeHtml).toHaveBeenCalledWith(workspaceId, {
      frame: frame.file,
      nodeId: "root",
      sourceVersion: frame.sourceVersion,
      html: '<div data-oid="text-new">Hello</div>',
      mode: "append",
    });
    expect(result.snapshot).toBe(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data,
    );
    expect(result.snapshot.frames[0]?.sourceVersion).toBe("f".repeat(24));
    expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
  });

  it("never adds a fragment to a newer version than it was meant for when that is asked", async () => {
    const workspaceId = "ws_text_once";
    const current = snapshot(), next = snapshot(), frame = current.frames[0]!;
    next.frames[0] = { ...next.frames[0]!, sourceVersion: "e".repeat(24) };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    platformMocks.readSnapshot.mockResolvedValue(next);
    platformMocks.writeHtml.mockRejectedValue(new Error(`Design frame changed before the mutation: ${frame.file}`));
    const input = { frame: frame.file, nodeId: "root", sourceVersion: frame.sourceVersion, html: '<div data-oid="text-new">Hello</div>' };

    await expect(appendDesignNodeHtmlCached(workspaceId, input, { onlyThisVersion: true })).rejects.toThrow("changed before the mutation");
    expect(platformMocks.writeHtml).toHaveBeenCalledTimes(1);
    await expect(appendDesignNodeHtmlCached(workspaceId, input)).rejects.toThrow("changed before the mutation");
    expect(platformMocks.writeHtml).toHaveBeenCalledTimes(3);
  });

  it("rebases a queued Foundation write through the exact compatibility-edit receipt", async () => {
    const workspaceId = "ws_compatibility_then_foundation";
    const current = snapshot();
    const frame = current.frames[0]!;
    const afterStyle = snapshot();
    afterStyle.frames[0] = {
      ...afterStyle.frames[0]!,
      sourceVersion: "a".repeat(24),
      modifiedAt: 20,
    };
    const afterTransaction = snapshot();
    afterTransaction.frames[0] = {
      ...afterTransaction.frames[0]!,
      sourceVersion: "b".repeat(24),
      modifiedAt: 30,
    };
    const afterSecondTransaction = snapshot();
    afterSecondTransaction.frames[0] = {
      ...afterSecondTransaction.frames[0]!,
      sourceVersion: "c".repeat(24),
      modifiedAt: 40,
    };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const previousFoundationKey = designFoundationKey(
      workspaceId,
      frame.file,
      frame.sourceVersion,
    );
    const currentFoundationKey = designFoundationKey(
      workspaceId,
      frame.file,
      afterStyle.frames[0]!.sourceVersion,
    );
    designFoundationCache.setData(previousFoundationKey, {
      summary: { revision: "revision:1" },
    } as never);
    designFoundationCache.setData(currentFoundationKey, {
      summary: { revision: "revision:2" },
    } as never);
    const previousInvalidation = designFoundationCache.getSnapshot(
      previousFoundationKey,
    ).invalidationVersion;
    const currentInvalidation =
      designFoundationCache.getSnapshot(
        currentFoundationKey,
      ).invalidationVersion;
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.updateStyles.mockResolvedValue({
      mutation: {
        changed: true,
        frame: {
          ...afterStyle.frames[0]!,
          source: "<main></main>",
          srcDoc: "<main></main>",
          tree: [],
        },
        lint: afterStyle.lint,
      },
      snapshot: afterStyle,
      foundationRevision: {
        before: "revision:1",
        after: "revision:2",
      },
    });
    platformMocks.foundationOpen.mockResolvedValue({
      summary: { revision: "revision:2" },
      foundation: {
        documentId: "document:home",
        revision: "revision:2",
        manifest: {},
        keyframes: [],
      },
    });
    let transactionWrite = 0;
    platformMocks.applyTransaction.mockImplementation(
      async (_workspaceId, _frame, transaction) => {
        transactionWrite += 1;
        const before = `revision:${transactionWrite + 1}`;
        const after = `revision:${transactionWrite + 2}`;
        expect(transaction.baseRevision).toBe(before);
        return {
          result: {
            revision: after,
            receipt: {
              status: "applied",
              beforeRevision: before,
              afterRevision: after,
            },
          },
          snapshot:
            transactionWrite === 1 ? afterTransaction : afterSecondTransaction,
        };
      },
    );

    const compatibilityWrite = updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file,
      nodeId: "hero",
      sourceVersion: frame.sourceVersion,
      styles: { width: "320px" },
    });
    const foundationWrite = applyDesignTransactionCached(
      workspaceId,
      frame.file,
      {
        schemaVersion: 1,
        transactionId: "desktop:after-compatibility",
        documentId: "document:home",
        baseRevision: "revision:1",
        actor: { kind: "human", id: "desktop" },
        intent: "Update the selected elements",
        createdAt: 1,
        operations: [],
      },
    );
    const secondFoundationWrite = applyDesignTransactionCached(
      workspaceId,
      frame.file,
      {
        schemaVersion: 1,
        transactionId: "desktop:after-first-foundation",
        documentId: "document:home",
        baseRevision: "revision:1",
        actor: { kind: "human", id: "desktop" },
        intent: "Update the selected elements again",
        createdAt: 2,
        operations: [],
      },
    );

    await Promise.all([
      compatibilityWrite,
      foundationWrite,
      secondFoundationWrite,
    ]);

    expect(platformMocks.foundationOpen).not.toHaveBeenCalled();
    expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(2);
    expect(
      designFoundationCache.getSnapshot(previousFoundationKey)
        .invalidationVersion,
    ).toBe(previousInvalidation);
    expect(
      designFoundationCache.getSnapshot(currentFoundationKey)
        .invalidationVersion,
    ).toBe(currentInvalidation + 1);
  });

  it("refreshes a sibling frame revision after a shared authored file changes", async () => {
    const workspaceId = "ws_shared_foundation_revision";
    const current = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    const home = current.frames[0]!;
    const pricing = current.frames[1]!;
    const afterStyle = {
      ...current,
      frames: current.frames.map((candidate) =>
        candidate.file === home.file
          ? {
              ...candidate,
              sourceVersion: "a".repeat(24),
              modifiedAt: 20,
            }
          : candidate,
      ),
    };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    platformMocks.updateStyles.mockResolvedValue({
      mutation: {
        changed: true,
        frame: {
          ...afterStyle.frames[0]!,
          source: "<main></main>",
          srcDoc: "<main></main>",
          tree: [],
        },
        lint: afterStyle.lint,
      },
      snapshot: afterStyle,
      foundationRevision: {
        before: "home:revision:1",
        after: "home:revision:2",
      },
    });
    platformMocks.foundationOpen.mockResolvedValue({
      summary: { revision: "pricing:revision:2" },
      foundation: {
        documentId: "document:pricing",
        revision: "pricing:revision:2",
        manifest: {},
        keyframes: [],
      },
    });
    platformMocks.applyTransaction.mockImplementation(
      async (_workspaceId, frame, transaction) => {
        expect(frame).toBe(pricing.file);
        expect(transaction.baseRevision).toBe("pricing:revision:2");
        return {
          result: {
            revision: "pricing:revision:3",
            receipt: {
              status: "applied",
              beforeRevision: "pricing:revision:2",
              afterRevision: "pricing:revision:3",
            },
          },
          snapshot: afterStyle,
        };
      },
    );

    await Promise.all([
      updateDesignNodeStylesCached(workspaceId, {
        frame: home.file,
        nodeId: "hero",
        sourceVersion: home.sourceVersion,
        styles: { color: "red" },
      }),
      applyDesignTransactionCached(workspaceId, pricing.file, {
        schemaVersion: 1,
        transactionId: "desktop:shared-file-sibling",
        documentId: "document:pricing",
        baseRevision: "pricing:revision:1",
        actor: { kind: "human", id: "desktop" },
        intent: "Update pricing",
        createdAt: 1,
        operations: [],
      }),
    ]);

    expect(platformMocks.foundationOpen).toHaveBeenCalledTimes(1);
    expect(platformMocks.applyTransaction).toHaveBeenCalledTimes(1);
  });

  it("clears only committed live properties and preserves a newer field preview", async () => {
    const workspaceId = "ws_overlapping_previews";
    const current = snapshot();
    const frame = current.frames[0]!;
    const nextSourceVersion = "c".repeat(24);
    const next = {
      ...current,
      frames: current.frames.map((candidate) => ({
        ...candidate,
        sourceVersion: nextSourceVersion,
        modifiedAt: candidate.modifiedAt + 1,
      })),
    };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    runtimeMocks.designFrameRuntime.mockReturnValue(null);
    publishDesignLivePreviewStyles(workspaceId, frame.file, "hero", {
      width: "320px",
    });
    publishDesignLivePreviewStyles(workspaceId, frame.file, "hero", {
      height: "180px",
    });
    platformMocks.updateStyles.mockResolvedValue({
      mutation: {
        changed: true,
        frame: {
          ...next.frames[0]!,
          source: "<main></main>",
          srcDoc: "<main></main>",
          tree: [],
        },
        lint: next.lint,
      },
      snapshot: next,
    });

    await updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file,
      nodeId: "hero",
      sourceVersion: frame.sourceVersion,
      styles: { width: "320px" },
    });

    expect(
      designLivePreviewValue(workspaceId, frame.file, "hero", "width"),
    ).toBeUndefined();
    expect(
      designLivePreviewValue(workspaceId, frame.file, "hero", "height"),
    ).toBe("180px");
  });

  it("reuses the complete snapshot when an aggregate refresh is equal", () => {
    const previous = snapshot();
    const stable = stabilizeDesignWorkspaceSnapshot(previous, snapshot());
    expect(stable).toBe(previous);
  });

  it("publishes confirmed surface costs when restoring the same source from a boot snapshot", () => {
    const confirmed = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    for (const frame of confirmed.frames) frame.pageId = "main";
    confirmed.frames[0]!.surfaceCost = { sourceBytes: 4096, nodes: 32, imageBytes: 1024 };
    const restored = safeDesignWorkspaceBootSnapshot(confirmed)!;
    expect(restored.frames[0]!.sourceVersion).toBe(confirmed.frames[0]!.sourceVersion);
    expect(restored.frames[0]!.surfaceCost).toBeUndefined();
    expect({ ...restored.frames[0], surfaceCost: confirmed.frames[0]!.surfaceCost }).toEqual(confirmed.frames[0]);

    const published = stabilizeDesignWorkspaceSnapshot(restored, confirmed);

    expect(published.frames[0]).toBe(confirmed.frames[0]);
    expect(published.frames[0]!.surfaceCost).toEqual(confirmed.frames[0]!.surfaceCost);
    expect(published.frames[1]).toBe(restored.frames[1]);
  });

  it.each([
    ["source bytes", { sourceBytes: 8192, nodes: 32, imageBytes: 1024 }],
    ["node count", { sourceBytes: 4096, nodes: 64, imageBytes: 1024 }],
    ["image bytes", { sourceBytes: 4096, nodes: 32, imageBytes: 2048 }],
    ["unknown cost", null],
    ["legacy reply", undefined],
  ] as const)("publishes a same-source surface-cost change for %s", (_name, cost) => {
    const previous = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    previous.frames[0]!.surfaceCost = { sourceBytes: 4096, nodes: 32, imageBytes: 1024 };
    const next = structuredClone(previous);
    if (cost === undefined) delete next.frames[0]!.surfaceCost;
    else next.frames[0]!.surfaceCost = cost;

    const published = stabilizeDesignWorkspaceSnapshot(previous, next);

    expect(published.frames[0]).toBe(next.frames[0]);
    expect(published.frames[0]!.surfaceCost).toEqual(cost);
    expect(published.frames[1]).toBe(previous.frames[1]);
    expect(published.tokens).toBe(previous.tokens);
  });

  it.each([{ sourceBytes: 4096, nodes: 32, imageBytes: 1024 }, null])(
    "reuses equal surface-cost snapshots without remounting documents (%j)", cost => {
      const previous = snapshot();
      previous.frames[0]!.surfaceCost = cost;
      expect(stabilizeDesignWorkspaceSnapshot(previous, structuredClone(previous))).toBe(previous);
    },
  );

  it("retains page catalog references and publishes page-only changes", () => {
    const previous = snapshot([{ file: "page-1/home.html" }]);
    previous.pages = [{ id: "screens", title: "Screens", folder: "page-1", frameFiles: ["page-1/home.html"] }];
    previous.frames[0].pageId = "screens";
    const next = structuredClone(previous);
    expect(stabilizeDesignWorkspaceSnapshot(previous, next)).toBe(previous);
    next.pages![0].title = "New title";
    const changed = stabilizeDesignWorkspaceSnapshot(previous, next);
    expect(changed.pages?.[0].title).toBe("New title");
    expect(changed.frames).toBe(previous.frames);
    next.frames[0].pageId = "new-owner";
    expect(stabilizeDesignWorkspaceSnapshot(changed, next).frames[0].pageId).toBe("new-owner");
  });

  it("replaces only the changed frame and retains every unaffected collection", () => {
    const previous = snapshot([
      { file: "home.html" },
      { file: "pricing.html" },
    ]);
    const next = snapshot([
      { file: "home.html", x: 40 },
      { file: "pricing.html" },
    ]);

    const stable = stabilizeDesignWorkspaceSnapshot(previous, next);

    expect(stable).not.toBe(previous);
    expect(stable.frames[0]).not.toBe(previous.frames[0]);
    expect(stable.frames[1]).toBe(previous.frames[1]);
    expect(stable.tokens).toBe(previous.tokens);
    expect(stable.assets).toBe(previous.assets);
    expect(stable.lint).toBe(previous.lint);
  });

  it("does not reuse a frame from another rendered source generation", () => {
    const previous = snapshot();
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: "ffffffffffffffffffffffff",
    };

    const stable = stabilizeDesignWorkspaceSnapshot(previous, next);

    expect(stable.frames[0]).not.toBe(previous.frames[0]);
    expect(stable.frames[0]?.sourceVersion).toBe("ffffffffffffffffffffffff");
  });

  it.each([undefined, "frame_old"])("adopts a frame identity replacing %s without discarding unchanged rows", (frameId) => {
    const previous = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    previous.frames[0]!.frameId = frameId;
    const next = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    next.frames[0]!.frameId = "frame_replacement";

    const stable = stabilizeDesignWorkspaceSnapshot(previous, next);

    expect(stable.frames[0]?.frameId).toBe("frame_replacement");
    expect(stable.frames[0]).not.toBe(previous.frames[0]);
    expect(stable.frames[1]).toBe(previous.frames[1]);
    expect(stable.tokens).toBe(previous.tokens);
    expect(stabilizeDesignWorkspaceSnapshot(stable, next)).toBe(stable);
  });

  it("does not reuse a snapshot from another protocol capability generation", () => {
    const previous = snapshot();
    const next = snapshot();
    next.protocolCapability = "d".repeat(64);

    const stable = stabilizeDesignWorkspaceSnapshot(previous, next);

    expect(stable).not.toBe(previous);
    expect(stable.frames).toBe(previous.frames);
    expect(stable.protocolCapability).toBe("d".repeat(64));
  });

  it("does not relabel a child current after its parent's inherited colour changes", async () => {
    const workspaceId = "ws_design_inherited";
    const previous = snapshot();
    const previousFrame = previous.frames[0]!;
    const nextSourceVersion = "e".repeat(24);
    const next = snapshot();
    next.frames[0] = { ...next.frames[0]!, sourceVersion: nextSourceVersion, modifiedAt: 20 };
    const hero = {
      sourceVersion: nextSourceVersion, oid: "hero", tag: "main", name: "Hero", text: null,
      selector: '[data-oid="hero"]', visible: true, breadcrumb: ["main · Hero"],
      rect: { x: 0, y: 0, width: 240, height: 80 }, styles: { color: "red" },
    };
    const runtimeSnapshot = {
      sourceVersion: nextSourceVersion, revision: 2, tree: [], warnings: [],
      frame: { ...hero, oid: "" }, viewport: { width: 240, height: 80, scrollX: 0, scrollY: 0 },
    };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(workspaceId, "/design/a", previousFrame.file, {
      ...runtimeSnapshot, sourceVersion: previousFrame.sourceVersion, revision: 1,
      frame: { ...runtimeSnapshot.frame, sourceVersion: previousFrame.sourceVersion },
    }, previousFrame.sourceVersion);
    // The heading inside the hero takes its colour from it.
    const heading = { ...hero, oid: "heading", sourceVersion: previousFrame.sourceVersion, styles: { color: "black" } };
    useDesignRuntimeStore.getState().publishNodeDetails(workspaceId, "/design/a", previousFrame.file, heading, previousFrame.sourceVersion);
    runtimeMocks.designFrameRuntime.mockReturnValue({
      sourceVersion: previousFrame.sourceVersion,
      commitStyles: runtimeMocks.commitStyles,
      getNodeDetails: vi.fn().mockRejectedValue(new Error("not read")),
    });
    runtimeMocks.commitStyles.mockResolvedValue({ sourceVersion: nextSourceVersion, treeUnchanged: true, snapshot: runtimeSnapshot, details: [hero] });
    platformMocks.updateStyles.mockResolvedValue({
      mutation: {
        changed: true,
        frame: { ...next.frames[0]!, source: '<main data-oid="hero" style="color:red"></main>', srcDoc: '<main data-oid="hero" style="color:red"></main>', tree: [] },
        lint: next.lint,
      },
      snapshot: next,
    });

    await updateDesignNodeStylesCached(workspaceId, {
      frame: previousFrame.file, nodeId: "hero", sourceVersion: previousFrame.sourceVersion, styles: { color: "red" },
    });

    const frame = designRuntimeFrameState(workspaceId, previousFrame.file);
    expect(frame?.sourceVersion).toBe(nextSourceVersion);
    expect(frame?.detailsByNode.hero?.styles.color).toBe("red");
    // Its cached black is the old generation's answer, not the new one's.
    expect(frame?.detailsByNode.heading).toBeUndefined();
  });
  it("adopts a confirmed style generation and refreshed container pins before publishing its workspace snapshot", async () => {
    const workspaceId = "ws_design";
    const previous = snapshot();
    const previousFrame = previous.frames[0]!;
    const nextSourceVersion = "f".repeat(24);
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: nextSourceVersion,
      modifiedAt: 20,
    };
    const nodeDetails = {
      sourceVersion: nextSourceVersion,
      oid: "hero",
      tag: "main",
      name: "Hero",
      text: null,
      selector: '[data-oid="hero"]',
      visible: true,
      breadcrumb: ["main · Hero"],
      rect: { x: 0, y: 0, width: 240, height: 80 },
      styles: { width: "240px" },
    };
    const runtimeSnapshot = {
      sourceVersion: nextSourceVersion,
      revision: 2,
      tree: [],
      warnings: [],
      frame: { ...nodeDetails, oid: "" },
      viewport: { width: 240, height: 80, scrollX: 0, scrollY: 0 },
    };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(
      workspaceId,
      "/design/a",
      previousFrame.file,
      {
        ...runtimeSnapshot,
        sourceVersion: previousFrame.sourceVersion,
        revision: 1,
        frame: {
          ...runtimeSnapshot.frame,
          sourceVersion: previousFrame.sourceVersion,
        },
      },
      previousFrame.sourceVersion,
    );
    const parentDetails = {
      ...nodeDetails,
      oid: "parent",
      sourceVersion: previousFrame.sourceVersion,
      childrenLayout: {
        count: 1,
        nodeIds: ["hero"],
        x: "start" as const,
        y: "start" as const,
        truncated: false,
      },
    };
    useDesignRuntimeStore
      .getState()
      .publishNodeDetails(
        workspaceId,
        "/design/a",
        previousFrame.file,
        parentDetails,
        previousFrame.sourceVersion,
      );
    const refreshedParent = {
      ...parentDetails,
      sourceVersion: nextSourceVersion,
      childrenLayout: { ...parentDetails.childrenLayout, x: "end" as const },
    };
    const getNodeDetails = vi.fn().mockResolvedValue(refreshedParent);
    runtimeMocks.designFrameRuntime.mockReturnValue({
      sourceVersion: previousFrame.sourceVersion,
      commitStyles: runtimeMocks.commitStyles,
      getNodeDetails,
    });
    runtimeMocks.commitStyles.mockImplementation(async () => {
      expect(
        designWorkspaceSnapshotCache.getSnapshot(workspaceId).data?.frames[0]
          ?.sourceVersion,
      ).toBe(previousFrame.sourceVersion);
      return {
        sourceVersion: nextSourceVersion,
        treeUnchanged: true,
        snapshot: runtimeSnapshot,
        details: [nodeDetails],
      };
    });
    platformMocks.updateStyles.mockResolvedValue({
      mutation: {
        changed: true,
        frame: {
          ...next.frames[0]!,
          source: '<main data-oid="hero" style="width:240px"></main>',
          srcDoc: '<main data-oid="hero" style="width:240px"></main>',
          tree: [],
        },
        lint: next.lint,
      },
      snapshot: next,
    });

    await updateDesignNodeStylesCached(workspaceId, {
      frame: previousFrame.file,
      nodeId: "hero",
      sourceVersion: previousFrame.sourceVersion,
      styles: { width: "240px" },
    });

    expect(runtimeMocks.commitStyles).toHaveBeenCalledWith(
      [{ nodeId: "hero", styles: { width: "240px" } }],
      nextSourceVersion,
    );
    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data?.frames[0]
        ?.sourceVersion,
    ).toBe(nextSourceVersion);
    expect(
      designRuntimeFrameState(workspaceId, previousFrame.file)?.sourceVersion,
    ).toBe(nextSourceVersion);
    expect(getNodeDetails).toHaveBeenCalledExactlyOnceWith("parent");
    expect(
      designRuntimeFrameState(workspaceId, previousFrame.file)?.detailsByNode
        .parent,
    ).toBe(refreshedParent);
  });

  it.each([
    { phase: "commit", selectedFrame: "home.html", active: true },
    { phase: "readback", selectedFrame: "home.html", active: true },
    { phase: "readback", selectedFrame: "pricing.html", active: true },
    { phase: "readback", selectedFrame: "home.html", active: false },
  ])(
    "retains an uncached $selectedFrame selection during $phase adoption (active: $active)",
    async ({ phase, selectedFrame, active }) => {
      const workspaceId = "ws_selection_adoption";
      const previous = snapshot([
        { file: "home.html" },
        { file: "pricing.html" },
      ]);
      const previousFrame = previous.frames[0]!;
      const nextSourceVersion = "f".repeat(24);
      const next = {
        ...previous,
        frames: previous.frames.map((frame) =>
          frame.file === previousFrame.file
            ? { ...frame, sourceVersion: nextSourceVersion, modifiedAt: 20 }
            : frame,
        ),
      };
      const nodeDetails = {
        sourceVersion: nextSourceVersion,
        oid: "hero",
        tag: "div",
        name: "Hero",
        text: null,
        selector: '[data-oid="hero"]',
        visible: true,
        breadcrumb: ["div · Hero"],
        rect: { x: 0, y: 0, width: 300, height: 240 },
        styles: { paddingRight: "24px" },
      };
      const runtimeSnapshot = {
        sourceVersion: nextSourceVersion,
        revision: 2,
        tree: [],
        warnings: [],
        frame: { ...nodeDetails, oid: "" },
        viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 },
      };
      const parentDetails = {
        ...nodeDetails,
        oid: "parent",
        sourceVersion: previousFrame.sourceVersion,
        childrenLayout: {
          count: 1,
          nodeIds: ["hero"],
          x: "start" as const,
          y: "start" as const,
          truncated: false,
        },
      };
      const headingDetails = {
        ...nodeDetails,
        oid: "heading",
        tag: "h1",
        name: "Heading",
        selector: '[data-oid="heading"]',
        breadcrumb: ["h1 · Heading"],
      };
      const copyDetails = {
        ...nodeDetails,
        oid: "copy",
        tag: "p",
        name: "Copy",
        selector: '[data-oid="copy"]',
        breadcrumb: ["p · Copy"],
      };
      const chooseLatestSelection = () =>
        useDesignWorkspaceUiStore
          .getState()
          .setSelection(workspaceId, selectedFrame, "heading", [
            "heading",
            "copy",
          ]);
      useDesignWorkspaceUiStore
        .getState()
        .setSelection(workspaceId, previousFrame.file, "hero");
      designWorkspaceSnapshotCache.setData(workspaceId, previous);
      useDesignRuntimeStore.getState().publishSnapshot(
        workspaceId,
        "/design/a",
        previousFrame.file,
        {
          ...runtimeSnapshot,
          sourceVersion: previousFrame.sourceVersion,
          frame: {
            ...runtimeSnapshot.frame,
            sourceVersion: previousFrame.sourceVersion,
          },
        },
        previousFrame.sourceVersion,
      );
      useDesignRuntimeStore
        .getState()
        .publishNodeDetails(
          workspaceId,
          "/design/a",
          previousFrame.file,
          parentDetails,
          previousFrame.sourceVersion,
        );
      const getNodeDetails = vi.fn(async (nodeId: string) => {
        if (nodeId === "parent") {
          if (phase === "readback") chooseLatestSelection();
          return { ...parentDetails, sourceVersion: nextSourceVersion };
        }
        return nodeId === "heading" ? headingDetails : copyDetails;
      });
      const runtime = {
        sourceVersion: previousFrame.sourceVersion,
        commitStyles: runtimeMocks.commitStyles,
        getNodeDetails,
        isActive: () => active,
      };
      runtimeMocks.designFrameRuntime.mockReturnValue(runtime);
      runtimeMocks.commitStyles.mockImplementation(async () => {
        runtime.sourceVersion = nextSourceVersion;
        if (phase === "commit") chooseLatestSelection();
        return {
          sourceVersion: nextSourceVersion,
          treeUnchanged: true,
          snapshot: runtimeSnapshot,
          details: [nodeDetails],
        };
      });
      platformMocks.updateStyles.mockResolvedValue({
        mutation: { changed: true, frame: next.frames[0], lint: next.lint },
        snapshot: next,
      });

      // A hidden runtime must not execute commit/readback callbacks. Model
      // the independent selection intent before its retained data settles.
      if (!active) chooseLatestSelection();
      await updateDesignNodeStylesCached(workspaceId, {
        frame: previousFrame.file,
        nodeId: "hero",
        sourceVersion: previousFrame.sourceVersion,
        styles: { "padding-right": "24px" },
      });

      expect(
        useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId],
      ).toMatchObject({
        selectedFrame,
        selectedNodeId: "heading",
        selectedNodeIds: ["heading", "copy"],
      });
      if (selectedFrame === previousFrame.file && active) {
        await vi.waitFor(() => {
          expect(
            designRuntimeFrameState(workspaceId, previousFrame.file)
              ?.detailsByNode.heading,
          ).toEqual(headingDetails);
          expect(
            designRuntimeFrameState(workspaceId, previousFrame.file)
              ?.detailsByNode.copy,
          ).toEqual(copyDetails);
        });
        expect(getNodeDetails.mock.calls.map(([nodeId]) => nodeId)).toEqual([
          "parent",
          "heading",
          "copy",
        ]);
        expect(platformMocks.setSelection).toHaveBeenCalledTimes(1);
      } else if (active) {
        expect(getNodeDetails).toHaveBeenCalledExactlyOnceWith("parent");
        expect(platformMocks.setSelection).not.toHaveBeenCalled();
      } else {
        expect(runtimeMocks.commitStyles).not.toHaveBeenCalled();
        expect(getNodeDetails).not.toHaveBeenCalled();
        expect(platformMocks.setSelection).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps motion keyframe transactions on the mounted runtime generation", async () => {
    const workspaceId = "ws_motion";
    const previous = snapshot();
    const previousFrame = previous.frames[0]!;
    const nextSourceVersion = "e".repeat(24);
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: nextSourceVersion,
      modifiedAt: 20,
    };
    const nodeDetails = {
      sourceVersion: nextSourceVersion,
      oid: "hero",
      tag: "main",
      name: "Hero",
      text: null,
      selector: '[data-oid="hero"]',
      visible: true,
      breadcrumb: ["main · Hero"],
      rect: { x: 0, y: 0, width: 240, height: 80 },
      styles: { animationName: "hero-enter" },
    };
    const runtimeSnapshot = {
      sourceVersion: nextSourceVersion,
      revision: 2,
      tree: [],
      warnings: [],
      frame: { ...nodeDetails, oid: "" },
      viewport: { width: 240, height: 80, scrollX: 0, scrollY: 0 },
    };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(
      workspaceId,
      "/design/motion",
      previousFrame.file,
      {
        ...runtimeSnapshot,
        sourceVersion: previousFrame.sourceVersion,
        revision: 1,
        frame: {
          ...runtimeSnapshot.frame,
          sourceVersion: previousFrame.sourceVersion,
        },
      },
      previousFrame.sourceVersion,
    );
    runtimeMocks.designFrameRuntime.mockReturnValue({
      sourceVersion: previousFrame.sourceVersion,
      commitStyles: runtimeMocks.commitStyles,
    });
    runtimeMocks.commitStyles.mockResolvedValue({
      sourceVersion: nextSourceVersion,
      treeUnchanged: true,
      snapshot: runtimeSnapshot,
      details: [nodeDetails],
    });
    platformMocks.applyTransaction.mockResolvedValue({
      result: null,
      snapshot: next,
    });

    await applyDesignTransactionCached(workspaceId, previousFrame.file, {
      schemaVersion: 1,
      transactionId: "desktop:motion-hot-generation",
      documentId: "document:home",
      baseRevision: "revision:1",
      actor: { kind: "human", id: "desktop" },
      intent: "Set hero motion",
      createdAt: 1,
      operations: [
        {
          operationId: "keyframes:hero-enter",
          type: "keyframes.set",
          file: "styles.css",
          name: "hero-enter",
          keyframes: [
            { offset: 0, styles: { opacity: "0" } },
            { offset: 100, styles: { opacity: "1" } },
          ],
        },
        {
          operationId: "styles:hero-enter",
          type: "node.set-styles",
          nodeId: "hero",
          styles: { "animation-name": "hero-enter" },
          scope: "auto",
          responsiveContext: "base",
          stateContext: "default",
        },
      ],
    });

    expect(runtimeMocks.commitStyles).toHaveBeenCalledWith(
      [{ nodeId: "hero", styles: { "animation-name": "hero-enter" } }],
      nextSourceVersion,
      {
        keyframes: [
          {
            name: "hero-enter",
            keyframes: [
              { offset: 0, styles: { opacity: "0" } },
              { offset: 100, styles: { opacity: "1" } },
            ],
          },
        ],
      },
    );
    expect(
      designRuntimeFrameState(workspaceId, previousFrame.file)?.sourceVersion,
    ).toBe(nextSourceVersion);
  });

  it("adopts theme token generations across the live canvas without navigation", async () => {
    const workspaceId = "ws_theme";
    const previous = snapshot();
    const previousFrame = previous.frames[0]!;
    const nextSourceVersion = "d".repeat(24);
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: nextSourceVersion,
      modifiedAt: 20,
    };
    next.tokenSourceVersion = "tokens-generation-000002";
    next.tokens[0] = { ...next.tokens[0]!, value: "orchid" };
    const runtimeSnapshot = {
      sourceVersion: nextSourceVersion,
      revision: 2,
      tree: [],
      warnings: [],
      frame: {
        sourceVersion: nextSourceVersion,
        oid: "",
        tag: "html",
        name: "Frame",
        text: null,
        selector: "html",
        visible: true,
        breadcrumb: ["html · Frame"],
        rect: { x: 0, y: 0, width: 1440, height: 900 },
        styles: {},
      },
      viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 },
    };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(
      workspaceId,
      "/design/theme",
      previousFrame.file,
      {
        ...runtimeSnapshot,
        sourceVersion: previousFrame.sourceVersion,
        revision: 1,
        frame: {
          ...runtimeSnapshot.frame,
          sourceVersion: previousFrame.sourceVersion,
        },
      },
      previousFrame.sourceVersion,
    );
    runtimeMocks.designFrameRuntime.mockReturnValue({
      sourceVersion: previousFrame.sourceVersion,
      commitStyles: runtimeMocks.commitStyles,
    });
    runtimeMocks.commitStyles.mockResolvedValue({
      sourceVersion: nextSourceVersion,
      treeUnchanged: true,
      snapshot: runtimeSnapshot,
      details: [],
    });
    platformMocks.updateToken.mockResolvedValue({ snapshot: next });

    await updateDesignTokenCached(workspaceId, {
      frame: previousFrame.file,
      name: "--accent",
      theme: "dark",
      value: "orchid",
      sourceVersion: previous.tokenSourceVersion,
    });

    expect(runtimeMocks.commitStyles).toHaveBeenCalledWith(
      [],
      nextSourceVersion,
      { tokens: [{ name: "--accent", theme: "dark", value: "orchid" }] },
    );
    expect(
      designRuntimeFrameState(workspaceId, previousFrame.file)?.sourceVersion,
    ).toBe(nextSourceVersion);
  });

  it("reloads source when adopting structures first would reorder the authored transaction", async () => {
    const workspaceId = "structure-order";
    const previous = snapshot();
    const frame = previous.frames[0]!;
    const next = snapshot();
    next.frames[0] = { ...frame, sourceVersion: "e".repeat(24) };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(workspaceId, "/design/structure", frame.file, {
      sourceVersion: frame.sourceVersion, revision: 1, tree: [], warnings: [],
      frame: { sourceVersion: frame.sourceVersion, oid: "root", tag: "main", name: "Root", text: null, selector: "main",
        visible: true, breadcrumb: [], rect: { x: 0, y: 0, width: 1440, height: 900 }, styles: {} },
      viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 },
    }, frame.sourceVersion);
    runtimeMocks.designFrameRuntime.mockReturnValue({ sourceVersion: frame.sourceVersion, supports: () => true,
      commitStyles: runtimeMocks.commitStyles });
    platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: next });
    const operations: DesignTransaction["operations"] = [
      { operationId: "style", type: "node.set-styles", nodeId: "hero", styles: { color: "red" }, scope: "auto", responsiveContext: "base", stateContext: "default" },
      { operationId: "copy", type: "node.duplicate", nodeId: "hero", duplicateNodeId: "copy" },
    ];
    await applyDesignTransactionCached(workspaceId, frame.file, { schemaVersion: 1, transactionId: "structure-order",
      documentId: "home", baseRevision: "revision:1", actor: { kind: "human", id: "desktop" }, intent: "Style then copy", createdAt: 1, operations });
    expect(platformMocks.applyTransaction).toHaveBeenCalled();
    expect(runtimeMocks.commitStyles).not.toHaveBeenCalled();
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[0]?.sourceVersion).toBe(next.frames[0].sourceVersion);
  });

  it.each(["duplicate", "delete"] as const)("adopts a confirmed node %s without reloading the live document", async action => {
    const workspaceId = `structure-${action}`;
    const previous = snapshot();
    const frame = previous.frames[0]!;
    const next = snapshot();
    next.frames[0] = { ...frame, sourceVersion: "e".repeat(24) };
    const details = { sourceVersion: next.frames[0]!.sourceVersion, oid: "copy", tag: "div", name: "Copy",
      text: null, selector: '[data-oid="copy"]', visible: true, breadcrumb: [], rect: { x: 0, y: 0, width: 100, height: 80 }, styles: {} };
    const runtimeSnapshot = { sourceVersion: frame.sourceVersion, revision: 1, tree: [], warnings: [],
      frame: { ...details, oid: "root", sourceVersion: frame.sourceVersion }, viewport: { width: 1440, height: 900, scrollX: 0, scrollY: 0 } };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(workspaceId, "/design/structure", frame.file, runtimeSnapshot, frame.sourceVersion);
    runtimeMocks.designFrameRuntime.mockReturnValue({ sourceVersion: frame.sourceVersion, supports: () => true,
      commitStyles: runtimeMocks.commitStyles, getNodeDetails: vi.fn().mockResolvedValue(null) });
    runtimeMocks.commitStyles.mockResolvedValue({ sourceVersion: next.frames[0]!.sourceVersion, treeUnchanged: false,
      snapshot: { ...runtimeSnapshot, sourceVersion: next.frames[0]!.sourceVersion, frame: { ...runtimeSnapshot.frame, sourceVersion: next.frames[0]!.sourceVersion } },
      details: action === "duplicate" ? [details] : [] });
    platformMocks.applyTransaction.mockResolvedValue({ result: null, snapshot: next });
    await applyDesignTransactionCached(workspaceId, frame.file, { schemaVersion: 1, transactionId: `structure-${action}`,
      documentId: "home", baseRevision: "revision:1", actor: { kind: "human", id: "desktop" }, intent: action, createdAt: 1,
      operations: [action === "duplicate" ? { operationId: "copy", type: "node.duplicate", nodeId: "hero", duplicateNodeId: "copy" }
        : { operationId: "remove", type: "node.delete", nodeId: "hero" }] });
    expect(runtimeMocks.commitStyles).toHaveBeenCalledWith([], next.frames[0]!.sourceVersion,
      { structure: [action === "duplicate" ? { type: "duplicate", nodeId: "hero", duplicateNodeId: "copy" } : { type: "delete", nodeId: "hero" }] });
    expect(designRuntimeFrameState(workspaceId, frame.file)?.sourceVersion).toBe(next.frames[0]!.sourceVersion);
  });

  it("holds a watcher refresh and the last runtime audit until a local style generation is adopted", async () => {
    const workspaceId = "ws_design";
    const previous = snapshot();
    const previousFrame = previous.frames[0]!;
    const nextSourceVersion = "e".repeat(24);
    const runtimeWarning = {
      ruleId: "contrast",
      severity: "warning" as const,
      message: "Text contrast needs review.",
      file: previousFrame.file,
      line: 1,
      column: 1,
      oid: "hero",
      fix: "Increase text contrast.",
    };
    previous.lint = {
      ...previous.lint,
      violations: [runtimeWarning],
    };
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: nextSourceVersion,
      modifiedAt: 20,
    };
    const nodeDetails = {
      sourceVersion: nextSourceVersion,
      oid: "hero",
      tag: "main",
      name: "Hero",
      text: "Hero",
      selector: '[data-oid="hero"]',
      visible: true,
      breadcrumb: ["main · Hero"],
      rect: { x: 0, y: 0, width: 241, height: 80 },
      styles: { width: "241px" },
    };
    const runtimeSnapshot = {
      sourceVersion: nextSourceVersion,
      revision: 2,
      tree: [],
      warnings: [
        {
          ruleId: "contrast" as const,
          oid: "hero",
          message: runtimeWarning.message,
          fix: runtimeWarning.fix,
        },
      ],
      frame: { ...nodeDetails, oid: "" },
      viewport: { width: 241, height: 80, scrollX: 0, scrollY: 0 },
    };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    useDesignRuntimeStore.getState().publishSnapshot(
      workspaceId,
      "/design/a",
      previousFrame.file,
      {
        ...runtimeSnapshot,
        sourceVersion: previousFrame.sourceVersion,
        revision: 1,
        frame: {
          ...runtimeSnapshot.frame,
          sourceVersion: previousFrame.sourceVersion,
        },
      },
      previousFrame.sourceVersion,
    );
    runtimeMocks.designFrameRuntime.mockReturnValue({
      sourceVersion: previousFrame.sourceVersion,
      commitStyles: runtimeMocks.commitStyles,
    });
    runtimeMocks.commitStyles.mockResolvedValue({
      sourceVersion: nextSourceVersion,
      treeUnchanged: true,
      snapshot: runtimeSnapshot,
      details: [nodeDetails],
    });

    let finishEngineWrite!: (value: unknown) => void;
    platformMocks.updateStyles.mockReturnValue(
      new Promise((resolve) => {
        finishEngineWrite = resolve;
      }),
    );
    applyDesignWorkspaceRefreshVersion(workspaceId, 1);
    const invalidationBefore =
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).invalidationVersion;

    const mutation = updateDesignNodeStylesCached(workspaceId, {
      frame: previousFrame.file,
      nodeId: "hero",
      sourceVersion: previousFrame.sourceVersion,
      styles: { width: "241px" },
    });
    applyDesignWorkspaceRefreshVersion(workspaceId, 2);

    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).invalidationVersion,
    ).toBe(invalidationBefore);

    finishEngineWrite({
      mutation: {
        changed: true,
        frame: {
          ...next.frames[0]!,
          source: '<main data-oid="hero" style="width:241px"></main>',
          srcDoc: '<main data-oid="hero" style="width:241px"></main>',
          tree: [],
        },
        lint: next.lint,
      },
      snapshot: next,
    });
    await mutation;

    const published = designWorkspaceSnapshotCache.getSnapshot(workspaceId);
    expect(published.data?.frames[0]?.sourceVersion).toBe(nextSourceVersion);
    expect(published.data?.lint.violations).toEqual([runtimeWarning]);
    expect(published.invalidationVersion).toBe(invalidationBefore + 1);

    platformMocks.readSnapshot.mockResolvedValue(next);
    await refreshDesignWorkspaceSnapshot(workspaceId);
    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data?.lint
        .violations,
    ).toEqual([runtimeWarning]);
  });

  it("does not let a watcher publish between a Foundation write and its aggregate reply", async () => {
    const workspaceId = "ws_design";
    const current = snapshot();
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    applyDesignWorkspaceRefreshVersion(workspaceId, 1);
    const invalidationBefore =
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).invalidationVersion;
    let finishEngineWrite!: (value: unknown) => void;
    platformMocks.applyTransaction.mockReturnValue(
      new Promise((resolve) => {
        finishEngineWrite = resolve;
      }),
    );

    const mutation = applyDesignTransactionCached(
      workspaceId,
      current.frames[0]!.file,
      {
        schemaVersion: 1,
        transactionId: "desktop:foundation-race",
        documentId: "document:home",
        baseRevision: "revision:1",
        actor: { kind: "human", id: "desktop" },
        intent: "Update the selected component",
        createdAt: 1,
        operations: [],
      },
    );
    applyDesignWorkspaceRefreshVersion(workspaceId, 2);

    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).invalidationVersion,
    ).toBe(invalidationBefore);

    finishEngineWrite({ result: null, snapshot: current });
    await mutation;
    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).invalidationVersion,
    ).toBe(invalidationBefore + 1);
  });

  it.each(["spacing-scale", "audit-limit", "layer-tree-limit"] as const)("keeps a structural mutation's %s warning until the new document publishes its exact audit", async (ruleId) => {
    const workspaceId = "ws_design";
    const previous = snapshot();
    const frame = previous.frames[0]!;
    const warning = {
      ruleId,
      severity: "warning" as const,
      message: "Spacing needs review.",
      file: frame.file,
      line: 1,
      column: 1,
      oid: "hero",
      fix: "Use a spacing token.",
    };
    previous.lint = { ...previous.lint, violations: [warning] };
    const next = snapshot();
    next.frames[0] = {
      ...next.frames[0]!,
      sourceVersion: "d".repeat(24),
      modifiedAt: 20,
    };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    platformMocks.updateToken.mockResolvedValue({ snapshot: next });

    await updateDesignTokenCached(workspaceId, {
      frame: frame.file,
      name: "--accent",
      theme: null,
      value: "orchid",
      sourceVersion: previous.tokenSourceVersion,
    });

    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data?.lint
        .violations,
    ).toEqual([warning]);

    platformMocks.setRuntimeAudit.mockResolvedValue(undefined);
    platformMocks.readSnapshot.mockResolvedValue(next);
    await reconcileDesignWorkspaceRuntimeAudit({
      workspaceId,
      frame: frame.file,
      sourceVersion: next.frames[0]!.sourceVersion,
      warnings: [],
    });

    expect(platformMocks.setRuntimeAudit).toHaveBeenCalledWith(workspaceId, {
      frame: frame.file,
      sourceVersion: next.frames[0]!.sourceVersion,
      warnings: [],
    });
    expect(
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data?.lint
        .violations,
    ).toEqual([]);
  });

  it("keeps a frame's confirmed runtime audit through a navigation read while its source is unchanged", async () => {
    // A navigation read carries no runtime audit rows, and the mounted runtime
    // reports an unchanged audit only once, so dropping them loses the badge.
    const workspaceId = "ws_navigation_runtime_audit";
    const current = snapshot([{ file: "home.html" }, { file: "other.html" }]);
    const [home, other] = current.frames;
    const audit = (file: string) => ({ ruleId: "spacing-scale", severity: "warning" as const, file,
      message: "Use a spacing token.", line: 2, column: 1, oid: "hero" });
    const sourceRow = { ...audit(home!.file), ruleId: "unknown-token", message: "Unknown token." };
    current.lint = { ...current.lint, violations: [audit(home!.file), audit(other!.file), sourceRow] };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    platformMocks.readNavigation.mockResolvedValue({ ...current,
      frames: [home!, { ...other!, sourceVersion: "e".repeat(24) }],
      lint: { ...current.lint, checkedFiles: [], violations: [] },
      preparation: { revision: "c".repeat(64), epoch: 1, descriptions: [], current: [], errors: {} } });
    const next = await fetchDesignWorkspaceSnapshot(workspaceId);
    expect(next.lint.violations).toEqual([audit(home!.file)]);
  });

  it("settles a prepared frame audit without scanning the rest of a lazy catalog", async () => {
    const workspaceId = "ws_lazy_audit";
    const current = snapshot();
    const frame = current.frames[0]!;
    current.preparation = { epoch: 1, revision: "a".repeat(64), current: [frame.file], errors: {},
      descriptions: [{ file: frame.file, title: frame.title, x: frame.x, y: frame.y,
        width: frame.width, height: frame.height, z: frame.z, preparation: "unprepared" }] };
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const violations = [{ ruleId: "spacing-scale", severity: "warning", file: frame.file,
      message: "Use a spacing token.", line: 2, column: 1, oid: "hero" }];
    platformMocks.setRuntimeAudit.mockResolvedValue({ sourceVersion: frame.sourceVersion, violations });
    await reconcileDesignWorkspaceRuntimeAudit({ workspaceId, frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [] });
    expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
    const next = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!;
    expect(next.preparation).toBe(current.preparation);
    expect(next.lint.violations).toEqual(violations);
  });

  it("does not republish a lazy catalog whose frame audit is unchanged", async () => {
    // Every saved edit settles its frame's audit; an identical one must not
    // re-render each Design subscriber for the same aggregate.
    const workspaceId = "ws_lazy_audit_unchanged";
    const current = snapshot();
    const frame = current.frames[0]!;
    current.preparation = { epoch: 1, revision: "a".repeat(64), current: [frame.file], errors: {},
      descriptions: [{ file: frame.file, title: frame.title, x: frame.x, y: frame.y,
        width: frame.width, height: frame.height, z: frame.z, preparation: "unprepared" }] };
    const violations = [{ ruleId: "spacing-scale", severity: "warning" as const, file: frame.file,
      message: "Use a spacing token.", line: 2, column: 1, oid: "hero" }];
    current.lint.violations = violations;
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const published = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    const listener = vi.fn();
    const unsubscribe = designWorkspaceSnapshotCache.subscribe(workspaceId, listener);
    platformMocks.setRuntimeAudit.mockResolvedValue({ sourceVersion: frame.sourceVersion, violations: violations.map((row) => ({ ...row })) });
    try {
      await reconcileDesignWorkspaceRuntimeAudit({ workspaceId, frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [] });
      expect(platformMocks.setRuntimeAudit).toHaveBeenCalledTimes(1);
      expect(listener).not.toHaveBeenCalled();
      expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId)).toBe(published);
    } finally { unsubscribe(); }
  });

  it.each(["audit-limit", "layer-tree-limit"] as const)("replaces and clears a lazy frame's %s warning without changing other lint", async (ruleId) => {
    const workspaceId = "ws_lazy_audit";
    const current = snapshot([{ file: "home.html" }, { file: "other.html" }]);
    const frame = current.frames[0]!;
    current.preparation = { epoch: 1, revision: "a".repeat(64), current: [frame.file], errors: {},
      descriptions: current.frames.map(({ file, title, x, y, width, height, z }) => ({ file, title, x, y, width, height, z, preparation: "unprepared" })) };
    const previous = { ruleId, severity: "warning" as const, file: frame.file, oid: "root",
      message: "Old inspection limit.", fix: "Simplify this frame.", line: 1, column: 1 };
    const otherFrame = { ...previous, file: "other.html" };
    const sourceLint = { ...previous, ruleId: "missing-asset", message: "A referenced asset is missing." };
    current.lint.violations = [previous, otherFrame, sourceLint];
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const fresh = { ...previous, message: "Updated inspection limit.", line: 3 };
    platformMocks.setRuntimeAudit
      .mockResolvedValueOnce({ sourceVersion: frame.sourceVersion, violations: [fresh] })
      .mockResolvedValueOnce({ sourceVersion: frame.sourceVersion, violations: [] });

    await reconcileDesignWorkspaceRuntimeAudit({ workspaceId, frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [fresh] });
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.lint.violations).toEqual([otherFrame, sourceLint, fresh]);
    await reconcileDesignWorkspaceRuntimeAudit({ workspaceId, frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [] });
    const next = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!;
    expect(next.lint.violations).toEqual([otherFrame, sourceLint]);
    expect(next.preparation).toBe(current.preparation);
    expect(platformMocks.readSnapshot).not.toHaveBeenCalled();
  });

  it("never lets a runtime audit's direct read replace a newer agent save", async () => {
    // A frame becomes ready, so its audit reconciles with a direct aggregate
    // read. While that read is in flight an agent saves another file and the
    // watcher invalidates the snapshot. The older read must not publish over
    // that invalidation, or the saved step stays invisible until a later event.
    const workspaceId = "ws_design";
    const current = snapshot();
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const audited = current.frames[0]!;
    let finishRead!: (value: DesignWorkspaceSnapshotWire) => void;
    platformMocks.setRuntimeAudit.mockResolvedValue(undefined);
    platformMocks.readSnapshot.mockImplementationOnce(
      () =>
        new Promise<DesignWorkspaceSnapshotWire>((resolve) => {
          finishRead = resolve;
        }),
    );
    const reconcile = reconcileDesignWorkspaceRuntimeAudit({
      workspaceId,
      frame: audited.file,
      sourceVersion: audited.sourceVersion,
      warnings: [],
    });
    await vi.waitFor(() =>
      expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(1),
    );
    applyDesignWorkspaceRefreshVersion(workspaceId, 1);
    applyDesignWorkspaceRefreshVersion(workspaceId, 2);
    // The read began before the save, so it lacks the agent's new frame.
    finishRead(snapshot());
    await reconcile;

    const saved = snapshot([{ file: "home.html" }, { file: "card.html" }]);
    platformMocks.readSnapshot.mockResolvedValueOnce(saved);
    const revalidated = await designWorkspaceSnapshotCache.load(
      workspaceId,
      () => fetchDesignWorkspaceSnapshot(workspaceId),
      { maxAgeMs: 10_000 },
    );
    expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(2);
    expect(revalidated.frames.map((frame) => frame.file)).toEqual([
      "home.html",
      "card.html",
    ]);
  });

  it("never lets a runtime audit's direct read publish an edit that is still being taken over", async () => {
    // The engine has saved the edit, but its reply has yet to bring the painted
    // document along: publishing it here would load that document again.
    const workspaceId = "ws_design";
    const current = snapshot([{ file: "home.html" }, { file: "card.html" }]);
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const [audited, edited] = current.frames as [(typeof current.frames)[0], (typeof current.frames)[0]];
    let finishRead!: (value: DesignWorkspaceSnapshotWire) => void;
    platformMocks.setRuntimeAudit.mockResolvedValue(undefined);
    platformMocks.readSnapshot.mockImplementationOnce(() => new Promise<DesignWorkspaceSnapshotWire>((resolve) => { finishRead = resolve; }));
    let finishEdit!: (value: unknown) => void;
    platformMocks.createFrame.mockImplementationOnce(() => new Promise((resolve) => { finishEdit = resolve; }));
    const editing = createDesignFrameAndRefresh(workspaceId);
    const reconcile = reconcileDesignWorkspaceRuntimeAudit({
      workspaceId, frame: audited.file, sourceVersion: audited.sourceVersion, warnings: [],
    });
    await vi.waitFor(() => expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(1));
    const saved = { ...current, frames: [audited, { ...edited, sourceVersion: "f".repeat(24) }] };
    finishRead(saved);
    await reconcile;
    const held = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    expect(held.data).toBe(current);

    finishEdit({ frame: saved.frames[1], snapshot: saved });
    await editing;
    const settled = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    expect(settled.data?.frames[1]?.sourceVersion).toBe("f".repeat(24));
    expect(settled.invalidationVersion).toBe(held.invalidationVersion + 1);
  });

  it("re-reads instead of publishing an audit read older than a published reply", async () => {
    const workspaceId = "ws_design";
    const current = snapshot();
    designWorkspaceSnapshotCache.setData(workspaceId, current);
    const audited = current.frames[0]!;
    let finishRead!: (value: DesignWorkspaceSnapshotWire) => void;
    platformMocks.setRuntimeAudit.mockResolvedValue(undefined);
    platformMocks.readSnapshot.mockImplementationOnce(
      () =>
        new Promise<DesignWorkspaceSnapshotWire>((resolve) => {
          finishRead = resolve;
        }),
    );
    const reconcile = reconcileDesignWorkspaceRuntimeAudit({
      workspaceId,
      frame: audited.file,
      sourceVersion: audited.sourceVersion,
      warnings: [],
    });
    await vi.waitFor(() =>
      expect(platformMocks.readSnapshot).toHaveBeenCalledTimes(1),
    );
    // A confirmed reply publishes a newer aggregate while the read runs.
    const published = snapshot([{ file: "home.html" }, { file: "card.html" }]);
    designWorkspaceSnapshotCache.setData(workspaceId, published);
    const invalidation =
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).invalidationVersion;
    finishRead(snapshot());
    await reconcile;

    const after = designWorkspaceSnapshotCache.getSnapshot(workspaceId);
    expect(after.data?.frames.map((frame) => frame.file)).toEqual([
      "home.html",
      "card.html",
    ]);
    expect(after.invalidationVersion).toBe(invalidation + 1);
  });

  it("does not reuse tokens from another token source generation or theme value", () => {
    const previous = snapshot();
    const next = snapshot();
    next.tokenSourceVersion = "tokens-generation-000002";
    next.tokens[0] = {
      ...next.tokens[0]!,
      themeValues: { dark: "cyan" },
    };

    const stable = stabilizeDesignWorkspaceSnapshot(previous, next);

    expect(stable).not.toBe(previous);
    expect(stable.tokens[0]).not.toBe(previous.tokens[0]);
    expect(stable.tokenSourceVersion).toBe("tokens-generation-000002");
  });

  it("coalesces sibling observers of one refresh generation", () => {
    designWorkspaceSnapshotCache.setData("ws_design", snapshot());
    const initial =
      designWorkspaceSnapshotCache.getSnapshot("ws_design").invalidationVersion;

    applyDesignWorkspaceRefreshVersion("ws_design", 4);
    applyDesignWorkspaceRefreshVersion("ws_design", 4);
    expect(
      designWorkspaceSnapshotCache.getSnapshot("ws_design").invalidationVersion,
    ).toBe(initial);

    applyDesignWorkspaceRefreshVersion("ws_design", 5);
    applyDesignWorkspaceRefreshVersion("ws_design", 5);
    expect(
      designWorkspaceSnapshotCache.getSnapshot("ws_design").invalidationVersion,
    ).toBe(initial + 1);
  });

  it("invalidates every frame foundation after a geometry transaction", async () => {
    const workspaceId = "ws_design";
    const frame = "home.html";
    const current = snapshot([{ file: frame }, { file: "pricing.html" }]);
    const keys = current.frames.map((candidate) =>
      designFoundationKey(workspaceId, candidate.file, candidate.sourceVersion),
    );
    for (const key of keys) {
      designFoundationCache.setData(key, {
        summary: { revision: "old" },
      } as never);
    }
    const before = keys.map(
      (key) => designFoundationCache.getSnapshot(key).invalidationVersion,
    );
    const geometry = { x: 40, y: 20, w: 1_440, h: 900, z: 0 };
    platformMocks.updateCanvas.mockResolvedValue({
      geometry,
      snapshot: current,
    });

    await updateDesignFrameGeometryCached(workspaceId, frame, geometry);

    expect(
      keys.map(
        (key) => designFoundationCache.getSnapshot(key).invalidationVersion,
      ),
    ).toEqual(before.map((version) => version + 1));
  });

  it("invalidates sibling foundations after every Foundation mutation path", async () => {
    const workspaceId = "ws_design";
    const current = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    platformMocks.applyTransaction.mockResolvedValue({
      result: null,
      snapshot: current,
    });
    platformMocks.history.mockResolvedValue({
      result: null,
      snapshot: current,
    });
    platformMocks.updateToken.mockResolvedValue({ snapshot: current });
    const mutations = [
      () => applyDesignTransactionCached(workspaceId, "home.html", {} as never),
      () => applyDesignHistoryCached(workspaceId, "home.html", "undo"),
      () =>
        updateDesignTokenCached(workspaceId, {
          frame: "home.html",
          name: "--accent",
          theme: null,
          value: "orchid",
          sourceVersion: current.tokenSourceVersion,
        }),
    ];

    for (const mutate of mutations) {
      resetDesignWorkspaceCacheForTests();
      const keys = current.frames.map((frame) =>
        designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
      );
      for (const key of keys) {
        designFoundationCache.setData(key, {
          summary: { revision: "old" },
        } as never);
      }
      const before = keys.map(
        (key) => designFoundationCache.getSnapshot(key).invalidationVersion,
      );

      await mutate();

      expect(
        keys.map(
          (key) => designFoundationCache.getSnapshot(key).invalidationVersion,
        ),
      ).toEqual(before.map((version) => version + 1));
    }
  });

  it("invalidates retained foundations when external workspace state changes", () => {
    const workspaceId = "ws_design";
    const key = designFoundationKey(
      workspaceId,
      "home.html",
      snapshot().frames[0]!.sourceVersion,
    );
    designFoundationCache.setData(key, {
      summary: { revision: "old" },
    } as never);
    const before = designFoundationCache.getSnapshot(key).invalidationVersion;

    invalidateDesignWorkspaceSnapshot(workspaceId);

    expect(designFoundationCache.getSnapshot(key).invalidationVersion).toBe(
      before + 1,
    );
  });

  it("hydrates a bounded safe preview across a renderer reload", async () => {
    const workspaceId = "ws_boot_preview";
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
      key: (index: number) => [...storage.keys()][index] ?? null,
      get length() {
        return storage.size;
      },
    } satisfies Storage);
    const expected = snapshot();
    platformMocks.readSnapshot.mockResolvedValue(expected);

    await refreshDesignWorkspaceSnapshot(workspaceId);
    expect(storage.size).toBeGreaterThan(0);

    vi.resetModules();
    const reloaded = await import("../state/design-workspace-cache");
    const boot =
      reloaded.designWorkspaceSnapshotCache.peekSnapshot(workspaceId);

    expect(boot.data?.frames).toEqual(expected.frames.map((frame) => ({ ...frame, pageId: "main" })));
    expect(boot.data?.pages).toEqual([{ id: "main", title: "Design", folder: "", frameFiles: expected.frames.map((frame) => frame.file) }]);
    expect(boot.data?.tokens).toEqual(expected.tokens);
    // The HTTP capability is derived from the engine's per-process secret and
    // embedded asset bytes can be large; neither belongs in a renderer boot
    // cache. The connected exact-key refresh restores both.
    expect(boot.data?.protocolCapability).toBeNull();
    expect(boot.data?.assets[0]?.dataUrl).toBeNull();
    expect(boot.invalidationVersion).toBeGreaterThan(0);
  });

  it("mirrors admitted lazy pages, only prepared geometry, and the latest publication", async () => {
    const { storage, setItem } = stubBootStorage();
    let flush: (() => void) | undefined;
    const requestIdleCallback = vi.fn((callback: () => void) => {
      flush = callback;
      return 1;
    });
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      requestIdleCallback,
      cancelIdleCallback: vi.fn(),
      setTimeout: vi.fn(() => 2),
      clearTimeout: vi.fn(),
    });
    const workspaceId = "ws_lazy_mirror";
    const earlier = lazySnapshot(["prepared.html", "old-pending.html"], "prepared.html");
    const latest = lazySnapshot(["prepared.html", "new-pending.html"], "prepared.html");
    latest.frames[0]!.x = 412;

    primeDesignWorkspaceSnapshot(workspaceId, earlier);
    primeDesignWorkspaceSnapshot(workspaceId, latest);
    expect(requestIdleCallback).toHaveBeenCalledOnce();
    expect(setItem).not.toHaveBeenCalled();
    flush?.();
    expect(setItem).toHaveBeenCalledOnce();
    expect(storage.has("zeros-design-workspace-snapshots-v1")).toBe(true);

    const mirrored = readDesignWorkspaceBootSnapshots().get(workspaceId);
    expect(mirrored?.pages?.[0]?.frameFiles).toEqual(["prepared.html", "new-pending.html"]);
    expect(mirrored?.frames).toMatchObject([{ file: "prepared.html", x: 412 }]);
    expect(mirrored?.frames).toHaveLength(1);
    expect(mirrored?.frames?.map((frame) => frame.file)).not.toContain("new-pending.html");
    expect(mirrored?.frames?.[0]?.sourceVersion).toBe(latest.frames[0]?.sourceVersion);
    expect(mirrored?.frames?.[0]).not.toHaveProperty("source");
    expect(mirrored?.frames?.[0]).not.toHaveProperty("srcDoc");
    expect(mirrored?.preparation).toBeUndefined();
  });

  it("does not let a late read or cloud publication replace the admitted local mirror", async () => {
    stubBootStorage();
    vi.useFakeTimers();
    const workspaceId = "ws_lazy_mirror_race";
    const pending = deferred<DesignWorkspaceSnapshotWire>();
    platformMocks.readSnapshot.mockReturnValue(pending.promise);
    warmDesignWorkspaceSnapshot(workspaceId);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(platformMocks.readSnapshot).toHaveBeenCalledOnce();

    const latest = snapshot([{ file: "new.html", x: 440 }]);
    latest.directoryId = "design_new";
    latest.pages = [{ id: "main", title: "Main", folder: "", frameFiles: ["new.html"] }];
    primeDesignWorkspaceSnapshot(workspaceId, latest);
    const stale = snapshot([{ file: "old.html", x: 10 }]);
    stale.directoryId = "design_old";
    stale.pages = [{ id: "main", title: "Main", folder: "", frameFiles: ["old.html"] }];
    pending.resolve(stale);
    for (let index = 0; index < 16; index += 1) await Promise.resolve();

    const cloudId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    primeDesignWorkspaceSnapshot(cloudId, latest);
    await vi.runAllTimersAsync();

    expect(readDesignWorkspaceBootSnapshots().get(workspaceId)?.pages?.[0]?.frameFiles).toEqual(["new.html"]);
    expect(readDesignWorkspaceBootSnapshots().has(cloudId)).toBe(false);
    const stalePages = lazySnapshot(["stale-page.html"]);
    stalePages.preparation!.stalePages = ["main"];
    primeDesignWorkspaceSnapshot(workspaceId, stalePages);
    await vi.runAllTimersAsync();
    expect(readDesignWorkspaceBootSnapshots().get(workspaceId)?.pages?.[0]?.frameFiles).toEqual(["new.html"]);
  });

  it("does not queue an explicit refresh result after a newer cache publication", async () => {
    stubBootStorage();
    vi.useFakeTimers();
    const workspaceId = "ws_refresh_mirror_race";
    const pending = deferred<DesignWorkspaceSnapshotWire>();
    platformMocks.readSnapshot.mockReturnValue(pending.promise);
    const refresh = refreshDesignWorkspaceSnapshot(workspaceId);
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    expect(platformMocks.readSnapshot).toHaveBeenCalledOnce();

    const latest = snapshot([{ file: "new.html", x: 440 }]);
    latest.directoryId = "design_new";
    latest.pages = [{ id: "main", title: "Main", folder: "", frameFiles: ["new.html"] }];
    primeDesignWorkspaceSnapshot(workspaceId, latest);
    const stale = snapshot([{ file: "old.html", x: 10 }]);
    stale.directoryId = "design_old";
    stale.pages = [{ id: "main", title: "Main", folder: "", frameFiles: ["old.html"] }];
    pending.resolve(stale);
    await refresh;
    await vi.runAllTimersAsync();

    expect(readDesignWorkspaceBootSnapshots().get(workspaceId)?.pages?.[0]?.frameFiles).toEqual(["new.html"]);
  });

  it("queues an observed snapshot only when it is the exact admitted local object", async () => {
    stubBootStorage();
    vi.useFakeTimers();
    const workspaceId = "ws_observed_mirror";
    const admitted = lazySnapshot(["main.html"]);
    designWorkspaceSnapshotCache.setData(workspaceId, admitted);
    observeDesignDirectory(workspaceId, admitted);
    const late = { ...admitted, directoryId: "design_replaced" };
    observeDesignDirectory(workspaceId, late);
    await vi.runAllTimersAsync();

    expect(readDesignWorkspaceBootSnapshots().get(workspaceId)?.pages?.[0]?.frameFiles).toEqual(["main.html"]);
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).toBe(admitted);
  });

  it("never reuses a persisted preview for an adapted workspace path", () => {
    const cached = snapshot();
    expect(designWorkspaceSnapshotMatchesPath(cached, "/work/design")).toBe(
      true,
    );
    expect(
      designWorkspaceSnapshotMatchesPath(cached, "/private/work/design"),
    ).toBe(false);
    expect(
      designWorkspaceSnapshotMatchesPath(cached, "/work/restored-design"),
    ).toBe(false);
  });

  it.each(["undo", "redo"] as const)(
    "keeps local %s free of cloud render preconditions and updates only its own snapshot",
    async (direction) => {
      const workspaceId = "ws_local_design";
      const cloudId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
      const current = snapshot([{ file: "home.html", x: 40 }, { file: "pricing.html" }]);
      const confirmedVersion = current.frames[0].sourceVersion;
      const restored = snapshot([{ file: "home.html", x: 0 }, { file: "pricing.html" }]);
      restored.frames[0].sourceVersion = "f".repeat(24);
      designWorkspaceSnapshotCache.setData(workspaceId, current);
      designWorkspaceSnapshotCache.setData(cloudId, current);
      platformMocks.history.mockResolvedValue({
        result: {
          revision: "previous-revision",
          receipt: { status: "applied", beforeRevision: "local-revision", afterRevision: "previous-revision" },
        },
        historyFrame: "home.html",
        snapshot: restored,
      });

      await applyDesignHistoryCached(workspaceId, "pricing.html", direction);

      expect(platformMocks.history).toHaveBeenCalledExactlyOnceWith(workspaceId, "pricing.html", direction, undefined);
      expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[0]).toMatchObject({ x: 0, sourceVersion: "f".repeat(24) });
      expect(designWorkspaceSnapshotCache.peekSnapshot(cloudId).data).toBe(current);
      expect(designWorkspaceSnapshotCache.peekSnapshot(cloudId).data?.frames[0]).toMatchObject({ x: 40, sourceVersion: confirmedVersion });
    },
  );

  it("sends every confirmed cloud frame generation for history independently of focus", async () => {
    const workspaceId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const current = snapshot([{ file: "home.html" }, { file: "pricing.html" }]);
    platformMocks.readSnapshot.mockResolvedValue(current);
    await refreshDesignWorkspaceSnapshot(workspaceId);
    platformMocks.history.mockResolvedValue({ result: null, snapshot: current });

    await applyDesignHistoryCached(workspaceId, "pricing.html", "undo");

    expect(platformMocks.history).toHaveBeenCalledWith(workspaceId, "pricing.html", "undo",
      Object.fromEntries(current.frames.map(frame => [frame.file, frame.sourceVersion])));
  });

  it("surfaces an exact refresh failure after hiding a mismatched boot preview", () => {
    const cached = snapshot();
    const error = new Error("restored checkout is unavailable");
    const presented = presentDesignWorkspaceSnapshotRead(
      {
        data: cached,
        loading: false,
        refreshing: false,
        error,
        updatedAt: 1,
        invalidationVersion: 1,
        refresh: vi.fn(),
      },
      "/work/restored-design",
      true,
    );

    expect(presented.data).toBeUndefined();
    expect(presented.loading).toBe(false);
    expect(presented.error).toBe(error);
  });

  it("rejects malformed persisted snapshots instead of partially hydrating", () => {
    const malformed = snapshot();
    malformed.frames[0] = {
      ...malformed.frames[0]!,
      sourceVersion: "not-a-generation",
    };
    expect(safeDesignWorkspaceBootSnapshot(malformed)).toBeNull();

    const unsafeGeometry = snapshot();
    unsafeGeometry.frames[0] = {
      ...unsafeGeometry.frames[0]!,
      width: -1,
    };
    expect(safeDesignWorkspaceBootSnapshot(unsafeGeometry)).toBeNull();
  });
  it("preserves directory identity across boot and refuses to share a replacement's snapshot", () => {
    const previous = { ...snapshot(), directoryId: "design_first", directory: "First Design" };
    const next = { ...snapshot(), directoryId: "design_second", directory: "Second Design" };
    expect(stabilizeDesignWorkspaceSnapshot(previous, next)).toBe(next);
    expect(safeDesignWorkspaceBootSnapshot(next)).toMatchObject({ directoryId: "design_second", directory: "Second Design", protocolCapability: null });
    expect(safeDesignWorkspaceBootSnapshot({ ...next, directoryId: "bad\0id" })).toBeNull();
  });

});

describe("page-scoped write acknowledgements", () => {
  it("keeps confirmed pages it was not resent and revalidates one the engine no longer matches", () => {
    resetDesignWorkspaceCacheForTests();
    const workspaceId = "ws_page_scoped_ack";
    const description = (file: string, frameId: string, pageId: string) => ({ preparation: "unprepared" as const, file, frameId, pageId,
      title: frameId, kind: "frame" as const, x: 0, y: 0, width: 100, height: 100, z: 0 });
    const base = { ...snapshot([]), directoryId: "design_pages", frames: [] };
    const previous: DesignWorkspaceSnapshotWire = { ...base, preparation: { revision: "a".repeat(64), epoch: 1, current: [], errors: {},
      descriptions: [description("one/a.html", "a", "one")], pageHashes: { one: "1".repeat(32), two: "2".repeat(32) } } };
    designWorkspaceSnapshotCache.setData(workspaceId, previous);
    const ack = (oneHash: string): DesignWorkspaceSnapshotWire => ({ ...base, pageCatalog: { revision: "b".repeat(64), pages: [
      { id: "one", title: "One", folder: "one", count: 1, hash: oneHash },
      { id: "two", title: "Two", folder: "two", count: 1, hash: "3".repeat(32) }],
      frames: [{ id: "b", pageId: "two", source: "two/b.html", title: "b", kind: "html", x: 0, y: 0, width: 100, height: 100, z: 0,
        order: 0, preparation: "unprepared" }] } });
    const read = () => designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    const version = read().invalidationVersion;
    primeDesignWorkspaceSnapshot(workspaceId, ack("1".repeat(32)));
    expect(read().invalidationVersion).toBe(version);
    expect(read().data?.preparation?.pageHashes).toEqual({ one: "1".repeat(32), two: "3".repeat(32) });
    expect(read().data?.pages?.map((page) => page.frameFiles)).toEqual([["one/a.html"], ["two/b.html"]]);
    primeDesignWorkspaceSnapshot(workspaceId, ack("9".repeat(32)));
    expect(read().invalidationVersion).toBe(version + 1);
    expect(read().data?.preparation?.stalePages).toEqual(["one"]);
    expect(read().data?.pages?.[0]?.frameFiles).toEqual(["one/a.html"]);
  });
});
