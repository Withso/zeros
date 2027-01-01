import { performance } from "node:perf_hooks";
import type pg from "pg";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import { withSystemTx, type Tx } from "../../db.js";
import type { CloudAgentCredentialKeys } from "../../agent-credentials/agent-credential-envelope.js";
import { CloudLocalDevices, notFound } from "../local-commands/devices.js";
import { syncCheckInDue, syncLinkLive } from "../local-commands/connection-window.js";
import type { LocalDeviceBinding } from "../local-commands/contract.js";
import { RUNTIME_HANDOFF_SESSION } from "../runtime-handoff-store.js";
import type { CloudSourceContinuation, CloudSourceProof } from "../source-authority.js";
import type { CloudV2Store, CloudV2Workspace } from "../store.js";
import { hashCloudV2Token } from "../tokens.js";
import { CloudV2WorkerSigner } from "../worker-auth.js";
import { openPortToken } from "../worker-port-token.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "../workspace-access.js";
import type { CloudExecutionContexts } from "../execution/store.js";
import { EXECUTION_MINIMUM_LIFETIME_MS, assertExecutionLifetime, withExecutionLifetimeRetry } from "../execution/lifetime.js";
import {
  DIRECT_GRANT_LIFE, DirectGrantLifeReplySchema, SyncGrantReplySchema, SyncRepositoryGrantReplySchema, SyncRepositoryListSchema,
  type SyncGrantReply, type SyncRepository, type SyncRepositoryList,
} from "./contract.js";

const notRunning = () => new HttpError(409, "cloud_workspace_not_running", "The cloud workspace is not running");
const unavailable = () => new HttpError(503, "cloud_sync_unavailable", "Workspace sync is temporarily unavailable");
/** Activated workspaces and workspaces of several repositories keep their terminals on the relay for now. */
const terminalsUnavailable = () => new HttpError(409, "direct_terminals_unavailable", "This workspace's terminals use the relay");
const designUnavailable = () => new HttpError(409, "direct_design_unavailable", "Design is unavailable for this workspace");
const readsUnavailable = () => new HttpError(409, "direct_reads_unavailable", "This workspace's reads use the relay");
/** sync-repositories-v1: the repository a client named is no longer this workspace's at that position, under that folder. */
const repositoryChanged = () => new HttpError(409, "sync_repository_changed", "This repository is no longer in that folder of the workspace");
export type DirectGrantKind = "sync" | "terminal" | "read" | "design";
type Route = { access_epoch: string; login_revision: string; stop_generation: string; worker_boot_id: string | null;
  boat_sandbox_id: string | null; worker_route_url: string | null; worker_port_token: unknown; worker_token_hash: string | null;
  state: string; archived: boolean; source_pending: boolean; capable: boolean | null; context_capable: boolean; terminal_capable: boolean | null; blocked: boolean;
  /** Read only with CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED, for a terminal, read or Design grant: the boot advertised direct-grant-life-v1. */
  life_capable?: boolean | null;
  connected: boolean; lapsed: boolean; connected_at: string | null; check_in_due: boolean; device_current: boolean; session_current: boolean; execution_mode: string;
  /** Set for a workspace of several repositories. */
  folder: string | null;
  /** Read only with CLOUD_V2_SYNC_REPOSITORIES_ENABLED, for a sync grant that names a repository or the repository list:
   * the boot advertised sync-repositories-v1, and the workspace's repositories in position order. */
  repositories_capable?: boolean | null; repositories?: SyncRepositoryList["repositories"] | null };

