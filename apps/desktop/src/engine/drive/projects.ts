import { driveChanged } from "./events";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { githubRemoteIdentity } from "../db/projects";
import { parseGitHubRemote } from "../git/github";
import { beside, DriveError, Refusal, finderName, maxFiles, pathKey } from "./names";

type Db = Database.Database;
interface Identity {
  id: string;
  repository: string | null;
  github_id: string | null;
  organization_id: string | null;
  created_at: number;
  rowid: number;
}

function githubName(origin: string | null) {
  if (!origin) return null;
  try {
    const { owner, repo } = parseGitHubRemote(
      /^[\w.-]+\/[\w.-]+$/.test(origin) ? "https://github.com/" + origin : origin,
    );
    return (owner + "/" + repo).toLowerCase();
  } catch {
    return null;
  }
}

function hasRoom(db: Db, drive: string, extra: number) {
  const count = db
    .prepare("SELECT count(*) FROM drive_files WHERE drive_id=? AND deleted_at IS NULL")
    .pluck()
    .get(drive) as number;
  return count + extra <= maxFiles;
}

export function checkRoom(db: Db, drive: string) {
  if (!hasRoom(db, drive, 1)) throw new Refusal("full", "A Drive holds up to 10,000 files.");
}

export function availableName(db: Db, drive: string, path: string, author: string, time: number) {
  const exists = db.prepare("SELECT 1 FROM drive_files WHERE drive_id=? AND path_key=? AND deleted_at IS NULL");
  const folder = db.prepare(
    "SELECT 1 FROM drive_files WHERE drive_id=? AND path_key>=? AND path_key<? AND deleted_at IS NULL LIMIT 1",
  );
  const parts = path.split("/");
  let result = "";
  for (const [index, part] of parts.entries()) {
    const taken = (candidate: string) => {
      const key = pathKey(candidate);
      return !!exists.get(drive, key) || (index === parts.length - 1 && !!folder.get(drive, key + "/", key + "0"));
    };
    const next = result ? result + "/" + part : part;
    result = taken(next) ? beside(next, author, time, taken) : next;
  }
  return result;
}

function absorb(db: Db, keep: string, other: string) {
  const files = db
    .prepare("SELECT id,path FROM drive_files WHERE drive_id=? AND deleted_at IS NULL ORDER BY rowid")
    .all(other) as { id: string; path: string }[];
  if (!hasRoom(db, keep, files.length)) return false;
  const counter = db.prepare("SELECT counter FROM drives WHERE id=?").pluck().get(keep) as number;
  db.prepare(
    "UPDATE drive_versions SET change=change+? WHERE file_id IN (SELECT id FROM drive_files WHERE drive_id=?)",
  ).run(counter, other);
  db.prepare(`UPDATE drive_additions SET snapshot=json_set(snapshot,'$.change',json_extract(snapshot,'$.change')+?)
    WHERE file_id IN (SELECT id FROM drive_files WHERE drive_id=?)`).run(counter, other);
  db.prepare("UPDATE drive_files SET change=change+? WHERE drive_id=?").run(counter, other);
  db.prepare("UPDATE drives SET counter=counter+(SELECT counter FROM drives WHERE id=?) WHERE id=?").run(other, keep);
  db.prepare("UPDATE drive_turns SET first_change=first_change+?,last_change=last_change+? WHERE file_id IN (SELECT id FROM drive_files WHERE drive_id=?)")
    .run(counter, counter, other);
  db.prepare("UPDATE drive_saves SET drive_id=? WHERE drive_id=?").run(keep, other);
  const move = db.prepare("UPDATE drive_files SET drive_id=?, path=?, path_key=? WHERE id=?");
  for (const file of files) {
    const path = availableName(db, keep, file.path, "project", Date.now());
    move.run(keep, path, pathKey(path), file.id);
  }
  db.prepare("UPDATE drive_files SET drive_id=? WHERE drive_id=?").run(keep, other);
  db.prepare("UPDATE drive_projects SET drive_id=? WHERE drive_id=?").run(keep, other);
  // Keep the proof of ownership even after the old Finder folder is gone.
  // A sleeping workspace may still have that mark when it next opens.
  db.prepare("UPDATE drive_redirects SET drive_id=? WHERE drive_id=?").run(keep, other);
  db.prepare("INSERT INTO drive_redirects SELECT id,?,finder_name,finder_key FROM drives WHERE id=?").run(keep, other);
  db.prepare("DELETE FROM drives WHERE id=?").run(other);
  driveChanged();
  return true;
}

