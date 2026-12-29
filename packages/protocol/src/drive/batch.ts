import { decide, type Entry, type Writer } from "./decide";
import { DriveError, Refusal } from "./names";
import { availableName, type Names, type Limits } from "./rules";

export function deletionTargets(live: Entry[], targets: { file: string; base: string }[]) {
  const expected = new Map(targets.map((t) => [t.file, t.base]));
  return live.filter((h) => expected.get(h.file_id) === h.id);
}

export function undoTargets(bin: Entry[], from: number, to: number) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || from > to)
    throw new DriveError("Choose a valid Drive counter range.");
  return bin.filter((h) => h.change >= from && h.change <= to);
}

export const bulkRequest = '["deleteMany"]';

export function batchRequest(view: Names, length: number, restore: boolean, limits: Limits) {
  if (restore && view.count() + length > limits.files)
    throw new Refusal("full", "Make space in the Drive before restoring these files.");
  return restore ? '["undo"]' : length > 20 ? bulkRequest : '["remove"]';
}

// Publish each row before asking for the next. A restored name can block
// another name in the same batch, including a parent folder.
export function batchEntry(
  view: Names,
  head: Entry,
  restore: boolean,
  inputs: {
    writer: Writer;
    saveId: string;
    now: number;
    counter: number;
    id: string;
  },
) {
  const { writer, saveId, now, counter, id } = inputs;
  const { saved, result } = decide({
    edit: restore ? { operation: "restore", original: head } : { operation: "delete", head },
    head,
    base: head.id,
    writer,
    saveId,
    now,
    counter,
    ids: { first: id, second: "", file: head.file_id },
  });
  const path = restore ? availableName(view, head.path, writer.author ?? writer.who, now) : head.path;
  return { saved, result, path };
}
