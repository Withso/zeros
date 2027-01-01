// Ready copies: one stopped Boat machine per project and generation, with
// every repository of the project fully cloned and set up on the Cloud
// Computer base. New workspaces fork the ready generation; without one they
// take the direct clone path as before. Only composed when
// CloudV2Config.readyCopies is on.
//
// Every provider call is keyed: a generation's machine by its idempotency key,
// a workspace's fork by `ready-copy-fork:<workspace>`. A lost reply replays the
// key. Nothing is ever found by name, since Boat names every fork
// "<source name> fork". A copy only becomes ready once stopped, and a newer
// generation replaces it in one transaction; the old machine is deleted only
// after every fork that began from it has its machine.
import { secretForms } from "../secret-forms.js";
import { CLOUD_V2_HOME_PATH, projectFolderName, repositoryFolderNames } from "./workspace-layout.js";
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { withSystemStatement, withSystemTx, type Tx } from "../db.js";
import { sql, SqlFragment } from "../sql-fragment.js";
import { anyRow } from "./sweep-probe.js";
import { HttpError } from "../authz.js";
import { deleteBoatMachine, CLOUD_V2_LEASE_SECONDS, workspaceMachine, type BoatInspection, type CloudV2Compute } from "./boat.js";
import { diskSettled, homeOnRealDisk, stopKeepingWrites, type BoatStop } from "./boat-disk.js";
import { BoatCreateRejectedError, BoatForkRefusedError, BoatSnapshotExpiredError } from "./boat-client.js";
import { CloudProviderError } from "./provider-error.js";
import { asZeros, checkoutScript, shellQuote } from "./computer.js";
import { FETCHABLE_BRANCH, FORK_FETCH_SECONDS, forkBasesCommand, forkFetchCommand, forkTokenFile, forkTokenPath, readForkBases, readForkFetches, type ForkFetch } from "./fork-start.js";
import { z } from "zod";
import { SUBMODULE_FETCHED, composeSubmodulePlan, readSubmoduleLevel, rememberedSubmoduleLevel, submoduleFetchLines, type SubmoduleLevel, type SubmodulePlan } from "./submodules.js";
import { copySubmodulesReadable } from "./workspace-submodules.js";
import { IGNORED_BASELINE_DIR, ignoredBaselineCommand } from "./checkpoint.js";
import { installRuntimeCommand, type CloudV2Runtime } from "./runtime.js";
import { cloudV2BoatSnapshotName, cloudV2SandboxName, type CloudV2ResourceOwner } from "./resource-names.js";
import type { CloudSourceTarget } from "./source-authority.js";
import type { ReadyCopySecrets } from "./ready-copy-secrets.js";
import type { CloudProjectLevel } from "./projects.js";
import { REPOSITORY_SETUP_MAX_BYTES } from "./repository-setup-contract.js";

const DAY_MS = 24 * 60 * 60_000;
/** A ready copy is rebuilt after this, so Boat never deletes its stopped disk (14 days after its stop). */
export const READY_COPY_REFRESH_MS = 7 * DAY_MS;
/** Past this a copy is never forked and is marked stale: Boat deletes its disk a day later. */
export const READY_COPY_EXPIRY_MS = 13 * DAY_MS;
/** A project that got no new workspace for this long is no longer refreshed, shared or personal; the row stays. Its
 * next workspace counts as use, whether it forks or clones directly, and so starts the refreshes again. */
export const READY_COPY_UNUSED_MS = 14 * DAY_MS;
/** Refresh starts across the deployment; first copies are never held back. */
export const READY_COPY_REFRESH_STARTS = { perMinute: 12, perHour: 60 } as const;
/** Boat keeps an idempotency key for 24 hours. */
const KEY_WINDOW_MS = 23 * 60 * 60_000;
/** A generation that failed is retried after 1 hour, then twice as long each
 * time, at most a day apart, and not at all after READY_COPY_RETRY_LIMIT
 * failures in a row: one that fails for its setup would otherwise rebuild a
 * whole project every hour forever. Anything that could fix it (a new base,
 * the project's repositories, a setup, a branch, its level or build secrets,
 * all in the inputs fingerprint) or Retry now starts it over. */
export const READY_COPY_RETRY_FIRST_MS = 60 * 60_000;
export const READY_COPY_RETRY_MAX_MS = 24 * 60 * 60_000;
export const READY_COPY_RETRY_LIMIT = 5;
export type ReadyCopyRetry = { failures: number; nextAt: Date | null; allowed: boolean };
const HEARTBEAT_MS = 60_000;
const ARCHIVE_READS = 24, ARCHIVE_WAIT_MS = 5_000;
/** How much longer one build's save may wait, over all its waits, while Boat still works on the machine's disk. The
 * job's heartbeat goes on meanwhile, and the machine's lease (24 hours from its start) is far longer. */
const SAVE_PATIENCE_MS = 30 * 60_000;
/** What is left of it for the second start at least, however long the first stop took. */
const RESTART_PATIENCE_MS = 5 * 60_000;
/** A build whose setup passed and whose save failed keeps its machine this long at most, for the next try to take over:
 * longer than the longest wait between two automatic tries, with some hours for a free start. */
export const READY_COPY_KEEP_MS = 12 * 60 * 60_000;
const READY_ATTEMPTS = 36, READY_WAIT_MS = 5_000;

/** What a submodule's visibility read keeps: GitHub's repository id, name and whether it is private. */
const PublicRepository = z.object({ id: z.number().int().positive(), full_name: z.string().max(201), private: z.boolean() });
export type ReadyCopyState = "building" | "ready" | "failed" | "retired";
/** Why a generation ran, stored when it was queued. */
export type ReadyCopyTrigger = "project_created" | "repositories_changed" | "weekly_update" | "computer_build" | "setup_changed" | "branch_changed"
  | "secrets_changed" | "retry" | "manual";
/** The step of a build that failed, with the repository it was working on. */
export type ReadyCopyStep = "machine" | "runtime" | "clone" | "submodules" | "setup" | "scrub" | "secret_search" | "stop";
/** Generations whose detail (setup output, location) is kept per project; older rows keep only their result. */
export const READY_COPY_HISTORY_LIMIT = 20;
/** The last part of a failed setup's output that is kept, redacted. */
export const READY_COPY_OUTPUT_BYTES = 16 * 1024;
/** Build now: at most one manual start per project in this long. */
export const READY_COPY_MANUAL_INTERVAL_MS = 10 * 60_000;
/** What a generation cloned, per repository in position order. */
export type ReadyCopyRepositoryResult = { repository: string; repositoryId: string; branch: string | null; commit: string | null;
  /** Where it was cloned under /home/user: <project-folder>/<repository-folder>, the layout its workspaces have. */
  checkoutFolder?: string;
  /** With "fetch submodules" on: each submodule the copy holds, and each it skipped and why. */
  submodules?: ReadyCopySubmodule[] };
/** A submodule of a copy's repository. A create whose creator can't read a fetched one never forks the copy. */
export type ReadyCopySubmodule = { path: string; repository?: string; repositoryId?: string; commit?: string;
  /** Under the checkout's .git, where a fetched one keeps its Git directory. */
  gitDir?: string;
  /** GitHub reported it public at the build's read; a create still asks GitHub again before trusting that. */
  public?: true; fetched: boolean; reason?: string };
export type CloudV2ReadyCopy = {
  id: string; organizationId: string; projectId: string; generation: number; state: ReadyCopyState;
  idempotencyKey: string; machineId: string | null; machinePending: boolean; builtFromBase: string | null;
  computerBuildId: string | null; createdBy: string | null; result: ReadyCopyRepositoryResult[] | null;
  failureReason: string | null; failureRepository: string | null; failureStep: ReadyCopyStep | null; failureDetail: string | null;
  pendingArchive?: ReadyCopyArchive;
  /** Whether everything its setups installed was installed in the real home folder (boat-disk.ts homeOnRealDisk), in this
   * build and in those it began from. Only such a copy is built upon. False for one an older server built. */
  realDisk: boolean;
  stale: boolean; refresh: boolean; machineDeletedAt: Date | null;
  inputs: string | null; manualRetry: boolean; trigger: ReadyCopyTrigger | null; triggeredBy: string | null;
  /** A finer reason for the history line: the submodules switch, which rebuilds as setup_changed. */
  triggerDetail: "submodules_changed" | null;
  setupOutput: string | null; detailPrunedAt: Date | null;
  stoppedAt: Date | null; lastForkedAt: Date | null; createdAt: Date; startedAt: Date | null; finishedAt: Date | null;
};
/** The stop that saved a copy, and its mark: left out when not known, as an older server does. */
type ReadyCopyArchive = { attemptAt: string | null; status: string | null; realDisk?: true };
type Row = {
  id: string; org_id: string; project_id: string; generation: number; state: ReadyCopyState;
  idempotency_key: string; machine_id: string | null; machine_pending: boolean; built_from_base: string | null;
  computer_build_id: string | null; created_by: string | null; result: ReadyCopyRepositoryResult[] | null;
  failure_reason: string | null; failure_repository: string | null; failure_step: ReadyCopyStep | null; failure_detail: string | null;
  archive_snapshot: ReadyCopyArchive & { disk?: string[] } | null;
  stale: boolean; refresh: boolean; machine_deleted_at: Date | null;
  inputs: string | null; manual_retry: boolean; trigger: ReadyCopyTrigger | null; triggered_by: string | null; trigger_detail: "submodules_changed" | null;
  setup_output: string | null; detail_pruned_at: Date | null;
  stopped_at: Date | null; last_forked_at: Date | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
};
const marked = (realDisk: boolean) => realDisk ? { realDisk: true as const } : {};
const copy = (row: Row): CloudV2ReadyCopy => ({
  id: row.id, organizationId: row.org_id, projectId: row.project_id, generation: row.generation, state: row.state,
  idempotencyKey: row.idempotency_key, machineId: row.machine_id, machinePending: row.machine_pending,
  builtFromBase: row.built_from_base, computerBuildId: row.computer_build_id, createdBy: row.created_by, result: row.result,
  failureReason: row.failure_reason, failureRepository: row.failure_repository, failureStep: row.failure_step, failureDetail: row.failure_detail,
  ...(row.state === "building" && row.archive_snapshot ? { pendingArchive: row.archive_snapshot } : {}),
  realDisk: row.archive_snapshot?.realDisk === true,
  stale: row.stale, refresh: row.refresh, machineDeletedAt: row.machine_deleted_at, inputs: row.inputs, manualRetry: row.manual_retry,
  trigger: row.trigger, triggeredBy: row.triggered_by, triggerDetail: row.trigger_detail ?? null, setupOutput: row.setup_output, detailPrunedAt: row.detail_pruned_at,
  stoppedAt: row.stopped_at, lastForkedAt: row.last_forked_at, createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at,
});

/** The organization's live base-only Cloud Computer build: tools only, no
 * repository source, so only it may start a ready copy. */
export type ReadyCopyBase = { buildId: string; snapshot: string;
  /** Null for a base Zeros prepared (automatic). Never a copy's creator: that is its project's owner or creator. */
  createdBy: string | null; shared: boolean };

/** A project as its copy is built: its repositories in position order. Not
 * buildable while a personal project's member has left or the organization no
 * longer allows personal projects. */
export type ReadyCopyProject = {
  id: string; organizationId: string; name: string; level: CloudProjectLevel; ownerUserId: string | null; createdBy: string | null;
  buildable: boolean;
  repositories: { repository: string; repositoryId: string; connectionId: string | null; defaultBranch: string | null; setup: string | null;
    setupScript: string | null; fetchSubmodules: boolean }[];
};

/** A failed build's machine with everything its setup left, its checkouts and what its disk must read (readyCopyDiskLines). */
export type KeptReadyCopyMachine = { copyId: string; machineId: string; repositories: ReadyCopyRepositoryResult[]; disk: string[]; realDisk: boolean };

/** What a build begins from: the copy that serves, when it has the mark and is of the live Cloud Computer; else that one,
 * which is how a project gets rid of what an unmarked build holds. */
const beginsFrom = (base: ReadyCopyBase, ready: CloudV2ReadyCopy | null) =>
  ready?.realDisk && ready.computerBuildId === base.buildId ? `copy:${ready.id}` : `snapshot:${base.snapshot}`;

export type ReadyCopyFork = { copyId: string; key: string; machineId: string; sandboxId: string | null; requestedAt: Date };

/** Whether a personal project may still build: personal projects allowed, its member still in the organization. */
const PERSONAL_BUILDABLE_SQL = sql`(o.cloud_personal_projects_allowed AND EXISTS (SELECT 1 FROM organization_members m
  JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL WHERE m.org_id=p.org_id AND m.user_id=p.owner_user_id))`;
const PERSONAL_BUILDABLE = PERSONAL_BUILDABLE_SQL.text;
const ORGANIZATION_AVAILABLE_SQL = sql`o.deleted_at IS NULL AND o.lifecycle_status='active' AND cloud_organization_enabled(o)`;
const ORGANIZATION_AVAILABLE = ORGANIZATION_AVAILABLE_SQL.text;
const nonNegative = (value: number) => SqlFragment.integer(value, 0, Number.MAX_SAFE_INTEGER);
/** A sweep statement's own clock parameter; the sweep probe passes a literal instead. */
const BOUND_NOW = sql`$1::timestamptz`;

// Candidate sources (`FROM … WHERE …`): each maintenance statement selects from
// one, and the sweep probe (sweep-probe.ts) asks whether any row exists.
/** Copies of organizations deleted or without cloud access. */
const UNAVAILABLE_ORGANIZATION = sql`FROM cloud_v2_ready_copies c WHERE c.state IN ('building','ready')
  AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=c.org_id AND ${ORGANIZATION_AVAILABLE_SQL})`;
/** Copies of removed projects, and of personal projects whose member left. */
const UNAVAILABLE_PROJECT = sql`FROM cloud_v2_ready_copies c WHERE c.state IN ('building','ready')
  AND NOT EXISTS (SELECT 1 FROM cloud_projects p WHERE p.id=c.project_id AND p.org_id=c.org_id AND (p.level='organization' OR EXISTS (
    SELECT 1 FROM organization_members m JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
    WHERE m.org_id=p.org_id AND m.user_id=p.owner_user_id)))`;
/** Copies of a project with a repository on an uninstalled GitHub App. */
const REMOVED_CONNECTION = sql`FROM cloud_v2_ready_copies c WHERE c.state IN ('building','ready')
  AND EXISTS (SELECT 1 FROM cloud_project_repositories r JOIN cloud_github_installations i ON i.id=r.connection
    WHERE r.project_id=c.project_id AND i.state='uninstalled')`;
const expiringCopies = (now: SqlFragment) => sql`FROM cloud_v2_ready_copies c WHERE c.state='ready' AND NOT c.stale
  AND c.stopped_at <= ${now} - make_interval(secs => ${nonNegative(READY_COPY_EXPIRY_MS)}::double precision / 1000)`;
const interruptedCopies = (now: SqlFragment) => sql`FROM cloud_v2_ready_copies c WHERE c.state='building' AND c.started_at IS NOT NULL
  AND coalesce(c.heartbeat_at, c.started_at) < ${now} - interval '5 minutes'`;
/** A personal project refreshes only while personal projects are allowed and its member stays. */
const refreshableCopies = (now: SqlFragment) => sql`FROM cloud_v2_ready_copies r
  JOIN organizations o ON o.id=r.org_id AND ${ORGANIZATION_AVAILABLE_SQL}
  JOIN cloud_projects p ON p.id=r.project_id AND p.org_id=r.org_id
  WHERE r.state='ready'
    AND (r.stale OR r.stopped_at <= ${now} - make_interval(secs => ${nonNegative(READY_COPY_REFRESH_MS)}::double precision / 1000))
    AND coalesce(r.last_forked_at, r.created_at) > ${now} - make_interval(secs => ${nonNegative(READY_COPY_UNUSED_MS)}::double precision / 1000)
    AND (p.level='organization' OR ${PERSONAL_BUILDABLE_SQL})
    AND NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copies b WHERE b.project_id=r.project_id AND b.state='building')`;
/** Projects whose latest generation failed, none building. Those rows are found first (OFFSET keeps the planner from
 * joining), then each one's organization and project are looked up alone: a sweep asks this every time, and joined it
 * would ask for the plan of every organization there is (organization-plan-lookup.integration.test.ts). */
