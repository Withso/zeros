import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import { localUserAuthority } from "../local-commands/devices.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "../workspace-access.js";
import {
  FILE_LINK_LIMITS, FileLinkViewSchema,
  type FileLinkRepository, type FileLinkStopCode, type FileLinkView, type FileLinkWaiting,
} from "./contract.js";

/** Links a person keeps in all, stopped ones included. */
const TOTAL_PER_PERSON = 50;
const notFound = () => new HttpError(404, "not_found", "File link not found");
const PERSON_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 7344)) /*lock_purpose='cloud-v2-file-link-person'*/";

/** A link's workspace, aliased w, still the link's to copy: the creator's own personal workspace in the link's
 * organization, live, not archived or being deleted, with the creator's live membership. */
const LINK_ACCESS = `w.org_id=l.org_id AND w.creator_user_id=l.creator_user_id AND w.execution_mode<>'active' AND w.bot_parent IS NULL
  AND (w.private_owner_user_id IS NULL OR w.private_owner_user_id=l.creator_user_id) AND w.archived_at IS NULL
  AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}`;
/** The repository a side names is still the workspace's at that position, under that folder, with that id; a side that
 * names none is a single-repository workspace. */
const repositoryHeld = (position: string, id: string, folder: string) => `(CASE WHEN ${position} IS NULL THEN w.folder IS NULL
  ELSE w.folder IS NOT NULL AND EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories r
    LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
    WHERE r.workspace_id=w.id AND r.position=${position} AND coalesce(r.repository_id,s.repository_id)=${id} AND r.folder=${folder}) END)`;
const side = (name: "source" | "destination") => `(SELECT json_build_object('state',w.state,'access',${LINK_ACCESS},
    'repository',${repositoryHeld(`l.${name}_position`, `l.${name}_repository_id`, `l.${name}_folder`)},
    'bootId',w.worker_boot_id,'accessEpoch',w.access_epoch::text)
  FROM cloud_v2_workspaces w WHERE w.id=l.${name}_workspace_id)`;

type LinkRow = {
  id: string; org_id: string; creator_user_id: string; state: "active" | "paused" | "stopped"; stop_code: FileLinkStopCode | null; stop_path: string | null;
  waiting: "worker_unsupported" | "git_busy" | null; failures: number; last_pass_at: Date | null; created_at: Date;
  source_workspace_id: string; source_position: number | null; source_repository_id: string | null; source_folder: string | null;
  destination_workspace_id: string; destination_position: number | null; destination_repository_id: string | null; destination_folder: string | null;
  source_running: boolean; destination_running: boolean;
  paths: Array<{ path: string; confirmed: string | null; sending: string | null }>;
};
const COLUMNS = `l.id,l.org_id,l.creator_user_id,l.state,l.stop_code,l.stop_path,l.waiting,l.failures,l.last_pass_at,l.created_at,
  l.source_workspace_id,l.source_position,l.source_repository_id::text,l.source_folder,
  l.destination_workspace_id,l.destination_position,l.destination_repository_id::text,l.destination_folder,
  EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=l.source_workspace_id AND w.state='running') AS source_running,
  EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=l.destination_workspace_id AND w.state='running') AS destination_running,
  (SELECT coalesce(json_agg(json_build_object('path',p.path,'confirmed',encode(p.confirmed_sha256,'hex'),'sending',encode(p.sending_sha256,'hex'))
    ORDER BY p.path COLLATE "C"),'[]'::json) FROM cloud_v2_file_link_paths p WHERE p.link_id=l.id) AS paths`;

const repositoryOf = (position: number | null, id: string | null, folder: string | null): FileLinkRepository | null =>
  position === null || id === null || folder === null ? null : { position, repositoryId: id, folder };

