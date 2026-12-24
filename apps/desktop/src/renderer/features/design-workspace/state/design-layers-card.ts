import { create } from "zustand";

import { revealDesignLayerPath } from "./design-layer-disclosure";
import { designWorkspaceView, hasDesignSelection, useDesignWorkspaceUiStore, type DesignWorkspaceViewState } from "./design-workspace-ui";

/** The open Layers card of a workspace. It belongs to the frame it was opened
 * on: another selection hides it, and that frame brings it back. Deleting what
 * is selected leaves it there. Opened with nothing selected, it lists every
 * frame of the page and stays. */
export interface DesignLayersCardState { readonly frame: string | null }

const useDesignLayersCardStore = create<{ byWorkspace: Readonly<Record<string, DesignLayersCardState>> }>(
  () => ({ byWorkspace: {} }),
);

/** Open cards that are out of view together with their frame. */
const outOfView = new WeakSet<DesignLayersCardState>();
export const setDesignLayersCardOutOfView = (card: DesignLayersCardState, out: boolean): void => { outOfView[out ? "add" : "delete"](card); };

const frameAtHand = (view: DesignWorkspaceViewState): string | null =>
  hasDesignSelection(view) || view.selectionRemoved ? view.selectedFrame : null;

const shows = (card: DesignLayersCardState | null | undefined, view: DesignWorkspaceViewState | undefined): boolean =>
  !!card && (card.frame === null || (!!view && card.frame === frameAtHand(view)));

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

/** Closes the card a person sees, else opens one for the frame at hand. */
export function toggleDesignLayersCard(workspaceId: string): void {
  const shown = shownDesignLayersCard(workspaceId);
  if (shown && !outOfView.has(shown)) {
    closeDesignLayersCard(workspaceId);
    return;
  }
  const frame = frameAtHand(designWorkspaceView(workspaceId));
  // A frame's own card would otherwise open as one folded row.
  if (frame) revealDesignLayerPath(workspaceId, frame, []);
  useDesignLayersCardStore.setState(({ byWorkspace }) => ({ byWorkspace: { ...byWorkspace, [workspaceId]: { frame } } }));
}