function refusal(row: Route, kind: DirectGrantKind, repository?: SyncRepository): HttpError | undefined {
  if (kind === "design" && row.execution_mode === "active") return designUnavailable();
  if (kind === "terminal" && (row.folder || row.execution_mode === "active")) return terminalsUnavailable();
  // One read grant covers every repository of the workspace, as the relay does: each read names its own.
  if (kind === "read" && row.execution_mode === "active") return readsUnavailable();
  // Sync covers one checkout; a workspace of several repositories would sync only its first, unless the client names
  // one (sync-repositories-v1). A named repository must still be the workspace's at that position, under that folder.
  if (kind === "sync" && row.folder && !repository) return new HttpError(409, "sync_unsupported", "Syncing to this Mac isn't available yet for a workspace of several repositories.");
  if (repository && !(row.folder && row.repositories?.some(entry => entry.position === repository.position
    && entry.repositoryId === repository.repositoryId && entry.folder === repository.folder))) return repositoryChanged();
  if (row.state !== "running" || row.archived || row.source_pending || row.blocked || !row.worker_boot_id || !row.worker_token_hash || !row.boat_sandbox_id)
    return notRunning();
  const supported = kind === "sync" ? row.capable && (row.execution_mode !== "active" || row.context_capable)
    : kind === "design" || row.terminal_capable;
  if (!supported)
    return new HttpError(409, "worker_update_required", kind === "sync" ? "Update the workspace runtime before syncing" : "Update the workspace runtime first");
  if (repository && !row.repositories_capable) return new HttpError(409, "worker_update_required", "Update the workspace runtime before syncing");
  if (!row.worker_route_url || !row.worker_port_token) return notRunning();
  return undefined;
}

export class CloudWorkspaceSync {
  execution?: CloudExecutionContexts;
  /** CLOUD_V2_DIRECT_TERMINALS_ENABLED: hello records which boots accept terminal grants, and the terminal route mints them. */
  terminals = false;
  /** CLOUD_V2_DIRECT_READS_ENABLED: hello records which boots accept read grants, and the read route mints them. */
  reads = false;
  // Capability is negotiated on the dedicated socket, never persisted per boot.
  design = false;
  /** CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED: hello records which boots honour a grant's `life`, and a terminal, read or Design grant
   * request that asks for one gets it. */
  grantLife = false;
  /** CLOUD_V2_SYNC_REPOSITORIES_ENABLED: hello records which boots check a sync grant's repository, the repository list
   * route exists, and a sync grant request may name one repository of a workspace of several. */
  repositories = false;
  /** direct-reads-v1 per-minute census (log only): grants minted, and refused by code. */
  readCensus = { minted: 0, refused: {} as Record<string, number> };
  constructor(private readonly pool: pg.Pool, private readonly devices: CloudLocalDevices,
    private readonly store: Pick<CloudV2Store, "promptContext">, private readonly keys: CloudAgentCredentialKeys,
    private readonly signer: CloudV2WorkerSigner,
    private readonly continueSource: (workspace: CloudV2Workspace, proof: CloudSourceProof) => Promise<CloudSourceContinuation>) {}

