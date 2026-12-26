import { openZerosDb } from "./index";

export interface Names { title: string | null; chats: string | null; status: string | null }

/** The name and status of every workspace in `from` (its alias is `w`) and of its chats, by the column `id`. Only to tell that one changed. */
export function workspaceNames(id: "id" | "canonical_id", from = "FROM workspaces w"): Map<string, Names> {
  const rows = openZerosDb().prepare(`SELECT w.${id} AS id, w.title AS title, w.status AS status, (SELECT group_concat(c.id || ' ' || coalesce(c.title, ''), char(10))
    FROM chats c WHERE c.folder = w.path AND c.archived = 0 AND c.kind IS NOT 'terminal') AS chats ${from}`).all() as (Names & { id: string })[];
  return new Map(rows.map(({ id, ...names }) => [id, names]));
}

/** Moves with every write of this process and of any other. The change feed's own number stays where it is when a workspace is renamed. */
export function written(): string {
  const db = openZerosDb();
  const others = db.prepare("PRAGMA data_version").get() as { data_version: number };
  const own = db.prepare("SELECT total_changes() AS n").get() as { n: number };
  return `${others.data_version} ${own.n}`;
}
