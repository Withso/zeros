// PURPOSE: Links on single words in a text: where some marked letters lead,
// which addresses a person can type, and the smallest change of the text's
// marks that lets the letters lead there.

import type { CSSProperties } from "react";
import { isDesignLinkAddress } from "@zeros/design-web/link-address";

import { joinDesignTextRuns, type DesignTextMark, type DesignTextRun } from "./design-marked-text";
import type { DesignTextRange } from "./design-marked-text-field";
import { addDesignTextMark, cutDesignTextRuns, designRunsSeen, joinDesignTextMarks, type DesignStyledText } from "./design-word-styles";

export interface DesignWordLink { address: string; mixed: boolean }
/** How a design paints its links, where it says so. */
export interface DesignLinkLook { color?: string; line?: string }

const linkOf = (text: DesignStyledText, run: DesignTextRun) => run.marks.find((mark) => text.marks[mark]?.link);
const addressOf = (text: DesignStyledText, run: DesignTextRun) => text.marks[linkOf(text, run) ?? ""]?.link?.address ?? "";

/** Where the letters of a range lead, or nothing. */
export function designWordLink(text: DesignStyledText, range: DesignTextRange): DesignWordLink {
  const [address = "", ...others] = designRunsSeen(text.runs, range).map((run) => addressOf(text, run));
  return { address, mixed: others.some((other) => other !== address) };
}

/** Whether a link ends right before this place. */
export function designLinkEndsAt(text: DesignStyledText, at: number): boolean {
  const { address } = designWordLink(text, { start: at - 1, end: at });
  return address !== "" && designWordLink(text, { start: at, end: at + 1 }).address !== address;
}

/** Letters typed after a link: they get nothing the link gave its words. */
export function leaveDesignLink(text: DesignStyledText, range: DesignTextRange): DesignStyledText {
  return { ...text, runs: joinDesignTextRuns(cutDesignTextRuns(text.runs, range).map(({ run, inside }) => {
    const link = inside ? run.marks.findIndex((mark) => text.marks[mark]?.link) : -1;
    return link < 0 ? run : { ...run, marks: run.marks.slice(0, link) };
  })) };
}

/** The address for what a person typed in a file, as they would say it: a page
 * of the design, a place in this one, an email address or a web address. Null
 * when it is none of these. */
export function designTypedLink(typed: string, file: string): string | null {
  const value = typed.trim();
  if (!value || isDesignLinkAddress(value) || /^#\S+$/.test(value)) return value;
  const page = /^((?:\.\.\/)*)(?:[\w-]+\/)*[\w-]+\.html(?:#\S*)?$/.exec(value);
  // As many folders up as there are around the file, and no further.
  if (page) return page[1]!.length / 3 < file.split("/").length ? value : null;
  const full = /^[^\s/?#@:]+@[^\s/?#@:]+\.[^\s/?#@:.]+$/.test(value) ? `mailto:${value}`
    : /^[^\s/?#@:]+\.\p{L}[\p{L}\d-]+(?:[:/?#]|$)/u.test(value) ? `https://${value}` : "";
  return isDesignLinkAddress(full) ? full : null;
}

/** An address as a person says it. */
export function designShownLink(address: string, file: string): string {
  const said = address.replace(/^(?:https:\/\/|mailto:)/, "");
  return designTypedLink(said, file) === address ? said : address;
}

/** Lets the letters of a range lead to an address, or nowhere when it is
 * empty. Where the design has no color for its links the words keep theirs. */
export function linkDesignWords(text: DesignStyledText, range: DesignTextRange, address: string, { color, line = "underline" }: DesignLinkLook = {}): DesignStyledText {
  let { start, end } = range;
  if (address) {
    // Spaces beside a word are marked with it easily, and no part of a link.
    const letters = text.runs.map((run) => run.text).join("").slice(start, end);
    start += letters.length - letters.trimStart().length;
    end -= letters.length - letters.trimEnd().length;
  }
  const parts = cutDesignTextRuns(text.runs, { start, end }), inside = parts.filter((part) => part.inside).map(({ run }) => run);
  if (start >= end || inside.every((run) => addressOf(text, run) === address)) return text;
  const next = { marks: { ...text.marks } as Record<string, DesignTextMark>, styles: { ...text.styles } as Record<string, CSSProperties> };
  const kept = new Set(parts.flatMap(({ run, inside }) => inside ? [] : run.marks));
  // Letters that lead where they did keep the element's name.
  const idsOf = (mark: string) => kept.has(mark) ? "" : text.marks[mark]!.ids;

  const linked = (from: string | undefined): string => {
    const old = from === undefined ? undefined : text.marks[from]!;
    return addDesignTextMark(next, {
      tag: "a", ids: old ? idsOf(from!) : "", attributes: old?.attributes ?? "",
      css: old ? old.css : color === undefined ? { color: "inherit" } : {}, link: { address, attributes: old?.link?.attributes ?? "" },
    }, old ? text.styles[from!] ?? {} : { WebkitTextFillColor: "currentcolor", textDecoration: line, ...(color === undefined ? {} : { color }) });
  };
  const without = new Map<string, string[]>();
  /** What else the element of a link did for its words stays with them. */
  const unlinked = (mark: string): string[] => {
    const { link, css, attributes } = text.marks[mark]!;
    if (!link) return [mark];
    if (!without.has(mark)) {
      const own = css && Object.fromEntries(Object.entries(css).filter(([, value]) => value !== "inherit"));
      const style = { ...text.styles[mark] };
      delete style.textDecoration;
      if (!own?.color) delete style.color;
      without.set(mark, !attributes && own && !Object.keys(own).length ? [] : [addDesignTextMark(next, { tag: "span", ids: idsOf(mark), attributes, css: own }, style)]);
    }
    return without.get(mark)!;
  };

  const links = inside.map((run) => linkOf(text, run)), [first] = links;
  let change: (run: DesignTextRun) => readonly string[];
  if (first !== undefined && links.every((mark) => mark === first)) {
    const instead = address ? [linked(first)] : unlinked(first);
    change = (run) => run.marks.flatMap((mark) => mark === first ? instead : mark);
  } else if (!address) change = (run) => run.marks.flatMap(unlinked);
  else {
    // As deep as all these words go together, so that the line under them has their color.
    const from = links.find((mark) => mark !== undefined && text.marks[mark]!.link!.address), link = linked(from);
    if (from !== undefined) without.set(from, []);
    const left = inside.map((run) => run.marks.flatMap(unlinked)), [shared = []] = left;
    let depth = 0;
    while (depth < shared.length && left.every((marks) => marks[depth] === shared[depth])) depth++;
    change = (run) => {
      const marks = run.marks.flatMap(unlinked);
      return [...marks.slice(0, depth), link, ...marks.slice(depth)];
    };
  }
  return joinDesignTextMarks(text, { ...text, ...next, runs: parts.map(({ run, inside }) => inside ? { ...run, marks: change(run) } : run) });
}
