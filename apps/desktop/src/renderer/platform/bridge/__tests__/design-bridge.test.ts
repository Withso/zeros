import { describe, expect, it, vi } from "vitest";

import { setDesignKnownPagesReader, bridgeDesignHistory, bridgeDesignSnapshot, bridgeDesignFrame, bridgeDesignPrepareFrames, bridgeDesignTransferNode, bridgeDesignDuplicateFrame, bridgeDesignMoveFrames, bridgeDesignUpdateCanvas, bridgeDesignCreateFrame, bridgeDesignDeleteFrame, bridgeDesignUpdateStyles, bridgeDesignSetText, bridgeDesignWriteHtml, bridgeDesignInsertAsset, isDesignWorkspaceSnapshotWire, normalizeDesignWorkspaceSnapshotPages } from "../design-bridge";
import type { RuntimeClient } from "../ws-client";
import { DESIGN_COMPONENT_IDENTITY_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_PARAM,
  DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY } from "@zeros/protocol/design-catalog";
import { DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY } from "@zeros/protocol/design-relocation";

function scopedSnapshot() {
  const descriptor = { id: "home", pageId: "screens", source: "page-1/home.html", title: "Home", kind: "html" as const,
    x: 0, y: 0, width: 390, height: 844, z: 0, order: 0, preparation: "unprepared" as const };
  return { protocolCapability: null, directoryId: "design_a", mutationCatalog: { revision: "a".repeat(64), frames: [descriptor] },
    pages: [{ id: "screens", title: "Screens", folder: "page-1", frameFiles: [descriptor.source], frameIds: [descriptor.id] }],
    frames: [{ file: descriptor.source, frameId: descriptor.id, pageId: descriptor.pageId, kind: "frame" as const,
      title: descriptor.title, x: 0, y: 0, width: 390, height: 844, z: 0, nodeCount: 1, modifiedAt: 1, sourceVersion: "a".repeat(24) }],
    tokens: [], assets: [], tokenSourceVersion: "a".repeat(24),
    lint: { workspacePath: "/work/design", checkedFiles: [], violations: [], healedOids: 0 } };
}

