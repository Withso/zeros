// PURPOSE: The looks of single words in a text: what some marked letters look
// like, and the smallest change of its marks that gives them another look.

import type { CSSProperties } from "react";
import { parseDesignColor } from "./design-color-values";
import {
  DESIGN_MARKED_TEXT_MAX_MARKS, designHtmlAttribute, designRunsText, joinDesignTextRuns, type DesignTextLink, type DesignTextMark, type DesignTextRun,
} from "./design-marked-text";
import type { DesignTextRange } from "./design-marked-text-field";

export const DESIGN_WORD_PROPERTIES = ["font-family", "font-size", "font-weight", "font-style", "text-decoration", "color"] as const;
export type DesignWordProperty = (typeof DESIGN_WORD_PROPERTIES)[number];
export type DesignMarkStyles = Readonly<Record<string, CSSProperties>>;

export interface DesignWordValue {
  /** As the file gets it. */
  value: string;
  /** As it can be painted outside the frame, where a token has no value. */
  painted: string;
}
export interface DesignWordChange {
  property: DesignWordProperty;
  /** Null gives the words back the look of the text around them. */
  to: DesignWordValue | null;
}

export interface DesignStyledText {
  runs: readonly DesignTextRun[];
  marks: Readonly<Record<string, DesignTextMark>>;
  /** How each mark is painted: only what it changes on the words. */
  styles: DesignMarkStyles;
  /** Changes of the whole text, which its layer carries itself. */
  layer: Readonly<Partial<Record<DesignWordProperty, DesignWordValue>>>;
}

/** How the text looks without any mark, as computed values, and the values the
 * layer had written itself, by property. */
export interface DesignWordBase {
  look: Readonly<Record<DesignWordProperty, string>>;
  written: Readonly<Partial<Record<DesignWordProperty, string>>>;
  /** The layer's own style is not free to change here. */
  fixed: boolean;
}

const PAINTED = {
  "font-family": "fontFamily", "font-size": "fontSize", "font-weight": "fontWeight", "font-style": "fontStyle",
  "text-decoration": "textDecoration", color: "color",
} as const satisfies Record<DesignWordProperty, keyof CSSProperties>;

/** Elements that say one of these looks by their name. */
const NAMED: Partial<Record<DesignWordProperty, readonly string[]>> = {
  "font-weight": ["strong", "b"], "font-style": ["em", "i"], "text-decoration": ["u"],
};

const underlined = (value: string) => /\bunderline\b/.test(value);

function weightOf(value: string, around: number): number {
  if (value === "bolder") return around < 350 ? 400 : around < 550 ? 700 : 900;
  if (value === "lighter") return around < 550 ? 100 : around < 750 ? 400 : 700;
  return value === "bold" ? 700 : value === "normal" ? 400 : Number(value) || around;
}

