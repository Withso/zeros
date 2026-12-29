import { Component, type ReactNode, type RefObject } from "react";

interface End { node: Node; offset: number; /** The letters of the answer before it; null outside the answer. */ at: number | null }
interface Selected { anchor: End; focus: End; /** False when it was drawn upwards. */ down: boolean; words: string }

function textBetween(root: Node, from: End | null, to: End): string {
  const range = root.ownerDocument!.createRange();
  if (from) range.setStart(from.node, from.offset);
  else range.setStart(root, 0);
  range.setEnd(to.node, to.offset);
  return range.toString();
}

function readSelection(root: HTMLElement | null): Selected | null {
  const selection = root?.ownerDocument.getSelection();
  if (!root || !selection?.anchorNode || !selection.focusNode || selection.isCollapsed) return null;
  const inside = [selection.anchorNode, selection.focusNode].map((node) => root.contains(node));
  if (!inside[0] && !inside[1]) return null;
  const end = (node: Node, offset: number, within: boolean): End =>
    ({ node, offset, at: within ? textBetween(root, null, { node, offset, at: null }).length : null });
  const range = selection.getRangeAt(0);
  return {
    anchor: end(selection.anchorNode, selection.anchorOffset, inside[0]),
    focus: end(selection.focusNode, selection.focusOffset, inside[1]),
    down: range.startContainer === selection.anchorNode && range.startOffset === selection.anchorOffset,
    words: range.toString(),
  };
}

/** The place after `at` letters: before the next one, or after the last one. */
function placeOf(root: HTMLElement, at: number, first: boolean): End | null {
  const texts = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let before = 0, node = texts.nextNode() as Text | null; node; before += node.length, node = texts.nextNode() as Text | null)
    if (first ? at < before + node.length : at <= before + node.length) return { node, offset: at - before, at };
  return null;
}

function restoreSelection(root: HTMLElement | null, { anchor, focus, down, words }: Selected): void {
  const selection = root?.ownerDocument.getSelection();
  if (!root || !selection) return;
  const stays = (end: End, node: Node | null, offset: number) => end.node === node && end.offset === offset;
  const keeps = [stays(anchor, selection.anchorNode, selection.anchorOffset), stays(focus, selection.focusNode, selection.focusOffset)];
  if (keeps[0] && keeps[1]) return;
  const from = keeps[0] || anchor.at === null ? anchor : placeOf(root, anchor.at, down);
  const to = keeps[1] || focus.at === null ? focus : placeOf(root, focus.at, !down);
  if (!from?.node.isConnected || !to?.node.isConnected) return;
  // Words that were corrected are not the ones the person selected.
  if (textBetween(root, down ? from : to, down ? to : from) !== words) return;
  selection.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
}

/** Keeps what is selected in an answer that is still written. The text that
 * grows is written anew at each update, and the browser then drops a selection
 * in it, so it is put back on the same words before anything is drawn. Around
 * the message's content, because only there both sides of an update are seen. */
export class KeepSelection extends Component<{ within: RefObject<HTMLElement>; live: boolean; children: ReactNode }> {
  override getSnapshotBeforeUpdate(previous: { live: boolean }): Selected | null {
    return previous.live ? readSelection(this.props.within.current) : null;
  }
  override componentDidUpdate(_props: unknown, _state: unknown, selected: Selected | null): void {
    if (selected) restoreSelection(this.props.within.current, selected);
  }
  override render(): ReactNode {
    return this.props.children;
  }
}
