// Draws an answer's formulas as MathML, which the browser lays out with the
// system's math font: none of KaTeX's own styles or fonts are loaded. Import
// it lazily, once an answer has a formula: it brings KaTeX along.

import DOMPurify, { type Config } from "dompurify";
import katex from "katex";

/** Past one of these, a formula stays as code. */
export const MAX_FORMULA_CHARS = 4_096;
const MAX_MARKUP_CHARS = 128_000;
const DRAWN_CACHE_ENTRIES = 512;
const DRAWN_CACHE_CHARS = 8_000_000;

/** An answer has no reason to define commands, and a definition can multiply
 * itself; the others write to the console. */
const REFUSED_COMMAND = /\\(?:[egx]?def|let|futurelet|global|long|(?:re)?newcommand|providecommand|message|errmessage|show)(?![A-Za-z])/;
/** \cancel, color boxes and \rule: browsers lay these out without the mark
 * that gives them their meaning. */
const LOSES_MEANING = /mathbackground=|notation="[^"]*(?:strike|phasorangle|actuarial)/;

const MATHML: Config = {
  // Only MathML, and none of its elements that may hold HTML or fetch
  // anything: no annotation, annotation-xml, mglyph, href, src or style.
  ALLOWED_TAGS: [
    "math", "mrow", "mi", "mn", "mo", "mtext", "mspace", "mstyle", "mpadded", "mphantom", "menclose", "mfrac", "msqrt",
    "mroot", "msub", "msup", "msubsup", "munder", "mover", "munderover", "mtable", "mtr", "mtd",
  ],
  ALLOWED_ATTR: [
    "display", "displaystyle", "scriptlevel", "mathvariant", "stretchy", "fence", "separator", "largeop", "accent",
    "accentunder", "lspace", "rspace", "width", "height", "depth", "voffset", "minsize", "maxsize", "linethickness",
    "columnalign", "columnlines", "columnspacing", "rowlines", "notation", "class",
  ],
  // <semantics> goes and its formula stays; the TeX copy beside it goes whole.
  FORBID_CONTENTS: ["annotation"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

const drawn = new Map<string, string | null>();
let drawnChars = 0;

/** The formula as sanitized MathML, or null when it can't be drawn. An answer
 * being written draws its formulas again with every change, hence the cache. */
export function drawFormula(tex: string, display: boolean): string | null {
  if (tex.length > MAX_FORMULA_CHARS) return null;
  const key = `${display ? "display" : "inline"} ${tex}`;
  let markup = drawn.get(key);
  if (markup === undefined) {
    markup = toMathMl(tex, display);
    drawnChars += markup?.length ?? 0;
  } else drawn.delete(key);
  drawn.set(key, markup);
  for (const [oldest, dropped] of drawn) {
    if (drawn.size <= DRAWN_CACHE_ENTRIES && drawnChars <= DRAWN_CACHE_CHARS) break;
    drawn.delete(oldest);
    drawnChars -= dropped?.length ?? 0;
  }
  return markup;
}

function toMathMl(tex: string, display: boolean): string | null {
  if (REFUSED_COMMAND.test(tex)) return null;
  let refused = false;
  let markup: string;
  try {
    markup = katex.renderToString(tex, {
      displayMode: display,
      output: "mathml",
      throwOnError: true,
      strict: "ignore",
      // Links, images and HTML attributes: asked about only when used.
      trust: () => {
        refused = true;
        return false;
      },
      maxSize: 10,
      maxExpand: 500,
    });
  } catch {
    return null;
  }
  if (refused || markup.length > MAX_MARKUP_CHARS || LOSES_MEANING.test(markup)) return null;
  // KaTeX's MathML leaves out the numbers of an aligned block's own rows.
  if (markup.includes("mml-eqn-num") && /\\tag(?![A-Za-z])/.test(tex)) return null;
  const root = document.createElement("div");
  const math = DOMPurify.sanitize(markup.slice(markup.indexOf("<math"), -"</span>".length), { ...MATHML, RETURN_DOM_FRAGMENT: true });
  if (math) root.append(math);
  if (root.firstElementChild?.localName !== "math") return null;
  for (const element of root.querySelectorAll("[mathvariant]")) writeVariantLetters(element);
  for (const operator of root.querySelectorAll("mo")) if (operator.textContent === FUNCTION) spaceFunction(operator);
  for (const table of root.querySelectorAll("mtable")) markCells(table);
  for (const box of root.querySelectorAll("menclose")) markBox(box);
  for (const element of root.querySelectorAll("[class]")) element.removeAttribute("class");
  return root.innerHTML;
}

const LATIN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const GREEK = "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ";
/** Where each variant's Latin letters, digits and Greek letters start in
 * Unicode's Mathematical Alphanumeric Symbols; 0: it has none. */
const VARIANTS: Record<string, readonly [number, number, number]> = {
  "bold": [0x1d400, 0x1d7ce, 0x1d6a8],
  "italic": [0x1d434, 0, 0x1d6e2],
  "bold-italic": [0x1d468, 0, 0x1d71c],
  "script": [0x1d49c, 0, 0],
  "fraktur": [0x1d504, 0, 0],
  "double-struck": [0x1d538, 0x1d7d8, 0],
  "sans-serif": [0x1d5a0, 0x1d7e2, 0],
  "bold-sans-serif": [0x1d5d4, 0x1d7ec, 0x1d756],
  "sans-serif-italic": [0x1d608, 0, 0],
  "sans-serif-bold-italic": [0x1d63c, 0, 0x1d790],
  "monospace": [0x1d670, 0x1d7f6, 0],
};
/** Letters that block leaves unassigned: Unicode already had them elsewhere. */
const EARLIER_LETTERS: Record<number, string> = {
  0x1d455: "ℎ", 0x1d49d: "ℬ", 0x1d4a0: "ℰ", 0x1d4a1: "ℱ", 0x1d4a3: "ℋ", 0x1d4a4: "ℐ", 0x1d4a7: "ℒ", 0x1d4a8: "ℳ",
  0x1d4ad: "ℛ", 0x1d4ba: "ℯ", 0x1d4bc: "ℊ", 0x1d4c4: "ℴ", 0x1d506: "ℭ", 0x1d50b: "ℌ", 0x1d50c: "ℑ", 0x1d515: "ℜ",
  0x1d51d: "ℨ", 0x1d53a: "ℂ", 0x1d53f: "ℍ", 0x1d545: "ℕ", 0x1d547: "ℙ", 0x1d548: "ℚ", 0x1d549: "ℝ", 0x1d551: "ℤ",
};

/** Browsers ignore every mathvariant but "normal", which would show \mathbb{R}
 * and \mathbf{x} as plain R and x: write the letters themselves instead. */
function writeVariantLetters(element: Element): void {
  const starts = VARIANTS[element.getAttribute("mathvariant") ?? ""];
  if (!starts) return;
  element.removeAttribute("mathvariant");
  element.textContent = Array.from(element.textContent ?? "", (letter) => {
    for (const [index, letters] of [LATIN, DIGITS, GREEK].entries()) {
      const at = letters.indexOf(letter);
      if (at < 0 || !starts[index]) continue;
      return EARLIER_LETTERS[starts[index] + at] ?? String.fromCodePoint(starts[index] + at);
    }
    return letter;
  }).join("");
}

/** The invisible sign KaTeX puts after a function's name, as in "log n". */
const FUNCTION = "\u2061";
const ROWS = ["mrow", "mstyle", "mtd", "msqrt", "math"];

/** TeX sets a function's name a thin space apart from what it stands beside,
 * brackets excepted. MathML leaves that out: "n log n" would read "nlogn". */
function spaceFunction(sign: Element): void {
  let start = sign.previousElementSibling;
  let end = sign;
  const scripts = sign.parentElement?.parentElement;
  if (scripts && /^m(?:sub|sup|under|over)/.test(scripts.localName) && scripts.firstElementChild === sign.parentElement) start = end = scripts;
  if (!start || !ROWS.includes(start.parentElement?.localName ?? "")) return;
  const space = () => {
    const thin = document.createElementNS(sign.namespaceURI, "mspace");
    thin.setAttribute("width", "0.1667em");
    return thin;
  };
  const before = start.previousElementSibling;
  if (before && before.localName !== "mspace" && (before.localName !== "mo" || /^[)\]}]$/.test(before.textContent ?? "")))
    start.before(space());
  const after = end.nextElementSibling;
  const opens = after?.localName === "mrow" ? after.firstElementChild : after;
  if (after && after.localName !== "mspace" && opens?.localName !== "mo") end.after(space());
}