function sameLook(property: DesignWordProperty, left: string, right: string): boolean {
  if (left === right) return true;
  if (property === "font-weight") return weightOf(left, 400) === weightOf(right, 400);
  if (property === "text-decoration") return underlined(left) === underlined(right);
  if (property === "font-family") {
    const plain = (value: string) => value.replace(/["']/g, "").replace(/\s*,\s*/g, ",").toLowerCase();
    return plain(left) === plain(right);
  }
  if (property !== "color") return false;
  const from = parseDesignColor(left), to = parseDesignColor(right);
  return !!from && !!to && from.r === to.r && from.g === to.g && from.b === to.b && from.a === to.a;
}

/** What words with these marks look like. */
function lookOf(text: DesignStyledText, base: DesignWordBase, marks: readonly string[]): Record<DesignWordProperty, string> {
  const look = { ...base.look };
  for (const property of DESIGN_WORD_PROPERTIES) {
    const own = text.layer[property];
    if (own) look[property] = own.painted;
  }
  for (const mark of marks) {
    const style = text.styles[mark] ?? {};
    for (const property of DESIGN_WORD_PROPERTIES) {
      const value = style[PAINTED[property]];
      if (value === undefined) continue;
      if (property === "font-weight") look[property] = String(weightOf(String(value), weightOf(look[property], 400)));
      // A line under the text runs on under every word in it.
      else if (property !== "text-decoration" || !underlined(look[property])) look[property] = String(value);
    }
  }
  return look;
}

/** The value written for these words, by themselves or for the whole text. */
function writtenFor(text: DesignStyledText, base: DesignWordBase, marks: readonly string[], property: DesignWordProperty): string | undefined {
  for (const mark of [...marks].reverse()) {
    if (text.styles[mark]?.[PAINTED[property]] !== undefined) return text.marks[mark]?.css?.[property];
  }
  return text.layer[property]?.value ?? base.written[property];
}

/** The runs cut at both ends of a range, with whether each lies inside. */
export function cutDesignTextRuns(runs: readonly DesignTextRun[], { start, end }: DesignTextRange): Array<{ run: DesignTextRun; inside: boolean }> {
  let at = 0;
  return runs.flatMap((run) => {
    const from = Math.min(run.text.length, Math.max(0, start - at)), to = Math.min(run.text.length, Math.max(from, end - at));
    at += run.text.length;
    return [
      { run: { ...run, text: run.text.slice(0, from) }, inside: false },
      { run: { ...run, text: run.text.slice(from, to) }, inside: true },
      { run: { ...run, text: run.text.slice(to) }, inside: false },
    ].filter(({ run: { text } }) => text);
  });
}

export interface DesignWordLook {
  value: string;
  mixed: boolean;
  /** Set where all the words read one token. */
  token?: string;
}

export const designTokenOf = (value: string | undefined): string | undefined => /^var\(\s*(--[\w-]+)\s*(?:,.*)?\)$/s.exec(value ?? "")?.[1];

/** The runs of a range that can be seen. A line break has no look; it only
 * counts when nothing else is marked. */
export function designRunsSeen(runs: readonly DesignTextRun[], range: DesignTextRange): DesignTextRun[] {
  const inside = cutDesignTextRuns(runs, range).filter((part) => part.inside).map(({ run }) => run);
  const seen = inside.some((run) => run.text.trim()) ? inside.filter((run) => run.text.trim()) : inside;
  return seen.length ? seen : [{ text: "", marks: [] }];
}

/** What the letters of a range look like, by property. */
export function designWordLook(text: DesignStyledText, base: DesignWordBase, range: DesignTextRange): Record<DesignWordProperty, DesignWordLook> {
  const looks = designRunsSeen(text.runs, range).map(({ marks }) => ({ marks, look: lookOf(text, base, marks) }));
  return Object.fromEntries(DESIGN_WORD_PROPERTIES.map((property) => {
    const value = looks[0]!.look[property], mixed = looks.some(({ look }) => !sameLook(property, look[property], value));
    const tokens = new Set(looks.map(({ marks }) => designTokenOf(writtenFor(text, base, marks, property))));
    const [token] = tokens;
    return [property, { value, mixed, ...(!mixed && tokens.size === 1 && token ? { token } : {}) }];
  })) as Record<DesignWordProperty, DesignWordLook>;
}

/** Whether a key like ⌘B turns its look on, or off because all words have it. */
export function designWordToggle(look: Record<DesignWordProperty, DesignWordLook>, property: "font-weight" | "font-style" | "text-decoration"): DesignWordChange {
  const { value, mixed } = look[property];
  const on = !mixed && (property === "font-weight" ? weightOf(value, 400) >= 600 : property === "font-style" ? value !== "normal" : underlined(value));
  const next = property === "font-weight" ? on ? "400" : "700" : property === "font-style" ? on ? "normal" : "italic" : on ? "none" : "underline";
  return { property, to: { value: next, painted: next } };
}

let made = 0;

/** Another element for some words, painted that way. Answers with its name. */
export function addDesignTextMark(
  { marks, styles }: { marks: Record<string, DesignTextMark>; styles: Record<string, CSSProperties> },
  mark: { tag: string; ids: string; attributes: string; css: DesignTextMark["css"]; link?: DesignTextLink },
  style: CSSProperties,
): string {
  const { tag, ids, attributes, css, link } = mark, id = `new-${++made}`;
  const written = Object.entries(css ?? {}).map(([name, value]) => `${name}: ${value}`).join("; ");
  const leads = link ? `${link.address ? designHtmlAttribute("href", link.address) : ""}${link.attributes}` : "";
  const inside = `${leads}${attributes}${written ? designHtmlAttribute("style", written) : ""}`;
  marks[id] = { ...mark, open: `<${tag}${ids}${inside}>`, again: `<${tag}${inside}>`, close: `</${tag}>` };
  styles[id] = style;
  return id;
}

function withoutProperty(css: Readonly<Record<string, string>>, property: DesignWordProperty): Record<string, string> {
  const left = { ...css };
  if (property !== "text-decoration") delete left[property];
  else {
    for (const name of ["text-decoration", "text-decoration-line"]) {
      const lines = left[name]?.replace(/\bunderline\b/, "").trim();
      if (lines === undefined) continue;
      if (lines && lines !== "none") left[name] = lines;
      else delete left[name];
    }
  }
  return left;
}

/** A line under the text joins a line through it. */
function lineOf(to: DesignWordValue, around: string): DesignWordValue {
  const lines = [...(underlined(to.value) ? ["underline"] : []), ...(around.match(/line-through|overline/g) ?? [])].join(" ") || "none";
  return { value: lines, painted: lines };
}

const elementsOf = (runs: readonly DesignTextRun[]): number => runs.reduce((count, run, index) => {
  const before = runs[index - 1]?.marks ?? [];
  let shared = 0;
  while (shared < before.length && before[shared] === run.marks[shared]) shared++;
  return count + run.marks.length - shared;
}, 0);

/** The changed text, or the one before when it would get too many elements.
 * Words that now carry the same mark as their neighbour share one. */
export function joinDesignTextMarks(before: DesignStyledText, after: DesignStyledText): DesignStyledText {
  const runs = joinMarks(after.runs, after.marks), elements = elementsOf(runs);
  return elements > DESIGN_MARKED_TEXT_MAX_MARKS && elements > elementsOf(before.runs) ? before : { ...after, runs };
}

function joinMarks(runs: readonly DesignTextRun[], marks: DesignStyledText["marks"]): DesignTextRun[] {
  const as = new Map<string, string>();
  const now = (mark: string): string => as.has(mark) ? now(as.get(mark)!) : mark;
  let before: readonly string[] = [];
  for (const run of runs) {
    for (let depth = 0; depth < Math.min(before.length, run.marks.length); depth++) {
      const left = now(before[depth]!), right = now(run.marks[depth]!);
      if (left === right) continue;
      const nameless = marks[right]!.ids ? marks[left]!.ids ? null : left : right;
      if (!nameless || marks[left]!.again !== marks[right]!.again) break;
      as.set(nameless, nameless === right ? left : right);
    }
    before = run.marks;
  }
  return joinDesignTextRuns(as.size ? runs.map((run) => ({ ...run, marks: run.marks.map(now) })) : runs);
}

/** Gives the letters of a range another look. Marks that said something else
 * about it lose only that; the whole text changes on its layer, not in it. */
export function styleDesignWords(text: DesignStyledText, base: DesignWordBase, range: DesignTextRange, { property, to }: DesignWordChange): DesignStyledText {
  const letters = designRunsText(text.runs).length;
  const start = Math.max(0, Math.min(range.start, range.end)), end = Math.min(letters, Math.max(range.start, range.end));
  if (start === end) return text;
  const marks: Record<string, DesignTextMark> = { ...text.marks }, styles: Record<string, CSSProperties> = { ...text.styles };
  const has = (state: DesignStyledText, run: DesignTextRun): boolean => {
    if (!to) return false;
    const token = designTokenOf(to.value), written = designTokenOf(writtenFor(state, base, run.marks, property));
    return token || written ? token === written : sameLook(property, lookOf(state, base, run.marks)[property], to.painted);
  };
  const whole = start === 0 && end === letters && !base.fixed;
  // Words that look so already keep the elements they have.
  const parts = cutDesignTextRuns(text.runs, { start, end }).map(({ run, inside }) => ({ run, changes: inside && (whole || !has(text, run)) }));
  const kept = new Set(parts.flatMap(({ run, changes }) => changes ? [] : run.marks));
  const add = (from: string | null, tag: string, css: Record<string, string>, change: CSSProperties | null): string => {
    const old = from === null ? null : marks[from]!;
    const style: CSSProperties = from === null ? { WebkitTextFillColor: "currentcolor" } : { ...styles[from] };
    if (change) Object.assign(style, change);
    else delete style[PAINTED[property]];
    // Letters that stay as they are keep the element's name.
    return addDesignTextMark({ marks, styles }, { ...old, tag, ids: old && !kept.has(from!) ? old.ids : "", attributes: old?.attributes ?? "", css }, style);
  };

  const without = new Map<string, string | null>();
  const strip = (mark: string): string | null => {
    if (without.has(mark)) return without.get(mark)!;
    const { css, tag, attributes, link } = marks[mark]!, named = NAMED[property]?.includes(tag) === true;
    let left: string | null = mark;
    // Some words of a link get their look inside it, so that it stays one link.
    if (css && css[property] !== "inherit" && !(link && (property === "text-decoration" || to && kept.has(mark)))) {
      const others = withoutProperty(css, property), changed = Object.keys(others).length !== Object.keys(css).length || others["text-decoration"] !== css["text-decoration"];
      if (named || changed) left = !attributes && !Object.keys(others).length && (named || tag === "span") ? null : add(mark, named ? "span" : tag, others, null);
    }
    without.set(mark, left);
    return left;
  };
  const added = new Map<string, string>();
  const once = (key: string, make: () => string) => {
    if (!added.has(key)) added.set(key, make());
    return added.get(key)!;
  };

  const layer = { ...text.layer };
  if (whole) {
    const value = to && (property === "text-decoration" ? lineOf(to, base.look[property]) : to);
    if (!value || sameLook(property, base.look[property], value.painted) && !designTokenOf(value.value) && !designTokenOf(base.written[property])) delete layer[property];
    else layer[property] = value;
  }
  const next: DesignStyledText = { runs: text.runs, marks, styles, layer };
  const runs = parts.map(({ run: before, changes }) => {
    if (!changes) return before;
    const run = { ...before, marks: before.marks.flatMap((mark) => strip(mark) ?? []) };
    if (!to || has(next, run)) return run;
    const change = { [PAINTED[property]]: to.painted };
    // The line under a link has the link's color, and only the link can take it off.
    const link = property === "color" || property === "text-decoration" ? run.marks.findIndex((mark) => marks[mark]!.link && marks[mark]!.css && !kept.has(mark)) : -1;
    if (link >= 0 && run.marks.slice(link + 1).every((mark) => styles[mark]?.[PAINTED[property]] === undefined)) {
      const old = run.marks[link]!;
      const mark = once(old, () => add(old, "a", { ...withoutProperty(marks[old]!.css!, property), [property]: to.value }, change));
      return { ...run, marks: run.marks.map((one, index) => index === link ? mark : one) };
    }
    if (property === "text-decoration") return underlined(to.value) ? { ...run, marks: [...run.marks, once("u", () => add(null, "u", {}, { textDecoration: "underline" }))] } : run;
    if (to.value === "italic") return { ...run, marks: [...run.marks, once("em", () => add(null, "em", {}, { fontStyle: "italic" }))] };
    const around = property === "font-weight" ? weightOf(lookOf(next, base, run.marks)[property], 400) : 0;
    if (to.value === "700" && around >= 350 && around < 550)
      return { ...run, marks: [...run.marks, once("strong", () => add(null, "strong", {}, { fontWeight: 700 }))] };
    const last = run.marks.at(-1), own = last === undefined ? undefined : marks[last];
    if (last !== undefined && own?.tag === "span" && !own.attributes && own.css)
      return { ...run, marks: [...run.marks.slice(0, -1), once(last, () => add(last, "span", { ...own.css, [property]: to.value }, change))] };
    return { ...run, marks: [...run.marks, once("span", () => add(null, "span", { [property]: to.value }, change))] };
  });
  return joinDesignTextMarks(text, { ...next, runs });
}
