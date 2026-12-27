// Finds the formulas in an answer before Markdown reads their backslashes,
// underscores and line breaks as its own syntax. Agent text is untrusted, so
// every scan here is one pass over the text; formula-drawing.ts draws them.

import { Hooks, Lexer, type MarkedOptions, type Token, type TokensList } from "marked";

export interface Formula {
  /** The formula as the agent wrote it, delimiters included. */
  source: string;
  tex: string;
  display: boolean;
  /** Still being written: shown as code until its closing delimiter arrives. */
  open: boolean;
}

interface FormulaSpan extends Formula {
  start: number;
  end: number;
}

export interface FormulaToken extends Formula {
  type: "formula";
  raw: string;
  block: boolean;
}

export const isFormulaToken = (token: Token): token is Token & FormulaToken => token.type === "formula";

type Opener = "$" | "$$" | "\\(" | "\\[";
const CLOSER: Record<Opener, string> = { "$": "$", "$$": "$$", "\\(": "\\)", "\\[": "\\]" };

/** Text without any opener keeps the ordinary Markdown path, untouched. */
export function mayHaveFormula(text: string): boolean {
  return text.includes("$") || text.includes("\\(") || text.includes("\\[");
}

function dollarRun(text: string, at: number): number {
  let end = at;
  while (text[end] === "$") end++;
  return end - at;
}

/** Where the formula whose content starts at `from` closes. "open" when the
 * text ends first; null when it can't be a formula. A backtick, a tilde fence
 * or a blank line ends the search (code and paragraphs win), and so does
 * another opener, which also keeps many unclosed openers linear. */
function closerAt(text: string, from: number, opener: Opener): number | "open" | null {
  const closer = CLOSER[opener];
  for (let at = from; at < text.length; at++) {
    switch (text[at]) {
      case "\\": {
        const pair = text.slice(at, at + 2);
        if (pair === closer) return at;
        if (/[()[\]]/.test(pair)) return null;
        at++;
        break;
      }
      case "$": {
        const run = dollarRun(text, at);
        if (run === closer.length && closer[0] === "$") return at;
        if (opener === "$" || run > 1) return null;
        break;
      }
      case "`":
        return null;
      case "\n": {
        if (opener === "$") return null;
        let next = at + 1;
        while (text[next] === " " || text[next] === "\t") next++;
        if (text[next] === "\n" || text.startsWith("~~~", next)) return null;
        at = next - 1;
        break;
      }
    }
  }
  return "open";
}

/** A letter or digit that would make a neighbouring "$" part of a word. Han,
 * kana, Hangul and Thai write no spaces around a formula. */
const WORD = /[\p{L}\p{N}]/u;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const joinsWord = (char: string | undefined) => char !== undefined && WORD.test(char) && !UNSPACED.test(char);
/** ASCII signs a dollar formula may follow: not ")", "+" or "\", so shell,
 * jQuery and regular expressions stay text. */
const BEFORE_DOLLAR = " \t\n([{\"'<>*_~|/:,;.=-!?";
const mayOpenDollar = (before: string | undefined) =>
  before === undefined || BEFORE_DOLLAR.includes(before) || (before > "\u007f" && !joinsWord(before));

/** Commands, superscripts and one-letter subscripts: nothing but a formula.
 * "[^1]" is a footnote, so a superscript needs something to stand on. */
