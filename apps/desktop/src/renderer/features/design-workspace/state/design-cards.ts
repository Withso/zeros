import { create } from "zustand";

import type { DesignCardSpot } from "../design-selection-placement";
import { foldDesignFrames, revealDesignLayerPath } from "./design-layer-disclosure";
import { designWorkspaceView, hasDesignSelection, useDesignWorkspaceUiStore, type DesignWorkspaceViewState } from "./design-workspace-ui";

export type DesignCardKind = "layers" | "style";
/** What the canvas can move aside for. */
export type DesignRoomKind = DesignCardKind | "words";

/** An open card of a workspace. It belongs to the frame it was opened on:
 * another selection hides it, and that frame brings it back. Layers stays when
 * what is selected is deleted; opened with nothing selected, it lists every
 * frame of the page. */
export interface DesignCardState { readonly frame: string | null }

type OpenCards = Partial<Record<DesignCardKind, DesignCardState>>;

const useDesignCardStore = create<{ byWorkspace: Readonly<Record<string, OpenCards>>; aroundOpen: boolean; onlyCanvas: string | null; warnings: string | null }>(() =>
  ({ byWorkspace: {}, aroundOpen: true, onlyCanvas: null, warnings: null }));

/** Whether everything around the design is put away. What was open stays so. */
export const useDesignOnlyCanvas = (workspaceId: string | null): boolean =>
  useDesignCardStore((state) => workspaceId !== null && state.onlyCanvas === workspaceId);
export const designOnlyCanvas = (workspaceId: string): boolean => useDesignCardStore.getState().onlyCanvas === workspaceId;
export const setDesignOnlyCanvas = (workspaceId: string, only: boolean): void => useDesignCardStore.setState({ onlyCanvas: only ? workspaceId : null });

/** Any key or button of a panel brings everything back first. Tells whether
 * it did, because a panel that comes back that way is not closed again. */
export function bringDesignPanelsBack(workspaceId: string): boolean {
  const away = designOnlyCanvas(workspaceId);
  if (away) setDesignOnlyCanvas(workspaceId, false);
  return away;
}

/** Whether the warnings of the page are asked for. The full panel stands at the
 * same place and goes first. */
export function useDesignWarningsShown(workspaceId: string | null): boolean {
  const asked = useDesignCardStore((state) => workspaceId !== null && state.warnings === workspaceId);
  const panel = useDesignWorkspaceUiStore((state) => !!workspaceId && state.byWorkspace[workspaceId]?.propertiesOpen === true);
  const away = useDesignOnlyCanvas(workspaceId);
  return asked && !panel && !away;
}
export const designWarningsShown = (workspaceId: string): boolean =>
  useDesignCardStore.getState().warnings === workspaceId && !designWorkspaceView(workspaceId).propertiesOpen && !designOnlyCanvas(workspaceId);

export function toggleDesignWarnings(workspaceId: string): void {
  if (designWarningsShown(workspaceId)) {
    useDesignCardStore.setState({ warnings: null });
    return;
  }
  bringDesignPanelsBack(workspaceId);
  useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen: false });
  useDesignCardStore.setState({ warnings: workspaceId });
}

/** The rows of the layer around, at the end of every style card. Folded once,
 * they stay folded on the next card too. */
export const useDesignCardAroundOpen = (): boolean => useDesignCardStore((state) => state.aroundOpen);
export const setDesignCardAroundOpen = (aroundOpen: boolean): void => useDesignCardStore.setState({ aroundOpen });

/** Where a person put an open card. It stays there until it is closed; the next
 * one opens at its usual place. The words of a text have no state of their own
 * here: what they are typed in stands for it. */
const spots = new WeakMap<object, DesignCardSpot>(), spotListeners = new WeakMap<object, Set<() => void>>();
export const designCardSpot = (card: object | null | undefined): DesignCardSpot | null => (card && spots.get(card)) ?? null;
export function setDesignCardSpot(card: object, spot: DesignCardSpot | null): void {
  if (spot) spots.set(card, spot);
  else spots.delete(card);
  for (const listener of spotListeners.get(card) ?? []) listener();
}
export function observeDesignCardSpot(card: object, listener: () => void): () => void {
  const listeners = spotListeners.get(card) ?? new Set();
  spotListeners.set(card, listeners.add(listener));
  return () => { listeners.delete(listener); };
}

/** The frame Layers belongs to, also after what was selected in it is deleted. */
const frameAtHand = (view: DesignWorkspaceViewState): string | null =>
  hasDesignSelection(view) || view.selectionRemoved ? view.selectedFrame : null;

