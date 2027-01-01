// Each organization keeps one live Boat snapshot, captured before credentials
// or source reach the disposable builder. Workspaces hydrate their authorized
// checkout; configured recipes can differ from the live build until rebuilt.
// Always build from stock: deleting checkouts cannot remove copied artifacts.
// Re-activation rebuilds the recorded commits. Refresh on runtime changes and
// daily while cloud workspaces are in use.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { withSystemTx, type Tx } from "../db.js";
import { sql, SqlFragment } from "../sql-fragment.js";
import { anyRow } from "./sweep-probe.js";
import { HttpError } from "../authz.js";
import { deleteBoatMachine, type CloudV2Compute } from "./boat.js";
import { homeOnRealDisk } from "./boat-disk.js";
import { installRuntimeCommand, type CloudV2Runtime } from "./runtime.js";
import { cloudV2SandboxName, cloudV2SharedSnapshotReference, cloudV2SnapshotName, type CloudV2ResourceOwner } from "./resource-names.js";
import { CloudSourceTargetSchema, type CloudSourceTarget } from "./source-authority.js";
import { computerSourceReviewRequired, readComputerSourceTargets, type CloudV2ComputerSourceRequest, type CloudV2ComputerSourceResolver } from "./computer-provenance.js";
import { RepositorySetupPathSchema } from "./repository-setup-contract.js";
import { buildClaimAllowed } from "./runtime-build-drain.js";
import type { SharedBaseState } from "./shared-base.js";
import { EMPTY_REPOSITORY_HEAD, type RemoteBranchHead } from "./pending-create.js";
export { cloudV2SnapshotName } from "./resource-names.js";

const MAX_LOG_BYTES = 1024 * 1024;
/** Installed before the shared snapshot, so every workspace from the image has it.
 * `--system` configures the LFS filters for every user and checkout on the VM. */
export const GIT_LFS_INSTALL_COMMAND = [
  "set -eu",
  "if ! command -v git-lfs >/dev/null 2>&1; then",
  "  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 update -qq",
  "  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 install -y -qq --no-install-recommends git-lfs",
  "fi",
  "sudo -n git lfs install --system --skip-repo",
].join("\n");
/** Only on a clean image builder, before any checkout or organization script.
 * Keep the browser outside the runtime pin directory across in-place updates. */
export const DESIGN_BROWSER_INSTALL_COMMAND = [
  "set -eu",
  "cd /opt/zeros/worker",
  "test -f node_modules/playwright-core/cli.js",
  "sudo -n env PLAYWRIGHT_BROWSERS_PATH=/opt/zeros/design-browser node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium",
  'browser=$(find /opt/zeros/design-browser -type f -name chrome-headless-shell -print -quit)',
  'test -x "$browser"',
  `node -e 'require("playwright-core").chromium.launch({ executablePath: process.argv[1], chromiumSandbox: true }).then(browser => browser.close())' "$browser"`,
  'sudo -n ln -sfn "$browser" /opt/zeros/design-chromium',
].join("\n");
const HEARTBEAT_MS = 60_000;
/** A build whose server stopped (a deploy, a crash) is failed after this. */
const INTERRUPTED_AFTER = "5 minutes";
/** One build per process. Each holds an advisory-lock connection for its
 * whole run, taken from the lock pool so it never uses up the worker pool's two
 * query slots; cleanup takes the lock pool's second connection. */
const BUILD_CONCURRENCY = 1;
/** How often the builder looks for snapshots to refresh by themselves. */
const REFRESH_SCAN_MS = 10 * 60_000;
/** How often the base sweep runs, and how many organizations it looks at each time. */
const BASE_SWEEP_MS = 60_000;
const BASE_SWEEP_PAGE = 25;

/** Up to 10 repositories while ready copies are off; with them the organization
 * level has no practical limit, so stored recipes read up to this many. */
export const CLOUD_V2_RECIPE_STORED_MAX = 200;
export const CLOUD_V2_RECIPE_LIMIT = 10;
const repository = z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
  // Each part names a directory under /home/user; "." and ".." would leave it.
  .refine(value => value.split("/").every(part => part !== "." && part !== ".."), "Invalid repository");
const unique = (rows: readonly { repository: string }[]) =>
  new Set(rows.map(row => row.repository.toLowerCase())).size === rows.length;
const editable = {
  repository,
  /** Branch or tag to clone; a rebuild pins `commit` instead. Never an option. */
  ref: z.string().min(1).max(255).refine(value => !value.startsWith("-"), "Invalid branch or tag").optional(),
  /** Non-interactive bash run in the checkout as the workspace user, e.g. "pnpm install". */
  setup: z.string().max(8_000).optional(),
  setupScript: RepositorySetupPathSchema.optional(),
};
export const CloudV2RecipeSchema = z.object({
  repositories: z.array(z.object({
    ...editable,
    commit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    /** Verified remote branch observed after cloning, or origin's default for a tag. */
    branch: z.string().min(1).max(255).optional(),
  // Empty only for a base-only build (ready copies): the Cloud Computer is tools
  // only and projects hold the repositories. Other builds refuse it (enqueue).
  }).strict()).max(CLOUD_V2_RECIPE_STORED_MAX).refine(unique, "Each repository can be installed once"),
  rebuiltFrom: z.number().int().positive().optional(),
}).strict();
export type CloudV2Recipe = z.infer<typeof CloudV2RecipeSchema>;
type RecipeEntry = CloudV2Recipe["repositories"][number];

/** What an admin edits: repositories and how to set them up, never build outputs. */
export const CloudV2RepositoryDraftSchema = z.object(editable).strict();
export type CloudV2RepositoryDraft = z.infer<typeof CloudV2RepositoryDraftSchema>;
export const CloudV2DraftSchema = z.array(CloudV2RepositoryDraftSchema).max(CLOUD_V2_RECIPE_STORED_MAX).refine(unique, "Each repository can be installed once");

/** The editable part of a recipe, in its order. */
export function editableRepositories(recipe: { repositories?: readonly Partial<RecipeEntry>[] } | null | undefined): CloudV2RepositoryDraft[] {
  return (recipe?.repositories ?? []).flatMap(({ repository, ref, setup, setupScript }) =>
    typeof repository === "string" ? [{ repository, ...(ref ? { ref } : {}), ...(setup ? { setup } : {}), ...(setupScript ? { setupScript } : {}) }] : []);
}

export type CloudV2BuildReason = "manual" | "reactivate" | "runtime" | "refresh";
export type CloudV2Build = {
  id: string; organizationId: string; version: number; recipe: CloudV2Recipe;
  state: "queued" | "building" | "succeeded" | "failed" | "cancelled";
  builderSandboxId: string | null; snapshotId: string | null; errorCode: string | null; createdBy: string | null;
  createdAt: string; startedAt: string | null; finishedAt: string | null;
  reason: CloudV2BuildReason; baseSnapshot: string | null; runtimeSha256: string | null;
  /** Prepared by Zeros with no person behind it (ready copies): base-only, no source, no creator. */
  automatic?: true;
};
export type CloudV2ComputerOverview = {
  activeBuildId: string | null; snapshotName: string | null; builds: CloudV2Build[];
  /** The configured repositories; equal to the active build's until an admin edits them. */
  recipe: { repositories: CloudV2RepositoryDraft[] };
  recipeRevision: number;
  /** Ready copies only: what each base build installs on top of Boat's image. */
  installScript?: string | null;
  /** Ready copies are on: a build makes the base only, and repositories are not listed. */
  readyCopies?: true;
  /** Ready copies: the base as ensureBase would find it ("none": made at first use or by the sweep). */
  base?: CloudV2BaseState | { state: "none" };
};
export type CloudV2RefreshCandidate = {
  /** Null for an automatic base, which is refreshed as another automatic base. */
  organizationId: string; createdBy: string | null; recipe: CloudV2Recipe;
  /** The live build is a base (ready copies): with ready copies off it is never refreshed. */
  baseOnly: boolean;
  /** The live build this candidate was read from; a newer one makes it stale. */
  activeBuildId: string;
  /** The live snapshot caches a runtime other than the one workspaces need. */
  runtimeStale: boolean;
  /** A daily refresh is due: an older build, recent cloud use, nothing built today. */
  refreshDue: boolean;
};
export const CLOUD_V2_INSTALL_SCRIPT_MAX_BYTES = 16_000;
export const CloudV2InstallScriptSchema = z.string().max(CLOUD_V2_INSTALL_SCRIPT_MAX_BYTES)
  .refine(value => Buffer.byteLength(value) <= CLOUD_V2_INSTALL_SCRIPT_MAX_BYTES, "Install script is too long");
export type CloudV2ComputerOptions = {
  weeklyRefresh?: boolean;
  repairMissingBases?: boolean;
  /** CloudV2Config.readyCopies: builds make the base only. */
  readyCopies?: boolean;
  /** Leased Dev only. A projectless parent may request a clean base on first send. */
  previewBotHomes?: boolean;
  /** CloudV2Config.sharedBaseSnapshot: the base of organizations without an install script (a pinned name; the
   * resolver below supersedes it). */
  sharedBaseSnapshot?: string;
  /** The shared base the builder makes for the pinned runtime (shared-base.ts CloudV2SharedBaseResolver): ready with its
   * name, building, failed or off. With it, sharedBaseSnapshot is not read. */
  sharedBase?: { state(): Promise<SharedBaseState> };
  /** Whether Boat has that shared base now (ensureBase reads it before taking any lock). */
  sharedBaseAvailable?: (name?: string) => Promise<boolean>;
  /** The runtime a base made now records (the shared base made inline caches none of its own). */
  runtimeSha256?: string;
  /** Automatic base builds that need a machine, across the deployment (CLOUD_V2_AUTOMATIC_BASE_BUDGET). */
  automaticBaseBudget?: { perHour: number; perDay: number };
};

/** Automatic base builds that make a machine: at most this many start per hour and per day, beside every other Boat
 * use. A build a waiting create needs is never held back by it. The shared base makes no machine and is not counted. */
export const CLOUD_V2_AUTOMATIC_BASE_BUDGET = { perHour: 4, perDay: 30 } as const;
/** After an automatic base build fails: 15 minutes, doubling, at most 6 hours, until one succeeds. */
export const AUTOMATIC_BASE_RETRY_FIRST_MS = 15 * 60_000;
/** A base build cancelled because its organization's cloud ended: not a failure of the base (readBase, the sweep). */
const CLOUD_ENDED = "computer_cloud_unavailable";
export const AUTOMATIC_BASE_RETRY_MAX_MS = 6 * 60 * 60_000;
export function automaticBaseRetryDelay(failures: number): number {
  return Math.min(AUTOMATIC_BASE_RETRY_MAX_MS, AUTOMATIC_BASE_RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1));
}
/** A base being prepared, ready, failed after its backoff, or not this organization's to have (no cloud). */
export type CloudV2BaseState =
  | { state: "ready"; buildId: string }
  | { state: "preparing"; buildId: string | null }
  | { state: "failed"; buildId: string; errorCode: string; failures: number; nextAttemptAt: string }
  | { state: "unavailable" };

type Row = {
  id: string; org_id: string; version: number; recipe: CloudV2Recipe; state: CloudV2Build["state"];
  builder_sandbox_id: string | null; snapshot_id: string | null; error_code: string | null; created_by: string | null;
  created_at: Date; started_at: Date | null; finished_at: Date | null;
  reason: CloudV2BuildReason; base_snapshot: string | null; runtime_sha256: string | null; automatic: boolean;
};
type ComputerConfiguration = {
  recipe: { repositories?: unknown } | null; recipe_source_targets: unknown;
  active_build_id: string | null; snapshot_name: string | null; recipe_revision: string;
};
type ConfiguredSources = { repositories: CloudV2RepositoryDraft[]; sources: unknown; revision: number; key: string };
const configurationKey = (row: ComputerConfiguration | undefined) => JSON.stringify(row ?
  [row.recipe_revision, row.active_build_id, row.recipe, row.recipe_source_targets] : null);
type Resources = Row & {
  private_missing_reported_at?: Date | null;
  base_shared?: boolean;
  cleanup_requested_at: Date | null; builder_create_pending: boolean; builder_deleted_at: Date | null;
  snapshot_deleted_at: Date | null; operation_until: Date | null; active: boolean; pinned: boolean;
  /** Kept for the setting being turned off again: the organization's legacy build. */
  legacy: boolean;
};
const COLUMNS = "id, org_id, version, recipe, state, builder_sandbox_id, snapshot_id, error_code, created_by, created_at, started_at, finished_at, reason, base_snapshot, runtime_sha256, automatic";
const CURRENT_RETRY_INTENT_SQL = sql`(b.retry_of IS NULL OR (
  EXISTS(SELECT 1 FROM cloud_v2_computers c WHERE c.org_id=b.org_id
    AND c.active_build_id=b.automatic_base_build_id AND c.recipe_revision=b.automatic_recipe_revision)
  AND NOT EXISTS(SELECT 1 FROM cloud_v2_computer_builds newer WHERE newer.org_id=b.org_id AND newer.version>b.version)))`;
const CURRENT_RETRY_INTENT = CURRENT_RETRY_INTENT_SQL.text;
/** A create is waiting on this automatic base: it is a create's machine, not the sweep's, and goes first. */
const AUTOMATIC_WAITED_ON_SQL = sql`EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.computer_build_id=b.id AND w.org_id=b.org_id AND w.state='creating')`;
const AUTOMATIC_WAITED_ON = AUTOMATIC_WAITED_ON_SQL.text;
const SHA256 = /^[0-9a-f]{64}$/;
const budgetCount = (value: number) => SqlFragment.integer(value, 0, Number.MAX_SAFE_INTEGER);

// Candidate sources (`FROM … WHERE …`) and predicates on `b`: each builder statement uses one, and the sweep probe
// (sweep-probe.ts) asks whether any row exists.
/** A build whose server stopped beating. */
const STALLED_BUILDS = sql`FROM cloud_v2_computer_builds WHERE state='building'
  AND coalesce(heartbeat_at,started_at)<clock_timestamp()-interval ${SqlFragment.text(INTERRUPTED_AFTER, /^\d+ minutes$/)}`;
const CLEANUP_BUILDS = sql`FROM cloud_v2_computer_builds b WHERE
  b.builder_create_pending OR (b.builder_sandbox_id IS NOT NULL AND b.builder_deleted_at IS NULL)
  OR (b.cleanup_requested_at IS NOT NULL AND b.snapshot_deleted_at IS NULL)
  OR (b.snapshot_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cloud_v2_computers c WHERE c.active_build_id=b.id OR c.legacy_build_id=b.id))`;
/** As refreshCandidates: with ready copies on only a base is retried (a build that installs repositories would be a
 * full build beside the organization's base), and off, only such builds are. */
const retryableBuilds = (runtimeSha256: SqlFragment, baseOnly: SqlFragment) => sql`FROM cloud_v2_computer_builds b
  JOIN cloud_v2_computers c ON c.org_id=b.org_id AND c.active_build_id=b.automatic_base_build_id AND c.recipe_revision=b.automatic_recipe_revision
  JOIN organizations o ON o.id=b.org_id AND cloud_organization_enabled(o) AND o.deleted_at IS NULL AND o.lifecycle_status='active'
  WHERE (b.automatic OR EXISTS (SELECT 1 FROM organization_members m
      JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
      WHERE m.org_id=b.org_id AND m.user_id=b.created_by AND m.role IN ('owner','admin')))
    AND b.state='failed' AND b.error_code='computer_build_interrupted' AND b.reason IN ('runtime','refresh') AND b.retry_attempt<3
    AND b.base_only = ${baseOnly}
    AND b.runtime_sha256=${runtimeSha256} AND b.cleanup_requested_at IS NULL AND b.source_policy_version IN (2,3) AND b.source_targets IS NOT NULL
    AND NOT b.builder_create_pending AND (b.builder_sandbox_id IS NULL OR b.builder_deleted_at IS NOT NULL)
    AND (b.snapshot_id IS NULL OR b.snapshot_deleted_at IS NOT NULL) AND b.operation_until IS NULL
    AND b.finished_at<=clock_timestamp()-CASE WHEN b.retry_attempt=1 THEN interval '1 minute' ELSE interval '5 minutes' END
    AND NOT EXISTS(SELECT 1 FROM cloud_v2_computer_builds newer WHERE newer.org_id=b.org_id AND newer.version>b.version)
    AND NOT EXISTS(SELECT 1 FROM cloud_v2_computer_builds child WHERE child.retry_of=b.id)`;
/** A person's build stops when they are no longer an admin; an automatic base, when its organization loses cloud. */
const UNAUTHORIZED_BUILD = sql`b.state IN ('queued','building') AND CASE WHEN b.automatic THEN NOT EXISTS (
    SELECT 1 FROM organizations o WHERE o.id=b.org_id AND cloud_organization_enabled(o) AND o.deleted_at IS NULL AND o.lifecycle_status='active'
  ) ELSE NOT EXISTS (
    SELECT 1 FROM organization_members m
    JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
    JOIN organizations o ON o.id=m.org_id AND cloud_organization_enabled(o)
      AND o.deleted_at IS NULL AND o.lifecycle_status='active'
    WHERE m.org_id=b.org_id AND m.user_id=b.created_by AND m.role IN ('owner','admin')
  ) END`;