  /** `checkIn`: a sync grant's first read records the attempt on a live sync link, and commits it even when the
   * workspace is not running, so a device waiting for a stopped workspace keeps its link. `repository`: a sync grant for
   * that repository (sync-repositories-v1); `listing`: the repository list, which needs only the link, never a running
   * workspace. */
  private async read(workspaceId: string, user: AuthedUser, binding: LocalDeviceBinding, transaction?: Tx, kind: DirectGrantKind = "sync",
    checkIn = false, { repository, listing = false }: { repository?: SyncRepository | undefined; listing?: boolean } = {}): Promise<Route> {
    const repositories = kind === "sync" && this.repositories && (!!repository || listing);
    const read = async (tx: Tx): Promise<{ row: Route; refusal: HttpError | undefined }> => {
      await this.devices.verify(tx, user, binding, false, kind === "sync" ? workspaceId : undefined);
      // Recheck session and device in the route's statement snapshot too: the
      // earlier device read can have waited while either was revoked.
      const row = (await tx.query<Route>(`SELECT w.access_epoch::text,w.login_revision::text,w.stop_generation::text,w.folder,
        w.worker_boot_id,w.boat_sandbox_id,w.worker_route_url,w.worker_port_token,encode(w.worker_token_hash,'hex') AS worker_token_hash,
        w.state,w.execution_mode,w.archived_at IS NOT NULL AS archived,w.source_pending,w.worker_boot_id=ANY(w.sync_boot_ids) AS capable,
        w.worker_boot_id=ANY(w.sync_context_boot_ids) AND w.worker_boot_id=ANY(w.acting_user_boot_ids) AS context_capable,
        ${kind === "terminal" ? "w.worker_boot_id=ANY(w.terminal_boot_ids)" : kind === "read" ? "w.worker_boot_id=ANY(w.read_boot_ids)" : "false"} AS terminal_capable,
        ${kind !== "sync" && this.grantLife ? "w.worker_boot_id=ANY(w.grant_life_boot_ids) AS life_capable," : ""}
        ${repositories ? `w.worker_boot_id=ANY(w.sync_repository_boot_ids) AS repositories_capable,
          (SELECT jsonb_agg(jsonb_build_object('position',r.position,'repository',r.repository,
              'repositoryId',coalesce(r.repository_id,s.repository_id)::text,'folder',r.folder) ORDER BY r.position)
            FROM cloud_v2_workspace_repositories r
            LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
            WHERE r.workspace_id=w.id) AS repositories,` : ""}
        EXISTS (SELECT 1 FROM cloud_worker_runtime_handoffs h WHERE h.workspace_id=w.id
          AND h.token_hash=w.worker_token_hash AND h.sandbox_id=w.boat_sandbox_id AND h.state IN ('committed','activating','rolling_back')) AS blocked,
        coalesce(${syncLinkLive("c", "d.registration_id")},false) AS connected,
        d.cli_mirror_workspace_id IS NOT NULL AND coalesce(c.disconnected_at IS NULL AND c.registration_id=d.registration_id,false) AS lapsed,${checkIn ? `coalesce(${syncCheckInDue("c")},false)` : "false"} AS check_in_due,
        c.connected_at::text,d.revoked_at IS NULL AND d.provider_session_id=$6 AND d.registration_id=$4 AND d.instance_id=$5 AS device_current,
        EXISTS (SELECT 1 FROM auth_sessions s JOIN user_identities i ON i.user_id=s.user_id AND i.provider='workos' AND i.provider_sub=s.provider_sub
          JOIN users u ON u.id=s.user_id WHERE s.user_id=$2 AND s.provider='workos' AND s.provider_session_id=$6
            AND s.status='active' AND s.revoked_at IS NULL AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>clock_timestamp())
            AND i.provider_sub=$7 AND i.status='active' AND u.auth_revision=$8 AND u.auth_status='active' AND u.deleted_at IS NULL
            AND ($9::bigint IS NULL OR clock_timestamp()<to_timestamp($9::bigint))) AS session_current
        FROM cloud_v2_workspaces w JOIN local_command_devices d ON d.user_id=$2 AND d.device_id=$3
        LEFT JOIN cloud_v2_connected_macs c ON c.workspace_id=w.id AND c.user_id=d.user_id AND c.device_id=d.device_id
        WHERE w.id=$1 AND ${cloudV2ActorAccess("$2")} AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}`,
      [workspaceId, user.id, binding.deviceId, binding.registrationId, binding.instanceId, user.authentication.sessionId,
        user.identity.subject, user.accountRevision, user.authentication.tokenExpiresAt])).rows[0];
      if (!row) throw notFound();
      if (!row.session_current) throw new HttpError(401, "session_revoked", "Authentication is no longer current");
      if (!row.device_current) throw new HttpError(409, "device_registration_changed", "This desktop registration is no longer current");
      // A connected-Mac row is written by this same session and device registration (devices.ts connectRow), so for a
      // terminal it adds no factor beyond the checks above. Sync writes to this Mac and keeps requiring the link.
      if (!row.connected && kind === "sync") throw row.lapsed
        // Only a CLI mirror learns this apart from an ended link: it may renew its own link (enrollMirror `relink`).
        ? new HttpError(403, "sync_link_lapsed", "This mirror's sync link lapsed")
        : new HttpError(403, "mac_not_connected", "Connect this Mac to the workspace before syncing");
      if (checkIn && kind === "sync" && row.check_in_due) await this.devices.checkInSync(tx, user, binding, workspaceId);
      return { row, refusal: listing ? undefined : refusal(row, kind, repository) };
    };
    const { row, refusal: refused } = transaction ? await read(transaction) : await withSystemTx(this.pool, read);
    if (refused) throw refused;
    return row;
  }

