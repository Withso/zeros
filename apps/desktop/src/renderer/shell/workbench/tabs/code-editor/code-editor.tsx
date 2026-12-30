// ──────────────────────────────────────────────────────────
// CodeEditor — the editable CodeMirror 6 surface for Files-tab Edit mode
// ──────────────────────────────────────────────────────────
//
// A focused, "basic but effective" editor (no LSP / no autocomplete popups). It
// ships exactly the behaviours from the reference screenshots: active-line
// highlight, bracket/tag matching, selection-match (double-click a word →
// every occurrence lights up), line numbers, code folding, and undo/redo —
// plus ⌘S to save. Language (structure: folding/indent/brackets) is lazy-loaded
// per file; the Zeros-token theme supplies chrome + colors.
//
// Shared by the standalone editor and file-viewer.tsx Edit mode.
// ──────────────────────────────────────────────────────────

import { lineEdits } from "@zeros/protocol/drive/merge";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import CodeMirror, { ExternalChange } from "@uiw/react-codemirror";
import {
  EditorView,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  keymap,
  type ViewUpdate,
} from "@codemirror/view";
import { Compartment, EditorSelection, EditorState, Prec, Transaction, type Extension, type Text } from "@codemirror/state";
import { indentOnInput, bracketMatching } from "@codemirror/language";
import {
  history,
  defaultKeymap,
  historyKeymap,
  redo,
} from "@codemirror/commands";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { resolveLanguage } from "./language";
import { zerosEditorTheme } from "./theme";
import { shikiColors } from "./shiki-highlight";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";
import { wrappedLineIndent } from "./wrapped-line-indent";
import { fileFolding } from "./file-folding";
import { shikiLangForPath } from "./shiki-lang";
import { useCodeThemeFg } from "./use-code-theme-fg";
import { useCodeFontRevision } from "@/renderer/shared/theme/code-font";
import { useCodeTheme } from "@/renderer/shared/theme/use-code-theme";
import { resolveCodeTheme } from "@/renderer/shared/theme/code-themes";
import { useScrollMemory } from "../../../scroll-memory";
import type { EditorKeybindings } from "./editor-preferences";
import { editorSaveCommand, loadVimKeybindings } from "./vim-keybindings";
import { lineReveal, revealLine, type LineReveal } from "./line-reveal";

export interface CodeEditorProps {
  /** Opted in by a Local owner; embedded and cloud editors keep their policy. */
  tokenCacheScope?: "local";
  /** Current file contents (controlled). */
  value: string;
  /** An explicit discard/reload also retires history when the text is equal. */
  historyRevision?: number;
  /** Same document, with concurrent changes from another writer. */
  liveUpdates?: boolean;
  /** File path — drives lazy language detection. */
  filePath?: string;
  /** Read-only "preview" mode (still selectable; no edits). */
  readOnly?: boolean;
  /** Fires on user edits with the new document text. */
  onChange?: (value: string) => void;
  /** Fires on ⌘S / Ctrl-S with the current document text. */
  onSave?: (value: string) => void;
  /** Compact, content-height layout for small embedded command editors. */
  compact?: boolean;
  /** The number gutter. A feature extension that owns one keeps its own. */
  lineNumbers?: boolean;
  /** Soft-wrap long lines in a full file editor; off scrolls sideways. */
  lineWrapping?: boolean;
  /** Vim swaps the editing keys; ⌘S and the editor's other shortcuts stay. */
  keybindings?: EditorKeybindings;
  /** Accessible name applied to CodeMirror's contenteditable surface. */
  ariaLabel?: string;
  /** Optional id applied to CodeMirror's contenteditable surface. */
  editorId?: string;
  /** True when this editor mounts behind another surface (the file viewer keeps
   *  one alive behind Diff / Markdown preview so drafts survive a view switch).
   *  Skips the synchronous first-paint tokenize — nothing is painted to get
   *  right, so that work belongs off the click. */
  offscreen?: boolean;
  /** Keyed scroll memory for `.cm-scroller` (see shell/scroll-memory). File
   *  editors remount per cwd::path::revision, so a stable key restores the
   *  reading offset across tab/workspace round-trips. Omit for embedded
   *  command editors — their content fits without scrolling. */
  scrollMemoryKey?: string;
  /** Feature-owned extensions share this editor's scroller and lifecycle. */
  additionalExtensions?: Extension;
  /** Scroll a cited line to the middle and tint it, once per nonce, when the
   *  editor is on screen. */
  reveal?: LineReveal;
  onCreateView?: (view: EditorView) => void;
  className?: string;
}