const failedCopies = (which: SqlFragment) => sql`FROM (SELECT f.* FROM cloud_v2_ready_copies f WHERE f.state='failed'
    AND NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copies n WHERE n.project_id=f.project_id AND (n.state='building' OR n.generation>f.generation))
    AND ${which} OFFSET 0) f
  WHERE (SELECT count(*) FROM organizations o JOIN cloud_projects p ON p.id=f.project_id AND p.org_id=o.id
    WHERE o.id=f.org_id AND ${ORGANIZATION_AVAILABLE_SQL} AND (p.level='organization' OR ${PERSONAL_BUILDABLE_SQL}))>0`;
const NONE_READY = sql`NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copies r WHERE r.project_id=f.project_id AND r.state='ready')`;
/** With an older one still ready, `f` is due its automatic retry an hour later, unless the last READY_COPY_RETRY_LIMIT
 * failed on the same inputs with none started by hand (retryState then says stopped). */
const updateRetryDue = (now: SqlFragment) => sql`(coalesce(f.finished_at, f.updated_at) <= ${now} - make_interval(secs => ${nonNegative(READY_COPY_RETRY_FIRST_MS)}::double precision / 1000)
  AND (SELECT count(*) < ${nonNegative(READY_COPY_RETRY_LIMIT)} OR bool_or(x.manual_retry AND x.generation > f.generation - ${nonNegative(READY_COPY_RETRY_LIMIT - 1)})
    FROM cloud_v2_ready_copies x WHERE x.project_id=f.project_id AND x.generation > f.generation - ${nonNegative(READY_COPY_RETRY_LIMIT)}
      AND x.state='failed' AND x.inputs IS NOT DISTINCT FROM f.inputs))`;
const REQUESTED_WITH_BASE = sql`FROM cloud_projects p JOIN organizations o ON o.id=p.org_id AND ${ORGANIZATION_AVAILABLE_SQL}
  JOIN cloud_v2_computers c ON c.org_id=p.org_id
  JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id AND b.state='succeeded' AND b.base_only
  WHERE p.copy_requested_at IS NOT NULL`;
/** Started by a person or by their change of the project. No workspace waits for a build, so none makes one urgent. */
const FOREGROUND_COPY = sql`(c.manual_retry OR coalesce(c.trigger IN
    ('manual','project_created','repositories_changed','setup_changed','branch_changed','secrets_changed'), NOT c.refresh))`;
const queuedCopies = (now: SqlFragment) => sql`FROM cloud_v2_ready_copies c
  JOIN organizations o ON o.id=c.org_id AND ${ORGANIZATION_AVAILABLE_SQL}
  WHERE c.state='building' AND c.started_at IS NULL AND (NOT c.refresh OR (
    (SELECT count(*) FROM cloud_v2_ready_copies s WHERE s.refresh AND s.started_at > ${now} - interval '1 minute') < ${nonNegative(READY_COPY_REFRESH_STARTS.perMinute)}
    AND (SELECT count(*) FROM cloud_v2_ready_copies s WHERE s.refresh AND s.started_at > ${now} - interval '1 hour') < ${nonNegative(READY_COPY_REFRESH_STARTS.perHour)}))`;
/** A failed build's machine that waits for the next try (KeptReadyCopyMachine). Over once its time is, its project,
 * organization, member or GitHub App is gone, or a later generation is built from anything else or has ended. */
const keptMachine = (now: SqlFragment) => sql`(c.state='failed' AND c.archive_snapshot->'disk' IS NOT NULL
  AND c.finished_at > ${now} - make_interval(secs => ${nonNegative(READY_COPY_KEEP_MS)}::double precision / 1000)
  AND EXISTS (SELECT 1 FROM cloud_projects p JOIN organizations o ON o.id=p.org_id AND ${ORGANIZATION_AVAILABLE_SQL}
    WHERE p.id=c.project_id AND p.org_id=c.org_id AND (p.level='organization' OR ${PERSONAL_BUILDABLE_SQL}))
  AND NOT EXISTS (SELECT 1 FROM cloud_project_repositories r JOIN cloud_github_installations i ON i.id=r.connection
    WHERE r.project_id=c.project_id AND i.state='uninstalled')
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copies n WHERE n.project_id=c.project_id AND n.generation>c.generation
    AND (n.state<>'building' OR n.inputs IS DISTINCT FROM c.inputs)))`;
const cleanableCopies = (now: SqlFragment) => sql`FROM cloud_v2_ready_copies c WHERE c.state IN ('failed','retired') AND c.machine_deleted_at IS NULL
  AND (c.machine_id IS NOT NULL OR c.machine_pending) AND NOT coalesce(${keptMachine(now)}, false)
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copy_forks f WHERE f.copy_id=c.id AND f.completed_at IS NULL
    AND f.requested_at > ${now} - make_interval(secs => ${nonNegative(KEY_WINDOW_MS)}::double precision / 1000))`;

/** Lock order, for every transaction that touches these rows: the
 * organization row (Cloud Computer, project and deletion paths), then ready
 * copy rows in ascending id, then Cloud Computer build rows. A transaction
 * takes the strongest lock it will need on a row the first time it touches it
 * and never upgrades one (a shared lock followed by a write to the same row
 * deadlocks two creates); multi-row writes lock through an id-ordered subquery. */
export class CloudV2ReadyCopies {
  constructor(private readonly pool: pg.Pool) {}

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> { return withSystemTx(this.pool, work); }

  /** One submodule level of a repository at a commit, read only on a miss (cloud/submodules.ts). */
  submoduleLevel(organizationId: string, repository: { repository: string; repositoryId: string }, commit: string, read: () => Promise<SubmoduleLevel>) {
    return rememberedSubmoduleLevel(work => this.tx(work), organizationId, repository, commit, read);
  }

  async base(organizationId: string): Promise<ReadyCopyBase | null> {
    const row = (await this.tx(tx => tx.query<{ id: string; snapshot_name: string; created_by: string | null; base_shared: boolean; automatic: boolean }>(
      `SELECT b.id, c.snapshot_name, b.created_by, b.base_shared, b.automatic FROM cloud_v2_computers c
       JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id AND b.state='succeeded' AND b.base_only
       JOIN organizations o ON o.id=c.org_id AND ${ORGANIZATION_AVAILABLE}
       WHERE c.org_id=$1 AND c.snapshot_name IS NOT NULL`, [organizationId]))).rows[0];
    // Any live base: it holds no source, and a copy is built as its project's owner or creator, never the base's. So a
    // base whose creator's account is gone (created_by ON DELETE SET NULL) is as usable as one Zeros prepared, the same
    // rule computer.ts readBase uses; otherwise its projects would wait forever while ensureBase calls it ready.
    if (!row) return null;
    return { buildId: row.id, snapshot: row.snapshot_name, createdBy: row.created_by, shared: row.base_shared };
  }

  /** Null once the project is gone or its organization is unavailable. */
  async project(projectId: string): Promise<ReadyCopyProject | null> {
    return this.tx(async tx => {
      const row = (await tx.query<{ id: string; org_id: string; name: string; level: CloudProjectLevel; owner_user_id: string | null;
        created_by: string | null; buildable: boolean }>(
        `SELECT p.id, p.org_id, p.name, p.level, p.owner_user_id, p.created_by, (p.level='organization' OR ${PERSONAL_BUILDABLE}) AS buildable
         FROM cloud_projects p JOIN organizations o ON o.id=p.org_id AND ${ORGANIZATION_AVAILABLE} WHERE p.id=$1`, [projectId])).rows[0];
      if (!row) return null;
      const repositories = (await tx.query<{ repository: string; repository_id: string; connection: string | null; default_branch: string | null; setup: string | null;
        setup_script: string | null; fetch_submodules: boolean }>(
        "SELECT repository, repository_id, connection, default_branch, setup, setup_script, fetch_submodules FROM cloud_project_repositories WHERE project_id=$1 ORDER BY position", [projectId])).rows;
      return { id: row.id, organizationId: row.org_id, name: row.name, level: row.level, ownerUserId: row.owner_user_id, createdBy: row.created_by,
        buildable: row.buildable, repositories: repositories.map(entry => ({ repository: entry.repository, repositoryId: entry.repository_id,
          connectionId: entry.connection, defaultBranch: entry.default_branch, setup: entry.setup, setupScript: entry.setup_script,
          fetchSubmodules: entry.fetch_submodules })) };
    });
  }

  /** The organization's projects that should hold a copy now: every organization
   * project, and personal ones only once their member asked (a create or a save). */
  async organizationProjects(organizationId: string, limit = 500): Promise<string[]> {
    const { rows } = await this.tx(tx => tx.query<{ id: string }>(
      `SELECT p.id FROM cloud_projects p JOIN organizations o ON o.id=p.org_id AND ${ORGANIZATION_AVAILABLE}
       WHERE p.org_id=$1 AND (p.level='organization' OR p.copy_requested_at IS NOT NULL) ORDER BY p.created_at, p.id LIMIT $2`, [organizationId, limit]));
    return rows.map(row => row.id);
  }

  /** A project asked for its first copy while its organization had no base: it is queued once one is live. */
  async requestWhenBaseReady(projectId: string): Promise<void> {
    await this.tx(tx => tx.query("UPDATE cloud_projects SET copy_requested_at=coalesce(copy_requested_at, clock_timestamp()) WHERE id=$1", [projectId]));
  }

  async requestDelivered(projectId: string): Promise<void> {
    await this.tx(tx => tx.query("UPDATE cloud_projects SET copy_requested_at=NULL WHERE id=$1 AND copy_requested_at IS NOT NULL", [projectId]));
  }

  /** Projects still waiting for a base that is now live, oldest first. */
  async requestedWithBase(limit = 25): Promise<{ organizationId: string; projectId: string }[]> {
    const { rows } = await this.tx(tx => tx.query<{ org_id: string; id: string }>(
      `SELECT p.org_id, p.id ${REQUESTED_WITH_BASE.text} ORDER BY p.copy_requested_at, p.id LIMIT $1`, [limit]));
    return rows.map(row => ({ organizationId: row.org_id, projectId: row.id }));
  }

  /** Queues a generation, or joins the one already building for this project. */
  async request(input: { organizationId: string; projectId: string; createdBy: string; computerBuildId: string;
    builtFromBase: string; refresh?: boolean; now?: Date; inputs?: string | null; manualRetry?: boolean;
    trigger?: ReadyCopyTrigger; triggerDetail?: "submodules_changed"; triggeredBy?: string | null }): Promise<CloudV2ReadyCopy> {
    const id = randomUUID();
    return this.tx(async tx => {
      // Two servers that queue at the same moment choose the same generation number, and Postgres may notice that before it
      // notices the running build: either way the later one joins. It tries again when that build has already ended.
      for (let attempt = 0; attempt < 3; attempt++) {
        const queued = await tx.query(
          `INSERT INTO cloud_v2_ready_copies (id, org_id, project_id, generation, state, idempotency_key, built_from_base,
             computer_build_id, created_by, refresh, created_at, updated_at, inputs, manual_retry, trigger, triggered_by, trigger_detail)
           SELECT $1,$2,$3,coalesce((SELECT max(generation) FROM cloud_v2_ready_copies WHERE project_id=$3),0)+1,
             'building',$4,$5,$6,$7,$8,coalesce($9,clock_timestamp()),coalesce($9,clock_timestamp()),$10,$11,$12,$13,$14
           WHERE EXISTS (SELECT 1 FROM cloud_projects WHERE id=$3 AND org_id=$2)
           ON CONFLICT DO NOTHING`,
          [id, input.organizationId, input.projectId, `ready-copy:${id}`, input.builtFromBase, input.computerBuildId,
            input.createdBy, input.refresh === true, input.now ?? null, input.inputs ?? null, input.manualRetry === true,
            input.trigger ?? null, input.triggeredBy ?? null, input.triggerDetail ?? null]);
        // A new generation is claimable at once and sets no deadline: wake every replica's lifecycle (at commit) so a
        // sweep the probe gated still claims it now. A request that joins the building generation needs no notice.
        if (queued.rowCount === 1) await tx.query("SELECT pg_notify('zeros_cloud_v2_lifecycle', '')");
        const row = (await tx.query<Row>("SELECT * FROM cloud_v2_ready_copies WHERE org_id=$1 AND project_id=$2 AND state='building'",
          [input.organizationId, input.projectId])).rows[0];
        if (row) return copy(row);
      }
      throw new HttpError(404, "not_found", "Project not found");
    });
  }

  /** The copy whose stopped machine this is (its newest generation, should several ever share one). */
  async byMachine(machineId: string): Promise<CloudV2ReadyCopy | null> {
    const row = (await this.tx(tx => tx.query<Row>("SELECT * FROM cloud_v2_ready_copies WHERE machine_id=$1 ORDER BY generation DESC LIMIT 1", [machineId]))).rows[0];
    return row ? copy(row) : null;
  }

  async get(id: string): Promise<CloudV2ReadyCopy | null> {
    const row = (await this.tx(tx => tx.query<Row>("SELECT * FROM cloud_v2_ready_copies WHERE id=$1", [id]))).rows[0];
    return row ? copy(row) : null;
  }

  async list(organizationId: string, projectId?: string): Promise<CloudV2ReadyCopy[]> {
    const { rows } = await this.tx(tx => tx.query<Row>(
      `SELECT * FROM cloud_v2_ready_copies WHERE org_id=$1 AND ($2::uuid IS NULL OR project_id=$2) ORDER BY project_id, generation`,
      [organizationId, projectId ?? null]));
    return rows.map(copy);
  }

  /** Each organization project's latest generation that failed after its last
   * ready one, for the Cloud Computer page. Detail is a path at most. A personal
   * project's never reaches an admin. */
  async failures(organizationId: string): Promise<{ projectId: string; project: string; generation: number; reason: string; repository: string | null;
    step: ReadyCopyStep | null; detail: string | null; finishedAt: string }[]> {
    const { rows } = await this.tx(tx => tx.query<{ project_id: string; name: string; generation: number; failure_reason: string;
      failure_repository: string | null; failure_step: ReadyCopyStep | null; failure_detail: string | null; finished_at: Date }>(
      `SELECT DISTINCT ON (f.project_id) f.project_id, p.name, f.generation, f.failure_reason, f.failure_repository, f.failure_step, f.failure_detail, f.finished_at
       FROM cloud_v2_ready_copies f JOIN cloud_projects p ON p.id=f.project_id AND p.org_id=f.org_id AND p.level='organization'
       WHERE f.org_id=$1 AND f.state='failed' AND f.failure_reason IS NOT NULL AND f.finished_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copies n WHERE n.project_id=f.project_id AND n.generation>f.generation AND n.state IN ('ready','retired'))
       ORDER BY f.project_id, f.generation DESC`, [organizationId]));
    return rows.map(row => ({ projectId: row.project_id, project: row.name, generation: row.generation, reason: row.failure_reason,
      repository: row.failure_repository, step: row.failure_step, detail: row.failure_detail, finishedAt: row.finished_at.toISOString() }))
      .sort((a, b) => a.project.localeCompare(b.project));
  }

  /** Projects whose latest generation failed with none ready or building:
   * candidates for an automatic retry once the backoff allows. */
  async unrecovered(limit = 100): Promise<CloudV2ReadyCopy[]> {
    const { rows } = await this.tx(tx => tx.query<Row>(
      `SELECT DISTINCT ON (f.project_id) f.* ${failedCopies(NONE_READY).text} ORDER BY f.project_id, f.generation DESC LIMIT $1`, [limit]));
    return rows.map(copy);
  }

  /** The Cloud Computer page's line per failed organization project: what
   * failed, in which repository and step, how many times in a row, and when the
   * next automatic retry is (null: stopped). */
  async failureSummaries(organizationId: string, now: Date): Promise<(Awaited<ReturnType<CloudV2ReadyCopies["failures"]>>[number]
    & { failures: number; nextRetryAt: string | null })[]> {
    const summaries = [];
    for (const failure of await this.failures(organizationId)) {
      const retry = await this.retryState(failure.projectId, await this.inputs(organizationId, failure.projectId), now);
      summaries.push({ ...failure, failures: Math.max(retry.failures, 1), nextRetryAt: retry.nextAt?.toISOString() ?? null });
    }
    return summaries;
  }

