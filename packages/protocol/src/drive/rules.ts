import {
  decide,
  extendsGroup,
  type Content,
  type Edit,
  type Entry,
  type Outcome,
  type Version,
  type Writer,
} from "./decide";
import { mergeLines, maxTextBytes } from "./merge";
import { beside, checkPath, DriveError, maxFiles, maxBytes, pathKey, Refusal, type RefusalCode } from "./names";

export interface Limits {
  files: number;
  bytes: number;
  textBytes: number;
}
export const localLimits: Limits = { files: maxFiles, bytes: maxBytes, textBytes: maxTextBytes };
export interface Receipt {
  drive_id: string;
  request: string;
  result: Outcome;
  file_id: string;
  saved_id: string | null;
}
export interface AppendGroup {
  started: number;
  baseHash: string | null;
  baseBytes: number;
}
export interface Names {
  count(): number;
  taken(key: string, includeFolders: boolean): boolean;
}
// head and fileAt see only the requested Drive. A version may come from
// a global index, so resolve its owner through head before using it.
export interface DriveView extends Names {
  renamed?(file: string, key: string, since: number): boolean;
  fileAt(key: string): Entry | undefined;
  head(fileId: string): Entry | undefined;
  version(id: string): Version | undefined;
  save(id: string, request: string, drive: string): Receipt | undefined;
  prior(fileId: string, base: string | null, hash: string): Version | undefined;
  group(head: Entry): AppendGroup;
}
export type Operation = { drive: string; writer: Writer; saveId: string } & (
  | { operation: "save"; path: string; base: string | null; content: Content; mode?: "explicit" | "before-delete" }
  | { operation: "add"; path: string; content: Content }
  | { operation: "delete"; file: string; base: string; groupId?: string; groupFolder?: string }
  | { operation: "restore"; id: string }
);

export type Answer = { replaced?: Entry; beside?: Entry; newest: Entry | null; saved: Version | null } & (
  | { result: Outcome }
  | { result: "refused"; code: RefusalCode }
);

export interface Prepared {
  op: Operation;
  request: string;
  path: string;
  head?: Entry;
  base: string | null;
  start?: Version;
  prior?: Version;
  group?: AppendGroup;
  merge?: { start: Version; current: Entry };
  read?: Version;
  limits: Limits;
}

export interface Addition {
  fragment: Uint8Array;
  baseHash: string | null;
  baseBytes: number;
}
export interface Inputs {
  now: number;
  ids: { file: string; first: string; second: string };
  counter: number;
  combined?: Content;
  fragment?: Uint8Array;
}

export function availableName(view: Names, path: string, author: string, time: number) {
  const parts = path.split("/");
  let result = "";
  for (const [index, part] of parts.entries()) {
    const taken = (candidate: string) => view.taken(pathKey(candidate), index === parts.length - 1);
    const next = result ? result + "/" + part : part;
    result = taken(next) ? beside(next, author, time, taken) : next;
  }
  return result;
}

function requestFor(op: Operation) {
  switch (op.operation) {
    case "save":
      return JSON.stringify(["save", op.path, op.base, op.content.sha256]);
    case "add":
      return JSON.stringify(["add", op.path, op.content.sha256]);
    case "delete":
      return JSON.stringify(
        op.groupId ? ["delete", op.file, op.base, op.groupId, op.groupFolder] : ["delete", op.file, op.base],
      );
    case "restore":
      return JSON.stringify(["restore", op.id]);
  }
}