// Include exactly one separator per inserted or removed line, even at EOF.
// CodeMirror maps the selection, viewport and undo stack through these edits.
function liveChanges(doc: Text, next: Text) {
  const edits = lineEdits(doc.toJSON(), next.toJSON());
  if (!edits) {
    const a = doc.toString(), b = next.toString();
    let from = 0, to = a.length, end = b.length;
    while (from < to && a[from] === b[from]) from++;
    while (to > from && end > from && a[to - 1] === b[end - 1]) { to--; end--; }
    return { from, to, insert: b.slice(from, end) };
  }
  const offset = (line: number) => line < doc.lines ? doc.line(line + 1).from : doc.length;
  return edits.map(({ start, end, lines }) => {
    let from = offset(start), insert = lines.join("\n");
    if (start === doc.lines) insert = "\n" + insert;
    else if (end === doc.lines && !lines.length && from) from--;
    else if (end < doc.lines && lines.length) insert += "\n";
    return { from, to: offset(end), insert };
  });
}

const editorHistory = new Compartment();

// Editor essentials only — the curated set (NOT basicSetup, so no autocompletion
// popups). Stable module-level array → no extension churn across renders.
const LINE_NUMBERS = lineNumbers();
const BASE_EXTENSIONS: Extension[] = [
  highlightActiveLineGutter(),
  highlightActiveLine(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  bracketMatching(),
  // Indentation "tree" guides — faint vertical lines at each nesting level, with
  // the active block's guide brightened (your current scope). Indentation-based,
  // so it works for every language (incl. legacy-mode ones like Swift). Replaces
  // the earlier syntax-tree scope tint. Guides are fg1-derived overlays so they
  // read on both themes (near-white on the dark editor, near-black on light);
  // both of the plugin's light/dark slots get the same token-driven value.
  indentationMarkers({
    highlightActiveBlock: true,
    markerType: "fullScope",
    thickness: 1,
    colors: {
      light: "color-mix(in srgb, var(--fg1) 5%, transparent)",
      dark: "color-mix(in srgb, var(--fg1) 5%, transparent)",
      activeLight: "color-mix(in srgb, var(--fg1) 14%, transparent)",
      activeDark: "color-mix(in srgb, var(--fg1) 14%, transparent)",
    },
  }),
  closeBrackets(),
  highlightSelectionMatches(),
  editorHistory.of(history()),
  rectangularSelection(),
  crosshairCursor(),
  keymap.of([
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    { key: "Mod-Shift-z", run: redo, preventDefault: true },
  ]),
  // zerosEditorTheme is NOT here — its `dark` flag tracks the code theme's
  // appearance, so it lives in the per-render extensions memo below.
];

// The file editor fills its tab. Embedded command editors instead start at
// CodeMirror's natural one-line height, grow with the document, and become an
// inner scroller at the settings-page cap. This only changes geometry — all
// chrome, active-line, and Shiki color behavior still comes from the same
// extensions as the Files tab.
const COMPACT_EDITOR_THEME = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    height: "auto",
    maxHeight: "320px",
  },
  ".cm-scroller": {
    height: "auto !important",
    maxHeight: "320px",
    overflow: "auto",
  },
  ".cm-content": {
    minHeight: "35px",
    padding: "8px 0 12px",
  },
  ".cm-gutters .cm-gutterElement": {
    padding: "0 10px",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    borderRight: "1px solid var(--border1)",
  },
  "&:not(.cm-focused) .cm-activeLine": {
    backgroundColor: "transparent",
  },
  "&:not(.cm-focused) .cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "color-mix(in srgb, var(--fg2) 60%, transparent)",
  },
});

// Full File-tab editors fold ranges. With Word wrap on they wrap every logical
// line and reserve vertical scrolling as the only navigation axis. Wrapped continuation rows
// hang at the line's own indentation so long lines stay inside their block
// instead of cutting across the indent guides. Kept out of compact command editors, whose
// single-line command ergonomics are a separate contract.
const FILE_FOLDING = fileFolding();
const FILE_LINE_WRAP_EXTENSIONS: Extension[] = [
  EditorView.lineWrapping,
  wrappedLineIndent(),
  EditorView.theme({
    ".cm-scroller": { overflowX: "hidden" },
  }),
];

function firstLineBreak(value: string): string {
  return /\r\n?|\n/.exec(value)?.[0] ?? "\n";
}

function applyEditorChanges(
  value: string,
  lineBreak: string,
  normalized: string,
  { changes }: ViewUpdate,
): string {
  if (lineBreak === "\n" && !value.includes("\r")) return normalized;

  // CodeMirror positions count CRLF as one character. Convert its changed
  // ranges back to raw offsets so unchanged separators in mixed files survive.
  const crlfs = /\r\n/g;
  let match = crlfs.exec(value);
  let extra = 0;
  const rawOffset = (offset: number) => {
    while (match && match.index - extra < offset) {
      extra++;
      match = crlfs.exec(value);
    }
    return offset + extra;
  };
  const parts: string[] = [];
  const append = (part: string) => {
    if (!part) return;
    // Adjacent bare CR and LF would otherwise become a single separator.
    if (parts.at(-1)?.endsWith("\r") && part.startsWith("\n")) parts.push("\n");
    parts.push(part);
  };
  let end = 0;
  changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    append(value.slice(end, rawOffset(from)));
    append(inserted.sliceString(0, inserted.length, lineBreak));
    end = rawOffset(to);
  });
  append(value.slice(end));
  return parts.join("");
}

