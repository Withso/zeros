import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import { PAUSED } from "../../remote-hosts/pause.js";
import { PERSON_MAY_CONNECT } from "../../remote-hosts/staff.js";
import { localUserAuthority } from "../local-commands/devices.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "../workspace-access.js";
import {
  compareFileLinkPaths, FILE_LINK_LIMITS, FileLinkPathSchema, FileLinkStatusSchema, FileLinkViewSchema,
  type FileLinkRepository, type FileLinkRole, type FileLinkSkip, type FileLinkStatus, type FileLinkStatusWaiting, type FileLinkStopCode, type FileLinkView,
} from "./contract.js";

/** Links a person keeps in all, stopped ones included. */
const TOTAL_PER_PERSON = 50;
const notFound = () => new HttpError(404, "not_found", "File link not found");
const PERSON_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 7344)) /*lock_purpose='cloud-v2-file-link-person'*/";

/** A link's workspace, aliased w, still the link's to copy: the creator's own personal workspace in the link's
 * organization, live, not being deleted, with the creator's live membership and role. An archived one waits, as a stopped one. */
const LINK_ACCESS = `w.org_id=l.org_id AND w.creator_user_id=l.creator_user_id AND w.execution_mode<>'active' AND w.bot_parent IS NULL
  AND (w.private_owner_user_id IS NULL OR w.private_owner_user_id=l.creator_user_id)
  AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS} AND ${PERSON_MAY_CONNECT("l.creator_user_id")}`;
/** The repository a side names is still the workspace's at that position, under that folder, with that id; a side that
 * names none is a single-repository workspace. */
const repositoryHeld = (position: string, id: string, folder: string) => `(CASE WHEN ${position} IS NULL THEN w.folder IS NULL
  ELSE w.folder IS NOT NULL AND EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories r
    LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
    WHERE r.workspace_id=w.id AND r.position=${position} AND coalesce(r.repository_id,s.repository_id)=${id} AND r.folder=${folder}) END)`;
const RUNS = "w.state='running' AND w.archived_at IS NULL";
const runs = (link: string, name: "source" | "destination") => `EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=${link}.${name}_workspace_id AND ${RUNS})`;
const side = (name: "source" | "destination") => `(SELECT json_build_object('running',${RUNS},'access',${LINK_ACCESS},
    'repository',${repositoryHeld(`l.${name}_position`, `l.${name}_repository_id`, `l.${name}_folder`)},
    'bootId',w.worker_boot_id,'accessEpoch',w.access_epoch::text)
  FROM cloud_v2_workspaces w WHERE w.id=l.${name}_workspace_id)`;

type StoredWaiting = "worker_unsupported" | "git_busy" | "worker_error";
type PathRow = { path: string; confirmed: string | null; sending: string | null; skipped: FileLinkSkip | null; folder: string | null; listed: boolean };
type FolderRow = { folder: string; skipped: FileLinkSkip | null; refused: string[] };
/** A link as stored; fileLinkView and fileLinkStatus are what a client reads of it. */
export type FileLinkRow = {
  id: string; org_id: string; creator_user_id: string; state: "active" | "paused" | "stopped"; stop_code: FileLinkStopCode | null; stop_path: string | null; stop_end: FileLinkRole | null;
  waiting: StoredWaiting | null; waiting_end: FileLinkRole | null; failures: number; last_pass_at: Date | null; created_at: Date;
  source_workspace_id: string; source_position: number | null; source_repository_id: string | null; source_folder: string | null;
  destination_workspace_id: string; destination_position: number | null; destination_repository_id: string | null; destination_folder: string | null;
  source_running: boolean; destination_running: boolean;
  paths: PathRow[]; folders: FolderRow[];
};
const COLUMNS = `l.id,l.org_id,l.creator_user_id,l.state,l.stop_code,l.stop_path,l.stop_end,l.waiting,l.waiting_end,l.failures,l.last_pass_at,l.created_at,
  l.source_workspace_id,l.source_position,l.source_repository_id::text,l.source_folder,
  l.destination_workspace_id,l.destination_position,l.destination_repository_id::text,l.destination_folder,
  ${runs("l", "source")} AS source_running,${runs("l", "destination")} AS destination_running,
  (SELECT coalesce(json_agg(json_build_object('path',p.path,'confirmed',encode(p.confirmed_sha256,'hex'),'sending',encode(p.sending_sha256,'hex'),
    'skipped',p.skipped,'folder',p.folder,'listed',p.listed) ORDER BY p.path COLLATE "C"),'[]'::json) FROM cloud_v2_file_link_paths p WHERE p.link_id=l.id) AS paths,
  (SELECT coalesce(json_agg(json_build_object('folder',f.folder,'skipped',f.skipped,'refused',f.refused) ORDER BY f.folder COLLATE "C"),'[]'::json)
    FROM cloud_v2_file_link_folders f WHERE f.link_id=l.id) AS folders`;

