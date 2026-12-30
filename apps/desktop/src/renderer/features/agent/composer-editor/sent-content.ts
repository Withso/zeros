import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";

interface Range { from: number; to: number }

function isBlank(node: ProseMirrorNode): boolean {
  let blank = true;
  node.descendants(child => { if (child.isInline && child.text?.trim() !== "") blank = false; });
  return blank;
}

/** The empty lines and spaces before the first word, which only set it apart from what was sent. */
function trimStart(tr: Transform): void {
  while (tr.doc.childCount > 1 && isBlank(tr.doc.firstChild!)) tr.delete(0, tr.doc.firstChild!.nodeSize);
  const first = tr.doc.firstChild?.firstChild;
  if (first?.isText) tr.delete(1, 1 + first.text!.length - first.text!.trimStart().length);
}

/**
 * What stood in the box as its message was taken from it, followed through everything that changes there until the message
 * is out. Then exactly that leaves the box, and what came since stays: letters, lines and files, wherever they went in.
 */
export class SentContent {
  /** What came since, where it stands now. */
  private since: Range[] = [];
  private doc: ProseMirrorNode;
  /** The box shows something else, such as a waiting message that is changed, and the person's draft comes back after it. */
  away = false;

  constructor(private readonly sent: ProseMirrorNode) { this.doc = sent; }

  follow(transaction: Transaction): void {
    if (this.away) return;
    // How the editor puts another document into the box. Nobody typed that.
    if (transaction.docChanged && transaction.getMeta("preventUpdate")) { this.away = true; return; }
    transaction.mapping.maps.forEach(map => {
      const came: Range[] = [];
      map.forEach((_from, _to, from, to) => came.push({ from, to }));
      this.since = [...this.since.map(({ from, to }) => ({ from: map.map(from, 1), to: map.map(to, -1) })), ...came].filter(({ from, to }) => from < to);
    });
    this.doc = transaction.doc;
    // Taken back, such as with undo.
    if (this.doc.eq(this.sent)) this.since = [];
  }

  /** `draft`: what the box shows again, as it stood there before. `now`: the same in the box. */
  back(draft: ProseMirrorNode | undefined, now: ProseMirrorNode): boolean {
    if (!this.away || draft !== this.doc) return false;
    this.away = false;
    this.doc = now;
    return true;
  }

  /** Takes it out of `tr`, which begins with the box as it is now. False: nothing came since. */
  leave(tr: Transform): boolean {
    let end = tr.doc.content.size;
    for (const { from, to } of [...this.since].sort((a, b) => b.to - a.to)) {
      if (to < end) this.cut(tr, to, end);
      end = Math.min(end, from);
    }
    this.cut(tr, 0, end);
    trimStart(tr);
    return !isBlank(tr.doc);
  }

  /** The person's draft without it. Null: nothing came since. */
  left(): ProseMirrorNode | null {
    const tr = new Transform(this.doc);
    return this.leave(tr) ? tr.doc : null;
  }

  /** Between two places. A line that had only this goes too, and words that weren't one don't become one. */
  private cut(tr: Transform, from: number, to: number): void {
    if (from >= to) return;
    tr.delete(from, to);
    const $at = tr.doc.resolve(from), before = $at.nodeBefore, after = $at.nodeAfter;
    if (!$at.parent.childCount && tr.doc.childCount > 1) tr.delete($at.before(), $at.after());
    else if (before?.isText && after?.isText && /\S$/.test(before.text!) && /^\S/.test(after.text!)) tr.insert(from, tr.doc.type.schema.text(" "));
  }
}