const SUPERSEDED_RETRY = sql`b.retry_of IS NOT NULL AND b.state IN ('queued','building') AND NOT ${CURRENT_RETRY_INTENT_SQL}`;
/** With ready copies on: a refresh of a build that installs repositories, queued by a server that still had them off. */
const SUPERSEDED_REFRESH = sql`state='queued' AND NOT base_only AND reason IN ('runtime','refresh')`;
const queuedBuilds = (holdShared: SqlFragment, perHour: SqlFragment, perDay: SqlFragment) => sql`FROM cloud_v2_computer_builds b JOIN organizations o ON o.id=b.org_id
  WHERE b.state='queued' AND b.cleanup_requested_at IS NULL AND o.deleted_at IS NULL
    AND ${CURRENT_RETRY_INTENT_SQL}
    AND NOT (${holdShared} AND b.automatic AND b.base_only AND b.install_script IS NULL AND b.created_at > clock_timestamp() - interval '30 minutes')
    AND (NOT b.automatic OR ${AUTOMATIC_WAITED_ON_SQL} OR (
      (SELECT count(*) FROM cloud_v2_computer_builds a WHERE a.automatic AND NOT a.base_shared
        AND a.started_at > clock_timestamp() - interval '1 hour') < ${perHour}
      AND (SELECT count(*) FROM cloud_v2_computer_builds a WHERE a.automatic AND NOT a.base_shared
        AND a.started_at > clock_timestamp() - interval '1 day') < ${perDay}))`;
/** Whether something will still start a machine from this build's snapshot: a workspace with no machine that is
 * creating, or restoring from its checkpoint, on it; or a recovery about to create one from it. The one rule that keeps
 * a build's snapshot (resources().pinned, for cleanup) and an organization's legacy build (releaseLegacyBuilds). */
const pinnedBuild = (build: SqlFragment, org: SqlFragment) => sql`(EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.computer_build_id=${build} AND w.org_id=${org}
        AND w.boat_sandbox_id IS NULL AND (w.state='creating' OR (w.restore_pending AND w.state<>'deleted')))
        OR EXISTS (SELECT 1 FROM cloud_v2_recovery_attempts a WHERE a.org_id=${org}
          AND a.replacement_create->>'computerBuildId'=${build}::text AND a.replacement_sandbox_id IS NULL
          AND a.replacement_create->>'createRejectedAt' IS NULL
          AND (a.completed_at IS NULL OR a.replacement_create->>'createIssuedAt' IS NOT NULL)))`;
/** Legacy builds nothing needs any more (releaseLegacyBuilds): 30 days after the base went live, with no workspace left on them.
 * Only what still starts a machine from its snapshot holds it: a workspace with no machine that is creating or restoring
 * from it, or a recovery about to create one (the rule cleanup keeps snapshots by). A workspace that has its machine never
 * reads the image again, and a restore re-pins to the active build (#1257). */
const LEGACY_RELEASABLE = sql`c.legacy_build_id IS NOT NULL AND c.base_live_at < clock_timestamp() - interval '30 days'
         AND EXISTS (SELECT 1 FROM cloud_v2_computer_builds b WHERE b.id = c.active_build_id AND b.org_id = c.org_id AND b.base_only)
         AND NOT ${pinnedBuild(sql`c.legacy_build_id`, sql`c.org_id`)}`;
/** A project Cloud works in. One without a repository only places an organization's own machines (remote-hosts), and
 * nothing of it runs in the Cloud. */
const cloudProjectIn = (organization: SqlFragment) => sql`EXISTS (SELECT 1 FROM cloud_projects p
  JOIN cloud_project_repositories r ON r.project_id = p.id WHERE p.org_id = ${organization})`;
// Resolve each assigned ID once in the sweep snapshot. The common rule still handles
// missing and expired assignments.
const SWEEP_PLANS = sql`LEFT JOIN (
         WITH resolved AS MATERIALIZED (
           SELECT org_id, organization_plan_rules(org_id) AS rules
           FROM organization_plans
         )
         SELECT * FROM resolved
       ) plan ON plan.org_id = o.id`;
/** Organizations the base sweep may give a base (sweepCandidates), without its order and page. */
export function baseSweepCandidates(): SqlFragment {
  return sql`FROM organizations o
       ${SWEEP_PLANS}
       LEFT JOIN cloud_v2_computers c ON c.org_id = o.id
       LEFT JOIN cloud_v2_computer_builds live ON live.id = c.active_build_id AND live.org_id = o.id AND live.state = 'succeeded'
       WHERE o.deleted_at IS NULL AND o.lifecycle_status = 'active'
         AND cloud_organization_enabled_with_rules(o, plan.rules)
         AND (NOT o.is_personal OR ${cloudProjectIn(sql`o.id`)})
         AND NOT (coalesce(live.base_only, false) AND c.snapshot_name IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM cloud_v2_computer_builds q WHERE q.org_id = o.id AND q.state IN ('queued','building'))
         -- Not in its failure backoff, as readBase reckons it (automaticBaseRetryDelay): the latest base build failed and
         -- the delay for its run of failures has not passed. Otherwise those organizations would fill the page.
         AND NOT EXISTS (SELECT 1 FROM (SELECT f.state, f.finished_at FROM cloud_v2_computer_builds f WHERE f.org_id = o.id AND f.base_only
             AND NOT (f.state = 'cancelled' AND f.error_code = ${SqlFragment.text(CLOUD_ENDED, /^[a-z_]+$/)}) ORDER BY f.version DESC LIMIT 1) last
           WHERE last.state IN ('failed','cancelled') AND coalesce(last.finished_at, clock_timestamp()) + make_interval(secs => least(${SqlFragment.integer(AUTOMATIC_BASE_RETRY_MAX_MS / 1000, 0, 1e9)},
             ${SqlFragment.integer(AUTOMATIC_BASE_RETRY_FIRST_MS / 1000, 0, 1e9)} * power(2, (SELECT count(*) - 1 FROM cloud_v2_computer_builds x WHERE x.org_id = o.id AND x.base_only
               AND x.state IN ('failed','cancelled') AND NOT (x.state = 'cancelled' AND x.error_code = ${SqlFragment.text(CLOUD_ENDED, /^[a-z_]+$/)}) AND x.version > coalesce((SELECT max(y.version) FROM cloud_v2_computer_builds y
                 WHERE y.org_id = o.id AND y.base_only AND y.state NOT IN ('failed','cancelled')), 0))))) > clock_timestamp())
         AND (${cloudProjectIn(sql`o.id`)}
           OR EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.org_id = o.id
             AND (w.state <> 'deleted' OR coalesce(w.active_at, w.created_at) > clock_timestamp() - interval '30 days')))`;
}
const build = (row: Row): CloudV2Build => ({
  id: row.id, organizationId: row.org_id, version: row.version, recipe: row.recipe, state: row.state,
  builderSandboxId: row.builder_sandbox_id, snapshotId: row.snapshot_id, errorCode: row.error_code, createdBy: row.created_by,
  createdAt: row.created_at.toISOString(), startedAt: row.started_at?.toISOString() ?? null, finishedAt: row.finished_at?.toISOString() ?? null,
  reason: row.reason, baseSnapshot: row.base_snapshot, runtimeSha256: row.runtime_sha256,
  ...(row.automatic ? { automatic: true as const } : {}),
});

export const recipeChanged = () => new HttpError(409, "computer_recipe_changed", "The Cloud Computer changed. Review the latest version and try again.");

function notFound(error: unknown): boolean {
  const value = error as { code?: unknown; httpStatus?: unknown } | null;
  return typeof value === "object" && value !== null && (value.httpStatus === 404 || value.code === "provider_not_found");
}

/** Only a known, unblocked pin can defer a version change. Use the original
 * successful build time, never the last release or the last use of the base. */
export const reusableBaseRuntime = (digest: SqlFragment, built: SqlFragment, now: SqlFragment) => sql`(
  ${digest} IS NOT NULL AND ${built} IS NOT NULL AND date_trunc('milliseconds', ${built}) > ${now} - interval '168 hours'
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_released_runtimes pin WHERE pin.sha256=${digest} AND pin.blocked_at IS NOT NULL))`;

/** Renewal and replacement share the six-hour pause and the three-attempt limit. Alias c is the computer. */
const runtimeRefreshAllowed = (pin: SqlFragment) => sql`
  NOT EXISTS (SELECT 1 FROM cloud_v2_computer_builds f WHERE f.org_id = c.org_id AND f.reason = 'runtime'
    AND f.runtime_sha256 = ${pin} AND f.state IN ('failed','cancelled') AND f.created_at > clock_timestamp() - interval '6 hours'
    AND coalesce(f.error_code,'') NOT IN ('computer_build_interrupted','computer_refresh_superseded'))
  AND (SELECT count(*) FROM cloud_v2_computer_builds f WHERE f.org_id = c.org_id AND f.reason = 'runtime'
    AND f.runtime_sha256 = ${pin} AND f.state IN ('failed','cancelled')
    AND coalesce(f.error_code,'') NOT IN ('computer_build_interrupted','computer_refresh_superseded')) < 3`;

/** An interrupted build has its own retry schedule. A later failed manual build also holds automatic refreshes. */
const refreshIntentCurrent = (pin: SqlFragment) => sql`
  NOT EXISTS (SELECT 1 FROM cloud_v2_computer_builds f WHERE f.org_id=c.org_id AND f.version>b.version
    AND f.state IN ('failed','cancelled') AND (f.runtime_sha256=${pin} OR f.runtime_sha256 IS NULL)
    AND f.error_code IS DISTINCT FROM 'computer_refresh_superseded'
    AND (f.reason IN ('manual','reactivate') OR (f.error_code='computer_build_interrupted'
      AND NOT EXISTS(SELECT 1 FROM cloud_v2_computer_builds newer WHERE newer.org_id=f.org_id AND newer.version>f.version))))`;

export class CloudV2Computers {
  /** `lockPool` holds the build locks, each for a whole build or cleanup;
   * queries stay on `pool`. */
  constructor(private readonly pool: pg.Pool, private readonly lockPool: pg.Pool = pool,
    private readonly resolveRepository?: CloudV2ComputerSourceResolver,
    /** Used only by resolveBuildRepository without `fresh`, whose caller
     * verifies access through the source authority right afterwards. It may
     * reuse a recent resolution; recipe saves and builds always resolve afresh. */
    private readonly resolveBuildIdentity: CloudV2ComputerSourceResolver | undefined = resolveRepository,
    readonly options: CloudV2ComputerOptions = {}) {}

