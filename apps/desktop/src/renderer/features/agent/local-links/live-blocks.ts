import type { ReactNode } from "react";
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";

export type HtmlNode = DefaultTreeAdapterMap["childNode"];
/** Draws one node. `growing` is the table more rows may still come to. */
export type DrawNode = (node: HtmlNode, key: number, growing?: HtmlNode) => ReactNode;

/** The last block with something in it, or -1. */
function lastBlock(nodes: readonly HtmlNode[]): number {
  let index = nodes.length - 1;
  for (let node = nodes[index]; node && "value" in node && !node.value.trim(); node = nodes[index]) index--;
  return index;
}

export const tableSource = (node: HtmlNode) =>
  "attrs" in node ? node.attrs.find((attr) => attr.name === "data-table-source")?.value : undefined;

/** The table a text ends in: the only one that can still be growing. */
export function tailTable(nodes: readonly HtmlNode[]): HtmlNode | undefined {
  const last = nodes[lastBlock(nodes)];
  if (!last || !("tagName" in last)) return undefined;
  return tableSource(last) === undefined ? tailTable(last.childNodes) : last;
}

/** What an answer looked like at its last update. Of a finished block only
 * where it ends and what was drawn: its parsed nodes hold on to the whole
 * parse, and a piece cut from a text holds on to that text, and there is one
 * of each for every update. */
interface Blocks {
  draw: DrawNode;
  html: string;
  /** Where each block ends in `html`; NaN when it has no place of its own. */
  ends: number[];
  /** The words between blocks. */
  loose: boolean[];
  /** The last block with something in it. */
  tail: number;
  drawn: ReactNode[];
}

/** The blocks of an answer that is still written, so that what is finished
 * stays on the page while the rest arrives. A block is the same when its
 * sanitized HTML is the same at the same place: it is then neither read nor
 * drawn again. From the first other one on, and always for the last, which may
 * grow, React compares what is drawn with what was drawn before. The page is
 * never asked: the fade-in, find and a drag leave marks of their own there. */
export function createLiveBlocks() {
  let last: Blocks | null = null;
  return (html: string, draw: DrawNode, { live, writing }: { live: boolean; writing: boolean }): ReactNode[] => {
    let kept = 0;
    if (last?.draw === draw) {
      const { ends, loose, tail } = last;
      const same = (index: number) => {
        const from = index ? ends[index - 1] : 0;
        return html.startsWith(last!.html.slice(from, ends[index]), from);
      };
      while (kept < tail && !Number.isNaN(ends[kept]) && same(kept)) kept++;
      // Words between blocks have no end of their own: more may have followed.
      while (kept && loose[kept - 1]) kept--;
    }
    const ends = last?.ends.slice(0, kept) ?? [];
    const loose = last?.loose.slice(0, kept) ?? [];
    const drawn = last?.drawn.slice(0, kept) ?? [];
    const offset = kept ? ends[kept - 1] : 0;
    const nodes = parseFragment(html.slice(offset), { sourceCodeLocationInfo: true }).childNodes;
    const growing = writing ? tailTable(nodes) : undefined;
    for (const node of nodes) {
      drawn.push(draw(node, drawn.length, growing));
      ends.push(node.sourceCodeLocation ? offset + node.sourceCodeLocation.endOffset : NaN);
      loose.push(node.nodeName === "#text");
    }
    last = live ? { draw, html, ends, loose, tail: kept + lastBlock(nodes), drawn } : null;
    return drawn;
  };
}