  /** Per project the viewer may see (the organization's and their own): whether its first copy is still being made. */
  async status(organizationId: string, viewerUserId: string | null = null): Promise<Map<string, "ready" | "building" | null>> {
    const { rows } = await this.tx(tx => tx.query<{ project_id: string; ready: boolean; building: boolean }>(
      `SELECT c.project_id, bool_or(c.state='ready') AS ready, bool_or(c.state='building') AS building
       FROM cloud_v2_ready_copies c JOIN cloud_projects p ON p.id=c.project_id AND p.org_id=c.org_id
       WHERE c.org_id=$1 AND (p.level='organization' OR p.owner_user_id=$2::uuid) GROUP BY c.project_id`, [organizationId, viewerUserId]));
    return new Map(rows.map(row => [row.project_id, row.ready ? "ready" : row.building ? "building" : null]));
  }

  /** The generation a workspace may fork now: ready, not stale, stopped recently enough. */
  async forkable(organizationId: string, projectId: string, now: Date): Promise<CloudV2ReadyCopy | null> {
    const row = (await this.tx(tx => tx.query<Row>(
      `SELECT * FROM cloud_v2_ready_copies WHERE org_id=$1 AND project_id=$2 AND state='ready' AND NOT stale
         AND machine_id IS NOT NULL AND stopped_at > $3::timestamptz - make_interval(secs => $4::double precision / 1000)`,
      [organizationId, projectId, now, READY_COPY_EXPIRY_MS]))).rows[0];
    return row ? copy(row) : null;
  }

  async building(organizationId: string, projectId: string): Promise<CloudV2ReadyCopy | null> {
    const row = (await this.tx(tx => tx.query<Row>(
      "SELECT * FROM cloud_v2_ready_copies WHERE org_id=$1 AND project_id=$2 AND state='building'", [organizationId, projectId]))).rows[0];
    return row ? copy(row) : null;
  }

  /** Whether maintenance, a claim or cleanup has anything to do at `now`: the
   * sweep probe's expression, from the same sources those statements use. */
  due(now: Date): SqlFragment {
    const at = SqlFragment.timestamp(now);
    return anyRow([UNAVAILABLE_ORGANIZATION, UNAVAILABLE_PROJECT, REMOVED_CONNECTION, expiringCopies(at), interruptedCopies(at),
      refreshableCopies(at), failedCopies(sql`(${NONE_READY} OR ${updateRetryDue(at)})`), REQUESTED_WITH_BASE, queuedCopies(at), cleanableCopies(at)]);
  }

  /** `due(now)` on its own, in one statement. */
  async anyDue(now: Date): Promise<boolean> {
    const { rows } = await withSystemStatement<{ due: boolean }>(this.pool, sql`SELECT ${this.due(now)} AS due`);
    return rows[0]?.due !== false;
  }

  // ── Builds ──────────────────────────────────────────────

  /** Starts the oldest queued generation. First copies go first; refresh
   * starts stay within READY_COPY_REFRESH_STARTS across the deployment. */
  async claim(now: Date, freeStarts?: CloudV2Compute["freeStarts"]): Promise<CloudV2ReadyCopy | null> {
    // Leave started_at empty while asking Boat. Build now can still make a
    // pending renewal a foreground request. No lock spans the network call.
    const take = async (onlyForeground: boolean): Promise<CloudV2ReadyCopy | null> => {
      const row = await this.tx(async tx => {
        await tx.query("/* lock_purpose='cloud-v2-ready-copy-claim' */ SELECT pg_advisory_xact_lock(hashtextextended('cloud-v2-ready-copy-claim',0))");
        const queued = queuedCopies(BOUND_NOW);
        const filter = onlyForeground ? sql`AND ${FOREGROUND_COPY}` : sql``;
        const claimed = (await tx.query<Row>(
          `UPDATE cloud_v2_ready_copies SET started_at=$1, heartbeat_at=$1, updated_at=$1
           WHERE id=(SELECT c.id ${queued.text} ${filter.text} ORDER BY c.refresh, c.created_at, c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
           RETURNING *`, [now])).rows[0];
        if (claimed || !onlyForeground) return claimed;
        return (await tx.query(`SELECT 1 ${queued.text} LIMIT 1`, [now])).rowCount ? "price" as const : null;
      });
      if (row === "price") return await freeStarts!.allow() ? take(false) : null;
      return row ? copy(row) : null;
    };
    return take(!!freeStarts);
  }

  /** Build now can join a renewal already waiting for a free start. */
  async requestNow(id: string, userId: string | null): Promise<void> {
    await this.tx(tx => tx.query(`UPDATE cloud_v2_ready_copies SET manual_retry=true, trigger='manual', triggered_by=$2
      WHERE id=$1 AND state='building' AND started_at IS NULL AND NOT manual_retry`, [id, userId]));
  }

  async foreground(id: string): Promise<boolean> {
    return this.tx(async tx => (await tx.query<{ requested: boolean }>(
      `SELECT ${FOREGROUND_COPY.text} AS requested FROM cloud_v2_ready_copies c WHERE c.id=$1`, [id])).rows[0]?.requested === true);
  }

  /** Keep the stopped machine and checkout list until its verification fork is free. */
  async deferVerification(id: string, verification: { repositories: ReadyCopyRepositoryResult[]; stoppedAt: Date; archive: ReadyCopyArchive }): Promise<void> {
    await this.tx(tx => tx.query(`UPDATE cloud_v2_ready_copies SET started_at=NULL, heartbeat_at=NULL,
      result=$2, stopped_at=$3, archive_snapshot=$4
      WHERE id=$1 AND state='building' AND NOT machine_pending`, [id, JSON.stringify(verification.repositories),
      verification.stoppedAt, JSON.stringify(verification.archive)]));
  }

  async heartbeat(id: string): Promise<void> {
    await this.tx(tx => tx.query("UPDATE cloud_v2_ready_copies SET heartbeat_at=clock_timestamp() WHERE id=$1 AND state='building'", [id]));
  }

  /** Persists the intent before Boat is asked, so a crash replays the key. */
  async machinePending(id: string): Promise<boolean> {
    const { rowCount } = await this.tx(tx => tx.query(
      "UPDATE cloud_v2_ready_copies SET machine_pending=true, updated_at=clock_timestamp() WHERE id=$1 AND state='building'", [id]));
    return !!rowCount;
  }

  async machineCreated(id: string, machineId: string): Promise<void> {
    await this.tx(tx => tx.query(
      "UPDATE cloud_v2_ready_copies SET machine_id=$2, machine_pending=false, updated_at=clock_timestamp() WHERE id=$1", [id, machineId]));
  }

  /** The machine the generation before `job` kept, when this one is built from the same and its folders are `layout`: its
   * row names it from here on, the older one no longer, so one row at a time answers for it. */
  async takeKept(job: Pick<CloudV2ReadyCopy, "id" | "projectId" | "generation" | "inputs">, layout: readonly string[], now: Date): Promise<KeptReadyCopyMachine | null> {
    return this.tx(async tx => {
      const rows = (await tx.query<Row & { kept: boolean }>(`SELECT c.*, coalesce(${keptMachine(BOUND_NOW).text}, false) AS kept FROM cloud_v2_ready_copies c
        WHERE c.project_id=$2 AND c.generation IN ($3::integer-1,$3::integer) ORDER BY c.id FOR UPDATE OF c`, [now, job.projectId, job.generation])).rows;
      const own = rows.find(row => row.id === job.id), from = rows.find(row => row.id !== job.id);
      if (own?.state !== "building" || own.machine_id || own.machine_pending || !from?.kept || !from.machine_id || from.machine_deleted_at
        || from.inputs === null || from.inputs !== own.inputs || !from.result || !from.archive_snapshot?.disk) return null;
      if (JSON.stringify(from.result.map(entry => entry.checkoutFolder)) !== JSON.stringify(layout)) return null;
      await tx.query("UPDATE cloud_v2_ready_copies SET machine_id=NULL, result=NULL, archive_snapshot=NULL, updated_at=clock_timestamp() WHERE id=$1", [from.id]);
      await tx.query("UPDATE cloud_v2_ready_copies SET machine_id=$2, updated_at=clock_timestamp() WHERE id=$1", [own.id, from.machine_id]);
      return { copyId: from.id, machineId: from.machine_id, repositories: from.result, disk: from.archive_snapshot.disk,
        realDisk: from.archive_snapshot.realDisk === true };
    });
  }

  /** A taken machine that is of no use: back to the failed build it came from, which keeps it no longer, so cleanup
   * deletes it. This generation is queued again and builds in full. */
  async giveBack(id: string, kept: KeptReadyCopyMachine): Promise<void> {
    await this.tx(async tx => {
      await tx.query("SELECT id FROM cloud_v2_ready_copies WHERE id=ANY($1) ORDER BY id FOR UPDATE", [[id, kept.copyId]]);
      const freed = await tx.query(`UPDATE cloud_v2_ready_copies SET machine_id=NULL, started_at=NULL, heartbeat_at=NULL, updated_at=clock_timestamp()
        WHERE id=$1 AND state='building' AND machine_id=$2`, [id, kept.machineId]);
      if (freed.rowCount) await tx.query("UPDATE cloud_v2_ready_copies SET machine_id=$2, updated_at=clock_timestamp() WHERE id=$1", [kept.copyId, kept.machineId]);
    });
  }

  /** The previous ready generation stays the one workspaces fork. `kept`: its machine waits for the next try. */
  async fail(id: string, reason: string, now = new Date(), where: { repository?: string | null; step?: ReadyCopyStep | null;
    detail?: string | null; output?: string | null; kept?: Omit<KeptReadyCopyMachine, "copyId" | "machineId"> | null } = {}): Promise<void> {
    const code = /^[a-z0-9_]{1,64}$/.test(reason) ? reason : "ready_copy_failed";
    const repository = where.repository && /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/.test(where.repository) ? where.repository : null;
    await this.tx(async tx => {
      await tx.query(
        `UPDATE cloud_v2_ready_copies SET state='failed', failure_reason=$2, failure_detail=$4, setup_output=$5, failure_repository=$6, failure_step=$7,
           finished_at=$3, updated_at=$3, result=coalesce($8::jsonb, result), archive_snapshot=coalesce($9::jsonb, archive_snapshot) WHERE id=$1 AND state='building'`,
        [id, code, now, where.detail?.slice(0, 1100) || null, where.output ? tailBytes(where.output, READY_COPY_OUTPUT_BYTES) : null,
          repository, where.step ?? null, where.kept ? JSON.stringify(where.kept.repositories) : null,
          where.kept ? JSON.stringify({ attemptAt: null, status: null, disk: where.kept.disk, ...marked(where.kept.realDisk) }) : null]);
      await this.pruneDetail(tx, id);
    });
  }

  /** The atomic pointer switch: the previous ready generation retires in the
   * same transaction this one becomes ready. */
  async promote(id: string, result: { repositories: ReadyCopyRepositoryResult[]; stoppedAt: Date; archive?: ReadyCopyArchive }): Promise<boolean> {
    return this.tx(async tx => {
      const target = (await tx.query<{ project_id: string }>("SELECT project_id FROM cloud_v2_ready_copies WHERE id=$1", [id])).rows[0];
      if (!target) return false;
      // This generation and the ready one it replaces, locked together in id order.
      const locked = (await tx.query<Row>(`SELECT * FROM cloud_v2_ready_copies WHERE project_id=$1 AND (id=$2 OR state='ready') ORDER BY id FOR UPDATE`,
        [target.project_id, id])).rows;
      const row = locked.find(candidate => candidate.id === id);
      if (!row || row.state !== "building" || !row.machine_id) return false;
      await tx.query(`UPDATE cloud_v2_ready_copies SET state='retired', updated_at=clock_timestamp() WHERE project_id=$1 AND state='ready' AND id<>$2`,
        [row.project_id, id]);
      // The project's last use goes on with it: counted anew from each weekly build, READY_COPY_UNUSED_MS would never pass.
      const replaced = locked.find(candidate => candidate.id !== id);
      await tx.query(`UPDATE cloud_v2_ready_copies SET state='ready', stale=false, result=$2, stopped_at=$3, archive_snapshot=$4,
        last_forked_at=$5, finished_at=clock_timestamp(), updated_at=clock_timestamp() WHERE id=$1`,
        [id, JSON.stringify(result.repositories), result.stoppedAt, result.archive ? JSON.stringify(result.archive) : null,
          replaced ? replaced.last_forked_at ?? replaced.created_at : null]);
      await this.pruneDetail(tx, id);
      return true;
    });
  }

  async retire(id: string): Promise<void> {
    await this.tx(tx => tx.query("UPDATE cloud_v2_ready_copies SET state='retired', updated_at=clock_timestamp() WHERE id=$1 AND state='ready'", [id]));
  }

  /** Copies of organizations deleted or without cloud access, of removed
   * projects, and of personal projects whose member left: retired, or failed
   * while building, so cleanup deletes their machines. */
  async retireUnavailable(): Promise<number> {
    const { rowCount } = await this.tx(tx => tx.query(`UPDATE cloud_v2_ready_copies SET
        state=CASE WHEN state='building' THEN 'failed' ELSE 'retired' END,
        failure_reason=CASE WHEN state='building' THEN 'organization_unavailable' ELSE failure_reason END, updated_at=clock_timestamp()
      WHERE id IN (SELECT c.id ${UNAVAILABLE_ORGANIZATION.text} ORDER BY c.id FOR UPDATE OF c)`));
    const orphans = await this.tx(tx => tx.query(`UPDATE cloud_v2_ready_copies SET state=CASE WHEN state='building' THEN 'failed' ELSE 'retired' END,
        failure_reason=CASE WHEN state='building' THEN 'project_unavailable' ELSE failure_reason END, updated_at=clock_timestamp()
      WHERE id IN (SELECT c.id ${UNAVAILABLE_PROJECT.text} ORDER BY c.id FOR UPDATE OF c)`));
    // Retention S4: a copy of a project with a repository on a GitHub App that was uninstalled (a removed connection's
    // row is retired by its delete trigger, 0265). Its machine holds that repository's clone.
    const uninstalled = await this.tx(tx => tx.query(`UPDATE cloud_v2_ready_copies SET state=CASE WHEN state='building' THEN 'failed' ELSE 'retired' END,
        failure_reason=CASE WHEN state='building' THEN 'connection_removed' ELSE failure_reason END, updated_at=clock_timestamp()
      WHERE id IN (SELECT c.id ${REMOVED_CONNECTION.text} ORDER BY c.id FOR UPDATE OF c)`));
    return (rowCount ?? 0) + (orphans.rowCount ?? 0) + (uninstalled.rowCount ?? 0);
  }

  /** Past READY_COPY_HISTORY_LIMIT generations a row keeps its result, not its detail. */
  private async pruneDetail(tx: Tx, id: string): Promise<void> {
    await tx.query(`UPDATE cloud_v2_ready_copies SET setup_output=NULL, failure_detail=NULL, detail_pruned_at=clock_timestamp()
      WHERE id IN (SELECT o.id FROM cloud_v2_ready_copies o JOIN cloud_v2_ready_copies c ON c.id=$1
        WHERE o.project_id=c.project_id AND o.detail_pruned_at IS NULL ORDER BY o.generation DESC OFFSET $2)`, [id, READY_COPY_HISTORY_LIMIT]);
  }

  /** A project's generations, newest first, within the history bound. */
  async history(organizationId: string, projectId: string): Promise<CloudV2ReadyCopy[]> {
    const { rows } = await this.tx(tx => tx.query<Row>(
      `SELECT * FROM cloud_v2_ready_copies WHERE org_id=$1 AND project_id=$2 ORDER BY generation DESC LIMIT $3`,
      [organizationId, projectId, READY_COPY_HISTORY_LIMIT]));
    return rows.map(copy);
  }