export function resolveDrive(
  db: Db,
  canonicalId: string,
  organization: string | null,
  pending: ReadonlyMap<string, Promise<void>>,
) {
  const project = db
    .prepare("SELECT root_path,remote_url,name FROM repos WHERE canonical_id=? AND hidden=0")
    .get(canonicalId) as { root_path: string; remote_url: string | null; name: string | null } | undefined;
  if (!project) throw new DriveError("This project is unavailable.");
  const bound = db
    .prepare("SELECT d.rowid,d.* FROM drives d JOIN drive_projects p ON p.drive_id=d.id WHERE p.canonical_id=?")
    .get(canonicalId) as Identity | undefined;
  if (bound && bound.organization_id !== organization) throw new DriveError("This project belongs to another owner.");
  if (bound && project.name)
    db.prepare("UPDATE drives SET name=? WHERE id=? AND name<>?").run(project.name, bound.id, project.name);
  const repository = githubName(project.remote_url);
  const verified = repository
    ? (githubRemoteIdentity(project.root_path, "origin", project.remote_url!)?.repositoryId ?? null)
    : null;
  // Changing origin is not permission to move existing files to an unrelated repository.
  if (
    bound &&
    (!repository ||
      (bound.github_id && verified && bound.github_id !== verified) ||
      (bound.repository && bound.repository !== repository && !(verified && verified === bound.github_id)))
  )
    return bound.id;
  const githubId = verified ?? bound?.github_id ?? null;
  const match =
    repository === null
      ? undefined
      : (db
          .prepare(
            `SELECT rowid,* FROM drives WHERE kind='project' AND organization_id IS ? AND
    (github_id=? OR (repository=? AND (github_id IS NULL OR ? IS NULL))) AND id<>?
    ORDER BY github_id=? DESC, created_at, rowid LIMIT 1`,
          )
          .get(organization, githubId, repository, githubId, bound?.id ?? "", githubId) as Identity | undefined);
  let id = bound?.id ?? match?.id;
  const name = project.name || "Project";
  if (bound && match) {
    const wait = pending.get(bound.id) ?? pending.get(match.id);
    if (wait) return { wait };
    const older =
      bound.created_at < match.created_at || (bound.created_at === match.created_at && bound.rowid < match.rowid);
    id = older ? bound.id : match.id;
    if (!absorb(db, id, older ? match.id : bound.id)) return bound.id;
  }
  if (!id) {
    id = randomUUID();
    const finder = finderName(
      name,
      (key) =>
        !!db
          .prepare("SELECT 1 FROM drives WHERE finder_key=? UNION ALL SELECT 1 FROM drive_redirects WHERE finder_key=?")
          .get(key, key),
    );
    db.prepare(
      `INSERT INTO drives(id, organization_id, github_id, repository, name, finder_name, finder_key, created_at)
      VALUES (?,?,?,?,?,?,?,?)`,
    ).run(id, organization, githubId, repository, name, finder, pathKey(finder), Date.now());
  } else {
    db.prepare("UPDATE drives SET github_id=coalesce(?,github_id), repository=coalesce(?,repository) WHERE id=?").run(
      githubId ?? match?.github_id ?? null,
      repository,
      id,
    );
  }
  if (!bound) db.prepare("INSERT INTO drive_projects(canonical_id,drive_id) VALUES (?,?)").run(canonicalId, id);
  return id;
}
