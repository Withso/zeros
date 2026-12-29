import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import { batchEntry, batchRequest, bulkRequest } from "@zeros/protocol/drive/batch";
import { localLimits } from "@zeros/protocol/drive/rules";
import type { Entry, Writer } from "@zeros/protocol/drive/decide";
import { pathKey } from "@zeros/protocol/drive/names";
import { names, updateTotals } from "./projects";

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
    WHERE f.drive_id=? AND f.deleted_at IS NOT NULL AND s.request=?
    GROUP BY v.save_id ORDER BY max(f.change) DESC LIMIT 1`,
    )
    .get(drive, bulkRequest) as Deletion | undefined;
}

// Hold the Drive's queue while yielding between short SQLite transactions.
// The first chunk records the shared receipt with its counter. A restart can
// recover even a partly completed batch by the same save ID.
export async function batch(db: Db, drive: string, heads: Entry[], writer: Writer, restore: boolean, folder?: string) {
  const saveId = randomUUID();
  const result = {
    groupId: heads.length ? saveId : null,
    count: heads.length,
    besideCount: 0,
    beside: [] as string[],
  };
  if (!heads.length) return result;
  const view = names(db, drive);
  const request = batchRequest(view, heads.length, restore, localLimits);
  const now = Date.now();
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
      const {
        saved,
        result: outcome,
        path,
      } = batchEntry(view, head, restore, { writer, saveId, now, counter, id: randomUUID() });
      if (!saved) continue;
      if (path !== head.path) {
        result.besideCount++;
        if (result.beside.length < 20) result.beside.push(path);
      }
      replace.run(now, head.id);
      insert.run(saved);
      publish.run(path, pathKey(path), saved.id, restore ? null : now, saved.change, head.file_id);
      counter = saved.change;
      if (head === heads[0]) {
        receipt.run(saveId, drive, request, outcome, head.file_id, saved.id, now);
        if (folder) db.prepare("INSERT INTO drive_deleted_folders(save_id,folder) VALUES(?,?)").run(saveId, folder);
      }
    }
    advance.run(counter, drive);
    const direction = restore ? 1 : -1;
    updateTotals(
      db,
      drive,
      direction * chunk.length,
      direction * chunk.reduce((sum, head) => sum + head.bytes, 0),
      now,
      chunk.length,
    );
  });
  for (let i = 0; i < heads.length; i += 64) {
    if (i) await setImmediate();
    write(heads.slice(i, i + 64));
  }
  return result;
}