describe("Design bridge read budgets", () => {
  it("opts into component identity only when the Local engine advertises it", async () => {
    const snapshot = scopedSnapshot();
    const frame = { ...snapshot.frames[0]!, componentIdentity: null };
    const snapshotWithIdentity = { ...snapshot, frames: [frame] };
    const request = vi.fn(async (message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", result:
      message.op === "design.frames.prepare"
        ? { directoryId: "design_a", catalogRevision: "a".repeat(64), frames: [frame], errors: [] }
        : message.op === "design.frame"
          ? { frame: { ...frame, source: "<main></main>", srcDoc: "<main></main>", tree: [] } }
          : message.op === "design.history.undo"
            ? { result: null, snapshot: snapshotWithIdentity }
            : { snapshot: snapshotWithIdentity },
    }));
    const capable = { request, supportsEngineCapability: (capability: string) =>
      capability === DESIGN_COMPONENT_IDENTITY_CAPABILITY || capability === DESIGN_LAZY_PREPARATION_CAPABILITY } as unknown as RuntimeClient;
    const legacy = { request, supportsEngineCapability: (capability: string) => capability === DESIGN_LAZY_PREPARATION_CAPABILITY } as unknown as RuntimeClient;

    await bridgeDesignPrepareFrames(capable, { workspaceId: "local", directoryId: "design_a", catalogRevision: "a".repeat(64), files: [frame.file] });
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ op: "design.frames.prepare", params: { includeComponentIdentity: true } });
    await bridgeDesignPrepareFrames(legacy, { workspaceId: "local", directoryId: "design_a", catalogRevision: "a".repeat(64), files: [frame.file] });
    expect(request.mock.calls.at(-1)?.[0]).not.toHaveProperty("params.includeComponentIdentity");

    await bridgeDesignFrame(capable, "local", frame.file);
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ op: "design.frame", params: { includeComponentIdentity: true } });
    expect((await bridgeDesignSnapshot(capable, "local")).frames[0]?.componentIdentity).toBeNull();
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ op: "design.snapshot", params: { includeComponentIdentity: true } });

    const mutationClient = { request, supportsEngineCapability: (capability: string) =>
      capability === DESIGN_COMPONENT_IDENTITY_CAPABILITY || capability === DESIGN_MUTATION_SNAPSHOTS_CAPABILITY } as unknown as RuntimeClient;
    await bridgeDesignHistory(mutationClient, "local", frame.file, "undo");
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ op: "design.history.undo", params: { includeComponentIdentity: true } });
  });

  it("validates scoped mutation descriptors against complete page and source identities", () => {
    const snapshot = scopedSnapshot();
    expect(isDesignWorkspaceSnapshotWire(snapshot)).toBe(true);
    for (const pages of [{}, [null], [{ ...snapshot.pages[0], frameIds: ["wrong"] }], [],
      [{ ...snapshot.pages[0], frameFiles: [] }]]) {
      expect(isDesignWorkspaceSnapshotWire({ ...snapshot, pages })).toBe(false);
    }
    for (const frames of [[null], [{ ...snapshot.frames[0], frameId: "wrong" }], [{ ...snapshot.frames[0], width: 400 }],
      [snapshot.frames[0], snapshot.frames[0]]]) {
      expect(isDesignWorkspaceSnapshotWire({ ...snapshot, frames })).toBe(false);
    }
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, mutationCatalog: { ...snapshot.mutationCatalog,
      frames: [...snapshot.mutationCatalog.frames, ...snapshot.mutationCatalog.frames] } })).toBe(false);
  });

  it("pastes a cut only through an engine (Local or a cloud VM's) that pastes from the captured source", async () => {
    const snapshot = scopedSnapshot();
    const request = vi.fn(async (_message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", result: { frame: snapshot.frames[0], snapshot } }));
    const placementOnly = { request, supportsEngineCapability: (capability: string) => capability === DESIGN_COPY_PLACEMENT_CAPABILITY } as unknown as RuntimeClient;
    const cut = { cutFrameId: "frame_original", cutTitle: "Canvas name", cutKind: "text" as const, sourceVersion: "a".repeat(24), geometry: { x: 0, y: 0, w: 390, h: 844, z: 0 }, cutSource: "<!doctype html>" };
    await expect(bridgeDesignDuplicateFrame(placementOnly, "local", snapshot.frames[0]!.file, undefined, cut)).rejects.toThrow(/cut frame/i);
    await expect(bridgeDesignTransferNode(placementOnly, "local", {
      frame: snapshot.frames[0]!.file, nodeId: "child", duplicateNodeId: "copy", sourceVersion: "a".repeat(24),
      cutSource: "<!doctype html>", x: 0, y: 0, w: 10, h: 10, z: 1,
    })).rejects.toThrow(/cut layer/i);
    const capable = { request, supportsEngineCapability: (capability: string) =>
      capability === DESIGN_COPY_PLACEMENT_CAPABILITY || capability === DESIGN_CUT_PASTE_CAPABILITY } as unknown as RuntimeClient;
    expect(request).not.toHaveBeenCalled();
    // A previous cut-capable engine ignores the optional metadata and supplies its own restored identity.
    for (const workspaceId of ["local", "cloud://org/workspace"]) {
      const reply = await bridgeDesignDuplicateFrame(capable, workspaceId, snapshot.frames[0]!.file, undefined, cut);
      expect(reply.frame).toMatchObject({ frameId: "home", title: "Home", kind: "frame" });
      expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ op: "design.frame.duplicate", params: expect.objectContaining({ workspaceId, cutSource: "<!doctype html>", cutFrameId: "frame_original", cutTitle: "Canvas name", cutKind: "text" }) });
    }
  });

  it("fails closed before sending linked-copy intent to cloud or an unsupported Local engine", async () => {
    const snapshot = scopedSnapshot();
    const request = vi.fn(async (_message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", result: { frame: snapshot.frames[0], snapshot } }));
    const unsupported = { request, supportsEngineCapability: () => false } as unknown as RuntimeClient;
    const linked = { sourceVersion: "a".repeat(24), componentCopy: { variant: "compact" } };
    await expect(bridgeDesignDuplicateFrame(unsupported, "local", snapshot.frames[0]!.file, undefined, linked)).rejects.toThrow(/linked instance/i);
    await expect(bridgeDesignDuplicateFrame(unsupported, "cloud://org/workspace", snapshot.frames[0]!.file, undefined, linked)).rejects.toThrow(/linked instance/i);
    const placementOnly = { request, supportsEngineCapability: (capability: string) => capability === DESIGN_COPY_PLACEMENT_CAPABILITY } as unknown as RuntimeClient;
    await expect(bridgeDesignTransferNode(placementOnly, "local", {
      frame: snapshot.frames[0]!.file, nodeId: "body", duplicateNodeId: "copy", sourceVersion: "a".repeat(24),
      componentCopy: { variant: null }, x: 0, y: 0, w: 390, h: 844, z: 1,
    })).rejects.toThrow(/linked instance/i);
    expect(request).not.toHaveBeenCalled();

    const capable = { request, supportsEngineCapability: (capability: string) => capability === DESIGN_LINKED_COMPONENT_COPY_CAPABILITY } as unknown as RuntimeClient;
    await bridgeDesignDuplicateFrame(capable, "local", snapshot.frames[0]!.file, undefined, linked);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      op: "design.frame.duplicate",
      params: expect.objectContaining({ componentCopy: { variant: "compact" }, sourceVersion: "a".repeat(24) }),
    });
  });

  it.each([
    ["personal-local", true, true], ["organization-local", true, true],
    ["legacy-local", false, false], ["cloud://org/workspace", true, true], ["cloud://org/legacy", false, false],
  ] as const)("negotiates scoped mutation acknowledgements only with a capable engine: %s", async (workspaceId, capable, scoped) => {
    const snapshot = scopedSnapshot();
    const request = vi.fn(async (message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", result: {
      frame: message.op === "design.node.transfer" ? snapshot.frames[0]!.file : snapshot.frames[0], nodeId: "root", snapshot,
      geometry: { x: 0, y: 0, w: 390, h: 844, z: 0 }, deleted: { file: snapshot.frames[0]!.file },
      mutation: { changed: true, frame: { file: snapshot.frames[0]!.file } } } }));
    const bridge = { request, supportsEngineCapability: (capability: string) => capable && capability === DESIGN_MUTATION_SNAPSHOTS_CAPABILITY } as unknown as RuntimeClient;
    await bridgeDesignDuplicateFrame(bridge, workspaceId, snapshot.frames[0]!.file);
    await bridgeDesignTransferNode(bridge, workspaceId, { frame: snapshot.frames[0]!.file, sourceVersion: "a".repeat(24),
      nodeId: "root", x: 0, y: 0, w: 390, h: 844, z: 0 });
    const geometry = { x: 0, y: 0, w: 390, h: 844, z: 0 };
    await bridgeDesignUpdateCanvas(bridge, workspaceId, snapshot.frames[0]!.file, geometry);
    await bridgeDesignMoveFrames(bridge, workspaceId, [{ frame: snapshot.frames[0]!.file, from: geometry, to: geometry }]);
    await bridgeDesignCreateFrame(bridge, workspaceId, "New");
    await bridgeDesignDeleteFrame(bridge, workspaceId, snapshot.frames[0]!.file);
    const node = { frame: snapshot.frames[0]!.file, nodeId: "root", sourceVersion: "a".repeat(24) };
    await bridgeDesignUpdateStyles(bridge, workspaceId, { ...node, styles: { padding: "4px" } });
    await bridgeDesignSetText(bridge, workspaceId, { ...node, text: "Text" });
    await bridgeDesignWriteHtml(bridge, workspaceId, { ...node, html: "<span></span>", mode: "append" });
    await bridgeDesignInsertAsset(bridge, workspaceId, { frame: node.frame, sourceVersion: node.sourceVersion, assetPath: "assets/a.png", x: 0, y: 0 });
    expect(request).toHaveBeenCalledTimes(10);
    for (const [message] of request.mock.calls as unknown as Array<[{ params: Record<string, unknown> }]>) {
      expect(message.params.snapshotMode).toBe(scoped ? "scoped" : undefined);
    }
  });

  it.each([
    ["page hashes", [DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY], "local", true],
    ["engine without page scoping", [DESIGN_MUTATION_SNAPSHOTS_CAPABILITY], "local", false],
    ["cloud", [DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY], "cloud://org/workspace", true],
    ["cloud without page scoping", [DESIGN_MUTATION_SNAPSHOTS_CAPABILITY], "cloud://org/workspace", false],
    ["no confirmed hashes", [DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY], "unhashed", false],
  ] as const)("offers the client's page hashes only when negotiated: %s", async (_label, capabilities, workspaceId, sent) => {
    const hashes = { screens: "a".repeat(32) };
    setDesignKnownPagesReader((id) => (id === "local" || id.startsWith("cloud") ? hashes : undefined));
    const snapshot = scopedSnapshot();
    const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { frame: snapshot.frames[0], snapshot } }));
    const bridge = { request, supportsEngineCapability: (capability: string) => (capabilities as readonly string[]).includes(capability) } as unknown as RuntimeClient;
    await bridgeDesignCreateFrame(bridge, workspaceId, "New");
    const [[message]] = request.mock.calls as unknown as Array<[{ params: Record<string, unknown> }]>;
    expect(message.params.knownPages).toEqual(sent ? hashes : undefined);
    setDesignKnownPagesReader(undefined);
  });

  it("validates a page-scoped acknowledgement as complete pages without the full catalog", () => {
    const { mutationCatalog, pages: _pages, ...base } = scopedSnapshot();
    const descriptor = mutationCatalog.frames[0]!;
    const pageCatalog = { revision: "a".repeat(64),
      pages: [{ id: "screens", title: "Screens", folder: "page-1", count: 1, hash: "b".repeat(32) },
        { id: "other", title: "Other", folder: "other", count: 3, hash: "c".repeat(32) }],
      frames: [descriptor] };
    const snapshot = { ...base, pageCatalog };
    expect(isDesignWorkspaceSnapshotWire(snapshot)).toBe(true);
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, frames: [] , pageCatalog: { ...pageCatalog, frames: [] } })).toBe(true);
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, pages: _pages })).toBe(false);
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, mutationCatalog })).toBe(false);
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, frames: [{ ...snapshot.frames[0]!, width: 400 }] })).toBe(false);
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, frames: [{ ...snapshot.frames[0]!, pageId: "missing" }] })).toBe(false);
    expect(isDesignWorkspaceSnapshotWire({ ...snapshot, pageCatalog: { ...pageCatalog, frames: [{ ...descriptor, order: 1 }] } })).toBe(false);
  });

  it("refuses a style acknowledgement whose scoped frame does not match its catalog", async () => {
    const snapshot = scopedSnapshot();
    snapshot.frames[0]!.width = 400;
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: {
      mutation: { changed: true, frame: { file: snapshot.frames[0]!.file } }, snapshot } })) } as unknown as RuntimeClient;
    await expect(bridgeDesignUpdateStyles(bridge, "local", { frame: snapshot.frames[0]!.file, nodeId: "root",
      sourceVersion: "a".repeat(24), styles: { padding: "4px" } })).rejects.toThrow("malformed");
  });

  it.each([
    ["personal-local", true, true], ["organization-local", true, true],
    ["legacy-local", false, false], ["cloud://org/workspace", true, true], ["cloud://org/legacy", false, false],
  ] as const)("negotiates scoped Undo and Redo acknowledgements only with a capable engine: %s", async (workspaceId, capable, scoped) => {
    const snapshot = scopedSnapshot();
    const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { result: null, snapshot } }));
    const bridge = { request, supportsEngineCapability: (capability: string) => capable && capability === DESIGN_MUTATION_SNAPSHOTS_CAPABILITY } as unknown as RuntimeClient;
    await bridgeDesignHistory(bridge, workspaceId, snapshot.frames[0]!.file, "undo");
    await bridgeDesignHistory(bridge, workspaceId, null, "redo");
    expect(request).toHaveBeenCalledTimes(2);
    for (const [message] of request.mock.calls as unknown as Array<[{ params: Record<string, unknown> }]>) {
      expect(message.params.snapshotMode).toBe(scoped ? "scoped" : undefined);
    }
  });

  it("refuses an Undo acknowledgement whose scoped frame does not match its catalog", async () => {
    const snapshot = scopedSnapshot();
    snapshot.frames[0]!.width = 400;
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { result: null, snapshot } })) } as unknown as RuntimeClient;
    await expect(bridgeDesignHistory(bridge, "local", null, "undo")).rejects.toThrow("malformed");
  });

  it("refuses a copy acknowledgement whose source does not match its catalog", async () => {
    const snapshot = scopedSnapshot();
    snapshot.frames[0]!.frameId = "unrelated";
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { frame: snapshot.frames[0], snapshot } })) } as unknown as RuntimeClient;
    await expect(bridgeDesignDuplicateFrame(bridge, "local", snapshot.frames[0]!.file)).rejects.toThrow("malformed");
  });

  it.each(["ws_local", "cloud://org/workspace"])("never downgrades a copy to a destructive move on an unsupported %s engine", async workspaceId => {
    const bridge = { request: vi.fn(), supportsEngineCapability: () => false } as unknown as RuntimeClient;
    await expect(bridgeDesignTransferNode(bridge, workspaceId, { frame: "a.html", sourceVersion: "a".repeat(24), nodeId: "a", duplicateNodeId: "copy",
      x: 0, y: 0, w: 100, h: 100, z: 0 })).rejects.toThrow(/copy|update/i);
    await expect(bridgeDesignDuplicateFrame(bridge, workspaceId, "a.html", undefined, { sourceVersion: "a".repeat(24), geometry: { x: 20, y: 30, w: 100, h: 100, z: 1 } })).rejects.toThrow(/copy|update/i);
    expect(bridge.request).not.toHaveBeenCalled();
  });
  it.each([undefined, "page_123"])("accepts optional history page metadata from old/new engines: %s", async historyPageId => {
    const result = { result: null, snapshot: { protocolCapability: null, frames: [] }, ...(historyPageId ? { historyPageId } : {}) };
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result })) } as unknown as RuntimeClient;
    expect(await bridgeDesignHistory(bridge, "ws_local_design", null, "undo")).toEqual(result);
  });
  it.each([null, 3, "../page", ""])("rejects malformed history page metadata: %j", async historyPageId => {
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { result: null, historyPageId, snapshot: { protocolCapability: null, frames: [] } } })) } as unknown as RuntimeClient;
    await expect(bridgeDesignHistory(bridge, "ws_local_design", null, "undo")).rejects.toThrow("malformed");
  });
  it.each([undefined, "note_123", null])("accepts optional item history metadata from old/new engines: %s", async historyItemId => {
    const result = { result: null, snapshot: { protocolCapability: null, frames: [] }, ...(historyItemId !== undefined ? { historyItemId } : {}) };
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result })) } as unknown as RuntimeClient;
    expect(await bridgeDesignHistory(bridge, "ws_local_design", null, "undo")).toEqual(result);
  });
  it.each([3, "", "../item", "bad id"])("rejects malformed item history metadata: %j", async historyItemId => {
    const bridge = { request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { result: null, historyItemId, snapshot: { protocolCapability: null, frames: [] } } })) } as unknown as RuntimeClient;
    await expect(bridgeDesignHistory(bridge, "ws_local_design", null, "undo")).rejects.toThrow("malformed");
  });
  it.each(["undo", "redo"] as const)("preserves the local %s wire contract without cloud source versions", async direction => {
    const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { result: null, snapshot: { protocolCapability: null, frames: [] } } }));
    const bridge = { request } as unknown as RuntimeClient;

    await bridgeDesignHistory(bridge, "ws_local_design", "page-1/home.html", direction);

    expect(request).toHaveBeenCalledExactlyOnceWith({
      type: "WORKSPACE_REQUEST", op: `design.history.${direction}`,
      params: { workspaceId: "ws_local_design", frame: "page-1/home.html" },
    }, expect.anything());
  });

  it("normalizes older engine snapshots to one legacy root page", () => {
    const snapshot = {
      protocolCapability: null,
      frames: [{ file: "home.html", sourceVersion: "a".repeat(24), title: "Home", width: 390, height: 844, x: 0, y: 0, z: 0, nodeCount: 1, modifiedAt: 0 }],
      tokens: [],
      tokenSourceVersion: "a".repeat(24), assets: [],
      lint: { workspacePath: "/work/design", checkedFiles: ["home.html"], violations: [], healedOids: 0 },
    } as Parameters<typeof normalizeDesignWorkspaceSnapshotPages>[0];
    const normalized = normalizeDesignWorkspaceSnapshotPages(snapshot);
    expect(normalized.pages).toEqual([{ id: "main", title: "Design", folder: "", frameFiles: ["home.html"] }]);
    expect(normalized.frames[0].pageId).toBe("main");
    expect(normalizeDesignWorkspaceSnapshotPages(normalized)).toBe(normalized);
  });
  it.each([["personal-local", true], ["legacy-local", false], ["cloud://org/workspace", true]] as const)(
    "asks for the shows-nothing value on design reads and writes only from a capable engine: %s", async (workspaceId, asked) => {
      const snapshot = scopedSnapshot();
      const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { snapshot, frame: snapshot.frames[0], mutation: { changed: true, frame: { file: snapshot.frames[0]!.file } } } }));
      const bridge = { request, supportsEngineCapability: (capability: string) =>
        workspaceId !== "legacy-local" && capability === DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY } as unknown as RuntimeClient;
      await bridgeDesignSnapshot(bridge, workspaceId);
      await bridgeDesignSetText(bridge, workspaceId, { frame: snapshot.frames[0]!.file, nodeId: "root", sourceVersion: "a".repeat(24), text: "Text" });
      for (const [message] of request.mock.calls as unknown as Array<[{ params: Record<string, unknown> }]>)
        expect(message.params[DESIGN_OPTIONS_SHOW_NOTHING_PARAM]).toBe(asked ? true : undefined);
    });
  it("gives the aggregate cold snapshot enough time to scan a large document", async () => {
    let timeoutMs: number | undefined;
    const bridge = {
      request: async (
        _message: { type: string; op?: string },
        timeout?: number,
      ) => {
        timeoutMs = timeout;
        return {
          type: "WORKSPACE_RESPONSE",
          op: "design.snapshot",
          result: {
            snapshot: {
              protocolCapability: null,
              frames: [],
              tokens: [],
              tokenSourceVersion: "0".repeat(24),
              assets: [],
              lint: {
                workspacePath: "/work/design",
                checkedFiles: [],
                violations: [],
                healedOids: 0,
              },
            },
          },
        };
      },
    } as unknown as RuntimeClient;

    await bridgeDesignSnapshot(bridge, "ws_design");

    expect(timeoutMs).toBe(30_000);
  });

  it("rejects malformed or mismatched page frame owners without throwing", () => {
    const snapshot = {
      protocolCapability: null, pages: [{ id: "screens", title: "Screens", folder: "page-1", frameFiles: ["page-1/home.html"] }],
      frames: [{ file: "page-1/home.html", pageId: "screens" }], tokens: [], assets: [], tokenSourceVersion: "a".repeat(24),
      lint: { workspacePath: "/work/design", checkedFiles: [], violations: [], healedOids: 0 },
    };
    expect(isDesignWorkspaceSnapshotWire(snapshot)).toBe(true);
    for (const frames of [[null], [{ file: "page-1/home.html", pageId: "checkout" }], [{ file: "checkout/home.html" }], [snapshot.frames[0], snapshot.frames[0]]])
      expect(isDesignWorkspaceSnapshotWire({ ...snapshot, frames })).toBe(false);
  });
});