const TEX = /\\[A-Za-z]|[^\s([{]\^|_\{|(?:^|[^A-Za-z])[A-Za-z]_[A-Za-z0-9]/;
const RELATION = /[=+<>]/;
const NAME = /[A-Za-z]{3}/;
const FOREIGN_LETTER = /[^\P{L}A-Za-z\p{Script=Greek}]/u;
const CURRENCY = /[^\P{Sc}$]/u;
/** A range, a list, a share or a long amount, as in "$5-10$ per seat". */
const AMOUNT = /^(?=.*[,%~–−-])[~\d][\d\s.,%~–−-]*$/;
/** "costs $5$ to $10$": prices, though a number alone is a formula elsewhere. */
const PRICED = /\b(?:costs?|prices?|pays?|paid|spends?|spent|charge[ds]?)(?: [a-z]+)?(?: \$[\d.]+\$ [a-z]+)? $/i;
/** SQL between "$$" signs, or what follows the sign that ends it. */
const SQL = /^(?:;|\s*(?:--|(?:begin|declare|select|insert|update|delete|with|return|perform|create|alter|language)\s+[^\s=<>+*/^_-]))|;[ \t]*\n[ \t]*\S/i;

/** What is left to read as words once commands and function names are gone. */
function wordsOf(tex: string): string {
  return tex
    .replace(/\\(?:text[a-z]{0,2}|math[a-z]{2,4}|operatorname)\*?\{[^{}]*\}/g, " ")
    .replace(/\\[A-Za-z]+/g, " ")
    .replace(/\b(?:arg|cos|cot|cov|det|dim|exp|gcd|inf|lcm|lim|log|max|min|mod|sgn|sin|sup|tan|var)\b/g, " ");
}

/** Two plain words in a row: a sentence between two signs, not a formula. */
function isSentence(words: string): boolean {
  let previous = false;
  for (const part of words.split(/[\s,;]+/)) {
    const word = /^[A-Za-z]{3,}$/.test(part);
    if (word && previous) return true;
    previous = word;
  }
  return false;
}

/** Whether what follows an unclosed opener is prose by now, and no formula. */
export const readsAsProse = (text: string): boolean => !TEX.test(text) && isSentence(wordsOf(text));

/** Prefers missing a formula to turning a price or a variable into one. */
function isDollarFormula(text: string, start: number, close: number, live: boolean): boolean {
  const content = text.slice(start + 1, close);
  const after = text[close + 1];
  // The next character decides, so wait for it while the answer is written.
  if (after === undefined && live) return false;
  if (joinsWord(after) || after === "_" || after === "$" || after === "(" || after === "{") return false;
  if (/^[\s{]|\s$|(?<![\\^_])[([{,;:/=+–—-]$/.test(content)) return false;
  // A quote mark: strings and variables joined in code.
  if (content.includes('"') || AMOUNT.test(content)) return false;
  if (/^[\d.]+$/.test(content) && PRICED.test(text.slice(Math.max(0, start - 32), start))) return false;
  const words = wordsOf(content);
  if (CURRENCY.test(content) || FOREIGN_LETTER.test(words)) return false;
  if (TEX.test(content)) return !isSentence(words);
  return !NAME.test(words) && !/^\d.*\s(?:to|or|of|in|is|on|an|if|vs|up)\s/.test(content);
}

/** "\[key=value\]" is an escaped bracket: a formula written this close to its
 * own needs TeX in it, or a line to itself, as in "\[y = mx + b\]". */
const isTight = (content: string, opener: Opener, ownLine: boolean) =>
  opener === "\\[" && !/^\s/.test(content) && !(ownLine && content.includes("=") && !NAME.test(wordsOf(content)));

/** Escaped brackets, "\[1\]" or "file\(s\)", are ordinary Markdown too. */
function isMarkedFormula(content: string, before: string | undefined, opener: Opener, ownLine: boolean): boolean {
  if (TEX.test(content)) return true;
  if (isTight(content, opener, ownLine)) return false;
  const words = wordsOf(content);
  if (RELATION.test(content)) return !isSentence(words);
  if (NAME.test(words)) return false;
  return opener !== "\\(" || !joinsWord(before);
}

function formulaAt(text: string, start: number, opener: Opener, live: boolean, ownLine = false): FormulaSpan | null {
  if (opener[0] === "$" && !mayOpenDollar(text[start - 1])) return null;
  const from = start + opener.length;
  const close = closerAt(text, from, opener);
  if (close === null) return null;
  const display = opener === "$$" || opener === "\\[";
  const content = text.slice(from, close === "open" ? text.length : close);
  if (opener === "$$" && !content.includes("\\") && SQL.test(content)) return null;
  if (close === "open") {
    const isCode = !NAME.test(wordsOf(content)) || TEX.test(content) || (RELATION.test(content) && !isTight(content, opener, ownLine));
    return live && opener !== "$" && isCode
      ? { start, end: text.length, source: text.slice(start), tex: "", display, open: true } : null;
  }
  const tex = content.trim();
  const end = close + opener.length;
  if (!tex || tex.includes("</") || (opener === "\\[" && text[end] === "(") || (opener === "$$" && joinsWord(text[end]))) return null;
  if (!(opener === "$" ? isDollarFormula(text, start, close, live) : isMarkedFormula(content, text[start - 1], opener, ownLine))) return null;
  return { start, end, source: text.slice(start, end), tex, display, open: false };
}

function openerAt(text: string, at: number): Opener | null {
  if (text[at] === "$") {
    const run = dollarRun(text, at);
    return run === 1 ? "$" : run === 2 ? "$$" : null;
  }
  const pair = text.slice(at, at + 2);
  return pair === "\\(" || pair === "\\[" ? pair : null;
}

/** Formulas inside running text, in order. `live`: more text may follow. */
export function inlineFormulas(text: string, live = false): FormulaSpan[] {
  const found: FormulaSpan[] = [];
  if (!mayHaveFormula(text)) return found;
  for (let at = 0; at < text.length;) {
    const char = text[at];
    if (char !== "$" && char !== "\\") {
      at++;
      continue;
    }
    const opener = openerAt(text, at);
    const formula = opener && formulaAt(text, at, opener, live);
    if (formula) {
      found.push(formula);
      at = formula.end;
    } else at += char === "$" ? dollarRun(text, at) : 2;
  }
  return found;
}

/** Display formulas that have their lines to themselves, whole lines each. */
export function blockFormulas(text: string, live = false): FormulaSpan[] {
  const found: FormulaSpan[] = [];
  if (!mayHaveFormula(text)) return found;
  for (let line = 0; line < text.length;) {
    let start = line;
    while (text[start] === " " && start - line < 3) start++;
    const opener = openerAt(text, start);
    const formula = opener && CLOSER[opener] !== "$" && opener !== "\\(" ? formulaAt(text, start, opener, live, true) : null;
    if (formula) {
      let end = formula.end;
      const stop = ".,;".includes(text[end] || " ") ? text[end++] : "";
      while (text[end] === " " || text[end] === "\t") end++;
      if (end >= text.length || text[end] === "\n") {
        end = Math.min(end + 1, text.length);
        found.push({ ...formula, start: line, end, source: formula.source + stop, tex: formula.tex + stop });
        line = end;
        continue;
      }
    }
    const next = text.indexOf("\n", line);
    line = next < 0 ? text.length : next + 1;
  }
  return found;
}

/** The formulas of the text a lexer pass is consuming. marked hands an
 * extension only what is left of it, so its length gives the position. */
class Cursor {
  private next = 0;
  constructor(private readonly length: number, readonly formulas: readonly FormulaSpan[]) {}

  /** The first formula at or after the start of `rest`, and how far it is. */
  ahead(rest: string): { formula: FormulaSpan; distance: number } | null {
    const position = this.length - rest.length;
    while (this.next < this.formulas.length && this.formulas[this.next].start < position) this.next++;
    const formula = this.formulas.at(this.next);
    return formula ? { formula, distance: formula.start - position } : null;
  }
}

/** Without the spaces, line breaks and quote marks at its end. */
function trimTail(text: string): string {
  let end = text.length;
  while (end > 0 && " \t\r\n>".includes(text[end - 1])) end--;
  return text.slice(0, end);
}

/** marked's own lexer with a formula step in front of its rules. */
class FormulaLexer extends Lexer {
  private blocks = new Cursor(0, []);
  private inlines = new Cursor(0, []);
  /** How many blocks' texts marked has come to: it reads them in order, after
   * all the blocks. */
  private reached = 0;

  /** `streamed`: the answer so far, while it is still being written. */
  constructor(options: MarkedOptions, private readonly streamed: string | undefined) {
    super(options);
    const take = (cursor: Cursor, rest: string, block: boolean): FormulaToken | undefined => {
      const found = cursor.ahead(rest);
      if (found?.distance !== 0 || this.state.inLink || this.state.inRawBlock) return undefined;
      const { start, end, source, tex, display, open } = found.formula;
      return { type: "formula", raw: rest.slice(0, end - start), source, tex, display, open, block };
    };
    this.options.extensions = {
      renderers: {},
      childTokens: {},
      block: [(rest) => take(this.blocks, rest, true)],
      inline: [(rest) => take(this.inlines, rest, false)],
      startBlock: [(rest) => this.blocks.ahead(rest)?.distance],
      startInline: [(rest) => this.inlines.ahead(rest)?.distance],
    };
    const hooks = new Hooks();
    hooks.emStrongMask = (masked) => this.maskFormulas(masked);
    this.options.hooks = hooks;
  }

  override blockTokens(src: string, tokens?: Token[], lastParagraphClipped?: boolean): Token[];
  override blockTokens(src: string, tokens?: TokensList, lastParagraphClipped?: boolean): TokensList;
  override blockTokens(src: string, tokens: Token[] = [], lastParagraphClipped = false): Token[] {
    const outer = this.blocks;
    this.blocks = new Cursor(src.length, blockFormulas(src, this.mayGrow(src)));
    super.blockTokens(src, tokens, lastParagraphClipped);
    this.blocks = outer;
    return tokens;
  }

  override inlineTokens(src: string, tokens: Token[] = []): Token[] {
    const outer = this.inlines;
    if (this.inlineQueue[this.reached]?.tokens === tokens) this.reached++;
    // An earlier block can end in the same words as the last one.
    const last = this.reached === this.inlineQueue.length;
    this.inlines = new Cursor(src.length, inlineFormulas(src, last && this.mayGrow(src)));
    super.inlineTokens(src, tokens);
    this.inlines = outer;
    return tokens;
  }

  /** Whether this block is the last of a live answer. Its last line tells: a
   * quote or a list item comes here without the marks its lines start with. */
  private mayGrow(text: string): boolean {
    const end = trimTail(text);
    return !!end && !!this.streamed?.endsWith(end.slice(end.lastIndexOf("\n") + 1));
  }

  /** marked looks for the end of emphasis in this copy of the text, where code
   * and links are already blanked: a formula's "*" and "_" must not end it. */
  private maskFormulas(masked: string): string {
    const parts: string[] = [];
    let copied = 0;
    for (const { start, end, source } of this.inlines.formulas) {
      if (masked[start] === "a") continue;
      const edge = /^\$(?!\$)/.test(source) ? 1 : 2;
      parts.push(masked.slice(copied, start + edge), "a".repeat(end - start - edge));
      copied = end;
    }
    return parts.length ? parts.join("") + masked.slice(copied) : masked;
  }
}

/** `marked.lexer`, with formulas as tokens of their own. */
export function lexWithFormulas(text: string, options: MarkedOptions, live = false): TokensList {
  return new FormulaLexer({ ...options }, live ? trimTail(text) : undefined).lex(text);
}
