import { create } from "zustand";

import { revealDesignLayerPath } from "./design-layer-disclosure";
import { designWorkspaceView, useDesignWorkspaceUiStore, type DesignWorkspaceViewState } from "./design-workspace-ui";

/** The open Layers card of a workspace. It belongs to the frame it was opened
 * on: another selection hides it, and that frame brings it back. Opened with
 * nothing selected, it lists every frame of the page and stays. */
export interface DesignLayersCardState { readonly frame: string | null }

const useDesignLayersCardStore = create<{ byWorkspace: Readonly<Record<string, DesignLayersCardState>> }>(
  () => ({ byWorkspace: {} }),
);

const hasSelection = (view: DesignWorkspaceViewState) => view.frameSelected || view.selectedNodeIds.length > 0;

const shows = (card: DesignLayersCardState | null | undefined, view: DesignWorkspaceViewState | undefined): boolean =>
  !!card && (card.frame === null || (!!view && card.frame === view.selectedFrame && hasSelection(view)));

/** The card that is open, also while another selection hides it. */
export function useOpenDesignLayersCard(workspaceId: string | null): DesignLayersCardState | null {
  return useDesignLayersCardStore((state) => workspaceId ? state.byWorkspace[workspaceId] : undefined) ?? null;
}

/** The card while the selection shows it, or null. */
export function useDesignLayersCard(workspaceId: string | null): DesignLayersCardState | null {
  const card = useOpenDesignLayersCard(workspaceId);
  const shown = useDesignWorkspaceUiStore((state) => !!workspaceId && shows(card, state.byWorkspace[workspaceId]));
  return shown ? card : null;
}

/** The same outside of React. */
export function shownDesignLayersCard(workspaceId: string): DesignLayersCardState | null {
  const card = useDesignLayersCardStore.getState().byWorkspace[workspaceId];
  return card && shows(card, designWorkspaceView(workspaceId)) ? card : null;
}

export function closeDesignLayersCard(workspaceId: string): void {
  useDesignLayersCardStore.setState(({ byWorkspace: { [workspaceId]: closed, ...byWorkspace } }) => closed ? { byWorkspace } : {});
}

/** Closes the card that shows, else opens one for the selection's frame. */
export function toggleDesignLayersCard(workspaceId: string): void {
  if (shownDesignLayersCard(workspaceId)) {
    closeDesignLayersCard(workspaceId);
    return;
  }
  const view = designWorkspaceView(workspaceId);
  const frame = hasSelection(view) ? view.selectedFrame : null;
  // A frame's own card would otherwise open as one folded row.
  if (frame) revealDesignLayerPath(workspaceId, frame, []);
  useDesignLayersCardStore.setState(({ byWorkspace }) => ({ byWorkspace: { ...byWorkspace, [workspaceId]: { frame } } }));
}
