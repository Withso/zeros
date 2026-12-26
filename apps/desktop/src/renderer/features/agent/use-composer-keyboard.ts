import { useEffect, useRef, type RefObject } from "react";
import type { Editor } from "@tiptap/react";

import { useComposerAskMorph } from "@/renderer/shared/ui/composer-ask";
import { captureDeferredFocus } from "@/renderer/shared/ui/deferred-focus";
import { useWorkspaceStore } from "@/renderer/state/store";
import { listenForComposerFocusRequests, scheduleComposerFocus } from "./composer-focus-handoff";
import { composerOwnsFocus, nextComposerFocusAction, OPEN_OVERLAY_SELECTOR, shouldReclaimComposerFocus } from "./composer-focus";
import { listenForStopTurnShortcut } from "./stop-turn-shortcut";
import { useComposerCardFocus } from "./use-composer-card-focus";

/** When a chat's message box takes the keyboard, keeps it and gives it back. The same for every chat, wherever its
 *  work runs: a chat only says which one it is, what stands above the box and whether it is on screen. */
export function useComposerKeyboard({
  chatId,
  activeChatId,
  surfaceActive,
  interactive,
  composerConcealed,
  cardHoldsKeyboard,
  askCollapsed,
  canvasComposerSlot,
  composerEditor,
  focusComposer,
  composerCardRef,
  composerDockRef,
  askLabelRef,
  askPillRef,
}: {
  chatId: string | null | undefined;
  activeChatId: string | null;
  surfaceActive: boolean;
  interactive: boolean;
  composerConcealed: boolean;
  cardHoldsKeyboard: boolean;
  askCollapsed: boolean;
  canvasComposerSlot: HTMLElement | null;
  composerEditor: Editor | null;
  focusComposer: () => void;
  composerCardRef: RefObject<HTMLDivElement>;
  composerDockRef: RefObject<HTMLDivElement>;
  askLabelRef: RefObject<HTMLSpanElement>;
  askPillRef: RefObject<HTMLButtonElement>;
}): void {
  const composerFocusRef = useRef(focusComposer);
  composerFocusRef.current = focusComposer;
  const surfaceActiveRef = useRef(surfaceActive);
  surfaceActiveRef.current = surfaceActive;
  // A non-interactive chat's composer is display:none, not unmounted, so the
  // draft survives. Popovers anchored to it must close, or Radix re-parks them at
  // the viewport's corner. The refs mirror state for the focus guardian.
  const composerConcealedRef = useRef(composerConcealed);
  composerConcealedRef.current = composerConcealed;
  const cardHoldsKeyboardRef = useRef(cardHoldsKeyboard);
  cardHoldsKeyboardRef.current = cardHoldsKeyboard;
  // Opening Ask agent moves the composer onto the canvas and puts the caret in it.
  // A card above the composer that holds the keyboard keeps it.
  useEffect(() => {
    if (canvasComposerSlot && !cardHoldsKeyboardRef.current) queueMicrotask(() => focusComposer());
  }, [canvasComposerSlot, focusComposer]);

  useComposerCardFocus(
    composerCardRef,
    cardHoldsKeyboard && interactive && (!chatId || activeChatId === chatId),
  );
  useComposerAskMorph({
    cardRef: composerCardRef,
    columnRef: composerDockRef,
    labelRef: askLabelRef,
    pillRef: askPillRef,
    collapsed: askCollapsed,
    revealed: surfaceActive,
    onPillFocusHandoff: () => composerFocusRef.current(),
    mountKey: canvasComposerSlot,
  });

  // Focus this chat's composer when it becomes the active chat (new tab, tab or
  // pane switch, History open, a card resolving). Only the global active chat
  // pulls focus, and never away from another input, dialog or the workbench
  // (composer-focus.ts).
  const acquiredComposerFocusRef = useRef(false);
  useEffect(() => {
    const action = nextComposerFocusAction({
      owns: composerOwnsFocus({
        chatId,
        activeChatId,
        composerConcealed,
        cardHoldsKeyboard,
      }),
      hasAcquired: acquiredComposerFocusRef.current,
      editorReady: !!composerEditor,
    });
    if (action === "release") {
      // Lost ownership (switched away / a card took the slot) — clear the latch
      // so returning to this chat focuses again.
      acquiredComposerFocusRef.current = false;
      return;
    }
    if (action !== "focus") return;
    acquiredComposerFocusRef.current = true;
    if (!composerEditor) return;
    return scheduleComposerFocus(composerEditor.view.dom, () => composerOwnsFocus({
      chatId,
      activeChatId: useWorkspaceStore.getState().activeChatId,
      composerConcealed: composerConcealedRef.current,
      cardHoldsKeyboard: cardHoldsKeyboardRef.current,
    }), () => composerFocusRef.current());
  }, [chatId, activeChatId, composerConcealed, cardHoldsKeyboard, composerEditor]);

  // An explicit request (hiding the side panel that held focus) hands the keyboard to the active
  // chat's composer under the same rules.
  useEffect(() => {
    if (!composerEditor) return;
    return listenForComposerFocusRequests(composerEditor.view.dom, () => composerOwnsFocus({
      chatId,
      activeChatId: useWorkspaceStore.getState().activeChatId,
      composerConcealed: composerConcealedRef.current,
      cardHoldsKeyboard: cardHoldsKeyboardRef.current,
    }), () => composerFocusRef.current());
  }, [chatId, composerEditor]);

  // A click inside the active window that blurs the composer returns focus to it,
  // except for the workbench, other panes, text selection and real inputs,
  // menus or dialogs (shouldReclaimComposerFocus). The re-check is a macrotask:
  // a microtask would run before the click's own handlers and race Radix
  // triggers mid-open.
  useEffect(() => {
    if (!interactive || !composerEditor) return;
    const composerDom = composerEditor.view.dom as HTMLElement;
    const onClick = (e: MouseEvent) => {
      // Keyboard/programmatic clicks (detail 0) don't yank focus — keyboard
      // users keep the tab-nav target they deliberately moved to.
      if (e.detail === 0) return;
      const target = e.target as Element | null;
      const paneRoot = composerDom.closest("[data-pane-root]");
      const interactionInsidePane =
        !!paneRoot && !!target && paneRoot.contains(target);
      // Cheap early-out before scheduling: a click outside this window is never
      // ours (workbench, another pane, the top bar).
      if (!interactionInsidePane) return;
      const mayFocus = captureDeferredFocus(composerDom);
      setTimeout(() => {
        if (!surfaceActiveRef.current || !mayFocus()) return;
        const selection = window.getSelection();
        if (
          shouldReclaimComposerFocus({
            owns: composerOwnsFocus({
              chatId,
              activeChatId: useWorkspaceStore.getState().activeChatId,
              composerConcealed: composerConcealedRef.current,
              cardHoldsKeyboard: cardHoldsKeyboardRef.current,
            }),
            interactionInsidePane,
            composerHasFocus: composerDom.contains(document.activeElement),
            hasTextSelection:
              !!selection && selection.rangeCount > 0 && !selection.isCollapsed,
            // A just-opened popover/menu/dialog mounts synchronously during
            // the click dispatch, but receives FOCUS only after this
            // microtask — probe the DOM, not activeElement, or the reclaim
            // rips focus out of the opening overlay and Radix dismisses it.
            hasOpenOverlay: !!document.querySelector(OPEN_OVERLAY_SELECTOR),
            activeElement: document.activeElement,
            paneRoot,
          })
        ) {
          composerFocusRef.current();
        }
      });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [interactive, composerEditor, chatId]);
}

/** ⇧⌘⌫ stops the turn of the chat it is pressed in, while that chat's box shows Stop. */
export function useStopTurnKeys({ chatId, live, stop, composerCardRef, composerDockRef, canvasComposerSlotRef }: {
  chatId: string | null | undefined;
  live: boolean;
  stop: () => unknown;
  composerCardRef: RefObject<HTMLDivElement>;
  composerDockRef: RefObject<HTMLDivElement>;
  canvasComposerSlotRef: RefObject<HTMLElement | null>;
}): void {
  const cancelTurnRef = useRef(stop);
  cancelTurnRef.current = stop;
  useEffect(() => {
    if (!live) return;
    return listenForStopTurnShortcut({
      // The dock stays in the pane while Ask agent shows the card on the canvas.
      owner: () => {
        const dock = composerDockRef.current ?? composerCardRef.current;
        return dock?.closest("[data-pane-root]") ?? dock?.closest(".zeros-agent-surface") ?? null;
      },
      also: () => canvasComposerSlotRef.current,
      canStop: () => {
        if (!chatId) return true;
        const { activePage, activeChatId } = useWorkspaceStore.getState();
        return activePage === "workspace" && activeChatId === chatId;
      },
      stop: () => void cancelTurnRef.current(),
    });
  }, [chatId, live, composerCardRef, composerDockRef, canvasComposerSlotRef]);
}
