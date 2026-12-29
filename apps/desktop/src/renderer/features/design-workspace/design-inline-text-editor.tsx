import React, { useEffect, useLayoutEffect, useRef } from "react";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import type { DesignFrameRuntimeConnection } from "../../platform/bridge/design-frame-runtime";
import {
  designSelectionBox,
  designSelectionOverlayFrame,
} from "./design-canvas-math";
import { designCanvasScreenPixels } from "./design-canvas-camera";
import { designMarkedTextHtml, designMarkedTextLetters } from "./design-marked-text";
import type { DesignMarkedTextEdit } from "./design-marked-text-edit";
import { DesignMarkedTextField } from "./design-marked-text-field";
import { DESIGN_WORD_PROPERTIES, type DesignStyledText } from "./design-word-styles";
import { DesignUnsavedWords } from "./design-unsaved-words";
import { listenDesignWordsKeys, useDesignWordsStore, type DesignWordsEdit } from "./state/design-words";

export interface InlineTextEditBase {
  id: string;
  nodeId: string;
  initialText: string;
  status: "editing" | "committing" | "settling";
  /** Its last save was refused, and these words aren't saved since. */
  unsaved?: boolean;
}

export interface ExistingInlineTextEdit extends InlineTextEditBase {
  kind: "existing";
  frame: string;
  sourceVersion: string;
  /** Preview ownership stays with this mounted document through a save. */
  runtime: DesignFrameRuntimeConnection | null;
  whiteSpace: string;
  /** Runtime details captured when editing began. The editor mounts from
   * these in the same commit that starts the edit, so glyph ownership can
   * never sit with a suppressed iframe while selection readback is still in
   * flight — the exact failure that rendered text invisible. */
  initialDetails: DesignRuntimeNodeDetails;
  /** Set where single words can have a style of their own. Of a text that has
   * such words when typing begins, `initialText` and every draft are the inside
   * of the layer as HTML, not its letters. */
  marked?: DesignMarkedTextEdit;
}

export interface NewInlineTextEdit extends InlineTextEditBase {
  kind: "new";
  owner: "frame" | "canvas";
  frame: string | null;
  sourceVersion: string | null;
  parentNodeId: string | null;
  previousFrame: string | null;
  previousNodeId: string | null;
  previousNodeIds: readonly string[];
  canvasX: number;
  canvasY: number;
  x: number;
  y: number;
  width?: number;
  height?: number;
  /** Drag size converted into the destination parent's child coordinates.
   * width/height remain canvas-sized for the overlay editor. */
  insertionWidth?: number;
  insertionHeight?: number;
  placement: "absolute" | "flow";
  parentNeedsPosition: boolean;
  /** Exact inherited runtime typography for an element that does not exist in
   * source yet. Canvas-owned text falls back to the same black system text the
   * generated document uses. */
  inheritedStyles: Record<string, string>;
  typography?: Record<string, string>;
}

export type InlineTextEdit = ExistingInlineTextEdit | NewInlineTextEdit;

/** What a draft is beside its letters, once words in it have styles. */
export interface InlineTextWords {
  /** The inside of the layer, or null while no single word has a style. */
  html: string | null;
  /** Styles for the layer itself. */
  styles: Readonly<Record<string, string>>;
  /** The size it takes up now: only the sides a text decides itself, in CSS
   * pixels of its frame. */
  room: { width?: number; height?: number };
}

const hasStyles = ({ runs, layer }: DesignStyledText) => runs.some((run) => run.marks.length) || Object.keys(layer).length > 0;

/** The letters of a draft, without the styles of its words. */
export function inlineTextLetters(edit: InlineTextEdit, draft: string): string {
  if (edit.kind !== "existing" || !edit.marked || edit.marked.plain) return draft;
  return new DOMParser().parseFromString(draft.replace(/<br\b[^>]*>/gi, "\n"), "text/html").body.textContent ?? "";
}

export const DESIGN_TEXT_WHITE_SPACE_PRESERVES_LINES = new Set([
  "pre",
  "pre-wrap",
  "pre-line",
  "break-spaces",
]);
export const DESIGN_CANVAS_DEFAULT_TEXT_COLOR =
  "var(--design-canvas-default-text)";