  /** Whether Build now may start one: at most one manual start per project per READY_COPY_MANUAL_INTERVAL_MS. */
  async manualAllowed(projectId: string, now: Date): Promise<boolean> {
    const { rows } = await this.tx(tx => tx.query<{ recent: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM cloud_v2_ready_copies WHERE project_id=$1 AND trigger='manual'
         AND created_at > $2::timestamptz - make_interval(secs => $3::double precision / 1000)) AS recent`,
      [projectId, now, READY_COPY_MANUAL_INTERVAL_MS]));
    return !rows[0]?.recent;
  }

  /** A fork of this generation lacked a checkout, or held another commit: never forked again, and rebuilt. */
  async distrust(id: string): Promise<void> {
    await this.tx(tx => tx.query("UPDATE cloud_v2_ready_copies SET stale=true, updated_at=clock_timestamp() WHERE id=$1 AND state='ready'", [id]));
  }

  /** A base change rebuilds all copies. A first push only affects projects using that source. */
  async markStale(organizationId: string, source?: { repository: string }): Promise<number> {
    const { rowCount } = await this.tx(tx => tx.query(
      `UPDATE cloud_v2_ready_copies SET stale=true, updated_at=clock_timestamp() WHERE id IN (SELECT id FROM cloud_v2_ready_copies
        WHERE org_id=$1 AND state='ready' AND NOT stale AND ($2::text IS NULL OR EXISTS (
          SELECT 1 FROM cloud_project_repositories r WHERE r.project_id=cloud_v2_ready_copies.project_id AND r.repository=lower($2)
        )) ORDER BY id FOR UPDATE)`, [organizationId, source?.repository ?? null]));
    return rowCount ?? 0;
  }

  /** Copies near Boat's deletion of their stopped disk are never forked again. */
  async markExpiring(now: Date): Promise<number> {
    const { rowCount } = await this.tx(tx => tx.query(
      `UPDATE cloud_v2_ready_copies SET stale=true, updated_at=$1 WHERE id IN (SELECT c.id ${expiringCopies(BOUND_NOW).text} ORDER BY c.id FOR UPDATE)`, [now]));
    return rowCount ?? 0;
  }

  /** Builds a server stopped running: failed, so cleanup deletes their machine. */
  async failInterrupted(now: Date): Promise<number> {
    const { rowCount } = await this.tx(tx => tx.query(
      `UPDATE cloud_v2_ready_copies SET state='failed', failure_reason='ready_copy_interrupted', finished_at=$1, updated_at=$1
       WHERE id IN (SELECT c.id ${interruptedCopies(BOUND_NOW).text} ORDER BY c.id FOR UPDATE)`, [now]));
    return rowCount ?? 0;
  }

  /** Ready copies due a new generation: stale, or stopped a week ago, and with a
   * new workspace within READY_COPY_UNUSED_MS, not while one builds.
   * The retry backoff is the caller's (retryState). */
  async refreshCandidates(now: Date, limit = 100): Promise<CloudV2ReadyCopy[]> {
    const { rows } = await this.tx(tx => tx.query<Row>(
      `SELECT r.* ${refreshableCopies(BOUND_NOW).text} ORDER BY r.stale DESC, r.stopped_at, r.id LIMIT $2`, [now, limit]));
    return rows.map(copy);
  }

  /** Ready copies whose latest update failed and is due its automatic retry, in use or not. */
  async failedUpdates(now: Date, limit = 100): Promise<CloudV2ReadyCopy[]> {
    const { rows } = await this.tx(tx => tx.query<Row>(
      `SELECT r.* FROM cloud_v2_ready_copies r WHERE r.state='ready' AND r.project_id IN (SELECT f.project_id ${failedCopies(updateRetryDue(BOUND_NOW)).text})
       ORDER BY r.stopped_at, r.id LIMIT $2`, [now, limit]));
    return rows.map(copy);
  }

  /** Whether a first copy for this project may be queued now: none building
   * or ready, and the retry backoff allows it for these inputs. */
  async mayQueueFirst(projectId: string, now: Date, inputs: string | null = null): Promise<boolean> {
    const { rows } = await this.tx(tx => tx.query<{ blocked: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM cloud_v2_ready_copies WHERE project_id=$1 AND state IN ('building','ready')) AS blocked`, [projectId]));
    return !rows[0]?.blocked && (await this.retryState(projectId, inputs, now)).allowed;
  }

  /** Consecutive failed generations since the last ready or building one,
   * counted while their inputs equal `inputs` and up to a Retry now or Build now. */
  async retryState(projectId: string, inputs: string | null, now: Date): Promise<ReadyCopyRetry> {
    const { rows } = await this.tx(tx => tx.query<{ state: ReadyCopyState; inputs: string | null; manual_retry: boolean; finished_at: Date | null }>(
      `SELECT state, inputs, manual_retry, finished_at FROM cloud_v2_ready_copies WHERE project_id=$1 ORDER BY generation DESC LIMIT $2`,
      [projectId, READY_COPY_RETRY_LIMIT + 1]));
    let failures = 0, last: Date | null = null;
    for (const row of rows) {
      if (row.state !== "failed" || row.inputs !== inputs) break;
      failures++; last ??= row.finished_at;
      if (row.manual_retry) break;
    }
    if (!failures) return { failures, nextAt: now, allowed: true };
    if (failures >= READY_COPY_RETRY_LIMIT) return { failures, nextAt: null, allowed: false };
    const nextAt = new Date((last ?? now).getTime() + Math.min(READY_COPY_RETRY_FIRST_MS * 2 ** (failures - 1), READY_COPY_RETRY_MAX_MS));
    return { failures, nextAt, allowed: nextAt.getTime() <= now.getTime() };
  }

  /** What a project's copy is built from; see READY_COPY_RETRY_LIMIT. Null without a base or project. */
  async inputs(organizationId: string, projectId: string): Promise<string | null> {
    const base = await this.base(organizationId), project = await this.project(projectId);
    if (!base || !project || project.organizationId !== organizationId) return null;
    const secrets = (await this.tx(tx => tx.query<{ updated_at: Date }>(
      "SELECT updated_at FROM cloud_v2_ready_copy_secrets WHERE org_id=$1 AND project_id=$2", [organizationId, projectId]))).rows[0];
    return createHash("sha256").update(JSON.stringify(["project", base.buildId, project.level, project.ownerUserId,
      // Fetching submodules and a script the build runs join only when set, so every other copy's inputs stay as they were.
      project.repositories.map(entry => [entry.repositoryId, entry.defaultBranch, entry.setup, ...(entry.fetchSubmodules ? [true] : []),
        ...(!entry.setup && entry.setupScript ? [entry.setupScript] : [])]),
      secrets?.updated_at.toISOString() ?? null])).digest("hex");
  }

  /** Failed or retired generations whose machine can go: not kept for the next try, and no fork that began
   * from it is still waiting for its machine within Boat's key window. */
  async cleanupCandidates(now: Date, limit = 50): Promise<CloudV2ReadyCopy[]> {
    const { rows } = await this.tx(tx => tx.query<Row>(
      `SELECT c.* ${cleanableCopies(BOUND_NOW).text} ORDER BY c.updated_at, c.id LIMIT $2`, [now, limit]));
    return rows.map(copy);
  }

  /** Locked against a fork beginning: retired rows are never forked anew, and
   * a fork that began first is visible here. */
  async deletable(id: string, now: Date): Promise<boolean> {
    return this.tx(async tx => {
      const row = (await tx.query<{ state: ReadyCopyState; kept: boolean }>(
        `SELECT c.state, coalesce(${keptMachine(BOUND_NOW).text}, false) AS kept FROM cloud_v2_ready_copies c WHERE c.id=$2 FOR UPDATE OF c`, [now, id])).rows[0];
      if (!row || !["failed", "retired"].includes(row.state) || row.kept) return false;
      const forks = await tx.query(`SELECT 1 FROM cloud_v2_ready_copy_forks WHERE copy_id=$1 AND completed_at IS NULL
        AND requested_at > $2::timestamptz - make_interval(secs => $3::double precision / 1000)`, [id, now, KEY_WINDOW_MS]);
      return !forks.rowCount;
    });
  }

  async machineDeleted(id: string): Promise<void> {
    await this.tx(tx => tx.query(
      "UPDATE cloud_v2_ready_copies SET machine_deleted_at=clock_timestamp(), machine_pending=false, updated_at=clock_timestamp() WHERE id=$1", [id]));
  }

  /** What a removed project's builds said goes with it. Their rows name the machines still to be deleted, so an
   * organization's go once none is left. */
  async forget(): Promise<void> {
    await this.tx(tx => tx.query(`UPDATE cloud_v2_ready_copies SET setup_output=NULL, failure_detail=NULL, failure_repository=NULL,
        detail_pruned_at=clock_timestamp()
      WHERE id IN (SELECT c.id FROM cloud_v2_ready_copies c WHERE c.state IN ('failed','retired') AND c.detail_pruned_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM cloud_projects p WHERE p.id=c.project_id) ORDER BY c.id FOR UPDATE OF c)`));
    await this.tx(tx => tx.query(`WITH gone AS MATERIALIZED (SELECT c.id FROM cloud_v2_ready_copies c
        WHERE c.state IN ('failed','retired') AND NOT c.machine_pending AND (c.machine_id IS NULL OR c.machine_deleted_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=c.org_id) ORDER BY c.id FOR UPDATE OF c),
      forks AS (DELETE FROM cloud_v2_ready_copy_forks f USING gone WHERE f.copy_id=gone.id)
      DELETE FROM cloud_v2_ready_copies c USING gone WHERE c.id=gone.id`));
  }

  // ── Forks ───────────────────────────────────────────────

  async forkOf(workspaceId: string): Promise<ReadyCopyFork | null> {
    const row = (await this.tx(tx => tx.query<{ copy_id: string; fork_key: string; machine_id: string | null; sandbox_id: string | null; requested_at: Date }>(
      `SELECT f.copy_id, f.fork_key, c.machine_id, f.sandbox_id, f.requested_at FROM cloud_v2_ready_copy_forks f
       JOIN cloud_v2_ready_copies c ON c.id=f.copy_id WHERE f.workspace_id=$1`, [workspaceId]))).rows[0];
    if (!row?.machine_id) return null;
    return { copyId: row.copy_id, key: row.fork_key, machineId: row.machine_id, sandboxId: row.sandbox_id, requestedAt: row.requested_at };
  }

  /** Whether the current VM already has setup from a project build. */
  async isForkSandbox(workspace: Pick<ReadyCopyWorkspace, "id" | "boatSandboxId">): Promise<boolean> {
    if (!workspace.boatSandboxId) return false;
    const result = await this.tx(tx => tx.query(`SELECT 1 FROM cloud_v2_workspaces w
      WHERE w.id=$1 AND w.boat_sandbox_id=$2 AND (w.ready_copy_restore_sandbox_id=$2 OR EXISTS (
        SELECT 1 FROM cloud_v2_ready_copy_forks f WHERE f.workspace_id=w.id AND f.sandbox_id=$2
      ))`, [workspace.id, workspace.boatSandboxId]));
    return Boolean(result.rowCount);
  }

  /** Records the fork before Boat is asked, holding the copy row against a
   * concurrent retire or promote until the fork row commits (both need that
   * row's lock, and a retired copy is never forked anew), and stamps the copy's
   * own use. Never the workspace's activity: active_at belongs to people. Null
   * when it is no longer ready. */
  async beginFork(workspaceId: string, organizationId: string, copyId: string, now: Date): Promise<ReadyCopyFork | null> {
    return this.tx(async tx => {
      const row = (await tx.query<{ machine_id: string | null; project_id: string }>(
        // The write below needs this lock anyway; taking a weaker one first deadlocks concurrent creates.
        `SELECT machine_id, project_id FROM cloud_v2_ready_copies WHERE id=$1 AND org_id=$2 AND state='ready' AND NOT stale FOR NO KEY UPDATE`,
        [copyId, organizationId])).rows[0];
      if (!row?.machine_id) return null;
      const scope = (await tx.query<{ level: CloudProjectLevel; owner_user_id: string | null; workspace_project: string | null;
        creator_user_id: string | null; private_owner_user_id: string | null }>(
        `SELECT p.level, p.owner_user_id, w.project_id AS workspace_project, w.creator_user_id, w.private_owner_user_id
         FROM cloud_projects p JOIN cloud_v2_workspaces w ON w.id=$2 AND w.org_id=p.org_id WHERE p.id=$1`, [row.project_id, workspaceId])).rows[0];
      // Only a workspace of this project forks its copy; a personal project's,
      // only a workspace its member creates for themselves.
      if (!scope || scope.workspace_project !== row.project_id || (scope.level === "personal"
        && (scope.private_owner_user_id !== scope.owner_user_id || scope.creator_user_id !== scope.owner_user_id)))
        throw new HttpError(403, "ready_copy_project_mismatch", "This workspace can't use that project's ready copy.");
      const key = `ready-copy-fork:${workspaceId}`;
      const inserted = await tx.query<{ requested_at: Date }>(
        `INSERT INTO cloud_v2_ready_copy_forks (workspace_id, org_id, copy_id, fork_key, requested_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (workspace_id) DO NOTHING RETURNING requested_at`, [workspaceId, organizationId, copyId, key, now]);
      if (!inserted.rows[0]) return null;
      await tx.query("UPDATE cloud_v2_ready_copies SET last_forked_at=$2 WHERE id=$1", [copyId, now]);
      return { copyId, key, machineId: row.machine_id, sandboxId: null, requestedAt: inserted.rows[0].requested_at };
    });
  }

  /** A new workspace of this project that clones directly: use of the project all the same. Without it a copy that went
   * stale in a long break would stay unused, and block a first one, for good; with it the next sweep refreshes it. */
  async usedDirectly(organizationId: string, projectId: string, now: Date): Promise<void> {
    await this.tx(tx => tx.query("UPDATE cloud_v2_ready_copies SET last_forked_at=$3 WHERE org_id=$1 AND project_id=$2 AND state='ready'", [organizationId, projectId, now]));
  }

  /** A workspace's repositories as [id, checkout folder] in position order, to match a copy's layout. */
  async workspaceLayout(workspaceId: string): Promise<[string, string | null][]> {
    const { rows } = await this.tx(tx => tx.query<{ id: string | null; checkout: string | null }>(
      `SELECT coalesce(r.repository_id, s.repository_id)::text AS id,
         CASE WHEN r.position=0 THEN w.checkout_path ELSE w.folder || '/' || r.folder END AS checkout
       FROM cloud_v2_workspace_repositories r JOIN cloud_v2_workspaces w ON w.id=r.workspace_id
       LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
       WHERE r.workspace_id=$1 ORDER BY r.position`, [workspaceId]));
    return rows.map(row => [row.id ?? "", row.checkout]);
  }

  /** Whether every submodule a copy fetched is one this workspace's creator was shown to read at create. */
  async submodulesReadable(workspaceId: string, result: readonly ReadyCopyRepositoryResult[]): Promise<boolean> {
    if (!result.some(entry => entry.submodules?.some(row => row.fetched))) return true;
    return this.tx(tx => copySubmodulesReadable(tx, workspaceId, result));
  }

  /** Each repository's requested base branch and checkout, for the fork's update. */
  async workspaceBases(workspaceId: string): Promise<{ repository: string; baseBranch: string; checkoutFolder: string | null; first: boolean }[]> {
    const { rows } = await this.tx(tx => tx.query<{ position: number; repository: string; base_branch: string; checkout: string | null }>(
      `SELECT r.position, r.repository, r.base_branch, CASE WHEN r.position=0 THEN w.checkout_path ELSE w.folder || '/' || r.folder END AS checkout
       FROM cloud_v2_workspace_repositories r JOIN cloud_v2_workspaces w ON w.id=r.workspace_id WHERE r.workspace_id=$1 ORDER BY r.position`, [workspaceId]));
    return rows.map(row => ({ repository: row.repository, baseBranch: row.base_branch, checkoutFolder: row.checkout, first: row.position === 0 }));
  }

  async completeFork(workspaceId: string, sandboxId: string | null): Promise<void> {
    await this.tx(tx => tx.query(
      "UPDATE cloud_v2_ready_copy_forks SET sandbox_id=coalesce($2, sandbox_id), completed_at=coalesce(completed_at, clock_timestamp()) WHERE workspace_id=$1",
      [workspaceId, sandboxId]));
  }
}

// ── Builder ───────────────────────────────────────────────

function lostOrRefused(error: unknown): boolean {
  return error instanceof BoatSnapshotExpiredError || error instanceof BoatCreateRejectedError || error instanceof BoatForkRefusedError ||
    (error instanceof CloudProviderError && (error.code === "provider_not_found" || [400, 401, 402, 403, 422].includes(error.httpStatus ?? 0)));
}
function code(error: unknown, fallback: string): string {
  const value = (error as { code?: unknown } | null)?.code;
  return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : fallback;
}
const failure = (reason: string) => Object.assign(new Error(reason), { code: reason });

function tailBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= limit ? text : bytes.subarray(bytes.length - limit).toString("utf8").replace(/^\uFFFD+/, "");
}
/** Every build secret out of a setup's output before it is kept: the exact
 * value, and its base64, base64url and URL-encoded forms. */
