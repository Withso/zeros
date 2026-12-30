import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";

interface Range { from: number; to: number }

function isBlank(node: ProseMirrorNode): boolean {
  let blank = true;
  node.descendants(child => { if (child.isInline && child.text?.trim() !== "") blank = false; });
  return blank;
}

/** Whether words or files stand between two places, and not only where lines begin and end. */
function holds(node: ProseMirrorNode, { from, to }: Range): boolean {
  let found = false;
  node.nodesBetween(from, to, child => { found ||= child.isInline; });
  return found;
}

/**
 * What stood in the box as its message was taken from it, followed through everything that changes there until the message
 * is out. Then exactly that leaves the box, and what came since stays: letters, lines and files, wherever they went in.
 */
export class SentContent {
  /** What came since, where it stands now. */
  private since: Range[] = [];
  private doc: ProseMirrorNode;
  /** The box as it was after each change, for when that comes back, such as with undo and redo. */
  private seen: { doc: ProseMirrorNode; since: Range[] }[];
  /** The box shows something that isn't the person's draft, such as a waiting message that is changed. The draft comes back after it. */
  away = false;

  constructor(sent: ProseMirrorNode) {
    this.doc = sent;
    this.seen = [{ doc: sent, since: [] }];
  }

  follow(transaction: Transaction): void {
    if (this.away || !transaction.docChanged) return;
    const { doc, mapping } = transaction, before = [...this.seen].reverse().find(was => was.doc.eq(doc));
    // How the editor puts another document into the box.
    if (transaction.getMeta("preventUpdate")) this.since = this.around(doc);
    else if (before) this.since = before.since;
    else mapping.maps.forEach(map => {
      const came: Range[] = [];
      map.forEach((_from, _to, from, to) => came.push({ from, to }));
      this.since = [...this.since.map(({ from, to }) => ({ from: map.map(from, 1), to: map.map(to, -1) })), ...came].filter(({ from, to }) => from < to);
    });
    this.doc = doc;
    this.seen.push({ doc, since: this.since });
  }

  /** What came since in a document that has the draft as its last or first lines: that, and what stands around it. Where it isn't there, all of it. */
  private around(doc: ProseMirrorNode): Range[] {
    const lines = this.doc.children, size = doc.content.size, more = doc.childCount - lines.length;
    const first = more < 0 ? undefined : [more, 0].find(at => lines.every((line, index) => line.eq(doc.child(at + index))));
    if (first === undefined) return [{ from: 0, to: size }];
    const start = doc.children.slice(0, first).reduce((sum, line) => sum + line.nodeSize, 0);
    return [{ from: 0, to: start }, ...this.since.map(({ from, to }) => ({ from: from + start, to: to + start })), { from: start + this.doc.content.size, to: size }].filter(({ from, to }) => from < to);
  }

  /** Takes it out of `tr`, which begins with the box as it is now. False: nothing came since. */
  leave(tr: Transform): boolean {
    const { doc } = tr, { size } = doc.content, gone: Range[] = [];
    let end = 0;
    for (const { from, to } of [...this.since].sort((a, b) => a.from - b.from)) {
      gone.push({ from: end, to: from });
      end = Math.max(end, to);
    }
    const sent = [...gone, { from: end, to: size }].filter(range => range.from < range.to && holds(doc, range));
    for (const { from, to } of [...sent].reverse()) this.cut(tr, from, to);
    // Empty lines that only set the rest apart from it.
    if (sent[0]?.from === 0) while (tr.doc.childCount > 1 && isBlank(tr.doc.firstChild!)) tr.delete(0, tr.doc.firstChild!.nodeSize);
    if (sent.at(-1)?.to === size) while (tr.doc.childCount > 1 && isBlank(tr.doc.lastChild!)) tr.delete(tr.doc.content.size - tr.doc.lastChild!.nodeSize, tr.doc.content.size);
    return !isBlank(tr.doc);
  }

  /** The person's draft without it. Null: nothing came since. */
  left(): ProseMirrorNode | null {
    const tr = new Transform(this.doc);
    return this.leave(tr) ? tr.doc : null;
  }

  /** Between two places. A line that had only this goes too, as do the spaces between it and the rest of one, and words that weren't one don't become one. */
  private cut(tr: Transform, from: number, to: number): void {
    const $from = tr.doc.resolve(from), rest = tr.doc.resolve(to).nodeAfter;
    const spaces = rest?.isText && !($from.depth && $from.parentOffset) ? rest.text!.length - rest.text!.trimStart().length : 0;
    tr.delete(from, to + spaces);
    const $at = tr.doc.resolve(from), before = $at.nodeBefore, after = $at.nodeAfter;
    if (!$at.parent.childCount && tr.doc.childCount > 1) tr.delete($at.before(), $at.after());
    else if (before?.isText && after?.isText && /\S$/.test(before.text!) && /^\S/.test(after.text!)) tr.insert(from, tr.doc.type.schema.text(" "));
  }
}
