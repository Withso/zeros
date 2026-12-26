/** The Design tools an agent sees, Local and Cloud alike: one contract (names,
 * inputs, limits, answers), with each runtime supplying its own files, browser
 * and Git. Local offers them behind a switch, `ZEROS_DESIGN_AGENT_TOOLS=1`. */

import { z } from "zod";
import { isDesignCanvasItemId } from "@zeros/protocol/design-canvas-items";
import { isDesignFrameFile } from "@zeros/protocol/design-path";
import { DESIGN_THEME_ID } from "./themes";

export const DESIGN_TOOL_LIMITS = {
  /** Lines and bytes one look returns; `after` reads on. */
  lookRows: 200,
  lookBytes: 8 * 1024,
  textChars: 60,
  valueChars: 120,
  findings: 50,
  creates: 20,
  edits: 100,
  pictures: 3,
  htmlChars: 256 * 1024,
  pictureSize: 1280,
  maxPictureSize: 2048,
  layoutSide: 16_384,
} as const;

/** Where something is in a design, as one string for the tools, the selection
 * and links in a chat: `Design/landing/` (a folder), `Design/landing/home.html`
 * (a frame), `Design/landing/home.html#title` (a layer) or
 * `Design/landing/#note-1` (a note, section or live page on the canvas). Paths
 * start at the agent's working folder, so its file tools take the same string
 * and several repositories stay apart. */
export interface DesignAddress {
  path: string;
  /** A layer's key from `designLayerKeys`, or a canvas item's id. */
  id?: string;
}

export function formatDesignAddress({ path, id }: DesignAddress): string {
  return id === undefined ? path : `${path}#${id}`;
}

/** Reads what an agent wrote. Its file tools also take `./` and, below its
 * working folder, an absolute path, so an address may start with either. */
