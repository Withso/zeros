// An issue's Markdown without what GitHub doesn't show its readers. An agent would
// read that too, and anyone can write an issue.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Characters without a look. Joiners stay, as emoji and some scripts need them. */
const UNSEEN = /[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E0FFF}]/gu;
export const withoutUnseen = (text: string) => text.replace(UNSEEN, "");
/** Comments, also one that never ends, and what a browser takes for one. */
const UNSEEN_HTML = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(?:[!?]|\/[^A-Za-z])[^>]*(?:>|$)/g;
/** A text without any of these has nothing to hide. */
const CAN_HIDE = /<(?:[!?]|\/[^A-Za-z])|\]:|\||```|~~~/;
/** Bold and struck text hides nothing, and long runs of it take seconds. */
const MARKDOWN = { extensions: [gfm(), { disable: { null: ["attention", "strikethrough"] } }], mdastExtensions: [gfmFromMarkdown()] };
const COSTLY = /[|>[]/g;
/** So many quotes and lists in each other, begun in one line. */
const DEEP = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+){100}/m;
/** The time to read a text grows with the square of these. All texts of an issue share it: far more than people write. */
export const roomToRead = () => ({ left: 12_000 });

type Page = ReturnType<typeof fromMarkdown>;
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

function edits(source: string): Edit[] {
  const left: (Page | Page["children"][number])[] = [fromMarkdown(source.replace(/<!(?=[a-z])/g, NO_HTML), MARKDOWN)], nodes: typeof left = [];
  for (let node = left.pop(); node; node = left.pop()) {
    nodes.push(node);
    if ("children" in node) for (const child of [...node.children].reverse()) left.push(child);
  }
  const used = new Set(nodes.map(node => node.type === "footnoteReference" ? `footnoteDefinition ${node.identifier}`
    : node.type === "linkReference" || node.type === "imageReference" ? `definition ${node.identifier}` : ""));
  const found: Edit[] = [];
  // Where a comment began that its HTML didn't end: all of the page is in it until some later HTML does.
  let open = -1, skipped = 0;
  for (const node of nodes) {
    // A link made of a plain address has no position, and hides nothing.
    const from = node.position?.start.offset ?? -1, to = node.position?.end.offset ?? -1, written = source.slice(from, to);
    if (from < skipped) continue;
    switch (node.type) {
      case "html": {
        const value = node.value.replaceAll(NO_HTML, "<!"), places = placesOf(value, written, from), end = open < 0 ? 0 : value.indexOf("-->") + 3;
        if (open >= 0 && end < 3) break;
        if (open >= 0) found.push([open, places[end]!]);
        open = -1;
        for (const { 0: unseen, index } of value.slice(end).matchAll(UNSEEN_HTML)) {
          if (unseen.startsWith("<!--") && !/--!?>$/.test(unseen)) open = places[end + index]!;
          else found.push([places[end + index]!, places[end + index + unseen.length]!]);
        }
        break;
      }
      // An address or a footnote shows only through what refers to it, and only the first of its name.
      case "definition": case "footnoteDefinition":
        if (!used.delete(`${node.type} ${node.identifier}`)) found.push([from, skipped = to]);
        else if (node.type === "definition" && node.title) found.push([from, to, `[${node.label}]: <${node.url}>`]);
        break;
      // What stands behind a fence means its language.
      case "code": {
        const [fence, language] = /^(?:`{3,}|~{3,})[ \t]*([\w+#.-]{0,30})/.exec(written) ?? [];
        if (language !== undefined) found.push([from + fence!.length, from + /^.*/.exec(written)![0].length]);
        break;
      }
      case "table": for (const { children: cells, position } of node.children.slice(1)) {
        const [first] = cells.slice(node.children[0]!.children.length);
        if (first) found.push([first.position!.start.offset!, position!.end.offset!]);
      }
    }
  }
  if (open >= 0) found.push([open, source.length]);
  return found.sort((a, b) => a[0] - b[0]);
}

/** The text that GitHub shows for this Markdown, still as Markdown. */
export function shownOnGithub(text: string, room = roomToRead()): string {
  const source = text.replace(/\r\n?/g, "\n");
  let shown = "", at = 0;
  if (CAN_HIDE.test(source)) try {
    room.left -= source.match(COSTLY)?.length ?? 0;
    if (room.left < 0 || DEEP.test(source.replace(/^[-* \t]+$/gm, ""))) throw new RangeError();
    for (const [from, to, instead = ""] of edits(source)) if (to > at) {
      shown += source.slice(at, Math.max(at, from)) + (from < at ? "" : instead);
      at = to;
    }
  } catch {
    return "This text is too complex to read here. It is on GitHub.";
  }
  return withoutUnseen(shown + source.slice(at)).replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}