const repositoryOf = (position: number | null, id: string | null, folder: string | null): FileLinkRepository | null =>
  position === null || id === null || folder === null ? null : { position, repositoryId: id, folder };

function common(row: FileLinkRow) {
  const waiting: FileLinkStatusWaiting | null = row.state !== "active" ? null : !row.source_running ? "waiting_source"
    : !row.destination_running ? "waiting_destination" : row.waiting;
  return { waiting, rest: { id: row.id, state: row.state,
    source: { workspaceId: row.source_workspace_id, repository: repositoryOf(row.source_position, row.source_repository_id, row.source_folder) },
    destination: { workspaceId: row.destination_workspace_id,
      repository: repositoryOf(row.destination_position, row.destination_repository_id, row.destination_folder) },
    lastPassAt: row.last_pass_at?.toISOString() ?? null, createdAt: row.created_at.toISOString() } };
}
const progress = (path: PathRow) => path.sending ? "sending" as const : path.confirmed ? "confirmed" as const : "pending" as const;

/** What a client without file-link-status-v1 reads: its schema is strict, so only names, counts and reasons it knows. */
export function fileLinkView(row: FileLinkRow): FileLinkView {
  const { waiting, rest } = common(row), known = (path: string | null) => path !== null && FileLinkPathSchema.safeParse(path).success;
  return FileLinkViewSchema.parse({ ...rest, waiting: waiting === "worker_error" ? null : waiting,
    stop: row.stop_code ? { code: row.stop_code, path: known(row.stop_path) ? row.stop_path : null } : null,
    paths: row.paths.filter(path => path.listed && known(path.path)).slice(0, FILE_LINK_LIMITS.paths)
      .map(path => ({ path: path.path, status: path.skipped ? "pending" : progress(path) })) });
}

export function fileLinkStatus(row: FileLinkRow): FileLinkStatus {
  const { waiting, rest } = common(row), listed = row.paths.filter(path => path.listed);
  return FileLinkStatusSchema.parse({ ...rest, waiting,
    waitingEnd: waiting === "waiting_source" ? "source" : waiting === "waiting_destination" ? "destination" : waiting && row.waiting_end, stop: row.stop_code ? { code: row.stop_code, path: row.stop_path, end: row.stop_end } : null,
    files: listed.filter(path => path.folder === null).map(path => ({ path: path.path, status: path.skipped ? "skipped" : progress(path), reason: path.skipped })),
    folders: row.folders.map(folder => {
      const copied = listed.filter(path => path.folder === folder.folder && !path.skipped);
      return { path: folder.folder, files: copied.length, pending: copied.filter(path => progress(path) !== "confirmed").length, reason: folder.skipped };
    }),
    skipped: [...listed.filter(path => path.folder !== null && path.skipped).map(path => ({ path: path.path, reason: path.skipped })),
      ...row.folders.flatMap(folder => folder.refused.map(path => ({ path, reason: "name" })))].slice(0, FILE_LINK_LIMITS.files) });
}

export type FileLinkEnd = { workspaceId: string; repository?: FileLinkRepository | undefined };
/** One side of a link as a pass sees it, read with the link in one statement. */
export type FileLinkSide = { workspaceId: string; repository: FileLinkRepository | null; running: boolean; access: boolean;
  repositoryHeld: boolean; bootId: string | null; accessEpoch: string };