export function isSaveId(id: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

// The receipt identifies the original save. A retry also sees the current head.
export function replay(view: DriveView, op: Pick<Operation, "saveId" | "drive">, request: string): Answer | undefined {
  if (!isSaveId(op.saveId)) throw new TypeError("Use a random UUID for each save.");
  const done = view.save(op.saveId, request, op.drive);
  if (!done) return;
  if (done.drive_id !== op.drive || done.request !== request)
    throw new Refusal("reused", "This save identifier was already used.");
  const saved = done.saved_id ? view.version(done.saved_id) : undefined;
  return { result: done.result, newest: view.head(done.file_id) ?? null, saved: saved ?? null };
}

function checkRoom(view: Names, limits: Limits) {
  if (view.count() >= limits.files)
    throw new Refusal("full", limits.files === maxFiles ? "A Drive holds up to 10,000 files." : "This Drive is full.");
}

export function checkSize(operation: "save" | "add", bytes: number, limits: Limits) {
  if (bytes > limits.bytes || (operation === "add" && bytes > limits.textBytes))
    throw new Refusal(
      "size",
      operation === "add"
        ? "Begin a new file."
        : limits.bytes === maxBytes
          ? "Drive files can be at most 100 MB."
          : "This file is too large.",
    );
}

// The adapter serializes one Drive from prepare through publication. Only
// contents listed by read or merge need to be fetched between the two steps.
export function prepare(view: DriveView, op: Operation, now: number, limits: Limits): Prepared | { answer: Answer } {
  if (op.operation === "save" || op.operation === "add") {
    checkSize(op.operation, op.content.bytes, limits);
    op = { ...op, path: checkPath(op.path) };
  }
  const request = requestFor(op);
  const answer = replay(view, op, request);
  if (answer) return { answer };
  const common = { op, request, limits };
  if (op.operation === "restore") {
    const read = view.version(op.id);
    if (!read) throw new Refusal("gone", "This version is no longer available.");
    const head = view.head(read.file_id);
    if (!head) throw new Refusal("gone", "This file is no longer available.");
    return { ...common, head, path: head.path, base: op.id, read };
  }
  if (op.operation === "delete") {
    const head = view.head(op.file);
    if (!head) throw new Refusal("gone", "This file is no longer available.");
    return {
      ...common,
      head,
      path: head.path,
      base: op.base,
      read: head.id === op.base && head.kind === "added" ? head : undefined,
    };
  }
  const { path, writer, content } = op;
  const key = pathKey(path);
  if (op.operation === "add") {
    const head = view.fileAt(key);
    if (!head && availableName(view, path, writer.author ?? writer.who, now) !== path)
      throw new Refusal("taken", "Choose another name.");
    if (head && head.bytes >= Math.min(limits.bytes, limits.textBytes)) throw new Refusal("size", "Begin a new file.");
    return {
      ...common,
      head,
      path,
      base: null,
      read: head,
      group: head?.kind === "added" ? view.group(head) : undefined,
    };
  }
  const { mode, base } = op;
  if (mode === "explicit" && !base && view.fileAt(key)) throw new Refusal("taken", "The Drive already has this file.");
  if (mode === "before-delete") {
    const current = view.fileAt(key);
    if (current?.id !== base) return { answer: { result: "kept", saved: null, newest: current ?? null } };
  }
  const candidate = base ? view.version(base) : undefined;
  const owner = candidate && view.head(candidate.file_id);
  // The original request stays byte-for-byte replayable. Only a known
  // former path of this file can redirect an edit with an older base.
  const moved =
    owner &&
    candidate &&
    owner.deleted_at === null &&
    pathKey(owner.path) !== key &&
    view.renamed?.(owner.file_id, key, candidate.change);
  const start = owner && (pathKey(owner.path) === key || moved) ? candidate : undefined;
  const head = start ? owner : view.fileAt(key);
  if (!head) {
    checkRoom(view, limits);
    if (availableName(view, path, writer.author ?? writer.who, now) !== path)
      throw new Refusal("taken", "Another file or folder already uses this path.");
  }
  const prior = head && view.prior(head.file_id, base, content.sha256);
  const merge =
    head?.deleted_at === null &&
    head.id !== base &&
    head.sha256 !== content.sha256 &&
    !prior &&
    start &&
    start.kind !== "deleted" &&
    start.sha256 !== head.sha256 &&
    Math.max(start.bytes, head.bytes, content.bytes) <= limits.textBytes
      ? { start, current: head }
      : undefined;
  return { ...common, head, path: moved ? owner.path : path, base, start, prior, merge };
}

export function combine(prepared: Prepared, incoming: Uint8Array, current?: Uint8Array, original?: Uint8Array) {
  const { op, limits, merge } = prepared;
  if (op.operation === "add") {
    if (!current && prepared.read) throw new DriveError("Missing file for addition.");
    const previous = current ?? new Uint8Array();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      decoder.decode(previous);
      decoder.decode(incoming);
    } catch {
      throw new Refusal("text", "Choose a UTF-8 text file.");
    }
    if (previous.includes(0) || incoming.includes(0)) throw new Refusal("text", "Choose a UTF-8 text file.");
    const before = previous.length && previous.at(-1) !== 10 ? 1 : 0;
    const after = incoming.at(-1) === 10 ? 0 : 1;
    const length = previous.length + before + incoming.length + after;
    checkSize("add", length, limits);
    const bytes = new Uint8Array(length);
    bytes.set(previous);
    if (before) bytes[previous.length] = 10;
    bytes.set(incoming, previous.length + before);
    if (after) bytes[length - 1] = 10;
    return { bytes, fragment: bytes.subarray(previous.length) };
  }
  if (merge && original && current) {
    const bytes = mergeLines(original, current, incoming);
    if (bytes && bytes.length <= limits.bytes) return { bytes, fragment: undefined };
  }
}

