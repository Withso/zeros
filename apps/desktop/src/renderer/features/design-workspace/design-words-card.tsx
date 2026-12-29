import {
  useContext, useLayoutEffect, useRef, useSyncExternalStore, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode,
} from "react";

import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { PanelHeader, PanelHeaderTitle } from "../../shared/ui/primitives";
import { observeDesignCanvasPaint } from "./design-canvas-camera";
import { designFullPanelOf } from "./design-canvas-insets";
import {
  DESIGN_CARD_WIDTH, designCanvasOf, designCardCanvas, designCardMovesAtOnce, designSurfaceAround, hideDesignCard, markDesignCardMoved, moveDesignCardAlong, observeDesignPan,
  passDesignCanvasWheel, showDesignCard, standDesignCard, type DesignCardSurface,
} from "./design-card-frame";
import { DesignBesideCards, hasDesignListOpen } from "./design-card-beside";
import { moveDesignCardByHead } from "./design-card-move";
import { DesignColorField, readDesignColor } from "./design-color-picker";
import { formatDesignColor } from "./design-color-values";
import { DesignFieldOriginsContext } from "./design-field-origins";
import { InspectorEditField } from "./design-inspector";
import { DesignCardContext, DesignCardRow, InspectorSelect } from "./design-inspector-kit";
import type { DesignMarkedWords } from "./design-marked-text-field";
import { designRoomForCards, DesignStyleCardStand, placeMovedDesignCard } from "./design-selection-placement";
import { DesignFieldOverlays } from "./design-style-card";
import { DESIGN_MIXED_VALUE, designMixedSelect } from "./design-style-mixed";
import { designTokenFieldTypes } from "./design-token-catalog";
import { DesignTokenCatalogContext, useDesignFrameTokenCatalog } from "./design-token-context";
import { DESIGN_FONT_WEIGHTS, FontFamilyField } from "./design-typography-editor";
import { DesignWordsLinkRow } from "./design-words-link";
import { designTokenOf, type DesignWordChange, type DesignWordProperty } from "./design-word-styles";
import { designCardSpot, shownDesignCard } from "./state/design-cards";
import { useDesignWordsStore, type DesignWordsCardKeys, type DesignWordsEdit } from "./state/design-words";
import { useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

/** The camera is at rest when it was still for this long, as for the tools. */
const REST_MS = 300;
const SIZE_TOKENS = designTokenFieldTypes("font-size");
const never = () => () => {};
/** Where Tab stops in the card, in order. */
const stopsOf = (card: Element | null) => [...card?.querySelectorAll<HTMLElement>("button, input, [tabindex]") ?? []]
  .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") && element.checkVisibility());

/** What a person marks in a text gets the card its layer has otherwise, with
 * only what single words can have. It goes when typing goes on. */
export function DesignWordsCard(surface: DesignCardSurface) {
  const open = useDesignWordsStore((state) => state.edit), edit = open?.workspaceId === surface.workspaceId ? open : null;
  const words = useSyncExternalStore(edit?.field.subscribe ?? never, () => edit?.field.words() ?? null);
  const { zoomActionsRef } = surface;
  useLayoutEffect(() => edit ? () => zoomActionsRef.current?.giveRoomBack?.("words", designCardMovesAtOnce()) : undefined, [edit, zoomActionsRef]);
  return edit && words && surface.active ? <ShownWordsCard {...surface} edit={edit} words={words} /> : null;
}

function ShownWordsCard({ workspaceId, active, zoomActionsRef, frameBounds, edit, words }: DesignCardSurface & {
  edit: DesignWordsEdit;
  words: DesignMarkedWords;
}) {
  const { field, frame } = edit;
  const elementRef = useRef<HTMLDivElement>(null), rowsRef = useRef<HTMLDivElement>(null);
  const catalog = useDesignFrameTokenCatalog(workspaceId, frame);
  const inPanel = useDesignWorkspaceUiStore((state) => state.byWorkspace[workspaceId]?.propertiesOpen === true);

  /** Where the keyboard and the last press are; lists opened from the card
   * hang elsewhere in the page, so only React knows that they are its own. */
  const at = useRef({ within: false, pressed: false, holding: false, chose: false, goesOn: false, closes: false });
  const hasOpenPart = () => !!elementRef.current?.querySelector('[aria-expanded="true"]');

  /** Typing goes on where it was, unless a value is still being written. */
  const backToText = useLatestCallback(() => {
    const element = document.activeElement;
    if (element === field.element || element instanceof HTMLInputElement || hasOpenPart() || at.current.holding) return;
    field.focus();
  });
  const settleFocus = useLatestCallback(() => {
    const element = document.activeElement;
    if (at.current.within || element === field.element || !document.hasFocus()) return;
    // A press that closes a list only closes the list.
    const stays = at.current.pressed || at.current.closes || getLastInputModality() === "keyboard";
    if (stays && (!element || element === document.body)) return field.focus();
    const canvas = designCanvasOf(designSurfaceAround(elementRef.current));
    edit.leave();
    if (!element || element === document.body) canvas?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    const state = at.current, stop = new AbortController(), { signal } = stop;
    const card: DesignWordsCardKeys = {
      focused: () => state.within,
      takes: (to) => state.pressed || state.within || to instanceof Node && elementRef.current?.contains(to) === true,
      enter: () => stopsOf(elementRef.current)[0]?.focus(),
    };
    edit.card = card;
    window.addEventListener("pointerdown", ({ target }) => {
      const own = target instanceof Element && (elementRef.current?.contains(target) || !!target.closest("[data-radix-popper-content-wrapper]"));
      Object.assign(state, { pressed: false, goesOn: !own, closes: !own && hasOpenPart() });
      // What is typed in a value is for the words marked now, not for the place that is pressed.
      if (!own && state.within && document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    }, { capture: true, signal });
    for (const end of ["pointerup", "pointercancel"]) window.addEventListener(end, () => {
      if (!state.holding) return;
      state.holding = false;
      // A name that was only pressed, not pulled, has nothing to do with the keys.
      window.setTimeout(() => { if (document.activeElement?.matches('button[tabindex="-1"]')) backToText(); });
    }, { capture: true, signal });
    field.element.addEventListener("focus", () => { state.pressed = false; state.chose = false; }, { signal });
    // A list or a page that closes under the keyboard leaves it nowhere, and says nothing.
    for (const end of ["click", "keyup"]) window.addEventListener(end, () => requestAnimationFrame(() => {
      if (signal.aborted || document.activeElement !== document.body || hasOpenPart()) return;
      state.within = false;
      settleFocus();
    }), { capture: true, signal });
    return () => {
      stop.abort();
      edit.card = null;
    };
  }, [backToText, edit, field, settleFocus]);

  useLayoutEffect(() => {
    const element = elementRef.current, surface = designSurfaceAround(element), canvas = designCanvasOf(surface);
    const world = canvas?.querySelector<HTMLDivElement>("[data-design-canvas-world]");
    if (!active || !element || !canvas || !world) return;
    const measure = designCardCanvas(workspaceId, canvas, frameBounds), panel = inPanel ? designFullPanelOf(surface) : null;
    if (panel) {
      // A card or the panel, never both: here the words have the panel's own place.
      const cover = () => {
        const at = measure.inCanvas(panel), { width, height } = at;
        Object.assign(element.style, { width: `${width}px`, height: `${height}px` });
        standDesignCard(element, at, false, at);
        element.style.setProperty("--design-card-room", `${height}px`);
      };
      cover();
      element.removeAttribute("data-entering");
      showDesignCard(element);
      const sizes = new ResizeObserver(cover);
      for (const target of [panel, canvas]) sizes.observe(target);
      return () => {
        sizes.disconnect();
        Object.assign(element.style, { width: "", height: "" });
      };
    }
    // They take the place of the style card, which waits below them. Where a
    // person moves one, the other goes too.
    const card = shownDesignCard(workspaceId, "style") ?? edit, style = surface?.querySelector('[data-design-card="style"]');
    style?.setAttribute("data-covered", "");
    const atFrame = new DesignStyleCardStand();
    const place = (softly = false) => {
      const spot = designCardSpot(card), text = measure.inCanvas(field.element), rect = measure.frame(frame) ?? text, room = spot ? measure.whole() : measure.area();
      const glides = markDesignCardMoved(element, spot !== null) || softly;
      element.style.setProperty("--design-card-room", `${Math.max(0, room.bottom - room.top)}px`);
      const size = { width: element.offsetWidth, height: element.offsetHeight };
      if (spot) {
        standDesignCard(element, placeMovedDesignCard(spot, size, room), !element.hasAttribute("data-dragging"), size);
        return { rect, text, room, covers: false };
      }
      const to = atFrame.place(rect, text, size, room), { x, y } = to;
      standDesignCard(element, to, glides, size);
      return { rect, text, room, covers: x < text.x + text.width && x + size.width > text.x && y < text.y + text.height && y + size.height > text.y };
    };
    const { rect, text, room, covers } = place();
    // The words themselves have to stay in view, so here the canvas moves only for them.
    const missing = covers ? designRoomForCards(rect, text, { left: 0, right: DESIGN_CARD_WIDTH }, room) : 0;
    if (missing) zoomActionsRef.current?.makeRoom?.("words", missing, designCardMovesAtOnce());
    else showDesignCard(element);
    const inUse = () => at.current.within || at.current.holding || element.matches(":hover");
    const settle = () => { if (!hasDesignListOpen(element)) place(true); showDesignCard(element); };
    let timer = missing ? window.setTimeout(settle, REST_MS) : 0, zoom: number | null = null;
    const settleSoon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, REST_MS);
    };
    const stopPan = observeDesignPan(canvas, (by) => {
      const to = atFrame.move(by);
      if (!to || designCardSpot(card)) return;
      settleSoon();
      if (!element.hasAttribute("data-aside") && !hasDesignListOpen(element)) moveDesignCardAlong(element, to);
    });
    const stopZoom = observeDesignCanvasPaint(world, (camera) => {
      const before = zoom;
      zoom = camera.zoom;
      if (before === null || before === zoom || designCardSpot(card)) return;
      hideDesignCard(element);
      settleSoon();
    });
    const stopWheel = passDesignCanvasWheel(element, canvas);
    // The text grows with its words; under the hand the card stands still.
    const sizes = new ResizeObserver(() => { if (!inUse() && !element.hasAttribute("data-aside")) place(); });
    for (const target of [element, field.element, canvas]) sizes.observe(target);
    const stopMoving = moveDesignCardByHead({ element, card, canvas, area: measure.whole, place });
    return () => {
      stopMoving();
      style?.removeAttribute("data-covered");
      window.clearTimeout(timer);
      stopPan();
      stopZoom();
      stopWheel();
      sizes.disconnect();
    };
  }, [active, edit, field, frame, frameBounds, inPanel, workspaceId, zoomActionsRef]);

  const change = (property: DesignWordProperty, value: string): DesignWordChange => {
    const token = designTokenOf(value);
    return { property, to: value.trim() ? { value, painted: token ? catalog.byName.get(token)?.resolved ?? value : value } : null };
  };
  const tryOut = (property: DesignWordProperty) => (value: string) => field.style(change(property, value), "try");
  const write = (property: DesignWordProperty) => (value: string) => {
    if (value === DESIGN_MIXED_VALUE) return;
    field.style(change(property, value));
    // The keyboard is on its way to somewhere else already.
    if (at.current.goesOn) return;
    at.current.chose = true;
    requestAnimationFrame(backToText);
  };
  const { look } = words, weight = look["font-weight"], size = look["font-size"], color = look.color, family = look["font-family"];
  const resolved = (token: string | undefined, value: string) => token ? catalog.byName.get(token)?.resolved ?? value : value;

  // One way to write a color, else the field takes a token's for another one.
  const painted = resolved(color.token, color.value), paintedColor = readDesignColor(painted);

  return (
    <div
      ref={elementRef}
      role="group"
      aria-label="Marked words"
      data-aside=""
      data-entering=""
      data-design-card="words"
      data-design-controls=""
      className="zd-design-card bg-bg1 absolute flex flex-col"
      onPointerDownCapture={() => Object.assign(at.current, { pressed: true, holding: true, chose: false })}
      onMouseDown={(event: MouseEvent) => {
        // A press beside the values leaves the keyboard in the text.
        if (event.target instanceof Element && !event.target.closest("button, input, [tabindex], [role=option]")) event.preventDefault();
      }}
      onFocus={(event: FocusEvent) => {
        const state = at.current, target = event.target;
        state.within = true;
        // A list or a page of the card closed and gives the keyboard back to what opened it.
        if (!target.hasAttribute("aria-expanded") || state.holding || hasOpenPart() || !state.chose && getLastInputModality() === "keyboard") return;
        state.chose = false;
        window.setTimeout(backToText);
      }}
      onBlur={() => {
        at.current.within = false;
        window.setTimeout(settleFocus);
      }}
      onKeyDownCapture={(event: KeyboardEvent) => { at.current.goesOn = event.key === "Tab"; }}
      onKeyDown={(event: KeyboardEvent) => {
        event.stopPropagation();
        if (event.defaultPrevented) return;
        if (event.key === "Tab") {
          const stops = stopsOf(event.currentTarget);
          if (event.target !== (event.shiftKey ? stops[0] : stops.at(-1))) return;
          event.preventDefault();
          field.focus();
          return;
        }
        if (event.key !== "Escape" || event.target instanceof HTMLInputElement || hasOpenPart()) return;
        event.preventDefault();
        field.focus();
      }}
    >
      <DesignCardContext.Provider value="card">
        <DesignTokenCatalogContext.Provider value={catalog}>
          <div ref={rowsRef} data-design-inspector="" data-design-inspector-view="card" className="flex min-h-0 flex-col">
            <DesignBesideCards workspaceId={workspaceId}>
              <div {...popoverBoundaryProps} className="flex min-h-0 flex-col overflow-hidden rounded-xl">
                <PanelHeader size="panel" divider={false} data-design-card-head="">
                  <PanelHeaderTitle data-design-inspector-title="">{words.words.replace(/\s+/g, " ").trim()}</PanelHeaderTitle>
                  <span className="text-fg3 shrink-0 text-xs">in the text</span>
                </PanelHeader>
                <WordOverlays root={rowsRef} active={active} owner={words.words}
                  onToken={(property, name) => write(property)(`var(${name})`)} onReset={(property) => write(property)("")}>
                  <div className="zd-card-rows">
                    <DesignCardRow label="Font">
                      <FontFamilyField value={family.mixed ? "" : family.value} placeholder={family.mixed ? "Mixed" : undefined} onCommit={write("font-family")} />
                    </DesignCardRow>
                    <DesignCardRow label="Size">
                      <InspectorSelect label="Weight" {...designMixedSelect(weight.mixed, weight.value, DESIGN_FONT_WEIGHTS)} onChange={write("font-weight")} />
                      <InspectorEditField label="Size" shortLabel="" compact styleProperty="font-size" placeholder={size.mixed ? "Mixed" : "–"}
                        value={size.mixed ? "" : resolved(size.token, size.value)}
                        token={size.token ? { name: size.token, missing: !catalog.byName.has(size.token) } : undefined}
                        tokenAccepts={SIZE_TOKENS} onDetachToken={() => write("font-size")(resolved(size.token, size.value))}
                        onPreview={tryOut("font-size")} onCancelPreview={() => field.leaveAsIs()}
                        onCommit={async (value) => write("font-size")(value)} />
                    </DesignCardRow>
                    <DesignCardRow label="Color">
                      <DesignColorField label="Color" property="color" mixed={color.mixed} value={paintedColor ? formatDesignColor(paintedColor) : painted}
                        tokenName={color.token} tokenMissing={color.token !== undefined && !catalog.byName.has(color.token)}
                        onPreview={tryOut("color")} onCancelPreview={() => field.leaveAsIs()} onCommit={write("color")} />
                    </DesignCardRow>
                    <DesignWordsLinkRow edit={edit} words={words} resolve={(token) => catalog.byName.get(token)?.resolved} />
                  </div>
                </WordOverlays>
              </div>
            </DesignBesideCards>
          </div>
        </DesignTokenCatalogContext.Provider>
      </DesignCardContext.Provider>
    </div>
  );
}

function WordOverlays({ root, active, owner, onToken, onReset, children }: {
  root: React.RefObject<HTMLDivElement | null>;
  active: boolean;
  owner: string;
  onToken(property: DesignWordProperty, name: string): void;
  onReset(property: DesignWordProperty): void;
  children: ReactNode;
}) {
  const origins = useContext(DesignFieldOriginsContext);
  return (
    <DesignFieldOverlays rootRef={root} active={active} ownerKey={owner} origins={origins}
      onChooseToken={([property], name) => onToken(property as DesignWordProperty, name)}
      onReset={([property]) => onReset(property as DesignWordProperty)}>
      {children}
    </DesignFieldOverlays>
  );
}
