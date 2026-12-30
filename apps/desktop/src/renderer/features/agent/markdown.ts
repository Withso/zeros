// ──────────────────────────────────────────────────────────
// markdown — agent-text → safe HTML, streaming-friendly
// ──────────────────────────────────────────────────────────
//
// Parse markdown on every render. Memoization at the renderer level (TextMessage
// + MessageView memo) ensures finalized messages parse exactly
// once; only the actively-streaming message re-parses on each
// chunk. Cost stays flat regardless of transcript length.
//
// Safety: marked output is run through DOMPurify before it
// reaches dangerouslySetInnerHTML. Agent replies sometimes
// contain HTML (intentional or not); sanitisation strips
// `<script>` / event handlers / javascript: URLs, leaving
// only the markdown-derived structure.
//
// Open code blocks (the `\`\`\`` fence hasn't closed yet on a
// streaming chunk) are tolerated by marked — it renders the
// in-flight content as an open code block which resolves
// cleanly once the closing fence lands.
// ──────────────────────────────────────────────────────────

import { marked, Renderer, type MarkedOptions, type Token, type Tokens, type TokensList } from "marked";
import DOMPurify, { type Config } from "dompurify";
import { fileRefLocation, fileRefPath, type FileRefLocation } from "./markdown-file-path";
import { isLoopbackUrl } from "@/renderer/shell/workbench/tabs/localhost-url";
import { parseComputerLink } from "@zeros/protocol/computer-link";
import { parseLocalLink } from "@zeros/protocol/local-orchestration";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { fileMediaType } from "@zeros/protocol/file-media";
import { isFormulaToken, lexWithFormulas, mayHaveFormula, type Formula } from "./markdown-formulas";

// Re-exported so callers can keep importing it from the markdown barrel; the
// detection itself lives in markdown-file-path.ts (pure → unit-testable).
export { fileRefLocation, fileRefPath } from "./markdown-file-path";