// A closed group may become a standalone base or be copied beside an
// incoming edit. Fetch these bytes before entering the publication transaction.
export function needsGroupSnapshot(prepared: Prepared, combined: Content | undefined, now: number) {
  const { op, head, group, base } = prepared;
  if (head?.kind !== "added") return false;
  if (op.operation === "add" && combined) return !extendsGroup({ operation: "add", content: combined, group }, now);
  return op.operation === "save" && head.id !== base && !combined && head.sha256 !== op.content.sha256;
}

export function complete(view: DriveView, prepared: Prepared, inputs: Inputs) {
  const { op, request, head, path, limits, base, start, prior, group, read } = prepared;
  const { drive, writer, saveId } = op;
  const { now, combined, fragment, ids, counter } = inputs;
  let edit: Edit;
  let addition: Addition | undefined;
  let extend = false;
  switch (op.operation) {
    case "save":
      edit = { operation: "save", start, prior, content: op.content, merged: combined };
      break;
    case "delete":
      edit = { operation: "delete", head: head! };
      break;
    case "restore":
      edit = { operation: "restore", original: read! };
      break;
    case "add":
      if (!combined || !fragment) throw new DriveError("Missing addition.");
      edit = { operation: "add", content: combined, group };
      extend = extendsGroup(edit, now);
      addition = {
        fragment,
        baseHash: extend ? group!.baseHash : (head?.sha256 ?? null),
        baseBytes: extend ? group!.baseBytes : (head?.bytes ?? 0),
      };
      break;
  }
  const { rows, saved, result } = decide({ head, writer, base, saveId, edit, now, ids, counter });
  const paths = new Map<string, string>();
  if (rows.length && head?.deleted_at != null) {
    checkRoom(view, limits);
    paths.set(head.file_id, availableName(view, head.path, writer.author ?? writer.who, now));
  }
  for (const row of rows) {
    if (row.number !== 1 || extend) continue;
    checkRoom(view, limits);
    paths.set(
      row.file_id,
      row.kind === "beside"
        ? availableName(view, path, row.author ?? row.who, row.parent_id === head!.id ? head!.created_at : now)
        : path,
    );
  }
  const receipt: Receipt = {
    drive_id: drive,
    request,
    result,
    file_id: head?.file_id ?? saved!.file_id,
    saved_id: saved?.id ?? null,
  };
  const explicit = op.operation === "save" && op.mode === "explicit";
  const replaced = explicit && result === "saved" && head?.deleted_at === null ? head : undefined;
  const besideId = explicit && result === "both" ? rows[0].file_id : undefined;
  return { rows, paths, saved, result, receipt, addition, extend, replaced, besideId };
}

export function planRename(
  view: Names,
  path: string,
  name: string,
  folder: boolean,
  members: readonly { id: string; path: string }[],
  counter: number,
) {
  const target = renameTarget(view, path, name, folder, members.length);
  const moves = members.map((row) => target.move(row, ++counter));
  return { path: target.path, moves, counter };
}

export function renameTarget(view: Names, path: string, name: string, folder: boolean, count: number) {
  const from = pathKey(checkPath(path));
  if (name.includes("/") || (!folder && ["memory.md", "agents.md"].includes(from)))
    throw new Refusal("name", "This name cannot be changed.");
  const to = checkPath(path.slice(0, path.lastIndexOf("/") + 1) + name);
  const key = pathKey(to);
  if (!folder && !count) throw new Refusal("gone", "The file has moved.");
  if (key !== from && view.taken(key, true)) throw new Refusal("taken", "Another file or folder uses this name.");
  const depth = path.split("/").length;
  function move(row: { id: string; path: string }, change: number) {
    const oldKey = pathKey(row.path);
    if (folder ? !oldKey.startsWith(from + "/") : oldKey !== from) throw new Refusal("gone", "The file has moved.");
    const next = folder ? checkPath(to + "/" + row.path.split("/").slice(depth).join("/")) : to;
    return { file: row.id, oldKey, path: next, key: pathKey(next), change };
  }
  return { path: to, move };
}

// Consume newest-first batches. A page boundary must never split a stretch
// of typing. The cursor is the oldest raw version included in the last row.
export function historyPage(limit: number) {
  const rows: Version[] = [];
  let previous: Version | undefined;
  const typing = (v: Version) => v.kind === "saved" && v.who === "person" && !v.chat_id;
  function accept(version: Version) {
    const newest = rows.at(-1);
    const continuing =
      previous &&
      newest &&
      typing(previous) &&
      typing(version) &&
      previous.person === version.person &&
      previous.author === version.author &&
      previous.number === version.number + 1 &&
      previous.created_at - version.created_at < 600_000 &&
      newest.created_at - version.created_at < 3_600_000;
    if (!continuing) {
      if (rows.length === limit) return false;
      rows.push(version);
    }
    previous = version;
    return true;
  }
  return { rows, accept };
}