export function redactSecrets(output: string, values: readonly string[]): string {
  const forms = values.filter(value => value.length > 0).flatMap(secretForms)
    .filter((form, index, all) => form.length >= 3 && all.indexOf(form) === index).sort((a, b) => b.length - a.length);
  let redacted = output;
  for (const form of forms) redacted = redacted.split(form).join("[redacted]");
  return redacted;
}

/** Setup reads `NAME=<base64>` lines from standard input, then runs with no
 * input at all. Values never reach argv, the environment of anything but
 * this one command, or a file the command did not write itself. */
export function readyCopySetupCommand(dir: string, setup: string, withSecrets: boolean): string {
  return `${asZeros([`cd ${shellQuote(dir)}`, ...(withSecrets ? SETUP_SECRET_LINES : []), setup])} 2>&1`;
}
const SETUP_SECRET_LINES = [
  'while IFS= read -r zeros_secret; do [ -n "$zeros_secret" ] || continue; export "${zeros_secret%%=*}=$(printf %s "${zeros_secret#*=}" | base64 -d)"; done',
  "unset zeros_secret",
  "exec </dev/null",
];
/** The same for a setup script file, admitted and run as a workspace's machine does it (the worker's repository-setup.ts):
 * the file of the cloned commit, whatever an earlier setup made of it, at most 64 KB of text and no link. */
export function readyCopySetupScriptCommand(dir: string, path: string, commit: string, withSecrets: boolean): string {
  const file = shellQuote(`${commit}:${path}`);
  return `${asZeros([
    `cd ${shellQuote(dir)}`,
    "zeros_script=$(mktemp) || exit 1",
    "if ! (",
    "  export GIT_NO_LAZY_FETCH=1",
    '  read_git() { git --no-replace-objects --literal-pathspecs -c core.fsmonitor=false "$@" 2>/dev/null; }',
    `  case "$(read_git ls-tree ${commit} -- ${shellQuote(path)})" in "100644 blob "*|"100755 blob "*) ;; *) exit 1 ;; esac`,
    `  size=$(read_git cat-file -s ${file}) && [ "$size" -ge 1 ] && [ "$size" -le ${REPOSITORY_SETUP_MAX_BYTES} ] &&`,
    `    read_git cat-file blob ${file} >"$zeros_script" && iconv -f UTF-8 -t UTF-8 "$zeros_script" >/dev/null 2>&1 &&`,
    `    [ "$(tr -d '\\000' <"$zeros_script" | wc -c)" -eq "$size" ]`,
    `); then rm -f "$zeros_script"; printf '%s\\n' ${shellQuote(`The setup script ${path} is not a text file of at most 64 KB in the repository.`)}; exit 1; fi`,
    'exec 3<"$zeros_script"; rm -f "$zeros_script"; unset zeros_script',
    ...(withSecrets ? SETUP_SECRET_LINES : []),
    "source /dev/fd/3",
  ])} ${shellQuote(`${dir}/${path}`)} 2>&1`;
}
/** Before stop: nothing of a build's input stays on the disk workspaces fork. */
/** The ignored-file baseline reads at most the files a backup would (checkpoint.ts bounds them); nobody waits on a build. */
export const READY_COPY_BASELINE_SECONDS = 60;
export const READY_COPY_SCRUB_COMMAND = "rm -rf /tmp/zeros-command-input-* /tmp/zeros-job-* 2>/dev/null; sync";

/** Reads each checkout's HEAD (in order), after a sync. A fork that no stop follows needs none. */
export function readyCopyCheckoutsCommand(dirs: readonly string[], sync = true): string[] {
  return [...(sync ? ["sync"] : []), ...dirs.map((dir, index) => {
    const at = `zeros-checkout-at ${shellQuote(dir)}`;
    const git = `git -C ${shellQuote(dir)}`;
    return `h=missing; if [ -d ${shellQuote(`${dir}/.git`)} ]; then if sha=$(${git} rev-parse --verify -q HEAD); then h=$sha; elif ${git} symbolic-ref --quiet HEAD >/dev/null; then h=unborn; fi; fi; echo "zeros-checkout ${index} $h" # ${at}`;
  }), "echo zeros-checkouts-read"];
}

/** What a build leaves on the disk beside its checkouts: every file and link with its size, as one hash for the home
 * (packages, a browser) and one for where system packages go. With `mark`, a random mark is written after everything
 * else: a disk that has it again has what was written last. Left out is what Boat does not save (the cache folder but
 * for browsers and Deno) or writes itself at each start (its own folder, the size of a Git index). A place that could
 * not be read in full breaks the line, so it proves nothing. */
export function readyCopyDiskLines(mark?: string, home = "/home/user", system: readonly string[] = ["/usr", "/opt", "/srv"]): string[] {
  const at = (path: string) => shellQuote(`${home}/${path}`), file = at(".local/share/zeros/build-saved");
  const files = `'(' -type f -o -type l ')' -printf '%y %s %p %l\\n'`;
  return [
    `zeros_hash() { sudo -n timeout -k 5 120 find "$@" 2>/dev/null | LC_ALL=C sort | sha256sum | cut -c1-64; [ "\${PIPESTATUS[0]}" -eq 0 ] || echo unread; }`,
    `zeros_home=$(zeros_hash ${shellQuote(home)} -xdev '(' -path ${file} -o -path ${at(".ascii")} -o -path ${at(".cache/*")} ` +
      `! -path ${at(".cache/ms-playwright")} ! -path ${at(".cache/ms-playwright/*")} ! -path ${at(".cache/deno")} ! -path ${at(".cache/deno/*")} ')' -prune ` +
      `-o -path '*/.git/*' -name index -printf 'i %p\\n' -o ${files})`,
    `set --; for zeros_place in ${system.map(shellQuote).join(" ")}; do [ ! -d "$zeros_place" ] || set -- "$@" "$zeros_place"; done`,
    `zeros_system=$(zeros_hash "$@" -xdev ${files})`,
    ...(mark ? [`mkdir -p ${at(".local/share/zeros")} && printf '%s\\n' ${shellQuote(mark)} > ${file}; sync`] : []),
    `echo "zeros-disk $(cat ${file} 2>/dev/null) $zeros_home $zeros_system"`,
  ];
}
/** The mark and the two hashes, or null when one is missing. */
const diskRead = (stdout: string): string[] | null => /^zeros-disk ([0-9a-f-]{36}) ([0-9a-f]{64}) ([0-9a-f]{64})$/m.exec(stdout)?.slice(1) ?? null;

/** Whether a checkouts read shows every one present at its recorded commit (any commit when none was recorded). */
export function checkoutsMatch(stdout: string, result: readonly Pick<ReadyCopyRepositoryResult, "commit">[]): boolean {
  const lines = stdout.split("\n");
  if (!lines.includes("zeros-checkouts-read")) return false;
  return result.every((entry, index) => {
    const head = lines.find(line => line.startsWith(`zeros-checkout ${index} `))?.slice(`zeros-checkout ${index} `.length).trim();
    if (head === "unborn") return entry.commit === null;
    return !!head && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head) && (!entry.commit || head === entry.commit);
  });
}
/** A setup can write a secret anywhere it may write. Before stop the disk is
 * searched for every value, read from standard input; only a path is printed. */
/**
 * Searched: the user's home and /tmp, and where tools, services and package
 * managers keep configuration and data a setup run with sudo may write: /etc,
 * /usr/local, /opt, /srv, /root and /var. All survive the stop and are in every
 * fork. Not searched: the package-managed system trees (/usr outside
 * /usr/local, /bin, /lib, /sbin, /boot); a setup with sudo can write there, but
 * they hold the image itself and searching them would multiply the time for
 * places a setup does not keep its own files.
 *
 * Skipped inside them: Git's object store (.git/objects), whose loose objects
 * and packs are zlib-compressed, so a value can never appear there as plain
 * text. Git's plain files (config, refs, logs, hooks) are searched. Binary
 * files are skipped (-I): a value a setup writes is text.
 *
 * The time allowed scales with the bytes to read: measured at about 430 MB/s on
 * 8 cores for a 3.8 GB checkout with node_modules (8.8 s), and assumed at
 * READY_COPY_SEARCH.bytesPerSecond for fewer cores and a cold disk. The floor
 * covers start-up on small disks; the ceiling stops a stuck search from holding
 * this replica's copy builds for more than a few hours. Nobody waits on it: a
 * create forks the previous generation or clones directly meanwhile. The search
 * runs across every core with LC_ALL=C, and its patterns stay in /dev/shm
 * (memory, outside the searched disk), removed when it ends.
 */
export const READY_COPY_SECRET_PATHS = ["/home/user", "/tmp", "/etc", "/usr/local", "/opt", "/srv", "/root", "/var"] as const;
export const READY_COPY_SEARCH = { bytesPerSecond: 64 * 1024 * 1024, floorSeconds: 300, ceilingSeconds: 3 * 60 * 60 } as const;
export function readyCopySecretSearchScript(paths: readonly string[] = READY_COPY_SECRET_PATHS,
  limits: { bytesPerSecond: number; floorSeconds: number; ceilingSeconds: number } = READY_COPY_SEARCH): string {
  const roots = paths.map(shellQuote).join(" ");
  return [
    "set -u", "export LC_ALL=C",
    "patterns=$(mktemp -p /dev/shm zeros-secret-patterns.XXXXXX) || exit 70",
    "trap 'rm -f \"$patterns\"' EXIT",
    "cat > \"$patterns\"",
    `bytes=$(du -sxb ${roots} 2>/dev/null | awk '{ s += $1 } END { print s + 0 }')`,
    `limit=$(( bytes / ${limits.bytesPerSecond} ))`,
    `if [ "$limit" -lt ${limits.floorSeconds} ]; then limit=${limits.floorSeconds}; fi`,
    `if [ "$limit" -gt ${limits.ceilingSeconds} ]; then limit=${limits.ceilingSeconds}; fi`,
    'echo "zeros-search-bytes=$bytes zeros-search-limit=$limit"',
    `timeout -k 10 "$limit" find ${roots} -xdev -path '*/.git/objects' -prune -o -type f -print0 2>/dev/null \\`,
    `  | timeout -k 10 "$limit" xargs -0 -r -P "$(nproc)" -n 256 sh -c 'grep -lsIF -f "$0" -- "$@" || true' "$patterns" \\`,
    "  | head -n 1",
    'echo "zeros-search-status=${PIPESTATUS[0]},${PIPESTATUS[1]}"',
  ].join("\n");
}
/** One quoted command, since only the last simple command of a line receives Boat's standard input. */
export const READY_COPY_SECRET_SEARCH_COMMAND = `sudo -n bash -c ${shellQuote(readyCopySecretSearchScript())}`;
/** Generous over the ceiling: the search's own limit ends it first. */
export const READY_COPY_SECRET_SEARCH_SECONDS = READY_COPY_SEARCH.ceilingSeconds + 120;
/** Values shorter than this are not searched for: they would match ordinary files. */
export const READY_COPY_SECRET_MIN_SEARCH_LENGTH = 4;

/** What the search printed: a path it found, whether it finished. find and
 * xargs end 0 (or find 1, for an entry that vanished while it ran) when they
 * finished; a timeout is 124 and a kill 137. Any path printed means a secret
 * was found, whatever the status (head ends the pipeline early). */
export function readyCopySearchResult(stdout: string): { found: string | null; complete: boolean } {
  const lines = stdout.split("\n");
  const status = /^zeros-search-status=(\d+),(\d+)$/.exec(lines.find(line => line.startsWith("zeros-search-status=")) ?? "");
  const found = lines.find(line => line.length > 0 && !line.startsWith("zeros-search-")) ?? null;
  const complete = !!status && ["0", "1"].includes(status[1]!) && status[2] === "0";
  return { found, complete };
}

/** The location shown to an admin: a path the search printed, with any part
 * that is, or holds part of, a secret withheld. Never a value or file content. */
export function readyCopySecretLocation(printed: string, values: readonly string[]): string {
  const path = printed.split("\n")[0]!.trim();
  if (!/^\/[\x20-\x7e]{1,1024}$/.test(path)) return "a file whose name cannot be shown";
  const secret = (part: string) => values.some(value => part.includes(value) || (part.length >= READY_COPY_SECRET_MIN_SEARCH_LENGTH && value.includes(part)));
  const parts = path.split("/").filter(Boolean), shown: string[] = [];
  for (const part of parts) {
    if (secret(part)) return `/${[...shown, "…"].join("/")} (a name there contains a build secret)`;
    shown.push(part);
  }
  return secret(path) ? "a file whose path contains a build secret" : path;
}

export type ReadyCopyBuilderDeps = {
  copies: CloudV2ReadyCopies;
  compute: CloudV2Compute;
  /** Before a copy is promoted, read its checkouts back through one throwaway fork of its archive (off by default). */
  verifyArchiveByFork?: boolean;
  channel: string;
  owner?: CloudV2ResourceOwner | undefined;
  runtime: CloudV2Runtime;
  publicKeys?: readonly string[];
  /** CLOUD_V2_WORKER_WATCHDOG_ENABLED, installed as workspace wakes install it, so a fork passes their fast path. */
  workerWatchdog?: boolean;
  /** A short-lived token able to clone one repository, as one member (a personal project's). */
  cloneToken(organizationId: string, userId: string, target: CloudSourceTarget): Promise<string>;
  /** An organization project's token, from the organization's GitHub connection, never an admin's own login. */
  sharedCloneToken?(organizationId: string, target: CloudSourceTarget): Promise<string>;
  /** A project's build secrets; empty when none. */
  secrets?(organizationId: string, projectId: string): Promise<ReadyCopySecrets>;
  /** GitHub's API as one token (cloud/submodules.ts reads a level with the token of that repository). */
  githubHttp?(token: string): { json<T>(path: string, schema: z.ZodType<T>): Promise<T> };
  /** A submodule repository the build may read: its id and a token to read and clone it, as the project's
   * clone tokens are (the member's for a personal project, the organization's connection otherwise); null when not. */
  submoduleRepository?(organizationId: string, project: { level: CloudProjectLevel; ownerUserId: string | null }, repository: string):
    Promise<{ repositoryId: string; token: string } | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, "warn"> & Partial<Pick<Console, "info">>;
};

/** Each repository's folder in a project's copy: the layout a workspace
 * created from the project now has (workspace-layout.ts), so a fork's checkouts
 * are where its worker expects them and setup output keeps its paths. */
export const readyCopyLayout = (project: { name: string; repositories: readonly { repository: string }[] }): string[] => {
  const folder = projectFolderName(project.name);
  return repositoryFolderNames(project.repositories.map(entry => entry.repository)).map(name => `${folder}/${name}`);
};
const homePath = (checkoutFolder: string) => `/home/user/${checkoutFolder}`;
/** A copy is built as its project's owner (a personal project) or creator, never as whoever built the base. */
const copyCreator = (project: ReadyCopyProject): string | null => project.ownerUserId ?? project.createdBy;
/** The project's ignored-file baseline at the end of its build: one per checkout, at the paths a fork's
 * workspace has (checkpoint.ts ignoredBaselineCommand). Every build records afresh: a machine forked from the
 * previous copy holds that copy's baseline, and on a build machine there is no person whose files it must keep
 * out, so it is removed first (a failed removal records nothing). `home` is the machine's; tests pass their own. */
export const readyCopyBaselineCommand = (project: { name: string; repositories: readonly { repository: string }[] }, home = CLOUD_V2_HOME_PATH) =>
  `rm -rf -- ${shellQuote(`${home}/${IGNORED_BASELINE_DIR}`)} && ${ignoredBaselineCommand(readyCopyLayout(project).map(folder => `${home}/${folder}`), home)}`;

export class CloudV2ReadyCopyBuilder {
  private closed = false;
  constructor(private readonly deps: ReadyCopyBuilderDeps) {}

  private now(): Date { return new Date(this.deps.now?.() ?? Date.now()); }
  /** The sweep probe's expression for tick's maintenance, claim and cleanup, by this builder's clock. */
  due(): SqlFragment { return this.deps.copies.due(this.now()); }
  private sleep(ms: number): Promise<void> { return (this.deps.sleep ?? (value => new Promise(resolve => setTimeout(resolve, value))))(ms); }
  close(): void { this.closed = true; }

