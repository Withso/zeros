// The note's text field: words with element pills between them, in the order
// they were added, like the chat composer. A pill wears its pick's colour and
// lights its pick on the page while hovered or selected. Backspace after a
// pill removes it, and the page lets go of that pick.

import * as React from "react";
import { Node, mergeAttributes, type JSONContent, type Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, Slice, type Node as PmNode, type Schema } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
import { TriangleAlert, Unlink } from "lucide-react";

import "../agent/composer-editor/composer-editor.css";
import { cn } from "@/renderer/shared/ui/cn";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";
import { leavesBoldKeyToTheApp, refusesBoldText } from "@/renderer/shared/lib/plain-text-editor-keys";
import { createImeEnterGuard } from "@/renderer/shared/lib/use-ime-enter-guard";
import { isShortcut } from "@/renderer/state/shortcuts";

import {
  ANNOTATE_NOTE_TEXT_MAX,
  annotateItemDetail,
  annotateItemLabel,
  type AnnotateItem,
  type AnnotateSegment,
} from "./annotate-model";
import { annotatePillClasses } from "./annotate-pill-classes";
import { AnnotateRegionThumb } from "./annotate-region-layer";
import { enterSends } from "../settings/send-key";

const PILL_NODE = "annotateItem";

interface PillContextValue {
  items: ReadonlyMap<string, AnnotateItem>;
  litItemId: string | null;
  onHoverItem: (itemId: string | null) => void;
}

const PillContext = React.createContext<PillContextValue>({
  items: new Map(),
  litItemId: null,
  onHoverItem: () => {},
});

function AnnotatePillView({ node, selected }: ReactNodeViewProps) {
  const { items, litItemId, onHoverItem } = React.useContext(PillContext);
  const itemId = String(node.attrs.itemId ?? "");
  const item = items.get(itemId);
  if (!item) {
    return <NodeViewWrapper as="span" contentEditable={false} />;
  }
  const classes = annotatePillClasses(item.colorIndex);
  const missing = item.kind === "element" && item.missing === true;
  const shadow = item.kind === "element" && item.hasShadowRoot;
  const lit = selected || litItemId === itemId;
  const detail = missing
    ? `${annotateItemDetail(item)} · No longer on the page`
    : shadow
      ? `${annotateItemDetail(item)} · Inside a shadow root. The selector may change.`
      : annotateItemDetail(item);
  return (
    <NodeViewWrapper as="span" contentEditable={false} data-annotate-pill={itemId}>
      {item.kind === "region" ? (
        // The snapshot sits before its pill; hovering it lights the region too.
        <span onMouseEnter={() => onHoverItem(itemId)} onMouseLeave={() => onHoverItem(null)}>
          <AnnotateRegionThumb itemId={itemId} />
        </span>
      ) : null}
      <Tooltip label={detail}>
        <span
          onMouseEnter={() => onHoverItem(itemId)}
          onMouseLeave={() => onHoverItem(null)}
          className={cn(
            "mx-px inline-flex h-5.5 items-center gap-1 rounded-md px-1.5 align-middle font-sans text-3xxs leading-none font-medium whitespace-nowrap select-none",
            lit ? classes.lit : classes.rest,
            missing && "opacity-60",
          )}
        >
          {missing ? <Unlink aria-hidden="true" className="size-3" /> : null}
          {!missing && shadow ? <TriangleAlert aria-hidden="true" className="size-3" /> : null}
          {annotateItemLabel(item)}
        </span>
      </Tooltip>
    </NodeViewWrapper>
  );
}

const AnnotateItemNode = Node.create({
  name: PILL_NODE,
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes: () => ({ itemId: { default: "" } }),
  parseHTML: () => [{ tag: "span[data-annotate-item]" }],
  renderHTML: ({ HTMLAttributes, node }) => [
    "span",
    mergeAttributes(HTMLAttributes, { "data-annotate-item": node.attrs.itemId }),
  ],
  renderText: () => "",
  addNodeView: () => ReactNodeViewRenderer(AnnotatePillView),
});

/** The editor's document as note segments: paragraphs join with a newline. */
export function annotateSegmentsFromDoc(doc: JSONContent): AnnotateSegment[] {
  const out: AnnotateSegment[] = [];
  const pushText = (text: string) => {
    const last = out[out.length - 1];
    if (last?.type === "text") out[out.length - 1] = { type: "text", text: last.text + text };
    else if (text) out.push({ type: "text", text });
  };
  (doc.content ?? []).forEach((block, index) => {
    if (index > 0) pushText("\n");
    for (const child of block.content ?? []) {
      if (child.type === "text" && child.text) pushText(child.text);
      else if (child.type === PILL_NODE && child.attrs?.itemId) {
        out.push({ type: "item", itemId: String(child.attrs.itemId) });
      }
    }
  });
  return out;
}