export type FileLinkSnapshot = { id: string; passId: string; creatorUserId: string; waiting: StoredWaiting | null; waitingEnd: FileLinkRole | null;
  failures: number; cursor: string | null; source: FileLinkSide; destination: FileLinkSide;
  paths: PathRow[]; folders: FolderRow[];
  /** Files that a link the other way copies back, so one deleted at this destination was deleted on purpose. */
  mutual: ReadonlySet<string> };
/** What a pass found of one file: the source's text at the destination, or why it isn't copied. Neither clears the reason. */
export type FileLinkResult = { path: string; confirmed?: string; skipped?: FileLinkSkip };
export type FileLinkFolderResult = { folder: string; files: string[]; refused: string[]; skipped: FileLinkSkip | null };
/** What the pass checked of each workspace before a write: the boot it dialed and the access epoch it named. */
export type FileLinkGuard = { source: { bootId: string; accessEpoch: string }; destination: { bootId: string; accessEpoch: string } };
/** `cursor`: set only by a pass that ran out of its byte bound; otherwise the next pass starts at the first path. */
export type FileLinkOutcome = { waiting: StoredWaiting | null; waitingEnd: FileLinkRole | null; failures: number; nextMs: number; passed: boolean; cursor?: string | null };

function uniqueRefusal(error: unknown): HttpError | undefined {
  const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
  if (code !== "23505") return undefined;
  if (constraint === "cloud_v2_file_links_pair")
    return new HttpError(409, "file_link_exists", "A link between these workspaces already exists; add the paths to it instead.");
  if (constraint === "cloud_v2_file_link_paths_destination")
    return destinationInUse();
  return undefined;
}
const destinationInUse = () => new HttpError(409, "file_link_destination_in_use", "Another link already writes one of these destination files.");
const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
/** Each folder once: one inside another comes with it, as does a file. */
function covering(paths: readonly string[], folders: readonly string[]): { paths: string[]; folders: string[] } {
  const outer: string[] = [];
  for (const folder of [...folders].sort(compareFileLinkPaths)) if (!outer.some(other => inside(folder, other))) outer.push(folder);
  return { folders: outer, paths: paths.filter(path => !outer.some(folder => inside(path, folder))) };
}

async function writes(tx: Tx, id: string, writing: boolean): Promise<void> {
  await tx.query("UPDATE cloud_v2_file_link_paths SET writing=$2 WHERE link_id=$1", [id, writing]);
  await tx.query("UPDATE cloud_v2_file_link_folders SET writing=$2 WHERE link_id=$1", [id, writing]);
}

/** File links (CLOUD_V2_FILE_LINKS): the creator's API and the pass runner's fenced reads and writes.
 * Every pass write names the claim's pass id, so a pass whose lease ran out, or whose link was paused or deleted, writes
 * nothing. */
export class CloudFileLinks {
  constructor(readonly pool: pg.Pool) {}

