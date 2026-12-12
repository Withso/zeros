import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from "@codemirror/view";

/** How long a revealed line stays tinted. A tint, not motion, so it is the
 *  same with reduced motion. */
export const LINE_REVEAL_FLASH_MS = 1_200;

export interface LineReveal {
  line: number;
  column?: number;
  /** Each open of a cited line has a new nonce; a nonce is applied once. */
  nonce: number;
}

const flashLine = StateEffect.define<number | null>();
const flashDecoration = Decoration.line({ class: "cm-revealLine" });

const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(flashLine)) continue;
      next = effect.value === null ? Decoration.none : Decoration.set([flashDecoration.range(effect.value)]);
    }
    return next;
  },
  provide: field => EditorView.decorations.from(field),
});

// The plugin owns the clearing timer so a destroyed view is never dispatched to.
const flashTimer = ViewPlugin.define(view => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    update(update) {
      if (!update.transactions.some(tr => tr.effects.some(effect => effect.is(flashLine) && effect.value !== null))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        view.dispatch({ effects: flashLine.of(null) });
      }, LINE_REVEAL_FLASH_MS);
    },
    destroy() {
      if (timer) clearTimeout(timer);
    },
  };
});

export const lineReveal: Extension = [
  flashField,
  flashTimer,
  EditorView.theme({
    "& .cm-line.cm-revealLine": {
      backgroundColor: "color-mix(in srgb, var(--yellow-wash) 35%, transparent)",
    },
  }),
];

// Tabs keep their reveal request while lazily remounting; only a new open
// (a larger nonce) moves the view again.
let lastRevealNonce = 0;

/** Put the cursor on the cited line, centre it and tint it briefly. A line
 *  past the end lands on the last line. Returns false when already applied. */
export function revealLine(view: EditorView, reveal: LineReveal): boolean {
  if (reveal.nonce <= lastRevealNonce) return false;
  lastRevealNonce = reveal.nonce;
  const doc = view.state.doc;
  const line = doc.line(Math.min(Math.max(1, Math.trunc(reveal.line)), doc.lines));
  const column = Math.max(1, Math.trunc(reveal.column ?? 1));
  const position = line.from + Math.min(column - 1, line.length);
  view.dispatch({
    selection: { anchor: position },
    effects: [EditorView.scrollIntoView(position, { y: "center" }), flashLine.of(line.from)],
  });
  return true;
}