/** Note segments as an editor document. */
export function annotateDocFromSegments(segments: readonly AnnotateSegment[]): JSONContent {
  const paragraphs: JSONContent[] = [{ type: "paragraph", content: [] }];
  for (const segment of segments) {
    if (segment.type === "item") {
      paragraphs[paragraphs.length - 1].content!.push({
        type: PILL_NODE,
        attrs: { itemId: segment.itemId },
      });
      continue;
    }
    segment.text.split("\n").forEach((line, index) => {
      if (index > 0) paragraphs.push({ type: "paragraph", content: [] });
      if (line) paragraphs[paragraphs.length - 1].content!.push({ type: "text", text: line });
    });
  }
  return { type: "doc", content: paragraphs };
}

function docItemIds(editor: Editor): string[] {
  const ids: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === PILL_NODE && node.attrs.itemId) ids.push(String(node.attrs.itemId));
  });
  return ids;
}

/** The note's words as they are kept: lines joined with a newline, so the
 * length limit matches what the stored note holds. */
export function annotateDocTextLength(doc: PmNode): number {
  return doc.textBetween(0, doc.content.size, "\n").length;
}

/** Pasted words as a slice of plain lines: no markup and no pills. */
export function annotatePlainTextSlice(schema: Schema, text: string): Slice {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const paragraphs = lines.map((line) =>
    schema.nodes.paragraph.create(null, line ? schema.text(line) : undefined),
  );
  return new Slice(Fragment.fromArray(paragraphs), 1, 1);
}

function docHasText(editor: Editor): boolean {
  return editor.state.doc.textContent.trim().length > 0;
}

export interface AnnotateNoteEditorHandle {
  focus: () => void;
  /** Add a pill at the caret, or at the end when the field never had one. */
  /** `quiet`: without taking the keyboard. */
  insertItem: (itemId: string, quiet?: boolean) => void;
  removeItem: (itemId: string) => void;
  setSegments: (segments: readonly AnnotateSegment[]) => void;
  getSegments: () => AnnotateSegment[];
}

export interface AnnotateNoteEditorProps {
  initialSegments: readonly AnnotateSegment[];
  items: readonly AnnotateItem[];
  placeholder: string;
  label: string;
  litItemId: string | null;
  autoFocus?: boolean;
  onChange: (segments: AnnotateSegment[]) => void;
  /** ⌘↵ or the keys that add to the chat (⌘L), and ↵ unless "Send messages with" is ⌘↵. */
  onSubmit: () => void;
  onEscape: () => void;
  /** ↑/↓ with no words yet move the pick, like on the page. */
  onArrow: (direction: "up" | "down", add: boolean) => void;
  /** The user deleted these pills. */
  onItemsRemoved: (itemIds: string[]) => void;
  /** A pill is hovered or selected (lit), or nothing is. */
  onLightItem: (itemId: string | null) => void;
}

export const AnnotateNoteEditor = React.forwardRef<
  AnnotateNoteEditorHandle,
  AnnotateNoteEditorProps