  /** A Cloud Computer base went live: first copies for the organization's
   * projects, and every ready copy rebuilt from it. A runtime-only refresh
   * changes nothing a copy holds; workspaces install the runtime they need. */
  async baseActivated(organizationId: string, reason: string): Promise<void> {
    if (reason !== "runtime") await this.deps.copies.markStale(organizationId);
    for (const projectId of await this.deps.copies.organizationProjects(organizationId)) {
      if (this.closed) return;
      await this.queueFirst(organizationId, projectId, "computer_build");
    }
  }

  /** A project's first copy, once nothing is building or ready and the backoff allows. */
  async queueFirst(organizationId: string, projectId: string, trigger: ReadyCopyTrigger = "project_created"): Promise<CloudV2ReadyCopy | null> {
    const { copies } = this.deps;
    const base = await copies.base(organizationId), project = await copies.project(projectId);
    if (!project || project.organizationId !== organizationId || !project.buildable || !project.repositories.length) return null;
    // No base yet: the project waits, and the base's activation queues it.
    if (!base) { await copies.requestWhenBaseReady(projectId); return null; }
    const creator = copyCreator(project);
    if (!creator) return null;
    const inputs = await copies.inputs(organizationId, projectId);
    if (!await copies.mayQueueFirst(projectId, this.now(), inputs)) { await copies.requestDelivered(projectId); return null; }
    await copies.requestDelivered(projectId);
    return copies.request({ organizationId, projectId, createdBy: creator,
      computerBuildId: base.buildId, builtFromBase: `snapshot:${base.snapshot}`, inputs, trigger });
  }

  /** A project was created or saved, or its build secrets changed: rebuild that
   * project's copy alone, once its inputs differ from the copy's. A changed set
   * of repositories always starts from the base. */
  async reconcile(organizationId: string, projectId: string, change: "project_created" | "repositories_changed" | "setup_changed" | "submodules_changed" | "branch_changed" | "secrets_changed"): Promise<void> {
    // The switch rebuilds as a setup change (the trigger's CHECK is unchanged); the history names it.
    const trigger = change === "submodules_changed" ? "setup_changed" as const : change;
    const triggerDetail = change === "submodules_changed" ? "submodules_changed" as const : undefined;
    const { copies } = this.deps, base = await copies.base(organizationId), project = await copies.project(projectId);
    if (!project || project.organizationId !== organizationId || !project.buildable || !project.repositories.length) return;
    if (!base) { await copies.requestWhenBaseReady(projectId); return; }
    const creator = copyCreator(project);
    if (!creator) return;
    const inputs = await copies.inputs(organizationId, projectId);
    const latest = (await copies.history(organizationId, projectId)).find(row => row.state !== "retired");
    if (!latest) { await this.queueFirst(organizationId, projectId, trigger); return; }
    if (latest.inputs === inputs && latest.state !== "failed") return;
    const ready = trigger === "repositories_changed" ? null : await copies.forkable(organizationId, projectId, this.now());
    await copies.request({ organizationId, projectId, createdBy: creator,
      computerBuildId: base.buildId, builtFromBase: beginsFrom(base, ready),
      refresh: !!ready, inputs, trigger, ...(triggerDetail ? { triggerDetail } : {}) });
  }

  private async joinRequested(organizationId: string, projectId: string, userId: string | null) {
    const { copies, compute } = this.deps;
    const job = await copies.building(organizationId, projectId);
    if (job && !job.startedAt && compute.freeStarts) await copies.requestNow(job.id, userId);
    return job;
  }

  /** Build now (whoever may edit the project; the route checks): coalesces with
   * a running build, at most one manual start per project each READY_COPY_MANUAL_INTERVAL_MS. */
  async buildNow(organizationId: string, projectId: string, userId: string): Promise<CloudV2ReadyCopy | null> {
    const { copies } = this.deps, now = this.now();
    const building = await this.joinRequested(organizationId, projectId, userId);
    if (building) return building;
    if (!await copies.manualAllowed(projectId, now))
      throw new HttpError(429, "ready_copy_build_limited", "This project's copy was started a few minutes ago. Try again later.");
    return this.manual(organizationId, projectId, userId, now);
  }

  /** Retry now from the Cloud Computer page: a new generation whatever the backoff, which also starts it over. */
  async retryNow(organizationId: string, projectId: string, userId: string | null = null): Promise<CloudV2ReadyCopy | null> {
    return (await this.joinRequested(organizationId, projectId, userId)) ?? this.manual(organizationId, projectId, userId, this.now());
  }

  private async manual(organizationId: string, projectId: string, userId: string | null, now: Date): Promise<CloudV2ReadyCopy | null> {
    const { copies } = this.deps, base = await copies.base(organizationId), project = await copies.project(projectId);
    if (!base || !project || project.organizationId !== organizationId || !project.buildable || !project.repositories.length) return null;
    const creator = copyCreator(project);
    if (!creator) return null;
    const ready = await copies.forkable(organizationId, projectId, now);
    return copies.request({ organizationId, projectId, createdBy: creator,
      computerBuildId: base.buildId, builtFromBase: beginsFrom(base, ready),
      refresh: !!ready, inputs: await copies.inputs(organizationId, projectId), manualRetry: true, trigger: "manual", triggeredBy: userId });
  }

