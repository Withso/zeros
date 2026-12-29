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
type Edit = Version & { turn_id: string; path: string; first_change: number };
export async function chatChanges(
  store: DriveStore,
  chat: string,
  turn?: string,
): Promise<DriveReply<{ changes: (DriveChatChange & { turnId: string })[] }>> {
  const db = openZerosDb();
  // Resolve the immutable save, not the merged head. A merge has two
  // writers, while its second parent is exactly this writer's input.
  const rows = db
    .prepare(
      `SELECT v.*,t.turn_id,t.first_change,f.path FROM drive_versions v
    CROSS JOIN drive_files f ON f.id=v.file_id
    CROSS JOIN drives d ON d.id=f.drive_id AND d.organization_id IS NULL
    CROSS JOIN drive_turns t ON t.chat_id=v.chat_id AND t.drive_id=d.id
      AND t.first_change=(SELECT max(first_change) FROM drive_turns
        WHERE chat_id=v.chat_id AND drive_id=d.id AND first_change<=v.change)
      AND t.last_change>=v.change
    WHERE v.chat_id=? AND (? IS NULL OR t.turn_id=?) AND v.kind NOT IN ('merged','beside')
    AND EXISTS (SELECT 1 FROM drive_projects p JOIN repos r ON r.canonical_id=p.canonical_id WHERE p.drive_id=d.id AND r.hidden=0)
    ORDER BY t.first_change,t.turn_id,v.file_id,v.change`,
    )
    .all(chat, turn ?? null, turn ?? null) as Edit[];
  const changes: (DriveChatChange & { turnId: string })[] = [];
  const mixed = db.prepare(`SELECT 1 FROM drive_additions WHERE file_id=? AND number=? AND
    (json_extract(snapshot,'$.chat_id') IS NOT ? OR json_extract(snapshot,'$.change')<?) LIMIT 1`);
  for (let i = 0; i < rows.length; ) {
    if (i % 64 === 0) await setImmediate();
    if (openDriveStore() !== store) return { available: false, reason: "off" };
    const first = rows[i];
    let end = i + 1;
    while (end < rows.length && rows[end].file_id === first.file_id && rows[end].turn_id === first.turn_id) end++;
    const edits = rows.slice(i, end);
    i = end;
    const last = edits.at(-1)!;
    if (edits.some((v) => v.kind === "added" && mixed.get(v.file_id, v.number, chat, v.first_change))) continue;
    if (edits.some((v, j) => j > 0 && (v.number !== edits[j - 1].number + 1 || v.parent_id !== edits[j - 1].id)))
      continue;
    const before =
      first.kind === "restored"
        ? store.byNumber(first.file_id, String(first.number - 1))
        : first.parent_id
          ? store.lookup(first.parent_id)
          : undefined;
    if (first.number > 1 && (!before || before.file_id !== first.file_id)) continue;
    if ((!before || before.kind === "deleted") && last.kind === "deleted") continue;
    changes.push({ ...describe(first.path, before, last), turnId: first.turn_id });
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