function mark(element: Element, name: string, values: Record<string, boolean>): void {
  const marked = Object.keys(values).filter((value) => values[value]);
  if (marked.length) element.setAttribute(name, marked.join(" "));
}

/** Browsers also ignore a table's column and line attributes: mark its cells,
 * so that styles can align an equation's "=" and draw a matrix's bars. */
function markCells(table: Element): void {
  const lists = new Map<string, string[]>();
  /** The table's value for a column or row; the last one repeats. */
  const valueAt = (name: string, index: number) => {
    let list = lists.get(name);
    if (!list) lists.set(name, list = table.getAttribute(name)?.split(" ") ?? []);
    return index < 0 ? undefined : list[index] ?? list.at(-1);
  };
  const isLine = (value: string | undefined) => value === "solid" || value === "dashed";
  Array.from(table.children).forEach((row, rowIndex) => {
    for (const cell of row.querySelectorAll(":scope > .mtr-glue, :scope > .mml-eqn-num")) cell.remove();
    Array.from(row.children).forEach((cell, column) => {
      const align = valueAt("columnalign", column);
      mark(cell, "data-align", { left: align === "left", right: align === "right" });
      mark(cell, "data-tight", {
        start: valueAt("columnspacing", column - 1) === "0em",
        end: valueAt("columnspacing", column) === "0em",
      });
      mark(cell, "data-line", {
        left: isLine(valueAt("columnlines", column - 1)),
        top: isLine(valueAt("rowlines", rowIndex - 1)),
      });
    });
  });
}

/** A box, or the outer lines of a table: KaTeX names those a quarter turn off,
 * its "top" is the left one. */
function markBox(box: Element): void {
  const edges = box.getAttribute("notation")?.split(" ") ?? [];
  const has = (edge: string) => edges.includes("box") || edges.includes(edge);
  mark(box, "data-line", { left: has("top"), right: has("bottom"), top: has("left"), bottom: has("right") });
}