// Configure marked once. GFM (tables, strikethrough, task lists)
// enabled because that's what most agent CLIs emit. `breaks: false` is
// CommonMark, as GitHub renders Markdown files; chat answers opt into
// `breaks` per call (SegmentOptions). Code blocks are verbatim either way.
marked.use({
  gfm: true,
  breaks: false,
  tokenizer: {
    // GFM's bare URL rule requires a letter or number after the scheme.
    url(src) {
      const match = /^https?:\/\/\[::1\][^\s<>"'`]*/i.exec(src);
      if (!match) return false;
      const raw = this.rules.inline._backpedal.exec(match[0])?.[0];
      if (!raw || !normalizeExternalHttpUrl(raw)) return false;
      return { type: "link", raw, href: raw, text: raw, tokens: [{ type: "text", raw, text: raw }] };
    },
  },
});

// A table carries its Markdown through the sanitizer in a title only this
// module can mark, so authored HTML never decides what a table copies.
const TABLE_SOURCE = crypto.getRandomValues(new Uint32Array(4)).join("-");
const TABLE_TAG = new RegExp(`<table(?: title="${TABLE_SOURCE}([^"]*)")?([^>]*)>`, "g");

class ProseRenderer extends Renderer {
  override link(token: Tokens.Link): string {
    const html = super.link(token);
    // marked encodes even the brackets delimiting an IPv6 host. Preserve
    // its escaping for the path, label, title and all other destinations.
    return /^https?:\/\/\[::1\]/i.test(token.href)
      ? html.replace(/^(<a href="https?:\/\/)%5B::1%5D/i, "$1[::1]")
      : html;
  }

  override table(token: Tokens.Table): string {
    const html = super.table(token);
    // The address of a reference link ([x][1]) is outside the table.
    let complete = true;
    marked.walkTokens([token], (inner) => {
      if ((inner.type === "link" || inner.type === "image") && inner.raw.endsWith("]")) complete = false;
    });
    const source = token.raw.trim().replace(/\n[ \t]+/g, "\n").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    return complete ? html.replace("<table>", () => `<table title="${TABLE_SOURCE}${source}">`) : html;
  }
}
marked.setOptions({ renderer: new ProseRenderer() });

// Hook DOMPurify to set safe link attributes — we want `target=_blank`
// + `rel=noopener noreferrer` on every <a>, and we want to keep the
// `target` attribute through sanitisation (DOMPurify strips it by
// default since `_blank` can be abused without `rel`). Configured
// once at module load.
// Keep validated Local links outside the DOM until attribute sanitization is
// complete. Raw data attributes must never impersonate renderer-owned links.
const sanitizedLocalLinks = new WeakMap<Node, string>();
const sanitizedWorkspaceImages = new WeakMap<Node, string>();
const chatFileOptions = { allowHome: true };
type ProseConfig = Config & { WORKSPACE_IMAGES: boolean };
// Unmounted transcript formatters can import this module in Node, where DOMPurify has no document.
DOMPurify.addHook?.("uponSanitizeElement", (node, _data, config) => {
  if (config.ALLOW_DATA_ATTR !== false || node.nodeName !== "INPUT") return;
  const input = node as HTMLInputElement;
  // GFM task lists are passive checkboxes. Prose cannot add active controls.
  if (input.type !== "checkbox" || !input.disabled) input.remove();
});
DOMPurify.addHook?.("uponSanitizeAttribute", (node, data, config) => {
  if (config.ALLOW_DATA_ATTR !== false) return;
  if (node.nodeName === "A" && data.attrName === "href" && (parseLocalLink(data.attrValue) || parseComputerLink(data.attrValue)))
    sanitizedLocalLinks.set(node, data.attrValue);
  if (node.nodeName === "IMG" && data.attrName === "src") {
    const source = data.attrValue;
    if (normalizeExternalHttpUrl(source) || /^data:image\//i.test(source)) return;
    data.keepAttr = false;
    if (!(config as ProseConfig).WORKSPACE_IMAGES) return;
    const reference = fileRefPath(source, true);
    if (reference && fileMediaType(reference)?.kind === "image") {
      sanitizedWorkspaceImages.set(node, reference);
    }
  }
});
DOMPurify.addHook?.("afterSanitizeAttributes", (node, _data, config) => {
  if (config.ALLOW_DATA_ATTR !== false) return;
  if (node.nodeName === "A") {
    const a = node as HTMLAnchorElement;
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
    const localLink = sanitizedLocalLinks.get(node);
    if (localLink) a.setAttribute("data-local-link", localLink);
    sanitizedLocalLinks.delete(node);
    if (isLoopbackUrl(a.getAttribute("href") ?? "")) a.setAttribute("data-local-preview", "");
  }
  if (node.nodeName === "IMG") {
    const reference = sanitizedWorkspaceImages.get(node);
    if (reference) node.setAttribute("data-workspace-image", reference);
    sanitizedWorkspaceImages.delete(node);
  }
});

/** Synchronous-parser resource guard. An agent that accidentally cats a binary
 *  or emits a huge code block as a single message can drag
 *  marked + DOMPurify into a multi-second sync chew that freezes the
 *  renderer. 1MB is well above any natural reply (Claude's
 *  context-window-fill emits ~200KB max) but small enough to keep
 *  parsing cheap. Anything larger is truncated with a marker; the
 *  user can click into the underlying tool call (Read/Bash card) for
 *  the full content. */
const MARKDOWN_MAX_INPUT_BYTES = 1_000_000;

/** Prose has no authority over application styling or named controls. Apply
 * this before adding our own table wrappers/file chips; authored Design HTML
 * uses its separate preview policy. */
function sanitizeProse(html: string, workspaceImages = false, images = true, extraTags = 0): string {
  // Bytes alone do not bound DOM construction: deeply nested raw HTML can
  // make the browser parser quadratic. Charge structural work before parsing.
  let tags = 0;
  let truncated = false;
  for (let index = 0; index < html.length; index++) {
    if (html[index] === "<" && ++tags > 2_048 + extraTags) {
      html = html.slice(0, index);
      truncated = true;
      break;
    }
  }
  const config: ProseConfig = {
    ALLOWED_TAGS: [
      "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote",
      "ul", "ol", "li", "dl", "dt", "dd", "pre", "code", "a", "img",
      "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
      "em", "strong", "b", "i", "s", "del", "sub", "sup", "kbd", "mark",
      "small", "abbr", "cite", "div", "span", "details", "summary", "input",
    ],
    ALLOWED_ATTR: ["href", "title", "src", "alt", "width", "height", "align", "start", "reversed", "checked", "disabled", "type", "open"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ADD_ATTR: ["target"],
    FORBID_TAGS: images ? [] : ["img"],
    WORKSPACE_IMAGES: workspaceImages,
  };
  return DOMPurify.sanitize(html, config) + (truncated ? "<p>[…content truncated; open the originating tool card for the full output]</p>" : "");
}

/** Render markdown text to sanitised HTML. Returns a string suitable
 *  for `dangerouslySetInnerHTML`. The empty / undefined text shortcut
 *  avoids paying the parse cost on placeholder renders. */
export function renderMarkdown(text: string, options?: { githubVideos?: boolean; workspaceImages?: boolean; images?: boolean; breaks?: boolean; headings?: boolean }): string {
  if (!text) return "";
  // Truncate pathologically long inputs before they hit marked. We
  // measure character length rather than UTF-8 bytes since the
  // pathological cases (large binary cat, raw logs) are
  // characterwise expensive in either dimension.
  let input = text;
  if (input.length > MARKDOWN_MAX_INPUT_BYTES) {
    input =
      input.slice(0, MARKDOWN_MAX_INPUT_BYTES) +
      "\n\n*[…content truncated; open the originating tool card for the full output]*";
  }
  // marked.parse can return Promise<string> when async extensions are
  // configured. We don't use any, but `async: false` makes the typing
  // explicit and avoids accidental misuse.
  const safe = options?.githubVideos
    ? renderGithubVideoMarkdown(input)
    : sanitizeProse(marked.parse(input, {
      async: false,
      breaks: options?.breaks ?? false,
      ...(options?.headings === false ? { renderer: headingAsStrongRenderer } : {}),
    }), options?.workspaceImages, options?.images);
  return markCallouts(wrapTablesInScroller(safe));
}

/** A card too small for a heading hierarchy keeps the heading's words as a
 *  bold paragraph. */
const headingAsStrongRenderer = new ProseRenderer();
headingAsStrongRenderer.heading = function ({ tokens }) {
  return `<p><strong>${this.parser.parseInline(tokens)}</strong></p>\n`;
};

const GITHUB_ATTACHMENT_URL = /^https:\/\/github\.com\/user-attachments\/assets\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function renderGithubVideoMarkdown(input: string): string {
  const renderer = new ProseRenderer();
  const renderParagraph = renderer.paragraph;
  const marker = crypto.randomUUID();
  // The paragraph token distinguishes bare URLs from authored links. Mark
  // just those links so sanitization still runs before adding any players.
  renderer.paragraph = function (token) {
    const url = token.raw.trim();
    return GITHUB_ATTACHMENT_URL.test(url)
      ? `<p><a href="${url}" title="${marker}">${url}</a></p>\n`
      : renderParagraph.call(this, token);
  };
  const content = document.createElement("template");
  content.innerHTML = sanitizeProse(marked.parse(input, { async: false, renderer }));
  for (const link of content.content.querySelectorAll<HTMLAnchorElement>(`a[title="${marker}"]`)) {
    const src = link.getAttribute("href");
    if (!src || !GITHUB_ATTACHMENT_URL.test(src)) continue;
    // Only a validated link in already-sanitized prose can become a player.
    const video = document.createElement("video");
    video.src = src;
    video.controls = true;
    video.preload = "none";
    video.className = "max-w-full";
    video.setAttribute("aria-label", "GitHub video attachment");
    link.hidden = true;
    link.removeAttribute("title");
    link.textContent = "Open attachment on GitHub";
    link.before(video);
  }
  return content.innerHTML;
}

/** Wrap each `<table>` in a `<div class="zeros-md-table-wrap">` so wide
 *  tables can scroll horizontally without breaking out of the chat
 *  column, AND narrow tables can fill the column via plain `width:
 *  100%` table CSS (see styles/global/runtime-content.css).
 *
 *  Why this exists:
 *
 *   The previous approach put `display: block; overflow-x: auto;
 *   width: 100%` directly on the `<table>`. `display: block` on a
 *   table breaks the inner cell-layout context — cells size to their
 *   content rather than distributing across the table's width — so
 *   3-column tables with short cell text rendered narrow with a big
 *   empty gutter on a wide conversation pane. Moving overflow + border
 *   chrome to the wrapper lets the table itself render with normal
 *   `display: table` semantics, so cells distribute evenly to fill
 *   the column.
 *
 *  Implementation notes:
 *
 *   - Runs on sanitized HTML, whose tags are balanced and normalized.
 *   - `data-table-source` is the table's Markdown, or empty when only the
 *     rendered table is at hand. Its `<` and `>` stay escaped: later passes
 *     scan this HTML for tags.
 *   - No-op if the rendered HTML contains no tables. */
function wrapTablesInScroller(html: string): string {
  if (!html.includes("<table")) return html;
  return html
    .replace(TABLE_TAG, (_tag, source: string = "", attributes: string) =>
      `<div class="zeros-md-table-wrap" data-table-source="${source.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}"><table${attributes}>`)
    .replace(/<\/table>/g, "</table></div>");
}

const CALLOUT_TITLES = { note: "Note", tip: "Tip", important: "Important", warning: "Warning", caution: "Caution" } as const;
// GitHub's alert syntax: the marker alone on a quote's first line.
const CALLOUT = /<blockquote>(\s*)<p>\[!(note|tip|important|warning|caution)\][ \t]*(<\/p>|<br>\n?|\n)/gi;

/** Run on sanitized HTML only: prose cannot carry `class` or data attributes,
 *  so only this renderer can mark a quote as a callout. */
function markCallouts(html: string): string {
  if (!html.includes("[!")) return html;
  return html.replace(CALLOUT, (_match, space: string, type: string, end: string) => {
    const kind = type.toLowerCase() as keyof typeof CALLOUT_TITLES;
    const title = `<p class="zeros-md-callout-title">${CALLOUT_TITLES[kind]}</p>`;
    return `<blockquote class="zeros-md-callout" data-callout="${kind}">${space}${title}${end === "</p>" ? "" : "<p>"}`;
  });
}

// ──────────────────────────────────────────────────────────
// Segmented rendering — agent-chat output
// ──────────────────────────────────────────────────────────
//
// The chat surface wants two things a single HTML string can't give:
//
//   1. Code FENCES rendered as React <MarkdownCodeBlock> — shiki
//      highlighting (the shared github-dark-default theme), a bordered
//      card, and a hover copy button — instead of an inert <pre>.
//   2. Inline file paths (`src/foo.ts`) turned into clickable chips that
//      open the file in workbench.
//
// renderMarkdownSegments splits the message at TOP-LEVEL code blocks. Each
// prose run is parsed + sanitised exactly like renderMarkdown (so every
// existing `.zeros-agent-md` style still holds), and each fence becomes a
// `{type:"code"}` segment the renderer mounts as a component. Code nested
// inside a list / blockquote is NOT a top-level token, so it stays inline in
// the prose HTML (styled <pre>) and its surrounding structure is preserved.
// The Files tab's `.md` preview renders the same segments but turns only links
// into file chips, resolved from the previewed file (`fileLink`);
// renderMarkdown (string) is left untouched for its other callers (plan-mode
// + subagent cards).

export type MarkdownSegment =
  | { type: "html"; html: string; formulas?: SegmentFormulas }
  /** `open`: its closing fence hasn't come. */
  | { type: "code"; lang: string; code: string; open?: true };

/** A segment's `html` shows its formulas as code. This is what it takes to
 *  draw them instead, once formula-drawing.ts is loaded (drawFormulas). */
interface SegmentFormulas {
  html: string;
  list: Formula[];
}

/** One active Local message owns this parser; completed/hidden messages drop it. */
/** Chat answers keep single line breaks (`breaks`), as chat apps and GitHub comments do: an agent's
 *  "1\n2\n3" is three lines, not "1 2 3". Markdown files keep CommonMark soft breaks. */
type SegmentOptions = { breaks?: boolean; formulas?: boolean };

export function createStreamingMarkdownRenderer({ breaks = false, formulas = false }: SegmentOptions = {}): (text: string) => MarkdownSegment[] {
  let previousInput = "";
  let previousSegments: MarkdownSegment[] = [];
  let prefixChars = 0;
  let prefix: MarkdownSegment[] = [];
  return (text) => {
    const input = markdownSegmentInput(text);
    if (input === previousInput) return previousSegments;
    if (!input.startsWith(previousInput) || input.includes("\r")) {
      prefixChars = 0;
      prefix = [];
    }
    const tokens = lexSegments(input.slice(prefixChars), breaks, formulas, true);
    // A top-level, closed fence followed by a newline cannot be extended by
    // later prose. Reference links are different: a later definition can alter
    // earlier prose, so any bracket-bearing prose keeps that suffix reparsable.
    // Definitions do not have raw tokens; never use raw offsets past one.
    let safe = !input.includes("\r") && Object.keys(tokens.links).length === 0;
    let consumed = 0, stableEnd = 0, stableChars = 0;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      consumed += token.raw.length;
      if (token.type !== "code" && token.type !== "formula" && token.raw.includes("[")) safe = false;
      if (safe && token.type === "code" &&
          input[prefixChars + consumed] === "\n" && closedFence(token.raw)) {
        stableEnd = index + 1;
        stableChars = consumed;
      }
    }
    const slice = (start: number, end?: number): TokensList => {
      const part = tokens.slice(start, end) as TokensList;
      part.links = tokens.links;
      return part;
    };
    if (stableEnd) {
      prefix = [...prefix, ...renderMarkdownTokenSegments(slice(0, stableEnd))];
      prefixChars += stableChars;
    }
    const tail = renderMarkdownTokenSegments(stableEnd ? slice(stableEnd) : tokens);
    previousInput = input;
    previousSegments = prefix.length ? [...prefix, ...tail] : tail;
    return previousSegments;
  };
}

function closedFence(raw: string): boolean {
  const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(raw);
  if (!opening) return false;
  const fence = opening[1];
  return new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*\\n?$`).test(raw);
}

function markdownSegmentInput(text: string): string {
  return text.length > MARKDOWN_MAX_INPUT_BYTES
    ? text.slice(0, MARKDOWN_MAX_INPUT_BYTES) +
      "\n\n*[…content truncated; open the originating tool card for the full output]*"
    : text;
}

/** The file a link's href opens, or null to keep the link. */
type FileLink = (href: string) => string | null;

/** `fileLink` replaces the chat's references: only links whose href it
 *  resolves become file chips, and inline code stays code. */
export function renderMarkdownSegments(
  text: string,
  { fileLink, breaks = false, formulas = false, live = false }: { fileLink?: FileLink; live?: boolean } & SegmentOptions = {},
): MarkdownSegment[] {
  if (!text) return [];
  return renderMarkdownTokenSegments(lexSegments(markdownSegmentInput(text), breaks, formulas, live), fileLink);
}

/** The code blocks among the segments, without rendering any of the text. */
export function codeBlocks(text: string): { lang: string; code: string }[] {
  return marked.lexer(markdownSegmentInput(text)).flatMap((token) => token.type === "code" ? [codeSegment(token)] : []);
}

function codeSegment(token: Token) {
  const { lang, text } = token as Tokens.Code;
  return { type: "code" as const, lang: typeof lang === "string" ? lang.trim() : "", code: text ?? "" };
}

function lexSegments(input: string, breaks: boolean, formulas: boolean, live: boolean): TokensList {
  const options = { ...marked.defaults, breaks };
  return formulas && mayHaveFormula(input) ? lexWithFormulas(input, options, live) : marked.lexer(input, options);
}

function renderMarkdownTokenSegments(tokens: TokensList, fileLink?: FileLink): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  let prose: Token[] = [];
  const flushProse = () => {
    if (prose.length === 0) return;
    // Reference-style links ([x][1]) resolve against the lexer's link table at
    // parse time; the table lives on the full token array, so copy it onto the
    // slice or those links would render as literal text.
    const slice = prose as unknown as TokensList;
    slice.links = tokens.links;
    const formulas: Formula[] = [];
    const parsed = marked.parser(slice, { ...marked.defaults, extensions: formulaSlots(formulas) });
    const html = linkifyFilePaths(
      markCallouts(wrapTablesInScroller(sanitizeProse(parsed, !fileLink, true, formulas.length * 2))), fileLink);
    segments.push(formulas.length
      ? { type: "html", html: fillFormulaSlots(html, formulas), formulas: { html, list: formulas } }
      : { type: "html", html });
    prose = [];
  };
  for (const tok of tokens) {
    if (tok.type === "code") {
      flushProse();
      segments.push({
        ...codeSegment(tok),
        ...(tok.codeBlockStyle === "indented" || closedFence(tok.raw) ? {} : { open: true as const }),
      });
    } else {
      prose.push(tok);
    }
  }
  flushProse();
  return segments;
}

// A formula crosses sanitization as an empty element naming its place in the
// segment's list, and its markup goes in afterwards. That is safe because the
// slot can only be found again as an element: in attributes and text the
// serializer escapes the quotes and "<" it starts with. What goes in is
// escaped source, or MathML that drawFormula sanitized by itself.
const FORMULA_SLOT = crypto.getRandomValues(new Uint32Array(4)).join("-");
const FORMULA_SLOTS = new RegExp(`<code title="${FORMULA_SLOT}:(\\d+)"></code>`, "g");
/** A segment draws this many formulas, of this many characters altogether. More
 * of them are ordinary code, and longer ones stay as code. */
const MAX_FORMULAS = 500;
const MAX_DRAWN_CHARS = 32_768;
/** formula-drawing.ts's drawFormula: null when it can't be drawn. */
type DrawFormula = (tex: string, display: boolean) => string | null;

function formulaSlots(formulas: Formula[]): MarkedOptions["extensions"] {
  const slot = (token: Formula) => formulas.length < MAX_FORMULAS
    ? `<code title="${FORMULA_SLOT}:${formulas.push(token) - 1}"></code>` : `<code>${escapeHtml(token.source)}</code>`;
  return {
    childTokens: {},
    renderers: {
      formula: (token) => !isFormulaToken(token) ? "" : token.block ? `<p>${slot(token)}</p>\n` : slot(token),
    },
  };
}

function fillFormulaSlots(html: string, formulas: readonly Formula[], draw?: DrawFormula): string {
  let chars = 0;
  return html.replace(FORMULA_SLOTS, (_slot, index: string) => {
    const { source, tex, display, open } = formulas[Number(index)];
    const drawing = !draw || open || (chars += tex.length) > MAX_DRAWN_CHARS ? null : draw(tex, display);
    const tag = drawing ? "span" : "code";
    // `data-formula` is what Copy and Add to chat take instead of the drawing.
    // Find leaves formulas out: a drawing doesn't hold the text it came from.
    return `<${tag} class="zeros-md-formula${display ? " zeros-md-formula-display" : ""}" data-formula="${escapeHtml(source)}" data-find-skip>` +
      `${drawing ?? escapeHtml(source)}</${tag}>`;
  });
}

/** The segments with their formulas drawn; the others stay the same objects. */
export function drawFormulas(segments: MarkdownSegment[], draw: DrawFormula): MarkdownSegment[] {
  return segments.map((segment) => segment.type === "html" && segment.formulas
    ? { ...segment, html: fillFormulaSlots(segment.formulas.html, segment.formulas.list, draw) } : segment);
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Rewrite file references into clickable chips so a path looks identical
 *  whether the agent wrote it as inline code or as a markdown link — and a file
 *  link never renders as a bare `--accent-text` blue `<a>`. Two passes:
 *
 *   1. `[name](path)` links whose href is a workspace file → chip (the original
 *      `<a>` is dropped). External / non-file links retain their anchors. Runs before DOMPurify's hook adds target=_blank.
 *   2. Inline `<code>` spans that ARE a file path → chip. Only inline code is
 *      matched: block code is `<pre><code class="language-…">` (has a class, so
 *      the no-attribute match skips it) or `<pre><code>` (skipped by the
 *      protected preformatted section).
 *
 *  With `fileLink`, only pass 1 runs, and it decides which hrefs are files.
 *
 *  `data-file-path` drives the renderer's click handler; DOMPurify keeps the
 *  class / data-* / role / tabindex by default. */
function linkifyFilePaths(html: string, fileLink?: FileLink): string {
  // Work on sanitized, normalized HTML. Each section is visited once; a
  // missing closer ends the scan instead of retrying every later opener.
  const tags = /<(a|pre|code)\b[^>]*>/g;
  const chunks: string[] = [];
  let offset = 0;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    const tag = match[1];
    const end = html.indexOf(`</${tag}>`, tags.lastIndex);
    if (end < 0) break;
    const next = end + tag.length + 3;
    const inner = html.slice(tags.lastIndex, end);
    let replacement: string | null = null;
    if (tag === "a") {
      const href = /\shref="([^"]*)"/.exec(match[0])?.[1];
      const target = href === undefined ? null : decodeLinkText(href);
      const file = target === null ? null : fileLink ? fileLink(target) : fileRefPath(target, true, chatFileOptions);
      if (file && target !== null) replacement = fileChip(file, inner, fileRefLocation(target));
    } else if (!fileLink && tag === "code" && match[0] === "<code>" && !inner.includes("<")) {
      const text = decodeLinkText(inner);
      const file = fileRefPath(text, false, chatFileOptions);
      if (file) replacement = fileChip(file, inner, fileRefLocation(text));
    }
    chunks.push(html.slice(offset, match.index), replacement ?? html.slice(match.index, next));
    offset = next;
    tags.lastIndex = next;
  }
  chunks.push(html.slice(offset));
  return chunks.join("");
}

function decodeLinkText(value: string): string {
  if (!value.includes("&")) return value;
  const element = document.createElement("textarea");
  element.innerHTML = value;
  return element.value;
}

function fileChip(path: string, inner: string, location?: FileRefLocation): string {
  const escaped = path.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const at = location
    ? ` data-file-line="${location.line}"${location.column ? ` data-file-column="${location.column}"` : ""}`
    : "";
  return `<code class="zeros-md-filepath" data-file-path="${escaped}"${at} title="${escaped}" role="link" tabindex="0">${inner.replace(/^<code>([\s\S]*)<\/code>$/, "$1")}</code>`;
}