  private async memberRole(organizationId: string, userId: string): Promise<string> {
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ role: string }>(
      `SELECT m.role FROM organization_members m JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
       WHERE m.org_id = $1 AND m.user_id = $2 AND cloud_organization_enabled(o)`, [organizationId, userId]));
    if (!rows[0]) throw new HttpError(404, "not_found", "Organization not found");
    return rows[0].role;
  }

  private limitRepositories(count: number): void {
    if (!this.options.readyCopies && count > CLOUD_V2_RECIPE_LIMIT)
      throw new HttpError(400, "invalid_request", "Invalid Cloud Computer repositories");
  }

  /** Two GitHub levels: a shared repository joins the configured repositories
   * (the next build makes it live). Retried when the editor's revision moved. */
  async addConfigured(organizationId: string, userId: string, repository: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const previous = await withSystemTx(this.pool, tx => this.configuredSources(tx, organizationId));
      if (previous.repositories.some(entry => entry.repository.toLowerCase() === repository.toLowerCase())) return;
      try { await this.saveRecipe(organizationId, userId, [...previous.repositories, { repository }], previous.revision); return; }
      catch (error) { if (!(error instanceof HttpError && error.code === "computer_recipe_changed") || attempt >= 2) throw error; }
    }
  }

  /** The configured repositories' admitted identities; empty when none were recorded. */
  async configuredTargets(organizationId: string): Promise<CloudSourceTarget[]> {
    const configured = await withSystemTx(this.pool, tx => this.configuredSources(tx, organizationId));
    try { return configured.sources === null ? [] : readComputerSourceTargets(configured.repositories, configured.sources); }
    catch { return []; }
  }

  async requireMember(organizationId: string, userId: string): Promise<void> {
    await this.memberRole(organizationId, userId);
  }

  async requireAdmin(organizationId: string, userId: string): Promise<void> {
    const role = await this.memberRole(organizationId, userId);
    if (role !== "owner" && role !== "admin") throw new HttpError(403, "forbidden", "Requires an owner or admin");
  }

  async overview(organizationId: string): Promise<CloudV2ComputerOverview> {
    const read = await this.readOverview(organizationId);
    // A release re-points organizations on the shared base: consecutive re-points read as one history row.
    const overview = { ...read, builds: foldSharedRepoints(read.builds, new Set(read.activeBuildId ? [read.activeBuildId] : [])) };
    return this.options.readyCopies ? { ...overview, base: await this.baseState(organizationId) } : overview;
  }

  private async readOverview(organizationId: string): Promise<CloudV2ComputerOverview> {
    return withSystemTx(this.pool, async tx => {
      const computer = (await tx.query<{ active_build_id: string | null; snapshot_name: string | null; recipe: { repositories?: unknown } | null; recipe_revision: string; install_script: string | null }>(
        `SELECT active_build_id, snapshot_name, recipe, recipe_revision::text, install_script FROM cloud_v2_computers WHERE org_id = $1`, [organizationId])).rows[0];
      const builds = (await tx.query<Row>(
        `SELECT ${COLUMNS} FROM cloud_v2_computer_builds WHERE org_id = $1 ORDER BY version DESC LIMIT 50`, [organizationId])).rows;
      return {
        activeBuildId: computer?.active_build_id ?? null, snapshotName: computer?.snapshot_name ?? null, builds: builds.map(build),
        recipe: { repositories: await this.configured(tx, organizationId, computer?.recipe ?? null, computer?.active_build_id ?? null) },
        recipeRevision: Number(computer?.recipe_revision ?? 0),
        ...(this.options.readyCopies ? { installScript: computer?.install_script ?? null, readyCopies: true as const } : {}),
      };
    });
  }

  /** Saves the install script as the editor saw it at `revision`; the next build runs it. */
  async saveInstallScript(organizationId: string, userId: string, script: string | null, revision: number):
    Promise<{ installScript: string | null; recipeRevision: number }> {
    const parsed = script === null ? null : CloudV2InstallScriptSchema.parse(script);
    const value = parsed?.trim() ? parsed : null;
    return withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId, userId);
      const current = Number((await tx.query<{ recipe_revision: string }>(
        "SELECT recipe_revision::text FROM cloud_v2_computers WHERE org_id=$1 FOR UPDATE", [organizationId])).rows[0]?.recipe_revision ?? 0);
      if (current !== revision) throw recipeChanged();
      await tx.query(`INSERT INTO cloud_v2_computers (org_id, recipe_revision, install_script, recipe_updated_by, recipe_updated_at)
        VALUES ($1, $2, $3, $4, clock_timestamp())
        ON CONFLICT (org_id) DO UPDATE SET recipe_revision=EXCLUDED.recipe_revision, install_script=EXCLUDED.install_script,
          recipe_updated_by=EXCLUDED.recipe_updated_by, recipe_updated_at=EXCLUDED.recipe_updated_at`, [organizationId, current + 1, value, userId]);
      return { installScript: value, recipeRevision: current + 1 };
    });
  }

  /** The configured repositories: the stored edit, else the active build's. */
  private async configured(tx: Tx, organizationId: string, stored: { repositories?: unknown } | null, activeBuildId: string | null): Promise<CloudV2RepositoryDraft[]> {
    if (stored) {
      const parsed = CloudV2DraftSchema.safeParse(stored.repositories);
      if (parsed.success) return parsed.data;
    }
    if (!activeBuildId) return [];
    const { rows } = await tx.query<{ recipe: CloudV2Recipe }>(
      `SELECT recipe FROM cloud_v2_computer_builds WHERE id = $1 AND org_id = $2`, [activeBuildId, organizationId]);
    return editableRepositories(rows[0]?.recipe);
  }

  private async configuredSources(tx: Tx, organizationId: string): Promise<ConfiguredSources> {
    const row = (await tx.query<ComputerConfiguration>(
      `SELECT recipe,recipe_source_targets,active_build_id,snapshot_name,recipe_revision::text FROM cloud_v2_computers WHERE org_id=$1`, [organizationId])).rows[0];
    const repositories = await this.configured(tx, organizationId, row?.recipe ?? null, row?.active_build_id ?? null);
    const active = !row?.recipe && row?.active_build_id ? (await tx.query<{ source_targets: unknown; source_policy_version: number }>(
      `SELECT source_targets,source_policy_version FROM cloud_v2_computer_builds WHERE org_id=$1 AND id=$2`, [organizationId, row.active_build_id])).rows[0] : undefined;
    return { repositories, sources: row?.recipe ? row.recipe_source_targets : active && active.source_policy_version >= 2 ? active.source_targets : null,
      revision: Number(row?.recipe_revision ?? 0), key: configurationKey(row) };
  }

  /** Resolve outside database locks. Retained, verified entries carry their old
   * IDs; explicitly added entries acquire a new server observation. */
  private async admitSources(organizationId: string, userId: string, repositories: readonly CloudV2RepositoryDraft[], previous: ConfiguredSources,
    request?: CloudV2ComputerSourceRequest): Promise<CloudSourceTarget[]> {
    const retained = repositories.some(entry => previous.repositories.some(old => old.repository.toLowerCase() === entry.repository.toLowerCase()));
    // A legacy draft can authorize only a fresh manual build from stock. Never
    // attach today's identities to its old build, logs, disk or checkpoints.
    const known = retained && previous.sources !== null ? readComputerSourceTargets(previous.repositories, previous.sources) : [];
    const targets: CloudSourceTarget[] = [];
    for (const entry of repositories) {
      const pinned = known.find(target => target.repository.toLowerCase() === entry.repository.toLowerCase());
      const resolved = await this.resolveSource(organizationId, userId, { repository: entry.repository, ...(pinned ? { repositoryId: pinned.repositoryId } : {}) },
        this.resolveRepository, request);
      targets.push({ repository: entry.repository.toLowerCase(), repositoryId: resolved.repositoryId });
    }
    return readComputerSourceTargets(repositories, targets);
  }

  private async resolveSource(organizationId: string, userId: string, target: { repository: string; repositoryId?: string },
    resolve = this.resolveRepository, request?: CloudV2ComputerSourceRequest): Promise<CloudSourceTarget> {
    if (!resolve) throw new HttpError(503, "github_unavailable", "Repository identity could not be verified.");
    const parsed = CloudSourceTargetSchema.safeParse(await resolve(organizationId, userId, target, ...(request ? [request] : [])));
    if (!parsed.success || target.repositoryId && parsed.data.repositoryId !== target.repositoryId) throw computerSourceReviewRequired();
    return parsed.data;
  }

  async resolveSourceTargets(organizationId: string, userId: string, targets: readonly CloudSourceTarget[],
    request?: CloudV2ComputerSourceRequest): Promise<CloudSourceTarget[]> {
    const resolved: CloudSourceTarget[] = [];
    for (const target of targets) {
      if (!CloudSourceTargetSchema.safeParse(target).success) throw computerSourceReviewRequired();
      resolved.push(await this.resolveSource(organizationId, userId, target, this.resolveRepository, request));
    }
    return resolved;
  }

  private async requireAdminInTransaction(tx: Tx, organizationId: string, userId: string): Promise<void> {
    const member = (await tx.query<{ role: string }>(
      `SELECT m.role FROM organization_members m
       JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
       JOIN organizations o ON o.id=m.org_id AND cloud_organization_enabled(o)
         AND o.deleted_at IS NULL AND o.lifecycle_status='active'
       WHERE m.org_id=$1 AND m.user_id=$2`, [organizationId, userId])).rows[0];
    if (!member || !["owner", "admin"].includes(member.role))
      throw new HttpError(403, "forbidden", "Requires an owner or admin");
  }

  private async lockOrganization(tx: Tx, organizationId: string, userId?: string): Promise<void> {
    const owner = await tx.query(`SELECT 1 FROM organizations WHERE id = $1 AND deleted_at IS NULL AND lifecycle_status='active' FOR UPDATE`, [organizationId]);
    if (!owner.rowCount) throw new HttpError(404, "not_found", "Organization not found");
    if (userId) await this.requireAdminInTransaction(tx, organizationId, userId);
  }

  private async writeConfigured(tx: Tx, organizationId: string, userId: string | null, repositories: CloudV2RepositoryDraft[] | null, revision: number, sources: readonly CloudSourceTarget[] | null = null): Promise<void> {
    await tx.query(
      `INSERT INTO cloud_v2_computers (org_id, recipe, recipe_revision, recipe_updated_by, recipe_updated_at, recipe_source_targets)
       VALUES ($1, $2, $3, $4, clock_timestamp(), $5)
       ON CONFLICT (org_id) DO UPDATE SET recipe = EXCLUDED.recipe, recipe_revision = EXCLUDED.recipe_revision,
         recipe_updated_by = EXCLUDED.recipe_updated_by, recipe_updated_at = EXCLUDED.recipe_updated_at, recipe_source_targets = EXCLUDED.recipe_source_targets`,
      [organizationId, repositories ? JSON.stringify({ repositories }) : null, revision, userId, sources ? JSON.stringify(sources) : null]);
  }

  /** Saves the configured repositories. `revision` is the one the editor saw. */
  async saveRecipe(organizationId: string, userId: string, repositories: readonly CloudV2RepositoryDraft[], revision: number,
    request?: CloudV2ComputerSourceRequest): Promise<{ recipe: { repositories: CloudV2RepositoryDraft[] }; recipeRevision: number }> {
    const parsed = CloudV2DraftSchema.parse(repositories);
    this.limitRepositories(parsed.length);
    await this.requireAdmin(organizationId, userId);
    const previous = await withSystemTx(this.pool, tx => this.configuredSources(tx, organizationId));
    if (previous.revision !== revision) throw recipeChanged();
    const sources = await this.admitSources(organizationId, userId, parsed, previous, request);
    return withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId, userId);
      const current = await this.configuredSources(tx, organizationId);
      if (current.key !== previous.key) throw recipeChanged();
      await this.writeConfigured(tx, organizationId, userId, parsed, revision + 1, sources);
      return { recipe: { repositories: parsed }, recipeRevision: revision + 1 };
    });
  }

  /** Returns the configured repositories to the active build's. */
  async discardRecipe(organizationId: string, userId: string, revision: number):
    Promise<{ recipe: { repositories: CloudV2RepositoryDraft[] }; recipeRevision: number }> {
    return withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId, userId);
      const computer = (await tx.query<{ recipe_revision: string; active_build_id: string | null }>(
        `SELECT recipe_revision::text, active_build_id FROM cloud_v2_computers WHERE org_id = $1 FOR UPDATE`, [organizationId])).rows[0];
      const current = Number(computer?.recipe_revision ?? 0);
      if (current !== revision) throw recipeChanged();
      await this.writeConfigured(tx, organizationId, userId, null, current + 1);
      return { recipe: { repositories: await this.configured(tx, organizationId, null, computer?.active_build_id ?? null) }, recipeRevision: current + 1 };
    });
  }

  /** Queues a build; one build at a time per organization. It refreshes the
   * live snapshot when there is one. `configure` also makes this recipe the
   * configured one, for older apps and for activating an earlier build. */
  async enqueue(organizationId: string, userId: string, recipe: CloudV2Recipe,
    options: { reason?: CloudV2BuildReason; configure?: boolean; runtimeSha256?: string; request?: CloudV2ComputerSourceRequest } = {}): Promise<CloudV2Build> {
    const parsed = CloudV2RecipeSchema.parse(recipe);
    this.limitRepositories(parsed.repositories.length);
    if (!this.options.readyCopies && !parsed.repositories.length) throw new HttpError(400, "invalid_request", "Invalid Cloud Computer build");
    await this.requireAdmin(organizationId, userId);
    const { request, ...insert } = options;
    if (this.options.readyCopies) return withSystemTx(this.pool, tx => this.insertBuild(tx, organizationId, userId, { repositories: [] }, [], insert));
    const previous = await withSystemTx(this.pool, tx => this.configuredSources(tx, organizationId));
    const sources = await this.admitSources(organizationId, userId, parsed.repositories, previous, request && { ...request, build: true });
    return withSystemTx(this.pool, tx => this.insertBuild(tx, organizationId, userId, parsed, sources, insert, previous.key));
  }

  /** Ready copies: hands its base to inline activations (a shared base made by ensureBase), as the builder's onActivated does. */
  baseActivated?: (organizationId: string) => Promise<void>;

  /**
   * The organization's base, made sure of: ready, preparing, failed (still in its backoff), or unavailable (no cloud).
   * With no base and nothing building, an organization without an install script gets the shared base at once, in
   * this transaction and with no machine; any other gets an automatic build queued. One base per organization: the
   * organization row is locked first, as every Cloud Computer path does. Preview Bot homes are the only exception with ready copies off.
   */
  async ensureBase(organizationId: string, now: Date = new Date(), options: { create?: boolean; botHome?: true } = {}): Promise<CloudV2BaseState> {
    if (!this.options.readyCopies && !(this.options.previewBotHomes && options.botHome)) return { state: "unavailable" };
    // The shared base and Boat are asked before any lock is taken. One still being built is waited for: the base queued
    // below for an organization without an install script is held by claim() until it is ready (or 30 minutes pass).
    const { name: shared } = this.options.previewBotHomes ? { name: null } : await this.sharedBaseNow();
    const sharedAvailable = shared !== null;
    let activated = false;
    const state = await withSystemTx(this.pool, async (tx): Promise<CloudV2BaseState> => {
      // A create that finds the first failure of a run asks for one try now, rather than waiting out its 15 minutes;
      // if that fails too the run is two long and it waits like everyone else. The sweep never asks early.
      const current = await this.readBase(tx, organizationId, true, now, options.create === true);
      // In a failure backoff too, an organization without an install script takes the ready shared base: that needs no
      // machine, and the backoff paces machines.
      const waiting = current.kind === "none" ? current : current.backoff;
      if (waiting && !waiting.installScript && shared && sharedAvailable) {
        activated = true;
        return { state: "ready", buildId: await this.insertSharedBase(tx, organizationId, shared, waiting.snapshotName) };
      }
      if (current.kind !== "none") return current.state;
      return { state: "preparing", buildId: await this.insertAutomatic(tx, organizationId, { reason: "manual", baseSnapshot: current.snapshotName }) };
    });
    if (activated) await this.baseActivated?.(organizationId).catch(() => undefined);
    return state;
  }

  /** The shared base to activate now (ready, and present at Boat), and whether one is being built for the pinned runtime
   * (its organizations' bases are then held: claim(..., { holdShared })). */
  async sharedBaseNow(): Promise<{ name: string | null; building: boolean }> {
    const available = async (name: string) => this.options.sharedBaseAvailable ? await this.options.sharedBaseAvailable(name).catch(() => false) : false;
    if (this.options.sharedBase) {
      const state = await this.options.sharedBase.state().catch(() => null);
      if (state?.state === "ready") return { name: await available(state.name) ? state.name : null, building: false };
      return { name: null, building: state?.state === "building" };
    }
    const pinned = this.options.sharedBaseSnapshot;
    return { name: pinned && await available(pinned) ? pinned : null, building: false };
  }

  /** The organization's base as ensureBase would find it, changing nothing: "none" when nothing exists or is building. */
  async baseState(organizationId: string, now: Date = new Date()): Promise<CloudV2BaseState | { state: "none" }> {
    if (!this.options.readyCopies) return { state: "unavailable" };
    return withSystemTx(this.pool, async tx => {
      const current = await this.readBase(tx, organizationId, false, now);
      return current.kind === "none" ? { state: "none" as const } : current.state;
    });
  }

  private async readBase(tx: Tx, organizationId: string, lock: boolean, now: Date, retryFirstFailure = false): Promise<
    { kind: "known"; state: CloudV2BaseState; backoff?: { installScript: string | null; snapshotName: string | null } }
    | { kind: "none"; installScript: string | null; snapshotName: string | null }> {
    const org = (await tx.query<{ enabled: boolean }>(`SELECT cloud_organization_enabled(o) AS enabled FROM organizations o
      WHERE o.id=$1 AND o.deleted_at IS NULL AND o.lifecycle_status='active'${lock ? " FOR UPDATE" : ""}`, [organizationId])).rows[0];
    if (!org?.enabled) return { kind: "known", state: { state: "unavailable" } };
    const computer = (await tx.query<{ snapshot_name: string | null; install_script: string | null; active_build_id: string | null; active_base: boolean | null; private_base: boolean | null }>(
      `SELECT c.snapshot_name, c.install_script, c.active_build_id, b.base_only AS active_base,
        (b.automatic AND NOT b.base_shared AND b.install_script IS NULL) AS private_base FROM cloud_v2_computers c
       LEFT JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id AND b.state='succeeded'
       WHERE c.org_id=$1${lock ? " FOR UPDATE OF c" : ""}`, [organizationId])).rows[0];
    // Preview Bots can reuse only a private automatic build without an install script.
    if (this.options.previewBotHomes && (computer?.install_script || (computer?.active_build_id && !(computer.active_base && computer.private_base))))
      return { kind: "known", state: { state: "unavailable" } };
    if (computer?.active_base && computer.snapshot_name && computer.active_build_id) return { kind: "known", state: { state: "ready", buildId: computer.active_build_id } };
    const busy = (await tx.query<{ id: string; base_only: boolean; private_base: boolean }>(
      `SELECT id, base_only, (automatic AND NOT base_shared AND install_script IS NULL) AS private_base
       FROM cloud_v2_computer_builds WHERE org_id=$1 AND state IN ('queued','building') ORDER BY version DESC LIMIT 1`,
      [organizationId])).rows[0];
    if (this.options.previewBotHomes && busy && !busy.private_base) return { kind: "known", state: { state: "unavailable" } };
    if (busy) return { kind: "known", state: { state: "preparing", buildId: busy.base_only ? busy.id : null } };
    // Base builds that failed in a row since the last one that went live: the latest says why, and when to try again.
    // The database's clock, as the sweep's own exclusion uses (sweepCandidates): one rule, one clock.
    const recent = (await tx.query<{ id: string; state: string; error_code: string | null; finished_at: Date | null; at: Date }>(
      `SELECT id, state, error_code, finished_at, clock_timestamp() AS at FROM cloud_v2_computer_builds WHERE org_id=$1 AND base_only
       ORDER BY version DESC LIMIT 20`, [organizationId])).rows;
    const failed = [];
    for (const row of recent) {
      // Cancelled because the organization's cloud ended (computer_cloud_unavailable): not the base failing, so neither
      // part of a run of failures nor its end. When cloud returns, the base is made at once.
      if (row.state === "cancelled" && row.error_code === CLOUD_ENDED) continue;
      if (row.state !== "failed" && row.state !== "cancelled") break;
      failed.push(row);
    }
    const last = failed[0];
    if (last && !(retryFirstFailure && failed.length === 1)) {
      const at = last.at ?? now;
      const nextAt = new Date((last.finished_at ?? at).getTime() + automaticBaseRetryDelay(failed.length));
      if (nextAt > at) return { kind: "known", state: { state: "failed", buildId: last.id, errorCode: last.error_code ?? "computer_build_failed",
        failures: failed.length, nextAttemptAt: nextAt.toISOString() },
        backoff: { installScript: computer?.install_script ?? null, snapshotName: computer?.snapshot_name ?? null } };
    }
    return { kind: "none", installScript: computer?.install_script ?? null, snapshotName: computer?.snapshot_name ?? null };
  }

  /** An automatic base uses the configured install script. A replacement
   * reinstalls the lost build's script, even if there is a newer saved edit. */
  private async insertAutomatic(tx: Tx, organizationId: string, options: { reason: CloudV2BuildReason; baseSnapshot: string | null;
    runtimeSha256?: string; automaticBaseBuildId?: string; revision?: number; retryOf?: string; retryAttempt?: number;
    reinstallFrom?: string }): Promise<string> {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO cloud_v2_computer_builds (id, org_id, version, recipe, state, created_by, reason, base_snapshot, runtime_sha256, source_targets,
         source_policy_version, automatic_base_build_id, automatic_recipe_revision, retry_of, retry_attempt, base_only, install_script, automatic)
       VALUES ($1, $2, coalesce((SELECT max(version) FROM cloud_v2_computer_builds WHERE org_id = $2), 0) + 1, '{"repositories":[]}', 'queued', NULL,
         $3, $4, $5, '[]', 2, $6, $7, $8, $9, true, CASE WHEN $10::uuid IS NULL
           THEN (SELECT install_script FROM cloud_v2_computers WHERE org_id = $2)
           ELSE (SELECT install_script FROM cloud_v2_computer_builds WHERE id=$10 AND org_id=$2) END, true)`,
      [id, organizationId, options.reason, options.baseSnapshot, options.runtimeSha256 ?? null, options.automaticBaseBuildId ?? null,
        options.automaticBaseBuildId ? options.revision ?? 0 : null, options.retryOf ?? null, options.retryAttempt ?? 1,
        options.reinstallFrom ?? (this.options.repairMissingBases && !options.baseSnapshot ? options.retryOf : null) ?? null]);
    return id;
  }

  /** The shared base, live for this organization now: a build row with no machine, as the builder's activateShared writes. */
  private async insertSharedBase(tx: Tx, organizationId: string, snapshotName: string, baseSnapshot: string | null): Promise<string> {
    const id = randomUUID(), reference = cloudV2SharedSnapshotReference(snapshotName, id);
    await tx.query(
      `INSERT INTO cloud_v2_computer_builds (id, org_id, version, recipe, state, created_by, reason, base_snapshot, runtime_sha256, source_targets,
         source_policy_version, base_only, base_shared, automatic, snapshot_id, started_at, finished_at)
       VALUES ($1, $2, coalesce((SELECT max(version) FROM cloud_v2_computer_builds WHERE org_id = $2), 0) + 1, '{"repositories":[]}', 'succeeded', NULL,
         'manual', $3, $4, '[]', 2, true, true, true, $5, clock_timestamp(), clock_timestamp())`,
      [id, organizationId, baseSnapshot, this.options.runtimeSha256 ?? null, reference]);
    await this.recordBaseLive(tx, organizationId);
    await tx.query(
      `INSERT INTO cloud_v2_computers (org_id, active_build_id, snapshot_name) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET active_build_id = EXCLUDED.active_build_id, snapshot_name = EXCLUDED.snapshot_name,
         updated_at = clock_timestamp()`, [organizationId, id, reference]);
    return id;
  }

  /** A base is about to replace the live build. When that build installs repositories it becomes the legacy build,
   * kept for the setting being turned off again, and the 30 days start now. Called before the live pointer moves. */
  private async recordBaseLive(tx: Tx, organizationId: string): Promise<void> {
    await tx.query(
      `UPDATE cloud_v2_computers c SET legacy_build_id = c.active_build_id, base_live_at = clock_timestamp()
       FROM cloud_v2_computer_builds live
       WHERE c.org_id = $1 AND c.legacy_build_id IS NULL AND live.id = c.active_build_id AND live.org_id = c.org_id
         AND live.state = 'succeeded' AND NOT live.base_only`, [organizationId]);
  }

  /** Organizations the sweep may give a base: cloud enabled by the one rule, used (a project, a workspace not deleted,
   * or a workspace active in the last 30 days), with no base and nothing building; a Personal organization only once it
   * has a project (a project's copy waits for the base; otherwise it gets its base at first use). Most recently used
   * first. */
  async sweepCandidates(limit: number): Promise<{ organizationId: string; installScript: string | null }[]> {
    if (!this.options.readyCopies) return [];
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ id: string; install_script: string | null }>(
      `SELECT o.id, c.install_script ${baseSweepCandidates().text}
       ORDER BY (SELECT max(coalesce(w.active_at, w.created_at)) FROM cloud_v2_workspaces w WHERE w.org_id = o.id) DESC NULLS LAST, o.id
       LIMIT $1`, [limit]));
    return rows.map(row => ({ organizationId: row.id, installScript: row.install_script }));
  }

  /** Automatic base builds that may still start a machine under the budget, counting those already queued. */
  async automaticBudgetRemaining(): Promise<number> {
    const budget = this.options.automaticBaseBudget ?? CLOUD_V2_AUTOMATIC_BASE_BUDGET;
    const used = (await withSystemTx(this.pool, tx => tx.query<{ hour: number; day: number }>(
      `SELECT count(*) FILTER (WHERE state = 'queued' OR started_at > clock_timestamp() - interval '1 hour')::int AS hour,
         count(*) FILTER (WHERE state = 'queued' OR started_at > clock_timestamp() - interval '1 day')::int AS day
       FROM cloud_v2_computer_builds WHERE automatic AND NOT base_shared`))).rows[0]!;
    return Math.max(0, Math.min(budget.perHour - used.hour, budget.perDay - used.day));
  }

  /** Legacy builds nothing needs any more: 30 days after the base went live, with no workspace left on them. */
  async releaseLegacyBuilds(): Promise<number> {
    if (!this.options.readyCopies) return 0;
    const { rowCount } = await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computers c SET legacy_build_id = NULL WHERE ${LEGACY_RELEASABLE.text}`));
    return rowCount ?? 0;
  }

  private async insertBuild(tx: Tx, organizationId: string, userId: string, recipe: CloudV2Recipe, sources: readonly CloudSourceTarget[],
    options: { reason?: CloudV2BuildReason; configure?: boolean; runtimeSha256?: string; revision?: number }, expectedConfiguration?: string): Promise<CloudV2Build> {
    await this.lockOrganization(tx, organizationId, userId);
    const busy = await tx.query(`SELECT 1 FROM cloud_v2_computer_builds WHERE org_id = $1 AND state IN ('queued','building')`, [organizationId]);
    if (busy.rowCount) throw new HttpError(409, "computer_build_in_progress", "A Cloud Computer build is already running");
    const computer = (await tx.query<ComputerConfiguration>(
      `SELECT snapshot_name,recipe_revision::text,active_build_id,recipe,recipe_source_targets FROM cloud_v2_computers WHERE org_id = $1 FOR UPDATE`, [organizationId])).rows[0];
    if (expectedConfiguration !== undefined && configurationKey(computer) !== expectedConfiguration) throw recipeChanged();
    return this.insertLocked(tx, organizationId, userId, recipe, sources, computer, options);
  }

  private async insertLocked(tx: Tx, organizationId: string, userId: string, recipe: CloudV2Recipe, sources: readonly CloudSourceTarget[],
    computer: { snapshot_name: string | null; recipe_revision: string } | undefined,
    options: { reason?: CloudV2BuildReason; configure?: boolean; runtimeSha256?: string; revision?: number;
      automaticBaseBuildId?: string; retryOf?: string; retryAttempt?: number }): Promise<CloudV2Build> {
    const revision = Number(computer?.recipe_revision ?? 0);
    if (options.revision !== undefined && options.revision !== revision) throw recipeChanged();
    // With ready copies a build is the base only: its image holds no source,
    // the source policy that captures before any repository (2).
    const baseOnly = this.options.readyCopies === true;
    // It never holds a repository: a refresh of an older live build drops its list.
    if (baseOnly) { recipe = { ...recipe, repositories: [] }; sources = []; }
    const installScript = baseOnly ? (await tx.query<{ install_script: string | null }>(
      "SELECT install_script FROM cloud_v2_computers WHERE org_id=$1", [organizationId])).rows[0]?.install_script ?? null : null;
    const { rows } = await tx.query<Row>(
      `INSERT INTO cloud_v2_computer_builds (id, org_id, version, recipe, state, created_by, reason, base_snapshot, runtime_sha256, source_targets, source_policy_version,
         automatic_base_build_id,automatic_recipe_revision,retry_of,retry_attempt,base_only,install_script)
       VALUES ($1, $2, coalesce((SELECT max(version) FROM cloud_v2_computer_builds WHERE org_id = $2), 0) + 1, $3, 'queued', $4, $5, $6, $7, $8, $13, $9, $10, $11, $12, $14, $15)
       RETURNING ${COLUMNS}`,
      [randomUUID(), organizationId, JSON.stringify(recipe), userId, options.reason ?? "manual", computer?.snapshot_name ?? null, options.runtimeSha256 ?? null,
        JSON.stringify(readComputerSourceTargets(recipe.repositories, sources)), options.automaticBaseBuildId ?? null,
        options.automaticBaseBuildId ? revision : null, options.retryOf ?? null, options.retryAttempt ?? 1, baseOnly ? 2 : 3, baseOnly, installScript],
    );
    if (options.configure && !baseOnly) await this.writeConfigured(tx, organizationId, userId, editableRepositories(recipe), revision + 1, sources);
    return build(rows[0]!);
  }

  /** Builds the configured repositories as the editor saw them at `revision`. */
  async buildConfigured(organizationId: string, userId: string, revision: number, request?: CloudV2ComputerSourceRequest): Promise<CloudV2Build> {
    await this.requireAdmin(organizationId, userId);
    const previous = await withSystemTx(this.pool, tx => this.configuredSources(tx, organizationId));
    if (previous.revision !== revision) throw recipeChanged();
    // Ready copies: the Cloud Computer is tools only; projects hold the repositories.
    if (this.options.readyCopies)
      return withSystemTx(this.pool, tx => this.insertBuild(tx, organizationId, userId, { repositories: [] }, [], { revision }, previous.key));
    if (!previous.repositories.length) throw new HttpError(409, "computer_recipe_empty", "Add a repository to the Cloud Computer first");
    const sources = await this.admitSources(organizationId, userId, previous.repositories, previous, request && { ...request, build: true });
    return withSystemTx(this.pool, tx => this.insertBuild(tx, organizationId, userId,
      CloudV2RecipeSchema.parse({ repositories: previous.repositories }), sources, { revision, configure: previous.sources === null }, previous.key));
  }

  /** Re-activating an older build rebuilds its recipe at the commits it used. */
  async reactivate(organizationId: string, userId: string, buildId: string, request?: CloudV2ComputerSourceRequest): Promise<CloudV2Build> {
    await this.requireAdmin(organizationId, userId);
    const { rows } = await withSystemTx(this.pool, tx => tx.query<Row>(
      `SELECT ${COLUMNS} FROM cloud_v2_computer_builds WHERE id = $1 AND org_id = $2 AND state = 'succeeded'`, [buildId, organizationId]));
    const source = rows[0];
    if (!source) throw new HttpError(404, "not_found", "Cloud Computer build not found");
    if (this.options.readyCopies) return withSystemTx(this.pool, tx => this.insertBuild(tx, organizationId, userId,
      { repositories: [], rebuiltFrom: source.version }, [], { reason: "reactivate" }));
    const targets = await this.buildSourceTargets(organizationId, buildId);
    await this.resolveSourceTargets(organizationId, userId, targets, request && { ...request, build: true });
    return withSystemTx(this.pool, tx => this.insertBuild(tx, organizationId, userId,
      { ...source.recipe, rebuiltFrom: source.version }, targets, { reason: "reactivate", configure: true }));
  }

  /** Queues a refresh nobody asked for, of exactly the live build it was
   * scheduled from: its recipe is read under the same lock as the base, so a
   * build that became live meanwhile is never relabelled or rolled back. Null
   * when the organization is busy, gone, or its live build changed. */
  async enqueueAutomatic(organizationId: string, expectedActiveBuildId: string, reason: "runtime" | "refresh", runtimeSha256?: string): Promise<CloudV2Build | null> {
    try {
      const actor = (await withSystemTx(this.pool, tx => tx.query<{ created_by: string | null; automatic: boolean; base_only: boolean }>(
        `SELECT b.created_by, b.automatic, b.base_only FROM cloud_v2_computers c JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id
         WHERE c.org_id=$1 AND c.active_build_id=$2 AND b.state='succeeded'`, [organizationId, expectedActiveBuildId]))).rows[0];
      // An automatic base, or a base whose creator's account is gone, is refreshed as another automatic base: no actor, no source.
      if (actor && (actor.automatic || (actor.base_only && !actor.created_by))) return this.options.readyCopies ? await this.enqueueAutomaticBase(organizationId, expectedActiveBuildId, reason, runtimeSha256) : null;
      if (!actor?.created_by) return null;
      await this.requireAdmin(organizationId, actor.created_by);
      const sources = await this.buildSourceTargets(organizationId, expectedActiveBuildId);
      await this.resolveSourceTargets(organizationId, actor.created_by, sources);
      return await withSystemTx(this.pool, async tx => {
        await this.lockOrganization(tx, organizationId);
        const busy = await tx.query(`SELECT 1 FROM cloud_v2_computer_builds WHERE org_id = $1 AND state IN ('queued','building')`, [organizationId]);
        if (busy.rowCount) return null;
        const live = (await tx.query<{ snapshot_name: string | null; recipe_revision: string; recipe: CloudV2Recipe; created_by: string | null }>(
          `SELECT c.snapshot_name, c.recipe_revision::text, b.recipe, b.created_by FROM cloud_v2_computers c
           JOIN cloud_v2_computer_builds b ON b.id = c.active_build_id AND b.org_id = c.org_id AND b.state = 'succeeded'
           WHERE c.org_id = $1 AND c.active_build_id = $2 AND c.snapshot_name IS NOT NULL
           FOR UPDATE OF c`, [organizationId, expectedActiveBuildId])).rows[0];
        if (!live?.created_by || live.created_by !== actor.created_by) return null;
        await this.requireAdminInTransaction(tx, organizationId, live.created_by);
        // A runtime refresh keeps the live commits; a daily one moves to the refs' tips.
        const recipe = CloudV2RecipeSchema.parse(reason === "runtime" ? live.recipe : unpinned(live.recipe));
        return this.insertLocked(tx, organizationId, live.created_by, recipe, sources, live,
          { reason, automaticBaseBuildId: expectedActiveBuildId, ...(runtimeSha256 ? { runtimeSha256 } : {}) });
      });
    } catch (error) {
      if (error instanceof HttpError && ([403, 404].includes(error.status) || error.code === "cloud_source_review_required")) return null;
      throw error;
    }
  }

  private async enqueueAutomaticBase(organizationId: string, expectedActiveBuildId: string, reason: "runtime" | "refresh",
    runtimeSha256?: string): Promise<CloudV2Build | null> {
    return withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId);
      await this.requireCloud(tx, organizationId);
      const busy = await tx.query(`SELECT 1 FROM cloud_v2_computer_builds WHERE org_id = $1 AND state IN ('queued','building')`, [organizationId]);
      if (busy.rowCount) return null;
      const live = (await tx.query<{ snapshot_name: string | null; recipe_revision: string }>(
        `SELECT c.snapshot_name, c.recipe_revision::text FROM cloud_v2_computers c
         JOIN cloud_v2_computer_builds b ON b.id = c.active_build_id AND b.org_id = c.org_id AND b.state = 'succeeded'
           AND b.base_only AND (b.automatic OR b.created_by IS NULL)
         WHERE c.org_id = $1 AND c.active_build_id = $2 AND c.snapshot_name IS NOT NULL FOR UPDATE OF c`, [organizationId, expectedActiveBuildId])).rows[0];
      if (!live) return null;
      const id = await this.insertAutomatic(tx, organizationId, { reason, baseSnapshot: live.snapshot_name, ...(runtimeSha256 ? { runtimeSha256 } : {}),
        automaticBaseBuildId: expectedActiveBuildId, revision: Number(live.recipe_revision) });
      return build((await tx.query<Row>(`SELECT ${COLUMNS} FROM cloud_v2_computer_builds WHERE id = $1`, [id])).rows[0]!);
    });
  }

  async retryInterrupted(runtimeSha256: string): Promise<number> {
    const candidates = await withSystemTx(this.pool, tx => tx.query<{ id: string; org_id: string }>(
      `SELECT b.id,b.org_id ${retryableBuilds(sql`$1`, sql`$2`).text} ORDER BY b.finished_at,b.id LIMIT 25`, [runtimeSha256, !!this.options.readyCopies]));
    let queued = 0;
    for (const candidate of candidates.rows) {
      try {
        const retry = await withSystemTx(this.pool, async tx => {
          await this.lockOrganization(tx, candidate.org_id);
          const row = (await tx.query<Row & { source_targets: unknown; retry_attempt: number; automatic_base_build_id: string; recipe_revision: string }>(
            `SELECT b.*,c.recipe_revision::text FROM cloud_v2_computer_builds b JOIN cloud_v2_computers c
              ON c.org_id=b.org_id AND c.active_build_id=b.automatic_base_build_id AND c.recipe_revision=b.automatic_recipe_revision
            WHERE b.id=$1 AND b.state='failed' AND b.error_code='computer_build_interrupted' AND b.reason IN ('runtime','refresh')
              AND b.retry_attempt<3 AND b.runtime_sha256=$2 AND b.cleanup_requested_at IS NULL AND b.base_only = $3
              AND b.finished_at<=clock_timestamp()-CASE WHEN b.retry_attempt=1 THEN interval '1 minute' ELSE interval '5 minutes' END
              AND b.source_policy_version IN (2,3) AND b.source_targets IS NOT NULL AND (b.created_by IS NOT NULL OR b.automatic)
              AND NOT b.builder_create_pending AND (b.builder_sandbox_id IS NULL OR b.builder_deleted_at IS NOT NULL)
              AND (b.snapshot_id IS NULL OR b.snapshot_deleted_at IS NOT NULL) AND b.operation_until IS NULL
              AND NOT EXISTS(SELECT 1 FROM cloud_v2_computer_builds newer WHERE newer.org_id=b.org_id AND newer.version>b.version)
              AND NOT EXISTS(SELECT 1 FROM cloud_v2_computer_builds child WHERE child.retry_of=b.id)
            FOR UPDATE OF b,c`, [candidate.id, runtimeSha256, !!this.options.readyCopies])).rows[0];
          if (!row?.runtime_sha256) return false;
          if (row.automatic) {
            if (!this.options.readyCopies) return false;
            await this.requireCloud(tx, row.org_id);
            await this.insertAutomatic(tx, row.org_id, { reason: row.reason, baseSnapshot: row.base_snapshot, runtimeSha256: row.runtime_sha256,
              automaticBaseBuildId: row.automatic_base_build_id, revision: Number(row.recipe_revision), retryOf: row.id, retryAttempt: row.retry_attempt + 1 });
            return true;
          }
          if (!row.created_by) return false;
          await this.requireAdminInTransaction(tx, row.org_id, row.created_by);
          const recipe = CloudV2RecipeSchema.safeParse(row.recipe);
          if (!recipe.success) return false;
          const sources = readComputerSourceTargets(recipe.data.repositories, row.source_targets);
          await this.insertLocked(tx, row.org_id, row.created_by, recipe.data, sources,
            { snapshot_name: row.base_snapshot, recipe_revision: row.recipe_revision },
            { reason: row.reason, runtimeSha256: row.runtime_sha256, automaticBaseBuildId: row.automatic_base_build_id,
              retryOf: row.id, retryAttempt: row.retry_attempt + 1 });
          return true;
        });
        if (retry) queued++;
      } catch (error) {
        if (!(error instanceof HttpError && ([403, 404].includes(error.status) || error.code === "cloud_source_review_required"))) throw error;
      }
    }
    return queued;
  }

  /** Defers the daily refresh check: a day when nothing moved, an hour when
   * GitHub could not answer, so unreadable organizations rotate too. */
  async deferRefresh(organizationId: string, activeBuildId: string, outcome: "unchanged" | "unknown"): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computers SET refresh_next_at = clock_timestamp() + CASE WHEN $3 = 'unchanged' THEN interval '24 hours' ELSE interval '1 hour' END
       WHERE org_id = $1 AND active_build_id = $2`, [organizationId, activeBuildId, outcome]));
  }

  /** Live snapshots due a refresh by themselves, oldest first. Eligibility is
   * decided before the limit, so computers with nothing due never crowd out
   * one that is; a deferred computer waits until its next check. A build from
   * before builds recorded their runtime counts as having another runtime. */
  async refreshCandidates(runtimeSha256: string, limit = 25): Promise<CloudV2RefreshCandidate[]> {
    const defer = this.options.weeklyRefresh ? sql`AND NOT (b.install_script IS NOT DISTINCT FROM c.install_script
      AND ${reusableBaseRuntime(sql`b.runtime_sha256`, sql`b.finished_at`, sql`statement_timestamp()`)})` : sql``;
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ org_id: string; active_build_id: string; created_by: string | null; recipe: CloudV2Recipe; base_only: boolean; runtime_stale: boolean; refresh_due: boolean }>(
      `SELECT * FROM (SELECT c.org_id, c.active_build_id, b.created_by, b.recipe, b.base_only, b.finished_at, c.refresh_next_at,
         (NOT b.base_shared AND ((b.runtime_sha256 IS DISTINCT FROM $1 ${defer.text}) OR (b.source_policy_version <> 3 AND NOT b.base_only))
           AND ${runtimeRefreshAllowed(sql`$1`).text}) AS runtime_stale,
         (b.finished_at < clock_timestamp() - interval '24 hours' AND NOT b.base_only
           AND (b.recipe->>'rebuiltFrom') IS NULL
           AND coalesce(c.refresh_next_at, '-infinity') <= clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM cloud_v2_computer_builds r WHERE r.org_id = c.org_id AND r.created_at > clock_timestamp() - interval '24 hours')
           AND EXISTS (SELECT 1 FROM cloud_v2_workspaces w WHERE w.org_id = c.org_id AND w.state <> 'deleted'
             AND coalesce(w.active_at, w.created_at) > clock_timestamp() - interval '7 days')) AS refresh_due
       FROM cloud_v2_computers c
       JOIN cloud_v2_computer_builds b ON b.id = c.active_build_id AND b.org_id = c.org_id AND b.state = 'succeeded'
       JOIN organizations o ON o.id = c.org_id AND o.deleted_at IS NULL AND o.lifecycle_status = 'active'
         AND cloud_organization_enabled(o)
       WHERE c.snapshot_name IS NOT NULL AND (b.created_by IS NOT NULL OR b.base_only) AND b.source_targets IS NOT NULL AND b.source_policy_version IN (2,3)
         -- With ready copies on only a base is refreshed: a live build that installs repositories is replaced by the
         -- organization's base (ensureBase), and refreshing it would queue a full build that holds the base back. Off,
         -- only such builds are: refreshing a base would queue a build with no repository.
         AND b.base_only = $3
         AND NOT EXISTS (SELECT 1 FROM cloud_v2_computer_builds q WHERE q.org_id = c.org_id AND q.state IN ('queued','building'))
         AND ${refreshIntentCurrent(sql`$1`).text}
       ) due WHERE runtime_stale OR refresh_due
       ORDER BY runtime_stale DESC, coalesce(refresh_next_at, finished_at) NULLS FIRST, org_id LIMIT $2`, [runtimeSha256, limit, this.options.readyCopies === true]));
    return rows.map(row => ({ organizationId: row.org_id, activeBuildId: row.active_build_id, createdBy: row.created_by, recipe: row.recipe,
      baseOnly: row.base_only, runtimeStale: row.runtime_stale, refreshDue: row.refresh_due }));
  }

  /** The recipe of the build whose snapshot this build started from. */
  async baseRecipe(buildId: string): Promise<CloudV2Recipe | null> {
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ recipe: CloudV2Recipe }>(
      `SELECT base.recipe FROM cloud_v2_computer_builds b
       JOIN cloud_v2_computer_builds base ON base.org_id = b.org_id AND base.snapshot_id = b.base_snapshot
       WHERE b.id = $1 LIMIT 1`, [buildId]));
    return rows[0]?.recipe ?? null;
  }

  /** 2: the image is captured before any repository; 3: after every
   * repository is cloned and set up. Queued work keeps the policy it was
   * created with, so a rolling deploy never relabels an image. */
  async sourcePolicy(buildId: string): Promise<2 | 3> {
    const row = (await withSystemTx(this.pool, tx => tx.query<{ version: number }>(
      "SELECT source_policy_version AS version FROM cloud_v2_computer_builds WHERE id=$1", [buildId]))).rows[0];
    return row?.version === 3 ? 3 : 2;
  }

  async setRuntime(buildId: string, runtimeSha256: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computer_builds SET runtime_sha256 = $2 WHERE id = $1`, [buildId, runtimeSha256]));
  }

  private inventoryStatus?: string;

  /** One complete inventory per pass, never a provider call under a row lock.
   * On a refused create only consider that name. A shared or historical image,
   * a different channel and a legacy image holding repositories are out of scope. */
  async checkPrivateBases(compute: Pick<CloudV2Compute, "listNamedSnapshots">,
    options: { channel: string; owner?: CloudV2ResourceOwner | undefined; warn(line: string): void; info?(line: string): void }, only?: string): Promise<void> {
    if (!this.options.readyCopies || !compute.listNamedSnapshots) return;
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{
      id: string; org_id: string; version: number; snapshot_id: string; seen: boolean; requested_at: Date;
    }>(`SELECT b.id,b.org_id,b.version,b.snapshot_id,b.private_missing_since IS NOT NULL AS seen,statement_timestamp() AS requested_at
        FROM cloud_v2_computers c JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id
        JOIN organizations o ON o.id=c.org_id AND o.deleted_at IS NULL AND o.lifecycle_status='active'
        WHERE b.state='succeeded' AND b.base_only AND NOT b.base_shared AND b.snapshot_id=c.snapshot_name
          AND ($1::text IS NULL OR b.snapshot_id=$1)`, [only ?? null]));
    const live = rows.filter(b => b.snapshot_id === cloudV2SnapshotName(options.channel, b.org_id, b.version, options.owner));
    if (!live.length) return;
    const list = await compute.listNamedSnapshots(3000).catch(() => null);
    const names = new Set(list?.snapshots.map(s => s.name));
    const status = !list ? "unavailable" : !names.size ? "empty"
      : list.partial || names.size !== list.snapshots.length || names.has("") ? "partial"
      : list.allowance?.used !== names.size ? "counts" : "usable";
    if (status !== this.inventoryStatus) {
      this.inventoryStatus = status;
      options.info?.(`[cloud-v2] private base list ${status === "usable" ? status : "unusable reason=" + status}`);
    }
    if (status !== "usable") return;
    for (const b of live) {
      if (names.has(b.snapshot_id)) {
        if (b.seen) await withSystemTx(this.pool, tx => tx.query(
          `UPDATE cloud_v2_computer_builds SET private_missing_since=NULL,private_missing_reported_at=NULL
           WHERE id=$1 AND snapshot_id=$2 AND private_missing_since <= $3`, [b.id, b.snapshot_id, b.requested_at]));
        continue;
      }
      const report = await this.observeLoss(b.id, b.org_id, b.snapshot_id, b.requested_at);
      if (report) options.warn(`[cloud-v2] confirmed missing private base build=${b.id.slice(0, 8)}`);
    }
  }

  private async observeLoss(buildId: string, organizationId: string, snapshotName: string,
    requestedAt: Date): Promise<boolean> {
    return withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId);
      // Two servers looking together count once. The second request must
      // start at least a minute after the first answer was recorded.
      const { rows: [current] } = await tx.query<{ first: boolean; spaced: boolean; reported: boolean }>(
        `SELECT b.private_missing_since IS NULL AS first, b.private_missing_since <= $4::timestamptz - interval '1 minute' AS spaced,
           b.private_missing_reported_at IS NOT NULL AS reported
         FROM cloud_v2_computers c JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id
         WHERE c.org_id=$1 AND c.active_build_id=$2 AND c.snapshot_name=$3 AND b.snapshot_id=$3
           AND b.base_only AND NOT b.base_shared AND b.state='succeeded' FOR UPDATE OF c,b`,
        [organizationId, buildId, snapshotName, requestedAt]);
      if (!current) return false;
      if (current.first) {
        await tx.query("UPDATE cloud_v2_computer_builds SET private_missing_since=clock_timestamp() WHERE id=$1", [buildId]);
        return false;
      }
      if (!current.spaced) return false;
      if (!current.reported) await tx.query("UPDATE cloud_v2_computer_builds SET private_missing_reported_at=clock_timestamp() WHERE id=$1", [buildId]);
      if (this.options.repairMissingBases) await this.replacement(tx, organizationId, buildId);
      return !current.reported;
    });
  }

  /** Under the organization lock. Leave the old build live for forks until a
   * normal runtime renewal takes over. It changes nothing a ready copy holds. */
  private async replacement(tx: Tx, organizationId: string, expected: string): Promise<string | null> {
    const live = (await tx.query<{ id: string; lost: boolean; revision: string; allowed: boolean }>(
      `SELECT b.id, b.private_missing_reported_at IS NOT NULL AS lost, c.recipe_revision::text AS revision,
         (${runtimeRefreshAllowed(sql`$2`).text} AND ${refreshIntentCurrent(sql`$2`).text}) AS allowed
       FROM cloud_v2_computers c JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id
       JOIN organizations o ON o.id=c.org_id AND cloud_organization_enabled(o)
       WHERE c.org_id=$1 AND b.base_only AND b.state='succeeded' AND b.snapshot_id=c.snapshot_name FOR UPDATE OF c,b`,
      [organizationId, this.options.runtimeSha256])).rows[0];
    if (!live) return null;
    if (live.id !== expected || !live.lost) return live.id;
    const busy = (await tx.query<{ id: string; base_only: boolean }>(
      "SELECT id,base_only FROM cloud_v2_computer_builds WHERE org_id=$1 AND state IN ('queued','building') LIMIT 1", [organizationId])).rows[0];
    if (busy) return busy.base_only ? busy.id : null;
    if (!live.allowed || !this.options.runtimeSha256) return null;
    return this.insertAutomatic(tx, organizationId, { reason: "runtime", baseSnapshot: null, runtimeSha256: this.options.runtimeSha256,
      automaticBaseBuildId: live.id, revision: Number(live.revision), reinstallFrom: live.id });
  }

  /** Only a direct create needs the image. Bind it to the pending replacement,
   * or to the new base if activation won the race. This gives it the ordinary
   * waiting workspace priority and starts its boot clock when the wait ends. */
  async waitForReplacement(id: string, organizationId: string, buildId: string): Promise<boolean> {
    if (!this.options.repairMissingBases) return false;
    return withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId);
      const next = await this.replacement(tx, organizationId, buildId);
      if (!next) return false;
      if (next !== buildId) await tx.query(
        `UPDATE cloud_v2_workspaces SET computer_build_id=$4, waiting_for_base_at=clock_timestamp(), updated_at=clock_timestamp()
         WHERE id=$1 AND org_id=$2 AND computer_build_id=$3 AND state='creating' AND boat_sandbox_id IS NULL`,
        [id, organizationId, buildId, next]);
      return true;
    });
  }

  /** Boat no longer has the snapshot this build started from. Nothing was
   * created; the organization has no live snapshot, so the next build is clean. */
  async baseMissing(buildId: string, organizationId: string, snapshotName: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await tx.query(`UPDATE cloud_v2_computer_builds SET builder_create_pending = false, operation_until = NULL WHERE id = $1`, [buildId]);
      // "As live" would become empty once the live pointer is gone: keep the
      // configured repositories by writing them out first, same revision.
      const computer = (await tx.query<{ recipe: unknown; active_build_id: string | null }>(
        `SELECT recipe, active_build_id FROM cloud_v2_computers WHERE org_id = $1 AND snapshot_name = $2 FOR UPDATE`, [organizationId, snapshotName])).rows[0];
      if (computer && computer.recipe === null && computer.active_build_id) {
        const live = await this.configured(tx, organizationId, null, computer.active_build_id);
        await tx.query(`UPDATE cloud_v2_computers SET recipe = $2, recipe_source_targets=(
          SELECT CASE WHEN source_policy_version IN (2,3) THEN source_targets END FROM cloud_v2_computer_builds WHERE org_id=$1 AND id=$3)
          WHERE org_id = $1`, [organizationId, JSON.stringify({ repositories: live }), computer.active_build_id]);
      }
      await tx.query(`UPDATE cloud_v2_computers SET active_build_id = NULL, snapshot_name = NULL, updated_at = clock_timestamp()
        WHERE org_id = $1 AND snapshot_name = $2`, [organizationId, snapshotName]);
      await tx.query(`UPDATE cloud_v2_computer_builds SET snapshot_id = NULL, snapshot_deleted_at = clock_timestamp()
        WHERE org_id = $1 AND snapshot_id = $2`, [organizationId, snapshotName]);
    });
  }

  private async sourceBuild(organizationId: string, buildId: string): Promise<{ recipe: CloudV2Recipe; sources: CloudSourceTarget[] }> {
    const row = (await withSystemTx(this.pool, tx => tx.query<{ source_policy_version: number; recipe: unknown; source_targets: unknown }>(
      `SELECT source_policy_version,recipe,source_targets FROM cloud_v2_computer_builds WHERE org_id=$1 AND id=$2`, [organizationId, buildId]))).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Cloud Computer build not found");
    const recipe = CloudV2RecipeSchema.safeParse(row.recipe);
    if (!recipe.success || row.source_policy_version < 2) throw computerSourceReviewRequired();
    return { recipe: recipe.data, sources: readComputerSourceTargets(recipe.data.repositories, row.source_targets) };
  }

  async buildSourceTargets(organizationId: string, buildId: string): Promise<CloudSourceTarget[]> {
    return (await this.sourceBuild(organizationId, buildId)).sources;
  }

  /** Internal creation/hydration guard. Paths select the recorded recipe, then
   * the immutable ID selects the remote; a reused name cannot replace it. */
  async resolveBuildRepository(organizationId: string, userId: string, buildId: string, repository: string,
    options?: { fresh?: boolean }): Promise<CloudSourceTarget> {
    const sources = await this.buildSourceTargets(organizationId, buildId);
    const target = sources.find(source => source.repository.toLowerCase() === repository.toLowerCase());
    if (!target) throw computerSourceReviewRequired();
    return this.resolveSource(organizationId, userId, target, options?.fresh ? this.resolveRepository : this.resolveBuildIdentity);
  }

  /** Integration seam for a workspace ledger that already knows the ID. The
   * pinned commit, branch and setup always come from that ID's original entry. */
  async recipeForRepositoryId(organizationId: string, buildId: string, repositoryId: string): Promise<RecipeEntry> {
    const { recipe, sources } = await this.sourceBuild(organizationId, buildId);
    const index = sources.findIndex(source => source.repositoryId === repositoryId);
    if (index < 0) throw computerSourceReviewRequired();
    return recipe.repositories[index]!;
  }

  /** Setup output can contain any admitted source, even on partial failure.
   * Legacy logs remain stored, but names alone cannot authorize their release. */
  async logRepositories(organizationId: string, buildId: string): Promise<CloudSourceTarget[]> {
    return this.buildSourceTargets(organizationId, buildId);
  }

  async log(organizationId: string, buildId: string): Promise<string> {
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ log: string }>(
      `SELECT log FROM cloud_v2_computer_builds WHERE id = $1 AND org_id = $2`, [buildId, organizationId]));
    if (!rows[0]) throw new HttpError(404, "not_found", "Cloud Computer build not found");
    return rows[0].log;
  }

  /** Whether cleanup, an interrupted-build retry, a cancellation or a claim has anything to do: the sweep probe's
   * expression, from the same sources. A claim's shared-base hold and its claim gate only ever withhold a build. */
  due(runtimeSha256: string): SqlFragment {
    const budget = this.options.automaticBaseBudget ?? CLOUD_V2_AUTOMATIC_BASE_BUDGET;
    const builds = (predicate: SqlFragment) => sql`FROM cloud_v2_computer_builds b WHERE ${predicate}`;
    return anyRow([STALLED_BUILDS, CLEANUP_BUILDS,
      retryableBuilds(SqlFragment.text(runtimeSha256, SHA256), SqlFragment.boolean(!!this.options.readyCopies)),
      builds(UNAUTHORIZED_BUILD), builds(SUPERSEDED_RETRY),
      ...(this.options.readyCopies ? [sql`FROM cloud_v2_computer_builds WHERE ${SUPERSEDED_REFRESH}`] : []),
      queuedBuilds(SqlFragment.boolean(false), budgetCount(budget.perHour), budgetCount(budget.perDay))]);
  }

  /** Whether the base sweep (sweepBases) has anything to do: a legacy build to release or an organization to give a base.
   * The sweep probe's expression, from the same sources; with ready copies off the sweep does nothing. */
  basesDue(): SqlFragment {
    if (!this.options.readyCopies) return sql`false`;
    return anyRow([sql`FROM cloud_v2_computers c WHERE ${LEGACY_RELEASABLE}`, baseSweepCandidates()]);
  }

  /** `holdShared`: the shared base for the pinned runtime is being built, so an automatic base with no install script
   * (which will be that shared base, at no machine) waits for it, for at most 30 minutes from its queueing; after that,
   * or once the shared build has failed, it is claimed and builds the organization's own. A create bound to it waits
   * through the ordinary waiting path meanwhile (waiting_for_base_at), and is never re-bound. */
  async claim(runtimeSha256?: string, options: { holdShared?: boolean; sharedReady?: boolean; freeStarts?: CloudV2Compute["freeStarts"] } = {}): Promise<CloudV2Build | null> {
    const budget = this.options.automaticBaseBudget ?? CLOUD_V2_AUTOMATIC_BASE_BUDGET;
    // Old claimers lock build rows before the drain; cancellation must precede it.
    await withSystemTx(this.pool, async tx => {
      await this.cancelUnauthorizedBuilds(tx);
      await this.cancelSupersededRetries(tx);
      // With ready copies on, a refresh of a build that installs repositories, queued by a server that still had them off
      // (a deploy's outgoing instance), is never built: the organization's base replaces that build (ensureBase).
      if (this.options.readyCopies) await tx.query(`UPDATE cloud_v2_computer_builds SET state='cancelled', error_code='computer_refresh_superseded',
        finished_at=clock_timestamp() WHERE ${SUPERSEDED_REFRESH.text}`);
    });
    // A claim and a return both wake every lifecycle. Leave deferred work
    // untouched and release the drain lock before asking for a price.
    const foreground = sql`((NOT b.automatic AND b.reason NOT IN ('runtime','refresh')) OR ${AUTOMATIC_WAITED_ON_SQL}
      OR (${SqlFragment.boolean(!!options.sharedReady)} AND b.base_only AND b.install_script IS NULL))`;
    const take = async (onlyForeground: boolean): Promise<CloudV2Build | null> => {
      const row = await withSystemTx(this.pool, async tx => {
        if (!await buildClaimAllowed(tx)) return null;
        const filter = onlyForeground ? sql`AND ${foreground}` : sql``;
        const claimed = (await tx.query<Row>(
          `UPDATE cloud_v2_computer_builds SET state = 'building', started_at = clock_timestamp(), heartbeat_at = clock_timestamp(),
             runtime_sha256=coalesce(runtime_sha256,$1)
           WHERE id = (SELECT b.id ${queuedBuilds(sql`$4`, sql`$2`, sql`$3`).text} ${filter.text}
             ORDER BY (b.automatic AND NOT ${AUTOMATIC_WAITED_ON}), b.created_at LIMIT 1 FOR UPDATE OF b SKIP LOCKED)
           RETURNING ${COLUMNS}`, [runtimeSha256 ?? null, budget.perHour, budget.perDay, options.holdShared === true])).rows[0];
        if (claimed || !onlyForeground) return claimed;
        const due = queuedBuilds(sql`$3`, sql`$1`, sql`$2`);
        return (await tx.query(`SELECT 1 ${due.text} LIMIT 1`, [budget.perHour, budget.perDay, options.holdShared === true])).rowCount
          ? "price" as const : null;
      });
      if (row === "price") return await options.freeStarts!.allow() ? take(false) : null;
      return row ? build(row) : null;
    };
    return take(!!options.freeStarts);
  }

  async returnUnstarted(buildId: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_computer_builds SET state='queued',started_at=NULL,heartbeat_at=NULL
      WHERE id=$1 AND state='building' AND cleanup_requested_at IS NULL AND NOT builder_create_pending
        AND builder_sandbox_id IS NULL AND snapshot_id IS NULL AND operation_until IS NULL`, [buildId]));
  }

  async heartbeat(buildId: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computer_builds SET heartbeat_at = clock_timestamp() WHERE id = $1 AND state = 'building'`, [buildId]));
  }

  /** Fails builds whose server stopped beating and returns their builders. */
  async failInterrupted(): Promise<string[]> {
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ id: string }>(`SELECT id ${STALLED_BUILDS.text} ORDER BY started_at LIMIT 50`));
    const builders: string[] = [];
    for (const row of rows) await this.withBuildLock(row.id, async assertHeld => {
      await withSystemTx(this.pool, async tx => {
        assertHeld();
        const result = await tx.query<{ builder_sandbox_id: string | null }>(`UPDATE cloud_v2_computer_builds
          SET state='failed',error_code='computer_build_interrupted',finished_at=clock_timestamp(),
            log=right(log || E'\\n[zeros] build interrupted; start it again\\n', ${MAX_LOG_BYTES})
          WHERE id=$1 AND state='building' AND coalesce(heartbeat_at,started_at)<clock_timestamp()-interval '${INTERRUPTED_AFTER}'
          RETURNING builder_sandbox_id`, [row.id]);
        assertHeld();
        if (result.rows[0]?.builder_sandbox_id) builders.push(result.rows[0].builder_sandbox_id);
      });
    });
    return builders;
  }

  async append(buildId: string, text: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computer_builds SET log = right(log || $2, $3) WHERE id = $1`, [buildId, text, MAX_LOG_BYTES]));
  }

  async update(buildId: string, patch: { builderSandboxId?: string; recipe?: CloudV2Recipe }): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computer_builds SET builder_sandbox_id = coalesce($2, builder_sandbox_id), recipe = coalesce($3::jsonb, recipe),
       builder_create_pending=CASE WHEN $2::text IS NOT NULL THEN false ELSE builder_create_pending END,
       operation_until=CASE WHEN $2::text IS NOT NULL THEN NULL ELSE operation_until END WHERE id = $1`,
      [buildId, patch.builderSandboxId ?? null, patch.recipe ? JSON.stringify(patch.recipe) : null]));
  }

  async fail(buildId: string, code: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computer_builds SET state = 'failed', error_code = $2, finished_at = clock_timestamp() WHERE id = $1 AND state = 'building'`,
      [buildId, code.slice(0, 64)]));
  }

  /** What a build installs on its base, and whether that base is all it makes. */
  async buildBase(buildId: string): Promise<{ baseOnly: boolean; installScript: string | null }> {
    const row = (await withSystemTx(this.pool, tx => tx.query<{ base_only: boolean; install_script: string | null }>(
      "SELECT base_only, install_script FROM cloud_v2_computer_builds WHERE id=$1", [buildId]))).rows[0];
    return { baseOnly: row?.base_only ?? false, installScript: row?.install_script ?? null };
  }

  /** The build's organization, locked for its activation: as its creator, who must still be an admin, or for an
   * automatic base, while the organization still has cloud. */
  private async lockForActivation(tx: Tx, buildId: string): Promise<{ org_id: string; base_only: boolean }> {
    const actor = (await tx.query<{ org_id: string; created_by: string | null; automatic: boolean; base_only: boolean }>(
      "SELECT org_id, created_by, automatic, base_only FROM cloud_v2_computer_builds WHERE id=$1", [buildId])).rows[0];
    if (actor?.automatic) {
      await this.lockOrganization(tx, actor.org_id);
      await this.requireCloud(tx, actor.org_id);
      return actor;
    }
    if (!actor?.created_by) throw new HttpError(403, "forbidden", "Build creator is unavailable");
    await this.lockOrganization(tx, actor.org_id, actor.created_by);
    return actor;
  }

  private async requireCloud(tx: Tx, organizationId: string): Promise<void> {
    const enabled = (await tx.query<{ enabled: boolean }>("SELECT cloud_organization_enabled(o) AS enabled FROM organizations o WHERE o.id=$1",
      [organizationId])).rows[0]?.enabled;
    if (!enabled) throw new HttpError(403, "forbidden", "Cloud is not enabled for this organization");
  }

  /** Organizations without an install script share Zeros's base: no machine
   * is made, and no cleanup ever deletes that snapshot. */
  async activateShared(buildId: string, snapshotName: string, runtimeSha256: string): Promise<void> {
    // The shared name is every such organization's; each stores its own reference.
    const reference = cloudV2SharedSnapshotReference(snapshotName, buildId);
    await withSystemTx(this.pool, async tx => {
      const actor = await this.lockForActivation(tx, buildId);
      await this.cancelSupersededRetries(tx, buildId);
      await this.recordBaseLive(tx, actor.org_id);
      const { rows } = await tx.query<{ org_id: string }>(
        `UPDATE cloud_v2_computer_builds SET state='succeeded', snapshot_id=$2, base_shared=true, runtime_sha256=$3,
           finished_at=clock_timestamp()
         WHERE id=$1 AND state='building' AND base_only AND cleanup_requested_at IS NULL AND source_targets IS NOT NULL
           AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=org_id AND o.deleted_at IS NULL)
         RETURNING org_id`, [buildId, reference, runtimeSha256]);
      if (!rows[0]) throw new Error("build is not running");
      await tx.query(
        `INSERT INTO cloud_v2_computers (org_id, active_build_id, snapshot_name) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET active_build_id = EXCLUDED.active_build_id, snapshot_name = EXCLUDED.snapshot_name,
           updated_at = clock_timestamp()`, [rows[0].org_id, buildId, reference]);
    });
  }

  /** Zeros's shared base is gone at Boat: an organization whose live base is
   * that snapshot has no live base, so creates say to build instead of failing at Boat. */
  async sharedBaseMissing(organizationId: string, snapshotName: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await this.lockOrganization(tx, organizationId);
      await tx.query(`UPDATE cloud_v2_computers c SET active_build_id=NULL, snapshot_name=NULL, updated_at=clock_timestamp()
        FROM cloud_v2_computer_builds b WHERE c.org_id=$1 AND b.id=c.active_build_id AND b.org_id=c.org_id AND b.base_shared
          AND position('@' in c.snapshot_name) > 0 AND split_part(c.snapshot_name, '@', 1)=$2`, [organizationId, snapshotName]);
    });
  }

  /** Makes the build live and returns the snapshot it replaced. */
  async activate(buildId: string, snapshotName: string): Promise<{ previousSnapshot: string | null }> {
    return withSystemTx(this.pool, async tx => {
      const actor = await this.lockForActivation(tx, buildId);
      await this.cancelSupersededRetries(tx, buildId);
      // A base keeps the build it replaces as the legacy build; a build that installs repositories serves creates itself.
      if (actor.base_only) await this.recordBaseLive(tx, actor.org_id);
      else await tx.query("UPDATE cloud_v2_computers SET legacy_build_id = NULL WHERE org_id = $1 AND legacy_build_id IS NOT NULL", [actor.org_id]);
      const { rows } = await tx.query<{ org_id: string }>(
        `UPDATE cloud_v2_computer_builds SET state = 'succeeded', snapshot_id = $2, finished_at = clock_timestamp()
         WHERE id = $1 AND state = 'building' AND cleanup_requested_at IS NULL AND source_targets IS NOT NULL AND source_policy_version IN (2,3)
           AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=org_id AND o.deleted_at IS NULL)
         RETURNING org_id`, [buildId, snapshotName]);
      if (!rows[0]) throw new Error("build is not running");
      const previous = (await tx.query<{ snapshot_name: string | null }>(
        `SELECT snapshot_name FROM cloud_v2_computers WHERE org_id = $1 FOR UPDATE`, [rows[0].org_id])).rows[0];
      await tx.query(
        `INSERT INTO cloud_v2_computers (org_id, active_build_id, snapshot_name) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET active_build_id = EXCLUDED.active_build_id, snapshot_name = EXCLUDED.snapshot_name,
           updated_at = clock_timestamp()`, [rows[0].org_id, buildId, snapshotName]);
      // The old snapshot identity stays until the provider confirms deletion.
      return { previousSnapshot: previous?.snapshot_name ?? null };
    });
  }

  /** One provider operation owner per build. Session locks do not hold a long
   * transaction or block the deletion request; cleanup tries again next tick.
   * This connection issues advisory SQL only. Every table access during work
   * uses its own withSystemTx connection and RLS context. */
  async withBuildLock(id: string, work: (assertHeld: () => void) => Promise<void>): Promise<void> {
    const client = await this.lockPool.connect();
    let lost = false, held = false;
    const onLost = () => { lost = true; };
    client.on("error", onLost); client.on("end", onLost);
    try {
      held = (await client.query<{ held: boolean }>("/* lock_purpose='cloud-v2-computer-build' */ SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held", [`cloud-v2-build:${id}`])).rows[0]!.held;
      if (held) await work(() => { if (lost) throw new Error("Computer resource lock was lost"); });
    } finally {
      if (held && !lost) await client.query("/* lock_purpose='cloud-v2-computer-build' */ SELECT pg_advisory_unlock(hashtextextended($1,0))", [`cloud-v2-build:${id}`]).catch(() => { lost = true; });
      client.off("error", onLost); client.off("end", onLost); client.release(lost);
    }
  }

  async resources(id: string): Promise<Resources | null> {
    // A workspace created, or being restored from its checkpoint, while this
    // build was live may not have its VM yet; it creates that VM from this
    // snapshot. New pins need an active build.
    const { rows } = await withSystemTx(this.pool, tx => tx.query<Resources>(`SELECT b.*,
      EXISTS (SELECT 1 FROM cloud_v2_computers c WHERE c.active_build_id=b.id) AS active,
      EXISTS (SELECT 1 FROM cloud_v2_computers c WHERE c.legacy_build_id=b.id) AS legacy,
      ${pinnedBuild(sql`b.id`, sql`b.org_id`).text} AS pinned
      FROM cloud_v2_computer_builds b WHERE b.id=$1`, [id]));
    return rows[0] ?? null;
  }

  async cleanupCandidates(): Promise<string[]> {
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ id: string }>(`SELECT b.id ${CLEANUP_BUILDS.text} ORDER BY b.created_at LIMIT 50`));
    return rows.map(row => row.id);
  }

  async running(id: string): Promise<boolean> {
    const { rowCount } = await withSystemTx(this.pool, async tx => {
      await this.cancelUnauthorizedBuilds(tx, id);
      await this.cancelSupersededRetries(tx, id);
      return tx.query(`SELECT 1 FROM cloud_v2_computer_builds b
      JOIN organizations o ON o.id=b.org_id WHERE b.id=$1 AND b.state='building'
      AND b.cleanup_requested_at IS NULL AND o.deleted_at IS NULL`, [id]);
    });
    return !!rowCount;
  }

  private async cancelUnauthorizedBuilds(tx: Tx, id?: string): Promise<void> {
    await tx.query(`UPDATE cloud_v2_computer_builds b SET state='cancelled',
      error_code=CASE WHEN b.automatic THEN 'computer_cloud_unavailable' ELSE 'computer_admin_access_lost' END,finished_at=clock_timestamp()
      WHERE ($1::uuid IS NULL OR b.id=$1) AND ${UNAUTHORIZED_BUILD.text}`, [id ?? null]);
  }

  private async cancelSupersededRetries(tx: Tx, id?: string): Promise<void> {
    await tx.query(`UPDATE cloud_v2_computer_builds b SET state='cancelled',error_code='computer_refresh_superseded',finished_at=clock_timestamp()
      WHERE ($1::uuid IS NULL OR b.id=$1) AND ${SUPERSEDED_RETRY.text}`, [id ?? null]);
  }

  /** Persist intent BEFORE a provider call. After a lost connection, cleanup
   * waits past its maximum request duration before resolving that intent. */
  async prepareResource(id: string, snapshotName?: string): Promise<boolean> {
    const { rowCount } = await withSystemTx(this.pool, async tx => {
      await this.cancelSupersededRetries(tx, id);
      return tx.query(`UPDATE cloud_v2_computer_builds b SET
      builder_create_pending=CASE WHEN $2::text IS NULL THEN true ELSE builder_create_pending END,
      snapshot_id=coalesce($2,snapshot_id),
      operation_until=clock_timestamp()+CASE WHEN $2::text IS NULL THEN interval '5 minutes' ELSE interval '35 minutes' END
      WHERE id=$1 AND state='building' AND cleanup_requested_at IS NULL
        AND ${CURRENT_RETRY_INTENT}
        AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=b.org_id AND o.deleted_at IS NULL)`, [id, snapshotName ?? null]);
    });
    return !!rowCount;
  }

  async snapshotSettled(id: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query("UPDATE cloud_v2_computer_builds SET operation_until=NULL WHERE id=$1", [id]));
  }

  async retryCreate(id: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_computer_builds
      SET operation_until=clock_timestamp()+interval '5 minutes' WHERE id=$1 AND builder_create_pending`, [id]));
  }

  /** A create that Boat refused outright left nothing to delete. */
  async createRefused(id: string): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_computer_builds SET builder_create_pending = false, operation_until = NULL WHERE id = $1`, [id]));
  }

  async confirmDeleted(id: string, kind: "builder" | "snapshot"): Promise<void> {
    await withSystemTx(this.pool, tx => tx.query(kind === "builder"
      ? "UPDATE cloud_v2_computer_builds SET builder_deleted_at=clock_timestamp(),builder_create_pending=false WHERE id=$1"
      : "UPDATE cloud_v2_computer_builds SET snapshot_deleted_at=clock_timestamp(),snapshot_id=NULL,operation_until=NULL WHERE id=$1", [id]));
  }
}

/** POSIX single-quote quoting: the shell never expands anything inside. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** A non-interactive login bash script, like Conductor's setup. Boat runs
 * commands as the stock image's user, the same user the worker runs as. */
export function asZeros(lines: readonly string[]): string {
  return `bash -lc ${shellQuote(lines.join("\n"))}`;
}

export type InstallBaseHooks = {
  log(text: string): Promise<void>;
  assertHeld(): void;
  /** Computer builds record the runtime they installed (CloudV2Computers.setRuntime). */
  runtimeInstalled?(sha256: string): Promise<void>;
  /** Where the wait for the real home folder is told (homeOnRealDisk), and what it calls this build. */
  home?: { build: string; logger?: Pick<Console, "warn"> & Partial<Pick<Console, "info">> };
  /** Asked before the install script runs: false means the build was cancelled meanwhile. */
  running?(): Promise<boolean>;
};

/**
 * The one definition of what a base installs on Boat's stock image: the worker runtime (bounded at 300 s, a failure
 * fails the build), Git LFS (300 s, a failure is tolerated: the worker then tells LFS repositories how to fetch their
 * files) and, for an organization's own base, its install script. Returns false when the build stopped before the script.
 */
export async function installBase(compute: CloudV2Compute, sandboxId: string,
  input: { runtime: { sha256: string; url: string }; publicKeys?: readonly string[]; workerWatchdog?: boolean; designPreview?: boolean; installScript?: string | null },
  hooks: InstallBaseHooks): Promise<boolean> {
  const { sha256, url } = input.runtime;
  const installed = await compute.exec(sandboxId, installRuntimeCommand({ sha256, url, ...(input.publicKeys ? { publicKeys: input.publicKeys } : {}) },
    { watchdog: input.workerWatchdog === true }), 300);
  if (installed.exitCode !== 0 || installed.timedOut) throw Object.assign(new Error("runtime install failed"), { code: "worker_runtime_install_failed" });
  await hooks.runtimeInstalled?.(sha256);
  await hooks.log(`[zeros] runtime ${sha256.slice(0, 12)} installed\n`);
  const lfs = await compute.exec(sandboxId, GIT_LFS_INSTALL_COMMAND, 300);
  await hooks.log(lfs.exitCode === 0 && !lfs.timedOut ? "[zeros] git-lfs installed\n"
    : "[zeros] git-lfs could not be installed; Git LFS files stay placeholders until a later build adds it\n");
  if (input.designPreview) {
    hooks.assertHeld();
    const browser = await compute.exec(sandboxId, DESIGN_BROWSER_INSTALL_COMMAND, 300).catch(() => undefined);
    await hooks.log(browser?.exitCode === 0 && !browser.timedOut ? "[zeros] Design browser ready\n"
      : "[zeros] Design preview unavailable on this image. Check Chromium and sandbox support.\n");
  }
  if (input.installScript) {
    hooks.assertHeld();
    await homeOnRealDisk(compute, sandboxId, hooks.home?.build ?? "base", hooks.home?.logger);
    hooks.assertHeld();
    if (hooks.running && !await hooks.running()) return false;
    await hooks.log("[zeros] running the install script\n");
    const script = await compute.execLong(sandboxId, `${asZeros(["cd /home/user", input.installScript])} 2>&1`, 3600);
    await hooks.log(script.stdout.slice(-64 * 1024) + `\n[zeros] install script: exit ${script.exitCode}\n`);
    if (script.exitCode !== 0 || script.timedOut) throw Object.assign(new Error("install script failed"), { code: "computer_install_script_failed" });
  }
  return true;
}

/** Overview history: an automatic re-point to a newer shared base, one per runtime release for every organization on it. */
export function isSharedRepoint(build: Pick<CloudV2Build, "reason" | "state" | "snapshotId" | "createdBy"> & { automatic?: true }): boolean {
  return build.reason === "runtime" && build.state === "succeeded" && build.createdBy === null && build.automatic === true
    && typeof build.snapshotId === "string" && build.snapshotId.includes("@");
}

/**
 * Folds each run of consecutive shared re-points (newest first, as the overview lists builds) into its newest row,
 * which counts the ones it stands for. A build in `keep` (the live one) is never folded away.
 */
export function foldSharedRepoints<T extends Pick<CloudV2Build, "id" | "reason" | "state" | "snapshotId" | "createdBy"> & { automatic?: true }>(
  builds: readonly T[], keep: ReadonlySet<string> = new Set()): (T & { repoints?: number })[] {
  const folded: (T & { repoints?: number })[] = [];
  for (const build of builds) {
    const head = folded[folded.length - 1];
    if (head && isSharedRepoint(build) && isSharedRepoint(head) && !keep.has(build.id)) {
      folded[folded.length - 1] = { ...head, repoints: (head.repoints ?? 1) + 1 };
      continue;
    }
    folded.push(build);
  }
  return folded;
}

/** Reuse checkouts so ignored dependencies survive; credentials stay in a
 * per-command header, never a saved remote URL. A Dev preview's fixture is
 * fetched through its broker, whose header is scoped to that URL, and origin
 * is left naming GitHub as a workspace checkout's is. */
export function checkoutScript(entry: RecipeEntry, dir: string, canonicalRepository = entry.repository, defaultBranch?: string, fixtureUrl?: string): string[] {
  const q = shellQuote, d = q(dir), github = `https://github.com/${canonicalRepository}.git`;
  const header = fixtureUrl ? `-c http.followRedirects=false --config-env=${q(`http.${fixtureUrl}/.extraHeader=ZEROS_GITHUB_AUTH_HEADER`)}`
    : "--config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER";
  const emptyBranch = entry.ref ?? defaultBranch;
  // Fetch pinned commits directly when moved or deleted refs no longer reach them.
  const pinned = entry.commit ? [
    `if ! git -C ${d} cat-file -e ${q(`${entry.commit}^{commit}`)} 2>/dev/null; then git -C ${d} ${header} fetch --quiet origin ${q(entry.commit)} || true; fi`,
  ] : [];
  const target = entry.commit ? [] : entry.ref ? [
    `  if git -C ${d} rev-parse --verify --quiet ${q(`refs/remotes/origin/${entry.ref}^{commit}`)} >/dev/null; then`,
    `    git -C ${d} checkout --quiet --force -B ${q(entry.ref)} ${q(`refs/remotes/origin/${entry.ref}`)}`,
    "  else",
    `    git -C ${d} checkout --quiet --force --detach ${q(`refs/tags/${entry.ref}`)}`,
    "  fi",
  ] : [
    `  zeros_build_default=$(git -C ${d} symbolic-ref --quiet --short refs/remotes/origin/HEAD || true)`,
    "  zeros_build_default=${zeros_build_default#origin/}",
    `  if [ -z "$zeros_build_default" ]; then echo "[zeros] origin has no default branch" >&2; exit 1; fi`,
    `  git -C ${d} checkout --quiet --force -B "$zeros_build_default" "refs/remotes/origin/$zeros_build_default"`,
  ];
  return [
    "set -e",
    "IFS= read -r ZEROS_GITHUB_AUTH_HEADER",
    "export ZEROS_GITHUB_AUTH_HEADER",
    `if [ -d ${q(`${dir}/.git`)} ]; then`,
    ...(fixtureUrl ? [`  git -C ${d} remote set-url origin ${q(fixtureUrl)}`] : []),
    // Always prune, so a deleted branch is never recorded as a workspace base.
    `  git -C ${d} ${header} fetch --quiet --prune --force --tags origin`,
    `  git -C ${d} ${header} remote set-head origin --auto >/dev/null 2>&1 || true`,
    "else",
    `  mkdir -p ${q(dir.slice(0, dir.lastIndexOf("/")))}`,
    `  git ${header} clone --no-checkout ${q(fixtureUrl ?? github)} ${d}`,
    "fi",
    ...(fixtureUrl ? [`trap ${q(`git -C ${d} remote set-url origin ${q(github)}`)} EXIT`] : []),
    ...(!entry.commit ? [
      `if [ -z "$(git -C ${d} for-each-ref --format='%(objectname)' refs/remotes/origin refs/tags)" ] && ! git -C ${d} rev-parse --verify --quiet HEAD >/dev/null; then`,
      `  zeros_remote_refs=$(git -C ${d} ${header} ls-remote --refs origin)`,
      '  if [ -z "$zeros_remote_refs" ]; then',
      emptyBranch ? `    git -C ${d} symbolic-ref HEAD ${q(`refs/heads/${emptyBranch}`)}` : "    :",
      `    printf '\\nzeros-build-branch=%s\\n' "$(git -C ${d} symbolic-ref --quiet --short HEAD)"`,
      "    exit 0",
      "  fi",
      "fi",
    ] : []),
    ...target,
    ...pinned,
    // A pinned build's branch hint: its ref while that branch still exists,
    // else the default branch below. Otherwise HEAD's branch after checkout.
    entry.commit
      ? (entry.ref ? `zeros_build_branch=${q(entry.ref)}` : "zeros_build_branch=")
      : `zeros_build_branch=$(git -C ${d} symbolic-ref --quiet --short HEAD || true)`,
    `if [ -n "$zeros_build_branch" ] && ! git -C ${d} rev-parse --verify --quiet "refs/remotes/origin/$zeros_build_branch^{commit}" >/dev/null; then zeros_build_branch=; fi`,
    // A tag checkout detaches HEAD. origin/HEAD still names the repository's
    // default branch; verify its remote ref before recording that fallback.
    `if [ -z "$zeros_build_branch" ]; then`,
    `  zeros_build_remote=$(git -C ${d} symbolic-ref --quiet refs/remotes/origin/HEAD || true)`,
    '  case "$zeros_build_remote" in refs/remotes/origin/*) zeros_build_branch=${zeros_build_remote#refs/remotes/origin/};; esac',
    "fi",
    `if [ -n "$zeros_build_branch" ] && ! git -C ${d} rev-parse --verify --quiet "refs/remotes/origin/$zeros_build_branch^{commit}" >/dev/null; then zeros_build_branch=; fi`,
    ...(entry.commit ? [`git -C ${d} checkout --detach --quiet --force ${q(entry.commit)}`] : []),
    `printf '\\nzeros-build-branch=%s\\n' "$zeros_build_branch"`,
    `git -C ${d} rev-parse HEAD`,
  ];
}

