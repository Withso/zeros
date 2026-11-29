import {
  RangeSet,
  RangeSetBuilder,
  RangeValue,
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from "@codemirror/state";
import { EditorView, GutterMarker, gutter } from "@codemirror/view";
import type {
  GitBlameCommit,
  GitBlameResult,
} from "@zeros/protocol/git-review-actions";

class BlameLine extends RangeValue {
  constructor(readonly sha: string) {
    super();
  }
  eq(other: BlameLine): boolean {
    return other.sha === this.sha;
  }
}

export interface EditorBlame {
  /** One point at the start of each line a commit still owns. */
  lines: RangeSet<BlameLine>;
  commits: Record<string, GitBlameCommit>;
  /** False until a blame arrives: unknown is not the same as uncommitted. */
  loaded: boolean;
  /** The confirmed blame and the saved file it describes. A draft that
   *  returns to that file (Undo, Discard) is projected from it again, since
   *  the edit that left it already dropped the commits from `lines`. */
  source: { blame: GitBlameResult; saved: Text } | null;
}
const NO_BLAME: EditorBlame = { lines: RangeSet.empty, commits: {}, loaded: false, source: null };

/** Lines as Git counts them: a final line without a newline is still a line. */
export function gitLineCount(content: string): number {
  if (!content) return 0;
  let count = content.endsWith("\n") ? 0 : 1;
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) count += 1;
  return count;
}

/** How many lines two spans of `length` share from the top, then from the bottom. */
function sharedEdges(
  length: number,
  sameFromTop: (offset: number) => boolean,
  sameFromBottom: (offset: number) => boolean,
): [top: number, bottom: number] {
  let top = 0;
  while (top < length && sameFromTop(top)) top += 1;
  let bottom = 0;
  while (bottom < length - top && sameFromBottom(bottom)) bottom += 1;
  return [top, bottom];
}

/** Git annotates the saved file. The draft keeps each commit on the lines it
 *  still shares with that file at the top and the bottom; lines edited in
 *  between are not committed and get none. */
export function alignBlame(blame: GitBlameResult, saved: Text, draft: Text): EditorBlame {
  const bySavedLine = new Map<number, string>();
  for (const range of blame.ranges)
    for (let line = range.start; line < range.start + range.count; line += 1)
      bySavedLine.set(line, range.sha);
  const [top, bottom] = sharedEdges(
    Math.min(saved.lines, draft.lines),
    (offset) => saved.line(1 + offset).text === draft.line(1 + offset).text,
    (offset) => saved.line(saved.lines - offset).text === draft.line(draft.lines - offset).text,
  );
  const builder = new RangeSetBuilder<BlameLine>();
  const add = (draftLine: number, savedLine: number) => {
    const sha = bySavedLine.get(savedLine);
    if (!sha) return;
    const { from } = draft.line(draftLine);
    builder.add(from, from, new BlameLine(sha));
  };
  for (let line = 1; line <= top; line += 1) add(line, line);
  for (let line = draft.lines - bottom + 1; line <= draft.lines; line += 1)
    add(line, line - draft.lines + saved.lines);
  return { lines: builder.finish(), commits: blame.commits, loaded: true, source: { blame, saved } };
}

export const setEditorBlame = StateEffect.define<EditorBlame>();

export const editorBlame = StateField.define<EditorBlame>({
  create: () => NO_BLAME,
  update(value, transaction) {
    for (const effect of transaction.effects)
      if (effect.is(setEditorBlame)) return effect.value;
    if (!transaction.docChanged) return value;
    const after = transaction.newDoc;
    const { source } = value;
    if (source && after.length === source.saved.length && after.eq(source.saved))
      return alignBlame(source.blame, source.saved, after);
    // A line whose text an edit changed is no longer the commit's. Lines an
    // edit only moved (Enter before or after them) keep it.
    const before = transaction.startState.doc;
    const edited: [number, number][] = [];
    const kept = new Map<number, string>();
    transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      const a1 = before.lineAt(fromA).number, a2 = before.lineAt(toA).number;
      const b1 = after.lineAt(fromB).number, b2 = after.lineAt(toB).number;
      edited.push([after.line(b1).from, after.line(b2).to]);
      const keep = (a: number, b: number) => {
        const sha = blameShaAt(value, before.line(a).from);
        if (sha) kept.set(after.line(b).from, sha);
      };
      const [top, bottom] = sharedEdges(
        Math.min(a2 - a1, b2 - b1) + 1,
        (offset) => before.line(a1 + offset).text === after.line(b1 + offset).text,
        (offset) => before.line(a2 - offset).text === after.line(b2 - offset).text,
      );
      for (let offset = 0; offset < top; offset += 1) keep(a1 + offset, b1 + offset);
      for (let offset = 0; offset < bottom; offset += 1) keep(a2 - offset, b2 - offset);
    });
    return {
      ...value,
      lines: value.lines.map(transaction.changes).update({
        filter: (from) => !edited.some(([start, end]) => from >= start && from <= end),
        add: [...kept]
          .sort(([a], [b]) => a - b)
          .map(([from, sha]) => new BlameLine(sha).range(from)),
      }),
    };
  },
});

