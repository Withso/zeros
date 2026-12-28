import { Facet, Prec, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** What Vim's `:w` runs: the editor's own save. */
export const editorSaveCommand = Facet.define<(view: EditorView) => void>();

// The package paints its block cursor and command line in fixed colours at
// the highest precedence; these come first so the editor's tokens win.
const vimChrome = Prec.highest(
  EditorView.theme({
    ".cm-fat-cursor": {
      background: "var(--fg1)",
      color: "var(--bg1) !important",
    },
    "&:not(.cm-focused) .cm-fat-cursor": {
      background: "none",
      outline: "1px solid var(--fg2)",
    },
    ".cm-vim-panel": {
      padding: "2px 12px",
      fontFamily: "var(--code-stack)",
      fontVariantLigatures: "none",
      fontSynthesis: "var(--code-synthesis, initial)",
    },
    ".cm-vim-panel input": { color: "inherit", font: "inherit" },
  }),
);

let loading: Promise<Extension> | null = null;

/** Vim mode loads on first use, so editors on the default keys never fetch it. */
export function loadVimKeybindings(): Promise<Extension> {
  loading ??= import("@replit/codemirror-vim").then(
    ({ CodeMirror, vim }) => {
      CodeMirror.commands.save = (cm: { cm6: EditorView }) =>
        cm.cm6.state.facet(editorSaveCommand)[0]?.(cm.cm6);
      return [vimChrome, vim(), EditorView.editorAttributes.of({ "data-vim-keys": "" })];
    },
    (error: unknown) => {
      // A failed load is retried the next time Vim is chosen.
      loading = null;
      throw error;
    },
  );
  return loading;
}
