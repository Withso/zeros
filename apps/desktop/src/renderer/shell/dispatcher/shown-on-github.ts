// An issue's Markdown without what GitHub doesn't show its readers. An agent would
// read that too, and anyone can write an issue.
import { Lexer, Tokenizer, type Token, type Tokens } from "marked";

/** Characters without a look. Joiners stay, as emoji and some scripts need them. */
const UNSEEN = /[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E0FFF}]/gu;
export const withoutUnseen = (text: string) => text.replace(UNSEEN, "");
/** Comments, also one that never ends, and what a browser takes for one. */
const UNSEEN_HTML = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(?:[!?]|\/[^A-Za-z])[^>]*(?:>|$)/g;

const before = (source: string, unseen: RegExp) => {
  const at = source.search(unseen);
  return at > 0 ? source.slice(0, at + 1) : source;
};
/** marked reads on in some places where GitHub starts HTML: at a line with one of these. */
class GithubTokenizer extends Tokenizer {
  private static readonly html = /\n {0,3}<[?!]/;
  override paragraph(source: string) {
    const text = before(source, GithubTokenizer.html), token = super.paragraph(text);
    let raw = token?.raw ?? "";
    // A table that isn't one, as its rows don't fit, doesn't end a paragraph on GitHub.
    for (let more = token; more; raw += more ? "\n" + more.raw : "") {
      const rest = text.slice(raw.length + 1);
      more = !/^(?! {0,3}(?:[>#]|[*+-] |\d+[.)] |```|~~~)).*\S/.test(rest) ? undefined
        : this.rules.block.table?.test(rest) && !super.table(rest) ? super.paragraph(rest) : super.lheading(rest) as Tokens.Paragraph | undefined;
    }
    return !token || raw === token.raw ? token : { ...token, raw, text: raw, tokens: this.lexer.inline(raw) };
  }
  override lheading(source: string) { return super.lheading(before(source, GithubTokenizer.html)); }
  override table(source: string) { return super.table(before(source, GithubTokenizer.html)); }
  override def(source: string) { return super.def(before(source, GithubTokenizer.html)); }
  override blockquote(source: string) { return super.blockquote(before(source, GithubTokenizer.html)); }
  override list(source: string) { return super.list(before(source, /\n<[?!]/)); }
  // Bold and struck text hides nothing, and long runs of it take minutes.
  override emStrong() { return undefined; }
  override del() { return undefined; }
  override html(source: string) {
    const token = super.html(source);
    // It ends with its line.
    if (token && /^ {0,3}<[?!]/.test(token.raw) && !token.raw.endsWith("\n")) token.raw += /^[^\n]*\n*/.exec(source.slice(token.raw.length))![0];
    return token;
  }
}

interface Page {
  /** The labels of link addresses that a link uses. */
  used: Set<string>;
  /** A comment was opened and not closed yet: nothing behind it shows. */
  open: boolean;
}

const partsOf = (token: Token): Token[] => token.type === "list" ? (token as Tokens.List).items
  : token.type === "table" ? [(token as Tokens.Table).header, ...(token as Tokens.Table).rows].flat().flatMap(cell => cell.tokens)
    : (token as Tokens.Generic).tokens ?? [];

function labels(tokens: Token[], used: Set<string>): Set<string> {
  for (const token of tokens) {
    const label = token.type === "link" || token.type === "image" ? /\[((?:\\.|[^[\]\\])*)\](?:\[\])?$/.exec(token.raw)?.[1] : undefined;
    if (label) used.add(label.toLowerCase().replace(/\s+/g, " "));
    labels(partsOf(token), used);
  }
  return used;
}

function shownHtml(raw: string, page: Page): string {
  const end = page.open ? raw.indexOf("-->") : -3;
  page.open = end === -1;
  if (page.open) return "";
  return raw.slice(end + 3).replace(UNSEEN_HTML, unseen => {
    if (unseen.startsWith("<!--") && !/--!?>$/.test(unseen)) page.open = true;
    return "";
  });
}

const shownAll = (tokens: Token[], page: Page) => tokens.map(token => shown(token, page)).join("");
/** The token as it was written, or without what is hidden in it. */
function shown(token: Token, page: Page): string {
  if (token.type === "html") return shownHtml(token.raw, page);
  if (page.open) return "";
  if (token.type === "def") return !page.used.has(token.tag) ? "" : token.title ? `[${token.tag}]: <${token.href}>\n` : token.raw;
  // Only the language behind a fence means something, and none of it shows.
  if (token.type === "code") return token.raw.replace(/^( {0,3}(?:`{3,}|~{3,}))[ \t]*([\w+#.-]{0,30})[^\n]*/, "$1$2");
  // Always written again: GitHub drops the cells that a row has too many.
  if (token.type === "table") {
    const { header, rows } = token as Tokens.Table;
    const [head, ...body] = [header, ...rows].map(cells => `| ${cells.map(cell => shownAll(cell.tokens, page).replaceAll("|", "\\|")).join(" | ")} |`);
    return [head, `|${" --- |".repeat(header.length)}`, ...body].join("\n") + "\n\n";
  }
  const parts = partsOf(token), written = parts.map(part => part.raw).join(""), left = shownAll(parts, page);
  if (left === written) return token.raw;
  switch (token.type) {
    case "blockquote": return left.trimEnd().replace(/^/gm, "> ") + "\n\n";
    case "list_item": {
      const bullet = /^ *(?:[-*+]|\d+[.)]) */.exec(token.raw)?.[0] ?? "- ";
      return bullet + left.trimEnd().replace(/\n(?=[^\n])/g, "\n" + " ".repeat(bullet.length)) + "\n";
    }
    default: return token.raw.includes(written) ? token.raw.replace(written, () => left) : left;
  }
}

/** The text that GitHub shows for this Markdown, still as Markdown. */
export function shownOnGithub(text: string): string {
  const source = withoutUnseen(text).replace(/\r\n?/g, "\n");
  try {
    const tokens = Lexer.lex(source + "\n", { gfm: true, tokenizer: new GithubTokenizer() });
    return shownAll(tokens, { used: labels(tokens, new Set()), open: false }).trim();
  } catch {
    // Nested deeper than anybody writes.
    return "This text is nested too deep to read here. It is on GitHub.";
  }
}
