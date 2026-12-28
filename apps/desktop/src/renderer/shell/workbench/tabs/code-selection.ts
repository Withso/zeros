import { EditorView } from "@codemirror/view";
import { readDiffSelection } from "@/renderer/features/code-review/use-diff-selection";

/** Lines of one file a selection covers. `removed` marks numbers of the old
 *  file: those of removed diff lines, or of a side-by-side diff's left side. */
export interface CodeLineRange {
  start: number;
  end: number;
  removed: boolean;
}

export interface CodeSelection extends CodeLineRange {
  /** Where to show an action for it, read at call time. */
  rect(): DOMRect | null;
}

/** `path:L20` or `path:L20-22`; removed lines say so. */
export function formatLineReference(path: string, range: CodeLineRange): string {
  const lines = range.start === range.end ? `L${range.start}` : `L${range.start}-${range.end}`;
  return `${path}:${lines}${range.removed ? " (removed)" : ""}`;
}

function visible(element: Element): boolean {
  return element.getClientRects().length > 0 && !element.closest("[inert]");
}

function editorSelection(root: HTMLElement): CodeSelection | null {
  for (const element of root.querySelectorAll<HTMLElement>(".cm-editor")) {
    if (!visible(element)) continue;
    const view = EditorView.findFromDOM(element);
    if (!view?.hasFocus) continue;
    const { from, to } = view.state.selection.main;
    if (from === to) continue;
    const first = view.state.doc.lineAt(from);
    let last = view.state.doc.lineAt(to);
    // A selection ending at a line's start does not reach into that line.
    if (to === last.from && last.number > first.number) last = view.state.doc.line(last.number - 1);
    return {
      start: first.number,
      end: last.number,
      removed: false,
      rect: () => {
        const start = view.coordsAtPos(from, 1);
        return start ? new DOMRect(start.left, start.top, 1, start.bottom - start.top) : null;
      },
    };
  }
  return null;
}

/** The focused source editor's or rendered diff's selection inside `root`. */
export function readCodeSelection(root: HTMLElement): CodeSelection | null {
  return editorSelection(root) ?? readDiffSelection(root);
}
