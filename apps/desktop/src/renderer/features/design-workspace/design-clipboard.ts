/** Where a copied layer came from, as the canvas clipboard keeps it. */
export interface DesignClipboardOrigin {
  workspaceId: string;
  directoryId: string | undefined;
  directoryRevision: number | undefined;
}

/** Any page of the Design directory a layer was copied in takes its paste;
 * another workspace or directory, or the same one bound again, never sees it. */
export function designClipboardPasteAllowed(
  copied: DesignClipboardOrigin,
  current: DesignClipboardOrigin,
): boolean {
  return copied.workspaceId === current.workspaceId && copied.directoryId === current.directoryId &&
    copied.directoryRevision === current.directoryRevision;
}

/** A paste into the copied layer's own frame changes that frame's version,
 * not the layer: the clipboard follows the frame so the next paste still
 * works. Any other paste, a copied frame, or a cut (which pastes from the
 * source it captured) leaves the clipboard as it was. */
export function designClipboardFollowedFrame<T extends { file: string }>(
  copied: { frame: string; nodeId: string | null; cut?: boolean },
  destination: string,
  pasted: boolean,
  frames: readonly T[],
): T | null {
  if (!pasted || !copied.nodeId || copied.cut || destination !== copied.frame) return null;
  return frames.find((frame) => frame.file === copied.frame) ?? null;
}

const selectionMime = "application/x-zeros-design-selection";

export function writeDesignClipboardToken(data: DataTransfer, token: string) {
  data.setData(selectionMime, token);
  data.setData("text/plain", `Zeros Design selection: ${token}`);
}

export function matchesDesignClipboardToken(data: DataTransfer | null, token: string) {
  return data?.getData(selectionMime) === token || data?.getData("text/plain") === `Zeros Design selection: ${token}`;
}

export function designPasteParent(
  target: { oid: string; layout?: { parentId: string | null } },
  same: boolean,
  acceptsChildren: boolean,
) {
  return same || !acceptsChildren ? target.layout?.parentId : target.oid;
}