const shows = (kind: DesignCardKind, card: DesignCardState | null | undefined, view: DesignWorkspaceViewState | undefined): boolean => {
  if (!card) return false;
  // The full panel has everything of the style card, so only one is there.
  if (kind === "style" && view?.propertiesOpen) return false;
  if (card.frame === null) return true;
  if (!view) return false;
  if (kind === "layers") return card.frame === frameAtHand(view);
  // Something in one more frame joins the selection: the card is about all of it.
  return hasDesignSelection(view) && (card.frame === view.selectedFrame || view.selectedTargets.some(({ frame }) => frame === card.frame));
};

/** The card that is open, also while another selection hides it. */
export function useOpenDesignCard(workspaceId: string | null, kind: DesignCardKind): DesignCardState | null {
  return useDesignCardStore((state) => workspaceId ? state.byWorkspace[workspaceId]?.[kind] : undefined) ?? null;
}

/** The card while it shows, or null. */
export function useDesignCard(workspaceId: string | null, kind: DesignCardKind): DesignCardState | null {
  const card = useOpenDesignCard(workspaceId, kind);
  const shown = useDesignWorkspaceUiStore((state) => !!workspaceId && shows(kind, card, state.byWorkspace[workspaceId]));
  return useDesignOnlyCanvas(workspaceId) || !shown ? null : card;
}

/** The same outside of React. */
export function shownDesignCard(workspaceId: string, kind: DesignCardKind): DesignCardState | null {
  const card = useDesignCardStore.getState().byWorkspace[workspaceId]?.[kind];
  return card && !designOnlyCanvas(workspaceId) && shows(kind, card, designWorkspaceView(workspaceId)) ? card : null;
}

const setCard = (workspaceId: string, kind: DesignCardKind, card: DesignCardState | undefined) =>
  useDesignCardStore.setState(({ byWorkspace }) => ({ byWorkspace: { ...byWorkspace, [workspaceId]: { ...byWorkspace[workspaceId], [kind]: card } } }));

export function closeDesignCard(workspaceId: string, kind: DesignCardKind): void {
  if (useDesignCardStore.getState().byWorkspace[workspaceId]?.[kind]) setCard(workspaceId, kind, undefined);
}

export function forgetDesignCards(workspaceId: string): void {
  useDesignCardStore.setState(({ byWorkspace: { [workspaceId]: closed, ...byWorkspace } }) => closed ? { byWorkspace } : {});
  bringDesignPanelsBack(workspaceId);
  if (useDesignCardStore.getState().warnings === workspaceId) useDesignCardStore.setState({ warnings: null });
}

/** Closes the card that shows, else opens one for the frame at hand, or with
 * every frame of the page as one row each. */
export function toggleDesignLayersCard(workspaceId: string, pageFrames: readonly string[] = []): void {
  const back = bringDesignPanelsBack(workspaceId);
  if (shownDesignCard(workspaceId, "layers")) {
    if (!back) closeDesignCard(workspaceId, "layers");
    return;
  }
  const frame = frameAtHand(designWorkspaceView(workspaceId)), alone = frame ?? (pageFrames.length === 1 ? pageFrames[0] : null);
  // A frame's own card would otherwise open as one folded row.
  if (alone) revealDesignLayerPath(workspaceId, alone, []);
  else foldDesignFrames(workspaceId);
  setCard(workspaceId, "layers", { frame });
}

/** The style card has no list of its own to show for a page, so with nothing
 * selected the full panel opens. Where that panel is open, the card replaces it. */
export function toggleDesignStyleCard(workspaceId: string): void {
  const back = bringDesignPanelsBack(workspaceId);
  if (shownDesignCard(workspaceId, "style")) {
    if (!back) closeDesignCard(workspaceId, "style");
    return;
  }
  const view = designWorkspaceView(workspaceId), { setPanels } = useDesignWorkspaceUiStore.getState();
  if (!hasDesignSelection(view) || !view.selectedFrame) {
    setPanels(workspaceId, { propertiesOpen: back || !view.propertiesOpen });
    return;
  }
  setCard(workspaceId, "style", { frame: view.selectedFrame });
  setPanels(workspaceId, { propertiesOpen: false });
}

export function toggleDesignFullPanel(workspaceId: string): void {
  const back = bringDesignPanelsBack(workspaceId);
  useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen: back || !designWorkspaceView(workspaceId).propertiesOpen });
}

/** Reads which panels are open, and gives back what opens and closes them so again. */
export function rememberDesignPanels(workspaceId: string): () => void {
  const cards = useDesignCardStore.getState(), { propertiesOpen } = designWorkspaceView(workspaceId);
  return () => {
    useDesignCardStore.setState(cards);
    if (designWorkspaceView(workspaceId).propertiesOpen !== propertiesOpen)
      useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen });
  };
}
