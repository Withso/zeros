export interface Writer {
  who: "person" | "agent" | "app";
  person?: string | null;
  author?: string;
  chatId?: string;
  workspaceId?: string;
  machineId?: string;
}
export interface Content {
  sha256: string;
  bytes: number;
}
export interface Version extends Content {
  id: string;
  file_id: string;
  number: number;
  kind: "added" | "saved" | "merged" | "beside" | "deleted" | "restored";
  parent_id: string | null;
  second_parent_id: string | null;
  who: Writer["who"];
  person?: string | null;
  author: string | null;
  chat_id: string | null;
  workspace_id: string | null;
  machine_id: string | null;
  created_at: number;
  replaced_at: number | null;
  change: number;
  save_id: string;
  groupId?: string;
  groupFolder?: string;
}
export interface Entry extends Version {
  path: string;
  deleted_at: number | null;
}
export type Outcome = "saved" | "same" | "merged" | "both" | "deleted" | "kept";
export interface Decision {
  result: Outcome;
  rows: Version[];
  saved: Version | null;
}
export type Edit =
  | { operation: "save"; content: Content; start?: Version; prior?: Version; merged?: Content }
  | { operation: "add"; content: Content; group?: { started: number; baseBytes: number } }
  | { operation: "delete"; head: Entry }
  | { operation: "restore"; original: Version };
interface Input {
  edit: Edit;
  head?: Entry;
  writer: Writer;
  base: string | null;
  saveId: string;
  now: number;
  counter: number;
  ids: { file: string; first: string; second: string };
}

export function extendsGroup(edit: Extract<Edit, { operation: "add" }>, now: number) {
  return (
    !!edit.group &&
    now >= edit.group.started &&
    now - edit.group.started < 60000 &&
    edit.content.bytes - edit.group.baseBytes <= 256 * 1024
  );
}

// The caller supplies all external inputs, including the order and identities.
export function decide({ edit, head, writer, base, saveId, now, counter, ids }: Input): Decision {
  const rows: Version[] = [];
  const append = (kind: Version["kind"], content: Content, parent: string | null, second: string | null = null) => {
    const beside = kind === "beside" && parent === head?.id ? head : null;
    const row: Version = {
      id: rows.length ? ids.second : ids.first,
      file_id: kind === "beside" ? ids.file : (head?.file_id ?? ids.file),
      number: kind === "beside" ? 1 : (head?.number ?? 0) + (kind === "merged" ? 2 : 1),
      sha256: content.sha256,
      bytes: content.bytes,
      kind,
      parent_id: parent,
      second_parent_id: second,
      who: beside ? beside.who : writer.who,
      ...(writer.person !== undefined && { person: beside ? (beside.person ?? null) : writer.person }),
      author: beside ? beside.author : (writer.author ?? null),
      chat_id: beside ? beside.chat_id : (writer.chatId ?? null),
      workspace_id: beside ? beside.workspace_id : (writer.workspaceId ?? null),
      machine_id: beside ? beside.machine_id : (writer.machineId ?? null),
      created_at: now,
      replaced_at: null,
      save_id: saveId,
      change: counter + rows.length + 1,
    };
    rows.push(row);
    return row;
  };
  if (edit.operation === "add") {
    const saved = append("added", edit.content, head?.id ?? null);
    if (head && extendsGroup(edit, now)) {
      saved.number = head.number;
      saved.parent_id = head.parent_id;
    }
    return { result: "saved", rows, saved };
  }
  if (edit.operation === "delete") {
    if (edit.head.deleted_at !== null || edit.head.id !== base) return { result: "kept", rows, saved: null };
    return { result: "deleted", rows, saved: append("deleted", edit.head, base) };
  }
  if (edit.operation === "restore") return { result: "saved", rows, saved: append("restored", edit.original, base) };
  if (head?.deleted_at === null) {
    if (head.sha256 === edit.content.sha256) return { result: "same", rows, saved: head };
    if (head.sha256 !== edit.start?.sha256) {
      if (edit.prior) return { result: "same", rows, saved: edit.prior };
      // A late delivery with an expired start cannot displace a live file.
      if (base !== null && !edit.start) return { result: "both", rows, saved: append("beside", edit.content, base) };
      if (head.id !== base) {
        if (edit.merged) {
          const saved = append("saved", edit.content, base);
          saved.replaced_at = now;
          append("merged", edit.merged, head.id, saved.id);
          return { result: "merged", rows, saved };
        }
        append("beside", head, head.id);
        return { result: "both", rows, saved: append("saved", edit.content, base) };
      }
    }
  }
  return { result: "saved", rows, saved: append("saved", edit.content, base) };
}
