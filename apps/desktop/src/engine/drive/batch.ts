import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import { decide, type Entry, type Writer } from "./decide";
import { maxFiles, pathKey, Refusal } from "./names";
import { availableName } from "./projects";

type Db = Database.Database;
export interface Deletion {
  from: number;
  to: number;
  count: number;
  who: string;
  chat: string | null;
  when: number;
}

export function lastDeletion(db: Db, drive: string) {
  return db
    .prepare(
      `SELECT min(f.change) AS "from",max(f.change) AS "to",count(*) AS count,
    coalesce(v.author,v.who) AS who,v.chat_id AS chat,v.created_at AS "when"
    FROM drive_files f JOIN drive_versions v ON v.id=f.newest_id JOIN drive_saves s ON s.save_id=v.save_id
    WHERE f.drive_id=? AND f.deleted_at IS NOT NULL AND s.request='["deleteMany"]'
    GROUP BY v.save_id ORDER BY max(f.change) DESC LIMIT 1`,
    )
    .get(drive) as Deletion | undefined;
}

// Hold the Drive's queue while yielding between short SQLite transactions.
// The first chunk records the shared receipt with its counter. A restart can
// recover even a partly completed batch by the same save ID.
export async function batch(db: Db, drive: string, heads: Entry[], writer: Writer, restore: boolean) {
  const saveId = randomUUID();
  const result = {
    groupId: heads.length ? saveId : null,
    count: heads.length,
    besideCount: 0,
    beside: [] as string[],
  };
  if (!heads.length) return result;
  if (restore) {
    const live = db
      .prepare("SELECT count(*) FROM drive_files WHERE drive_id=? AND deleted_at IS NULL")
      .pluck()
      .get(drive) as number;
    if (live + heads.length > maxFiles)
      throw new Refusal("full", "Make space in the Drive before restoring these files.");
  }
  const now = Date.now();
  const request = restore ? '["undo"]' : heads.length > 20 ? '["deleteMany"]' : '["remove"]';
  const insert =
    db.prepare(`INSERT INTO drive_versions(id,file_id,number,sha256,bytes,parent_id,second_parent_id,kind,who,author,chat_id,workspace_id,created_at,replaced_at,change,save_id,machine_id)
    VALUES (@id,@file_id,@number,@sha256,@bytes,@parent_id,@second_parent_id,@kind,@who,@author,@chat_id,@workspace_id,@created_at,@replaced_at,@change,@save_id,@machine_id)`);
  const replace = db.prepare("UPDATE drive_versions SET replaced_at=? WHERE id=?");
  const publish = db.prepare("UPDATE drive_files SET path=?,path_key=?,newest_id=?,deleted_at=?,change=? WHERE id=?");
  const advance = db.prepare("UPDATE drives SET counter=? WHERE id=?");
  const receipt = db.prepare(
    "INSERT INTO drive_saves(save_id,drive_id,request,result,file_id,saved_id,created_at) VALUES(?,?,?,?,?,?,?)",
  );
  let counter = db.prepare("SELECT counter FROM drives WHERE id=?").pluck().get(drive) as number;
  const write = db.transaction((chunk: Entry[]) => {
    for (const head of chunk) {
      const { saved, result: outcome } = decide({
        edit: restore ? { operation: "restore", original: head } : { operation: "delete", head },
        head,
        base: head.id,
        writer,
        saveId,
        now,
        counter,
        ids: { first: randomUUID(), second: "", file: head.file_id },
      });
      if (!saved) continue;
      const path = restore ? availableName(db, drive, head.path, writer.author ?? writer.who, now) : head.path;
      if (path !== head.path) {
        result.besideCount++;
        if (result.beside.length < 20) result.beside.push(path);
      }
      replace.run(now, head.id);
      insert.run(saved);
      publish.run(path, pathKey(path), saved.id, restore ? null : now, saved.change, head.file_id);
      counter = saved.change;
      if (head === heads[0]) receipt.run(saveId, drive, request, outcome, head.file_id, saved.id, now);
    }
    advance.run(counter, drive);
  });
  for (let i = 0; i < heads.length; i += 64) {
    if (i) await setImmediate();
    write(heads.slice(i, i + 64));
  }
  return result;
}