export function parseDesignAddress(value: string, workingFolder?: string): DesignAddress | null {
  value = value.trim();
  if (/[\p{Cc}\\]/u.test(value)) return null;
  const root = workingFolder && `${workingFolder.replace(/\/+$/, "")}/`;
  if (root && value.startsWith(root)) value = value.slice(root.length);
  else if (value.startsWith("./")) value = value.slice(2);
  const frame = /^(.*?\.html)(?:#(.+))?$/i.exec(value);
  const item = frame ? null : /^(.*\/)#(.+)$/.exec(value);
  const path = frame?.[1] ?? item?.[1] ?? (value.endsWith("/") ? value : `${value}/`);
  const id = frame?.[2] ?? item?.[2];
  const parts = path.split("/");
  const last = parts.pop();
  if (!parts.every(part => part && part !== "." && part !== "..")) return null;
  if (frame ? !isDesignFrameFile(last) : item ? !isDesignCanvasItemId(id) : !value.endsWith("/") && value.includes("#")) return null;
  return id === undefined ? { path } : { path, id };
}

/** The address key of every layer, from their ids in file order: authored, or
 * derived for a layer without one. The first layer with an id has it as its
 * key; another one with the same id gets `id~2`, `id~3`, never a key another
 * layer already has. Derived ids and `~` keys last until the layer or its place
 * changes, so a change first saves its own id for every layer it touches. A key
 * stays one short word on one line: any other id is changed into one, and gives
 * way to a layer that really has that id. */
export function designLayerKeys(ids: readonly string[]): string[] {
  const words = ids.map(id => id.slice(0, DESIGN_TOOL_LIMITS.valueChars).replace(/[\s\p{C}\\]+/gu, "_") || "_");
  const taken = new Set(words);
  const first = new Map<string, number>();
  words.forEach((word, index) => { if (word === ids[index] && !first.has(word)) first.set(word, index); });
  words.forEach((word, index) => { if (!first.has(word)) first.set(word, index); });
  const copies = new Map<string, number>();
  return words.map((word, index) => {
    if (first.get(word) === index) return word;
    let copy = (copies.get(word) ?? 1) + 1;
    while (taken.has(`${word}~${copy}`)) copy++;
    copies.set(word, copy);
    return `${word}~${copy}`;
  });
}

const address = z.string().min(1).max(4096);
const theme = z.string().regex(DESIGN_THEME_ID).describe("Default: the theme the frame shows.");
const html = z.string().min(1).max(DESIGN_TOOL_LIMITS.htmlChars);
const at = z.enum(["start", "end", "before", "after"]).default("end").describe("start and end are inside.");
const pixels = z.number().finite();
const some = [(value: object) => Object.keys(value).length > 0, "Give at least one."] as const;
const box = z.object({ x: pixels, y: pixels, width: pixels.positive(), height: pixels.positive() }).partial().strict().refine(...some);
const attribute = z.string().regex(/^[A-Za-z_:][A-Za-z0-9_.:-]*$/).max(64)
  .refine(name => !/^(?:style|data-oid|on.*)$/i.test(name), "Use styles for CSS. A layer's id and event handlers cannot be set.");
const side = z.number().int().min(1).max(DESIGN_TOOL_LIMITS.layoutSide).optional();

const look = z.object({
  target: address.optional().describe("Default: every Design folder with its pages and frames, and what the person has selected."),
  depth: z.number().int().min(1).max(32).default(3).describe("Levels to open. +n counts what stays folded, L42 is the line in the file."),
  find: z.string().min(1).max(200).optional().describe("Only layers whose name, text, tag or component contains this, at any depth."),
  styles: z.boolean().optional().describe("Also the target's own computed layout, type, colors and spacing."),
  after: address.optional().describe("Read on, as the last line of a longer answer says."),
}).strict();

const picture = z.object({
  target: address.describe("A frame, or a layer to crop to."),
  theme: theme.optional(),
  width: side.describe("Lay the frame out this wide, to see a narrow screen. Default: its own size."),
  height: side,
  maxSize: z.number().int().min(64).max(DESIGN_TOOL_LIMITS.maxPictureSize).default(DESIGN_TOOL_LIMITS.pictureSize).describe("Longest side in pixels."),
}).strict();

const check = z.object({
  target: address.optional().describe("Default: every Design folder."),
  theme: theme.optional(),
}).strict();

const create = z.object({
  target: address.describe("The new frame's file."),
  html: html.optional(),
  from: address.optional().describe("Copy this frame or layer instead of html."),
  title: z.string().min(1).max(160).optional(),
  box: box.optional().describe("Default: beside the page's other frames."),
  component: z.string().min(1).max(63).optional().describe("Register as this component, placed as <zd-name>."),
}).strict().refine(value => (value.html === undefined) !== (value.from === undefined), "Give html or from.");

const edit = z.object({
  target: address,
  styles: z.record(z.string().regex(/^(?:--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/).max(128), z.string().max(4096).nullable()).refine(...some).optional().describe("CSS on this layer. null removes a property."),
  text: z.string().max(DESIGN_TOOL_LIMITS.htmlChars).optional(),
  attributes: z.record(attribute, z.string().max(4096).nullable()).refine(...some).optional().describe("Classes, or a component's controls. null removes one."),
  name: z.string().min(1).max(160).optional().describe("The name people see."),
  html: html.optional().describe("Replaces what is inside."),
  insert: z.object({ html, at }).strict().optional(),
  move: z.object({ to: address, at }).strict().optional().describe("A layer: to another layer or frame. A frame: to a page or a new file name."),
  box: box.optional().describe("Place and size on the canvas, for a frame or a note."),
  remove: z.literal(true).optional(),
}).strict().refine(value => {
  const actions = Object.keys(value).length - 1;
  return actions > 0 && (!value.remove || actions === 1) && (value.text === undefined || value.html === undefined);
}, "Give at least one change. remove stands alone, and text and html exclude each other.");

const change = z.object({
  create: z.array(create).min(1).max(DESIGN_TOOL_LIMITS.creates).optional(),
  edits: z.array(edit).min(1).max(DESIGN_TOOL_LIMITS.edits).optional().describe("Applied in order. An address means the design before this change, or what this change creates."),
  picture: z.boolean().default(true).describe("Answer with a picture of each changed frame, up to 3."),
  undo: z.string().min(1).max(128).optional().describe("A change id from an earlier answer, on its own. Takes back only what that change did, or nothing if someone changed one of those things since. An undo has an id too: undo it to redo."),
}).strict().refine(value => value.undo === undefined
  ? Boolean(value.create || value.edits)
  : !value.create && !value.edits, "Give create or edits, or undo on its own.");

export const DESIGN_TOOL_INPUTS = {
  design_look: look,
  design_picture: picture,
  design_check: check,
  design_change: change,
} as const;
export type DesignToolName = keyof typeof DESIGN_TOOL_INPUTS;
export type DesignToolInput<Name extends DesignToolName> = z.infer<(typeof DESIGN_TOOL_INPUTS)[Name]>;

const tool = (name: DesignToolName, readOnly: boolean, description: string) => {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(DESIGN_TOOL_INPUTS[name], { io: "input" });
  return {
    name,
    description,
    inputSchema: inputSchema as { type: "object"; [key: string]: unknown },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: false },
  };
};

export const DESIGN_TOOL_DEFINITIONS = [
  tool("design_look", true,
    "List a design's pages, frames and layers with their real sizes, one line each. A target is a path from your working folder: a page folder/, a frame's .html file, or file.html#layer."),
  tool("design_picture", true, "Take a picture of a frame or a layer as it renders."),
  tool("design_check", true, "List what is wrong in a design, worst first: broken markup, unknown classes and tokens, contrast, overflow, spacing."),
  tool("design_change", false,
    "Create frames and change layers by address, in one undo step for the person. The answer has a picture and what is wrong, so no look, picture or check is needed after it. An item that does not fit, or that someone changed since you last saw it, is skipped and named; the others land. Tokens, stylesheets and component options are files: edit those directly."),
];

/** One line of a look. */
export interface DesignLookRow {
  depth: number;
  /** What the target's address lacks: `#key` for a layer, `landing/home.html`
   * for a frame below a folder. The full address when there is no target. */
  label: string;
  tag?: string;
  /** Position in the frame (on the canvas for a frame) and rendered size. */
  box?: { x: number; y: number; width: number; height: number };
  name?: string;
  text?: string;
  component?: string;
  hidden?: boolean;
  selected?: boolean;
  /** Layers below this one that were not listed. */
  folded?: number;
  /** Where a layer's tag starts in the frame's file, as saved. */
  line?: number;
  /** The target's own, when `styles` is asked for. */
  styles?: Readonly<Record<string, string>>;
}

/** On one line, and cut. A value can be a whole picture as a data address. */
const short = (text: string, limit: number) => {
  const line = Array.from(text.slice(0, limit * 8).replace(/[\s\p{Cc}]+/gu, " ").trim());
  return line.length > limit || text.length > limit * 8 ? `${line.slice(0, limit - 1).join("")}…` : line.join("");
};
const quoted = (text: string) => JSON.stringify(short(text, DESIGN_TOOL_LIMITS.textChars));

export function formatDesignLookRow(row: DesignLookRow): string {
  const { box: place } = row;
  return " ".repeat(row.depth) + [
    row.label,
    row.tag,
    place && `${Math.round(place.x)},${Math.round(place.y)} ${Math.round(place.width)}x${Math.round(place.height)}`,
    row.name && `name=${quoted(row.name)}`,
    row.text && quoted(row.text),
    row.component && `component=${row.component}`,
    row.hidden && "hidden",
    row.selected && "selected",
    row.folded && `+${row.folded}`,
    row.line && `L${row.line}`,
    row.styles && `{${Object.entries(row.styles).map(([property, value]) => `${property}: ${short(value, DESIGN_TOOL_LIMITS.valueChars)}`).join("; ")}}`,
  ].filter(Boolean).join(" ");
}

/** The rows of a look that fit in one answer, as its lines. */
export function designLookLines(target: string, rows: readonly DesignLookRow[]): string[] {
  const size = (text: string) => new TextEncoder().encode(text).byteLength + 1;
  const lines: string[] = [];
  let bytes = target ? size(target) : 0;
  for (const row of rows.slice(0, DESIGN_TOOL_LIMITS.lookRows)) {
    const line = formatDesignLookRow(row);
    bytes += size(line);
    if (lines.length && bytes > DESIGN_TOOL_LIMITS.lookBytes) break;
    lines.push(line);
  }
  return lines;
}

/** The first line is the target's address, the rest are its rows. What a
 * person selects reaches the agent as this same text with `styles`, and counts
 * as seen, so a small change needs no look first. */
export function formatDesignLook(target: string, rows: readonly DesignLookRow[]): string {
  const address = target && parseDesignAddress(target);
  if (address) target = formatDesignAddress(address);
  const lines = designLookLines(target, rows);
  const last = rows[lines.length - 1]?.label ?? "";
  if (lines.length < rows.length) {
    const after = (address && last.startsWith("#") ? address.path : target) + last;
    lines.push(`${rows.length - lines.length} more: pass after=${JSON.stringify(after)}`);
  }
  return [...(target ? [target] : []), ...lines].join("\n");
}

// Answers may gain fields, so readers ignore the ones they do not know.
export const designFindingSchema = z.object({
  target: address,
  rule: z.string(),
  level: z.enum(["error", "warning"]),
  message: z.string(),
  fix: z.string().optional(),
  line: z.number().int().positive().optional(),
});
const findings = { findings: z.array(designFindingSchema).max(DESIGN_TOOL_LIMITS.findings), more: z.number().int().min(0) };

/** Comes with the picture itself, as a PNG. */
export const designPictureAnswerSchema = z.object({
  target: address,
  theme: z.string().nullable(),
  width: z.number(),
  height: z.number(),
  /** Picture pixels per design pixel. */
  scale: z.number(),
});

export const designCheckAnswerSchema = z.object({
  errors: z.number().int(),
  warnings: z.number().int(),
  ...findings,
  /** What could not be checked, and why. */
  note: z.string().optional(),
});

/** What is there now, by layer and property, where someone else changed it. */
const conflicts = z.array(z.object({ target: address, property: z.string(), current: z.string().nullable() }));

export const DESIGN_TOOL_ERRORS = {
  no_design_folder: "This workspace has no Design folder.",
  not_found: "Nothing is at that address now.",
  exists: "A file with that name is there already. Edit it, or choose another name.",
  needs_skipped: "It uses something from this change that was skipped.",
  look_first: "This conversation has not seen that frame yet. The answer includes it.",
  changed: "Someone changed the same thing since you last saw it.",
  git_conflict: "Git is in the middle of a merge.",
  not_allowed: "That part follows its component. Change a control or the component itself.",
  invalid: "The input does not fit.",
  busy: "The browser is busy. Try again.",
  unavailable: "Design is not available here.",
} as const;
export type DesignToolErrorCode = keyof typeof DESIGN_TOOL_ERRORS;

/** A refusal the agent reads: nothing was written. */
export class DesignAgentToolError extends Error {
  constructor(readonly code: DesignToolErrorCode, readonly target?: string, message: string = DESIGN_TOOL_ERRORS[code],
    readonly more: Pick<z.infer<typeof designToolErrorSchema>, "conflicts" | "look" | "skipped"> = {}) {
    super(message);
  }
}
const code = z.enum(Object.keys(DESIGN_TOOL_ERRORS) as [DesignToolErrorCode, ...DesignToolErrorCode[]]);

/** Items that did not land, by their place in the input: `edits[2]`. An item
 * lands whole or not at all, and takes the items that use it along. */
const skipped = z.array(z.object({ item: z.string(), code, message: z.string(), conflicts: conflicts.optional() }));

/** What a change did, for the agent, the chat's "show" and its "undo".
 * The same input again, right after its change in the same conversation, is an
 * agent that lost the answer: it gets that answer again with `repeated`, and
 * nothing is written twice. */
export const designChangeAnswerSchema = z.object({
  /** Undoes this change, in the conversation that got it and for the person. */
  change: z.string(),
  /** The agent turn it belongs to. A person can undo all of a turn's changes. */
  turn: z.string(),
  /** Every address here is saved in the design, so it outlives the turn. */
  touched: z.array(z.object({
    target: address,
    /** The address before this change, when it is a new one. */
    was: address.optional(),
    name: z.string(),
    kind: z.enum(["created", "changed", "moved", "removed"]),
  })),
  repeated: z.literal(true).optional(),
  skipped,
  ...findings,
  pictures: z.array(designPictureAnswerSchema).max(DESIGN_TOOL_LIMITS.pictures),
  /** The change landed, but this could not be pictured or checked: ask for it
   * with `design_picture` or `design_check`, and never repeat the change. */
  unfinished: z.array(z.object({ target: address, part: z.enum(["picture", "check"]), code, message: z.string() })).optional(),
});

/** A refusal, sent with `isError`: nothing at all was written. */
export const designToolErrorSchema = z.object({
  code,
  message: z.string(),
  target: address.optional(),
  conflicts: conflicts.optional(),
  /** For `look_first`: the frame as `design_look` shows it. */
  look: z.string().optional(),
  /** Each item's own reason, when several were given and none landed. */
  skipped: skipped.optional(),
});
