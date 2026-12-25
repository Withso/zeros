import { useEffect, useState } from "react";

import type { DesignRuntimeNodeGeometry } from "@zeros/protocol/design-runtime";
import type { DesignCanvasFrameWire } from "../../platform/git";
import { designSelectionBox, designSelectionOverlayFrame } from "./design-canvas-math";
import { DesignLayoutTools } from "./design-layout-tools-overlay";
import { designSelectionOverlayStyle } from "./design-workspace-overlays";
import { designLayoutToolsKey, releaseDesignLayoutToolsLive, useDesignLayoutToolsEmphasis, useDesignLayoutToolsLive } from "./state/design-layout-tools-live";
import { previewDesignNodeGeometry } from "./state/design-selection";

/** Pointing at a space of what holds the selection, in the card, shows that
 * space on the canvas. The holder isn't selected, so its marks only show. */
export function DesignPointedSpaces({ workspaceId, frame, nodeId, zoom }: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  nodeId: string;
  zoom: number;
}) {
  const key = designLayoutToolsKey(workspaceId, frame.file, nodeId);
  const pointed = Boolean(useDesignLayoutToolsEmphasis(key));
  const live = useDesignLayoutToolsLive(key);
  const [read, setRead] = useState<DesignRuntimeNodeGeometry | null>(null);
  useEffect(() => {
    if (!pointed) return;
    let gone = false;
    void previewDesignNodeGeometry({ workspaceId, frame, nodeId, children: true }).then((geometry) => { if (!gone) setRead(geometry); }, () => {});
    return () => { gone = true; };
  }, [frame, nodeId, pointed, workspaceId]);
  useEffect(() => {
    if (!pointed) return;
    return () => { setRead(null); releaseDesignLayoutToolsLive(key); };
  }, [key, pointed]);
  if (!pointed || !read) return null;
  return (
    <span data-design-pointed-spaces="" aria-hidden="true" className="pointer-events-none absolute z-[2]"
      style={designSelectionOverlayStyle(designSelectionOverlayFrame(designSelectionBox(live?.geometry ?? read)))}>
      <DesignLayoutTools ownerKey={key} details={read} children={read.children} zoom={zoom} />
    </span>
  );
}