function view(row: LinkRow): FileLinkView {
  const waiting: FileLinkWaiting | null = row.state !== "active" ? null : !row.source_running ? "waiting_source"
    : !row.destination_running ? "waiting_destination" : row.waiting;
  return FileLinkViewSchema.parse({
    id: row.id, state: row.state, waiting,
    stop: row.stop_code ? { code: row.stop_code, path: row.stop_path } : null,
    source: { workspaceId: row.source_workspace_id, repository: repositoryOf(row.source_position, row.source_repository_id, row.source_folder) },
    destination: { workspaceId: row.destination_workspace_id,
      repository: repositoryOf(row.destination_position, row.destination_repository_id, row.destination_folder) },
    paths: row.paths.map(path => ({ path: path.path, status: path.sending ? "sending" : path.confirmed ? "confirmed" : "pending" })),
    lastPassAt: row.last_pass_at?.toISOString() ?? null, createdAt: row.created_at.toISOString(),
  });
}

export type FileLinkEnd = { workspaceId: string; repository?: FileLinkRepository | undefined };
/** One side of a link as a pass sees it, read with the link in one statement. */
export type FileLinkSide = { workspaceId: string; repository: FileLinkRepository | null; state: string; access: boolean;
  repositoryHeld: boolean; bootId: string | null; accessEpoch: string };
export type FileLinkSnapshot = { id: string; passId: string; creatorUserId: string; waiting: "worker_unsupported" | "git_busy" | null;
  failures: number; cursor: string | null; source: FileLinkSide; destination: FileLinkSide;
  paths: Array<{ path: string; confirmed: string | null; sending: string | null }> };
/** What the pass checked of each workspace before a write: the boot it dialed and the access epoch it named. */
export type FileLinkGuard = { source: { bootId: string; accessEpoch: string }; destination: { bootId: string; accessEpoch: string } };
/** `cursor`: set only by a pass that ran out of its byte bound; otherwise the next pass starts at the first path. */
export type FileLinkOutcome = { waiting: "worker_unsupported" | "git_busy" | null; failures: number; nextMs: number; passed: boolean; cursor?: string | null };

function uniqueRefusal(error: unknown): HttpError | undefined {
  const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
  if (code !== "23505") return undefined;
  if (constraint === "cloud_v2_file_links_pair")
    return new HttpError(409, "file_link_exists", "A link between these workspaces already exists; add the paths to it instead.");
  if (constraint === "cloud_v2_file_link_paths_destination")
    return new HttpError(409, "file_link_destination_in_use", "Another link already writes one of these destination files.");
  return undefined;
}

/** File links (CLOUD_V2_FILE_LINKS, Dev previews only): the creator's API and the pass runner's fenced reads and writes.
 * Every pass write names the claim's pass id, so a pass whose lease ran out, or whose link was paused or deleted, writes
 * nothing. */
export class CloudFileLinks {
  constructor(private readonly pool: pg.Pool) {}