/** The commit that owns the line starting at `lineStart`, if any. */
export function blameShaAt(blame: EditorBlame, lineStart: number): string | null {
  let sha: string | null = null;
  blame.lines.between(lineStart, lineStart, (from, _to, value) => {
    if (from !== lineStart) return;
    sha = value.sha;
    return false;
  });
  return sha;
}

/** What the gutter shows beside the line starting at `from`: its commit, or
 *  null for an uncommitted line, and whether it opens a run and so carries
 *  the label. Nothing before a blame arrives, or on the empty line that
 *  follows a final newline. */
export function blameLineLabel(
  blame: EditorBlame,
  doc: Text,
  from: number,
): { sha: string | null; labelled: boolean } | null {
  if (!blame.loaded) return null;
  const line = doc.lineAt(from);
  if (line.number === doc.lines && line.length === 0) return null;
  const sha = blameShaAt(blame, line.from);
  return {
    sha,
    labelled:
      line.number === 1 ||
      blameShaAt(blame, doc.line(line.number - 1).from) !== sha,
  };
}

const DATE = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });

export function blameTitle(sha: string | null, commit: GitBlameCommit | undefined): string {
  if (!sha) return "Not committed yet";
  if (!commit) return sha.slice(0, 7);
  return `${sha.slice(0, 7)} · ${commit.author} · ${DATE.format(commit.authorTime)}\n${commit.summary}`;
}

class BlameMarker extends GutterMarker {
  constructor(
    readonly sha: string | null,
    readonly commit: GitBlameCommit | undefined,
    /** The first line of a run names its commit; the rest only carry the hover. */
    readonly labelled: boolean,
  ) {
    super();
  }
  eq(other: BlameMarker): boolean {
    return other.sha === this.sha && other.labelled === this.labelled && other.commit === this.commit;
  }
  toDOM(): HTMLElement {
    const element = document.createElement("span");
    element.className = "cm-gitBlame-line";
    element.title = blameTitle(this.sha, this.commit);
    if (!this.labelled) return element;
    const author = document.createElement("span");
    author.className = this.sha ? "cm-gitBlame-author" : "cm-gitBlame-uncommitted";
    author.textContent = this.sha ? this.commit?.author || this.sha.slice(0, 7) : "Uncommitted";
    element.append(author);
    if (this.commit?.authorTime) {
      const date = document.createElement("span");
      date.className = "cm-gitBlame-date";
      date.textContent = DATE.format(this.commit.authorTime);
      element.append(date);
    }
    return element;
  }
}

const blameTheme = EditorView.theme({
  ".cm-gitBlame .cm-gutterElement": {
    width: "176px",
    padding: "0 0 0 12px",
    fontFamily: "var(--font-sans)",
    color: "var(--fg3)",
    cursor: "default",
  },
  // The caret line is lifted, so its metadata steps up a tier with it.
  ".cm-gitBlame .cm-gutterElement.cm-activeLineGutter": { color: "var(--fg2)" },
  ".cm-gitBlame-line": {
    display: "flex",
    gap: "8px",
    height: "100%",
    whiteSpace: "nowrap",
  },
  ".cm-gitBlame-author, .cm-gitBlame-uncommitted": {
    flex: "1 1 auto",
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-gitBlame-date": { flex: "none" },
});

/** A column before the line numbers naming the commit behind each run of
 *  lines, and the runs not committed yet. It stays empty until
 *  `setEditorBlame` supplies a file's blame. */
export function gitBlameGutter(): Extension {
  return [
    editorBlame,
    gutter({
      class: "cm-gitBlame",
      lineMarker(view, line) {
        const blame = view.state.field(editorBlame);
        const label = blameLineLabel(blame, view.state.doc, line.from);
        // An uncommitted line has no commit to hover; only its run's label shows.
        if (!label || (!label.sha && !label.labelled)) return null;
        return new BlameMarker(
          label.sha,
          label.sha ? blame.commits[label.sha] : undefined,
          label.labelled,
        );
      },
      lineMarkerChange: (update) =>
        update.startState.field(editorBlame) !== update.state.field(editorBlame),
    }),
    blameTheme,
  ];
}