  /** Direct terminal, read and Design grants require the creator's live membership, session, device and running boot.
   * Design also requires a capability handshake with that boot before any workspace data is sent. */
  async grant(workspaceId: string, user: AuthedUser, binding: LocalDeviceBinding, kind: DirectGrantKind = "sync", life = false,
    repository?: SyncRepository): Promise<SyncGrantReply> {
    workspaceId = workspaceId.toLowerCase();
    if (kind !== "sync") return this.directGrant(workspaceId, user, binding, kind, life);
    if (repository && !this.repositories) throw new HttpError(400, "invalid_request", "Invalid local command request");
    const before = await this.read(workspaceId, user, binding, undefined, "sync", true, { repository });
    if (before.execution_mode === "active") return this.activeGrant(workspaceId, user, binding, before, repository);
    const { workspace, proof } = await this.store.promptContext(workspaceId, user.id);
    if (workspace.state !== "running" || workspace.archivedAt || workspace.sourcePending ||
      before.access_epoch !== proof.accessEpoch || before.login_revision !== proof.loginRevision) throw notRunning();
    const started = Date.now(), monotonic = performance.now();
    const after = await this.read(workspaceId, user, binding, undefined, "sync", false, { repository });
    for (const field of ["access_epoch", "login_revision", "stop_generation", "worker_boot_id", "boat_sandbox_id", "worker_token_hash",
      "worker_route_url", "connected_at"] as const) if (after[field] !== before[field]) throw notRunning();
    if (JSON.stringify(after.worker_port_token) !== JSON.stringify(before.worker_port_token)) throw notRunning();
    const iat = Math.floor(started / 1000), expiresAt = (iat + 60) * 1000;
    if (Date.now() >= expiresAt || performance.now() - monotonic >= 60_000) throw unavailable();
    try {
      return this.reply({ url: after.worker_route_url, portAuth: openPortToken(after.worker_port_token, workspaceId, this.keys),
        grant: this.signer.mintSync(workspaceId, after.worker_boot_id!, user.id, binding.deviceId, iat, undefined, "sync", undefined, repository),
        expiresAt: new Date(expiresAt).toISOString() }, repository);
    } catch { throw unavailable(); }
  }

  /** Today's reply, or with the repository it was minted for (sync-repositories-v1). */
  private reply(reply: Record<string, unknown>, repository?: SyncRepository): SyncGrantReply {
    return repository ? SyncRepositoryGrantReplySchema.parse({ ...reply, repository }) : SyncGrantReplySchema.parse(reply);
  }

  /** sync-repositories-v1: a workspace of several repositories' repositories, for a device whose sync link is live,
   * whether or not the workspace is running. A repository whose id or folder is unknown is listed with null. */
  async listRepositories(workspaceId: string, user: AuthedUser, binding: LocalDeviceBinding): Promise<SyncRepositoryList> {
    // Its own code, apart from the not_found of a control plane without this route: a client settles a folder as one
    // repository's only on that one, never because this workspace is hidden from it right now.
    const row = await this.read(workspaceId.toLowerCase(), user, binding, undefined, "sync", false, { listing: true }).catch(error => {
      if (error instanceof HttpError && error.status === 404) throw new HttpError(404, "sync_workspace_unavailable", "This workspace is not available to this device");
      throw error;
    });
    if (!row.folder) throw new HttpError(409, "sync_repositories_single", "This workspace has one repository; it syncs as one folder");
    try { return SyncRepositoryListSchema.parse({ repositories: row.repositories }); } catch { throw unavailable(); }
  }