  private async tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try { return await withSystemTx(this.pool, work); }
    catch (error) { throw uniqueRefusal(error) ?? error; }
  }

  private async read(tx: Tx, userId: string, id: string, lock = false): Promise<LinkRow> {
    const row = (await tx.query<LinkRow>(`SELECT ${COLUMNS} FROM cloud_v2_file_links l WHERE l.id=$1 AND l.creator_user_id=$2 ${lock ? "FOR UPDATE OF l" : ""}`,
      [id, userId])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  /** One end of a new or resumed link: the person's own live personal workspace, naming a repository exactly when it
   * holds several. Answers its organization. */
  private async end(tx: Tx, userId: string, end: FileLinkEnd): Promise<string> {
    const repository = end.repository;
    const row = (await tx.query<{ org_id: string; several: boolean; held: boolean }>(`SELECT w.org_id,w.folder IS NOT NULL AS several,
        ${repositoryHeld("$3::smallint", "$4::bigint", "$5::text")} AS held
      FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.execution_mode<>'active' AND ${cloudV2ActorAccess("$2")}
        AND w.archived_at IS NULL AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}`,
    [end.workspaceId, userId, repository?.position ?? null, repository?.repositoryId ?? null, repository?.folder ?? null])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Cloud workspace not found");
    if (row.several && !repository)
      throw new HttpError(400, "file_link_repository_required", "Choose one repository of a workspace of several.");
    if (!row.several && repository) throw new HttpError(400, "file_link_repository_invalid", "This workspace has one repository.");
    if (!row.held) throw new HttpError(409, "file_link_repository_changed", "This repository is no longer in that folder of the workspace.");
    return row.org_id;
  }

  private async ends(tx: Tx, userId: string, source: FileLinkEnd, destination: FileLinkEnd): Promise<string> {
    const organization = await this.end(tx, userId, source);
    if (await this.end(tx, userId, destination) !== organization)
      throw new HttpError(409, "file_link_organization", "Both workspaces must belong to the same organization.");
    return organization;
  }

  async create(user: AuthedUser, input: { source: FileLinkEnd; destination: FileLinkEnd; paths: readonly string[] }): Promise<FileLinkView> {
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
      await this.addPaths(tx, id, input.paths, true);
      return view(await this.read(tx, user.id, id));
    });
  }

  private async addPaths(tx: Tx, id: string, paths: readonly string[], writing: boolean): Promise<void> {
    await tx.query(`INSERT INTO cloud_v2_file_link_paths (link_id,path,destination_workspace_id,destination_key,writing)
      SELECT l.id,p.path,l.destination_workspace_id,l.destination_key,$3 FROM cloud_v2_file_links l, unnest($2::text[]) AS p(path)
      WHERE l.id=$1 ON CONFLICT (link_id,path) DO NOTHING`, [id, [...paths], writing]);
  }

  async list(user: AuthedUser): Promise<{ links: FileLinkView[] }> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      const rows = (await tx.query<LinkRow>(`SELECT ${COLUMNS} FROM cloud_v2_file_links l WHERE l.creator_user_id=$1
        ORDER BY l.created_at, l.id LIMIT ${TOTAL_PER_PERSON}`, [user.id])).rows;
      return { links: rows.map(view) };
    }, { consistentRead: true });
  }

  async get(user: AuthedUser, id: string): Promise<FileLinkView> {
    return withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      return view(await this.read(tx, user.id, id));
    }, { consistentRead: true });
  }

  /** Keeps the link's destination files held; a pass in flight writes nothing more. */
  async pause(user: AuthedUser, id: string): Promise<FileLinkView> {
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      const row = await this.read(tx, user.id, id, true);
      if (row.state === "stopped") throw new HttpError(409, "file_link_stopped", "This link stopped. Resume it instead.");
      await tx.query(`UPDATE cloud_v2_file_links SET state='paused',waiting=NULL,pass_id=NULL,lease_until=NULL,updated_at=clock_timestamp()
        WHERE id=$1 AND state='active'`, [id]);
      return view(await this.read(tx, user.id, id));
    });
  }

  /** A paused or stopped link copies again from its next pass, which checks everything once more. Its confirmed digests
   * stay, so a destination that still differs stops it again. */
  async resume(user: AuthedUser, id: string): Promise<FileLinkView> {
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      await tx.query(PERSON_LOCK, [user.id]);
      const row = await this.read(tx, user.id, id, true);
      if (row.state === "active") return view(row);
      await this.ends(tx, user.id,
        { workspaceId: row.source_workspace_id, repository: repositoryOf(row.source_position, row.source_repository_id, row.source_folder) ?? undefined },
        { workspaceId: row.destination_workspace_id,
          repository: repositoryOf(row.destination_position, row.destination_repository_id, row.destination_folder) ?? undefined });
      if (row.state === "stopped") {
        const live = (await tx.query<{ live: number }>(`SELECT count(*)::int AS live FROM cloud_v2_file_links
          WHERE creator_user_id=$1 AND state<>'stopped'`, [user.id])).rows[0]!.live;
        if (live >= FILE_LINK_LIMITS.activePerPerson)
          throw new HttpError(409, "file_link_limit", "You have as many file links as one person can keep. Delete one first.");
        await tx.query("UPDATE cloud_v2_file_link_paths SET writing=true WHERE link_id=$1", [id]);
      }
      await tx.query(`UPDATE cloud_v2_file_links SET state='active',stop_code=NULL,stop_path=NULL,waiting=NULL,failures=0,pass_id=NULL,lease_until=NULL,
        next_pass_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [id]);
      return view(await this.read(tx, user.id, id));
    });
  }

  /** Adds paths (each starts as on a first pass) or removes them; a link keeps 1 to 100 paths. */
  async changePaths(user: AuthedUser, id: string, change: { add?: readonly string[] | undefined; remove?: readonly string[] | undefined }): Promise<FileLinkView> {
    return this.tx(async tx => {
      await localUserAuthority(tx, user, true);
      const row = await this.read(tx, user.id, id, true);
      if (change.remove?.length) await tx.query("DELETE FROM cloud_v2_file_link_paths WHERE link_id=$1 AND path=ANY($2::text[])", [id, [...change.remove]]);
      if (change.add?.length) await this.addPaths(tx, id, change.add, row.state !== "stopped");
      const count = (await tx.query<{ count: number }>("SELECT count(*)::int AS count FROM cloud_v2_file_link_paths WHERE link_id=$1", [id])).rows[0]!.count;
      if (count < 1) throw new HttpError(400, "file_link_paths_empty", "A link copies at least one file. Delete the link instead.");
      if (count > FILE_LINK_LIMITS.paths) throw new HttpError(400, "file_link_paths_limit", "A link copies at most 100 files.");
      await tx.query("UPDATE cloud_v2_file_links SET updated_at=clock_timestamp() WHERE id=$1", [id]);
      return view(await this.read(tx, user.id, id));
    });
  }

  /** Deletes the link and its digests; never a file. */
  async remove(user: AuthedUser, id: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await localUserAuthority(tx, user, true);
      if (!(await tx.query("DELETE FROM cloud_v2_file_links WHERE id=$1 AND creator_user_id=$2", [id, user.id])).rowCount) throw notFound();
    });
  }

  /** One indexed statement: up to `limit` due active links whose workspaces both run, at most one per person, each
   * leased to a new pass for `leaseMs`. A link whose lease ran out (its process died) is due again. */
  async claim(limit: number, leaseMs: number): Promise<Array<{ id: string; passId: string }>> {
    const rows = (await withSystemTx(this.pool, tx => tx.query<{ id: string; pass_id: string }>(`UPDATE cloud_v2_file_links l
      SET pass_id=gen_random_uuid(),lease_until=clock_timestamp()+make_interval(secs => $2::double precision / 1000)
      FROM (SELECT id FROM (SELECT DISTINCT ON (c.creator_user_id) c.id,c.next_pass_at FROM (
          SELECT c.id,c.creator_user_id,c.next_pass_at FROM cloud_v2_file_links c
          WHERE c.state='active' AND c.next_pass_at<=clock_timestamp() AND (c.lease_until IS NULL OR c.lease_until<=clock_timestamp())
            AND EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=c.source_workspace_id AND w.state='running')
            AND EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=c.destination_workspace_id AND w.state='running')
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
    const row = (await withSystemTx(this.pool, tx => tx.query<LinkRow & { pass_id: string; pass_cursor: string | null; source: Side | null; destination: Side | null }>(
      `SELECT ${COLUMNS},l.pass_id,l.pass_cursor,${side("source")} AS source,${side("destination")} AS destination
      FROM cloud_v2_file_links l WHERE l.id=$1 AND l.pass_id=$2 AND l.state='active' AND l.lease_until>clock_timestamp()`, [id, passId]))).rows[0];
    if (!row) return null;
    const of = (name: "source" | "destination", value: Side | null): FileLinkSide => ({
      workspaceId: row[`${name}_workspace_id`], repository: repositoryOf(row[`${name}_position`], row[`${name}_repository_id`], row[`${name}_folder`]),
      state: value?.state ?? "deleted", access: value?.access === true, repositoryHeld: value?.repository === true,
      bootId: value?.bootId ?? null, accessEpoch: value?.accessEpoch ?? "0" });
    return { id: row.id, passId: row.pass_id, creatorUserId: row.creator_user_id, waiting: row.waiting, failures: row.failures, cursor: row.pass_cursor,
      source: of("source", row.source), destination: of("destination", row.destination), paths: row.paths };
  }

  /** Records the write about to be sent, only while the pass holds the link and both workspaces are still the link's,
   * running the boots it dialed at the access epochs it named. */
  async sending(id: string, passId: string, path: string, sha256: string, guard: FileLinkGuard): Promise<boolean> {
    const held = (name: "source" | "destination", boot: string, epoch: string) => `EXISTS (SELECT 1 FROM cloud_v2_workspaces w
      WHERE w.id=l.${name}_workspace_id AND ${LINK_ACCESS} AND w.state='running' AND w.worker_boot_id=${boot} AND w.access_epoch=${epoch}::bigint
        AND ${repositoryHeld(`l.${name}_position`, `l.${name}_repository_id`, `l.${name}_folder`)})`;
    const result = await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_file_link_paths p SET sending_sha256=decode($4,'hex')
      FROM cloud_v2_file_links l WHERE p.link_id=$1 AND p.path=$3 AND l.id=$1 AND l.pass_id=$2 AND l.state='active'
        AND l.lease_until>clock_timestamp() AND ${held("source", "$5::uuid", "$6")} AND ${held("destination", "$7::uuid", "$8")}`,
    [id, passId, path, sha256, guard.source.bootId, guard.source.accessEpoch, guard.destination.bootId, guard.destination.accessEpoch]));
    return Boolean(result.rowCount);
  }

  /** The destination holds the source's text: confirmed, and no write outstanding. */
  async confirm(id: string, passId: string, path: string, sha256: string): Promise<boolean> {
    const result = await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_file_link_paths p SET confirmed_sha256=decode($4,'hex'),sending_sha256=NULL
      FROM cloud_v2_file_links l WHERE p.link_id=$1 AND p.path=$3 AND l.id=$1 AND l.pass_id=$2 AND l.state='active'
        AND l.lease_until>clock_timestamp()`, [id, passId, path, sha256]));
    return Boolean(result.rowCount);
  }

  /** Ends the pass and schedules the next one. */
  async finish(id: string, passId: string, outcome: FileLinkOutcome): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_file_links SET waiting=$3,failures=$4,
        next_pass_at=clock_timestamp()+make_interval(secs => $5::double precision / 1000),
        last_pass_at=CASE WHEN $6 THEN clock_timestamp() ELSE last_pass_at END,pass_cursor=CASE WHEN $6 THEN $7 ELSE pass_cursor END,
        pass_id=NULL,lease_until=NULL,updated_at=clock_timestamp()
      WHERE id=$1 AND pass_id=$2`, [id, passId, outcome.waiting, outcome.failures, outcome.nextMs, outcome.passed, outcome.cursor ?? null]));
  }

  /** Stops the link with a closed code and releases its destination files. */
  async stop(id: string, passId: string, code: FileLinkStopCode, path: string | null = null): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const stopped = await tx.query(`UPDATE cloud_v2_file_links SET state='stopped',stop_code=$3,stop_path=$4,waiting=NULL,pass_id=NULL,lease_until=NULL,
        updated_at=clock_timestamp() WHERE id=$1 AND pass_id=$2 AND state='active'`, [id, passId, code, path]);
      if (stopped.rowCount) await tx.query("UPDATE cloud_v2_file_link_paths SET writing=false WHERE link_id=$1", [id]);
    });
  }
}
