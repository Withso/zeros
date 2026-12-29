import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { openZerosDb } from "../db/database";
import { openDriveStore, type DriveStore, type Entry, type Version } from "./store";
import { mergeLines, maxTextBytes } from "./merge";
import type { DriveChatChange, DriveReply } from "../../shared/drive";

function describe(path: string, before: Version | undefined, after: Version): DriveChatChange {
  return {
    path,
    fileId: after.file_id,
    before: before?.id ?? null,
    after: after.id,
    kind: after.kind === "deleted" ? "deleted" : !before || before.kind === "deleted" ? "added" : "changed",
  };
}
// A shared minute of appends has only one public version. Suppress it if
// anyone else contributed, or if part of it falls outside this answer.
export async function chatChanges(
  store: DriveStore,
  chat: string,
  from: number,
  to: number,
): Promise<DriveReply<{ changes: DriveChatChange[] }>> {
  const db = openZerosDb();
  const candidates = db
    .prepare(
      `SELECT DISTINCT f.id,f.path FROM drive_versions v
 JOIN drive_files f ON f.id=v.file_id JOIN drives d ON d.id=f.drive_id
 WHERE d.organization_id IS NULL AND v.chat_id=? AND v.created_at BETWEEN ? AND ?
 AND EXISTS(SELECT 1 FROM drive_projects p JOIN repos r ON r.canonical_id=p.canonical_id WHERE p.drive_id=d.id AND r.hidden=0)`,
    )
    .all(chat, from, to) as { id: string; path: string }[];
  const changes: DriveChatChange[] = [];
  const rows = db.prepare(
    "SELECT * FROM drive_versions WHERE file_id=? AND chat_id=? AND created_at BETWEEN ? AND ? ORDER BY number",
  );
  for (const [position, { id, path }] of candidates.entries()) {
    if (position % 50 === 0) await setImmediate();
    if (openDriveStore() !== store) return { available: false, reason: "off" };
    const edits = rows.all(id, chat, from, to) as Version[];
    const first = edits[0],
      last = edits.at(-1);
    if (
      !first ||
      !last ||
      edits.some(
        (v) =>
          v.chat_id !== chat ||
          v.kind === "beside" ||
          v.kind === "merged" ||
          (v.kind === "added" &&
            store
              .contributors(v)
              .some((c) => c.chat !== chat || c.additions.some((a) => a.when < from || a.when > to))),
      )
    )
      continue;
    const before = first.number > 1 ? store.byNumber(id, String(first.number - 1)) : undefined;
    // A gap could be a different writer, pruned history or a concurrent branch.
    if ((first.number > 1 && !before) || last.number - first.number + 1 !== edits.length) continue;
    if (edits.some((row, i) => row.kind === "saved" && row.parent_id !== ((i ? edits[i - 1] : before)?.id ?? null)))
      continue;
    if ((!before || before.kind === "deleted") && last.kind === "deleted") continue;
    changes.push(describe(path, before, last));
  }
  return { available: true, changes };
}

export async function undoChange(
  store: DriveStore,
  drive: string,
  head: Entry,
  beforeId: string | null,
  afterId: string,
): Promise<DriveReply<{ change: DriveChatChange }>> {
  const before = beforeId ? store.lookup(beforeId) : undefined,
    after = store.lookup(afterId);
  if (!after || after.file_id !== head.file_id || (beforeId && before?.file_id !== head.file_id))
    return { available: false, reason: "gone" };
  const conflict = { available: false, reason: "conflict" } as const;
  const person = { who: "person" } as const;
  let result;
  if (head.id === after.id) {
    result =
      !before || before.kind === "deleted"
        ? await store.delete(drive, head.file_id, head.id, person, randomUUID())
        : await store.restore(drive, before.id, person, randomUUID(), head.id);
  } else {
    if (
      !before ||
      before.kind === "deleted" ||
      after.kind === "deleted" ||
      head.deleted_at !== null ||
      Math.max(before.bytes, after.bytes, head.bytes) > maxTextBytes
    )
      return conflict;
    const [base, current, old] = await Promise.all([store.read(after.id), store.read(head.id), store.read(before.id)]);
    const merged = mergeLines(base, current, old);
    if (!merged) return conflict;
    result = await store.save(drive, head.path, merged, head.id, person, randomUUID(), undefined, "before-delete");
  }
  if (result.result === "refused") return { available: false, reason: result.code };
  if (!result.saved || result.result === "same") return conflict;
  return { available: true, change: describe(result.newest?.path ?? head.path, head, result.saved) };
}