  private async tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try { return await withSystemTx(this.pool, work); }
    catch (error) { throw uniqueRefusal(error) ?? error; }
  }

  private async read(tx: Tx, userId: string, id: string, lock = false): Promise<FileLinkRow> {
    const row = (await tx.query<FileLinkRow>(`SELECT ${COLUMNS} FROM cloud_v2_file_links l WHERE l.id=$1 AND l.creator_user_id=$2 ${lock ? "FOR UPDATE OF l" : ""}`,
      [id, userId])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  /** One end of a new or resumed link: the person's own live personal workspace, naming a repository exactly when it
   * holds several. A resumed link may wait for an archived one. Answers its organization. */
  private async end(tx: Tx, userId: string, end: FileLinkEnd, archived: boolean): Promise<string> {
    const repository = end.repository;
    const row = (await tx.query<{ org_id: string; several: boolean; held: boolean }>(`SELECT w.org_id,w.folder IS NOT NULL AS several,
        ${repositoryHeld("$3::smallint", "$4::bigint", "$5::text")} AS held
      FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.execution_mode<>'active' AND ${cloudV2ActorAccess("$2")}
        AND (w.archived_at IS NULL OR $6) AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}`,
    [end.workspaceId, userId, repository?.position ?? null, repository?.repositoryId ?? null, repository?.folder ?? null, archived])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Cloud workspace not found");
    if (row.several && !repository)
      throw new HttpError(400, "file_link_repository_required", "Choose one repository of a workspace of several.");
    if (!row.several && repository) throw new HttpError(400, "file_link_repository_invalid", "This workspace has one repository.");
    if (!row.held) throw new HttpError(409, "file_link_repository_changed", "This repository is no longer in that folder of the workspace.");
    return row.org_id;
  }

  private async ends(tx: Tx, userId: string, source: FileLinkEnd, destination: FileLinkEnd, archived = false): Promise<string> {
    const organization = await this.end(tx, userId, source, archived);
    if (await this.end(tx, userId, destination, archived) !== organization)
      throw new HttpError(409, "file_link_organization", "Both workspaces must belong to the same organization.");
    return organization;
  }

  async create(user: AuthedUser, input: { source: FileLinkEnd; destination: FileLinkEnd; paths?: readonly string[] | undefined;
    folders?: readonly string[] | undefined }): Promise<FileLinkRow> {
    const { source, destination } = input;
    if (source.workspaceId.toLowerCase() === destination.workspaceId.toLowerCase()
      && (source.repository?.position ?? -1) === (destination.repository?.position ?? -1))
      throw new HttpError(400, "file_link_self", "A link copies to another workspace or repository.");
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      await tx.query(PERSON_LOCK, [user.id]);
      const organization = await this.ends(tx, user.id, source, destination);
      const counts = (await tx.query<{ live: number; total: number }>(`SELECT count(*) FILTER (WHERE state<>'stopped')::int AS live,
        count(*)::int AS total FROM cloud_v2_file_links WHERE creator_user_id=$1`, [user.id])).rows[0]!;
      if (counts.live >= FILE_LINK_LIMITS.activePerPerson || counts.total >= TOTAL_PER_PERSON)
        throw new HttpError(409, "file_link_limit", "You have as many file links as one person can keep. Delete one first.");
      const id = randomUUID();
      await tx.query(`INSERT INTO cloud_v2_file_links (id,org_id,creator_user_id,source_workspace_id,source_position,source_repository_id,source_folder,
          destination_workspace_id,destination_position,destination_repository_id,destination_folder)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id, organization, user.id,
        source.workspaceId.toLowerCase(), source.repository?.position ?? null, source.repository?.repositoryId ?? null, source.repository?.folder ?? null,
        destination.workspaceId.toLowerCase(), destination.repository?.position ?? null, destination.repository?.repositoryId ?? null,
        destination.repository?.folder ?? null]);
      await this.add(tx, id, input.paths ?? [], input.folders ?? [], true);
      await this.sole(tx, id);
      return this.read(tx, user.id, id);
    });
  }

  /** Adds files and folders. A folder takes over the link's files and folders inside it, with their digests; what a
   * folder of the link already holds stays with that folder. */
  private async add(tx: Tx, id: string, paths: readonly string[], folders: readonly string[], writing: boolean): Promise<void> {
    const held = (await tx.query<{ folder: string }>("SELECT folder FROM cloud_v2_file_link_folders WHERE link_id=$1", [id])).rows.map(row => row.folder);
    const wanted = covering(paths, [...held, ...folders]), added = wanted.folders.filter(folder => !held.includes(folder));
    if (added.length) {
      await tx.query(`INSERT INTO cloud_v2_file_link_folders (link_id,folder,destination_workspace_id,destination_key,writing)
        SELECT l.id,f.folder,l.destination_workspace_id,l.destination_key,$3 FROM cloud_v2_file_links l, unnest($2::text[]) AS f(folder) WHERE l.id=$1`, [id, added, writing]);
      await tx.query(`UPDATE cloud_v2_file_link_paths p SET folder=f.folder FROM unnest($2::text[]) AS f(folder)
        WHERE p.link_id=$1 AND starts_with(p.path,f.folder||'/')`, [id, added]);
      await tx.query("DELETE FROM cloud_v2_file_link_folders WHERE link_id=$1 AND NOT folder=ANY($2::text[])", [id, wanted.folders]);
    }
    if (wanted.paths.length) await tx.query(`INSERT INTO cloud_v2_file_link_paths (link_id,path,destination_workspace_id,destination_key,writing)
      SELECT l.id,p.path,l.destination_workspace_id,l.destination_key,$3 FROM cloud_v2_file_links l, unnest($2::text[]) AS p(path)
      WHERE l.id=$1 ON CONFLICT (link_id,path) DO NOTHING`, [id, wanted.paths, writing]);
  }

  /** No other link writes into a place of this one: the same file or folder, or one inside the other. PERSON_LOCK makes
   * two requests take turns here, since every link into a workspace is its creator's. */
  private async sole(tx: Tx, id: string): Promise<void> {
    const held = "writing AND (destination_workspace_id,destination_key)=(SELECT destination_workspace_id,destination_key FROM cloud_v2_file_links WHERE id=$1)";
    const shared = await tx.query(`WITH places AS MATERIALIZED (
        SELECT link_id,path AS place FROM cloud_v2_file_link_paths WHERE folder IS NULL AND ${held}
        UNION ALL SELECT link_id,folder FROM cloud_v2_file_link_folders WHERE ${held})
      SELECT 1 FROM places mine JOIN places theirs ON mine.place=theirs.place OR starts_with(mine.place,theirs.place||'/') OR starts_with(theirs.place,mine.place||'/')
      WHERE mine.link_id=$1 AND theirs.link_id<>$1 LIMIT 1`, [id]);
    if (shared.rowCount) throw destinationInUse();
  }

  async list(user: AuthedUser): Promise<FileLinkRow[]> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      return (await tx.query<FileLinkRow>(`SELECT ${COLUMNS} FROM cloud_v2_file_links l WHERE l.creator_user_id=$1
        ORDER BY l.created_at, l.id LIMIT ${TOTAL_PER_PERSON}`, [user.id])).rows;
    }, { consistentRead: true });
  }

  async get(user: AuthedUser, id: string): Promise<FileLinkRow> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      return this.read(tx, user.id, id);
    }, { consistentRead: true });
  }

  /** Keeps the link's destination files held; a pass in flight writes nothing more. */
  async pause(user: AuthedUser, id: string): Promise<FileLinkRow> {
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      const row = await this.read(tx, user.id, id, true);
      if (row.state === "stopped") throw new HttpError(409, "file_link_stopped", "This link stopped. Resume it instead.");
      await tx.query(`UPDATE cloud_v2_file_links SET state='paused',waiting=NULL,waiting_end=NULL,pass_id=NULL,lease_until=NULL,updated_at=clock_timestamp()
        WHERE id=$1 AND state='active'`, [id]);
      return this.read(tx, user.id, id);
    });
  }

  /** A paused or stopped link copies again from its next pass, which checks everything once more. Its confirmed digests
   * stay, so a file the person changed at the destination is still theirs. */
  async resume(user: AuthedUser, id: string): Promise<FileLinkRow> {
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      await tx.query(PERSON_LOCK, [user.id]);
      const row = await this.read(tx, user.id, id, true);
      if (row.state === "active") return row;
      await this.ends(tx, user.id,
        { workspaceId: row.source_workspace_id, repository: repositoryOf(row.source_position, row.source_repository_id, row.source_folder) ?? undefined },
        { workspaceId: row.destination_workspace_id,
          repository: repositoryOf(row.destination_position, row.destination_repository_id, row.destination_folder) ?? undefined }, true);
      if (row.state === "stopped") {
        const live = (await tx.query<{ live: number }>(`SELECT count(*)::int AS live FROM cloud_v2_file_links
          WHERE creator_user_id=$1 AND state<>'stopped'`, [user.id])).rows[0]!.live;
        if (live >= FILE_LINK_LIMITS.activePerPerson)
          throw new HttpError(409, "file_link_limit", "You have as many file links as one person can keep. Delete one first.");
        await writes(tx, id, true);
        await this.sole(tx, id);
      }
      await tx.query(`UPDATE cloud_v2_file_links SET state='active',stop_code=NULL,stop_path=NULL,stop_end=NULL,waiting=NULL,waiting_end=NULL,failures=0,pass_id=NULL,lease_until=NULL,
        next_pass_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [id]);
      return this.read(tx, user.id, id);
    });
  }

  /** Adds files and folders (each starts as on a first pass) or removes them; a link keeps at least one of either. */
  async changePaths(user: AuthedUser, id: string, change: { add?: readonly string[] | undefined; remove?: readonly string[] | undefined;
    addFolders?: readonly string[] | undefined; removeFolders?: readonly string[] | undefined }): Promise<FileLinkRow> {
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      await tx.query(PERSON_LOCK, [user.id]);
      const row = await this.read(tx, user.id, id, true);
      if (change.removeFolders?.length) await tx.query("DELETE FROM cloud_v2_file_link_folders WHERE link_id=$1 AND folder=ANY($2::text[])", [id, [...change.removeFolders]]);
      if (change.remove?.length) {
        const kept = await tx.query(`SELECT 1 FROM cloud_v2_file_link_folders f, unnest($2::text[]) AS p(path)
          WHERE f.link_id=$1 AND starts_with(p.path,f.folder||'/') LIMIT 1`, [id, [...change.remove]]);
        if (kept.rowCount) throw new HttpError(409, "file_link_in_folder", "This file comes with a linked folder. Remove the folder instead.");
        await tx.query("DELETE FROM cloud_v2_file_link_paths WHERE link_id=$1 AND path=ANY($2::text[])", [id, [...change.remove]]);
      }
      if (change.add?.length || change.addFolders?.length) {
        await this.add(tx, id, change.add ?? [], change.addFolders ?? [], row.state !== "stopped");
        await this.sole(tx, id);
      }
      const { files, folders } = (await tx.query<{ files: number; folders: number }>(`SELECT
        (SELECT count(*)::int FROM cloud_v2_file_link_paths WHERE link_id=$1 AND folder IS NULL) AS files,
        (SELECT count(*)::int FROM cloud_v2_file_link_folders WHERE link_id=$1) AS folders`, [id])).rows[0]!;
      if (files + folders < 1) throw new HttpError(400, "file_link_paths_empty", "A link copies at least one file or folder. Delete the link instead.");
      if (files > FILE_LINK_LIMITS.files) throw new HttpError(400, "file_link_paths_limit", "A link copies at most 500 files.");
      if (folders > FILE_LINK_LIMITS.folders) throw new HttpError(400, "file_link_folders_limit", "A link copies at most 100 folders.");
      await tx.query("UPDATE cloud_v2_file_links SET updated_at=clock_timestamp() WHERE id=$1", [id]);
      return this.read(tx, user.id, id);
    });
  }

  /** Deletes the link and its digests; never a file. */
  async remove(user: AuthedUser, id: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      if (!(await tx.query("DELETE FROM cloud_v2_file_links WHERE id=$1 AND creator_user_id=$2", [id, user.id])).rowCount) throw notFound();
    });
  }

  /** While connections are paused, none. Otherwise one indexed statement: up to `limit` due active links whose workspaces
   * both run (or one is deleted, which ends the link), at most one per person, each leased to a new pass for `leaseMs`.
   * A link whose lease ran out (its process died) is due again. */
  async claim(limit: number, leaseMs: number): Promise<Array<{ id: string; passId: string }>> {
    const rows = (await withSystemTx(this.pool, tx => tx.query<{ id: string; pass_id: string }>(`UPDATE cloud_v2_file_links l
      SET pass_id=gen_random_uuid(),lease_until=clock_timestamp()+make_interval(secs => $2::double precision / 1000)
      FROM (SELECT id FROM (SELECT DISTINCT ON (c.creator_user_id) c.id,c.next_pass_at FROM (
          SELECT c.id,c.creator_user_id,c.next_pass_at FROM cloud_v2_file_links c
          WHERE NOT ${PAUSED} AND c.state='active' AND c.next_pass_at<=clock_timestamp() AND (c.lease_until IS NULL OR c.lease_until<=clock_timestamp())
            AND (${runs("c", "source")} AND ${runs("c", "destination")} OR EXISTS (SELECT 1 FROM cloud_v2_workspaces w
              WHERE w.id IN (c.source_workspace_id,c.destination_workspace_id) AND w.state IN ('deleting','deleted')))
            AND NOT EXISTS (SELECT 1 FROM cloud_v2_file_links o WHERE o.creator_user_id=c.creator_user_id AND o.id<>c.id
              AND o.pass_id IS NOT NULL AND o.lease_until>clock_timestamp())
          ORDER BY c.next_pass_at LIMIT 64 FOR UPDATE OF c SKIP LOCKED) c
        ORDER BY c.creator_user_id,c.next_pass_at) d ORDER BY d.next_pass_at LIMIT $1) pick
      WHERE l.id=pick.id RETURNING l.id,l.pass_id`, [limit, leaseMs]))).rows;
    return rows.map(row => ({ id: row.id, passId: row.pass_id }));
  }

  /** The claimed link with both workspaces' facts, or null once the pass no longer holds it. */
  async load(id: string, passId: string): Promise<FileLinkSnapshot | null> {
    type Side = Omit<FileLinkSide, "workspaceId" | "repository" | "repositoryHeld"> & { repository: boolean };
    const row = (await withSystemTx(this.pool, tx => tx.query<FileLinkRow & { pass_id: string; pass_cursor: string | null; source: Side | null; destination: Side | null;
      mutual: string[] }>(`SELECT ${COLUMNS},l.pass_id,l.pass_cursor,${side("source")} AS source,${side("destination")} AS destination,
        ARRAY(SELECT p.path FROM cloud_v2_file_links o JOIN cloud_v2_file_link_paths p ON p.link_id=o.id WHERE o.creator_user_id=l.creator_user_id AND o.state<>'stopped'
          AND (o.source_workspace_id,o.destination_workspace_id)=(l.destination_workspace_id,l.source_workspace_id)
          AND (o.source_position,o.destination_position) IS NOT DISTINCT FROM (l.destination_position,l.source_position)) AS mutual
      FROM cloud_v2_file_links l WHERE l.id=$1 AND l.pass_id=$2 AND l.state='active' AND l.lease_until>clock_timestamp()`, [id, passId]))).rows[0];
    if (!row) return null;
    const of = (name: "source" | "destination", value: Side | null): FileLinkSide => ({
      workspaceId: row[`${name}_workspace_id`], repository: repositoryOf(row[`${name}_position`], row[`${name}_repository_id`], row[`${name}_folder`]),
      running: value?.running === true, access: value?.access === true, repositoryHeld: value?.repository === true,
      bootId: value?.bootId ?? null, accessEpoch: value?.accessEpoch ?? "0" });
    return { id: row.id, passId: row.pass_id, creatorUserId: row.creator_user_id, waiting: row.waiting, waitingEnd: row.waiting_end, failures: row.failures, cursor: row.pass_cursor,
      source: of("source", row.source), destination: of("destination", row.destination), paths: row.paths, folders: row.folders, mutual: new Set(row.mutual) };
  }

  /** Records the write about to be sent, only while the pass holds the link and both workspaces are still the link's,
   * running the boots it dialed at the access epochs it named. */
  async sending(id: string, passId: string, path: string, sha256: string, guard: FileLinkGuard): Promise<boolean> {
    const held = (name: "source" | "destination", boot: string, epoch: string) => `EXISTS (SELECT 1 FROM cloud_v2_workspaces w
      WHERE w.id=l.${name}_workspace_id AND ${LINK_ACCESS} AND ${RUNS} AND w.worker_boot_id=${boot} AND w.access_epoch=${epoch}::bigint
        AND ${repositoryHeld(`l.${name}_position`, `l.${name}_repository_id`, `l.${name}_folder`)})`;
    const result = await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_file_link_paths p SET sending_sha256=decode($4,'hex')
      FROM cloud_v2_file_links l WHERE p.link_id=$1 AND p.path=$3 AND l.id=$1 AND l.pass_id=$2 AND l.state='active' AND NOT ${PAUSED}
        AND l.lease_until>clock_timestamp() AND ${held("source", "$5::uuid", "$6")} AND ${held("destination", "$7::uuid", "$8")}`,
    [id, passId, path, sha256, guard.source.bootId, guard.source.accessEpoch, guard.destination.bootId, guard.destination.accessEpoch]));
    return Boolean(result.rowCount);
  }

  /** Records what the pass found of these files, or false once the pass no longer holds the link. A confirmed text leaves
   * no write outstanding. */
  async settle(id: string, passId: string, results: readonly FileLinkResult[]): Promise<boolean> {
    return this.held(id, passId, async tx => {
      await tx.query(`UPDATE cloud_v2_file_link_paths p SET confirmed_sha256=coalesce(decode(v.confirmed,'hex'),p.confirmed_sha256),
          sending_sha256=CASE WHEN v.confirmed IS NULL THEN p.sending_sha256 END,skipped=v.skipped
        FROM unnest($2::text[],$3::text[],$4::text[]) AS v(path,confirmed,skipped) WHERE p.link_id=$1 AND p.path=v.path`,
      [id, results.map(result => result.path), results.map(result => result.confirmed ?? null), results.map(result => result.skipped ?? null)]);
    });
  }

  /** Records each folder's files as the source lists them now. One that left the folder keeps its digest, unlisted, so a
   * branch switched back goes on where it was. */
  async settleFolders(id: string, passId: string, folders: readonly FileLinkFolderResult[]): Promise<boolean> {
    return this.held(id, passId, async tx => {
      for (const { folder, files, refused, skipped } of folders) {
        // Removed from the link meanwhile.
        if (!(await tx.query("UPDATE cloud_v2_file_link_folders SET skipped=$3,refused=$4 WHERE link_id=$1 AND folder=$2", [id, folder, skipped, refused])).rowCount) continue;
        await tx.query(`INSERT INTO cloud_v2_file_link_paths AS p (link_id,path,destination_workspace_id,destination_key,writing,folder)
          SELECT f.link_id,v.path,f.destination_workspace_id,f.destination_key,f.writing,f.folder FROM cloud_v2_file_link_folders f, unnest($3::text[]) AS v(path)
          WHERE f.link_id=$1 AND f.folder=$2 ON CONFLICT (link_id,path) DO UPDATE SET listed=true WHERE NOT p.listed`, [id, folder, files]);
        await tx.query("UPDATE cloud_v2_file_link_paths SET listed=false,skipped=NULL WHERE link_id=$1 AND folder=$2 AND listed AND NOT path=ANY($3::text[])", [id, folder, files]);
      }
      await tx.query(`DELETE FROM cloud_v2_file_link_paths WHERE link_id=$1 AND path IN (SELECT path FROM cloud_v2_file_link_paths
        WHERE link_id=$1 AND NOT listed ORDER BY path COLLATE "C" OFFSET ${FILE_LINK_LIMITS.files})`, [id]);
    });
  }

  private held(id: string, passId: string, work: (tx: Tx) => Promise<void>): Promise<boolean> {
    return withSystemTx(this.pool, async tx => {
      if (!(await tx.query(`SELECT 1 FROM cloud_v2_file_links WHERE id=$1 AND pass_id=$2 AND state='active' AND lease_until>clock_timestamp() FOR UPDATE`,
        [id, passId])).rowCount) return false;
      await work(tx);
      return true;
    });
  }

  /** Ends the pass and schedules the next one. */
  async finish(id: string, passId: string, outcome: FileLinkOutcome): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_file_links SET waiting=$3,waiting_end=$8,failures=$4,
        next_pass_at=clock_timestamp()+make_interval(secs => $5::double precision / 1000),
        last_pass_at=CASE WHEN $6 THEN clock_timestamp() ELSE last_pass_at END,pass_cursor=CASE WHEN $6 THEN $7 ELSE pass_cursor END,
        pass_id=NULL,lease_until=NULL,updated_at=clock_timestamp()
      WHERE id=$1 AND pass_id=$2`, [id, passId, outcome.waiting, outcome.failures, outcome.nextMs, outcome.passed, outcome.cursor ?? null, outcome.waitingEnd]));
  }

  /** Stops the link with a closed code and releases its destination files. */
  async stop(id: string, passId: string, code: FileLinkStopCode, end: FileLinkRole): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const stopped = await tx.query(`UPDATE cloud_v2_file_links SET state='stopped',stop_code=$3,stop_end=$4,waiting=NULL,waiting_end=NULL,pass_id=NULL,lease_until=NULL,
        updated_at=clock_timestamp() WHERE id=$1 AND pass_id=$2 AND state='active'`, [id, passId, code, end]);
      if (stopped.rowCount) await writes(tx, id, false);
    });
  }
}
