import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { openZerosDb } from "../db/database";
import type { Entry, Version } from "@zeros/protocol/drive/decide";
import { openDriveStore, type DriveStore } from "./store";
import { mergeLines, maxTextBytes } from "@zeros/protocol/drive/merge";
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
type Edit = Version & { turn_id: string; path: string; first_change: number; last_change: number };
export const turnChangesQuery = `SELECT v.*,t.turn_id,t.first_change,t.last_change,f.path FROM drive_turns t
    CROSS JOIN drive_versions v ON v.file_id=t.file_id AND v.number=t.number AND (v.kind='added' OR (v.chat_id=t.chat_id AND v.change BETWEEN t.first_change AND t.last_change))
    JOIN drive_files f ON f.id=t.file_id
    JOIN drives d ON d.id=f.drive_id AND d.organization_id IS NULL
    WHERE t.chat_id=? AND (? IS NULL OR t.turn_id=?) AND v.kind NOT IN ('merged','beside')
    AND EXISTS (SELECT 1 FROM drive_projects p JOIN repos r ON r.canonical_id=p.canonical_id WHERE p.drive_id=d.id AND r.hidden=0)
    ORDER BY t.first_change,t.turn_id,v.file_id,v.change`;
export async function chatChanges(
  store: DriveStore,
  chat: string,
  turn?: string,
): Promise<DriveReply<{ changes: (DriveChatChange & { turnId: string })[] }>> {
  const db = openZerosDb();
  // Resolve the immutable save, not the merged head. A merge has two
  // writers, while its second parent is exactly this writer's input.
  const rows = db.prepare(turnChangesQuery).all(chat, turn ?? null, turn ?? null) as Edit[];
  const changes: (DriveChatChange & { turnId: string })[] = [];
  const pieces = db.prepare("SELECT snapshot FROM drive_additions WHERE file_id=? AND number=? ORDER BY bytes").pluck();
  const groups = new Map<string, Version[]>();
  // A minute has one history number. Each append still has its own immutable
  // prefix, including the exact bytes the next writer started from.
  function interval(row: Edit): Version | undefined {
    if (row.kind !== "added") return row;
    let group = groups.get(row.id);
    if (!group) {
      group = (pieces.all(row.file_id, row.number) as string[]).map((s) => JSON.parse(s) as Version);
      groups.set(row.id, group);
    }
    let first = -1,
      last = -1;
    for (const [i, piece] of group.entries()) {
      if (piece.change > row.last_change) break;
      if (piece.change < row.first_change || piece.chat_id !== chat) continue;
      if (first < 0) first = i;
      if (last >= 0 && last !== i - 1) return;
      last = i;
    }
    if (last < 0) return;
    return { ...group[last], parent_id: first ? group[first - 1].id : row.parent_id };
  }
  for (let i = 0; i < rows.length; ) {
    if (i % 64 === 0) await setImmediate();
    if (openDriveStore() !== store) return { available: false, reason: "off" };
    const row = rows[i];
    let end = i + 1;
    while (end < rows.length && rows[end].file_id === row.file_id && rows[end].turn_id === row.turn_id) end++;
    const edits = rows
      .slice(i, end)
      .map(interval)
      .filter((v): v is Version => !!v);
    const complete = edits.length === end - i;
    i = end;
    if (!complete) continue;
    const first = edits[0],
      last = edits.at(-1)!;
    if (edits.some((v, j) => j > 0 && (v.number !== edits[j - 1].number + 1 || v.parent_id !== edits[j - 1].id)))
      continue;
    const before =
      first.kind === "restored"
        ? store.byNumber(first.file_id, String(first.number - 1))
        : first.parent_id
          ? store.lookup(first.parent_id)
          : undefined;
    if ((first.number > 1 || first.parent_id) && (!before || before.file_id !== first.file_id)) continue;
    if ((!before || before.kind === "deleted") && last.kind === "deleted") continue;
    changes.push({ ...describe(row.path, before, last), turnId: row.turn_id });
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
      (!before && (after.kind !== "added" || after.number !== 1)) ||
      before?.kind === "deleted" ||
      after.kind === "deleted" ||
      head.deleted_at !== null ||
      Math.max(before?.bytes ?? 0, after.bytes, head.bytes) > maxTextBytes
    )
      return conflict;
    const [base, current, old] = await Promise.all([
      store.read(after.id),
      store.read(head.id),
      before ? store.read(before.id) : Buffer.alloc(0),
    ]);
    const tail = current.subarray(base.length);
    const merged =
      after.kind === "added" && current.subarray(0, base.length).equals(base)
        ? Buffer.concat(old.length && old.at(-1) !== 10 && tail.length ? [old, Buffer.from("\n"), tail] : [old, tail])
        : mergeLines(base, current, old);
    if (!merged) return conflict;
    result = await store.save(drive, head.path, merged, head.id, person, randomUUID(), undefined, "before-delete");
  }
  if (result.result === "refused") return { available: false, reason: result.code };
  if (!result.saved || result.result === "same") return conflict;
  return { available: true, change: describe(result.newest?.path ?? head.path, head, result.saved) };
}