>(function AnnotateNoteEditor(props, ref) {
  const propsRef = React.useRef(props);
  propsRef.current = props;
  const idsRef = React.useRef<string[]>([]);
  const imeRef = React.useRef<ReturnType<typeof createImeEnterGuard> | null>(null);
  const ime = (imeRef.current ??= createImeEnterGuard());
  const [hoverId, setHoverId] = React.useState<string | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);

  const editor = useEditor({
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    autofocus: props.autoFocus ? "end" : false,
    extensions: [
      Document,
      Paragraph,
      Text,
      AnnotateItemNode,
      Placeholder.configure({ placeholder: () => propsRef.current.placeholder }),
      UndoRedo,
    ],
    content: annotateDocFromSegments(props.initialSegments),
    editorProps: {
      attributes: {
        class:
          "composer-pm text-fg1 max-h-24 min-h-6 overflow-y-auto text-xs leading-6 break-words whitespace-pre-wrap",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": props.label,
      },
      handleDOMEvents: {
        compositionstart: () => {
          ime.onCompositionStart();
          return false;
        },
        compositionend: () => {
          ime.onCompositionEnd();
          return false;
        },
        keydown: (_view, event) => leavesBoldKeyToTheApp(event),
        beforeinput: (_view, event) => refusesBoldText(event),
        keyup: (_view, event) => {
          ime.onKeyUp(event);
          return false;
        },
      },
      handleKeyDown: (view, event) => {
        if (ime.shouldIgnoreKeyDown(event)) return true;
        const current = propsRef.current;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          current.onEscape();
          return true;
        }
        // Backspace right after a pill selects it first (it fills stronger and
        // its pick lights on the page); the second Backspace removes it.
        if (event.key === "Backspace" && !event.metaKey && !event.altKey && !event.ctrlKey) {
          const { selection } = view.state;
          if (selection.empty) {
            const before = selection.$from.nodeBefore;
            if (before?.type.name === PILL_NODE) {
              event.preventDefault();
              view.dispatch(
                view.state.tr.setSelection(
                  NodeSelection.create(view.state.doc, selection.from - before.nodeSize),
                ),
              );
              return true;
            }
          }
        }
        const submitChord =
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey &&
          event.key === "Enter";
        if (submitChord || isShortcut(event, "add-selection-to-chat") || (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && enterSends(event))) {
          event.preventDefault();
          current.onSubmit();
          return true;
        }
        if (
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          view.state.doc.textContent.trim().length === 0
        ) {
          event.preventDefault();
          current.onArrow(event.key === "ArrowUp" ? "up" : "down", event.shiftKey);
          return true;
        }
        return false;
      },
      // Pasted text arrives as plain words; the note carries no markup. The
      // clipboard's plain text is used even when it also holds HTML (any copy
      // from a web page), which would otherwise parse to nothing.
      handlePaste: (view, event) => {
        const text = event.clipboardData?.getData("text/plain") ?? "";
        event.preventDefault();
        if (!text) return true;
        view.dispatch(closeHistory(view.state.tr));
        view.dispatch(
          view.state.tr
            .replaceSelection(annotatePlainTextSlice(view.state.schema, text))
            .setMeta("uiEvent", "paste")
            .scrollIntoView(),
        );
        if (!view.isDestroyed) view.dispatch(closeHistory(view.state.tr));
        return true;
      },
      // Dropped HTML (never pills copied from another note) adds nothing.
      transformPastedHTML: () => "",
    },
    onCreate: ({ editor: created }) => {
      idsRef.current = docItemIds(created);
    },
    onUpdate: ({ editor: updated }) => {
      const ids = docItemIds(updated);
      const removed = idsRef.current.filter((id) => !ids.includes(id));
      idsRef.current = ids;
      // Over the length limit the edit is undone: a note is a short request.
      if (annotateDocTextLength(updated.state.doc) > ANNOTATE_NOTE_TEXT_MAX) {
        updated.commands.undo();
        return;
      }
      if (removed.length > 0) propsRef.current.onItemsRemoved(removed);
      propsRef.current.onChange(annotateSegmentsFromDoc(updated.getJSON()));
    },
    onSelectionUpdate: ({ editor: updated }) => {
      const { selection } = updated.state;
      const node = selection instanceof NodeSelection ? selection.node : null;
      setSelectedId(node?.type.name === PILL_NODE ? String(node.attrs.itemId ?? "") : null);
    },
  });

  const litFromField = hoverId ?? selectedId;
  React.useEffect(() => {
    propsRef.current.onLightItem(litFromField);
  }, [litFromField]);
  React.useEffect(
    () => () => {
      propsRef.current.onLightItem(null);
    },
    [],
  );

  React.useImperativeHandle(
    ref,
    () => ({
      focus: () => editor?.commands.focus(),
      insertItem: (itemId, quiet = false) => {
        if (!editor || editor.isDestroyed) return;
        if (docItemIds(editor).includes(itemId)) return;
        const chain = editor.chain();
        if (!editor.isFocused && editor.state.selection.from <= 1 && !docHasText(editor) && docItemIds(editor).length > 0) {
          if (quiet) chain.setTextSelection(editor.state.doc.content.size);
          else chain.focus("end");
        }
        chain
          .insertContent([
            { type: PILL_NODE, attrs: { itemId } },
            { type: "text", text: " " },
          ])
          .run();
      },
      removeItem: (itemId) => {
        if (!editor || editor.isDestroyed) return;
        const ranges: Array<{ from: number; to: number }> = [];
        editor.state.doc.descendants((node, pos) => {
          if (node.type.name === PILL_NODE && node.attrs.itemId === itemId) {
            ranges.push({ from: pos, to: pos + node.nodeSize });
          }
        });
        if (ranges.length === 0) return;
        const tr = editor.state.tr;
        for (const range of ranges.reverse()) tr.delete(range.from, range.to);
        // Removed by the page: not the user's deletion, so no echo back.
        idsRef.current = idsRef.current.filter((id) => id !== itemId);
        // Nor an edit to undo: ⌘Z must not bring back a pill whose pick is
        // gone, which would sit in the words with nothing to show.
        tr.setMeta("addToHistory", false);
        editor.view.dispatch(tr);
      },
      setSegments: (segments) => {
        if (!editor || editor.isDestroyed) return;
        editor.commands.setContent(annotateDocFromSegments(segments), { emitUpdate: false });
        idsRef.current = docItemIds(editor);
      },
      getSegments: () =>
        editor && !editor.isDestroyed ? annotateSegmentsFromDoc(editor.getJSON()) : [],
    }),
    [editor],
  );

  const items = React.useMemo(
    () => new Map(props.items.map((item) => [item.id, item])),
    [props.items],
  );
  const context = React.useMemo<PillContextValue>(
    () => ({ items, litItemId: props.litItemId, onHoverItem: setHoverId }),
    [items, props.litItemId],
  );

  return (
    <PillContext.Provider value={context}>
      <EditorContent editor={editor} className="min-w-0 flex-1" />
    </PillContext.Provider>
  );
});
