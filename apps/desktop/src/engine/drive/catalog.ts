import type { DriveEntry, DriveHit } from "../../shared/drive";
import { openZerosDb } from "../db/database";
import { pathKey } from "@zeros/protocol/drive/names";
import type { DriveFolders } from "./folders";
import { directoryNames } from "./tree";
import { githubName } from "./projects";

interface Project {
  id: string;
  name: string;
  remote: string | null;
  github: string | null;
  drive: string | null;
  repository: string | null;
  verified: string | null;
  files: number;
  bytes: number;
  changed: number | null;
}
export interface LocalDrive {
  entry: DriveEntry;
  drive: string | null;
  projects: string[];
}

// Project UUIDs exist before there is any Drive state. Never resolveDrive
// while browsing, as it binds projects and can merge existing Drives.
export function catalog() {
  const rows = openZerosDb()
    .prepare(
      `
 SELECT r.canonical_id id,r.name,r.remote_url remote,g.github_repository_id github,d.id drive,d.repository,d.github_id verified,
 coalesce(t.files,(SELECT count(*) FROM drive_files f WHERE f.drive_id=d.id AND f.deleted_at IS NULL)) files,
 coalesce(t.bytes,(SELECT coalesce(sum(v.bytes),0) FROM drive_files f JOIN drive_versions v ON v.id=f.newest_id WHERE f.drive_id=d.id AND f.deleted_at IS NULL)) bytes,
 coalesce(t.changed,(SELECT v.created_at FROM drive_files f JOIN drive_versions v ON v.id=f.newest_id WHERE f.drive_id=d.id ORDER BY f.change DESC LIMIT 1)) changed
 FROM repos r LEFT JOIN drive_projects p ON p.canonical_id=r.canonical_id
 LEFT JOIN drives d ON d.id=p.drive_id LEFT JOIN drive_totals t ON t.drive_id=d.id AND t.counter=d.counter
 LEFT JOIN github_repository_remotes g ON g.repo_id=r.id AND g.remote_name='origin'
 AND (g.remote_url=r.remote_url OR EXISTS(SELECT 1 FROM json_each(g.pending_urls) WHERE value=r.remote_url))
 WHERE r.hidden=0 AND r.root_path GLOB '/*' AND d.organization_id IS NULL AND (d.id IS NULL OR d.kind='project')
 AND NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.path=r.root_path AND (w.placement='cloud' OR w.organization_id IS NOT NULL))
 ORDER BY r.rowid`,
    )
    .all() as Project[];
  const groups = new Map<string, LocalDrive>();
  for (const row of rows) {
    const repo = githubName(row.remote);
    const linked = row.drive
      ? row
      : rows.find(
          (other) =>
            other.drive &&
            repo &&
            (row.github && other.verified ? row.github === other.verified : repo === other.repository),
        );
    const identity = linked?.drive ?? (row.github ? "github:" + row.github : repo ? "repository:" + repo : row.id);
    const group = groups.get(identity);
    if (group) {
      group.projects.push(row.id);
      continue;
    }
    const { drive, files, bytes, changed } = linked ?? row;
    const name = row.name || "Project";
    groups.set(identity, {
      entry: { id: row.id, kind: "project", name, owner: name, files, bytes, changed },
      drive,
      projects: [row.id],
    });
  }
  return [...groups.values()];
}

export async function findNames(drives: LocalDrive[], search: string, places: DriveFolders) {
  const needle = pathKey(search);
  const hits: DriveHit[] = [];
  const query = openZerosDb().prepare(`SELECT path FROM drive_files INDEXED BY drive_live_path
 WHERE drive_id=? AND deleted_at IS NULL AND instr(path_key,?)>0 ORDER BY path_key`);
  for (const { entry, drive } of drives) {
    if (!drive) continue;
    const folders = new Set<string>();
    for (const { path } of query.iterate(drive, needle) as Iterable<{ path: string }>) {
      let prefix = "";
      const parts = path.split("/");
      for (const [i, name] of parts.entries()) {
        prefix = prefix ? prefix + "/" + name : name;
        if (!pathKey(name).includes(needle)) continue;
        const folder = i < parts.length - 1;
        if (folder && folders.has(pathKey(prefix))) continue;
        if (folder) folders.add(pathKey(prefix));
        if (hits.length === 200) return { hits, more: true };
        hits.push({ id: entry.id, kind: folder ? "folder" : "file", path: prefix });
      }
    }
    for await (const path of directoryNames(places.finder(drive))) {
      if (folders.has(pathKey(path)) || !pathKey(path.split("/").at(-1)!).includes(needle)) continue;
      if (hits.length === 200) return { hits, more: true };
      hits.push({ id: entry.id, kind: "folder", path });
    }
  }
  return { hits, more: false };
}