  /** `ifDue`: for a sweep that did not probe ready copies. One read of `due` stands for the statements below when it
   * finds nothing; a read that fails runs them, as before. */
  async tick(options: { ifDue?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (options.ifDue && !await this.deps.copies.anyDue(this.now()).catch(error => {
      this.deps.logger?.warn(`[cloud-v2] ready copy due read failed (${code(error, "database_error")})`);
      return true;
    })) return;
    await this.maintain();
    if (this.closed) return;
    const job = await this.deps.copies.claim(this.now(), this.deps.compute.freeStarts);
    if (job) await this.run(job);
    await this.cleanup();
    await this.deps.copies.forget();
  }

  /** Staleness, refresh queueing and interrupted builds, from the database alone. */
  async maintain(): Promise<void> {
    const { copies } = this.deps, now = this.now();
    await copies.retireUnavailable();
    await copies.markExpiring(now);
    await copies.failInterrupted(now);
    for (const ready of [...await copies.refreshCandidates(now), ...await copies.failedUpdates(now)]) {
      if (this.closed) return;
      const base = await copies.base(ready.organizationId), project = await copies.project(ready.projectId);
      const creator = project ? copyCreator(project) : null;
      if (!base || !project?.buildable || !creator) continue;
      // A refresh that keeps failing backs off and stops like a first copy; the
      // older generation keeps serving until it expires, and only those who edit the project hear why.
      const inputs = await copies.inputs(ready.organizationId, ready.projectId);
      const retry = await copies.retryState(ready.projectId, inputs, now);
      if (!retry.allowed) continue;
      const trigger: ReadyCopyTrigger = retry.failures ? "retry" : ready.computerBuildId !== base.buildId ? "computer_build" : "weekly_update";
      // A copy on the current base, with the same repositories, is refreshed by forking it; otherwise it is rebuilt from the base.
      const same = JSON.stringify(ready.result?.map(entry => entry.repositoryId) ?? []) === JSON.stringify(project.repositories.map(entry => entry.repositoryId));
      await copies.request({ organizationId: ready.organizationId, projectId: ready.projectId,
        createdBy: creator, computerBuildId: base.buildId, refresh: true, inputs, trigger,
        builtFromBase: beginsFrom(base, ready.stale || !ready.machineId || !same ? null : ready) });
    }
    // First copies that failed: retried on the backoff, then left until something changes.
    for (const failed of await copies.unrecovered()) {
      if (this.closed) return;
      await this.queueFirst(failed.organizationId, failed.projectId, "retry");
    }
    // Projects that asked while their organization had no base, and were not queued at its activation.
    for (const waiting of await copies.requestedWithBase()) {
      if (this.closed) return;
      await this.queueFirst(waiting.organizationId, waiting.projectId, "computer_build");
    }
  }

  async cleanup(): Promise<void> {
    const { copies, compute } = this.deps, now = this.now();
    for (const candidate of await copies.cleanupCandidates(now)) {
      if (!await copies.deletable(candidate.id, now)) continue;
      try {
        let machineId = candidate.machineId;
        // A create or fork whose reply was lost: the same key names its machine.
        if (!machineId && candidate.machinePending && now.getTime() - (candidate.startedAt ?? candidate.createdAt).getTime() < KEY_WINDOW_MS) {
          if (compute.freeStarts && !await compute.freeStarts.allow()) continue;
          machineId = await this.machine(candidate).catch(error => { if (lostOrRefused(error)) return null; throw error; });
        }
        if (machineId) await deleteBoatMachine(compute, machineId, { kind: "ready-copy", organizationId: candidate.organizationId });
        await copies.machineDeleted(candidate.id);
      } catch (error) { this.deps.logger?.warn(`[cloud-v2] ready copy cleanup will retry (${code(error, "provider_request_failed")})`); }
    }
  }

  /** The generation's machine, by its own key: from the base, or a fork of the previous generation. */
  private async machine(job: CloudV2ReadyCopy): Promise<string> {
    const { compute, copies } = this.deps;
    const name = cloudV2SandboxName(this.deps.channel, "copy", job.id, this.deps.owner);
    if (job.builtFromBase?.startsWith("copy:")) {
      const previous = await copies.get(job.builtFromBase.slice("copy:".length));
      if (!previous?.machineId || previous.machineDeletedAt) throw failure("ready_copy_source_missing");
      return (await compute.fork(previous.machineId, { kind: "ready-copy", organizationId: job.organizationId, key: job.idempotencyKey, name, ttlSeconds: CLOUD_V2_LEASE_SECONDS })).sandboxId;
    }
    const snapshot = job.builtFromBase?.startsWith("snapshot:") ? cloudV2BoatSnapshotName(job.builtFromBase.slice("snapshot:".length)) : undefined;
    return (await compute.create({ kind: "ready-copy", organizationId: job.organizationId, key: job.idempotencyKey,
      requestedAt: (job.startedAt ?? job.createdAt).toISOString(), ...(snapshot ? { from: snapshot } : {}), name, env: {} })).sandboxId;
  }

  private async run(job: CloudV2ReadyCopy): Promise<void> {
    const { copies } = this.deps;
    const beat = setInterval(() => { void copies.heartbeat(job.id).catch(() => {}); }, HEARTBEAT_MS);
    beat.unref();
    // Which repository and step the build is in, for the failure line.
    const at: { step: ReadyCopyStep; repository: string | null } = { step: "machine", repository: null };
    try { await this.build(job, at); }
    catch (error) {
      const reason = code(error, "ready_copy_failed");
      const detail = (error as { detail?: unknown } | null)?.detail, output = (error as { output?: unknown } | null)?.output;
      this.deps.logger?.warn(`[cloud-v2] ready copy of project ${job.projectId} generation ${job.generation} failed (${reason}, ${at.step})`);
      await copies.fail(job.id, reason, this.now(), { repository: at.repository, step: at.step, kept: (error as { kept?: Omit<KeptReadyCopyMachine, "copyId" | "machineId"> | null } | null)?.kept ?? null,
        detail: typeof detail === "string" ? detail : null, output: typeof output === "string" ? output : null });
    } finally { clearInterval(beat); }
  }

  private async build(job: CloudV2ReadyCopy, at: { step: ReadyCopyStep; repository: string | null }): Promise<void> {
    const { compute, copies } = this.deps;
    const base = await copies.base(job.organizationId), project = await copies.project(job.projectId);
    if (!base) throw failure("ready_copy_base_changed");
    if (!project || project.organizationId !== job.organizationId || !project.buildable || !project.repositories.length) throw failure("ready_copy_project_changed");
    if (job.pendingArchive && job.machineId && job.result && job.stoppedAt) {
      if (!await this.archiveHoldsByFork(job.machineId, job, job.result)) throw failure("ready_copy_archive_incomplete");
      if (!await copies.promote(job.id, { repositories: job.result, stoppedAt: job.stoppedAt, archive: job.pendingArchive }))
        throw failure("ready_copy_superseded");
      return;
    }
    if (await this.fromKept(job, project, at)) return;
    if (!await copies.machinePending(job.id)) return;
    const startedAt = this.now(), machineId = await this.machine(job);
    await copies.machineCreated(job.id, machineId);
    await this.ready(machineId);
    // A fork of the previous generation already has both; a base made before
    // a runtime release still installs the pin workspaces need.
    if (!job.builtFromBase?.startsWith("copy:")) {
      at.step = "runtime";
      const installed = await compute.exec(machineId, installRuntimeCommand({ sha256: this.deps.runtime.sha256, url: await this.deps.runtime.url(this.deps.runtime.sha256),
        ...(this.deps.publicKeys ? { publicKeys: this.deps.publicKeys } : {}) }, { watchdog: this.deps.workerWatchdog === true }), 300);
      if (installed.exitCode !== 0 || installed.timedOut) throw failure("worker_runtime_install_failed");
    }
    // Every repository is cloned in full first; a refresh fetches into the previous generation's.
    const result: ReadyCopyRepositoryResult[] = [], layout = readyCopyLayout(project), tokens: string[] = [];
    at.step = "clone";
    for (const [index, entry] of project.repositories.entries()) {
      at.repository = entry.repository;
      const target = { repository: entry.repository, repositoryId: entry.repositoryId };
      // An organization project clones through the organization's GitHub connection; a personal one as its member.
      const token = await this.token(job, project, target);
      tokens.push(token);
      const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}\n`;
      const clone = await compute.execLong(machineId, asZeros(checkoutScript({ repository: entry.repository, ...(entry.defaultBranch ? { ref: entry.defaultBranch } : {}) },
        homePath(layout[index]!), entry.repository)), 900, header);
      if (clone.exitCode !== 0) throw failure("ready_copy_clone_failed");
      const commit = clone.stdout.trim().split("\n").pop() ?? "";
      result.push({ repository: entry.repository, repositoryId: entry.repositoryId, checkoutFolder: layout[index]!,
        branch: /(?:^|\n)zeros-build-branch=([^\r\n]*)/.exec(clone.stdout)?.[1] || null, commit: /^[0-9a-f]{40}$/.test(commit) ? commit : null });
    }
    // Then submodules where a repository fetches them, before setup, so a setup can use their files.
    for (const [index, entry] of project.repositories.entries())
      if (entry.fetchSubmodules && result[index]!.commit) {
        at.step = "submodules"; at.repository = entry.repository;
        result[index]!.submodules = await this.fetchSubmodules(machineId, job, project, { ...entry, commit: result[index]!.commit! }, homePath(layout[index]!), tokens[index]!);
      }
    // Then each repository's setup (its command, else its script file) in its own folder, in position order, with the project's build secrets.
    let values: string[] = [];
    // A copy of an unmarked build holds what that one installed, so it has no mark either.
    let realDisk = !job.builtFromBase?.startsWith("copy:") || (await copies.get(job.builtFromBase.slice("copy:".length)))?.realDisk === true;
    if (project.repositories.some((entry, index) => (entry.setup || entry.setupScript) && result[index]!.commit)) {
      at.step = "setup";
      realDisk = await homeOnRealDisk(compute, machineId, `copy=${job.id.slice(0, 8)}`, this.deps.logger) && realDisk;
      const secrets = await this.deps.secrets?.(job.organizationId, job.projectId) ?? {};
      const names = Object.keys(secrets);
      const input = names.length ? names.map(name => `${name}=${Buffer.from(secrets[name]!, "utf8").toString("base64")}`).join("\n") + "\n" : undefined;
      for (const [index, entry] of project.repositories.entries()) {
        const commit = result[index]!.commit, dir = homePath(layout[index]!);
        if (!commit) continue;
        const command = entry.setup ? readyCopySetupCommand(dir, entry.setup, input !== undefined)
          : entry.setupScript ? readyCopySetupScriptCommand(dir, entry.setupScript, commit, input !== undefined) : null;
        if (!command) continue;
        at.repository = entry.repository;
        const setup = await compute.execLong(machineId, command, 3600, input);
        // Only a failed setup keeps its output: the last part, every build secret redacted.
        if (setup.exitCode !== 0 || setup.timedOut)
          throw Object.assign(failure("ready_copy_setup_failed"), { output: redactSecrets(setup.stdout, Object.values(secrets)) });
        const tidy = await compute.exec(machineId, asZeros([`cd ${shellQuote(dir)}`,
          "if [ \"$(git status --porcelain --untracked-files=no | wc -l)\" -gt 0 ]; then git reset -q --hard HEAD; fi"]), 120);
        if (tidy.exitCode !== 0 || tidy.timedOut) throw failure("ready_copy_setup_failed");
      }
      values = Object.values(secrets).filter(value => value.length >= READY_COPY_SECRET_MIN_SEARCH_LENGTH);
    }
    at.repository = null;
    await this.recordIgnoredBaseline(machineId, job, project);
    at.step = "scrub";
    const scrub = await compute.exec(machineId, READY_COPY_SCRUB_COMMAND, 120);
    if (scrub.exitCode !== 0 || scrub.timedOut) throw failure("ready_copy_scrub_failed");
    if (values.length) {
      at.step = "secret_search";
      const searched = await compute.execLong(machineId, READY_COPY_SECRET_SEARCH_COMMAND, READY_COPY_SECRET_SEARCH_SECONDS, `${values.join("\n")}\n`);
      const found = readyCopySearchResult(searched.stdout);
      // Every member's fork would hold it: this generation never becomes ready.
      if (found.found) {
        const location = readyCopySecretLocation(found.found, values);
        at.repository = project.repositories.find((_entry, index) => location.startsWith(`${homePath(layout[index]!)}/`))?.repository ?? null;
        throw Object.assign(failure("ready_copy_secret_left"), { detail: location });
      }
      // Fails closed: a copy that was not searched in full never becomes ready.
      if (searched.exitCode !== 0 || searched.timedOut || !found.complete) throw failure("ready_copy_secret_search_incomplete");
    }
    at.step = "stop";
    await this.finish(machineId, job, result, await this.save(machineId, job, result, startedAt, realDisk));
  }

  /** An organization project clones through the organization's GitHub connection; a personal one as its member. */
  private token(job: CloudV2ReadyCopy, project: ReadyCopyProject, target: { repository: string; repositoryId: string }): Promise<string> {
    return project.level === "personal" ? this.deps.cloneToken(job.organizationId, project.ownerUserId!, target)
      : this.deps.sharedCloneToken ? this.deps.sharedCloneToken(job.organizationId, target)
      : this.deps.cloneToken(job.organizationId, job.createdBy ?? copyCreator(project)!, target);
  }

  /** The try after a build whose setup passed and whose save failed: its machine is started, read and saved, and nothing
   * runs twice. True when that settled this generation or queued it again as a complete build. */
  private async fromKept(job: CloudV2ReadyCopy, project: ReadyCopyProject, at: { step: ReadyCopyStep; repository: string | null }): Promise<boolean> {
    const { copies } = this.deps;
    const kept = await copies.takeKept(job, readyCopyLayout(project), this.now());
    if (!kept) return false;
    // It clones nothing, so it asks what a clone would: whether each repository can still be read.
    at.step = "clone";
    for (const entry of project.repositories) {
      at.repository = entry.repository;
      await this.token(job, project, { repository: entry.repository, repositoryId: entry.repositoryId });
    }
    at.step = "stop"; at.repository = null;
    let saved: Awaited<ReturnType<CloudV2ReadyCopyBuilder["save"]>>;
    try { saved = await this.save(kept.machineId, job, kept.repositories, this.now(), kept.realDisk, kept.disk); }
    catch (error) {
      if (!(error as { useless?: boolean } | null)?.useless) throw error;
      await copies.giveBack(job.id, kept);
      return true;
    }
    await this.finish(kept.machineId, job, kept.repositories, saved);
    return true;
  }

  private async finish(machineId: string, job: CloudV2ReadyCopy, result: ReadyCopyRepositoryResult[], stopped: Awaited<ReturnType<CloudV2ReadyCopyBuilder["save"]>>): Promise<void> {
    const { copies } = this.deps, saved = { repositories: result, ...stopped };
    // A verification fork consumes a separate start.
    if (this.deps.verifyArchiveByFork) {
      if (!await this.mayStart(job)) return copies.deferVerification(job.id, saved);
      if (!await this.archiveHoldsByFork(machineId, job, result)) throw failure("ready_copy_archive_incomplete");
    }
    if (!await copies.promote(job.id, saved)) throw failure("ready_copy_superseded");
  }

  /** Whether this build may start a machine once more: one a person started as it is, another only when a start is free. */
  private async mayStart(job: CloudV2ReadyCopy): Promise<boolean> {
    const { compute, copies } = this.deps;
    return !compute.freeStarts || await copies.foreground(job.id) || await compute.freeStarts.allow();
  }

  /** Stops the machine with everything the build wrote in its archive, or fails. Never on trust (boat-disk.ts): the
   * machine hydrated with no snapshot attempt in progress, every checkout read back at its recorded commit, then a stop
   * whose own attempt completed with none reported failed during it. A stop that does not show that is not the end of a
   * long build: the same machine is started once more, and only when it has every file it had before that stop is it
   * stopped again and judged the same way. With `kept`, what the disk of a kept machine must read, it begins at that start.
   *
   * What it throws says what the machine is still good for: `kept` for the next try, or, of a kept one, `useless`. */
  private async save(machineId: string, job: CloudV2ReadyCopy, result: ReadyCopyRepositoryResult[], startedAt: Date, realDisk: boolean, kept?: string[]):
    Promise<{ stoppedAt: Date; archive: ReadyCopyArchive }> {
    const { compute, logger } = this.deps, patience = { leftMs: SAVE_PATIENCE_MS };
    let since = this.now(), last: BoatInspection | null = null, attempts = new Set<number>(), stopAt: Date | null = null;
    let reason = "ready_copy_archive_incomplete", restored = "";
    const seconds = (from: Date) => `${Math.round((this.now().getTime() - from.getTime()) / 1000)}s`;
    const wait = { sleep: (ms: number) => this.sleep(ms), patience, seen: (read: BoatInspection) => {
      last = read;
      if (read.snapshotAttemptAt) attempts.add(read.snapshotAttemptAt.getTime());
      stopAt = read.stop?.requestedAt ?? stopAt;
      // How long the restore took, from the machine's start: known exactly only when a read before it said not yet.
      if (read.hydrated === false) restored = ` not_hydrated_after=${seconds(startedAt)}`;
      else if (read.hydrated && (!restored || restored.startsWith(" not_"))) restored = ` hydrated_${restored ? "after" : "within"}=${seconds(startedAt)}`;
    } };
    /** One line for every way this goes, with what Boat said last and how long that part took. Never a name. */
    const tell = (branch: string, more = "") => {
      const read = last, line = `[cloud-v2] ready copy save ${branch} copy=${job.id.slice(0, 8)} waited=${seconds(since)} ` +
        `hydrated=${read?.hydrated ?? "unknown"}${read?.hydration ? ` hydration=${read.hydration}` : ""} status=${read?.snapshotStatus ?? "unknown"} attempts=${attempts.size}` +
        `${stopAt && read?.snapshotAttemptAt ? ` stop=${read.stop?.status ?? "unknown"} last_attempt=${read.snapshotAttemptAt > stopAt ? "after" : "before"}_stop` : ""}${branch.startsWith("settle") ? restored : ""}${more}`;
      if (branch === "settled" || branch === "saved") (logger?.info ?? logger?.warn)?.call(logger, line); else logger?.warn(line);
      since = this.now(); attempts = new Set(); stopAt = null;
    };
    const failed = (branch: string, more?: string) => { tell(branch, more); return failure(reason); };
    const settle = async () => {
      const settled = await diskSettled({ inspect: id => this.inspect(id) }, machineId, wait);
      if (settled !== "settled") throw failed(`settle_${settled}`);
      tell(settled);
    };
    /** Null when the stop is not proven, whatever the cause: the machine may still run, archive or be archived. */
    const stop = async (): Promise<BoatStop | null> => {
      let stopping = false, stopped: BoatStop;
      try {
        // From the stop on no read is repeated: one that got lost may have been the one that reports a failed attempt.
        stopped = await stopKeepingWrites({ inspect: id => stopping ? compute.inspect(id) : this.inspect(id), stop: id => { stopping = true; return compute.stop(id); } },
          machineId, { ...wait, archiveReads: ARCHIVE_READS, archiveIntervalMs: ARCHIVE_WAIT_MS });
      } catch (error) {
        const incomplete = (error as { code?: unknown } | null)?.code === "provider_stop_incomplete";
        if (!incomplete && (!stopping || lostOrRefused(error))) throw error;
        reason = incomplete ? "ready_copy_stop_incomplete" : "ready_copy_archive_incomplete";
        tell(incomplete ? "stop_incomplete" : "stop_unread", incomplete ? "" : ` code=${code(error, "failed")}`);
        return null;
      }
      reason = "ready_copy_archive_incomplete";
      tell(stopped.holds ? "saved" : stopped.failed ? "failed_attempt" : stopped.holds === null ? "unknown" : "no_completed_attempt");
      return stopped.holds ? stopped : null;
    };
    /** What the disk must read after a stop, once read; `useless`: this machine can't be saved, now or later. */
    let disk = kept ?? null, useless = false;
    const readDisk = async (mark?: string) => {
      const read = await this.checkoutsRead(machineId, result, readyCopyDiskLines(mark));
      return { checkouts: read !== null, disk: read === null ? null : diskRead(read) };
    };
    const proven = async (): Promise<BoatStop> => {
      if (!kept) {
        await settle();
        const before = await readDisk(randomUUID());
        if (!before.checkouts) { useless = true; tell("checkout_missing"); throw failure("ready_copy_checkout_missing"); }
        disk = before.disk;
        const stopped = await stop();
        if (stopped) return stopped;
        if (!disk) { useless = true; throw failed("files_unread"); }
        if (!await this.mayStart(job)) throw failed("no_free_start");
      }
      patience.leftMs = Math.max(patience.leftMs, RESTART_PATIENCE_MS);
      // Within minutes of a stop Boat usually gives the same machine back; from a stop it still works on, always.
      startedAt = this.now(); restored = "";
      try { await compute.resume(machineId); await this.ready(machineId); }
      catch (error) { useless = !!kept; throw failed("restart_failed", ` code=${code(error, "failed")}`); }
      tell("restarted");
      await settle();
      const after = (await readDisk()).disk, differs = ["mark", "home", "system"].filter((_place, index) => after?.[index] !== disk![index]);
      if (differs.length) { useless = true; throw failed("files_differ", ` places=${after ? differs.join(",") : "unread"}`); }
      const stopped = await stop();
      if (!stopped) throw failure(reason);
      return stopped;
    };
    try {
      const stopped = await proven();
      return { stoppedAt: stopped.stoppedAt ?? this.now(), archive: { attemptAt: stopped.attemptAt?.toISOString() ?? null, status: stopped.status, ...marked(realDisk) } };
    } catch (error) {
      if (kept) throw Object.assign(error as Error, { useless });
      // The setup passed: its machine waits, stopped, for the next try. That stop proves nothing, so the next try reads
      // its files before it uses them. One that can't be read or stopped now is not kept.
      try {
        if (!useless && (disk ??= (await readDisk(randomUUID())).disk)) {
          const state = (last as BoatInspection | null)?.state;
          if (!state || state === "running" || state === "idle") await compute.stop(machineId);
          tell("kept");
          Object.assign(error as Error, { kept: { repositories: result, disk, realDisk } });
        }
      } catch (reading) { tell("not_kept", ` code=${code(reading, "failed")}`); }
      throw error;
    }
  }

  /** A read during a wait of minutes: one that Boat could not answer now is asked again. */
  private async inspect(machineId: string): Promise<BoatInspection> {
    for (let attempt = 1; ; attempt++) {
      try { return await this.deps.compute.inspect(machineId); }
      catch (error) {
        if (!(error instanceof CloudProviderError) || !error.retryable || attempt >= 4) throw error;
        await this.sleep(READY_WAIT_MS);
      }
    }
  }

  /** What the machine printed when every checkout of `result` is on it at its recorded commit (any commit when none was
   * recorded), else null. `more`: further lines read in the same command. */
  private async checkoutsRead(machineId: string, result: readonly ReadyCopyRepositoryResult[], more: string[] = []): Promise<string | null> {
    if (result.some(entry => !entry.checkoutFolder)) return null;
    const read = await this.deps.compute.exec(machineId, asZeros([...readyCopyCheckoutsCommand(result.map(entry => homePath(entry.checkoutFolder!))), ...more]), more.length ? 300 : 120);
    return read.exitCode === 0 && !read.timedOut && checkoutsMatch(read.stdout, result) ? read.stdout : null;
  }

  /** The archive read back through a fork of it, settled, then deleted. */
  private async archiveHoldsByFork(machineId: string, job: CloudV2ReadyCopy, result: readonly ReadyCopyRepositoryResult[]): Promise<boolean> {
    const { compute } = this.deps;
    const { sandboxId } = await compute.fork(machineId, { kind: "ready-copy-test", organizationId: job.organizationId, key: `${job.idempotencyKey}:verify`, ttlSeconds: 600 });
    try {
      await this.ready(sandboxId);
      await diskSettled(compute, sandboxId, { sleep: ms => this.sleep(ms) });
      return await this.checkoutsRead(sandboxId, result) !== null;
    } finally { await deleteBoatMachine(compute, sandboxId, { kind: "ready-copy-test", organizationId: job.organizationId }).catch(() => undefined); }
  }

  /** One repository's submodules on the build machine: the plan composed with the build's own access, then each
   * fetched in order. A submodule the build can't read, or that fails, is skipped and named; its own submodules
   * are skipped with it. A GitHub failure skips them all; the build still goes on. */
  private async fetchSubmodules(machineId: string, job: CloudV2ReadyCopy, project: { level: CloudProjectLevel; ownerUserId: string | null },
    root: { repository: string; repositoryId: string; commit: string }, checkout: string, rootToken: string): Promise<ReadyCopySubmodule[]> {
    const { githubHttp, submoduleRepository, copies, compute } = this.deps;
    if (!githubHttp || !submoduleRepository) return [];
    const tokens = new Map([[root.repositoryId, rootToken]]);
    let plan: SubmodulePlan;
    try {
      plan = await composeSubmodulePlan({ root,
        // A public submodule has no token of its own: its levels are read with the project's, which can read it.
        level: (repository, commit) => copies.submoduleLevel(job.organizationId, repository, commit,
          () => readSubmoduleLevel(githubHttp(tokens.get(repository.repositoryId) ?? rootToken), repository, commit)),
        access: async repository => {
          // Public is GitHub's own answer for that repository, read with the token this build already holds.
          // Then anyone may read it: no installation, no member and no token of its own. Anything else
          // (private, unseen, or GitHub failing) keeps the private rules below.
          const [owner, name] = repository.split("/") as [string, string];
          const seen = await githubHttp(rootToken).json(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, PublicRepository).catch(() => null);
          if (seen && seen.private === false && seen.full_name.toLowerCase() === repository) return { repositoryId: String(seen.id), public: true };
          const found = await submoduleRepository(job.organizationId, project, repository).catch(() => null);
          if (!found) return null;
          tokens.set(found.repositoryId, found.token);
          return found.repositoryId;
        } });
    } catch (error) {
      this.deps.logger?.warn(`[cloud-v2] ready copy of project ${job.projectId} could not read ${root.repository}'s submodules (${code(error, "failed")})`);
      return [{ path: ".gitmodules", fetched: false, reason: "GitHub could not be read" }];
    }
    const outcomes: ReadyCopySubmodule[] = [...plan.notices.map(reason => ({ path: ".gitmodules", fetched: false, reason })),
      ...plan.skipped.map(entry => ({ path: entry.path, ...(entry.repository ? { repository: entry.repository } : {}), fetched: false, reason: entry.reason }))];
    const failed: string[] = [];
    for (const entry of plan.submodules) {
      const summary = { path: entry.path, repository: entry.repository, repositoryId: entry.repositoryId, commit: entry.commit, gitDir: entry.gitDir,
        ...(entry.public ? { public: true as const } : {}) };
      if (failed.some(parent => entry.path.startsWith(`${parent}/`))) { outcomes.push({ ...summary, fetched: false, reason: "its parent submodule was not fetched" }); failed.push(entry.path); continue; }
      const header = entry.public ? "" : `Authorization: Basic ${Buffer.from(`x-access-token:${tokens.get(entry.repositoryId)!}`).toString("base64")}\n`;
      const fetched = await compute.execLong(machineId, asZeros(submoduleFetchLines(checkout, entry)), 300, header).catch(() => null);
      if (fetched && fetched.exitCode === 0 && !fetched.timedOut && fetched.stdout.includes(SUBMODULE_FETCHED)) outcomes.push({ ...summary, fetched: true });
      else { outcomes.push({ ...summary, fetched: false, reason: "could not be fetched" }); failed.push(entry.path); }
    }
    return outcomes;
  }

