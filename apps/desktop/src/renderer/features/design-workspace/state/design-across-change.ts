import { designFrameRuntime } from "../../../platform/bridge/design-frame-runtime";
import type { DesignSelectionTarget } from "../design-selected-targets";
import { paintDesignInspectorPreviewDetails } from "../design-workspace-overlays";
import { designWithoutBoundStyles } from "./design-component-bindings";
import { rememberDesignEditGroup } from "./design-edit-groups";
import { designFrameViews, isPreparedDesignFrame } from "./design-frame-view";
import { designHeldStateHolds } from "./design-held-state";
import { designHugFrameResize } from "./design-layout-owner-commit";
import { publishDesignLivePreviewStyles } from "./design-live-preview";
import { clearDesignNodeStylePreviewTransient, previewDesignNodeGeometry } from "./design-selection";
import { applyDesignEditCached, designWorkspaceSnapshotCache } from "./design-workspace-cache";
import { captureDesignPageOwner, isCurrentDesignPageOwner } from "./design-workspace-ui";

/** What a layer of one of the frames gets. */
export interface DesignLayerStyles extends Required<DesignSelectionTarget> { readonly styles: Readonly<Record<string, string | null>> }

const preparedFrame = (workspaceId: string, file: string) => {
  const frame = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).find((view) => view.file === file);
  return frame && isPreparedDesignFrame(frame) ? frame : null;
};

/** The latest picture asked for. An older one that comes back later must not
 * move an outline back. */
const asked = new Map<string, number>();
const ask = (workspaceId: string): (() => boolean) => {
  const turn = (asked.get(workspaceId) ?? 0) + 1;
  asked.set(workspaceId, turn);
  return () => asked.get(workspaceId) === turn;
};

/** Shows a value in every frame that is on the canvas. */
export async function previewDesignLayersAcross(workspaceId: string, updates: readonly DesignLayerStyles[]): Promise<void> {
  const latest = ask(workspaceId);
  await Promise.allSettled(updates.map(async ({ frame: file, nodeId, styles }) => {
    const frame = preparedFrame(workspaceId, file), own = designWithoutBoundStyles(workspaceId, frame, nodeId, styles);
    if (!frame || !own) return;
    publishDesignLivePreviewStyles(workspaceId, file, nodeId, own);
    const geometry = await previewDesignNodeGeometry({ workspaceId, frame, nodeId, styles: own });
    if (latest()) paintDesignInspectorPreviewDetails(workspaceId, file, geometry);
  }));
}

/** Takes back what was only shown. */
export async function cancelDesignLayersAcross(workspaceId: string, targets: readonly Required<DesignSelectionTarget>[]): Promise<void> {
  const latest = ask(workspaceId);
  await Promise.allSettled(targets.map(async ({ frame, nodeId }) => {
    const restored = await clearDesignNodeStylePreviewTransient({
      workspaceId, frame, nodeId, sourceVersion: preparedFrame(workspaceId, frame)?.sourceVersion ?? "",
    });
    if (latest()) paintDesignInspectorPreviewDetails(workspaceId, frame, restored);
  }));
}

/** Saves one change to layers in several frames, one edit for each frame, and
 * notes them as the one step they are for undo. */
export async function saveDesignLayersAcross(workspaceId: string, updates: readonly DesignLayerStyles[]): Promise<void> {
  if (updates.some(({ frame, nodeId }) => designHeldStateHolds(workspaceId, frame, [nodeId]))) return;
  const owner = captureDesignPageOwner(workspaceId);
  const files = [...new Set(updates.map(({ frame }) => frame))];
  const saving = Promise.allSettled(files.map(async (file) => {
    const frame = preparedFrame(workspaceId, file);
    if (!frame) throw new Error("A selected frame is still loading.");
    const layers = updates.flatMap(({ frame: own, nodeId, styles }) => {
      const kept = own === file ? designWithoutBoundStyles(workspaceId, frame, nodeId, styles) : null;
      return kept ? [{ nodeId, styles: kept }] : [];
    });
    if (!layers.length) return null;
    let before = frame.sourceVersion;
    const intent = `Set ${[...new Set(layers.flatMap(({ styles }) => Object.keys(styles)))].sort().join(", ")} in ${files.length} frames`;
    // No key to join it with the save before: each frame keeps every step, so
    // that undo finds the same number of them in all of the frames.
    const reply = await applyDesignEditCached(workspaceId, frame, async ({ assertCurrent }) => {
      const current = preparedFrame(workspaceId, file) ?? frame;
      before = current.sourceVersion;
      const resize = designFrameRuntime(workspaceId, file) ? await designHugFrameResize({ workspaceId, frame: current, updates: layers }) : null;
      assertCurrent();
      return {
        schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" },
        intent, createdAt: Date.now(),
        operations: [
          ...layers.map(({ nodeId, styles }) => ({
            operationId: `styles:${crypto.randomUUID()}`, type: "node.set-styles" as const, nodeId, styles,
            scope: "auto" as const, responsiveContext: "base" as const, stateContext: "default" as const,
          })),
          ...(resize ? [resize] : []),
        ],
      };
    });
    const after = reply.snapshot?.frames.find((saved) => saved.file === file)?.sourceVersion;
    return after && after !== before ? { frame: file, intent, before, after } : null;
  }));
  rememberDesignEditGroup(workspaceId, saving.then((saves) => saves.flatMap((save) => save.status === "fulfilled" && save.value ? [save.value] : [])));
  const saves = await saving;
  if (!isCurrentDesignPageOwner(owner)) return;
  const failed = files.filter((_, index) => saves[index]!.status === "rejected");
  if (!failed.length) return;
  await cancelDesignLayersAcross(workspaceId, updates.filter(({ frame }) => failed.includes(frame)));
  throw (saves.find((save) => save.status === "rejected") as PromiseRejectedResult).reason;
}
