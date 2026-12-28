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

interface Blocks {
  draw: DrawNode;
  nodes: HtmlNode[];
  sources: string[];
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
    let offset = 0;
    if (last?.draw === draw) {
      const { nodes, sources } = last;
      const tail = lastBlock(nodes);
      while (kept < tail && html.startsWith(sources[kept], offset)) offset += sources[kept++].length;
      // Words between blocks have no end of their own: more may have followed.
      while (kept && nodes[kept - 1].nodeName === "#text") offset -= sources[--kept].length;
    }
    const nodes = last?.nodes.slice(0, kept) ?? [];
    const sources = last?.sources.slice(0, kept) ?? [];
    const drawn = last?.drawn.slice(0, kept) ?? [];
    const rest = html.slice(offset);
    for (const node of parseFragment(rest, { sourceCodeLocationInfo: true }).childNodes) {
      const place = node.sourceCodeLocation;
      nodes.push(node);
      // Never matches: a node without a place of its own is read again.
      sources.push(place ? rest.slice(place.startOffset, place.endOffset) : `\0`);
    }
    const growing = writing ? tailTable(nodes) : undefined;
    for (let index = kept; index < nodes.length; index++) drawn.push(draw(nodes[index], index, growing));
    last = live ? { draw, nodes, sources, drawn } : null;
    return drawn;
  };
}
