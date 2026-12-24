import { create } from "zustand";

import { revealDesignLayerPath } from "./design-layer-disclosure";
import { designWorkspaceView, useDesignWorkspaceUiStore, type DesignWorkspaceViewState } from "./design-workspace-ui";

export type DesignCardKind = "layers" | "style";

/** An open card of a workspace. It belongs to the frame it was opened on:
 * another selection hides it, and that frame brings it back. Layers opened
 * with nothing selected lists every frame of the page and stays. */
export interface DesignCardState { readonly frame: string | null }

type OpenCards = Partial<Record<DesignCardKind, DesignCardState>>;

const useDesignCardStore = create<{ byWorkspace: Readonly<Record<string, OpenCards>>; aroundOpen: boolean }>(() => ({ byWorkspace: {}, aroundOpen: true }));

/** The rows of the layer around, at the end of every style card. Folded once,
 * they stay folded on the next card too. */
export const useDesignCardAroundOpen = (): boolean => useDesignCardStore((state) => state.aroundOpen);
export const setDesignCardAroundOpen = (aroundOpen: boolean): void => useDesignCardStore.setState({ aroundOpen });

export const designSelectionShown = (view: DesignWorkspaceViewState): boolean => view.frameSelected || view.selectedNodeIds.length > 0;

const shows = (kind: DesignCardKind, card: DesignCardState | null | undefined, view: DesignWorkspaceViewState | undefined): boolean => {
  if (!card) return false;
  // The full panel has everything of the style card, so only one is there.
  if (kind === "style" && view?.propertiesOpen) return false;
  return card.frame === null || (!!view && card.frame === view.selectedFrame && designSelectionShown(view));
};

/** The card that is open, also while another selection hides it. */
export function useOpenDesignCard(workspaceId: string | null, kind: DesignCardKind): DesignCardState | null {
  return useDesignCardStore((state) => workspaceId ? state.byWorkspace[workspaceId]?.[kind] : undefined) ?? null;
}

/** The card while it shows, or null. */
export function useDesignCard(workspaceId: string | null, kind: DesignCardKind): DesignCardState | null {
  const card = useOpenDesignCard(workspaceId, kind);
  const shown = useDesignWorkspaceUiStore((state) => !!workspaceId && shows(kind, card, state.byWorkspace[workspaceId]));
  return shown ? card : null;
}

/** The same outside of React. */
export function shownDesignCard(workspaceId: string, kind: DesignCardKind): DesignCardState | null {
  const card = useDesignCardStore.getState().byWorkspace[workspaceId]?.[kind];
  return card && shows(kind, card, designWorkspaceView(workspaceId)) ? card : null;
}

const setCard = (workspaceId: string, kind: DesignCardKind, card: DesignCardState | undefined) =>
  useDesignCardStore.setState(({ byWorkspace }) => ({ byWorkspace: { ...byWorkspace, [workspaceId]: { ...byWorkspace[workspaceId], [kind]: card } } }));

export function closeDesignCard(workspaceId: string, kind: DesignCardKind): void {
  if (useDesignCardStore.getState().byWorkspace[workspaceId]?.[kind]) setCard(workspaceId, kind, undefined);
}

export function forgetDesignCards(workspaceId: string): void {
  useDesignCardStore.setState(({ byWorkspace: { [workspaceId]: closed, ...byWorkspace } }) => closed ? { byWorkspace } : {});
}

/** Closes the card that shows, else opens one for the selection's frame. */
export function toggleDesignLayersCard(workspaceId: string): void {
  if (shownDesignCard(workspaceId, "layers")) {
    closeDesignCard(workspaceId, "layers");
    return;
  }
  const view = designWorkspaceView(workspaceId);
  const frame = designSelectionShown(view) ? view.selectedFrame : null;
  // A frame's own card would otherwise open as one folded row.
  if (frame) revealDesignLayerPath(workspaceId, frame, []);
  setCard(workspaceId, "layers", { frame });
}

/** The style card has no list of its own to show for a page, so with nothing
 * selected the full panel opens. Where that panel is open, the card replaces it. */
export function toggleDesignStyleCard(workspaceId: string): void {
  if (shownDesignCard(workspaceId, "style")) {
    closeDesignCard(workspaceId, "style");
    return;
  }
  const view = designWorkspaceView(workspaceId), { setPanels } = useDesignWorkspaceUiStore.getState();
  if (!designSelectionShown(view) || !view.selectedFrame) {
    setPanels(workspaceId, { propertiesOpen: !view.propertiesOpen });
    return;
  }
  setCard(workspaceId, "style", { frame: view.selectedFrame });
  setPanels(workspaceId, { propertiesOpen: false });
}