  /** Once, after the last setup and before the scrub: each checkout's ignored files as the build left them,
   * which every fork inherits and retention's stop probe then counts as reproducible (checkpoint.ts). The
   * paths are the fork's. A failure never fails the build: without a baseline the probe takes a backup. */
  private async recordIgnoredBaseline(machineId: string, job: CloudV2ReadyCopy, project: Parameters<typeof readyCopyBaselineCommand>[0]): Promise<void> {
    let reason: string;
    try {
      const recorded = await this.deps.compute.exec(machineId, readyCopyBaselineCommand(project), READY_COPY_BASELINE_SECONDS);
      if (recorded.exitCode === 0 && !recorded.timedOut && /^zeros-baseline recorded$/m.test(recorded.stdout)) return;
      reason = recorded.timedOut ? "timed out" : `exit ${recorded.exitCode}`;
    } catch (error) { reason = code(error, "failed"); }
    this.deps.logger?.warn(`[cloud-v2] ready copy of project ${job.projectId} generation ${job.generation} recorded no ignored-file baseline (${reason})`);
  }

  private async ready(machineId: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.deps.compute.exec(machineId, "true", 30);
        if (result.exitCode === 0 && !result.timedOut) return;
      } catch (error) { if (lostOrRefused(error) || attempt >= READY_ATTEMPTS) throw error; }
      if (attempt >= READY_ATTEMPTS) throw failure("ready_copy_boot_timeout");
      await this.sleep(READY_WAIT_MS);
    }
  }

}

// ── Workspace forks ───────────────────────────────────────

export type ReadyCopyForkOutcome = { sandboxId: string } | null;

/** The create path's half: fork the project's ready generation, or return null for the direct clone path. It never
 * waits for a build: that one goes on for the next workspaces. */
export class CloudV2ReadyCopyForks<W extends ReadyCopyWorkspace = ReadyCopyWorkspace> {
  constructor(private readonly deps: {
    copies: CloudV2ReadyCopies;
    compute: CloudV2Compute;
    /** Queues the project's first copy when it has none. */
    queueFirst?(organizationId: string, projectId: string): Promise<unknown>;
    /** A repository token for the creator, to fetch the base branch: the first repository's, or the one named. */
    githubToken?(workspace: W, repository?: string): Promise<{ token: string }>;
    /** The newest commit of a branch at GitHub, of the first repository or the one named. */
    newestCommit?(workspace: W, repository: string | undefined, branch: string): Promise<string | null>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    logger?: Pick<Console, "warn">;
  }) {}

  private now(): Date { return new Date(this.deps.now?.() ?? Date.now()); }

  /** Whether this workspace's VM is a fork of a ready copy. */
  async forked(workspaceId: string): Promise<boolean> {
    return !!(await this.deps.copies.forkOf(workspaceId))?.sandboxId;
  }

  /** `forking` is called once this create has its fork, before the wait for the provider. */
  async prepare(workspace: ReadyCopyWorkspace, forking?: () => void, missingBase = false): Promise<ReadyCopyForkOutcome> {
    const { copies } = this.deps, now = this.now();
    const existing = await copies.forkOf(workspace.id);
    if (existing) {
      if (existing.sandboxId) { forking?.(); return { sandboxId: existing.sandboxId }; }
      // Recovered by its key only. Past Boat's key window nothing can find it,
      // and its lease stops it; this create takes the direct path.
      if (now.getTime() - existing.requestedAt.getTime() >= KEY_WINDOW_MS) { await copies.completeFork(workspace.id, null); return null; }
      forking?.();
      return this.fork(workspace, existing);
    }
    // A workspace made before projects, or without one, clones directly.
    if (workspace.boatSandboxId || !workspace.projectId) return null;
    const ready = await this.usable(workspace, workspace.projectId, now, missingBase);
    const begun = ready && await copies.beginFork(workspace.id, workspace.organizationId, ready.id, now);
    if (!begun) {
      await copies.usedDirectly(workspace.organizationId, workspace.projectId, now).catch(error =>
        this.deps.logger?.warn(`[cloud-v2] ready copy use was not recorded (${code(error, "database_error")})`));
      return null;
    }
    forking?.();
    return this.fork(workspace, begun);
  }

  /** The project's copy this workspace may fork, or null, logged, for a direct clone. With none, its first is queued. */
  private async usable(workspace: ReadyCopyWorkspace, projectId: string, now: Date, missingBase: boolean): Promise<CloudV2ReadyCopy | null> {
    const { copies } = this.deps;
    const ready = await copies.forkable(workspace.organizationId, projectId, now);
    if (!ready) {
      // A copy cannot be made from a lost base. Let this create wait on its replacement directly.
      if (missingBase) return null;
      const building = await copies.building(workspace.organizationId, projectId);
      if (!building) await this.deps.queueFirst?.(workspace.organizationId, projectId).catch(() => undefined);
      this.deps.logger?.warn(`[cloud-v2] ready copy unavailable; cloning directly (${building ? "still_building" : "none_ready"})`);
      return null;
    }
    // Only a copy laid out as this workspace is: the same repositories in the same folders. One built
    // before the project changed (or was renamed) clones directly; moving set-up checkouts would break paths.
    const layout = await copies.workspaceLayout(workspace.id);
    if (!ready.result || JSON.stringify(ready.result.map(entry => [entry.repositoryId, entry.checkoutFolder ?? null])) !== JSON.stringify(layout)) {
      this.deps.logger?.warn("[cloud-v2] ready copy laid out for another version of the project; cloning directly");
      return null;
    }
    // A copy holds every submodule its build fetched, and whatever its setup made from them: only a creator
    // shown at create to read each of them may have it. Anyone else's create clones directly.
    if (!await copies.submodulesReadable(workspace.id, ready.result)) {
      this.deps.logger?.warn("[cloud-v2] ready copy holds a submodule this workspace's creator can't read; cloning directly");
      return null;
    }
    return ready;
  }

  private async fork(workspace: ReadyCopyWorkspace, fork: ReadyCopyFork): Promise<ReadyCopyForkOutcome> {
    try {
      const { sandboxId } = await this.deps.compute.fork(fork.machineId, { ...workspaceMachine(workspace, "workspace"), key: fork.key, ttlSeconds: CLOUD_V2_LEASE_SECONDS });
      await this.deps.copies.completeFork(workspace.id, sandboxId);
      return { sandboxId };
    } catch (error) {
      // Boat refused before making anything: the direct path, logged once. With no place for a fork there is none for a
      // direct create either, so this one keeps its fork and waits.
      if (!lostOrRefused(error) || error instanceof CloudProviderError && error.startRefused) throw error;
      await this.deps.copies.completeFork(workspace.id, null);
      this.deps.logger?.warn(`[cloud-v2] ready copy fork refused; cloning directly (${code(error, "provider_request_failed")})`);
      return null;
    }
  }

  /** Brings each of the fork's checkouts up to its requested base branch
   * before the worker starts. A failure is not the workspace's, and one
   * repository's never stops another's: that checkout opens on the copy's
   * commit and the worker's own refresh retries the fetch in the background. */
  /** Right after the fork, with no wait (a fork serves its archive's files from its first second): whether it holds every
   * checkout its copy recorded, at the recorded commit. One command, and no read of the machine. When not, that generation is never forked again and is rebuilt, and the caller clones directly. True for a
   * workspace that did not fork a copy. */
  async verify(workspace: W, sandboxId: string): Promise<boolean> {
    const fork = await this.deps.copies.forkOf(workspace.id);
    if (!fork) return true;
    return this.readBack(await this.deps.copies.get(fork.copyId), sandboxId);
  }

  /** The same read-back for a fork of a copy's machine that no create recorded (a restore onto a fork of a copy, a
   * clean rebuild): by the copy that machine belongs to. Null when it belongs to none, or that copy recorded no folders:
   * there is no record to read back by, and the caller checks the checkouts are there at all. */
  async verifyMachine(machineId: string, sandboxId: string): Promise<boolean | null> {
    const copy = await this.deps.copies.byMachine(machineId);
    if (!copy?.result?.length || copy.result.some(entry => !entry.checkoutFolder)) return null;
    return this.readBack(copy, sandboxId);
  }

  private async readBack(copy: CloudV2ReadyCopy | null, sandboxId: string): Promise<boolean> {
    // A copy recorded before its folders were (or with none) cannot be read back: taken as before.
    if (!copy?.result?.length || copy.result.some(entry => !entry.checkoutFolder)) return true;
    // A failed read distrusts a good copy too: the cost is a rebuild and one direct clone, never anyone's data.
    const read = await this.deps.compute.exec(sandboxId, asZeros(readyCopyCheckoutsCommand(copy.result.map(entry => homePath(entry.checkoutFolder!)))), 120)
      .catch(() => null);
    if (read && read.exitCode === 0 && !read.timedOut && checkoutsMatch(read.stdout, copy.result)) return true;
    return this.lacksCheckout(copy);
  }

  private async lacksCheckout(copy: CloudV2ReadyCopy): Promise<false> {
    await this.deps.copies.distrust(copy.id);
    this.deps.logger?.warn(`[cloud-v2] ready copy fork lacks a checkout; cloning directly, and the copy is rebuilt copy=${copy.id.slice(0, 8)}`);
    return false;
  }

  async fetchBase(workspace: W, sandboxId: string): Promise<boolean> {
    if (!this.deps.githubToken) return false;
    const bases = await this.bases(workspace);
    let fetched = 0;
    for (const base of bases) if (FETCHABLE_BRANCH.test(base.branch) && await this.fetchOne(workspace, sandboxId, base)) fetched++;
    return fetched === bases.length;
  }

  private async bases(workspace: W): Promise<ForkBase[]> {
    const repositories = await this.deps.copies.workspaceBases(workspace.id);
    return (repositories.length ? repositories : [{ repository: workspace.repository, baseBranch: workspace.baseBranch, checkoutFolder: null, first: true }])
      .map(entry => ({ ...(entry.first ? {} : { repository: entry.repository }), branch: entry.baseBranch,
        dir: homePath(entry.checkoutFolder ?? workspace.checkoutFolder ?? workspace.repository) }));
  }

  private async repositoryToken(workspace: W, { repository }: ForkBase): Promise<string> {
    return (repository === undefined ? await this.deps.githubToken!(workspace) : await this.deps.githubToken!(workspace, repository)).token;
  }

  private async fetchOne(workspace: W, sandboxId: string, base: ForkBase): Promise<boolean> {
    try {
      const token = await this.repositoryToken(workspace, base), q = shellQuote, { dir, branch } = base;
      const result = await this.deps.compute.execLong(sandboxId, asZeros([
        "set -e", "IFS= read -r ZEROS_GITHUB_AUTH_HEADER", "export ZEROS_GITHUB_AUTH_HEADER",
        `git -C ${q(dir)} --config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER fetch --quiet --prune origin ${q(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)}`,
      ]), 300, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}\n`);
      if (result.exitCode === 0 && !result.timedOut) return true;
    } catch { /* Reported below; the workspace still opens. */ }
    this.staysBehind();
    return false;
  }

  private staysBehind(): void {
    this.deps.logger?.warn("[cloud-v2] ready copy fork could not update a repository's base branch; it opens on the copy's commit");
  }

  /** CLOUD_V2_FAST_WAKE_ENABLED: what `bring` needs. Its tokens and the newest commit of each base are asked for while the
   * provider still copies, and come in by themselves; `newest` is the first repository's, when somebody already asks.
   * Never rejects; null leaves everything to `fetchBase` and `verify`. */
  async needs(workspace: W, newest?: Promise<string | null>): Promise<ReadyCopyForkNeeds | null> {
    if (!this.deps.githubToken || !this.deps.compute.writeFile) return null;
    try {
      const fork = await this.deps.copies.forkOf(workspace.id);
      const [copy, all] = await Promise.all([fork ? this.deps.copies.get(fork.copyId) : null, this.bases(workspace)]);
      const bases: ForkNeed[] = all.filter(base => FETCHABLE_BRANCH.test(base.branch)).map(base => ({ ...base, token: null, newest: null }));
      const tokens = fourAtOnce(bases, async base => { base.token = await this.repositoryToken(workspace, base); });
      void fourAtOnce(bases, async base => {
        base.newest = await (base.repository === undefined && newest || this.deps.newestCommit?.(workspace, base.repository, base.branch)) ?? null;
      });
      // As in `readBack`: a copy recorded before its folders were is taken as it is.
      return { copy, bases, tokens, recorded: copy?.result?.length && copy.result.every(entry => entry.checkoutFolder) ? copy.result : [] };
    } catch { return null; }
  }

  /** For the fork's first command: what the machine has. */
  look(needs: ReadyCopyForkNeeds): string { return forkBasesCommand(needs.bases, this.checkouts(needs)); }

  private checkouts({ recorded }: ReadyCopyForkNeeds): string[] {
    return readyCopyCheckoutsCommand(recorded.map(entry => homePath(entry.checkoutFolder!)), false);
  }

  /** `fetchBase` and `verify` for all repositories at once. `first` is what the fork's first command printed: a base that
   * the machine has at its newest commit needs no fetch, and when all are, nothing more is sent. The others are fetched in
   * one command (fork-start.ts): their tokens reach the machine in one file in `folder`, gone before git runs. A fetch
   * that failed is tried once more on its own with a new token; one that took its whole time is not. Null when nothing is
   * known: the caller takes today's way from here. */
  async bring(workspace: W, sandboxId: string, folder: string, needs: ReadyCopyForkNeeds, first: string): Promise<{ intact: boolean } | null> {
    const { compute } = this.deps, { copy, recorded } = needs, has = readForkBases(first, needs.bases.length);
    if (has && recorded.length && !checkoutsMatch(first, recorded)) return { intact: await this.lacksCheckout(copy!) };
    const behind = needs.bases.filter((base, index) => !base.newest || has?.[index] !== base.newest);
    if (has && !behind.length) return { intact: true };
    await needs.tokens;
    const asked = behind.filter(base => base.token !== null);
    let read: { stdout: string; fetches: ForkFetch[] } | null = has && !asked.length ? { stdout: "", fetches: [] } : null;
    if (!read) try {
      if (asked.length) await compute.writeFile!(sandboxId, forkTokenPath(folder), forkTokenFile(asked.map(base => base.token!)));
      const { exitCode, timedOut, stdout } = await compute.exec(sandboxId,
        forkFetchCommand(folder, asked, has ? readyCopyCheckoutsCommand([], false) : this.checkouts(needs)), FORK_FETCH_SECONDS);
      const fetches = exitCode === 0 && !timedOut ? readForkFetches(stdout, asked.length) : null;
      if (fetches) read = { stdout, fetches };
    } catch { /* Today's way. */ }
    if (!read) {
      await compute.exec(sandboxId, `rm -rf -- ${folder}`, 30).catch(() => {});
      this.deps.logger?.warn("[cloud-v2] ready copy fork gave no answer about its fetches; asking one by one");
      return null;
    }
    if (!has && recorded.length && !checkoutsMatch(read.stdout, recorded)) return { intact: await this.lacksCheckout(copy!) };
    for (const base of behind) {
      const fetched = read.fetches[asked.indexOf(base)];
      if (fetched === "failed") await this.fetchOne(workspace, sandboxId, base);
      else if (fetched !== "done") this.staysBehind();
    }
    return { intact: true };
  }
}

/** One that fails leaves its item as it was. */
async function fourAtOnce<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const next = items.values();
  await Promise.all(Array.from({ length: 4 }, async () => { for (const item of next) await work(item).catch(() => {}); }));
}

/** One checkout of a workspace and its base branch; no `repository` for the first, whose token is the workspace's own. */
type ForkBase = { repository?: string; dir: string; branch: string };
type ForkNeed = ForkBase & { token: string | null; newest: string | null };
export type ReadyCopyForkNeeds = { copy: CloudV2ReadyCopy | null; recorded: readonly ReadyCopyRepositoryResult[]; bases: ForkNeed[]; tokens: Promise<void> };

export type ReadyCopyWorkspace = { id: string; organizationId: string; repository: string; baseBranch: string; boatSandboxId: string | null;
  /** workspace-layout.ts: the first checkout under /home/user. */
  checkoutFolder?: string | null;
  /** The project the workspace was created from; none for one made before projects. */
  projectId?: string | null;
  /** Set for a workspace of a personal project: its member. */
  privateOwnerUserId?: string | null };