/** The recipe without the commits and branches a build recorded. */
function unpinned(recipe: CloudV2Recipe): CloudV2Recipe {
  return { repositories: recipe.repositories.map(({ commit: _commit, branch: _branch, ...entry }) => entry) };
}

const REASON_LABEL: Record<CloudV2BuildReason, string> = {
  manual: "", reactivate: " (activating an earlier build)", runtime: " (runtime update)", refresh: " (daily refresh)",
};

/** GitHub refusals a repository grant can fix; the build log names the repository. */
const GITHUB_ACCESS_FAILURES = new Set(["github_repository_unavailable", "github_app_access_required", "github_cloud_access_denied"]);

/** Runs queued builds on Boat, a few organizations at a time. */
export class CloudV2ComputerBuilder {
  private lastRefreshScan: number;
  private lastSweep = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly deps: {
    computers: CloudV2Computers;
    compute: CloudV2Compute;
    channel: string;
    owner?: CloudV2ResourceOwner | undefined;
    /** The worker runtime cached into every build. */
    runtime: CloudV2Runtime;
    /** The worker's grant verification keys, installed as workspace creation
     * installs them, so a VM from this image passes the runtime fast path. */
    publicKeys?: readonly string[];
    /** CLOUD_V2_WORKER_WATCHDOG_ENABLED, installed as workspace wakes install it. */
    workerWatchdog?: boolean;
    designPreview?: boolean;
    /** A short-lived GitHub token able to clone one repository. */
    cloneToken(organizationId: string, userId: string, target: CloudSourceTarget): Promise<string>;
    /** A Dev preview's assigned fixture: its broker Git URL and the run's
     * capability, used instead of a GitHub token. Undefined for any other repository. */
    fixtureCheckout?(organizationId: string, userId: string, target: CloudSourceTarget): Promise<{ url: string; capability: string } | undefined>;
    /** The commit at the tip of a remote branch, or null when it cannot be read
     * now. Without it every daily refresh is assumed to have new commits. */
    remoteHead?(organizationId: string, userId: string, target: CloudSourceTarget, branch: string): Promise<RemoteBranchHead>;
    defaultBranch?(organizationId: string, userId: string, target: CloudSourceTarget): Promise<string>;
    /** Candidates visited per refresh scan. */
    refreshPage?: number;
    /** How long a new replica waits before its first automatic refresh. A
     * rolling deploy briefly runs the old replica beside it, and a build queued
     * at boot may need code the old one lacks; the old one could claim and
     * fail it. Defaults to one scan interval. */
    refreshDelayMs?: number;
    now?: () => number;
    logger?: Pick<Console, "warn"> & Partial<Pick<Console, "error" | "info">>;
    /** Ready copies: a base went live. Queues first copies and marks the rest stale. */
    onActivated?(build: { organizationId: string; reason: CloudV2BuildReason }): Promise<void>;
    /** The shared base's hooks (shared-base.ts CloudV2SharedBaseSweeper), each at its own cadence, beside admission. */
    sharedBases?: { tick(options?: { due?: boolean; observedAt?: number }): Promise<void>; due?(now?: Date): SqlFragment };
  }) {
    this.lastRefreshScan = (deps.now?.() ?? Date.now()) - REFRESH_SCAN_MS + (deps.refreshDelayMs ?? REFRESH_SCAN_MS);
  }

  /** Each flag false (sweep-probe.ts found nothing due) skips its work: `candidates` cleanup, retries and claims,
   * `bases` the base sweep, `sharedBase` the shared base's claim and re-point. Each still keeps its own cadence, as does
   * the refresh scan. `observedAt` is when the probe was read: a negative answer counts from then, not from when the
   * builder reaches it. */
  async tick(probed: { candidates?: boolean; bases?: boolean; sharedBase?: boolean; observedAt?: number } = {}): Promise<void> {
    const options = { candidates: probed.candidates ?? true, bases: probed.bases ?? true, sharedBase: probed.sharedBase ?? true };
    if (this.closed) return;
    const { computers } = this.deps;
    if (options.candidates) {
      await this.cleanup();
      if (this.closed) return;
      await computers.retryInterrupted(this.deps.runtime.sha256);
      if (this.closed) return;
    }
    if (options.bases) await this.sweepBases().catch(() => this.deps.logger?.warn("[cloud-v2] base sweep will retry"));
    // The probe found nothing for this minute's sweep: a full tick inside the minute skips it, as after a sweep.
    else this.passBaseSweep(probed.observedAt);
    if (this.closed) return;
    await this.deps.sharedBases?.tick({ due: options.sharedBase, ...(probed.observedAt !== undefined ? { observedAt: probed.observedAt } : {}) }).catch(() => this.deps.logger?.warn("[cloud-v2] shared base sweep will retry"));
    if (this.closed) return;
    // GitHub reads can be slow; a scan runs beside admission, never before it.
    this.refreshing ??= this.scheduleRefreshes()
      .catch(() => this.deps.logger?.warn("[cloud-v2] Computer refresh scan will retry"))
      .finally(() => { this.refreshing = null; });
    if (!options.candidates) return;
    const jobs: { job: CloudV2Build; shared?: string }[] = [];
    for (let index = 0; index < BUILD_CONCURRENCY; index++) {
      if (this.closed) break;
      const shared = await computers.sharedBaseNow().catch(() => ({ name: null, building: false }));
      const { freeStarts } = this.deps.compute;
      const name = computers.options.sharedBase ? shared.name : computers.options.sharedBaseSnapshot;
      const job = await computers.claim(this.deps.runtime.sha256, { holdShared: shared.building,
        ...(freeStarts ? { freeStarts, sharedReady: !!name } : {}) });
      if (!job) break;
      if (this.closed) { await computers.returnUnstarted(job.id); break; }
      // Keep a no-machine claim on its chosen snapshot, even if the resolver
      // changes in between. run() still checks the snapshot at Boat.
      jobs.push({ job, ...(freeStarts && name ? { shared: name } : {}) });
    }
    if (!jobs.length) return;
    await Promise.all(jobs.map(({ job, shared }) => this.runLocked(job, shared)));
    await this.cleanup();
  }

  close(): void { this.closed = true; }

  /** The sweep probe's expression for this builder's candidate scans. */
  due(): SqlFragment { return this.deps.computers.due(this.deps.runtime.sha256); }
  /** The sweep probe's expression for the base sweep (sweepBases). */
  basesDue(): SqlFragment { return this.deps.computers.basesDue(); }
  /** The sweep probe's expression for the shared base's claim and re-point; nothing to do without a sweeper. */
  sharedBaseDue(now?: Date): SqlFragment { return this.deps.sharedBases?.due?.(now) ?? (this.deps.sharedBases ? sql`true` : sql`false`); }

  /** Ready copies: bases for organizations that have none, at most once a minute (BASE_SWEEP_MS). With no install script
   * and the shared base at Boat, a base costs no machine and is made at once; any other is queued only while the
   * automatic budget has room, so the queue never holds what cannot start soon. Legacy builds are released here too. */
  private passBaseSweep(observedAt?: number): void {
    const at = observedAt ?? this.deps.now?.() ?? Date.now();
    if (at - this.lastSweep >= BASE_SWEEP_MS) this.lastSweep = at;
  }

  private async sweepBases(): Promise<void> {
    const { computers } = this.deps;
    if (!computers.options.readyCopies) return;
    const now = this.deps.now?.() ?? Date.now();
    if (now - this.lastSweep < BASE_SWEEP_MS) return;
    this.lastSweep = now;
    await computers.releaseLegacyBuilds();
    const now_ = await computers.sharedBaseNow().catch(() => ({ name: null, building: false }));
    const shared = now_.name !== null;
    let machines = await computers.automaticBudgetRemaining();
    for (const candidate of await computers.sweepCandidates(BASE_SWEEP_PAGE)) {
      if (this.closed) return;
      // While the shared base is being built, an organization without an install script waits for it: nothing is queued
      // for it by the sweep (a create still queues one, held by claim, so the create can wait).
      if (now_.building && !candidate.installScript) continue;
      const free = shared && !candidate.installScript;
      if (!free && machines <= 0) continue;
      const state = await computers.ensureBase(candidate.organizationId).catch(() => null);
      if (!free && state?.state === "preparing" && state.buildId) machines--;
    }
  }

  private async runLocked(job: CloudV2Build, shared?: string): Promise<void> {
    const { computers } = this.deps;
    await computers.withBuildLock(job.id, async assertHeld => {
      if (this.closed) { await computers.returnUnstarted(job.id); return; }
      const beat = setInterval(() => { void computers.heartbeat(job.id).catch(() => {}); }, HEARTBEAT_MS);
      beat.unref();
      try { await this.run(job, assertHeld, shared); }
      catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        await computers.append(job.id, `\n[zeros] build failed: ${typeof code === "string" ? code : "error"}\n`);
        await computers.fail(job.id, typeof code === "string" ? code : "computer_build_failed");
        // One operator line per failure, so one per organization per backoff window: nobody pressed this build.
        if (job.automatic) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
          `[cloud-v2] automatic base build failed org=${job.organizationId.slice(0, 8)} code=${typeof code === "string" ? code : "computer_build_failed"}`);
      } finally { clearInterval(beat); }
    }).catch(() => this.deps.logger?.warn("[cloud-v2] Computer build will retry"));
  }

  /** Queues the refreshes nobody asked for: a new runtime at the next scan, and
   * new commits once a day while the organization uses cloud workspaces. */
  async scheduleRefreshes(): Promise<void> {
    if (this.closed) return;
    const now = this.deps.now?.() ?? Date.now();
    if (now - this.lastRefreshScan < REFRESH_SCAN_MS) return;
    this.lastRefreshScan = now;
    const { computers, runtime } = this.deps;
    for (const candidate of await computers.refreshCandidates(runtime.sha256, this.deps.refreshPage)) {
      if (this.closed) return;
      if (candidate.runtimeStale) {
        await computers.enqueueAutomatic(candidate.organizationId, candidate.activeBuildId, "runtime", runtime.sha256);
        continue;
      }
      // A build an admin activated again stays at its commits until they build.
      if (!candidate.refreshDue || candidate.recipe.rebuiltFrom !== undefined) continue;
      const moved = await this.repositoriesMoved(candidate);
      if (this.closed) return;
      if (moved !== true) { await computers.deferRefresh(candidate.organizationId, candidate.activeBuildId, moved === null ? "unknown" : "unchanged"); continue; }
      await computers.enqueueAutomatic(candidate.organizationId, candidate.activeBuildId, "refresh", runtime.sha256);
    }
  }

  /** Whether any installed branch has new commits; null when GitHub cannot say. */
  private async repositoriesMoved(candidate: CloudV2RefreshCandidate): Promise<boolean | null> {
    const { remoteHead } = this.deps;
    if (!remoteHead) return true;
    if (!candidate.createdBy) return null;
    let targets: CloudSourceTarget[];
    try {
      targets = await this.deps.computers.resolveSourceTargets(candidate.organizationId, candidate.createdBy,
        await this.deps.computers.buildSourceTargets(candidate.organizationId, candidate.activeBuildId));
    } catch { return null; }
    for (const [index, entry] of candidate.recipe.repositories.entries()) {
      if (!entry.ref && !entry.branch) return true;
      // A tag does not move; an explicit or default branch does.
      const branch = entry.ref ? (entry.ref === entry.branch ? entry.ref : null) : entry.branch!;
      if (!branch) continue;
      const head = await remoteHead(candidate.organizationId, candidate.createdBy, targets[index]!, branch).catch(() => null);
      if (head === null) return null;
      if (head === EMPTY_REPOSITORY_HEAD ? Boolean(entry.commit) : head !== entry.commit) return true;
    }
    return false;
  }

  /** Runs independently of a long build, including after process restart. */
  async cleanup(): Promise<void> {
    const { computers } = this.deps;
    await computers.failInterrupted();
    for (const id of await computers.cleanupCandidates()) {
      await computers.withBuildLock(id, async assertHeld => { await this.cleanupBuild(id, assertHeld); })
        .catch(() => this.deps.logger?.warn("[cloud-v2] Computer cleanup will retry"));
    }
  }

  /** The same key and body replay an uncertain create. */
  private builderInput(job: Pick<CloudV2Build, "id" | "organizationId" | "startedAt" | "createdAt">) {
    return {
      kind: "computer-build" as const, organizationId: job.organizationId, requestedAt: job.startedAt ?? job.createdAt,
      key: job.id,
      name: cloudV2SandboxName(this.deps.channel, "build", job.id, this.deps.owner), env: {},
    };
  }

  private async cleanupBuild(id: string, assertHeld: () => void, finishing = false): Promise<void> {
    const { computers, compute } = this.deps;
    const resource = await computers.resources(id);
    if (!resource || (resource.state === "building" && !resource.cleanup_requested_at && !finishing)) return;
    // A lost reply can still be creating a resource at Boat. Do not confirm its
    // erasure until the bounded remote operation has finished or timed out.
    if (resource.operation_until && resource.operation_until.getTime() > Date.now()) return;
    let sandboxId = resource.builder_sandbox_id;
    if (resource.builder_create_pending) {
      assertHeld();
      if (compute.freeStarts && !await compute.freeStarts.allow()) return;
      // Same key resolves an uncertain create; its response is never discarded.
      await computers.retryCreate(id);
      assertHeld();
      try {
        ({ sandboxId } = await compute.create(this.builderInput({ id: resource.id, organizationId: resource.org_id,
          startedAt: resource.started_at?.toISOString() ?? null, createdAt: resource.created_at.toISOString() })));
      } catch (error) {
        if (!notFound(error)) throw error;
        // Boat refuses the replay outright (its source is gone): nothing exists.
        assertHeld(); await computers.createRefused(id);
        sandboxId = null;
      }
      if (sandboxId) { assertHeld(); await computers.update(id, { builderSandboxId: sandboxId }); }
    }
    if (sandboxId && !resource.builder_deleted_at) {
      assertHeld(); await deleteBoatMachine(compute, sandboxId, { kind: "computer-build", organizationId: resource.org_id });
      assertHeld(); await computers.confirmDeleted(id, "builder");
    }
    // The legacy build is kept for the setting being turned off again, never past its organization's erasure.
    const kept = resource.legacy && !resource.cleanup_requested_at;
    if (!resource.active && !kept && !resource.pinned && !resource.snapshot_deleted_at &&
        (resource.base_shared || (computers.options.repairMissingBases && resource.private_missing_reported_at && !resource.cleanup_requested_at))) {
      // A shared image belongs to other organizations too. A lost image is already gone.
      // In both cases only the reference goes. Explicit erasure still verifies private names.
      assertHeld(); await computers.confirmDeleted(id, "snapshot");
    } else if (!resource.active && !kept && !resource.pinned && !resource.snapshot_deleted_at) {
      // Older builds may have cleared snapshot_id before a failed delete. Their
      // deterministic names still let org erasure verify every named snapshot.
      const name = resource.snapshot_id ?? (resource.cleanup_requested_at ? cloudV2SnapshotName(this.deps.channel, resource.org_id, resource.version, this.deps.owner) : null);
      if (name) {
        assertHeld(); await compute.deleteSnapshot(name);
        assertHeld(); await computers.confirmDeleted(id, "snapshot");
      }
    }
  }

  private async run(job: CloudV2Build, assertHeld: () => void, chosenShared?: string): Promise<void> {
    const { compute, computers } = this.deps;
    // Old queued work cannot become a new trusted build during a rolling deploy.
    // An automatic base has no creator and no source: it clones nothing, so nothing is resolved and no token is minted.
    if (job.automatic) {
      if ((await computers.buildSourceTargets(job.organizationId, job.id)).length || !(await computers.buildBase(job.id)).baseOnly)
        throw Object.assign(new Error("automatic build with source"), { code: "computer_build_creator_missing" });
    } else {
      if (!job.createdBy) throw Object.assign(new Error("no creator"), { code: "computer_build_creator_missing" });
      await computers.resolveSourceTargets(job.organizationId, job.createdBy, await computers.buildSourceTargets(job.organizationId, job.id));
    }
    const log = (text: string) => computers.append(job.id, text);
    const base = await computers.buildBase(job.id);
    // The shared base the builder made for the pinned runtime (present at Boat), else a pinned name. With the builder's
    // shared base configured but not ready (failed, off, missing, or held past its 30 minutes), this organization's own
    // base is built instead, on this same row: a create waiting on it is never re-bound.
    const resolved = chosenShared ? { name: chosenShared } : base.baseOnly && !base.installScript && computers.options.sharedBase ? await computers.sharedBaseNow().catch(() => ({ name: null })) : null;
    const shared = resolved ? resolved.name : computers.options.sharedBaseSnapshot;
    if (job.automatic) await log("[zeros] prepared automatically by Zeros: Boat's stock image and this organization's install script, no repository\n");
    await log(`[zeros] building Cloud Computer v${job.version}${REASON_LABEL[job.reason]}\n`);
    if (resolved && !resolved.name) await log("[zeros] Zeros's shared base is not ready, so this organization's own base is built\n");
    if (base.baseOnly && !base.installScript && shared) {
      // Nothing of the organization's own to install: no machine at all.
      assertHeld();
      if (!await computers.running(job.id)) return;
      // Never made live unless Boat has it, and an organization already on a
      // base that is gone loses it, so no create starts from a missing snapshot.
      if (!(compute.snapshotExists ? await compute.snapshotExists(shared) : false)) {
        await computers.sharedBaseMissing(job.organizationId, shared);
        await log("[zeros] Zeros's shared base is not available right now, so nothing changed. Build again later, or add an install script to build this organization's own base.\n");
        throw Object.assign(new Error("shared base missing"), { code: "computer_shared_base_missing" });
      }
      await computers.activateShared(job.id, shared, job.runtimeSha256 ?? this.deps.runtime.sha256);
      await log(`[zeros] Cloud Computer v${job.version} uses the shared Zeros base\n`);
      await this.activated(job);
      return;
    }
    await log("[zeros] starting from Boat's stock image\n");
    assertHeld();
    if (!await computers.prepareResource(job.id)) return;
    if (this.closed) {
      assertHeld(); await computers.createRefused(job.id); await computers.returnUnstarted(job.id); return;
    }
    assertHeld();
    const { sandboxId } = await compute.create(this.builderInput(job));
    assertHeld();
    await computers.update(job.id, { builderSandboxId: sandboxId });
    // The named snapshot is an independent copy of the disk, so the builder
    // goes as soon as the build ends, whether it succeeded or not.
    try {
      if (await computers.running(job.id)) await this.install(job, sandboxId, assertHeld);
    } finally {
      await this.cleanupBuild(job.id, assertHeld, true).catch(() => {});
    }
  }

  private async install(job: CloudV2Build, sandboxId: string, assertHeld: () => void): Promise<void> {
    const { compute, computers } = this.deps;
    const log = (text: string) => computers.append(job.id, text);
    // A refresh installs the runtime it was queued for, even when a process
    // still on another pin picks it up during a deploy.
    const sha256 = job.runtimeSha256 ?? this.deps.runtime.sha256;
    // The one definition (installBase): runtime, Git LFS, then the organization's install script; the shared base runs the same.
    const base = await computers.buildBase(job.id);
    if (!await installBase(compute, sandboxId, { runtime: { sha256, url: await this.deps.runtime.url(sha256) },
      ...(this.deps.publicKeys ? { publicKeys: this.deps.publicKeys } : {}), workerWatchdog: this.deps.workerWatchdog === true, designPreview: this.deps.designPreview === true, installScript: base.installScript },
      { log, assertHeld, home: { build: `build=${job.id.slice(0, 8)}`, ...(this.deps.logger ? { logger: this.deps.logger } : {}) }, runtimeInstalled: installed => computers.setRuntime(job.id, installed), running: () => computers.running(job.id) })) return;
    const policy = await computers.sourcePolicy(job.id);
    const name = cloudV2SnapshotName(this.deps.channel, job.organizationId, job.version, this.deps.owner);
    const capture = async (): Promise<boolean> => {
      await compute.exec(sandboxId, "sync", 120);
      assertHeld();
      if (!await computers.prepareResource(job.id, name)) return false;
      await compute.saveSnapshot(sandboxId, name);
      assertHeld(); await computers.snapshotSettled(job.id);
      return true;
    };
    // v2 captures before clone, credentials or setup: removing a clone later is
    // no confidentiality boundary, since scripts can copy source anywhere on
    // disk. v3 captures after them; only a workspace whose source scope covers
    // the whole recipe may start from it (CloudV2Store.workspaceImage).
    if (policy === 2 && !await capture()) return;
    // A base for ready copies holds no repository; each project gets its own copy.
    const pinned = base.baseOnly ? [] : await this.installRepositories({ ...job, baseSnapshot: null }, sandboxId, assertHeld, policy === 3);
    if (!base.baseOnly && !pinned.length) return;
    assertHeld();
    if (!await computers.running(job.id)) return;
    if (policy === 3) {
      await log(`[zeros] saving Cloud Computer v${job.version} with ${pinned.length === 1 ? "1 repository" : `${pinned.length} repositories`}\n`);
      if (!await capture()) return;
      assertHeld();
      if (!await computers.running(job.id)) return;
    }
    if (!job.automatic) await computers.resolveSourceTargets(job.organizationId, job.createdBy!, await computers.buildSourceTargets(job.organizationId, job.id));
    assertHeld();
    await computers.update(job.id, { recipe: { ...job.recipe, repositories: pinned } });
    assertHeld();
    await computers.activate(job.id, name);
    await log(`[zeros] Cloud Computer v${job.version} is live as ${name}\n`);
    if (base.baseOnly) await this.activated(job);
  }

  private async activated(job: CloudV2Build): Promise<void> {
    await this.deps.onActivated?.({ organizationId: job.organizationId, reason: job.reason })
      .catch(() => this.deps.logger?.warn("[cloud-v2] ready copies will be queued by maintenance"));
  }

  /** Returns the recipe pinned to what was installed, or [] when the build stopped. */
  private async installRepositories(job: CloudV2Build, sandboxId: string, assertHeld: () => void, kept = false): Promise<CloudV2Recipe["repositories"]> {
    const { compute, computers } = this.deps;
    const log = (text: string) => computers.append(job.id, text);
    const pinned: CloudV2Recipe["repositories"] = [];
    const sources = await computers.buildSourceTargets(job.organizationId, job.id);
    for (const [index, entry] of job.recipe.repositories.entries()) {
      assertHeld();
      if (!await computers.running(job.id)) return [];
      if (!job.createdBy) throw Object.assign(new Error("no creator"), { code: "computer_build_creator_missing" });
      const creator = job.createdBy;
      const reach = async <T>(step: () => Promise<T>): Promise<T> => {
        try { return await step(); }
        catch (error) {
          if (GITHUB_ACCESS_FAILURES.has(String((error as { code?: unknown } | null)?.code)))
            await log(`[zeros] GitHub did not allow access to ${entry.repository}. Use "Grant Zeros access in GitHub" in Integrations, or remove the repository, then build again.\n`);
          throw error;
        }
      };
      const [target] = await reach(() => computers.resolveSourceTargets(job.organizationId, creator, [sources[index]!]));
      const current = async () => {
        const [latest] = await computers.resolveSourceTargets(job.organizationId, job.createdBy!, [target!]);
        if (latest!.repository.toLowerCase() !== target!.repository.toLowerCase()) throw computerSourceReviewRequired();
      };
      const fixture = this.deps.fixtureCheckout ? await reach(() => this.deps.fixtureCheckout!(job.organizationId, creator, target!)) : undefined;
      const authorization = fixture ? `Bearer ${fixture.capability}`
        : `Basic ${Buffer.from(`x-access-token:${await reach(() => this.deps.cloneToken(job.organizationId, creator, target!))}`).toString("base64")}`;
      await current();
      if (!await computers.running(job.id)) return [];
      const dir = `/home/user/${entry.repository}`;
      assertHeld();
      // Reading GitHub's default branch needs a stored connection, which a preview's fixture lacks.
      const defaultBranch = !fixture && !entry.ref && !entry.commit && this.deps.defaultBranch
        ? await reach(() => this.deps.defaultBranch!(job.organizationId, creator, target!))
        : undefined;
      const clone = await compute.execLong(sandboxId, asZeros(checkoutScript(entry, dir, target!.repository, defaultBranch, fixture?.url)), 900,
        `Authorization: ${authorization}\n`);
      await log(`[zeros] clone ${entry.repository}: exit ${clone.exitCode}\n`);
      if (clone.exitCode !== 0) throw Object.assign(new Error("clone failed"), { code: "computer_clone_failed" });
      const commit = clone.stdout.trim().split("\n").pop() ?? "";
      const hasCommit = /^[0-9a-f]{40}$/.test(commit);
      const branch = /(?:^|\n)zeros-build-branch=([^\r\n]*)/.exec(clone.stdout)?.[1];
      await current();
      assertHeld();
      if (!await computers.running(job.id)) return [];
      if (entry.setupScript) await log(`[zeros] workspace setup ${entry.repository}: ${entry.setupScript}\n`);
      if (entry.setup && hasCommit) {
        assertHeld();
        const setup = await compute.execLong(sandboxId, `${asZeros([`cd ${shellQuote(dir)}`, entry.setup])} 2>&1`, 3600);
        await log(setup.stdout.slice(-64 * 1024) + `\n[zeros] setup ${entry.repository}: exit ${setup.exitCode}\n`);
        if (setup.exitCode !== 0) throw Object.assign(new Error("setup failed"), { code: "computer_setup_failed" });
        // A kept checkout starts every workspace. Tracked files a setup rewrote
        // would block its branch switch and fast-forward, so they are restored;
        // untracked and ignored outputs such as dependencies stay.
        if (kept) {
          assertHeld();
          const tidy = await compute.exec(sandboxId, asZeros([`cd ${shellQuote(dir)}`,
            "changed=$(git status --porcelain --untracked-files=no | wc -l)",
            'if [ "$changed" -gt 0 ]; then git reset -q --hard HEAD && echo "zeros-restored=$changed"; fi']), 120);
          if (tidy.exitCode !== 0 || tidy.timedOut) throw Object.assign(new Error("tidy failed"), { code: "computer_setup_failed" });
          const restored = /zeros-restored=(\d+)/.exec(tidy.stdout)?.[1];
          if (restored) await log(`[zeros] setup ${entry.repository} changed ${restored} tracked file(s); restored them so workspaces start clean\n`);
        }
      }
      const { branch: _previousBranch, ...recipe } = entry;
      pinned.push({ ...recipe, ...(branch ? { branch } : {}), ...(hasCommit ? { commit } : {}) });
    }
    return pinned;
  }
}
