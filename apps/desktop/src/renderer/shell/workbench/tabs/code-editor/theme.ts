// ──────────────────────────────────────────────────────────
// CodeMirror editor CHROME, bound to the Zeros foundation tokens
// ──────────────────────────────────────────────────────────
//
// Chrome only — background, gutter, cursor, active line, selection, and the
// bracket/selection-match tints. It rides the Zeros CSS variables (--bg*/--fg*/
// --code-stack…) so the editor matches the surrounding Files-tab surface, with
// color-mix overlays keeping the tints subtle and theme-agnostic.
//
// TOKEN COLOR is owned entirely by the Shiki layer (shiki-highlight.ts) for
// exact parity with the diff view + code blocks — so there is NO
// syntaxHighlighting() here. The Lezer language extension still loads for
// STRUCTURE (folding, indent, bracket matching). The BASE foreground is the
// active code theme's own `fg` (resolved by the caller, see use-code-theme-fg),
// applied here as CHROME rather than imperatively by the plugin: a CSS rule
// lands on the very first painted frame, so even the rare cold-highlighter open
// starts in the code theme instead of the app's --fg1 and repainting. It falls
// back to --fg1 until the theme resolves. The background stays the app surface
// (--bg1) for every code theme so the editor matches the diff + code-block
// surfaces. See project_files_tab_editor memory.
//
// The `dark` flag tells CM which polarity its UNSTYLED internals (autocomplete
// tooltip, fold placeholder, panels it invents) should default to — it must
// track the app variant.
// ──────────────────────────────────────────────────────────

import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

/** The source editor's text metrics, shared with the Files cold-read skeleton so its rows sit on the editor's lines. */
export const EDITOR_FONT_SIZE_PX = 12;
export const EDITOR_LINE_HEIGHT = 1.6;
export const EDITOR_CONTENT_PAD_TOP_PX = 12;

/** The Diff view's line-number rule (Pierre's own) on the editor's surface, so
 *  switching Diff view on or off leaves the gutter the same color. */
export function editorLineNumberColor(baseFg: string | null): string {
  return `color-mix(in lab, ${baseFg ?? "var(--fg1)"} 65%, var(--bg1))`;
}

const foreground = "var(--zeros-editor-fg)";

const chrome = (dark: boolean): Extension =>
  EditorView.theme(
    {
      "&": {
        backgroundColor: "var(--bg1)",
        color: foreground,
        height: "100%",
        fontSize: `${EDITOR_FONT_SIZE_PX}px`,
      },
      ".cm-scroller": {
        fontFamily: "var(--code-stack)",
        fontVariantLigatures: "none",
        fontSynthesis: "var(--code-synthesis, initial)",
        lineHeight: String(EDITOR_LINE_HEIGHT),
        overflow: "auto",
      },
      // Read-only editors use contenteditable=false but remain copyable.
      ".cm-content": { padding: `${EDITOR_CONTENT_PAD_TOP_PX}px 0`, caretColor: "var(--fg1)", userSelect: "text" },
      // Code starts 4px past the gutter, as in the Files Diff view, so toggling it moves no text.
      ".cm-line": { padding: "0 6px 0 4px" },
      "&.cm-focused": { outline: "none" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg1)" },
      ".cm-gutters": {
        backgroundColor: "var(--bg1)",
        color: editorLineNumberColor(foreground),
        border: "none",
      },
      // 12px from the pane edge, then 4px to the fold column or the code.
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 4px 0 12px" },
      // The line the cursor is on (line + gutter) is clearly LIFTED so you always
      // know which line you're editing. A translucent overlay (not a token) so it
      // lifts off the editor's --bg1 in any theme; ~3× stronger than the
      // scope tint below. In the chrome theme (higher precedence than the scope's
      // baseTheme), so it WINS over the enclosing scope on the cursor's line.
      ".cm-activeLine": {
        backgroundColor: "color-mix(in srgb, var(--fg1) 5%, transparent)",
      },
      ".cm-activeLineGutter": {
        backgroundColor: "color-mix(in srgb, var(--fg1) 5%, transparent)",
        color: "var(--fg1)",
      },
      ".cm-foldGutter .cm-gutterElement": { color: "var(--fg2)" },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        {
          backgroundColor: "color-mix(in srgb, var(--fg1) 18%, transparent)",
        },
      ".cm-selectionMatch": {
        backgroundColor: "color-mix(in srgb, var(--fg1) 14%, transparent)",
      },
      ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
        backgroundColor: "color-mix(in srgb, var(--fg1) 16%, transparent)",
        outline: "1px solid color-mix(in srgb, var(--fg1) 30%, transparent)",
      },
      ".cm-nonmatchingBracket": {
        backgroundColor:
          "color-mix(in srgb, var(--red-text) 25%, transparent)",
      },
      ".cm-searchMatch": {
        backgroundColor:
          "color-mix(in srgb, var(--yellow-wash) 35%, transparent)",
      },
      ".cm-searchMatch.cm-searchMatch-selected": {
        backgroundColor:
          "color-mix(in srgb, var(--yellow-wash) 54%, transparent)",
      },
      ".cm-panels": { backgroundColor: "var(--bg2)", color: "var(--fg1)" },
      ".cm-panel.cm-search input, .cm-panel.cm-search button": {
        backgroundColor: "var(--bg1)",
        color: "var(--fg1)",
        border: "1px solid var(--border2)",
      },
      ".cm-tooltip": {
        backgroundColor: "var(--bg2)",
        border: "1px solid var(--border2)",
        color: "var(--fg1)",
      },
    },
    { dark },
  );

// CodeMirror keeps mounted theme rules for the life of the document. Share
// just two themes and scope each foreground to its own editor element.
const darkChrome = chrome(true);
const lightChrome = chrome(false);

/** Editor chrome only — token color comes from the Shiki layer
 *  (shiki-highlight.ts). `dark` must be the active code theme's appearance
 *  (=== the app variant); `baseFg` is that theme's own foreground for text Shiki
 *  leaves uncolored (null → the app's --fg1 until the theme is loaded). */
export function zerosEditorTheme(
  dark: boolean,
  baseFg: string | null = null,
): Extension {
  return [
    dark ? darkChrome : lightChrome,
    EditorView.editorAttributes.of({ style: `--zeros-editor-fg: ${baseFg ?? "var(--fg1)"}` }),
  ];
}
