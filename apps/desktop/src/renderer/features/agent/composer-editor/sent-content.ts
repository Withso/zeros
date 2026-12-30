import { isHistoryTransaction } from "@tiptap/pm/history";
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

/** In their order, and as one where they touch: words that are typed on stay one range, however many letters they have. */
function joined(ranges: readonly Range[]): Range[] {
  const all: Range[] = [];
  for (const { from, to } of ranges.filter(range => range.from < range.to).sort((a, b) => a.from - b.from)) {
    const last = all.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else all.push({ from, to });
  }
  return all;
}

/** The box with its message still in it, as another box can go on with it. */
export interface SentState { doc: object; sent: object; since: readonly Range[] }

/**
 * What stood in the box as its message was taken from it, followed through everything that changes there until the message
 * is out. Then exactly that leaves the box, and what came since stays: letters, lines and files, wherever they went in.
 */
export class SentContent {
  /** What came since, where it stands now. */
  private since: Range[] = [];
  private doc: ProseMirrorNode;
  /** Where the last letter ended, and when it was typed. */
  private typed = { to: 0, at: 0 };
  /** The box before each change that wasn't only the next letter. Undo and redo go back to one of these. */
  private before: { doc: ProseMirrorNode; since: Range[] }[] = [];
  /** The box shows something that isn't the person's draft, such as a waiting message that is changed. The draft comes back after it. */
  away = false;

  constructor(private readonly sent: ProseMirrorNode) {
    this.doc = sent;
  }

  /** In `doc`, the box that was opened after that one. What that has around it is new, and where it shows something else, all of it. */
  static from({ doc: was, sent, since }: SentState, doc: ProseMirrorNode): SentContent {
    const { schema } = doc.type, content = new SentContent(schema.nodeFromJSON(sent));
    content.doc = schema.nodeFromJSON(was);
    content.since = content.around(doc, since);
    content.doc = doc;
    return content;
  }

  state(): SentState {
    return { doc: this.doc.toJSON(), sent: this.sent.toJSON(), since: this.since };
  }

  follow(transaction: Transaction): void {
    if (this.away || !transaction.docChanged) return;
    const { doc, mapping, time } = transaction, was = { doc: this.doc, since: this.since };
    let came: Range[] = [];
    for (const map of mapping.maps) {
      const mapped = (ranges: Range[]) => ranges.map(({ from, to }) => ({ from: map.map(from, 1), to: map.map(to, -1) })), added: Range[] = [];
      map.forEach((_from, _to, from, to) => { added.push({ from, to }); });
      came = joined([...mapped(came), ...added]);
      this.since = joined([...mapped(this.since), ...added]);
    }
    // History begins another step of undo after half a second, or elsewhere in the box.
    if (came[0]?.from !== this.typed.to || time - this.typed.at > 400) this.before.push(was);
    this.typed = { to: came[0]?.to ?? 0, at: time };
    // All that comes is new, except for what undo and redo bring back. Where that can be either, it is new.
    const again = came.length && isHistoryTransaction(transaction) ? this.before.filter(earlier => earlier.doc.eq(doc)) : [];
    if (again.length) this.since = joined(again.flatMap(({ since }) => since));
    // How the editor puts another document into the box.
    if (transaction.getMeta("preventUpdate")) this.since = this.around(doc, was.since);
    // Changed, and changed back. Where nothing of it was left, the same words are new ones.
    else if (doc.eq(this.sent) && this.stands(doc).length) this.since = [];
    this.doc = doc;
  }

  /** The parts of the sent message that are still in the box. */
  private stands(doc: ProseMirrorNode): Range[] {
    let end = 0;
    const gaps = this.since.map(({ from, to }) => { const gap = { from: end, to: from }; end = to; return gap; });
    return [...gaps, { from: end, to: doc.content.size }].filter(range => range.from < range.to && holds(doc, range));
  }

  /** What came since in a document that has the draft as its last or first lines: that, and what stands around it. Where it isn't there, all of it. */
  private around(doc: ProseMirrorNode, since: readonly Range[]): Range[] {
    const lines = this.doc.children, size = doc.content.size, more = doc.childCount - lines.length;
    const first = more < 0 ? undefined : [more, 0].find(at => lines.every((line, index) => line.eq(doc.child(at + index))));
    if (first === undefined) return [{ from: 0, to: size }];
    const start = doc.children.slice(0, first).reduce((sum, line) => sum + line.nodeSize, 0);
    return joined([{ from: 0, to: start }, ...since.map(({ from, to }) => ({ from: from + start, to: to + start })), { from: start + this.doc.content.size, to: size }]);
  }

  /** Takes it out of `tr`, which begins with the box as it is now. False: nothing came since. */
  leave(tr: Transform): boolean {
    const { size } = tr.doc.content, sent = this.stands(tr.doc);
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