  private async activeGrant(workspaceId: string, user: AuthedUser, binding: LocalDeviceBinding, before: Route,
    repository?: SyncRepository): Promise<SyncGrantReply> {
    if (!this.execution) throw unavailable();
    const execution = this.execution;
    return withExecutionLifetimeRetry(async () => {
      const proof = await execution.deps.authority.admit(workspaceId, user.id, { user, minimumSourceMs: EXECUTION_MINIMUM_LIFETIME_MS });
      const started = Date.now(), monotonic = performance.now(), iat = Math.floor(started / 1000), expiresAt = (iat + 60) * 1000;
      return withSystemTx(this.pool, async tx => {
        await tx.query("SELECT id FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspaceId]);
        await this.devices.verify(tx, user, binding, true, workspaceId);
        const after = await this.read(workspaceId, user, binding, tx, "sync", false, { repository });
        for (const field of ["execution_mode", "access_epoch", "stop_generation", "worker_boot_id", "boat_sandbox_id", "worker_token_hash",
          "worker_route_url", "connected_at"] as const) if (after[field] !== before[field]) throw notRunning();
        if (JSON.stringify(after.worker_port_token) !== JSON.stringify(before.worker_port_token)) throw notRunning();
        await execution.deps.authority.assert(proof, tx);
        await execution.boots.assertClean(tx, { id: workspaceId, worker_boot_id: after.worker_boot_id!,
          access_epoch: after.access_epoch, stop_generation: after.stop_generation, worker_token_hash: Buffer.from(after.worker_token_hash!, "hex") });
        const context = await execution.sync.grant(tx, proof, user, binding, after.connected_at!, iat);
        const reply = this.reply({ url: after.worker_route_url, portAuth: openPortToken(after.worker_port_token, workspaceId, this.keys),
          grant: this.signer.mintSync(workspaceId, after.worker_boot_id!, user.id, binding.deviceId, iat, context.id, "sync", undefined, repository),
          expiresAt: new Date(expiresAt).toISOString() }, repository);
        await execution.deps.authority.assert(proof, tx);
        await this.read(workspaceId, user, binding, tx, "sync", false, { repository });
        if (Date.now() >= expiresAt || performance.now() - monotonic >= 60_000) throw unavailable();
        assertExecutionLifetime(context.expires_at.getTime());
        return reply;
      });
    });
  }

  /** A terminal, read or Design grant: creator-only workspaces only, minted by one read-only transaction (session, device,
   * route row) with no write. A terminal socket renews every 60 s; a read socket only while it reads. */
  private async directGrant(workspaceId: string, user: AuthedUser, binding: LocalDeviceBinding, kind: "terminal" | "read" | "design", wantsLife = false): Promise<SyncGrantReply> {
    if (kind === "design" && !this.design) throw designUnavailable();
    if (kind !== "design" && !(kind === "terminal" ? this.terminals : this.reads)) throw kind === "terminal" ? terminalsUnavailable() : readsUnavailable();
    // iat is taken before the read, so the socket deadline never outlasts what the read checked.
    const iat = Math.floor(Date.now() / 1000), expiresAt = (iat + 60) * 1000;
    const row = await this.read(workspaceId, user, binding, undefined, kind);
    if (Date.now() >= expiresAt) throw unavailable();
    // direct-grant-life-v1: a `life` claim only for a Mac that asked and a boot that advertised it. The reply carries
    // deadlineAt only then; a Mac that did not ask gets exactly today's reply.
    const life = wantsLife && this.grantLife && row.life_capable === true ? DIRECT_GRANT_LIFE.lifeSeconds : undefined;
    try {
      const reply = { url: row.worker_route_url, portAuth: openPortToken(row.worker_port_token, workspaceId, this.keys),
        grant: this.signer.mintSync(workspaceId, row.worker_boot_id!, user.id, binding.deviceId, iat, undefined, kind, life), expiresAt: new Date(expiresAt).toISOString() };
      if (!wantsLife) return SyncGrantReplySchema.parse(reply);
      return DirectGrantLifeReplySchema.parse({ ...reply,
        ...(life !== undefined ? { deadlineAt: new Date((iat + life - DIRECT_GRANT_LIFE.skewSeconds) * 1000).toISOString() } : {}) });
    } catch { throw unavailable(); }
  }

  /** Counts one read grant request: minted (null), or refused with this code (rate limits included). */
  countReadGrant(refused: string | null): void {
    if (refused === null) this.readCensus.minted++;
    else this.readCensus.refused[refused] = (this.readCensus.refused[refused] ?? 0) + 1;
  }

  /** The read census since the last call, or null when nothing happened. */
  takeReadCensus(): { minted: number; refused: Record<string, number> } | null {
    const census = this.readCensus;
    if (!census.minted && !Object.keys(census.refused).length) return null;
    this.readCensus = { minted: 0, refused: {} };
    return census;
  }

  async advertise(token: string, bootId: string, supported: boolean, handoff?: string, contextSupported = false, transaction?: Tx,
    terminalSupported = false, readSupported = false, lifeSupported = false, repositoriesSupported = false): Promise<boolean> {
    const bootIdsFor = (column: "sync_boot_ids" | "sync_context_boot_ids" | "terminal_boot_ids" | "read_boot_ids" | "grant_life_boot_ids"
      | "sync_repository_boot_ids", supported: string) => `ARRAY(
      SELECT DISTINCT id FROM unnest(${column} || CASE WHEN ${supported} THEN ARRAY[$2::uuid] ELSE '{}'::uuid[] END) AS boots(id)
      WHERE (id=w.worker_boot_id OR id=$2::uuid OR ($3::uuid IS NULL AND id=(
        SELECT CASE WHEN h.state='rolling_back' THEN h.rollback_boot_id ELSE h.next_boot_id END
        FROM cloud_worker_runtime_handoffs h WHERE h.workspace_id=w.id AND h.old_boot_id=w.worker_boot_id
          AND h.token_hash=w.worker_token_hash AND h.state IN ('activating','rolling_back')))) AND (id<>$2::uuid OR ${supported})
      ORDER BY id)`;
    const bootIds = bootIdsFor("sync_boot_ids", "$5"), contextBootIds = bootIdsFor("sync_context_boot_ids", "$6");
    const parameters: unknown[] = [hashCloudV2Token(token), bootId, handoff ?? null, null, supported, supported && contextSupported];
    // Only with its flag on does hello read or write terminal_boot_ids, read_boot_ids, grant_life_boot_ids or
    // sync_repository_boot_ids (which also needs sync itself).
    const optional = ([["terminal_boot_ids", this.terminals, terminalSupported], ["read_boot_ids", this.reads, readSupported],
      ["grant_life_boot_ids", this.grantLife, lifeSupported], ["sync_repository_boot_ids", this.repositories, supported && repositoriesSupported]] as const)
      .filter(([, enabled]) => enabled).map(([column, , advertised]) => { parameters.push(advertised); return { column, ids: bootIdsFor(column, `$${parameters.length}`) }; });
    const authority = `worker_token_hash=$1 AND state IN ('creating','starting','running') AND ${CLOUD_V2_LIVE_ACCESS}
      AND (($3::uuid IS NULL AND worker_boot_id=$2) OR ($3::uuid IS NOT NULL AND ${RUNTIME_HANDOFF_SESSION}))`;
    const advertise = async (tx: Tx) => {
      const row = (await tx.query<{ unchanged: boolean }>(`SELECT sync_boot_ids=${bootIds} AND sync_context_boot_ids=${contextBootIds}
        ${optional.map(entry => `AND ${entry.column}=${entry.ids}`).join(" ")} AS unchanged FROM cloud_v2_workspaces w WHERE ${authority}`, parameters)).rows[0];
      if (!row) return false;
      if (row.unchanged) return true;
      return Boolean((await tx.query(`UPDATE cloud_v2_workspaces w SET sync_boot_ids=${bootIds},sync_context_boot_ids=${contextBootIds}
        ${optional.map(entry => `,${entry.column}=${entry.ids}`).join("")} WHERE ${authority}`, parameters)).rowCount);
    };
    return transaction ? advertise(transaction) : withSystemTx(this.pool, advertise);
  }
}
