// An issue's Markdown without what GitHub doesn't show its readers. An agent would
// read that too, and anyone can write an issue.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Characters without a look. Joiners stay, as emoji and some scripts need them, and so do the flags of England, Scotland and Wales. */
const UNSEEN = /\u{1F3F4}[\u{E0061}-\u{E007A}]{5}\u{E007F}|[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E0FFF}]/gu;
export const withoutUnseen = (text: string) => text.replace(UNSEEN, found => found.startsWith("\u{1F3F4}") ? found : "");
/** Comments, also one that never ends, and what a browser takes for one. */
const UNSEEN_HTML = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(?:[!?]|\/[^A-Za-z])[^>]*(?:>|$)/g;
/** A text without any of these has nothing to hide. */
const CAN_HIDE = /<(?:[!?]|\/[^A-Za-z])|\]:|\||```|~~~/;
/** Bold text, struck text and mail addresses hide nothing, and long runs of them take seconds. */
const MARKDOWN = {
  extensions: [gfm(), { disable: { null: ["attention", "strikethrough"] } }],
  mdastExtensions: [gfmFromMarkdown().map(extension => ({ ...extension, transforms: [] }))],
};
/** The time to read a text grows with the square of these. What begins a comment counts twice. */
const COSTLY = /[|>\]\n]|<(?=[!?])|(?<=<)[!?]/g;
/** So many quotes and lists in each other, begun in one line. */
const DEEP = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+){100}/m;
/** All texts of an issue share this: two seconds or so, and far more than people write. */
export const roomToRead = () => ({ left: 6_000 ** 2 });

type Page = ReturnType<typeof fromMarkdown>;
type Node = Page | Page["children"][number];
/** What to leave out of a text, or to write in its place. */
type Edit = [from: number, to: number, instead?: string];

/** Where in the source each character of some HTML is. Quotes and lists stand before its lines. */
function placesOf(value: string, written: string, from: number): number[] {
  const rows = written.split("\n"), places: number[] = [];
  value.split("\n").forEach((line, at) => {
    const row = rows[at] ?? "", before = Math.max(0, row.length - line.length);
    for (let index = 0; index <= line.length; index++) places.push(from + before + index);
    from += row.length + 1;
  });
  return places;
}

/** For GitHub, `<!` in a text begins HTML only before a capital, so the parser gets something else there. */
const NO_HTML = "\uE000\uE001";

/** What makes the words of a link of `[^1]`, right before it. */
const LINKED = /^\(\s*(?:<[^>\n]*>|\S*)\s*(?:[)"'(]|$)/;

// A link made of a plain address has no position, and hides nothing.
const start = (node: Node) => node.position?.start.offset ?? -1, end = (node: Node) => node.position?.end.offset ?? -1;

function edits(source: string): Edit[] {
  const found: Edit[] = [], nodes: Node[] = [];
  const left: Node[] = [fromMarkdown(source.replace(/<!(?=[a-z])/g, NO_HTML), MARKDOWN)];
  for (let node = left.pop(); node; node = left.pop()) {
    nodes.push(node);
    if ("children" in node) for (const child of [...node.children].reverse()) left.push(child);
  }

  // Footnotes stand at the end of the page, wherever they are written. One shows only
  // through what refers to it, and only the first of its name, or the one inside it.
  const body: Node[] = [], notes: Node[] = [], used = new Set<string>(), shown = new Set<Node>();
  let noted = 0;
  nodes.forEach((node, at) => {
    if (node.type === "footnoteDefinition") noted = Math.max(noted, end(node));
    (start(node) < noted ? notes : body).push(node);
    if (node.type !== "footnoteReference" || LINKED.test(source.slice(end(node), end(node) + 1_000))) return;
    if (nodes[at + 1]?.type !== "linkReference" || start(nodes[at + 1]!) !== end(node)) used.add(node.identifier);
  });
  for (const node of [...notes].reverse().sort((a, b) => end(a) - end(b))) if (node.type === "footnoteDefinition" && used.delete(node.identifier)) shown.add(node);

  // Where a comment began that its HTML didn't end: all of the page is in it until some later HTML does.
  let open = -1, skipped = 0, inNote = false;
  for (const node of [...body, ...notes]) {
    const from = start(node), to = end(node), written = source.slice(from, to);
    if (node.type === "footnoteDefinition") {
      if (open >= 0) break;
      inNote = true;
    }
    if (from < skipped) continue;
    switch (node.type) {
      case "html": {
        const value = node.value.replaceAll(NO_HTML, "<!"), places = placesOf(value, written, from), closed = open < 0 ? 0 : value.indexOf("-->") + 3;
        // Behind other words, GitHub takes a comment that ends in `--->` for text, so it ends nothing.
        if (open >= 0 && (closed < 3 || /^<!--[^]+--->$/.test(value) && /[^\s>]/.test(source.slice(source.lastIndexOf("\n", from - 1) + 1, from)))) break;
        if (open >= 0) found.push([open, places[closed]!]);
        open = -1;
        for (const { 0: unseen, index } of value.slice(closed).matchAll(UNSEEN_HTML)) {
          if (unseen.startsWith("<!--") && !/--!?>$/.test(unseen)) open = places[closed + index]!;
          else found.push([places[closed + index]!, places[closed + index + unseen.length]!]);
        }
        break;
      }
      case "footnoteDefinition":
        if (!shown.has(node)) found.push([from, skipped = to]);
        break;
      // What stands behind a fence means its language.
      case "code": {
        const [fence, language] = /^(?:`{3,}|~{3,})[ \t]*([\w+#.-]{0,30})/.exec(written) ?? [];
        if (language !== undefined) found.push([from + fence!.length, from + /^.*/.exec(written)![0].length]);
        break;
      }
      case "table": for (const row of node.children.slice(1)) {
        const [first] = row.children.slice(node.children[0]!.children.length);
        if (first) found.push([start(first), end(row)]);
      }
    }
  }
  if (open >= 0) {
    if (!inNote) found.push([open, source.length]);
    // The footnotes are in that comment too, or may be.
    for (const node of notes) if (node.type === "footnoteDefinition") found.push([start(node), end(node)]);
  }

  // An address shows through links that show, and only the first of its name.
  const linked = new Set<string>();
  for (const node of nodes) if ((node.type === "linkReference" || node.type === "imageReference") && !linked.has(node.identifier)
    && !found.some(([from, to]) => from <= start(node) && start(node) < to)) linked.add(node.identifier);
  for (const node of nodes) if (node.type === "definition") {
    if (!linked.delete(node.identifier)) found.push([start(node), end(node)]);
    else if (node.title) found.push([start(node), end(node), `[${node.label}]: <${node.url}>`]);
  }
  return found.sort((a, b) => a[0] - b[0]);
}

/** The text that GitHub shows for this Markdown, still as Markdown. */
export function shownOnGithub(text: string, room = roomToRead()): string {
  const source = text.replace(/\r\n?/g, "\n");
  let shown = "", at = 0;
  if (CAN_HIDE.test(source)) try {
    const cost = (source.match(COSTLY)?.length ?? 0) ** 2;
    if (cost > room.left || DEEP.test(source.replace(/^[-* \t]+$/gm, ""))) throw new RangeError();
    room.left -= cost;
    for (const [from, to, instead = ""] of edits(source)) if (to > at) {
      shown += source.slice(at, Math.max(at, from)) + (from < at ? "" : instead);
      at = to;
    }
  } catch {
    return "This text is too complex to read here. It is on GitHub.";
  }
  return withoutUnseen(shown + source.slice(at)).replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}