export function designInlineTextPaintColor(value: string | undefined): string {
  const color = value?.trim() ?? "";
  if (
    !color ||
    (color.includes("var(") && color !== DESIGN_CANVAS_DEFAULT_TEXT_COLOR) ||
    color === "transparent" ||
    /^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/i.test(color) ||
    /^rgb\([^)]*\/\s*0(?:\.0+)?\s*\)$/i.test(color)
  ) {
    return "var(--design-selection-stroke)";
  }
  return color;
}

export function positiveCssPixels(value: string | undefined): number | null {
  const match = /^(-?(?:\d+\.?\d*|\.\d+))px$/i.exec(value?.trim() ?? "");
  if (!match) return null;
  const pixels = Number(match[1]);
  return Number.isFinite(pixels) && pixels > 0 ? pixels : null;
}

export const measureDesignInlineText = (editor: HTMLElement) => ({
  width: Math.max(1, Math.ceil(editor.scrollWidth)),
  height: Math.max(1, Math.ceil(editor.scrollHeight)),
});

export const DesignInlineTextEditor = React.memo(
  function DesignInlineTextEditor({
    workspaceId,
    edit,
    details,
    onMounted,
    onDraft,
    onCommit,
    onEscape,
  }: {
    /** Where words of the text can get a style of their own. */
    workspaceId?: string | null;
    edit: InlineTextEdit;
    details: DesignRuntimeNodeDetails | null;
    onMounted: (edit: InlineTextEdit) => void;
    onDraft: (edit: InlineTextEdit, draft: string, words?: InlineTextWords) => void;
    onCommit: (
      edit: InlineTextEdit,
      measured: { width: number; height: number },
    ) => void;
    /** Escape ends the edit and keeps what was typed, like blur. */
    onEscape: (
      edit: InlineTextEdit,
      measured: { width: number; height: number },
    ) => void;
  }) {
    const editorRef = useRef<HTMLDivElement | null>(null);
    const composingRef = useRef(false);
    const blurredDuringCompositionRef = useRef(false);
    const publishedDraftRef = useRef(edit.initialText);
    const marked = edit.kind === "existing" ? edit.marked : undefined;
    const markedFieldRef = useRef<DesignMarkedTextField | null>(null);
    // Selection readback may lag or fail entirely; the start-of-edit snapshot
    // keeps the editor mounted and painted so the text can never disappear.
    const resolvedDetails =
      details ?? (edit.kind === "existing" ? edit.initialDetails : null);
    const rect =
      edit.kind === "new"
        ? {
            x: edit.canvasX,
            y: edit.canvasY,
            width: edit.width,
            height: edit.height,
          }
        : resolvedDetails?.rect;

    const sizing = marked?.sizing ?? resolvedDetails?.textSizing;
    // Once a word had a style, the frame no longer lays out the letters alone.
    const styledRef = useRef(false);
    const publishMarkedDraft = useLatestCallback(() => {
      const editor = editorRef.current, field = markedFieldRef.current;
      if (!editor || !field || !marked) return;
      const { text } = field, { keeps } = marked.text, styled = hasStyles(text);
      styledRef.current ||= styled || !marked.plain;
      const html = marked.plain && !text.runs.some((run) => run.marks.length) ? null : designMarkedTextHtml({ ...text, keeps });
      const draft = marked.plain ? designMarkedTextLetters(text.runs, keeps) : html ?? "";
      const styles = Object.fromEntries(Object.entries(text.layer).map(([property, { value }]) => [property, value]));
      const published = JSON.stringify([draft, html, styles]);
      if (publishedDraftRef.current === published) return;
      publishedDraftRef.current = published;
      if (!styledRef.current) return onDraft(edit, draft);
      const { width, height } = getComputedStyle(editor);
      onDraft(edit, draft, { html, styles, room: resolvedDetails?.styles.display === "inline" ? {} : {
        ...(sizing?.width === "fixed" ? {} : { width: Number.parseFloat(width) }),
        ...(sizing?.height === "fixed" ? {} : { height: Number.parseFloat(height) }),
      } });
    });
    const paintMarkedText = useLatestCallback((layer: DesignStyledText["layer"]) => {
      const editor = editorRef.current;
      if (!editor || !marked) return;
      for (const property of DESIGN_WORD_PROPERTIES) {
        const value = layer[property]?.painted ?? marked.base.look[property];
        editor.style.setProperty(property, property === "color" ? designInlineTextPaintColor(value) : value);
      }
      editor.style.setProperty("-webkit-text-fill-color", "currentcolor");
      editor.style.caretColor = "currentcolor";
    });

    useLayoutEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      if (!marked) editor.textContent = edit.initialText;
      composingRef.current = false;
      blurredDuringCompositionRef.current = false;
      publishedDraftRef.current = marked ? JSON.stringify([edit.initialText, marked.plain ? null : edit.initialText, {}]) : edit.initialText;
      editor.focus({ preventScroll: true });
      if (marked) {
        const field = new DesignMarkedTextField(editor, {
          text: { runs: marked.text.runs, marks: marked.text.marks, styles: marked.styles, layer: {} },
          base: marked.base, paintText: paintMarkedText, onContent: publishMarkedDraft,
        });
        markedFieldRef.current = field;
        const beforeInput = (event: InputEvent) => {
          if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
            event.preventDefault();
            if (event.inputType === "historyRedo") field.redo();
            else field.undo();
          } else if (event.inputType === "insertText" && event.data && field.insertStyled(event.data)) event.preventDefault();
          else field.aboutToChange(event.isComposing || event.inputType === "insertCompositionText");
        };
        editor.addEventListener("beforeinput", beforeInput);
        return () => {
          editor.removeEventListener("beforeinput", beforeInput);
          field.dispose();
          markedFieldRef.current = null;
        };
      }
      const selection = window.getSelection();
      if (!selection) return;
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      // One edit keeps its words from start to end.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [edit.id, edit.initialText]);

    useLayoutEffect(() => {
      const editor = editorRef.current, field = markedFieldRef.current;
      if (!editor || !field || !workspaceId || edit.kind !== "existing" || edit.status !== "editing") return;
      const { frame, sourceVersion, nodeId } = edit;
      const words: DesignWordsEdit = { field, workspaceId, frame, sourceVersion, nodeId, leave: () => commit(editor), card: null };
      useDesignWordsStore.setState({ edit: words });
      const stopKeys = listenDesignWordsKeys(words);
      return () => {
        stopKeys();
        useDesignWordsStore.setState((state) => state.edit === words ? { edit: null } : state);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [edit.id, edit.status, workspaceId]);

    // Painted first, suppressed second: the runtime hides its glyphs only once
    // this editor exists with the same text, so a lost request or slow readback
    // degrades to a brief identical double-paint instead of invisible text.
    useEffect(() => {
      onMounted(edit);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [edit.id]);

    const commit = useLatestCallback((editor: HTMLDivElement) => {
      if (edit.status === "editing") onCommit(edit, measureDesignInlineText(editor));
    });

    if (!rect) return null;
    const isExisting = edit.kind === "existing";
    // A rotated element paints its glyphs rotated, so the editor that stands in
    // for them has to turn with it — and take the element's own box, not the
    // larger upright box its rotation spans.
    const editedBox =
      isExisting && resolvedDetails
        ? designSelectionBox(resolvedDetails)
        : null;
    const turned =
      editedBox && editedBox.rotation
        ? designSelectionOverlayFrame(editedBox)
        : null;
    const painted =
      turned && editedBox
        ? {
            x: turned.left,
            y: turned.top,
            width: editedBox.width,
            height: editedBox.height,
          }
        : rect;
    const computed =
      marked?.computed ?? resolvedDetails?.styles ??
      (edit.kind === "new" ? edit.inheritedStyles : {});
    const intrinsicWidth =
      edit.kind === "new"
        ? edit.width === undefined
          ? "max-content"
          : null
        : sizing?.width && sizing.width !== "fixed"
          ? sizing.width === "auto"
            ? "max-content"
            : sizing.width
          : null;
    const fixedHeight =
      edit.kind === "new"
        ? edit.height !== undefined
        : sizing?.height === "fixed";
    // A new node inherits typography from its parent, but the parent's box
    // constraints (padding, borders, min/max sizes) are not inherited CSS and
    // never reach the committed text node — applying them here would shift the
    // draft relative to the final layout.
    const authoredMinHeight = isExisting
      ? positiveCssPixels(computed.minHeight)
      : null;
    const maxWidthPixels = isExisting
      ? positiveCssPixels(computed.maxWidth)
      : null;
    const intrinsicMaxWidth =
      intrinsicWidth === "fit-content" || sizing?.width === "auto"
        ? Math.min(
            sizing?.availableWidth ?? Number.POSITIVE_INFINITY,
            maxWidthPixels ?? Number.POSITIVE_INFINITY,
          )
        : maxWidthPixels;
    const authoredWhiteSpace =
      edit.kind === "new"
        ? "pre-wrap"
        : computed.whiteSpace || edit.whiteSpace || "normal";
    const paintColor = designInlineTextPaintColor(computed.color);
    // With styled words every space and line break is a letter of the field;
    // what the layer shows of them is decided when it is saved.
    const markedWhiteSpace =
      authoredWhiteSpace === "nowrap" || authoredWhiteSpace === "pre" ? "pre"
        : authoredWhiteSpace === "break-spaces" ? "break-spaces" : "pre-wrap";
    const syncDraftLayout = (editor: HTMLDivElement, draft: string) => {
      editor.style.whiteSpace =
        draft.includes("\n") &&
        !DESIGN_TEXT_WHITE_SPACE_PRESERVES_LINES.has(authoredWhiteSpace)
          ? "pre-wrap"
          : authoredWhiteSpace;
    };
    const readDraft = (editor: HTMLDivElement) =>
      editor.innerText.replace(/\r\n?/g, "\n");
    const publishDraft = (editor: HTMLDivElement, change: string) => {
      if (markedFieldRef.current) return markedFieldRef.current.changed(change);
      let draft = readDraft(editor);
      if (draft.length > 10_000) {
        draft = draft.slice(0, 10_000);
        editor.textContent = draft;
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      syncDraftLayout(editor, draft);
      if (publishedDraftRef.current === draft) return;
      publishedDraftRef.current = draft;
      onDraft(edit, draft);
    };
    const insertPlainText = (editor: HTMLDivElement, value: string) => {
      const text = value.replace(/\r\n?/g, "\n").slice(0, 10_000);
      if (markedFieldRef.current) return markedFieldRef.current.insert(text);
      const selection = window.getSelection();
      const range =
        selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      if (!range || !editor.contains(range.commonAncestorContainer)) {
        editor.append(document.createTextNode(text));
        const fallbackRange = document.createRange();
        fallbackRange.selectNodeContents(editor);
        fallbackRange.collapse(false);
        selection?.removeAllRanges();
        selection?.addRange(fallbackRange);
      } else {
        range.deleteContents();
        const textNode = document.createTextNode(text);
        range.insertNode(textNode);
        range.setStartAfter(textNode);
        range.collapse(true);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      publishDraft(editor, "insertFromPaste");
    };

    return (<>
      <div
        ref={editorRef}
        key={edit.id}
        data-design-controls
        data-design-inline-text-editor=""
        data-design-word-styles={marked ? "" : undefined}
        data-placeholder={edit.kind === "new" ? "Type something" : undefined}
        role="textbox"
        aria-label={
          edit.kind === "new"
            ? "New canvas text"
            : `Edit text for ${resolvedDetails?.name ?? edit.nodeId}`
        }
        aria-multiline="true"
        aria-busy={edit.status !== "editing"}
        contentEditable={edit.status === "editing" ? "plaintext-only" : false}
        suppressContentEditableWarning
        spellCheck
        className="zd-design-inline-text-editor absolute"
        style={{
          left: painted.x,
          top: painted.y,
          ...(turned
            ? {
                transform: `rotate(${turned.rotation}deg)`,
                transformOrigin: `${turned.pivotX}px ${turned.pivotY}px`,
              }
            : {}),
          width: intrinsicWidth ?? Math.max(1, painted.width ?? 1),
          maxWidth:
            intrinsicMaxWidth == null || !Number.isFinite(intrinsicMaxWidth)
              ? undefined
              : Math.max(1, intrinsicMaxWidth),
          minWidth: intrinsicWidth ? designCanvasScreenPixels(2) : undefined,
          height: fixedHeight ? Math.max(1, painted.height ?? 1) : undefined,
          minHeight: fixedHeight
            ? undefined
            : Math.max(
                edit.kind === "new" ? 24 : 1,
                authoredMinHeight ? (painted.height ?? authoredMinHeight) : 1,
              ),
          zIndex: 20,
          margin: 0,
          padding: isExisting ? computed.padding : 0,
          boxSizing:
            isExisting && intrinsicWidth
              ? (computed.boxSizing as React.CSSProperties["boxSizing"])
              : "border-box",
          borderTopWidth: isExisting ? computed.borderTopWidth : 0,
          borderRightWidth: isExisting ? computed.borderRightWidth : 0,
          borderBottomWidth: isExisting ? computed.borderBottomWidth : 0,
          borderLeftWidth: isExisting ? computed.borderLeftWidth : 0,
          borderStyle: "solid",
          borderColor: "transparent",
          overflow: "visible",
          // A shadow, not an outline: Chromium rounds an outline under 1 CSS px
          // up to a whole pixel before the camera zooms it.
          outline: "none",
          boxShadow: `0 0 0 ${designCanvasScreenPixels(1)} ${edit.unsaved ? "var(--red-text)" : "var(--design-selection-stroke)"}`,
          background: "transparent",
          color: paintColor,
          WebkitTextFillColor: paintColor,
          caretColor: paintColor,
          fontFamily: computed.fontFamily || "inherit",
          fontSize: computed.fontSize || "16px",
          fontWeight: computed.fontWeight || "inherit",
          fontStyle: computed.fontStyle || "normal",
          fontStretch: computed.fontStretch,
          fontVariant: computed.fontVariant,
          fontKerning:
            computed.fontKerning as React.CSSProperties["fontKerning"],
          fontFeatureSettings: computed.fontFeatureSettings,
          fontVariationSettings: computed.fontVariationSettings,
          lineHeight: marked?.lineHeight ?? (computed.lineHeight || "normal"),
          letterSpacing: computed.letterSpacing || "normal",
          wordSpacing: computed.wordSpacing,
          textAlign: (computed.textAlign ||
            "start") as React.CSSProperties["textAlign"],
          textIndent: computed.textIndent,
          textTransform:
            computed.textTransform as React.CSSProperties["textTransform"],
          textDecoration: computed.textDecoration,
          whiteSpace: marked ? markedWhiteSpace : authoredWhiteSpace,
          textWrap: computed.textWrap as React.CSSProperties["textWrap"],
          wordBreak: computed.wordBreak as React.CSSProperties["wordBreak"],
          overflowWrap: (computed.overflowWrap ||
            (edit.kind === "new"
              ? "anywhere"
              : "normal")) as React.CSSProperties["overflowWrap"],
          hyphens: computed.hyphens as React.CSSProperties["hyphens"],
          writingMode:
            computed.writingMode as React.CSSProperties["writingMode"],
          direction: computed.direction as React.CSSProperties["direction"],
          unicodeBidi:
            computed.unicodeBidi as React.CSSProperties["unicodeBidi"],
          opacity: computed.opacity,
          pointerEvents: edit.status === "editing" ? "auto" : "none",
        }}
        onInput={(event) => publishDraft(event.currentTarget, (event.nativeEvent as InputEvent).inputType ?? "")}
        onCompositionStart={() => {
          composingRef.current = true;
          blurredDuringCompositionRef.current = false;
          markedFieldRef.current?.compose();
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          if (markedFieldRef.current) markedFieldRef.current.composed();
          else publishDraft(event.currentTarget, "insertCompositionText");
          if (
            blurredDuringCompositionRef.current &&
            document.activeElement !== event.currentTarget
          ) {
            blurredDuringCompositionRef.current = false;
            commit(event.currentTarget);
          }
        }}
        onPaste={(event) => {
          event.preventDefault();
          insertPlainText(
            event.currentTarget,
            event.clipboardData.getData("text/plain"),
          );
        }}
        onDrop={(event) => event.preventDefault()}
        onPointerDown={(event) => event.stopPropagation()}
        onBlur={(event) => {
          if (edit.status !== "editing") return;
          // The card of the marked words is a part of this edit.
          if (useDesignWordsStore.getState().edit?.card?.takes(event.relatedTarget)) return;
          if (composingRef.current) {
            blurredDuringCompositionRef.current = true;
          } else {
            const editor = editorRef.current;
            if (editor) commit(editor);
          }
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (composingRef.current) return;
          const card = marked && event.key === "Tab" && !event.shiftKey ? useDesignWordsStore.getState().edit?.card : null;
          if (card) {
            event.preventDefault();
            card.enter();
          } else if (event.key === "Escape") {
            event.preventDefault();
            if (edit.status === "editing") onEscape(edit, measureDesignInlineText(event.currentTarget));
          } else if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            edit.status === "editing"
          ) {
            event.preventDefault();
            commit(event.currentTarget);
          }
        }}
      />
      {edit.unsaved ? (
        <DesignUnsavedWords field={editorRef} left={painted.x} top={painted.y} turn={turned}
          saving={edit.status === "committing"} onSave={() => { if (editorRef.current) commit(editorRef.current); }} />
      ) : null}
    </>);
  },
);