export function CodeEditor({
  tokenCacheScope,
  value,
  historyRevision = 0,
  liveUpdates = false,
  filePath,
  readOnly = false,
  onChange,
  onSave,
  compact = false,
  lineNumbers: showLineNumbers = true,
  lineWrapping = true,
  keybindings = "default",
  ariaLabel,
  editorId,
  offscreen = false,
  scrollMemoryKey,
  additionalExtensions,
  reveal,
  onCreateView,
  className,
}: CodeEditorProps) {
  const [langExt, setLangExt] = useState<Extension[]>([]);
  const [vimExt, setVimExt] = useState<Extension | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialValue = useRef(value.replace(/\r\n?/g, "\n"));
  const liveValue = useRef(value);
  const lineBreak = useRef(firstLineBreak(value));
  const received = useRef({ value, historyRevision, filePath });
  const pendingChanges = useRef<Text[]>([]);

  // CodeMirror owns its scroll container (.cm-scroller); capture it once the
  // view exists so the keyed memory can save/restore the reading offset.
  const [scrollDom, setScrollDom] = useState<HTMLElement | null>(null);
  const handleCreateEditor = useCallback(
    (view: EditorView) => {
      viewRef.current = view;
      setScrollDom(view.scrollDOM);
      onCreateView?.(view);
    },
    [onCreateView],
  );
  useScrollMemory(scrollDom, scrollMemoryKey ?? null);

  // UIW queues controlled writes while typing, and a newer matching value does
  // not cancel that queue. Own reconciliation so a late echo cannot overwrite
  // the document or enter its undo stack. Explicit replacements start history.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const previous = received.current;
    const reset = previous.historyRevision !== historyRevision || (!liveUpdates && previous.filePath !== filePath);
    if (!reset && previous.value === value) return;
    received.current = { value, historyRevision, filePath };
    const incoming = view.state.toText(value);
    if (!reset && view.state.doc.eq(incoming)) {
      pendingChanges.current = [];
      if (liveValue.current !== value) {
        liveValue.current = value;
        lineBreak.current = firstLineBreak(value);
      }
      return;
    }
    const acknowledged = pendingChanges.current.findIndex(doc => doc.eq(incoming));
    if (!reset && acknowledged !== -1) {
      pendingChanges.current.splice(0, acknowledged + 1);
      return;
    }
    pendingChanges.current = [];
    liveValue.current = value;
    lineBreak.current = firstLineBreak(value);
    // A hidden CodeMirror draws all that a change spans: every line of a replaced file. Taken as in view it draws one
    // window of it, and its next measurement knows better.
    (view as unknown as { viewState: { inView: boolean } }).viewState.inView = true;
    if (liveUpdates && !reset) {
      view.dispatch({
        changes: liveChanges(view.state.doc, incoming),
        annotations: [ExternalChange.of(true), Transaction.addToHistory.of(false)],
      });
      return;
    }
    const selection = EditorSelection.create(view.state.selection.ranges.map(range =>
      EditorSelection.range(Math.min(range.anchor, incoming.length), Math.min(range.head, incoming.length))), view.state.selection.mainIndex);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: incoming },
      selection,
      annotations: [ExternalChange.of(true), Transaction.addToHistory.of(false)],
      effects: editorHistory.reconfigure([]),
    });
    view.dispatch({ effects: editorHistory.reconfigure(history()) });
  }, [value, historyRevision, filePath, scrollDom, liveUpdates]);

  // After the document and scroll memory settle, so the cited line wins.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view && reveal && !offscreen) revealLine(view, reveal);
  }, [reveal, offscreen, scrollDom]);

  const fontRevision = useCodeFontRevision();
  const measuredFont = useRef(fontRevision);
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || offscreen || measuredFont.current === fontRevision) return;
    measuredFont.current = fontRevision;
    // Match CodeMirror's document.fonts.ready refresh. requestMeasure alone
    // can reuse the old character width, and setState would reset Vim and find.
    (view as unknown as { viewState: { mustMeasureContent: "refresh" } }).viewState.mustMeasureContent = "refresh";
    view.requestMeasure();
  }, [fontRevision, offscreen]);

  // Unified code theme → exact Shiki color parity with diffs + code blocks. The
  // Lezer language (langExt) stays for structure; Shiki only paints color.
  const codeThemeOpt = resolveCodeTheme(useCodeTheme());
  const shikiLang = useMemo(() => shikiLangForPath(filePath), [filePath]);
  // The theme's own base foreground, so uncolored text (and the pre-token frame
  // of a cold open) reads as the code theme rather than the app's chrome white.
  const baseFg = useCodeThemeFg(codeThemeOpt.shiki);

  // Keep the latest value + onSave for the ⌘S keymap WITHOUT re-creating the
  // extension on every keystroke (that would churn the whole editor config).
  const latest = useRef({ onSave, offscreen });
  latest.current = { onSave, offscreen };

  useEffect(() => {
    let cancelled = false;
    void resolveLanguage(filePath).then((ext) => {
      if (!cancelled) setLangExt(ext ? [ext] : []);
    });
    return () => {
      cancelled = true;
    };
  }, [filePath]);

  const vim = keybindings === "vim";
  useEffect(() => {
    if (!vim) return;
    let cancelled = false;
    // A failed load keeps the default keys.
    void loadVimKeybindings().then(
      (ext) => { if (!cancelled) setVimExt(ext); },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [vim]);

  // ⌘S / Ctrl-S → save, and Vim's :w. Prec.highest so it beats any default binding.
  const saveKeymap = useMemo(() => {
    const save = () => {
      const { onSave, offscreen: hidden } = latest.current;
      if (!hidden) onSave?.(liveValue.current);
    };
    return [
      editorSaveCommand.of(save),
      Prec.highest(
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              save();
              return true;
            },
          },
        ]),
      ),
    ];
  }, []);

  const contentAttributes = useMemo(
    () =>
      EditorView.contentAttributes.of({
        ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
        ...(editorId ? { id: editorId } : {}),
        ...(compact
          ? {
              spellcheck: "false",
              autocapitalize: "off",
              autocomplete: "off",
            }
          : {}),
      }),
    [ariaLabel, compact, editorId],
  );

  const extensions = useMemo(
    () => [
      // Vim reads keys before the editor's own keymaps.
      ...(vim && vimExt ? [vimExt] : []),
      saveKeymap,
      contentAttributes,
      ...(additionalExtensions ? [additionalExtensions] : []),
      ...(showLineNumbers ? [LINE_NUMBERS] : []),
      ...BASE_EXTENSIONS,
      // Chrome rides live CSS vars, but CM's `dark` flag (polarity of unstyled
      // internals like the autocomplete tooltip) is a JS boolean — recreate it
      // when the code theme's appearance (=== the app variant) flips. The base
      // foreground rides along so it applies on the first paint.
      zerosEditorTheme(codeThemeOpt.appearance === "dark", baseFg),
      ...(!compact ? [FILE_FOLDING, lineReveal] : []),
      ...(!compact && lineWrapping ? FILE_LINE_WRAP_EXTENSIONS : []),
      ...(compact ? [Prec.highest(COMPACT_EDITOR_THEME)] : []),
      ...langExt,
      // Shiki color layer (exact parity). Recreated when the file's language or
      // the code theme changes; its field/plugin are module-level so reconfigure
      // preserves decorations and just re-tokenizes. A visible editor tokenizes
      // its document synchronously as the state is built, so the first painted
      // frame already wears the theme (no unthemed flash on open / tab switch).
      shikiColors({
        cacheScope: tokenCacheScope,
        lang: shikiLang,
        theme: codeThemeOpt.shiki,
        syncFirstPaint: !offscreen,
      }),
    ],
    [
      saveKeymap,
      contentAttributes,
      additionalExtensions,
      compact,
      showLineNumbers,
      lineWrapping,
      vim,
      vimExt,
      langExt,
      shikiLang,
      codeThemeOpt.shiki,
      codeThemeOpt.appearance,
      baseFg,
      offscreen,
      tokenCacheScope,
    ],
  );

  const handleChange = useCallback(
    (next: string, update: ViewUpdate) => {
      liveValue.current = applyEditorChanges(liveValue.current, lineBreak.current, next, update);
      if (onChange) {
        pendingChanges.current = [...pendingChanges.current.slice(-63), update.state.doc];
        onChange(liveValue.current);
      }
    },
    [onChange],
  );

  return (
    <CodeMirror
      value={initialValue.current}
      editable={!readOnly && !offscreen}
      readOnly={readOnly || offscreen}
      onChange={handleChange}
      onCreateEditor={handleCreateEditor}
      basicSetup={false}
      // A command editor is one field of a form, so Tab moves on from it.
      indentWithTab={!compact}
      theme="none"
      extensions={extensions}
      height={compact ? undefined : "100%"}
      maxHeight={compact ? "320px" : undefined}
      style={compact ? undefined : { height: "100%" }}
      className={className}
    />
  );
}

export default CodeEditor;
