import { CLOUD_V2_MAINTENANCE_PER_DAY } from "./maintenance-limits.js";
export { CLOUD_V2_MAINTENANCE_PER_DAY };
// Drives cloud v2 workspaces through their transitional states on Boat, and
// stops idle ones. Every step is idempotent, so a crash or a lost reply only
// repeats it: creation uses the workspace id as Boat's idempotency key, and
// the worker credential is delivered by command after boot, never in the
// sandbox definition, so it can be rotated on any retry.
import type { InstalledRuntime } from "./installed-runtime.js";
import { hashCloudV2Token } from "./tokens.js";
import type { CloudStartRecords, WakeFallback, WorkerRestart } from "./start-records.js";
import { workspaceCheckoutPath } from "./workspace-layout.js";
import { randomBytes, randomUUID } from "node:crypto";
import { deleteBoatMachine, CLOUD_V2_LEASE_SECONDS, workspaceMachine, type CloudV2Compute, type CloudV2CommandResult } from "./boat.js";
import { archiveSuspect, diskSettled, stopKeepingWrites } from "./boat-disk.js";
import { checkoutsMatch, readyCopyCheckoutsCommand } from "./ready-copies.js";
import type { ReadyCopyRestoreSource } from "./retention-restore-source.js";
import { BoatBootPendingError, BoatCreateRejectedError, BoatForkRefusedError, BoatNotReadyError, BoatSnapshotExpiredError } from "./boat-client.js";
import { CloudProviderError } from "./provider-error.js";
import { CLOUD_V2_START_RETRY_MS, CLOUD_V2_START_WAIT_MS, CloudV2StartQueue } from "./start-queue.js";
import { CLOUD_V2_BREAKER_WINDOW_MS, CloudV2WakeBreaker } from "./wake-breaker.js";
import { SERVICES_UNFINISHED, WORKER_RUNNING, installRuntimeCommand, prepareRuntimeCommand, runtimeVersionSteps, switchOnLater, type CloudV2Runtime } from "./runtime.js";
import { timedCommand, waitedMs } from "./command-time.js";
import { FORK_FOLDER_READY, forkFirstCommand } from "./fork-start.js";
import { GIT_LFS_INSTALL_COMMAND } from "./computer.js";
import { pruneCloudRepositories } from "./source-authority.js";
import type { PendingSourceOutcome } from "./pending-create.js";
import type { CloudV2ReadyCopyForks, ReadyCopyForkNeeds } from "./ready-copies.js";
import type { CloudV2CheckpointFork, CloudV2CheckpointReuse, CloudV2CheckpointRetry, CloudV2CheckpointScope, CloudV2Store, CloudV2Workspace,
  CloudV2LifecycleWorkspace, CloudV2RestoreCreate, CloudV2WorkspaceState } from "./store.js";
import { CLOUD_V2_WORKER_PORT, type CloudV2WorkerTiming, type CloudV2WorkerBootTiming } from "./contract.js";
import type { WorkspaceCheckouts, WorkspaceSubmoduleCheckout } from "./workspace-repositories.js";
import type { CloudMachineSizes } from "./machine-sizes.js";
import { ALL_SWEEP_DUE, anyRow, type CloudV2SweepDue, type CloudV2SweepProbe } from "./sweep-probe.js";
import { sql, SqlFragment } from "../sql-fragment.js";
import { CLOUD_EXECUTION_ACTIVATIONS_DUE } from "./execution/activation.js";
import { CLOUD_RUNTIME_HANDOFFS_PENDING } from "./runtime-handoff-store.js";
import { cloudV2PromptWakePending } from "./prompt-outbox.js";
import { CLOUD_V2_PROVIDER_STOP_SUSPECTS, cloudV2CheckpointRetryDue, cloudV2ClaimableWorkspaces, cloudV2HealCandidates, cloudV2IdleWorkspaces, cloudV2LeasesDue,
  cloudV2MaintenanceWakeDue } from "./store.js";
import { checkpointSubmodules, restoreSubmodules, submoduleOutcome, unrestoredPlace } from "./submodule-checkpoints.js";
import { CLOUD_V2_BACKUP_PROBE_SECONDS, CLOUD_V2_CHECKPOINT_ERRORS, CLOUD_V2_CHECKPOINT_SECONDS, WORKER_OFF_COMMAND, WORKER_UNIT_CHECK, backupProbeCommand, checkpointCommand,
  cloudV2CheckpointObject, heldSubmodulesCommand, parseBackupProbe, parseCheckpointResult, parseRestoreResult, restoreCommand, workerUnitOff, type BackupProbe,
  CHECKPOINT_PARTIAL, type CloudV2CheckpointError, type RestoreSubmodule, type CloudV2CheckpointStorage, environmentRestoreCommand, parseEnvironmentRestore } from "./checkpoint.js";
import { ARCHIVE_SCRUB_SECONDS, CHANGED_SINCE_STOP_SECONDS, archiveScrubCommand, changedSinceStopCommand, parseArchiveScrub, parseChangedSinceStop,
  stopMarkerCommand, type ArchiveScrubResult } from "./archive-scrub.js";

const CONCURRENCY = 4;
/** A stop can spend minutes saving its checkpoint; creates and wakes, which
 * someone is waiting for, always keep the remaining slots. */
const STOPPING_SLOTS = 2;
const LEASE_MS = 2 * 60_000;
/** Configured hello publishes readiness; a poll only re-delivers the credential
 * while no worker boot has bound it. */
const HELLO_POLL_MS = 30_000, EARLY_HELLO_CHECK_MS = 10_000;
const READY_TRIES = 6, READY_PAUSE_MS = 2_000, READY_WAIT_MS = 10_000;
/** Set by a refused worker hello while starting; the next step installs the pin. */
export const CLOUD_V2_RUNTIME_REFUSED = "worker_runtime_mismatch";
const BOOT_DEADLINE_MS = 10 * 60_000;
/** A create waiting for its organization's base to be prepared checks this often, and gives up after this long. */
const BASE_WAIT_POLL_MS = 5_000;
const BASE_WAIT_DEADLINE_MS = 6 * 60 * 60_000;
/** A restore also creates a VM and applies a checkpoint of up to 4 GiB. */
const RESTORE_DEADLINE_MS = 25 * 60_000;
/** Holds the step's claim while the small save comes back, 90 seconds at most, and the worker gets its sign-in. */
const SMALL_RESTORE_LEASE_MS = 4 * 60_000;
/** Holds the step's claim while the VM runs a checkpoint command. */
const CHECKPOINT_LEASE_MS = (CLOUD_V2_CHECKPOINT_SECONDS + 120) * 1000;
/** GitHub answers while Boat boots the VM; never longer than this. */
const BASE_COMMIT_MS = 3_000;
/** An upload whose command reply was lost can still land until its URL has
 * expired (15 minutes) and curl's own limit (7 minutes) has passed. */
const UPLOAD_HORIZON_MS = 25 * 60_000;
/** Boat keeps an idempotency key for 24 hours. */
const CREATE_KEY_MS = 23 * 60 * 60_000;
const MAX_ATTEMPTS = 8;
const LEASE_RENEW_MS = 12 * 60 * 60_000;
const STAGE_ATTEMPTS = 3, STAGE_RETRY_MS = 20_000;
const MAINTENANCE_SCAN_MS = 60_000;
/** A failure this old is healed: past any wake or recovery still deciding about it. */
export const CLOUD_V2_HEAL_AFTER_MS = 10 * 60_000;
const HEAL_BATCH = 4;
/** Set on an error by `measure`: when its phase failed. */
const FAILED_AT = Symbol("failedAt");
/** Set on an error by `firstCommand`: how long the start had waited for the machine. */
const WAITED = Symbol("waited");
/** An idle control plane sweeps this often; lifecycle notifications and due
 * deferrals wake it sooner. */
const IDLE_SWEEP_MS = 60_000;
/** A timer sweep runs every category at least this often, whatever the probe says. */
const FULL_SWEEP_MS = 10 * 60_000;
const ALL_DUE = ALL_SWEEP_DUE;
/** What a probed sweep asks of the builder: claims and cleanup (`candidates`), organizations' bases, the shared base's
 * claim and re-point. Each absent flag runs as before. `observedAt` is when the probe was read. */
export type CloudV2BuilderTick = { candidates?: boolean; bases?: boolean; sharedBase?: boolean; observedAt?: number };
export const CLOUD_V2_LIFECYCLE_CHANNEL = "zeros_cloud_v2_lifecycle";
/** Each sweep starts Computer build and maintenance checks in the background;
 * one that settles this quickly found nothing long-running to do. */
const BACKGROUND_SETTLE_MS = 1_000;
// Keep 15 minutes until the five-minute timeout and wake controls share CLOUD_V2_SLEEP_RULES_ENABLED.
export const CLOUD_V2_IDLE_STOP_MS = 15 * 60_000;
/** A waiting message that no pull took, or a begun turn, with no busy report for this long stops a running workspace.
 * A live worker's long poll takes a message within a minute and a busy one reports at least every five minutes, so
 * this is four missed busy reports; it also lies past the idle stop that the waiting message holds open. A turn that
 * waits for a person reports idle from a busy report at the wait's start until the worker's 15-minute input timeout
 * (CLOUD_INPUT_TIMEOUT_MS) ends it, five minutes inside this deadline. */
export const CLOUD_V2_SILENT_WORKER_MS = 20 * 60_000;
const SILENT_WORKER_BATCH = 4;
/** A candidate whose probe gave no proof of absence is left alone this long. */
const SILENT_WORKER_ANSWERED_MS = 10 * 60_000;
/** Sweeps further apart than this (a stalled process) restart the clean-sweep clock, as a failed sweep does. */
const SWEEP_PAUSE_MS = 3 * 60_000;
/** A failed stop checkpoint is retried on a fork of the stopped VM: first
 * after whatever failed has had time to pass, then less often. */
const RETRY_FIRST_MS = 10 * 60_000;
const RETRY_BACKOFF_MS = [10, 30, 60, 120, 240, 480, 960, 1440].map(minutes => minutes * 60_000);
/** Boat deletes a stopped VM's disk after 14 days; retries end two days before. */
export const CLOUD_V2_CHECKPOINT_RETRY_WINDOW_MS = 12 * 24 * 60 * 60_000;
/** Retention: a stop uploads nothing; its backup is taken about an hour later, on a fork of the stopped VM. */
export const CLOUD_V2_BACKUP_DELAY_MS = 60 * 60_000;
/** Retention: backup forks begun per hour, across the deployment. Boat counts forks as creation
 * requests (its 12-a-minute and 200-a-day limits); creates and wakes keep the rest. */
export const CLOUD_V2_BACKUP_FORKS_PER_HOUR = 20;
/** Retention S2: the shared budget of maintenance machine starts (wakes and backup forks). Boat counts
 * creates, forks and resumes against 12 a minute and 200 a day (Alpha), so creates and user wakes keep
 * at least 80 of the day's 200. */
export const CLOUD_V2_MAINTENANCE_PER_HOUR = 20;
/** Retention S3: no activity by anyone for this long archives a sleeping workspace. */
export const CLOUD_V2_INACTIVE_ARCHIVE_MS = 30 * 24 * 60 * 60_000;
/** The archive scan's cadence and per-run bound, oldest clock first: 200 an hour is 4,800 a day. */
export const CLOUD_V2_ARCHIVE_SCAN_MS = 60 * 60_000;
export const CLOUD_V2_ARCHIVE_BATCH = 200;
/** Retention S4: missed wakes named per run (then counted), and backup prefixes listed per orphan-sweep run. */
const CLOUD_V2_MISSED_WAKE_NAMED = 50;
const CLOUD_V2_ORPHAN_PAGE = 1_000;
const CLOUD_V2_RETENTION_CLOCK_BATCH = 5_000;
/** A maintenance wake's own lease: if our stop fails, Boat archives the machine after this. */
export const CLOUD_V2_MAINTENANCE_LEASE_SECONDS = 300;
/** A maintenance mark older than this belongs to a step that died; a user wake or the next claim takes over. */
export const CLOUD_V2_MAINTENANCE_STALE_MS = 10 * 60_000;
/** A user wake that finds a maintenance stop under way waits this long between checks. */
const MAINTENANCE_WAIT_MS = 5_000;
/** A start that took a wake over waits this long between looks: the wake lets go within its call in flight. */
const MAINTENANCE_ADOPT_WAIT_MS = 1_000;
/** A takeover whose wake never let go (its step died) expires after this. Every call a wake makes is
 * bounded well under it (an exec by its 15–30 s timeout), so a live wake has always let go by then. */
export const CLOUD_V2_MAINTENANCE_ADOPT_STALE_MS = 2 * 60_000;

/** Thrown inside a maintenance wake the moment a person's start has taken it over. */
class MaintenanceReleased extends Error {}
/** After a failed resume or stop, two independent reads must agree on disk loss. */
export const CLOUD_V2_LOSS_CONFIRM_MS = 30_000;
/** Deferred unconfirmed losses alert from this attempt on. */
export const CLOUD_V2_LOSS_UNCONFIRMED_ALERT = 3;
/** Holds a retry's claim while its fork boots and runs the checkpoint. */
const RETRY_LEASE_MS = (CLOUD_V2_CHECKPOINT_SECONDS + 600) * 1000;
/** A backstop only: every fork is deleted as soon as its attempt ends. */
const FORK_TTL_SECONDS = 60 * 60;
/** A new VM can take longer than a resumed one to accept commands. */
const FORK_READY_ATTEMPTS = 36;
/** Boat archives a stopped VM for a few seconds; a fork waits for that. */
const ARCHIVING_RECHECK_MS = 60_000;
/** A stop waits this long for Boat to finish archiving before trying again. */
const ARCHIVE_CONFIRM_READS = 12, ARCHIVE_CONFIRM_MS = 5_000;
/** Reads, a second apart, a stop waits while Boat has a snapshot attempt of the machine in progress (boat-disk.ts). */
const STOP_SETTLE_READS = 15;
/** Boat's stock image home; repositories live at <home>/<owner>/<name>. */
export const CLOUD_V2_HOME = "/home/user";

/** A held apply touches only the recorded submodules, each at most a clone and a restore. */
const HELD_SUBMODULES_SECONDS = 300;
/** Boat's stock image runs commands as its one user, `user`. The worker and
 * agents run as that user too, so its credential lives in its config dir. */
export const CLOUD_V2_WORKER_TOKEN_PATH = "/home/user/.config/zeros/worker-token";
/** Non-secret boot settings for the worker's systemd unit (EnvironmentFile). */
export const CLOUD_V2_WORKER_ENV_PATH = "/home/user/.config/zeros/worker.env";
/** There while a wake's services are being switched on behind its worker, and afterwards if that did not finish. */
const SERVICES_PENDING = "/home/user/.config/zeros/services-pending";
/** Which delivery wrote the sign-in, beside it: twice the start's number for a wake's one command, one more for the two
 * commands. A command Boat held and ran late sees the higher number and leaves the sign-in alone. */
const SIGN_IN_NUMBER = "/home/user/.config/zeros/sign-in-number";

type LifecyclePhase = "boat_create" | "boat_resume" | "source_resolve" | "source_authorize" | "runtime_install" | "image_prepare" | "repository_prepare" | "protected_route" | "token_delivery" | "checkpoint" | "checkpoint_restore" | "maintenance_wake" | "maintenance_backlog" | "archive_scan" | "total";
export type CloudV2TimingRecord = WorkerRestart & {
  workspaceId: string;
  state?: CloudV2Workspace["state"];
  runtimeChanged?: boolean;
  /** runtime_install: the VM kept the release's previous runtime and stages the pin afterwards. */
  runtimeKept?: boolean;
  /** Whether a checkpoint command uploaded a new object or kept the last one; for
   * checkpoint_restore, "earlier" when the latest stop had no backup of its own yet
   * and an earlier backup or checkpoint was restored, "none" when there was nothing to restore. */
  checkpoint?: "saved" | "unchanged" | "earlier" | "none";
  /** relay_ready: the worker socket dial, and the time from it to readiness.
   * worker_hello: configMs is the control plane's configuration inside hello. */
  dialMs?: number; configMs?: number;
  readyWaitMs?: number; routeReads?: number; gatewayFailures?: number; gatewayWaitMs?: number; reroutes?: number;
  /** relay_ready: route reads until the worker was ready, including the successful one. */
  attempts?: number;
  /** maintenance_backlog: sleeping workspaces due a wake, past due by 2 days, found expired by Boat,
   * and those the budget cannot reach before Boat's expected deletion. */
  due?: number; overdue?: number; expired?: number; unreachable?: number;
  /** archive_scan: workspaces archived for inactivity this run. */
  archived?: number;
  /** archive_scan: backups removed this run (S4). */
  removed?: number;
  /** maintenance_wake: how it ended. */
  outcome?: "stopped" | "adopted" | "gone" | "failed";
} & ({
  phase: LifecyclePhase | CloudV2WorkerTiming["phase"] | "worker_hello" | "relay_ready";
  durationMs: number;
} | {
  /** One active minute of hot-path cost per workspace (cloud/hot-path-metrics.ts): durationMs is the window. */
  phase: "relay_window" | "history_window";
  durationMs: number;
  counters: Record<string, number>;
} | CloudV2WorkerBootTiming);
type TimingDetail = WorkerRestart & Pick<CloudV2TimingRecord, "runtimeChanged" | "runtimeKept" | "checkpoint"> & {
  wakeFallback?: WakeFallback;
  /** The phase the work turned out to be, when only its result tells. */
  phase?: LifecyclePhase;
  /** For the start's record only (`firstCommand`). */
  waited?: number | undefined };
export function emitCloudV2Timing(observer: ((record: CloudV2TimingRecord) => void) | undefined, record: CloudV2TimingRecord): void {
  try { observer?.(record); } catch { /* Optional diagnostics cannot change lifecycle authority. */ }
}

export type CloudV2LifecycleDeps = {
  starts?: CloudStartRecords;
  machineSizes?: Pick<CloudMachineSizes, "resumeType" | "confirm">;
  /** Database-only scan, once a minute, for running workspaces whose messages do not move (cloud/provider-stop.ts). */
  providerStop?: { scan(): Promise<void> };
  store: Pick<CloudV2Store, "claimPending" | "nextLifecycleDue" | "defer" | "transition" | "rotateWorkerToken" | "workspaceImage" | "pinRestoreImage" | "revoke" | "idleSince" | "setWorkerRoute" | "leasesDue" | "markLeaseRenewed" | "recordInitialSandbox"
    | "setBaseCommit" | "saveCheckpoint" | "checkpointFailed" | "checkpointUpload" | "checkpointUploadDone" | "checkpointUploadHorizon" | "stopCurrent"
    | "beginRestore" | "replaceSandbox" | "finishRestore" | "checkpointUnchanged" | "claimCheckpointRetry" | "beginCheckpointFork"
    | "checkpointForkCreated" | "checkpointForkGone" | "checkpointRetryNext"
    // Retention (`retention`); absent from older compositions, which never enable it.
    | "recordStopProbe" | "restoreForkRefused" | "replaceLostSandbox" | "workspaceBranches" | "recordUnrestoredSubmodules"
    | "recordStopArchiveSuspect"
    | "claimMaintenanceWake" | "beginMaintenanceStop" | "adoptMaintenance" | "maintenanceHeld" | "finishMaintenance"
    | "startRetentionClocks" | "archiveInactive" | "archiveDepartedPrivate" | "restoreReturningPrivate" | "archiveForSystem" | "clearArchiveScrub"
    | "claimBackupRemovals" | "pendingBackupRemovals" | "finishBackupRemoval" | "sweepDepartedProjects" | "deleteDepartedProjects" | "missedWakes"
    | "accountCheckpointPrefixes" | "retireDisconnectedCopies" | "clearStaleMaintenance" | "maintenanceBacklog" | "keptMachinesForDeletion" | "keptMachineRemoved">
    & Partial<Pick<CloudV2Store, "workspaceBuildWait" | "rebindToBase" | "baseWaitOver" | "deferredCreateChange" | "healCandidates" | "healDue" | "healFailed" | "wakeSucceededSince"
      | "silentWorkers" | "stopSilentWorker" | "missingWorkerHello">>;
  /** Optional for older compositions; the shipped store always provides it. */
  prompts?: CloudV2Store["prompts"];
  pruneEnvironments?: () => Promise<void>;
  stopIdle?: (id: string, before: Date) => Promise<void>;
  compute: CloudV2Compute;
  /** The channel runtime; an admitted canary resolves its own pin. */
  runtime: CloudV2Runtime;
  /** The pin the channel's current release replaced. A wake may start it from
   * disk instead of installing the channel pin inside the wake. */
  previousRuntimeSha256?: string;
  installedRuntime?: InstalledRuntime;
  /** An approved command waits for this workspace (CLOUD_V2_WORKSPACE_COMMANDS). */
  commandWaits?(workspaceId: string): Promise<boolean>;
  runtimeForWorkspace?(workspace: CloudV2Workspace): Promise<CloudV2Runtime>;
  publicKeys: readonly string[];
  /** CLOUD_V2_WORKER_WATCHDOG_ENABLED: each runtime install adds the worker watchdog; without it, removes it. */
  workerWatchdog?: boolean;
  sealPortToken(token: string, workspaceId: string): unknown;
  stopWorker(workspace: CloudV2Workspace): Promise<boolean>;
  smallBackup?(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void>;
  /** Puts the small save back on a machine that took a lost one's place. Never throws a wake off its way. */
  smallRestore?(workspace: CloudV2LifecycleWorkspace, sandboxId: string, runtimeSha256: string): Promise<void>;
  /** Once a day: how much the small saves hold in the storage. */
  reportSmallBackups?: () => Promise<void>;
  /** Non-secret boot settings, e.g. the relay URL and workspace id. */
  bootEnv(workspace: CloudV2Workspace, runtime?: CloudV2Runtime): Record<string, string> | Promise<Record<string, string>>;
  sandboxName(workspace: CloudV2Workspace): string;
  /** Checkpoints in object storage. Without them a stopped workspace has only
   * Boat's disk, which Boat deletes after 14 days. */
  checkpoints?: {
    storage: CloudV2CheckpointStorage;
    seal(key: Buffer, workspaceId: string, object: string): unknown;
    open(sealed: unknown, workspaceId: string, object: string): Buffer;
  };
  /** The base branch's GitHub head, recorded at creation; null when unknown. */
  remoteHead?(workspace: CloudV2LifecycleWorkspace): Promise<string | null>;
  /** A repository token, for a restore that must fetch or clone from GitHub. */
  /** `repository`: one of a workspace of several's repositories; the first without one. */
  githubToken?(workspace: CloudV2LifecycleWorkspace, repository?: string): Promise<{ token: string }>;
  authorizeWorkspace?(workspace: CloudV2LifecycleWorkspace): Promise<void>;
  assertExecution?(workspace: CloudV2LifecycleWorkspace): Promise<void>;
  claimExecutionRestore?(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<boolean>;
  /** A pending create's GitHub checks and its one-time source scope. */
  resolvePendingSource?(workspace: CloudV2Workspace): Promise<PendingSourceOutcome>;
  prepareRepository?(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void>;
  fixtureImage?(workspace: CloudV2LifecycleWorkspace): { from: null; prune: []; checkout: false } | undefined;
  /** A workspace of several repositories: every one after the first, for its checkpoint and restore. */
  repositories?(workspace: CloudV2LifecycleWorkspace): Promise<{ repository: string; checkoutFolder: string; baseBranch: string }[]>;
  /** C4: the repositories after the first and the submodules it fetched, in one statement (workspace-repositories.ts
   * workspaceCheckouts). Preferred to `repositories` when given. */
  checkouts?(workspace: CloudV2LifecycleWorkspace): Promise<WorkspaceCheckouts>;
  /** C4: a read-only token for one planned, non-public submodule (workspace-submodules.ts lifecycleSubmoduleToken). */
  submoduleToken?(workspace: CloudV2LifecycleWorkspace, repository: string): Promise<{ token: string }>;
  /** Cloud Computer builds share this loop; one runs at a time. `candidates: false` skips the candidate scans
   * (cleanup, retries, claims); work on its own timers still runs. */
  builds?: { tick(options?: CloudV2BuilderTick): Promise<void>; cleanup?(): Promise<void>; close?(): void };
  /** Ready copies (CloudV2Config.readyCopies): creates fork a repository's
   * stopped, set-up machine; their builds run beside Cloud Computer builds. */
  readyCopies?: Pick<CloudV2ReadyCopyForks<CloudV2LifecycleWorkspace>, "prepare" | "fetchBase">
    & Partial<Pick<CloudV2ReadyCopyForks<CloudV2LifecycleWorkspace>, "verify" | "verifyMachine" | "needs" | "look" | "bring">>;
  waitForReplacement?(id: string, organizationId: string, buildId: string): Promise<boolean>;
  readyCopyBuilds?: { tick(options?: { ifDue?: boolean }): Promise<void>; close?(): void };
  runtimeUpdates?: { tick(): Promise<void>; close(): void };
  recovery?: { start(): () => Promise<void> };
  executionActivations?: { tick(): Promise<void> };
  /** Gates an idle timer sweep's candidate scans (sweep-probe.ts). Without it every sweep is full. */
  sweepProbe?: Pick<CloudV2SweepProbe, "read">;
  /** Event scheduling: the provider-stop scan, checkpoint retry and maintenance wake run only when the probe finds work
   * for them (or on a full pass), not on every timer sweep. A full pass reads ready copies' due work before their tick. */
  probeClaims?: boolean;
  /** Retries a stop's failed checkpoint on a fork of the stopped VM. */
  checkpointRetry?: boolean;
  /** CLOUD_V2_FAST_WAKE_ENABLED: shorter retries, a worker that starts before its services are switched on, and for a
   * plain wake one command on the stored address (startAtOnce). */
  fastWake?: boolean;
  /** The version of the key `sealPortToken` seals with now. A stored address sealed with another is asked for again. */
  portKeyVersion?: number;
  /** Starts that wait for a place at Boat (start-queue.ts); shared with what starts our own upkeep. */
  startQueue?: CloudV2StartQueue;
  /** Holds creates and wakes that fail the same way across workspaces (wake-breaker.ts) instead of failing each one,
   * and alerts once. Needs the store's wakeSucceededSince to close on the first wake that succeeds. */
  wakeBreaker?: boolean;
  /** Moves recoverable failed workspaces (failure-retry.ts) to stopped without starting any machine, so the
   * person's next Start is an ordinary one. Needs the store's heal methods. */
  healFailed?: boolean;
  /** CLOUD_V2_SILENT_WORKER_STOP_ENABLED: stops a running workspace whose worker went silent with a message waiting
   * or a turn begun (store.ts cloudV2SilentWorkers) as the idle stop does, so the next wake boots a fresh worker. Needs the store's
   * silentWorkers and stopSilentWorker, and silentWorkerAbsent: without it nothing is stopped. */
  silentWorkerStop?: boolean;
  /** Whether nobody is home at a silent candidate's live worker route (silent-worker-probe.ts); false skips the stop. */
  silentWorkerAbsent?: (workspaceId: string) => Promise<boolean>;
  /** CLOUD_V2_RETENTION_ENABLED, with checkpoints configured: a stop probes instead of
   * uploading, and a smaller backup is taken later on a fork. Off, nothing here changes. */
  retention?: boolean;
  ageRemoval?: boolean;
  /** Retention's cap on backup forks per hour; CLOUD_V2_BACKUP_FORKS_PER_HOUR by default. */
  backupForksPerHour?: number;
  /** Retention S2's shared maintenance budget; CLOUD_V2_MAINTENANCE_PER_HOUR / _PER_DAY by default. */
  maintenancePerHour?: number;
  maintenancePerDay?: number;
  /** Retention: the stopped machine of the workspace's project's ready copy a restore may fork,
   * when it is laid out as this workspace is; null to create from the Cloud Computer. */
  restoreSource?(workspace: CloudV2LifecycleWorkspace): Promise<ReadyCopyRestoreSource | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** `error` carries the alert that a stop is left without a checkpoint. */
  logger?: Pick<Console, "warn"> & Partial<Pick<Console, "error">>;
  timing?: (record: CloudV2TimingRecord) => void;
};

/** Boat no longer has the VM, or deleted the disk of one stopped 14 days. */
function sandboxLost(error: unknown): boolean {
  return error instanceof BoatSnapshotExpiredError || (error instanceof CloudProviderError && error.code === "provider_not_found");
}

/** The checkpoint script's own step names; anything else the VM prints is not logged. */
const CHECKPOINT_STEPS: ReadonlySet<string> = new Set(["attachments", "bundle", "decrypt", "download", "encrypt", "environment", "files", "fingerprint", "gitdir", "ignored", "marker", "node", "objects", "pack", "refs", "remotes", "repository", "sessions", "start", "stash", "submodule", "turns", "upload", "upstream", "worktree"]);
const checkpointError = (code: CloudV2CheckpointError) => Object.assign(new Error("checkpoint failed"), { code });
const checkpointCode = (error: unknown): CloudV2CheckpointError =>
  (CLOUD_V2_CHECKPOINT_ERRORS as readonly string[]).includes(errorCode(error)) ? errorCode(error) as CloudV2CheckpointError : "checkpoint_failed";
/** Boat refused before creating anything: its source is gone, the request was
 * invalid or not permitted, or Boat certified the refusal. */
const neverCreated = (error: unknown) => sandboxLost(error) || error instanceof BoatCreateRejectedError || error instanceof BoatForkRefusedError ||
  (error instanceof CloudProviderError && [400, 401, 402, 403, 422].includes(error.httpStatus ?? 0));
/** With no place for a fork there is none for a create either: a person's restore keeps its ready copy and waits. */
const forkGone = (error: unknown) => neverCreated(error) && !(error instanceof CloudProviderError && error.startRefused);
const createRefused = (error: unknown): error is CloudProviderError =>
  error instanceof CloudProviderError && !error.retryable && (error.httpStatus === 400 || error.httpStatus === 422);
/** One key per attempt: a replay returns that attempt's fork, never a second one. */
const forkKey = (workspaceId: string, attempt: string) => `checkpoint:${workspaceId}:${attempt}`;
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** The workspace branch from GitHub's, read with the authorization header on stdin.
 * Exit 2 from ls-remote is GitHub's "no such branch": the worker creates it from the base. */
export function restoreBranchCommand(checkoutPath: string, branch: string, fromClone = false): string {
  const q = shellQuote, ref = `refs/heads/${branch}`;
  const remoteRef = `refs/remotes/origin/${branch}`;
  return `bash -c ${q([
    "set -eu",
    ...(fromClone ? [] : ["IFS= read -r ZEROS_GITHUB_AUTH_HEADER", "export ZEROS_GITHUB_AUTH_HEADER GIT_TERMINAL_PROMPT=0"]),
    `cd -- ${q(checkoutPath)}`,
    `if git show-ref --verify --quiet ${q(ref)}; then exit 0; fi`,
    ...(fromClone ? [`if ! git show-ref --verify --quiet ${q(remoteRef)}; then exit 0; fi`] : [
      `status=0; git --config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER ls-remote --exit-code origin ${q(ref)} >/dev/null 2>&1 || status=$?`,
      "if [ \"$status\" -eq 2 ]; then exit 0; fi",
      "[ \"$status\" -eq 0 ]",
      `git --config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER fetch --quiet origin ${q(`+${ref}:${remoteRef}`)}`,
    ]),
    `git branch --no-track -- ${q(branch)} ${q(remoteRef)}`,
  ].join("\n"))}`;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code) ? code : "provider_request_failed";
}

/** `/home/user/<owner>/<name>`, with no `.` or `..` segment. */
const CHECKOUT_PATH = /^\/home\/user(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]{1,100}){2}$/;
const READ_ONLY_GIT = "GIT_OPTIONAL_LOCKS=0 timeout 60 git -c core.fsmonitor=false -c core.hooksPath=/dev/null";
/** A create's VM restores its disk lazily from the Cloud Computer snapshot, and
 * the restore gives every file a new inode. On fresh VMs with Withso/zeros,
 * the first pack read took ~3 s and `git switch` 3.3–3.7 s cold, versus 0.55 s
 * once the trees and every file's stat were read. Started detached when the VM
 * is ready, as the VM user, so it overlaps the rest of the create and the
 * worker's boot. Read-only: no index lock, submodule, fsmonitor or hook, so it
 * cannot collide with the worker's own checkout. Null for an unusual path. */
export function checkoutWarmupCommand(checkoutPath: string): string | null {
  if (!CHECKOUT_PATH.test(checkoutPath)) return null;
  return `cd -- '${checkoutPath}' && { setsid nohup sh -c '${CHECKOUT_WARMUP_SCRIPT}' >/dev/null 2>&1 </dev/null & } ; echo started`;
}
/** Run in the checkout. Compared by mtime and size alone, restored files stay
 * clean, so `diff-files --quiet` visits every file instead of the first; on
 * Zeros Dev only this variant brought the switch down to ~0.6 s. A racily
 * clean entry gets a content comparison, which for LFS starts git-lfs's clean
 * filter. That writes nothing persistent (checkout-warmup.test.ts). */
export const CHECKOUT_WARMUP_SCRIPT = `${READ_ONLY_GIT} ls-tree -r -z HEAD >/dev/null 2>&1 & ` +
  `${READ_ONLY_GIT} -c core.checkStat=minimal -c core.trustctime=false diff-files --quiet --ignore-submodules >/dev/null 2>&1; wait`;

const SIGN_IN_DIRECTORY = CLOUD_V2_WORKER_TOKEN_PATH.slice(0, CLOUD_V2_WORKER_TOKEN_PATH.lastIndexOf("/"));
/** The credential and the boot settings as base64, checked before either can reach a shell. */
function signInFiles(token: string, bootEnv: Readonly<Record<string, string>>, fastWake: boolean): { credential: string; settings: string } {
  if (!/^zw2w_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid worker token");
  for (const [name, value] of Object.entries(bootEnv))
    if (!["CLOUD_V2_API_URL", "CLOUD_V2_RUNTIME_SHA256", "ZEROS_WORKSPACE_ID", "CLOUD_V2_LINK_SCHEME"].includes(name) || !/^[\x21-\x7e]{1,2048}$/.test(value)) throw new Error("Invalid worker boot setting");
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
  return { credential: b64(token), settings: b64(Object.entries(bootEnv).map(([name, value]) => `${name}=${value}\n`).join("") + (fastWake ? "CLOUD_V2_FAST_WAKE_ENABLED=true\n" : "")) };
}
/** A start's number is how many stops came before it: higher for every start of a workspace. */
const signInNumber = (workspace: { stopGeneration: string }, twoCommands = false) => String(BigInt(workspace.stopGeneration) * 2n + (twoCommands ? 1n : 0n));
function writeSignInNumber(number: string, started = ""): string {
  if (!/^\d{1,18}$/.test(number)) throw new Error("Invalid sign-in number");
  return `printf '%s\\n' ${started ? `'${number} ${started}'` : number} > ${SIGN_IN_NUMBER}.tmp && mv -f ${SIGN_IN_NUMBER}.tmp ${SIGN_IN_NUMBER}`;
}

// Run the first restart directly. Only a refusal starts another process. The retries
// share one deadline and the original sign-in's lock. Preserve the first exit even
// when timeout interrupts a later systemctl.
const restartWorker = `sudo -n systemctl restart zeros-worker.service || {
  first=$?
  timeout -k 1s 5s sh -c '
    n=1
    for pause in 0.25 0.5 0.75 1.25 1.75; do
      sleep "$pause" || exit 1
      n=$((n + 1))
      echo "zeros-restart-retry-$n-$1"
      sudo -n systemctl restart zeros-worker.service && exit 0
    done
    exit 1
  ' retry "$first" || (exit "$first")
}`;

/** Only closed markers cross the machine boundary into logs and start records. */
function workerRestart(result: CloudV2CommandResult): WorkerRestart {
  const code = Number(/^zeros-restart-failed-([1-9]\d{0,2})$/m.exec(result.stdout)?.[1]);
  const failed = code > 0 && code <= 255;
  const worked = !result.timedOut && result.exitCode === 0 && /^zeros-(?:worker-started|wake-started-(?:pin|kept))$/m.test(result.stdout);
  const retry = [...result.stdout.matchAll(/^zeros-restart-retry-([2-6])-([1-9]\d{0,2})\r?$/gm)].at(-1);
  const attempts = retry && Number(retry[2]) <= 255
    ? { restartAttempts: Number(retry[1]), restartFirstExit: Number(retry[2]) } : { restartAttempts: 1 };
  if (failed) return { restart: "failed", restartFailure: `systemctl_exit_${code}`, ...attempts, restartFirstExit: code };
  if (worked) return { restart: "worked", ...attempts };
  // A replay can find the worker already running. No restart happened on this call.
  return { restart: !result.timedOut && result.exitCode === 0 && /^zeros-wake-running-(?:pin|kept)$/m.test(result.stdout)
    ? "worked" : "unknown" };
}

function wakeFallback(result: CloudV2CommandResult, restart: WorkerRestart): WakeFallback {
  if (result.timedOut) return "timeout";
  if (restart.restart === "failed") return "restart_failed";
  if (result.exitCode !== 0) return "exit";
  if (/^zeros-wake-install$/m.test(result.stdout)) return "install";
  if (/^zeros-wake-late$/m.test(result.stdout)) return "late";
  return "unknown";
}

/** Writes the worker credential and its boot settings owner-only, re-enables
 * the unit a stop disabled so a reboot keeps it, then restarts the worker.
 * Values are single-quoted base64 literals the shell never expands. Boat's
 * sandbox environment does not reach systemd, so the boot settings travel with
 * the credential. With `later` (a plain wake, CLOUD_V2_FAST_WAKE_ENABLED) the
 * worker starts first; its unit and the watchdog are switched on behind it.
 * It never looks at the number it writes: no number may block a start. */
export function deliverWorkerTokenCommand(token: string, bootEnv: Readonly<Record<string, string>> = {}, later?: { watchdog: boolean; number: string; wake?: boolean }, report = !!later): string {
  const dir = SIGN_IN_DIRECTORY, { credential, settings } = signInFiles(token, bootEnv, later?.wake === true);
  return `(exec 9</opt/zeros/runtime/.install.lock && flock -x 9 && umask 077 && mkdir -p ${dir} && chmod 700 ${dir} && ` +
    `sudo -n rm -f /opt/zeros/worker-runtime.env && ` +
    (later ? `${writeSignInNumber(later.number)} && ` : "") +
    `printf %s '${settings}' | base64 -d > ${CLOUD_V2_WORKER_ENV_PATH}.tmp && mv -f ${CLOUD_V2_WORKER_ENV_PATH}.tmp ${CLOUD_V2_WORKER_ENV_PATH} && ` +
    `printf %s '${credential}' | base64 -d > ${CLOUD_V2_WORKER_TOKEN_PATH}.tmp && mv -f ${CLOUD_V2_WORKER_TOKEN_PATH}.tmp ${CLOUD_V2_WORKER_TOKEN_PATH} && ` +
    (later ? `{ [ ! -e ${SERVICES_PENDING} ] || echo ${SERVICES_UNFINISHED}; } && : > ${SERVICES_PENDING} && `
      : `(systemctl is-enabled --quiet zeros-worker.service || sudo -n systemctl enable zeros-worker.service >/dev/null 2>&1 || true) && `) +
    // Each delivery gets a fresh start limit, so a worker the unit stopped retrying starts again.
    `(sudo -n systemctl reset-failed zeros-worker.service >/dev/null 2>&1 || true) && ` +
    // Boat answered at once for a detached child in braces with an echo behind it, and late for a trailing `&`.
    (report ? `if ${restartWorker}; then ` +
      (later ? `${switchOnLater(SERVICES_PENDING, later.watchdog)} && ` : "") +
      "echo zeros-worker-started; else echo zeros-restart-failed-$?; fi)"
      : "(sudo -n systemctl restart zeros-worker.service || true))");
}

/** A plain wake's first try (CLOUD_V2_FAST_WAKE_ENABLED): the runtime check, the sign-in and the start in one command,
 * under one hold of the install lock. The runtime on the disk decides the boot settings: one version never starts with
 * the other's. Prints one of
 * - `zeros-wake-started-pin|kept`: signed in and started;
 * - `zeros-wake-running-pin|kept`: this very sign-in is there and the worker runs, so an answer was lost: nothing done;
 * - `zeros-wake-install`: no runtime in place, nothing written;
 * - `zeros-wake-late`: a later delivery was here first, nothing written. */
export function wakeWorkerCommand(input: { token: string; number: string; sha256: string; bootEnv: Readonly<Record<string, string>>;
  kept?: { sha256: string; bootEnv: Readonly<Record<string, string>> }; publicKeys?: readonly string[]; watchdog: boolean }): string {
  const { number } = input, { credential, settings } = signInFiles(input.token, input.bootEnv, true);
  const runtime = runtimeVersionSteps({ sha256: input.sha256, ...(input.kept ? { keep: input.kept.sha256 } : {}), ...(input.publicKeys ? { publicKeys: input.publicKeys } : {}) },
    "echo zeros-wake-install; exit 0");
  const script = [
    "set -eu",
    ...runtime.lock,
    `last=; started=; if [ -f ${SIGN_IN_NUMBER} ]; then read -r last started < ${SIGN_IN_NUMBER} || true; fi`,
    // No number, or one that cannot be read, compares as an error and so never blocks a start.
    `if [ "$last" -gt ${number} ] 2>/dev/null; then echo zeros-wake-late; exit 0; fi`,
    ...runtime.version,
    WORKER_RUNNING,
    `credential=$(printf %s '${credential}' | base64 -d)`,
    // `started` follows the restart: a worker still running from before never read this sign-in.
    `if [ "$last $started" = '${number} started' ] && [ "$(cat ${CLOUD_V2_WORKER_TOKEN_PATH} 2>/dev/null || true)" = "$credential" ] && running; then`,
    '  echo "zeros-wake-running-$version"; exit 0',
    "fi",
    `settings='${settings}'`,
    ...(input.kept ? [`if [ "$version" = kept ]; then settings='${signInFiles(input.token, input.kept.bootEnv, true).settings}'; fi`] : []),
    `umask 077; mkdir -p ${SIGN_IN_DIRECTORY}; chmod 700 ${SIGN_IN_DIRECTORY}`,
    // Each write its own command, never part of an `&&` list: under set -e, bash goes on past a failure there.
    ...writeSignInNumber(number).split(" && "),
    `printf %s "$settings" | base64 -d > ${CLOUD_V2_WORKER_ENV_PATH}.tmp`, `mv -f ${CLOUD_V2_WORKER_ENV_PATH}.tmp ${CLOUD_V2_WORKER_ENV_PATH}`,
    `printf %s "$credential" > ${CLOUD_V2_WORKER_TOKEN_PATH}.tmp`, `mv -f ${CLOUD_V2_WORKER_TOKEN_PATH}.tmp ${CLOUD_V2_WORKER_TOKEN_PATH}`,
    `if [ -e ${SERVICES_PENDING} ]; then echo ${SERVICES_UNFINISHED}; fi`, `: > ${SERVICES_PENDING}`,
    "sudo -n systemctl reset-failed zeros-worker.service >/dev/null 2>&1 || true",
    `${restartWorker} || { rc=$?; echo "zeros-restart-failed-$rc"; exit "$rc"; }`,
    ...writeSignInNumber(number, "started").split(" && "),
    switchOnLater(SERVICES_PENDING, input.watchdog),
    'echo "zeros-wake-started-$version"',
  ].join("\n");
  return `bash -c '${script.replace(/'/g, "'\\''")}'`;
}

/** The sweep probe's terms for the lease scan and the failed-workspace heal scan, from their statements' sources. */
export function cloudV2LeasesDueTerm(now: Date): SqlFragment {
  return anyRow([cloudV2LeasesDue(SqlFragment.timestamp(new Date(now.getTime() - LEASE_RENEW_MS)))]);
}
export function cloudV2HealDueTerm(now: Date): SqlFragment {
  return anyRow([cloudV2HealCandidates(SqlFragment.timestamp(new Date(now.getTime() - CLOUD_V2_HEAL_AFTER_MS)))]);
}

/** The sweep probe's terms for the three scans a timer sweep ran every minute whatever was due (event scheduling): each a
 * superset of what its claim may take, from the claim's own source. */
export const cloudV2ProviderStopDueTerm = (): SqlFragment => anyRow([CLOUD_V2_PROVIDER_STOP_SUSPECTS]);
export function cloudV2CheckpointRetryDueTerm(retention: boolean): SqlFragment {
  return anyRow([cloudV2CheckpointRetryDue({ firstDelayMs: SqlFragment.integer(retention ? CLOUD_V2_BACKUP_DELAY_MS : RETRY_FIRST_MS, 0, Number.MAX_SAFE_INTEGER),
    windowMs: SqlFragment.integer(CLOUD_V2_CHECKPOINT_RETRY_WINDOW_MS, 0, Number.MAX_SAFE_INTEGER), retention: SqlFragment.boolean(retention), budgets: sql`true` })]);
}
export const cloudV2MaintenanceWakeDueTerm = (): SqlFragment =>
  anyRow([cloudV2MaintenanceWakeDue(SqlFragment.integer(CLOUD_V2_MAINTENANCE_STALE_MS, 0, Number.MAX_SAFE_INTEGER))]);

/** Whether lifecycle admission has anything to do at `now`: an activation step, a runtime handoff, a wake, an idle
 * stop or a claim. The sweep probe's expression, from the same sources those statements use. */
export function cloudV2LifecycleDue(now: Date, agentProgress = false, previewBotHomes = false, programActivity = false): SqlFragment {
  return anyRow([CLOUD_EXECUTION_ACTIVATIONS_DUE, CLOUD_RUNTIME_HANDOFFS_PENDING,
    sql`FROM cloud_v2_workspaces w WHERE ${cloudV2PromptWakePending(previewBotHomes)}`,
    cloudV2IdleWorkspaces(SqlFragment.timestamp(new Date(now.getTime() - CLOUD_V2_IDLE_STOP_MS)), agentProgress, programActivity),
    cloudV2ClaimableWorkspaces(sql`ARRAY['creating','starting','stopping','deleting']::text[]`, sql`ARRAY[]::uuid[]`)]);
}

export class CloudV2Lifecycle {
  private timer: NodeJS.Timeout | null = null;
  private readonly helloTimers = new Set<NodeJS.Timeout>();
  private readonly checkingHello = new Set<Promise<void>>();
  /** Only admission is serialized; provider calls run in separate slots. */
  private running: Promise<void> | null = null;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly stopping = new Set<string>();
  /** A restore begun in this step, until the same step applies its checkpoint. */
  private readonly recordedRestores = new Map<string, CloudV2RestoreCreate>();

  constructor(private readonly deps: CloudV2LifecycleDeps, private readonly intervalMs = 2_000) {
    this.breaker = deps.wakeBreaker ? new CloudV2WakeBreaker() : null;
    this.queue = deps.startQueue ?? new CloudV2StartQueue();
  }

  start(): () => Promise<void> {
    this.started = true; this.stopped = false;
    const stopRecovery = this.deps.recovery?.start();
    this.schedule(this.intervalMs);
    return async () => {
      this.stopped = true;
      const recoveryStopped = stopRecovery?.();
      this.deps.runtimeUpdates?.close();
      this.deps.builds?.close?.();
      this.deps.readyCopyBuilds?.close?.();
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      for (const timer of this.helloTimers) clearTimeout(timer);
      this.helloTimers.clear();
      await Promise.all(this.checkingHello);
      await this.running;
      await Promise.all(this.inFlight.values());
      await this.renewing;
      await this.retrying;
      await this.maintaining;
      await this.archiving;
      await this.healing;
      await this.building;
      await this.copying;
      await this.cleaning;
      await this.silentScan;
      await recoveryStopped;
    };
  }

  private get retention(): boolean { return this.deps.retention === true && !!this.deps.checkpoints; }

  private started = false;
  private stopped = false;
  private sweeping = false;
  private woken = false;
  /** The first sweep or a reconnect: the next timer sweep runs every category. */
  private fullRequested = true;
  /** A step ended during the sweep: the next one follows within the interval. */
  private settledDuringSweep = false;
  private timerAt: number | null = null;
  private lastFullSweep = -Infinity;
  /** The probe found no lifecycle work, so the lifecycle deadline it read (ms from `at`; null: none) stands for the sweep. */
  private probedNext: { ms: number | null; at: number } | null = null;

  /** Notices may have been lost (a reconnect): sweep every category now. */
  wake(): void {
    if (!this.started || this.stopped) return;
    this.fullRequested = true;
    this.notice();
  }

  /** A lifecycle row changed: sweep now, probing which categories are due, rather than at the next deadline. */
  notice(): void {
    if (!this.started || this.stopped) return;
    if (this.sweeping) this.woken = true;
    else this.schedule(0);
  }

  /** A step ended: its slot is free and its row may have moved, so a probed sweep follows within the interval
   * (coalescing steps that end together) and finds queued work, a wake after a stop and the row's new deadline. */
  private settled(): void {
    if (!this.started || this.stopped) return;
    if (this.sweeping) { this.settledDuringSweep = true; return; }
    if (this.timer && this.timerAt !== null && this.timerAt <= Date.now() + this.intervalMs) return;
    this.schedule(this.intervalMs);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = Date.now() + ms;
    this.timer = setTimeout(() => { this.timer = null; this.timerAt = null; void this.sweep(); }, ms);
    this.timer.unref();
  }

  private async sweep(): Promise<void> {
    this.sweeping = true;
    let next = this.intervalMs;
    try {
      const running = new Set([this.building, this.copying, this.cleaning, this.retrying, this.renewing, this.maintaining, this.archiving]);
      await this.poll(true);
      next = await this.nextSweep(running);
    } catch (error) {
      this.deps.logger?.warn(`[cloud-v2] lifecycle poll failed (${errorCode(error)})`);
    } finally { this.sweeping = false; }
    if (this.woken) { this.woken = false; next = 0; }
    if (this.settledDuringSweep) { this.settledDuringSweep = false; next = Math.min(next, this.intervalMs); }
    this.schedule(next);
  }

  /** A background task in progress keeps the fast cadence; otherwise the next due deferral, bounded by the idle sweep,
   * decides. A step in flight does not: its row's claim is a deadline, and its end sweeps (settled). */
  private async nextSweep(running: ReadonlySet<Promise<void> | null>): Promise<number> {
    const probed = this.probedNext;
    this.probedNext = null;
    const background = [this.building, this.copying, this.cleaning, this.retrying, this.renewing, this.maintaining, this.archiving, this.healing].filter(task => task !== null && !running.has(task));
    if (background.length) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled(background), new Promise(resolve => { timer = setTimeout(resolve, BACKGROUND_SETTLE_MS); })]);
      clearTimeout(timer);
    }
    if (this.building || this.copying || this.cleaning || this.retrying || this.renewing || this.maintaining || this.archiving || this.healing) return this.intervalMs;
    // With no row in a lifecycle state, any new deadline arrives with a state change and its notice. A deadline that
    // exists can be shortened by another replica's defer with no notice, so every sweep reads it: in the probe's own
    // statement when the sweep admitted no lifecycle work, otherwise after the admission that may have moved it. That
    // read counts only rows this process could claim: its own steps' rows, and rows queued behind its busy slots, are
    // swept again when a step ends (settled).
    const due = !probed ? await this.deps.store.nextLifecycleDue(this.claimable()) : probed.ms === null ? null : Math.max(0, probed.ms - (Date.now() - probed.at));
    // While starts wait for a place, one of them asks again at a known time.
    const asks = this.queue.nextIn(this.deps.now?.() ?? Date.now());
    return Math.min(IDLE_SWEEP_MS, Math.max(this.intervalMs, Math.min(due ?? IDLE_SWEEP_MS, asks ?? IDLE_SWEEP_MS)));
  }

  /** The states and rows a claim could take now, given the slots in use. */
  private claimable(): { states: CloudV2WorkspaceState[]; excludeIds: string[]; starts?: false } {
    const states: CloudV2WorkspaceState[] = this.inFlight.size >= CONCURRENCY ? []
      : ["creating", "starting", "deleting", ...this.stopping.size < STOPPING_SLOTS ? ["stopping" as const] : []];
    return { states, excludeIds: [...this.inFlight.keys()], ...(this.queue.starts(this.deps.now?.() ?? Date.now()) ? {} : { starts: false as const }) };
  }

  private building: Promise<void> | null = null;
  private copying: Promise<void> | null = null;
  private cleaning: Promise<void> | null = null;
  private lastPromptPrune = 0;
  private renewing: Promise<void> | null = null;
  private lastLeaseScan = -Infinity;
  private lastSilentWorkerScan = -Infinity;
  private silentScan: Promise<void> | null = null;
  /** Silent candidates whose probe gave no proof of absence (an answer, a timeout or an error), until when they are
   * left alone. */
  private readonly answered = new Map<string, number>();
  /** Where the next silent-worker scan continues (CloudV2Store.silentWorkers `after`), and the silence bound its
   * traversal began with, so workers that go silent later wait for the next traversal instead of extending this one. */
  private silentCursor: { after: string; before: Date } | undefined;
  /** When this process's current run of clean sweeps began: its first sweep, or the last failed or late one. */
  private cleanSince: number | null = null;
  private lastSweepAt: number | null = null;
  private retrying: Promise<void> | null = null;
  private maintaining: Promise<void> | null = null;
  private nextMaintenanceScan = -Infinity;
  private archiving: Promise<void> | null = null;
  private nextArchiveScan = -Infinity;
  private nextBacklogReport = -Infinity;
  private nextRetryScan = -Infinity;
  private lastProviderStopScan = -Infinity;
  private sizeScan: Promise<void> | null = null;
  private lastSizeScan = -Infinity;
  private providerStopScan: Promise<void> | null = null;
  private healing: Promise<void> | null = null;
  private readonly breaker: CloudV2WakeBreaker | null;
  private readonly queue: CloudV2StartQueue;
  private nextBreakerCheck = -Infinity;
  private nextHealScan = -Infinity;

  async tick(): Promise<void> {
    await this.poll();
    await this.silentScan;
    await Promise.all(this.inFlight.values());
    await this.retrying;
    await this.maintaining;
    await this.archiving;
    await this.healing;
  }

  private poll(scheduled = false): Promise<void> {
    return this.running ??= this.admit(scheduled).finally(() => { this.running = null; });
  }

  /** A timer sweep asks the probe which categories have due work, as does a notice's. The first sweep, a reconnect, the
   * periodic full pass or a probe failure runs them all. */
  private async due(now: number, scheduled: boolean): Promise<CloudV2SweepDue> {
    const probe = this.deps.sweepProbe;
    const full = !scheduled || !probe || this.fullRequested || now - this.lastFullSweep >= FULL_SWEEP_MS;
    // Cleared before the probe's await, so a reconnect arriving during it makes the next sweep full.
    if (scheduled) this.fullRequested = false;
    this.probedNext = null;
    if (!full) {
      try {
        const at = Date.now();
        const { due, lifecycleNextMs } = await probe.read(new Date(now));
        // A probe without the deadline term (undefined) leaves it to the read after the sweep.
        if (!due.lifecycle && lifecycleNextMs !== undefined) this.probedNext = { ms: lifecycleNextMs, at };
        return due;
      } catch (error) { this.cleanSince = now; this.deps.logger?.warn(`[cloud-v2] sweep probe failed (${errorCode(error)})`); }
    }
    return ALL_DUE;
  }

  private async admit(scheduled: boolean): Promise<void> {
    const now = this.deps.now?.() ?? Date.now();
    if (this.cleanSince === null || this.lastSweepAt !== null && now - this.lastSweepAt > SWEEP_PAUSE_MS) this.cleanSince = now;
    this.lastSweepAt = now;
    const due = await this.due(now, scheduled);
    // A pass that fails leaves the next sweep full; only a full pass that completes moves the fallback.
    try { await this.admitDue(now, due); } catch (error) { this.fullRequested = true; this.cleanSince = now; throw error; }
    if (due === ALL_DUE) this.lastFullSweep = now;
  }

  private async admitDue(now: number, due: CloudV2SweepDue): Promise<void> {
    if (due.lifecycle) {
      await this.deps.executionActivations?.tick();
      await this.deps.runtimeUpdates?.tick();
      await this.deps.prompts?.wakePending();
    }
    if (now - this.lastPromptPrune > 10 * 60_000) {
      await this.deps.prompts?.prune();
      await this.deps.pruneEnvironments?.();
      await this.deps.reportSmallBackups?.().catch(() => {});
      this.lastPromptPrune = now;
    }
    if (this.building && this.deps.builds?.cleanup && !this.cleaning)
      this.cleaning = this.deps.builds.cleanup().catch(() => {}).finally(() => { this.cleaning = null; });
    // A build can take many minutes; it never blocks workspace lifecycle steps.
    if (this.deps.builds && !this.building)
      this.building = (due === ALL_DUE ? this.deps.builds.tick() : this.deps.builds.tick({ candidates: due.computers, bases: due.bases, sharedBase: due.sharedBase, observedAt: now }))
        .catch(() => {}).finally(() => { this.building = null; });
    // A ready copy clones and sets up a whole repository; it never waits for, or holds up, a Cloud Computer build.
    if (this.deps.readyCopyBuilds && !this.copying && due.readyCopies)
      this.copying = (due === ALL_DUE && this.deps.probeClaims ? this.deps.readyCopyBuilds.tick({ ifDue: true }) : this.deps.readyCopyBuilds.tick())
        .catch(() => {}).finally(() => { this.copying = null; });
    // A probe that found none of a scan's work stands for that scan, as the lease and heal scans below.
    const probed = (category: "providerStop" | "checkpointRetry" | "maintenanceWake") => !this.deps.probeClaims || due[category];
    if (this.deps.machineSizes && !this.sizeScan && now - this.lastSizeScan >= MAINTENANCE_SCAN_MS) {
      this.lastSizeScan = now;
      this.sizeScan = this.deps.machineSizes.confirm().finally(() => { this.sizeScan = null; });
    }
    // Idle stop skips a workspace with pending messages; this finds the ones whose VM Boat stopped underneath them.
    if (this.deps.providerStop && !this.providerStopScan && now - this.lastProviderStopScan >= 60_000) {
      this.lastProviderStopScan = now;
      if (probed("providerStop")) this.providerStopScan = this.deps.providerStop.scan().catch(() => {}).finally(() => { this.providerStopScan = null; });
    }
    for (const idle of due.lifecycle ? await this.deps.store.idleSince(new Date(now - CLOUD_V2_IDLE_STOP_MS)) : []) {
      if (this.deps.stopIdle) await this.deps.stopIdle(idle.id, new Date(now - CLOUD_V2_IDLE_STOP_MS));
      else await this.deps.store.transition(idle.id, ["running"], "stopping");
    }
    // Pending work holds the idle stop open, and a worker that died leaves nothing else to act on it. A begun turn is
    // no provider stop suspect, so this runs once a minute whatever the probe found: one bounded statement, where a
    // probe term would run on every sweep. An outage of this process or its database loses healthy workers' busy
    // reports too, so it waits until this process has swept cleanly for the whole deadline. Its candidates' routes are
    // dialed beside the sweep, never holding it.
    if (this.deps.silentWorkerStop && this.deps.silentWorkerAbsent && !this.silentScan && now - this.lastSilentWorkerScan >= MAINTENANCE_SCAN_MS
        && this.cleanSince !== null && now - this.cleanSince >= CLOUD_V2_SILENT_WORKER_MS) {
      this.lastSilentWorkerScan = now;
      this.silentScan = this.stopSilentWorkers(now, this.deps.silentWorkerAbsent).catch(error => {
        this.cleanSince = this.deps.now?.() ?? Date.now();
        this.deps.logger?.warn(`[cloud-v2] silent worker scan failed (${errorCode(error)})`);
      }).finally(() => { this.silentScan = null; });
    }
    // A probe that found no lease or heal work stands for that minute's scan, as a scan that found nothing does: a woken
    // pass inside the minute skips it. It counts only where the scan itself could have run.
    if (!this.renewing && now - this.lastLeaseScan >= MAINTENANCE_SCAN_MS) {
      this.lastLeaseScan = now;
      if (due.leases) this.renewing = this.renewLeases(now)
        .catch(error => this.deps.logger?.warn(`[cloud-v2] lease scan failed (${errorCode(error)})`))
        .finally(() => { this.renewing = null; });
    }
    await this.checkBreaker(now);
    const slots = CONCURRENCY - this.inFlight.size;
    if (slots <= 0) return;
    const starts = this.queue.starts(now);
    // While somebody waits for a place, each look also writes down who came since.
    if (due.lifecycle || starts !== Infinity) {
      // Creates, wakes and deletions first; stops then take at most their own slots.
      const served = this.queue.lastServed;
      const claimed = await this.deps.store.claimPending(slots, LEASE_MS, [...this.inFlight.keys()], ["creating", "starting", "deleting"],
        ...(starts === Infinity && !served.length ? [] : [{ starts, served }]));
      const asking = claimed.filter(row => row.needsStart);
      for (const row of asking) this.queue.served(row.organizationId);
      // After a refusal one start asks for all. One whose hour is over only ends.
      const one = starts === 1 && asking.find(row => !this.waitOver(row, now));
      if (one) this.queue.asks(one.id, now);
      this.admitClaimed(claimed, now);
      const stopSlots = Math.min(CONCURRENCY - this.inFlight.size, STOPPING_SLOTS - this.stopping.size);
      if (stopSlots > 0) this.admitClaimed(await this.deps.store.claimPending(stopSlots, LEASE_MS, [...this.inFlight.keys()], ["stopping"]), now);
    }
    // One retry at a time, only with a slot to spare, and never in a slot: a
    // fork runs for minutes and nobody is waiting for it.
    let retryStarted: Promise<void> | null = null;
    if ((this.deps.checkpointRetry || this.retention) && this.deps.checkpoints && !this.retrying && !this.maintaining && now >= this.nextRetryScan && this.inFlight.size < CONCURRENCY) {
      this.nextRetryScan = now + MAINTENANCE_SCAN_MS;
      if (probed("checkpointRetry")) this.retrying = this.retryCheckpoint()
        // Another one may be due at once; otherwise wait for the next scan.
        .then(claimed => { if (claimed) this.nextRetryScan = -Infinity; })
        .catch(error => this.deps.logger?.warn(`[cloud-v2] checkpoint retry step failed (${errorCode(error)})`))
        .finally(() => { this.retrying = null; });
      retryStarted = this.retrying;
    }
    // Retention S2: one maintenance wake at a time, only with two slots to spare, so creates and
    // user wakes always go first. A claimed wake looks for the next at once.
    // Never beside a backup retry: one would resume the machine the other is forking or inspecting. A
    // retry started in this same pass runs first and the wake follows it, so neither lane starves.
    if (this.retention && !this.maintaining && (!this.retrying || this.retrying === retryStarted) && now >= this.nextMaintenanceScan && this.inFlight.size <= CONCURRENCY - 2) {
      this.nextMaintenanceScan = now + MAINTENANCE_SCAN_MS;
      const after = retryStarted ?? Promise.resolve();
      if (probed("maintenanceWake")) this.maintaining = after.then(() => this.maintenanceWake())
        .then(claimed => { if (claimed) this.nextMaintenanceScan = -Infinity; })
        .then(() => this.reportBacklog(now))
        .catch(error => this.deps.logger?.warn(`[cloud-v2] maintenance wake step failed (${errorCode(error)})`))
        .finally(() => { this.maintaining = null; });
    }
    // Outside the slots, one workspace at a time: a heal waits for Boat to archive a machine, and nobody waits for it.
    if (this.deps.healFailed && !this.healing && now >= this.nextHealScan) {
      this.nextHealScan = now + MAINTENANCE_SCAN_MS;
      if (due.heal) this.healing = this.healFailedWorkspaces(now)
        .catch(error => this.deps.logger?.warn(`[cloud-v2] failed workspace heal scan failed (${errorCode(error)})`))
        .finally(() => { this.healing = null; });
    }
    // Retention S3, hourly and outside the slots: a departed member's private workspaces (whatever the
    // switch), then the 30-day clocks and the automatic archive. Nothing here touches a machine; a running
    // archived workspace stops through the ordinary stopping step.
    if (!this.archiving && now >= this.nextArchiveScan) {
      this.nextArchiveScan = now + CLOUD_V2_ARCHIVE_SCAN_MS;
      this.archiving = this.archiveScan()
        .catch(error => this.deps.logger?.warn(`[cloud-v2] archive scan failed (${errorCode(error)})`))
        .finally(() => { this.archiving = null; });
    }
  }

  private admitClaimed(claimed: (CloudV2LifecycleWorkspace & { attempts: number })[], now: number): void {
    for (const workspace of claimed) {
      if (this.inFlight.has(workspace.id) || this.inFlight.size >= CONCURRENCY) continue;
      if (workspace.state === "stopping") {
        if (this.stopping.size >= STOPPING_SLOTS) continue;
        this.stopping.add(workspace.id);
      }
      const step = this.runStep(workspace, now)
        // A failed retry write must not escape an unobserved background promise.
        .catch(error => this.deps.logger?.warn(`[cloud-v2] lifecycle retry failed (${errorCode(error)})`))
        .finally(() => { this.inFlight.delete(workspace.id); this.stopping.delete(workspace.id); this.queue.ended(workspace.id); this.settled(); });
      this.inFlight.set(workspace.id, step);
    }
  }

  /** The database finds the rare silent candidates; each (at most a batch, dialed together) is stopped only when its
   * route clearly has nobody home, then rechecked against the database under the row lock. */
  private async stopSilentWorkers(now: number, absent: (workspaceId: string) => Promise<boolean>): Promise<void> {
    const store = this.deps.store;
    const { silentWorkers, stopSilentWorker } = store;
    if (!silentWorkers || !stopSilentWorker) return;
    for (const [id, until] of this.answered) if (until <= now) this.answered.delete(id);
    const before = new Date(now - CLOUD_V2_SILENT_WORKER_MS);
    // Each scan continues past the last candidate it took, within the population silent when its traversal began; a
    // short batch starts the next from the oldest. Every candidate is probed within a bounded number of scans however
    // many stay inconclusive or keep arriving.
    const bound = this.silentCursor?.before ?? before;
    const candidates = (await silentWorkers.call(store, bound, SILENT_WORKER_BATCH, [...this.answered.keys()], this.silentCursor?.after))
      .filter(candidate => !this.answered.has(candidate.id));
    this.silentCursor = candidates.length < SILENT_WORKER_BATCH ? undefined : { after: candidates.at(-1)!.cursor, before: bound };
    await Promise.all(candidates.map(async candidate => {
      if (!await absent(candidate.id).catch(() => false)) {
        if (this.answered.size < 1024) this.answered.set(candidate.id, now + SILENT_WORKER_ANSWERED_MS);
        return;
      }
      if (this.stopped || !await stopSilentWorker.call(store, candidate.id, before)) return;
      this.deps.logger?.warn("[cloud-v2] silent worker stop", { workspaceId: candidate.id.slice(0, 8), reason: "worker_silent",
        pending: candidate.pending, silentSeconds: Math.max(0, Math.round((now - Date.parse(candidate.silentSince)) / 1000)) });
    }));
  }

  private async renewLeases(now: number): Promise<void> {
    const { store, compute } = this.deps;
    const workspaces = await store.leasesDue(new Date(now - LEASE_RENEW_MS), CONCURRENCY);
    await Promise.all(workspaces.map(async workspace => {
      if (!workspace.boatSandboxId) return;
      const renewedAt = new Date(this.deps.now?.() ?? Date.now());
      try {
        await compute.extendLease(workspace.boatSandboxId, CLOUD_V2_LEASE_SECONDS);
        await store.markLeaseRenewed(workspace.id, workspace.boatSandboxId, renewedAt);
      } catch (error) { this.deps.logger?.warn(`[cloud-v2] lease renewal failed (${errorCode(error)})`); }
    }));
  }

  private async runStep(workspace: CloudV2LifecycleWorkspace & { attempts: number }, now: number): Promise<void> {
    try {
      if (workspace.state === "creating" || workspace.state === "starting") {
        this.deps.starts?.begin(workspace);
        await this.measure(workspace, "total", () => this.step(workspace, now));
      } else await this.step(workspace, now);
    } catch (error) {
      const code = errorCode(error);
      // Boat's status tells a refused request (4xx) from an outage (5xx); the closed code alone hid which.
      const status = error instanceof CloudProviderError && error.httpStatus ? ` status=${error.httpStatus}` : "";
      this.deps.logger?.warn(`[cloud-v2] ${workspace.state} step failed (${code}${status})`);
      const booting = workspace.state === "creating" || workspace.state === "starting";
      // When it failed, not when it was admitted: a provider call can take minutes, past the breaker's window.
      const stamped = error && typeof error === "object" ? (error as Record<symbol, unknown>)[FAILED_AT] : undefined;
      const failedAt = typeof stamped === "number" ? stamped : this.deps.now?.() ?? Date.now();
      // No place at Boat, or too many starts: not this start's failure. It waits its turn, for up to an hour.
      const refused = booting && error instanceof CloudProviderError && error.startRefused;
      const waitMs = refused ? (error as CloudProviderError).retryAfterMs ?? CLOUD_V2_START_RETRY_MS : 0;
      const left = refused ? this.queue.refused(workspace, failedAt, waitMs, this.waitsSince(workspace, failedAt) ?? failedAt) + CLOUD_V2_START_WAIT_MS - failedAt : 0;
      if (booting && !refused) this.recordBootFailure(workspace.id, code, `${code}${status}`, failedAt);
      // Held at any attempt, not only the last: a wake deferred while open needs the fresh window after the close too.
      const held = booting && !refused && this.held(workspace, [`${code}${status}`], failedAt);
      // A late step cannot finalize a newer stop or a newly recorded VM.
      const fence = workspace.state === "stopping" ? { stopGeneration: workspace.stopGeneration }
        : workspace.state === "deleting" ? { expectedSandboxId: workspace.boatSandboxId } : {};
      if ((code === "cloud_source_checkout_failed" || code === "github_access_required") && (workspace.state === "creating" || workspace.state === "starting")) {
        await this.deps.store.transition(workspace.id, [workspace.state], "failed", { errorCode: code });
      } else if (left > 0) {
        await this.deps.store.defer(workspace.id, workspace.state, Math.min(waitMs, left), { failure: true, waits: true });
      } else if (refused || workspace.attempts >= MAX_ATTEMPTS && !held) {
        // A restore that gives up keeps its checkpoint; Start tries again.
        const restore = workspace.state === "starting" && workspace.restorePending && code !== "provider_loss_unconfirmed" && !(CLOUD_V2_CHECKPOINT_ERRORS as readonly string[]).includes(code);
        await this.deps.store.transition(workspace.id, [workspace.state], "failed", { errorCode: restore ? "checkpoint_restore_failed" : code, ...fence });
      }
      else await this.deps.store.defer(workspace.id, workspace.state, Math.min(5_000 * 2 ** workspace.attempts, 5 * 60_000), { failure: true, ...fence });
    }
  }

  private async step(workspace: CloudV2LifecycleWorkspace & { attempts: number }, now: number): Promise<void> {
    const { store, compute } = this.deps;
    const projectless = workspace.botParent?.projectless === true;
    if (projectless && (workspace.state === "creating" || workspace.state === "starting") &&
        (!this.deps.authorizeWorkspace || !workspace.creatorUserId || workspace.privateOwnerUserId !== workspace.creatorUserId ||
         !workspace.computerBuildId || workspace.projectId || workspace.executionIntent || workspace.executionTransitionId || workspace.recoveryAttemptId ||
         workspace.sourcePending || workspace.sourceExisting || workspace.baseCommit || workspace.folder || workspace.checkoutFolder ||
         workspace.repository !== "bot" || workspace.branch !== "bot" || workspace.baseBranch !== "bot" ||
         workspace.restorePending || workspace.checkpoint || workspace.submoduleFetches || workspace.submodulesUnrestored?.length ||
         workspace.archiveScrub === "backup")) {
      await store.transition(workspace.id, [workspace.state], "failed", { errorCode: "bot_binding_changed", revoke: true,
        expectedSandboxId: workspace.boatSandboxId, stopGeneration: workspace.stopGeneration });
      return;
    }
    if (workspace.state === "creating" && workspace.sourcePending) {
      // A create that returned before its GitHub checks: they run here, before
      // any VM exists. The database refuses a sandbox while it is pending.
      if (now - Date.parse(workspace.createdAt) > BOOT_DEADLINE_MS) {
        await store.transition(workspace.id, ["creating"], "failed", { errorCode: "worker_boot_timeout" });
        return;
      }
      const outcome = this.deps.resolvePendingSource
        ? await this.measure(workspace, "source_resolve", () => this.deps.resolvePendingSource!(workspace))
        : { errorCode: "cloud_source_pending_unsupported" };
      if ("skipped" in outcome) return;
      if ("errorCode" in outcome) {
        await store.transition(workspace.id, ["creating"], "failed", { errorCode: outcome.errorCode });
        return;
      }
      const { sourcePending: _resolved, ...rest } = workspace;
      workspace = { ...rest, baseCommit: workspace.baseCommit ?? outcome.baseCommit };
    }
    if ((workspace.state === "creating" || workspace.state === "starting") && this.deps.authorizeWorkspace)
      await this.measure(workspace, "source_authorize", () => this.deps.authorizeWorkspace!(workspace));
    switch (workspace.state) {
      case "creating": {
        // Ready copies: a base being prepared for this create. It waits ("Preparing the Cloud Computer…"), and its boot
        // deadline counts from when that base went live.
        // Before any machine is made for it: archived meanwhile (a member who left), or its creator lost cloud (left,
        // or Pro ended in a Personal organization), and it gives up, plainly, with none made.
        const changed = workspace.preparing ? await store.deferredCreateChange?.(workspace.id) : null;
        if (changed) {
          await store.transition(workspace.id, ["creating"], "failed", { errorCode: changed === "archived" ? "cloud_create_archived" : "cloud_creator_access_lost" });
          return;
        }
        const base = workspace.preparing ? await store.workspaceBuildWait?.(workspace.id) : null;
        if (base && (base.state === "queued" || base.state === "building")) {
          if (now - Date.parse(workspace.createdAt) > BASE_WAIT_DEADLINE_MS) {
            await store.transition(workspace.id, ["creating"], "failed", { errorCode: "cloud_computer_preparation_failed" });
            return;
          }
          await store.defer(workspace.id, "creating", BASE_WAIT_POLL_MS);
          return;
        }
        if (workspace.preparing) await store.baseWaitOver?.(workspace.id);
        // From the create, or from the tick that saw its base live (this one, or the one kept in the row): never from
        // the base's own finish, which a lifecycle that was down or behind may see long after.
        if (await this.waitsForPlace(workspace, now)) return;
        if (this.waitsSince(workspace, now) === undefined && this.bootExpired(workspace, this.bootFrom(workspace, now), now)) {
          await store.transition(workspace.id, ["creating"], "failed", { errorCode: "worker_boot_timeout" });
          return;
        }
        const boot = await this.boot(workspace);
        this.deps.starts?.runtime(workspace, boot.runtime.sha256);
        const baseCommit = projectless || workspace.baseCommit || !this.deps.remoteHead ? null : this.lookupBaseCommit(workspace);
        let sandboxId = workspace.boatSandboxId;
        const fixtureImage = projectless ? undefined : this.deps.fixtureImage?.(workspace);
        let image = fixtureImage ?? await store.workspaceImage(workspace.id);
        if (!image || (projectless && (!image.from || image.checkout || image.prune.length))) {
          // The base it waited for failed or was cancelled: the organization's live base if there is one now, else it fails.
          if (base && base.state !== "succeeded") {
            if (await store.rebindToBase?.(workspace.id, base.buildId)) { await store.defer(workspace.id, "creating", 0); return; }
            await store.transition(workspace.id, ["creating"], "failed", { errorCode: "cloud_computer_preparation_failed" });
            return;
          }
          // With ready copies on, nobody is told to build the Cloud Computer: Zeros prepares it.
          await store.transition(workspace.id, ["creating"], "failed", { errorCode: this.deps.readyCopies ? "cloud_computer_preparation_failed" : "cloud_computer_build_required" });
          return;
        }
        // A fork of the repository's ready copy already holds the base, the
        // checkout and its setup. Without one the create clones directly.
        const copies = !projectless && !fixtureImage ? this.deps.readyCopies : undefined;
        // CLOUD_V2_FAST_WAKE_ENABLED: what the fork's fetches need is asked for while the provider copies, and its commands
        // take all repositories at once. An active create takes the commands one by one.
        const brings = this.deps.fastWake && !workspace.executionIntent && copies?.needs && copies.look && copies.bring ? copies : undefined;
        // The newest commit of a continued branch says nothing about its base.
        let needs: Promise<ReadyCopyForkNeeds | null> | undefined;
        const missing = !!(this.deps.waitForReplacement && "missingPrivateBase" in image && image.missingPrivateBase);
        const onFork = brings ? () => { needs = brings.needs!(workspace, workspace.sourceExisting ? undefined : baseCommit ?? undefined); } : undefined;
        const forked = copies ? await this.measure(workspace, "boat_create", () => missing ? copies.prepare(workspace, onFork, true)
          : onFork ? copies.prepare(workspace, onFork) : copies.prepare(workspace), undefined, true) : null;
        if (forked && "waitMs" in forked) { await store.defer(workspace.id, "creating", forked.waitMs); return; }
        if (forked) {
          this.placed(workspace);
          this.deps.starts?.kind(workspace, "ready_copy");
          image = { from: image.from, prune: [], checkout: true };
          if (!sandboxId) {
            const recorded = await store.recordInitialSandbox(workspace.id, workspace.stopGeneration, forked.sandboxId, new Date(this.deps.now?.() ?? Date.now()));
            if (!recorded || recorded.state !== "creating") {
              if (recorded?.state === "deleting") await this.runStep(recorded, now);
              return;
            }
            sandboxId = forked.sandboxId;
          }
        }
        if (!sandboxId && missing && workspace.computerBuildId) {
          if (await this.deps.waitForReplacement!(workspace.id, workspace.organizationId, workspace.computerBuildId))
            await store.defer(workspace.id, "creating", 0);
          else await store.transition(workspace.id, ["creating"], "failed", { errorCode: "cloud_computer_preparation_failed" });
          return;
        }
        if (!sandboxId) {
          const renewedAt = new Date(this.deps.now?.() ?? Date.now());
          try {
            ({ sandboxId } = await this.measure(workspace, "boat_create", () => compute.create({
              ...workspaceMachine(workspace, "workspace"), key: workspace.id, requestedAt: workspace.createdAt,
              ...(image.from ? { from: image.from } : {}), name: this.deps.sandboxName(workspace), env: boot.env,
            })));
          } catch (error) {
            // Boat refused the request itself and made nothing: the same request is refused again, so it ends now
            // instead of waiting out the boot deadline or a breaker hold.
            if (!createRefused(error)) throw error;
            this.deps.logger?.warn(`[cloud-v2] creating step failed (${error.code} status=${error.httpStatus})`);
            await store.transition(workspace.id, ["creating"], "failed", { errorCode: "cloud_create_refused" });
            return;
          }
          this.placed(workspace);
          const recorded = await store.recordInitialSandbox(workspace.id, workspace.stopGeneration, sandboxId, renewedAt);
          if (!recorded || recorded.state !== "creating") {
            if (recorded?.state === "deleting") await this.runStep(recorded, now);
            return;
          }
        }
        const material = forked && await needs || null, quick = !!material, folder = `/tmp/zeros-command-input-${randomUUID()}`;
        const warmup = image.checkout ? checkoutWarmupCommand(workspaceCheckoutPath(workspace)) : null;
        const identify = !!this.deps.installedRuntime && !!(forked || image.from) && !fixtureImage && !projectless &&
          !workspace.executionIntent && !workspace.executionTransitionId && !workspace.recoveryAttemptId &&
          workspace.errorCode !== CLOUD_V2_RUNTIME_REFUSED && boot.runtime === this.deps.runtime;
        const installed = await this.measure(workspace, "runtime_install", async () => {
          const first = await this.ensureRuntime(sandboxId, boot.runtime, undefined, quick, true,
            quick ? install => forkFirstCommand(install, folder, warmup, brings!.look!(material)) : undefined, identify);
          if (!identify) return { ...first, selected: undefined };
          const lines = first.stdout.split(/\r?\n/).filter(line => line.startsWith("runtime-selected"));
          const found = lines.length === 1 ? /^runtime-selected ([a-f0-9]{64})$/.exec(lines[0]!)?.[1] : undefined;
          if (found === boot.runtime.sha256) return { ...first, selected: undefined };
          if (found && await this.deps.installedRuntime!(workspace.id, !!workspace.botParent, { installed: found }) === found &&
              !await this.deps.commandWaits?.(workspace.id)) return { ...first, kept: true, selected: found };
          // The first command has already read the checkouts. Preserve that result on fallback.
          const current = await this.ensureRuntime(sandboxId, boot.runtime, undefined, quick, false);
          return { ...first, changed: current.changed, selected: undefined };
        }, result => ({ runtimeChanged: result.changed, waited: result.waited, ...(result.kept ? { runtimeKept: true } : {}) }));
        const { selected } = installed;
        if (selected) this.deps.starts?.runtime(workspace, selected);
        // Nothing listens on the route until token delivery below starts the worker. The route is asked for once the
        // machine has accepted a command (the install above): one asked for while a new machine is still starting can
        // answer gateway errors until it is asked for again. It still overlaps preparing the repository.
        const routed = this.measure(workspace, "protected_route", () => this.host(workspace, sandboxId));
        routed.catch(() => {});
        // Boat exec waited ~6 s for a 6 s child with trailing "&"; braces + echo returned in ~120 ms.
        // Still unawaited so a slow or failed launch cannot hold up worker startup.
        if (warmup && !quick) void this.deps.compute.exec(sandboxId, warmup, 30).catch(() => undefined);
        if (!forked && (image.prune.length || !image.from)) await this.measure(workspace, "image_prepare", () => this.prepareImage(sandboxId, image));
        const brought = forked ? await this.measure(workspace, "repository_prepare", async () => {
          const done = material && installed.stdout.split(/\r?\n/).includes(FORK_FOLDER_READY) ? await brings!.bring!(workspace, sandboxId, folder, material, installed.stdout) : null;
          if (!done) await copies!.fetchBase(workspace, sandboxId);
          return done;
        }) : null;
        // Never on a copy's word: a fork whose checkout is missing, or at another
        // commit, clones directly, and that copy is rebuilt.
        const intact = !forked || (brought?.intact ?? await (copies!.verify?.(workspace, sandboxId) ?? Promise.resolve(true)));
        // An active create obtains the initiator's repository material through
        // its bootstrap lease, after the worker has proved boot cleanup.
        if (!projectless && this.deps.prepareRepository && (!image.checkout || !intact) && !workspace.executionIntent) {
          await store.defer(workspace.id, "creating", 17 * 60_000);
          await this.measure(workspace, "repository_prepare", () => this.deps.prepareRepository!(workspace, sandboxId));
        }
        if (!await routed) return;
        // The worker reads it with its configuration, after the token arrives.
        const commit = await baseCommit;
        if (commit) await store.setBaseCommit(workspace.id, commit);
        const env = selected ? await this.keptBootEnv(workspace, boot.runtime, selected) : boot.env;
        const delivered = await this.measure(workspace, "token_delivery", () => this.deliverToken(workspace, sandboxId, env, quick, selected), result => result ?? {});
        if (selected && delivered) this.stageRuntime(sandboxId, boot.runtime);
        await store.defer(workspace.id, "creating", HELLO_POLL_MS);
        return;
      }
      case "starting": {
        // A maintenance wake has the machine. While it is waking, take it over in one statement and
        // wait for it to let go (within its call in flight); once it has marked its stop, let that
        // finish (stopped, then resumed here). Never touch the machine before the mark is gone; a
        // mark whose step died is taken over.
        const mark = workspace.maintenance;
        if (mark) {
          const staleMs = mark.phase === "adopting" ? CLOUD_V2_MAINTENANCE_ADOPT_STALE_MS : CLOUD_V2_MAINTENANCE_STALE_MS;
          if (now - Date.parse(mark.startedAt) < staleMs) {
            // Lost to a stop mark set meanwhile, the next look finds 'stopping' and waits for that.
            if (mark.phase === "waking") await store.adoptMaintenance(workspace.id, mark.attempt);
            await store.defer(workspace.id, "starting", mark.phase === "stopping" ? MAINTENANCE_WAIT_MS : MAINTENANCE_ADOPT_WAIT_MS);
            return;
          }
          await store.clearStaleMaintenance(workspace.id, staleMs);
        }
        let sandboxId = workspace.boatSandboxId, restoring = workspace.restorePending;
        // The first try to wake a machine that needs nothing but its worker. Anything else takes the two commands.
        const plain = !!sandboxId && !restoring && workspace.attempts === 1 && !workspace.archiveScrub && !workspace.submodulesUnrestored?.length &&
          !workspace.executionTransitionId && !workspace.recoveryAttemptId && !workspace.smallRestoreDue;
        const deadline = restoring || (!sandboxId && workspace.checkpoint) ? RESTORE_DEADLINE_MS : BOOT_DEADLINE_MS;
        if (await this.waitsForPlace(workspace, now)) return;
        const from = this.bootFrom(workspace, now);
        if (this.waitsSince(workspace, now) === undefined && (deadline === RESTORE_DEADLINE_MS ? now - from > deadline : this.bootExpired(workspace, from, now))) {
          await store.transition(workspace.id, ["starting"], "failed",
            { errorCode: deadline === RESTORE_DEADLINE_MS ? "checkpoint_restore_failed" : "worker_boot_timeout" });
          return;
        }
        const boot = await this.boot(workspace);
        this.deps.starts?.runtime(workspace, boot.runtime.sha256);
        if (restoring && workspace.executionIntent && workspace.executionRestoreClaimed) {
          // A consumed restore claim cannot receive another credential, even if the first reply was lost.
          await this.deps.assertExecution?.(workspace);
          sandboxId = await this.replacement(workspace, sandboxId, { bootEnv: boot.env });
          if (!sandboxId) return;
        } else if (!sandboxId && !restoring && this.cleanRestore(workspace)) {
          sandboxId = await this.cleanReplacement(workspace, null, boot.env);
          if (!sandboxId) return;
        } else if (!sandboxId) {
          if (!restoring && !workspace.checkpoint) {
            await store.transition(workspace.id, ["starting"], "failed", { errorCode: "sandbox_missing" });
            return;
          }
          sandboxId = await this.replacement(workspace, restoring ? undefined : null, { bootEnv: boot.env });
          if (!sandboxId) return;
          restoring = true;
        } else {
          // Resume and protected hosting are idempotent. Rotate the HTTP token
          // and restart every wake to register a new process boot identity.
          const renewedAt = new Date(this.deps.now?.() ?? Date.now());
          try {
            const size = await this.deps.machineSizes?.resumeType(workspace.id, workspace.organizationId, sandboxId);
            await this.measure(workspace, "boat_resume", () => size ? compute.resume(sandboxId!, undefined, size) : compute.resume(sandboxId!));
            this.placed(workspace);
            // Backfill labels on older machines without delaying or failing a wake.
            void compute.label?.(sandboxId, workspaceMachine(workspace, "workspace")).catch(() => {});
            await store.markLeaseRenewed(workspace.id, sandboxId, renewedAt);
          } catch (error) {
            if (!sandboxLost(error)) throw error;
            await this.requireConfirmedLoss(workspace, sandboxId);
            // A stop and another start may have won during the confirmation wait.
            if (!await store.stopCurrent(workspace.id, workspace.stopGeneration, "starting", sandboxId)) return;
            // The provider session lives on this disk. Only Bot recovery may bind a new machine and chat.
            if (projectless || !(workspace.checkpoint || this.cleanRestore(workspace))) {
              await store.transition(workspace.id, ["starting"], "failed", { errorCode: "sandbox_missing", revoke: true,
                expectedSandboxId: sandboxId, stopGeneration: workspace.stopGeneration });
              return;
            }
            if (this.cleanRestore(workspace)) {
              sandboxId = await this.cleanReplacement(workspace, sandboxId, boot.env);
              if (!sandboxId) return;
            } else {
              sandboxId = await this.replacement(workspace, sandboxId, { bootEnv: boot.env });
              if (!sandboxId) return;
              restoring = true;
            }
          }
        }
        // Retention S3: an archive's scrub removed this checkout's environment files, which the backup holds.
        // They go back before the worker starts; if that fails, the workspace is rebuilt from the backup
        // instead, never started on a checkout that silently lacks the person's own files.
        // That command then did the waiting, and no record holds it.
        const scrubbed = !restoring && !!sandboxId && workspace.archiveScrub === "backup" && !workspace.restorePending;
        if (scrubbed) {
          if (await this.restoreScrubbedEnvironment(workspace, sandboxId)) await store.clearArchiveScrub(workspace.id, workspace.stopGeneration);
          else {
            sandboxId = await this.replacement(workspace, sandboxId, { bootEnv: boot.env });
            if (!sandboxId) return;
            restoring = true;
          }
        }
        // A compatible installed release can start while the new pin is staged.
        // An approved command can need the latest worker.
        // The small save comes back with the current runtime's own helper, so an older one is not kept for that.
        const bringBack = !!this.deps.smallRestore && !projectless && (restoring || sandboxId !== workspace.boatSandboxId || workspace.smallRestoreDue === true);
        const previous = restoring || bringBack ? undefined : await this.keepableRuntime(workspace, boot.runtime);
        const keep = previous && await this.deps.commandWaits?.(workspace.id) ? undefined : previous;
        // A plain wake starts the worker before it switches services on. A restore starts as it always has.
        const later = this.deps.fastWake === true && !restoring;
        if (later && plain && sandboxId === workspace.boatSandboxId && await this.startAtOnce(workspace, sandboxId, boot, keep)) {
          await store.defer(workspace.id, "starting", HELLO_POLL_MS);
          return;
        }
        const installed = await this.measure(workspace, "runtime_install", () => this.ensureRuntime(sandboxId, boot.runtime, keep, later, !scrubbed),
          result => ({ runtimeChanged: result.changed, waited: result.waited, ...(result.kept ? { runtimeKept: true } : {}) }));
        // As on create, the route is inert until token delivery starts the worker, and is asked for once the machine has
        // accepted a command (the install above). A rare restore asks for it after the checkpoint is applied.
        const route = () => this.measure(workspace, "protected_route", () => this.host(workspace, sandboxId!));
        const routed = restoring ? undefined : route();
        routed?.catch(() => {});
        if (installed.kept && keep) this.deps.starts?.runtime(workspace, keep);
        const bootEnv = installed.kept && keep
          ? await this.keptBootEnv(workspace, boot.runtime, keep) : boot.env;
        if (restoring) {
          // Replayed as recorded: no lookup of a build that deletion may be retiring.
          const recorded = this.recordedRestores.get(workspace.id) ?? workspace.restoreCreate;
          this.recordedRestores.delete(workspace.id);
          const image = { from: recorded?.from ?? null, prune: recorded?.prune ?? [] };
          // A ready copy fork already holds every checkout, set up, with Git LFS.
          if (!recorded?.fork && (image.prune.length || !image.from)) await this.measure(workspace, "image_prepare", () => this.prepareImage(sandboxId, image));
          // A fork of a copy: read back, and a copy that lacks a checkout is distrusted. The restore itself clones a
          // missing checkout (restoreCommand), or creates it from the objects it fetched (an active restore).
          if (recorded?.fork) await this.deps.readyCopies?.verifyMachine?.(recorded.fork, sandboxId).catch(() => true);
          const incomplete = workspace.checkpoint?.stopGeneration !== workspace.stopGeneration || workspace.checkpointLossy === true;
          await this.measure(workspace, "checkpoint_restore", () => this.applyCheckpoint(workspace, sandboxId!), () => incomplete ? { checkpoint: "earlier" } : {});
          if (!await store.finishRestore(workspace.id, sandboxId, incomplete)) return;
          if (incomplete) this.deps.logger?.warn(`[cloud-v2] restored an earlier backup or incomplete checkpoint workspace=${workspace.id.slice(0, 8)}`);
        } else if (workspace.submodulesUnrestored?.length) await this.applyHeldSubmodules(workspace, sandboxId);
        if (bringBack) {
          await this.deps.authorizeWorkspace?.(workspace);
          await store.defer(workspace.id, "starting", SMALL_RESTORE_LEASE_MS, { failure: true });
          await this.deps.smallRestore!(workspace, sandboxId, boot.runtime.sha256).catch(() => {});
          await this.deps.assertExecution?.(workspace);
        }
        if (!await (routed ?? route())) return;
        const delivered = await this.measure(workspace, "token_delivery", () => this.deliverToken(workspace, sandboxId, bootEnv, later), result => result ?? {});
        if (installed.kept && delivered) this.stageRuntime(sandboxId, boot.runtime);
        await store.defer(workspace.id, "starting", HELLO_POLL_MS);
        return;
      }
      case "stopping": {
        let sandboxId = workspace.boatSandboxId, stoppedAt: Date | null = null, archiveFailed = false;
        if (workspace.restorePending && !sandboxId) sandboxId = await this.replacement(workspace, undefined, { find: true });
        if (sandboxId) {
          await this.deps.stopWorker({ ...workspace, boatSandboxId: sandboxId });
          // A replacement without its checkpoint holds nothing of the user's yet.
          // Retention uploads nothing here: the probe switches the worker off and
          // records whether a backup is needed later.
          let saved = false;
          if (projectless) {
            const off = await this.switchWorkerOff(sandboxId);
            if (this.retention) await store.recordStopProbe(workspace.id, workspace.stopGeneration, "clean", off);
          } else if (!workspace.restorePending) {
            let eligible = true;
            if (this.retention) eligible = await this.probeStop(workspace, sandboxId);
            else saved = await this.checkpoint(workspace, sandboxId);
            // This optional comparison never decides whether recovery is possible.
            if (this.deps.smallBackup && eligible && !workspace.maintenance && !workspace.checkpointRetryFork)
              await this.deps.smallBackup(workspace, sandboxId).catch(() => {});
          }
          // A stop that a later one has replaced leaves the VM to that one,
          // whose checkpoint may still be running on it.
          if (!await store.stopCurrent(workspace.id, workspace.stopGeneration)) return;
          try {
            // Never a stop while a snapshot attempt is in progress: its archive may lack the machine's last writes.
            const stopped = await stopKeepingWrites(compute, sandboxId, { sleep: ms => this.pause(ms), reads: STOP_SETTLE_READS,
              archiveReads: ARCHIVE_CONFIRM_READS, archiveIntervalMs: ARCHIVE_CONFIRM_MS });
            stoppedAt = stopped.stoppedAt;
            if (archiveSuspect(stopped)) {
              archiveFailed = true;
              (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
                `[cloud-v2] stop archive may lack the machine's last writes (${stopped.failed ? "failed_attempt" : "attempt_before_stop"}) workspace=${workspace.id.slice(0, 8)}`);
            }
          }
          catch (error) {
            if (!sandboxLost(error)) throw error;
            await this.requireConfirmedLoss(workspace, sandboxId);
            if (!(workspace.checkpoint || saved || (this.retention && workspace.executionIntent === undefined))) {
              await store.transition(workspace.id, ["stopping"], "failed", { errorCode: "sandbox_missing", revoke: true,
                expectedSandboxId: sandboxId, stopGeneration: workspace.stopGeneration });
              return;
            }
          }
        }
        // Credentials go only with this stop's own completion. Retention keeps
        // Boat's stoppedAt, the time its 14-day deletion counts from.
        await store.transition(workspace.id, ["stopping"], "stopped", { stopGeneration: workspace.stopGeneration, revoke: true,
          ...(this.retention && stoppedAt ? { stoppedAt } : {}), ...(archiveFailed ? { archiveFailed: true } : {}) });
        return;
      }
      case "deleting": {
        let sandboxId = workspace.boatSandboxId;
        if (workspace.restorePending && !sandboxId) sandboxId = await this.replacement(workspace, undefined, { find: true });
        // A retry's fork first: finding one whose reply was lost needs its source.
        if (workspace.checkpointRetryFork && !await this.removeFork(workspace, workspace.checkpointRetryFork)) {
          await store.defer(workspace.id, "deleting", MAINTENANCE_SCAN_MS);
          return;
        }
        const kept = await store.keptMachinesForDeletion(workspace.id);
        for (const machine of kept) {
          await deleteBoatMachine(compute, machine, workspaceMachine(workspace, "workspace"));
          await store.keptMachineRemoved(workspace.id, machine);
        }
        if (sandboxId && !kept.includes(sandboxId)) await deleteBoatMachine(compute, sandboxId, workspaceMachine(workspace, "workspace"));
        // Every checkpoint object, including any a crashed upload left behind.
        await this.deps.checkpoints?.storage.prune(workspace.id);
        // An upload whose outcome is unknown may still land; prune again once it
        // no longer can. Read live: no upload is admitted once deletion began.
        const uploadUntil = Date.parse(this.deps.checkpoints ? await store.checkpointUploadHorizon(workspace.id) ?? "" : "");
        if (this.deps.checkpoints && uploadUntil > now) {
          await store.defer(workspace.id, "deleting", uploadUntil - now + 1_000);
          return;
        }
        await store.revoke(workspace.id, true);
        await store.transition(workspace.id, ["deleting"], "deleted", { expectedSandboxId: sandboxId });
        return;
      }
      default:
        return;
    }
  }

  /** The VM a restore applies the checkpoint to. `lost` starts a restore
   * (null when the workspace has no VM); undefined continues one. A restore
   * records its attempt and exact request first, so a lost reply replays the
   * same request and finds the same VM, even after a runtime release or once
   * its build is retiring. Each attempt names its VM uniquely, so once Boat
   * has forgotten the key the VM is found by name instead of made again. With
   * `find`, a stop or deletion only looks for it. */
  private async replacement(workspace: CloudV2LifecycleWorkspace, lost: string | null | undefined,
    options: { find?: boolean; bootEnv?: Record<string, string> } = {}): Promise<string | null> {
    const { store, compute } = this.deps;
    if (!workspace.checkpoint) return null;
    if (!options.find) this.deps.starts?.kind(workspace, "restore");
    let attempt = workspace.restoreAttempt, request = workspace.restoreCreate;
    if (lost !== undefined) {
      const next = randomUUID();
      const fixtureImage = this.deps.fixtureImage?.(workspace);
      const fork = !fixtureImage && this.retention && this.deps.restoreSource ? await this.deps.restoreSource(workspace).catch(() => null) : null;
      const begun = await store.beginRestore(workspace.id, lost,
        { attempt: next, name: `${this.deps.sandboxName(workspace)}-r${next.slice(0, 8)}`, env: options.bootEnv ?? (await this.boot(workspace)).env,
          ...(fixtureImage ? { stockFixture: true } : {}),
          ...(fork ? { fork: fork.machineId } : {}), stopGeneration: workspace.stopGeneration });
      if (begun === "no_computer") {
        await store.transition(workspace.id, ["starting"], "failed", { errorCode: "cloud_computer_build_required" });
        return null;
      }
      if (!begun) return null;
      ({ attempt, create: request } = begun);
      if (lost) await compute.stop(lost).catch(() => {});
    }
    if (!attempt || !request) return null;
    // This step's apply reads it; a later step reads the claimed row instead.
    this.recordedRestores.set(workspace.id, request);
    if (this.recordedRestores.size > 256) this.recordedRestores.delete(this.recordedRestores.keys().next().value!);
    const { requestedAt, ...body } = request;
    let sandboxId: string | null;
    if ((this.deps.now?.() ?? Date.now()) - Date.parse(requestedAt) < CREATE_KEY_MS) {
      const create = async () => {
        if (body.fork) {
          try { return await compute.fork(body.fork, { ...workspaceMachine(workspace, "workspace"), key: `restore-fork:${workspace.id}:${attempt}`, ttlSeconds: CLOUD_V2_LEASE_SECONDS }); }
          catch (error) {
            // Refused before making anything: this attempt creates from the Cloud Computer instead, for good.
            if (!forkGone(error)) throw error;
            await store.restoreForkRefused(workspace.id, attempt!);
            this.deps.logger?.warn(`[cloud-v2] ready copy fork refused for a restore; creating from the Cloud Computer (${errorCode(error)})`);
          }
        }
        return compute.create({ ...workspaceMachine(workspace, "workspace"), key: `restore:${workspace.id}:${attempt}`, requestedAt,
          name: body.name, env: body.env, ...(body.from ? { from: body.from } : {}) });
      };
      ({ sandboxId } = workspace.state === "starting" ? await this.measure(workspace, "boat_create", create) : await create());
      this.placed(workspace);
    } else if (body.fork) {
      // Many machines share a ready copy's fork name, so only the key can find this one, and it
      // has expired. A fork it made is stopped by its lease but stays (a lease is not a delete).
      (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
        `[cloud-v2] restore fork unrecoverable past its key window; any fork it made leaked workspace=${workspace.id.slice(0, 8)}`);
      return options.find || workspace.state !== "starting" ? null : this.replacement(workspace, null, options);
    } else {
      sandboxId = await compute.findSandbox(body.name, new Date(Date.parse(requestedAt) - 10 * 60_000));
      // Nothing was made under this attempt: a wake starts a new one; a stop
      // or deletion has nothing to clean.
      if (!sandboxId) return options.find || workspace.state !== "starting" ? null : this.replacement(workspace, null, options);
    }
    // A stop or deletion that won the race finds this VM in the row.
    const state = await store.replaceSandbox(workspace.id, attempt, sandboxId, new Date(this.deps.now?.() ?? Date.now()));
    return state && (options.find || state === "starting") ? sandboxId : null;
  }

  /** Retention S2's invisible wake: resumes a sleeping machine on a short lease so Boat's deletion of a
   * stopped disk never reaches it, switches the worker off (verified), and stops it again. It never
   * changes the workspace's state, tokens, updated_at or active_at, so no client sees it. A user who
   * opens the workspace meanwhile adopts the running machine; the stop is marked first in the same
   * statement that checks the workspace is still stopped, and a user wake waits for that mark.
   * Resolves whether a wake was claimed. */
  private async maintenanceWake(): Promise<boolean> {
    const { store, compute } = this.deps, attempt = randomUUID();
    const row = await store.claimMaintenanceWake({ attempt, ...(compute.freeStarts ? { freeStarts: compute.freeStarts } : {}),
      perHour: this.deps.maintenancePerHour ?? CLOUD_V2_MAINTENANCE_PER_HOUR,
      perDay: this.deps.maintenancePerDay ?? CLOUD_V2_MAINTENANCE_PER_DAY, staleMs: CLOUD_V2_MAINTENANCE_STALE_MS, excludeIds: [...this.inFlight.keys()] });
    if (!row) return false;
    const { urgent, overBudget } = row.maintenanceWake;
    if (urgent || overBudget) {
      const bypassed = [urgent && "start price", overBudget && "maintenance budget"].filter(Boolean).join(" and ");
      this.deps.logger?.warn(`[cloud-v2] day 12 maintenance wake proceeds regardless of ${bypassed} workspace=${row.id.slice(0, 8)}`);
    }
    const vm = row.boatSandboxId!, start = this.deps.now?.() ?? Date.now();
    const asked = row.maintenance ? Date.parse(row.maintenance.startedAt) : start;
    let resumeMs: number | undefined;
    this.deps.starts?.maintenance(row.id, asked, attempt);
    let outcome: "stopped" | "adopted" | "gone" | "failed" = "failed", workerFoundRunning = false, workerOff: boolean | undefined;
    let machineStoppedAt: Date | null = null, snapshotAvailable: boolean | undefined, dataExpiredAt: Date | null = null;
    let changedSinceStop: boolean | undefined, scrub: ArchiveScrubResult | undefined, archiveSuspectStop = false;
    // After every call to the machine: a person's start that took the wake over (or opened the
    // workspace) gets it at once, and nothing of the wake's runs after their worker starts.
    const held = async () => { if (!await store.maintenanceHeld(row.id, attempt)) throw new MaintenanceReleased(); };
    try {
      try { await compute.resume(vm, CLOUD_V2_MAINTENANCE_LEASE_SECONDS); }
      catch (error) {
        if (!sandboxLost(error)) throw error;
        // One 404 is not proof, and "gone" stops further wakes for this stop: Boat must say so twice.
        // Boat's own fields are recorded either way; a later user wake decides what a lost machine means.
        const gone = await this.confirmedGone(vm, inspected => { snapshotAvailable = inspected.snapshotAvailable; dataExpiredAt = inspected.dataExpiredAt ?? null; });
        if (!gone) throw error;
        outcome = "gone";
        return true;
      }
      resumeMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - start);
      await held();
      // Anything the user left running outside the worker's service also runs for this minute. A resume returns before
      // the machine takes commands: the first one waits, as the start path's do, or every check after it reads as changed.
      const unit = await this.execWhenReady(vm, WORKER_UNIT_CHECK, 30).catch(() => null);
      await held();
      const running = !!unit && /\bactive=active\b/.test(unit.stdout);
      if (running) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
        `[cloud-v2] worker found running during a maintenance wake; switching it off workspace=${row.id.slice(0, 8)}`);
      workerFoundRunning = running;
      const off = await this.switchWorkerOff(vm, held);
      workerOff = off;
      if (!off) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
        `[cloud-v2] maintenance wake could not verify the worker off; stopping at once workspace=${row.id.slice(0, 8)}`);
      // Retention S3: did anything write into a checkout while the machine was awake? Then this stop's backup
      // or clean probe no longer describes it. Then the archived wake's scrub, after the worker is off.
      const checkouts = [workspaceCheckoutPath(row), ...((await this.checkouts(row)).repositories).map(entry => `${CLOUD_V2_HOME}/${entry.checkoutFolder}`)];
      const changed = await compute.exec(vm, changedSinceStopCommand(CLOUD_V2_HOME, checkouts), CHANGED_SINCE_STOP_SECONDS).catch(() => null);
      await held();
      changedSinceStop = !changed || changed.timedOut || parseChangedSinceStop(changed.stdout);
      // A backup-mode scrub removes environment files because the stop's backup holds them. When the machine changed
      // since that stop, the backup no longer describes it, and this wake's own record of the change makes a new final
      // backup due: removing them first would leave that backup, and the open that restores from it, without the
      // person's bytes. So it scrubs as `keep`: logins go, environment files stay for the backup to take.
      const mode = row.maintenanceWake.scrub === "backup" && changedSinceStop ? "keep" : row.maintenanceWake.scrub;
      if (mode) {
        const scrubbed = await compute.exec(vm, archiveScrubCommand({ home: CLOUD_V2_HOME, checkoutPaths: checkouts, mode }), ARCHIVE_SCRUB_SECONDS)
          .catch(() => null);
        const result = scrubbed && !scrubbed.timedOut ? parseArchiveScrub(scrubbed.stdout) : "partial";
        // A backup-mode scrub may have removed files before it failed: the open restores them either way.
        scrub = mode === "backup" ? (result === "clean" ? "clean" : "backup") : result;
        await held();
      }
      // Opened meanwhile: the person's start has the running machine. Only a wake still waking on a
      // stopped workspace marks its stop, in one statement.
      if (!await store.beginMaintenanceStop(row.id, attempt)) { outcome = "adopted"; return true; }
      // As a person's stop: never while a snapshot attempt is in progress, and a failed one is recorded.
      const stopped = await stopKeepingWrites(compute, vm, { sleep: ms => this.pause(ms), reads: STOP_SETTLE_READS,
        archiveReads: ARCHIVE_CONFIRM_READS, archiveIntervalMs: ARCHIVE_CONFIRM_MS });
      machineStoppedAt = stopped.stoppedAt;
      if (archiveSuspect(stopped)) {
        (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
          `[cloud-v2] maintenance stop archive may lack the machine's last writes (${stopped.failed ? "failed_attempt" : "attempt_before_stop"}) workspace=${row.id.slice(0, 8)}`);
        // Its own record, never the person's stop's. The archived wake's scrub may not have reached the archive: partial,
        // and the wake is not done, so it scrubs again (within the maintenance budget). A backup-mode scrub stays
        // "backup": the files it removed may be gone from the archive, and only that value has an open put them back.
        archiveSuspectStop = true;
        if (scrub && mode !== "backup") scrub = "partial";
      }
      outcome = "stopped";
      return true;
    } catch (error) {
      // Taken over: no further call to the machine, and nothing about its worker is recorded (the
      // person's start owns it now).
      if (error instanceof MaintenanceReleased) { outcome = "adopted"; workerOff = undefined; return true; }
      // The short lease archives the machine if our stop did not.
      this.deps.logger?.warn(`[cloud-v2] maintenance wake failed (${errorCode(error)}) workspace=${row.id.slice(0, 8)}`);
      return true;
    } finally {
      await store.finishMaintenance(row.id, attempt, { outcome, machineStoppedAt, workerFoundRunning, ...(workerOff !== undefined ? { workerOff } : {}),
        ...(snapshotAvailable !== undefined ? { snapshotAvailable } : {}), dataExpiredAt,
        ...(changedSinceStop !== undefined ? { changedSinceStop } : {}), ...(scrub ? { scrub } : {}), ...(archiveSuspectStop ? { archiveSuspect: true } : {}) })
        .catch(error => this.deps.logger?.warn(`[cloud-v2] maintenance wake not recorded (${errorCode(error)})`));
      const elapsed = Math.max(0, (this.deps.now?.() ?? Date.now()) - start);
      this.deps.starts?.maintenance(row.id, asked, attempt, outcome, resumeMs ?? elapsed, elapsed);
      emitCloudV2Timing(this.deps.timing, { workspaceId: row.id.slice(0, 8), state: row.state, phase: "maintenance_wake", outcome,
        durationMs: Math.max(0, Math.round((this.deps.now?.() ?? Date.now()) - start)) });
    }
  }

  private async archiveScan(): Promise<void> {
    const { store } = this.deps;
    await store.restoreReturningPrivate(CLOUD_V2_ARCHIVE_BATCH);
    for (const id of await store.archiveDepartedPrivate(CLOUD_V2_ARCHIVE_BATCH)) await store.archiveForSystem(id);
    // A departed member's build secrets never wait, whatever the switch (as the membership trigger).
    await store.sweepDepartedProjects(CLOUD_V2_ARCHIVE_BATCH);
    // And a removed connection's copies the removal's trigger skipped (held by another transaction).
    await store.retireDisconnectedCopies(CLOUD_V2_ARCHIVE_BATCH);
    if (!this.retention) return;
    await store.startRetentionClocks(CLOUD_V2_RETENTION_CLOCK_BATCH);
    let archivedCount = 0, removed = 0;
    if (this.deps.ageRemoval) {
      const { archived } = await store.archiveInactive({ inactiveMs: CLOUD_V2_INACTIVE_ARCHIVE_MS, limit: CLOUD_V2_ARCHIVE_BATCH });
      archivedCount = archived.length;
      if (archivedCount) this.deps.logger?.warn(`[cloud-v2] archived ${archivedCount} inactive workspace(s)`);
      removed = await this.removeBackups();
      const projects = await store.deleteDepartedProjects(CLOUD_V2_ARCHIVE_BATCH);
      if (projects.length) this.deps.logger?.warn(`[cloud-v2] deleted ${projects.length} departed member's personal project(s)`);
    }
    await this.alertMissedWakes();
    await this.sweepOrphanBackups();
    emitCloudV2Timing(this.deps.timing, { workspaceId: "-", phase: "archive_scan", durationMs: 0, archived: archivedCount, removed });
  }

  /** Retention S4: an archived workspace's backup at its removal date. Phase one clears the row (no key is left
   * for an object about to go) and records the object; phase two deletes the workspace's objects, keeping the one
   * a later stop may have uploaded since (the row's current object), and waits while an upload is in flight. */
  private async removeBackups(): Promise<number> {
    const { store } = this.deps, storage = this.deps.checkpoints?.storage;
    if (!storage) return 0;
    await store.claimBackupRemovals(CLOUD_V2_ARCHIVE_BATCH);
    let removed = 0;
    for (const removal of await store.pendingBackupRemovals(CLOUD_V2_ARCHIVE_BATCH)) {
      if (removal.uploadsUntil && Date.parse(removal.uploadsUntil) > (this.deps.now?.() ?? Date.now())) continue;
      try {
        // Only objects older than the claim: one a later stop uploaded since, recorded on the row yet or not, survives.
        await storage.prune(removal.workspaceId, removal.current ? [removal.current] : [], removal.requestedAt);
        await store.finishBackupRemoval(removal.id);
        removed++;
      } catch (error) {
        this.deps.logger?.warn(`[cloud-v2] backup removal failed (${errorCode(error)}) workspace=${removal.workspaceId.slice(0, 8)}`);
      }
    }
    return removed;
  }

  /** Retention S4's alert: a sleeping machine more than 12 days past its last stop, so its 10-day wake did not
   * happen, once per stop. Named up to a bound, then counted. */
  private async alertMissedWakes(): Promise<void> {
    const { ids, total } = await this.deps.store.missedWakes(CLOUD_V2_MISSED_WAKE_NAMED);
    if (!ids.length) return;
    const alert = (this.deps.logger?.error ?? this.deps.logger?.warn)?.bind(this.deps.logger);
    for (const id of ids) alert?.(`[cloud-v2] missed maintenance wake: machine past 12 days since its last stop workspace=${id.slice(0, 8)}`);
    if (total > ids.length) alert?.(`[cloud-v2] missed maintenance wakes: ${total} in all, ${ids.length} named this run`);
  }

  private orphanCursor: string | undefined;
  private orphanUnknown = { count: 0, ids: [] as string[], unparsed: 0 };
  private nextOrphanReport = -Infinity;
  /** Retention S4's orphan sweep, a page a run: prunes only a prefix whose workspace row exists and has been
   * deleted for 7 days. A prefix with no row at all is never deleted, only counted and reported once a day (with up
   * to 20 ids) for a person to look at; one that is not a workspace id is skipped and counted. Refuses to run at
   * all while the listing has prefixes but the workspaces table is empty (a restored or partial database). */
  private async sweepOrphanBackups(): Promise<void> {
    const storage = this.deps.checkpoints?.storage;
    if (!storage?.workspacePrefixes) return;
    const page = await storage.workspacePrefixes(this.orphanCursor, CLOUD_V2_ORPHAN_PAGE);
    this.orphanCursor = page.next;
    const { prunable, missing, empty } = await this.deps.store.accountCheckpointPrefixes(page.ids);
    const alert = (this.deps.logger?.error ?? this.deps.logger?.warn)?.bind(this.deps.logger);
    if (empty && (page.ids.length || page.unparsed)) {
      alert?.(`[cloud-v2] backup orphan sweep refused: ${page.ids.length + page.unparsed} prefix(es) listed but no workspace row exists`);
      return;
    }
    if (this.deps.ageRemoval) for (const id of prunable) await storage.prune(id).catch(error =>
      this.deps.logger?.warn(`[cloud-v2] orphan backup prune failed (${errorCode(error)}) workspace=${id.slice(0, 8)}`));
    this.orphanUnknown.count += missing.length; this.orphanUnknown.unparsed += page.unparsed;
    for (const id of missing) if (this.orphanUnknown.ids.length < 20) this.orphanUnknown.ids.push(id);
    const now = this.deps.now?.() ?? Date.now();
    if (now >= this.nextOrphanReport && (this.orphanUnknown.count || this.orphanUnknown.unparsed)) {
      this.nextOrphanReport = now + 24 * 60 * 60_000;
      alert?.(`[cloud-v2] backup objects with no workspace row: ${this.orphanUnknown.count} prefix(es), kept`
        + ` (${this.orphanUnknown.ids.join(",")}); ${this.orphanUnknown.unparsed} prefix(es) not a workspace id, skipped`);
      this.orphanUnknown = { count: 0, ids: [], unparsed: 0 };
    }
  }

  /** Once an hour: estimate how many machines need the day-12 exception to the normal budget. */
  private async reportBacklog(now: number): Promise<void> {
    if (now < this.nextBacklogReport) return;
    this.nextBacklogReport = now + 60 * 60_000;
    const backlog = await this.deps.store.maintenanceBacklog();
    const perHour = this.deps.maintenancePerHour ?? CLOUD_V2_MAINTENANCE_PER_HOUR, perDay = this.deps.maintenancePerDay ?? CLOUD_V2_MAINTENANCE_PER_DAY;
    // Deadline-first, after what the last day already spent: the i-th due workspace waits for the
    // day's budget to roll over once per perDay ahead of it, then takes its place in the hourly rate.
    const reachedAfter = (index: number) => {
      const slot = index + backlog.usedToday;
      return (Math.floor(slot / perDay) * 24 + (slot % perDay) / perHour) * 60 * 60_000;
    };
    const unreachable = backlog.deadlines.filter((deadline, index) => now + reachedAfter(index) > deadline.getTime()).length;
    emitCloudV2Timing(this.deps.timing, { workspaceId: "-", phase: "maintenance_backlog", durationMs: 0,
      due: backlog.due, overdue: backlog.overdue, expired: backlog.expired, unreachable });
    if (unreachable || backlog.overdue) this.deps.logger?.warn(`[cloud-v2] maintenance backlog: ${backlog.due} due, ${backlog.overdue} past due by 2 days, `
      + `${unreachable} beyond the budget before Boat's expected deletion (wakes can exceed the budget from day 12)`);
  }

  /** Retention's stop: switches the worker service off and verifies it, then
   * records whether any repository holds work that is not on GitHub. Bounded by
   * its commands' timeouts and never fails the stop: an unverified worker is
   * recorded for the next wake, no probe answer records unknown, which backs up.
   * Returns only the verified shutdown result. This stop has no checkpoint of its own. */
  private async probeStop(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<boolean> {
    const workerOff = await this.switchWorkerOff(sandboxId);
    const checkouts = await this.checkouts(workspace).then(value => ({ value }), (error: unknown) => ({ error }));
    const paths = "value" in checkouts
      ? [workspaceCheckoutPath(workspace), ...checkouts.value.repositories.map(entry => `${CLOUD_V2_HOME}/${entry.checkoutFolder}`)] : null;
    // Retention S3: what a later maintenance wake compares the checkouts against. A failed write leaves an older marker,
    // and unknown checkouts one without a digest, so that wake can only answer "changed", which is safe.
    await this.deps.compute.exec(sandboxId, stopMarkerCommand(CLOUD_V2_HOME, paths), 15).catch(() => {});
    if (!workerOff) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
      `[cloud-v2] stop could not verify the worker off; recorded for the next wake workspace=${workspace.id.slice(0, 8)}`);
    let probe: BackupProbe = "unknown";
    try {
      if ("error" in checkouts || !paths) throw "error" in checkouts ? checkouts.error : new Error("no checkouts");
      const result = await this.deps.compute.exec(sandboxId,
        backupProbeCommand(paths, CLOUD_V2_HOME, checkpointSubmodules(checkouts.value.submodules)), CLOUD_V2_BACKUP_PROBE_SECONDS);
      if (result.exitCode === 0 && !result.timedOut) probe = parseBackupProbe(result.stdout);
    } catch (error) {
      this.deps.logger?.warn(`[cloud-v2] stop probe failed (${errorCode(error)}) workspace=${workspace.id.slice(0, 8)}`);
    }
    await this.deps.store.recordStopProbe(workspace.id, workspace.stopGeneration, probe, workerOff)
      .catch(error => this.deps.logger?.warn(`[cloud-v2] stop probe not recorded (${errorCode(error)})`));
    return workerOff;
  }

  /** Past its boot deadline. A wake an open breaker holds is not; nor is a held wake within a fresh window from the
   * breaker's close. Otherwise it fails as before, counted toward the boot-deadline breaker. */
  private bootExpired(workspace: CloudV2LifecycleWorkspace, from: number, now: number): boolean {
    if (now - (this.breaker?.deadlineFrom(workspace.id, from) ?? from) <= BOOT_DEADLINE_MS) return false;
    if (this.held(workspace, [this.breaker?.lastKey(workspace.id, from), "worker_boot_timeout"], now, from)) return false;
    // The miss that opens the breaker is held as well.
    this.recordBootFailure(workspace.id, "worker_boot_timeout", "worker_boot_timeout", now);
    return !this.held(workspace, ["worker_boot_timeout"], now, from);
  }

  /** Where a boot's deadline, and so its hold, counts from: a wake's from its start; a create's from the create or the
   * tick that saw its base live (base_ready_at), and not at all while that base is still preparing. */
  private bootStart(workspace: CloudV2LifecycleWorkspace, now: number): number {
    if (workspace.state !== "creating") return Date.parse(workspace.updatedAt);
    return workspace.preparing ? now
      : Math.max(Date.parse(workspace.createdAt), workspace.baseReadyAt ? Date.parse(workspace.baseReadyAt) : 0);
  }

  /** When this start began to wait for a place at Boat: its first refusal, or its request when only the row still says that
   * it waits (after a restart, or behind others). Undefined when it does not wait, and once it has its machine. */
  private waitsSince(workspace: CloudV2LifecycleWorkspace, now: number): number | undefined {
    if (!workspace.needsStart) return undefined;
    return this.queue.firstRefusal(workspace) ?? (workspace.waitsForPlace ? this.bootStart(workspace, now) : undefined);
  }
  private waitOver(workspace: CloudV2LifecycleWorkspace, now: number): boolean {
    return now - (this.waitsSince(workspace, now) ?? now) >= CLOUD_V2_START_WAIT_MS;
  }

  /** Before a step asks Boat for a machine. True when it does not ask now: its hour is over and it fails as a refused
   * start does, or another start asks for all. */
  private async waitsForPlace(workspace: CloudV2LifecycleWorkspace, now: number): Promise<boolean> {
    if (workspace.state === "creating" ? workspace.boatSandboxId : !workspace.needsStart) return false;
    if (this.waitOver(workspace, now)) {
      await this.deps.store.transition(workspace.id, [workspace.state], "failed",
        { errorCode: workspace.restorePending ? "checkpoint_restore_failed" : "provider_rate_limited" });
      return true;
    }
    if (this.queue.passes(workspace.id)) return false;
    await this.deps.store.defer(workspace.id, workspace.state, workspace.needsStart ? CLOUD_V2_START_RETRY_MS : 0, { failure: true, waits: true });
    return true;
  }

  /** Boat gave this start its machine. When it asked for all, the others go on at once. */
  private placed(workspace: CloudV2LifecycleWorkspace): void {
    if (this.queue.placed(workspace.id)) this.notice();
    this.deps.compute.freeStarts?.look?.();
  }

  /** For a start that waited for a place, the time to boot counts from the machine, not from the wait for it. */
  private bootFrom(workspace: CloudV2LifecycleWorkspace, now: number): number {
    return Math.max(this.bootStart(workspace, now), workspace.waitsForPlace && workspace.boatSandboxId ? this.queue.machineSince(workspace) ?? 0 : 0);
  }

  private recordBootFailure(workspaceId: string, code: string, key: string, now: number): void {
    const opened = this.breaker?.record(workspaceId, code, key, now);
    if (opened) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
      `[cloud-v2] wake breaker open: ${key} failed for ${opened.workspaces} workspaces in ${CLOUD_V2_BREAKER_WINDOW_MS / 60_000} minutes; `
      + "creates and wakes failing that way are held and retried for up to 2 hours instead of failing");
  }

  /** Kept creating or starting (retried as before) instead of failed, while an open breaker covers the failure. */
  private held(workspace: CloudV2LifecycleWorkspace, keys: readonly (string | undefined)[], now: number,
    startedAt = this.bootStart(workspace, now)): boolean {
    const hold = this.breaker?.holds(workspace.id, keys, startedAt, now);
    if (hold?.first) this.deps.logger?.warn(`[cloud-v2] wake held by breaker (${hold.key}) workspace=${workspace.id.slice(0, 8)}`);
    return !!hold;
  }

  /** While a breaker is open: closed by the first wake anywhere that reaches running after it opened, or given up
   * after the hold, when held wakes fail as before. */
  private async checkBreaker(now: number): Promise<void> {
    const breaker = this.breaker;
    if (!breaker?.isOpen) return;
    const alert = (this.deps.logger?.error ?? this.deps.logger?.warn)?.bind(this.deps.logger);
    for (const key of breaker.expire(now)) alert?.(`[cloud-v2] wake breaker gave up after 2 hours: ${key}; held creates and wakes fail as before`);
    const since = breaker.openedAt;
    if (since === null || now < this.nextBreakerCheck || !this.deps.store.wakeSucceededSince) return;
    this.nextBreakerCheck = now + 30_000;
    if (!await this.deps.store.wakeSucceededSince(new Date(since)).catch(() => false)) return;
    const closed = breaker.close(now);
    this.deps.logger?.warn(`[cloud-v2] wake breaker closed: a wake succeeded (${closed.keys.join(", ")}); ${closed.held} held workspace(s) continue`);
  }

  /** Never creates, forks or resumes a machine: each is a Boat start. A Stop that failed with turns open is finished in
   * its own generation. A generation that ran gets the ordinary stop (a new generation, with its probe or checkpoint)
   * whether its machine is up, archived or gone: its disk may hold work the generation's backup does not cover. A wake
   * that never ran ends stopped in the same generation; an up machine has its worker switched off and is stopped first. */
  private async healFailedWorkspaces(now: number): Promise<void> {
    const { store, compute } = this.deps;
    if (!store.healCandidates || !store.healDue || !store.healFailed) return;
    for (const candidate of await store.healCandidates(new Date(now - CLOUD_V2_HEAL_AFTER_MS), HEAL_BATCH)) {
      // A shutdown's drain is short and archive confirmation is not: stopping a machine its workspace no longer
      // records would be left to the next scan, so none starts once shutdown has begun.
      if (this.stopped) return;
      try {
        // Its own stop, finished by the ordinary stopping step, retires the run's open turns. A pending restore with no
        // machine has nothing that step could stop without allocating one; the direct stop below retires them too.
        if (candidate.interruptedStop && (candidate.boatSandboxId || !candidate.restorePending)) {
          if (await store.healFailed(candidate, "stopping")) this.deps.logger?.warn(`[cloud-v2] failed workspace healed (stop finished) workspace=${candidate.id.slice(0, 8)}`);
          continue;
        }
        if (candidate.ran && !candidate.restorePending) {
          if (await store.healFailed(candidate, "stopping")) this.deps.logger?.warn(`[cloud-v2] failed workspace healed (stopping) workspace=${candidate.id.slice(0, 8)}`);
          continue;
        }
        let state: string | null = null, archivedAt: Date | null = null;
        if (candidate.boatSandboxId) {
          try { ({ state, stoppedAt: archivedAt = null } = await compute.inspect(candidate.boatSandboxId)); }
          catch (error) { if (!sandboxLost(error)) throw error; }
        }
        const up = state === "running" || state === "idle";
        if (candidate.boatSandboxId && (state === "deleted" || state === null)) {
          if (!await this.confirmedGone(candidate.boatSandboxId)) continue;
          state = null;
        }
        // Starting, stopping or resuming on Boat's side: looked at again on a later scan.
        if (state !== null && !up && state !== "archived") continue;
        // Retention's 14-day clock counts from Boat's own stop.
        let stop: { stoppedAt?: Date; archiveFailed?: boolean; workerOffUnverified?: boolean } = archivedAt ? { stoppedAt: archivedAt } : {};
        if (up) {
          if (this.stopped) return;
          // Re-read before touching the machine: a Start since the scan owns it now.
          if (!await store.healDue(candidate)) continue;
          if (this.stopped) return;
          const workerOff = await this.switchWorkerOff(candidate.boatSandboxId!);
          if (!await store.healDue(candidate)) continue;
          if (this.stopped) return;
          const stopped = await stopKeepingWrites(compute, candidate.boatSandboxId!, { sleep: ms => this.pause(ms), reads: STOP_SETTLE_READS,
            archiveReads: ARCHIVE_CONFIRM_READS, archiveIntervalMs: ARCHIVE_CONFIRM_MS });
          stop = { ...(stopped.stoppedAt ? { stoppedAt: stopped.stoppedAt } : {}), ...(archiveSuspect(stopped) ? { archiveFailed: true } : {}),
            ...(workerOff ? {} : { workerOffUnverified: true }) };
        }
        if (await store.healFailed(candidate, "stopped", stop)) this.deps.logger?.warn(`[cloud-v2] failed workspace healed (stopped) workspace=${candidate.id.slice(0, 8)}`);
      } catch (error) {
        this.deps.logger?.warn(`[cloud-v2] failed workspace heal failed (${errorCode(error)}) workspace=${candidate.id.slice(0, 8)}`);
      }
    }
  }

  /** Stops and disables the worker service, then checks both took (boat-fake.ts, "worker unit stays
   * disabled": an explicit stop freezes a running worker and resume restores it; a fork or a cold
   * resume starts an enabled one). Two attempts, each bounded by its commands' timeouts. */
  private async switchWorkerOff(sandboxId: string, between?: () => Promise<void>): Promise<boolean> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.deps.compute.exec(sandboxId, WORKER_OFF_COMMAND, CLOUD_V2_BACKUP_PROBE_SECONDS);
        await between?.();
        const unit = await this.deps.compute.exec(sandboxId, WORKER_UNIT_CHECK, CLOUD_V2_BACKUP_PROBE_SECONDS);
        await between?.();
        if (unit.exitCode === 0 && !unit.timedOut && workerUnitOff(unit.stdout)) return true;
      } catch (error) {
        // A maintenance wake taken over stops here; anything else is retried once, then recorded as unverified.
        if (error instanceof MaintenanceReleased) throw error;
      }
    }
    return false;
  }

  /** Retention S3: the scrubbed environment files, from the backup, onto the resumed machine before its
   * worker starts. Twice within the open's own bound; false sends the open to the full restore. */
  private async restoreScrubbedEnvironment(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<boolean> {
    const checkpoints = this.deps.checkpoints, checkpoint = workspace.checkpoint;
    if (!checkpoints || !checkpoint) return false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let key: Buffer | undefined;
      try {
        key = checkpoints.open(checkpoint.key, workspace.id, checkpoint.object);
        const others = (await this.checkouts(workspace)).repositories;
        const command = environmentRestoreCommand({ checkoutPath: workspaceCheckoutPath(workspace), home: CLOUD_V2_HOME, key,
          sha256: checkpoint.sha256, downloadUrl: await checkpoints.storage.downloadUrl(workspace.id, checkpoint.object),
          repositories: others.map(entry => `${CLOUD_V2_HOME}/${entry.checkoutFolder}`) });
        const result = await this.deps.compute.exec(sandboxId, command, CLOUD_V2_CHECKPOINT_SECONDS);
        if (result.exitCode === 0 && !result.timedOut && parseEnvironmentRestore(result.stdout)) return true;
      } catch (error) {
        this.deps.logger?.warn(`[cloud-v2] scrubbed environment restore failed (${errorCode(error)}) workspace=${workspace.id.slice(0, 8)}`);
      } finally { key?.fill(0); }
    }
    (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
      `[cloud-v2] could not put the scrubbed environment back; rebuilding from the backup workspace=${workspace.id.slice(0, 8)}`);
    return false;
  }

  /** Saves the stopped worker's checkpoint. Never blocks the stop: a failure
   * keeps the previous checkpoint and records why. */
  /** Resolves whether this stop now has a checkpoint of its own. */
  private async checkpoint(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<boolean> {
    if (!this.deps.checkpoints) return false;
    // A retried stop already saved this one.
    if (workspace.checkpoint?.stopGeneration === workspace.stopGeneration) return true;
    return await this.capture(workspace, sandboxId, sandboxId, "stop", async () => {
      await this.deps.store.defer(workspace.id, "stopping", CHECKPOINT_LEASE_MS, { failure: true, stopGeneration: workspace.stopGeneration });
    }).then(outcome => outcome !== "fenced", () => false);
  }

  /** Runs the checkpoint command on `vm` and records the result for the stop
   * of `owner`, the workspace's VM: `vm` itself, or a fork of it for a retry.
   * Resolves whether it saved a new checkpoint, kept the last one, or was
   * fenced out; rejects, after recording why, when it saved nothing. */
  private async capture(workspace: CloudV2LifecycleWorkspace, vm: string, owner: string, scope: CloudV2CheckpointScope,
    before: () => Promise<void> = async () => {}): Promise<"saved" | "unchanged" | "fenced"> {
    const checkpoints = this.deps.checkpoints!, store = this.deps.store, generation = workspace.stopGeneration;
    const object = cloudV2CheckpointObject(workspace.id, randomUUID()), key = randomBytes(32);
    const uploadUntil = new Date((this.deps.now?.() ?? Date.now()) + UPLOAD_HORIZON_MS);
    // A stop's own calls keep their original shape; a retry names its scope.
    const scoped = scope === "stop" ? [] as const : [scope] as const;
    // Whether this upload is known to be over, whatever its outcome.
    let settled = false;
    // Why it failed, as closed values only: never Boat's or the VM's own text.
    let cause = "";
    try {
      await before();
      // Recorded before the URL exists. A stop that no longer owns the VM, for
      // instance once deletion began, issues no upload at all.
      if (!await store.checkpointUpload(workspace.id, owner, generation, object, uploadUntil, ...scoped)) return "fenced";
      const reuse = await this.reusable(workspace);
      // Every repository of a workspace of several, each in its own part of the archive, and each submodule it fetched.
      const { repositories: others, submodules } = await this.checkouts(workspace);
      const command = checkpointCommand({ checkoutPath: workspaceCheckoutPath(workspace), home: CLOUD_V2_HOME,
        baseBranch: workspace.baseBranch, key, uploadUrl: await checkpoints.storage.uploadUrl(workspace.id, object), ...(reuse ? { reuse } : {}),
        ...(this.deps.fixtureImage?.(workspace) ? { includeBaseHistory: true } : {}),
        ...(this.retention && scope === "retry" ? { backup: true } : {}),
        ...(others.length ? { repositories: others.map(entry => ({ checkoutPath: `${CLOUD_V2_HOME}/${entry.checkoutFolder}`, baseBranch: entry.baseBranch })) } : {}),
        ...(submodules.length ? { submodules: checkpointSubmodules(submodules) } : {}) });
      const { result, saved } = await this.measure(workspace, "checkpoint", async () => {
        const result = await this.deps.compute.exec(vm, command, CLOUD_V2_CHECKPOINT_SECONDS);
        return { result, saved: parseCheckpointResult(result.stdout) };
      }, ({ result, saved }): TimingDetail => saved.ok && result.exitCode === 0 && !result.timedOut ? { checkpoint: saved.unchanged ? "unchanged" : "saved" } : {});
      // A failure before the upload step never started one. A failed upload,
      // a timeout or a lost reply may still land, so its intent stays.
      if (!saved.ok) {
        settled = !result.timedOut && saved.step !== "upload" && saved.step !== "unknown";
        cause = result.timedOut ? "timeout" : CHECKPOINT_STEPS.has(saved.step) ? `step_${saved.step}` : "no_result";
        throw checkpointError(saved.code);
      }
      if (result.exitCode !== 0 || result.timedOut) { cause = result.timedOut ? "timeout" : "exit"; throw checkpointError("checkpoint_failed"); }
      // curl reported the upload complete, or there was nothing to upload, so nothing is in flight.
      settled = true;
      if (saved.unchanged) {
        // Only an answer about the checkpoint it was asked to compare with counts.
        if (!reuse || !workspace.checkpoint || saved.fingerprint !== reuse.fingerprint) { cause = "fingerprint"; throw checkpointError("checkpoint_failed"); }
        // Nothing was uploaded under the new name; remove anything that was.
        await checkpoints.storage.delete(workspace.id, object).catch(() => {});
        return await store.checkpointUnchanged(workspace.id, owner, generation, workspace.checkpoint.object, ...scoped) ? "unchanged" : "fenced";
      }
      if (await checkpoints.storage.size(workspace.id, object) !== saved.bytes) { cause = "size"; throw checkpointError("checkpoint_upload_failed"); }
      // Only this stop, or a retry of it, records it: a late save from an earlier stop is refused.
      const recorded = await store.saveCheckpoint(workspace.id, owner, generation,
        { object, key: checkpoints.seal(key, workspace.id, object), sha256: saved.sha256, bytes: saved.bytes, ...(saved.reuse ? { reuse: saved.reuse } : {}),
          ...(result.stdout.split(/\r?\n/).includes(CHECKPOINT_PARTIAL) ? { partial: true } : {}) },
        ...scoped);
      // Only the checkpoint this one replaced is retired, never anything newer;
      // anything a crashed upload left goes with the workspace.
      if (recorded && recorded.replaced) await checkpoints.storage.delete(workspace.id, recorded.replaced)
        .catch(error => this.deps.logger?.warn(`[cloud-v2] checkpoint retire failed (${errorCode(error)})`));
      if (!recorded) await checkpoints.storage.delete(workspace.id, object).catch(() => {});
      return recorded ? "saved" : "fenced";
    } catch (error) {
      const code = checkpointCode(error);
      // A provider refusal, such as a command on a VM Boat already stopped, names its own code.
      this.deps.logger?.warn(`[cloud-v2] checkpoint failed (${code}) workspace=${workspace.id.slice(0, 8)} scope=${scope} cause=${cause || errorCode(error)}`);
      await store.checkpointFailed(workspace.id, owner, generation, code, ...scoped).catch(() => {});
      await checkpoints.storage.delete(workspace.id, object).catch(() => {});
      throw checkpointError(code);
    } finally {
      key.fill(0);
      if (settled) await store.checkpointUploadDone(workspace.id, object).catch(() => {});
    }
  }

  /** What the last checkpoint can be compared by, when it was recorded for
   * that object and the object is still stored in full. */
  private async reusable(workspace: CloudV2LifecycleWorkspace): Promise<CloudV2CheckpointReuse | null> {
    const checkpoint = workspace.checkpoint;
    if (!checkpoint?.reuse || !this.deps.checkpoints) return null;
    const size = await this.deps.checkpoints.storage.size(workspace.id, checkpoint.object).catch(() => null);
    return size === checkpoint.bytes ? checkpoint.reuse : null;
  }

  /** One retry of a stop that has no checkpoint, on a fork of its stopped VM,
   * so the VM itself is never woken and a user can open it meanwhile.
   * Resolves whether a workspace was claimed. */
  private async retryCheckpoint(): Promise<boolean> {
    const { store } = this.deps;
    const retention = this.retention;
    const row = await store.claimCheckpointRetry({ leaseMs: RETRY_LEASE_MS, firstDelayMs: retention ? CLOUD_V2_BACKUP_DELAY_MS : RETRY_FIRST_MS,
      windowMs: CLOUD_V2_CHECKPOINT_RETRY_WINDOW_MS, excludeIds: [...this.inFlight.keys()],
      ...(retention ? { retention: { forksPerHour: this.deps.backupForksPerHour ?? CLOUD_V2_BACKUP_FORKS_PER_HOUR,
        maintenance: { perHour: this.deps.maintenancePerHour ?? CLOUD_V2_MAINTENANCE_PER_HOUR, perDay: this.deps.maintenancePerDay ?? CLOUD_V2_MAINTENANCE_PER_DAY } } } : {}) });
    if (!row) return false;
    const { retry } = row;
    // A fork an earlier attempt may have left goes first, whatever comes next.
    if (row.checkpointRetryFork && !await this.removeFork(row, row.checkpointRetryFork)) return false;
    const source = row.boatSandboxId;
    if (row.state !== "stopped" || !source || row.restorePending || row.checkpoint?.stopGeneration === row.stopGeneration) {
      await store.checkpointRetryNext(row.id, retry.generation, { done: true });
      return true;
    }
    const now = this.deps.now?.() ?? Date.now(), until = Date.parse(retry.stoppedAt) + CLOUD_V2_CHECKPOINT_RETRY_WINDOW_MS;
    if (now >= until) { await this.retriesExhausted(row, retry, "checkpoint_failed"); return true; }
    // Boat forks only a VM whose stop has finished archiving: it refuses one still
    // archiving before making anything (boat-fake.ts, "Boat refuses a fork of a machine still archiving").
    let inspected: { name: string | null; state: string };
    try { inspected = await this.deps.compute.inspect(source); }
    catch (error) {
      if (!sandboxLost(error)) throw error;
      if (await this.confirmedGone(source)) await this.retriesExhausted(row, retry, "checkpoint_failed");
      else await store.checkpointRetryNext(row.id, retry.generation, { at: new Date(now + ARCHIVING_RECHECK_MS) });
      return true;
    }
    if (inspected.state !== "archived") {
      // A stop Boat accepted but then failed left the VM running; Boat's own
      // guard still refuses one that would lose writes.
      // Fenced to this stop: a wake meanwhile owns the VM.
      // As a person's stop: never while a snapshot attempt is in progress, and a suspect archive is recorded for this stop.
      if (inspected.state !== "archiving" && await store.stopCurrent(row.id, row.stopGeneration, "stopped")) {
        const stopped = await stopKeepingWrites(this.deps.compute, source, { sleep: ms => this.pause(ms), reads: STOP_SETTLE_READS,
          archiveReads: ARCHIVE_CONFIRM_READS, archiveIntervalMs: ARCHIVE_CONFIRM_MS })
          .catch(error => { this.deps.logger?.warn(`[cloud-v2] checkpoint retry stop failed (${errorCode(error)})`); return null; });
        if (stopped && archiveSuspect(stopped)) {
          (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
            `[cloud-v2] stop archive may lack the machine's last writes (${stopped.failed ? "failed_attempt" : "attempt_before_stop"}) workspace=${row.id.slice(0, 8)}`);
          await store.recordStopArchiveSuspect(row.id, row.stopGeneration);
        }
        // Archived now: the next pass forks it.
        if (stopped) { await store.checkpointRetryNext(row.id, retry.generation, { at: new Date(now) }); return true; }
      }
      const next = now + (inspected.state === "archiving" ? ARCHIVING_RECHECK_MS : RETRY_BACKOFF_MS[Math.min(retry.attempts, RETRY_BACKOFF_MS.length - 1)]!);
      if (next >= until) await this.retriesExhausted(row, retry, "checkpoint_failed");
      else await store.checkpointRetryNext(row.id, retry.generation, { at: new Date(next) });
      return true;
    }
    // Only beginCheckpointFork spends an attempt and maintenance budget.
    const price = this.deps.compute.freeStarts;
    if (price && !await price.allow()) {
      await store.checkpointRetryNext(row.id, retry.generation, { at: new Date(now + MAINTENANCE_SCAN_MS) });
      return false;
    }
    const attempt = randomUUID();
    // Boat names every fork after its source. Recording that name, and asking
    // for it, keeps a fork findable whichever name Boat applies.
    const fork = await store.beginCheckpointFork(row.id, retry.generation, { attempt, name: inspected.name ? `${inspected.name} fork` : "", source }, retention);
    // The workspace was woken, stopped again or deleted meanwhile.
    if (!fork) { await store.checkpointRetryNext(row.id, retry.generation, { done: true }); return true; }
    let outcome: "saved" | "unchanged" | "fenced" | null = null, code: CloudV2CheckpointError = "checkpoint_failed", final = false, absent = false, unsafe = false;
    let forking = true;
    try {
      let sandboxId: string;
      try { ({ sandboxId } = await this.deps.compute.fork(source, { ...workspaceMachine(row, "backup-copy"), key: forkKey(row.id, attempt), ...(fork.name ? { name: fork.name } : {}), ttlSeconds: FORK_TTL_SECONDS })); }
      catch (error) { absent = neverCreated(error); throw error; }
      forking = false;
      fork.sandboxId = sandboxId;
      await store.checkpointForkCreated(row.id, attempt, sandboxId);
      await this.untilReady(sandboxId);
      // The capture reads the fork once its restore settled (boat-disk.ts); it goes on either way.
      await diskSettled(this.deps.compute, sandboxId, { sleep: ms => this.pause(ms) }).catch(() => "unknown");
      // A fork is a fresh boot that starts every enabled unit (boat-fake.ts, "worker unit stays
      // disabled"). The fork is ours and goes afterwards: a worker it started is switched off
      // there first; one that will not switch off is never used.
      if (retention) {
        const unit = await this.deps.compute.exec(sandboxId, WORKER_UNIT_CHECK, 30).catch(() => null);
        if (!unit || unit.exitCode !== 0 || unit.timedOut || !workerUnitOff(unit.stdout)) {
          (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
            `[cloud-v2] backup fork had its worker unit on (not switched off at the stop); switching it off there workspace=${row.id.slice(0, 8)}`);
          if (!await this.switchWorkerOff(sandboxId)) {
            unsafe = true;
            throw checkpointError("checkpoint_failed");
          }
        }
      }
      outcome = await this.capture(row, sandboxId, source, "retry");
    } catch (error) {
      code = checkpointCode(error);
      // Nothing is left to fork from, and a stopped disk never shrinks.
      final = (forking && sandboxLost(error) && await this.confirmedGone(source)) || code === "checkpoint_too_large" || unsafe;
      if (unsafe) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
        `[cloud-v2] backup fork refused: its worker unit is on (left enabled at the stop) workspace=${row.id.slice(0, 8)}`);
      if (!(CLOUD_V2_CHECKPOINT_ERRORS as readonly string[]).includes(errorCode(error)))
        this.deps.logger?.warn(`[cloud-v2] checkpoint retry failed (${errorCode(error)})`);
    } finally {
      if (absent) await store.checkpointForkGone(row.id, attempt).catch(() => {});
      // Kept recorded when Boat cannot confirm; the next claim removes it.
      else await this.removeFork(row, fork).catch(error => this.deps.logger?.warn(`[cloud-v2] checkpoint fork cleanup failed (${errorCode(error)})`));
    }
    if (outcome) { await store.checkpointRetryNext(row.id, retry.generation, { done: true }); return true; }
    const next = (this.deps.now?.() ?? Date.now()) + RETRY_BACKOFF_MS[Math.min(retry.attempts, RETRY_BACKOFF_MS.length - 1)]!;
    if (final || next >= until) await this.retriesExhausted(row, retry, code);
    else await store.checkpointRetryNext(row.id, retry.generation, { at: new Date(next) });
    return true;
  }

  /** The alert: this stop has no checkpoint, and none will be retried. A
   * restore after Boat deletes the VM uses the previous checkpoint, if any. */
  private async retriesExhausted(workspace: CloudV2LifecycleWorkspace, retry: CloudV2CheckpointRetry, code: string): Promise<void> {
    await this.deps.store.checkpointRetryNext(workspace.id, retry.generation, { exhausted: true });
    const line = `[cloud-v2] checkpoint retries exhausted (${code}) workspace=${workspace.id.slice(0, 8)} previous=${workspace.checkpoint ? "kept" : "none"}`;
    (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger, line);
  }

  /** Deletes a retry's fork, finding it by its request first when the reply
   * never arrived. Throws, keeping the record, while Boat cannot confirm. */
  private async removeFork(workspace: CloudV2LifecycleWorkspace, fork: CloudV2CheckpointFork): Promise<boolean> {
    const { compute, store } = this.deps;
    let sandboxId = fork.sandboxId;
    if (!sandboxId) {
      if ((this.deps.now?.() ?? Date.now()) - Date.parse(fork.requestedAt) < CREATE_KEY_MS) {
        // A replay can itself make a machine if the first request never arrived.
        if (compute.freeStarts && !await compute.freeStarts.allow()) return false;
        try { ({ sandboxId } = await compute.fork(fork.source, { ...workspaceMachine(workspace, "backup-copy"), key: forkKey(workspace.id, fork.attempt), ...(fork.name ? { name: fork.name } : {}), ttlSeconds: FORK_TTL_SECONDS })); }
        catch (error) { if (!neverCreated(error)) throw error; }
      // With ready copies many VMs share one fork name, so a name could find
      // another workspace's fork; only its key is trusted, and its lease ends it.
      } else if (fork.name && !this.deps.readyCopies) sandboxId = await compute.findSandbox(fork.name, new Date(Date.parse(fork.requestedAt) - 10 * 60_000));
      // Without a name nothing can find it. Its lease archives it within the hour,
      // but a lease is not a delete: the stopped fork stays until Boat's own
      // retention removes it (boat-fake.ts, "a fork's lease is not a delete").
      else if (this.retention) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
        `[cloud-v2] backup fork leaked (provider_not_found) workspace=${workspace.id.slice(0, 8)} source=${fork.source}`);
      else this.deps.logger?.warn("[cloud-v2] checkpoint fork unrecoverable (provider_not_found)");
    }
    if (sandboxId) await deleteBoatMachine(compute, sandboxId, workspaceMachine(workspace, "backup-copy"));
    await store.checkpointForkGone(workspace.id, fork.attempt);
    return true;
  }

  /** Boat accepts a stop and archives the VM afterwards, and can still fail
   * it then, e.g. refusing one without a recent snapshot of its own. Only
   * `archived` makes the workspace stopped. */
  /** Resolves Boat's stoppedAt: set only once archived, it is the archive's end, not when the stop was asked for. */
  private pause(ms: number): Promise<void> { return (this.deps.sleep ?? (value => new Promise(resolve => setTimeout(resolve, value))))(ms); }

  private async untilArchived(sandboxId: string): Promise<Date | null> {
    for (let read = 1; read <= ARCHIVE_CONFIRM_READS; read++) {
      const { state, stoppedAt } = await this.deps.compute.inspect(sandboxId);
      if (state === "archived") return stoppedAt ?? null;
      if (state !== "archiving") break;
      if (read < ARCHIVE_CONFIRM_READS) await (this.deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(ARCHIVE_CONFIRM_MS);
    }
    throw Object.assign(new Error("Boat has not stopped the VM"), { code: "provider_stop_incomplete" });
  }

  /** A fork boots like a new VM; a slow boot is not a failed checkpoint. */
  private async untilReady(sandboxId: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const ready = await this.deps.compute.exec(sandboxId, "true", 30);
        if (ready.exitCode === 0 && !ready.timedOut) return;
      } catch (error) { if (sandboxLost(error) || attempt >= FORK_READY_ATTEMPTS) throw error; }
      if (attempt >= FORK_READY_ATTEMPTS) throw Object.assign(new Error("fork never became ready"), { code: "provider_request_failed" });
      await (this.deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(5_000);
    }
  }

  /** Retention: a lost VM starts again without a checkpoint when the latest stop left nothing that
   * is not on GitHub, or when there is no backup at all (then the loss is recorded on the workspace,
   * never a dead end). Shared execution keeps today's behavior. */
  private cleanRestore(workspace: CloudV2LifecycleWorkspace): boolean {
    return this.retention && !workspace.botParent?.projectless && (workspace.stopProbe === "clean" || !workspace.checkpoint) && !workspace.restorePending && workspace.executionIntent === undefined;
  }

  private async requireConfirmedLoss(workspace: CloudV2LifecycleWorkspace & { attempts: number }, sandboxId: string): Promise<void> {
    if (await this.confirmedGone(sandboxId).catch(() => false)) return;
    if (workspace.attempts >= CLOUD_V2_LOSS_UNCONFIRMED_ALERT) (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
      `[cloud-v2] ${workspace.state === "starting" ? "resume" : "stop"} keeps failing but Boat still has the machine; not rebuilding workspace=${workspace.id.slice(0, 8)} attempts=${workspace.attempts}`);
    throw Object.assign(new Error("Boat has not confirmed the machine gone"), { code: "provider_loss_unconfirmed" });
  }

  /** Two inspect reads CLOUD_V2_LOSS_CONFIRM_MS apart both report the machine gone: not found,
   * deleted, or archived with no snapshot left. An explicit snapshot verdict wins over the
   * expiry timestamp. An archived machine with neither field is still unconfirmed. */
  private async confirmedGone(sandboxId: string, seen?: (inspected: Awaited<ReturnType<CloudV2Compute["inspect"]>>) => void): Promise<boolean> {
    const gone = async () => {
      try {
        const inspected = await this.deps.compute.inspect(sandboxId);
        seen?.(inspected);
        if (inspected.state !== "archived") return inspected.state === "deleted";
        return inspected.snapshotAvailable === undefined ? inspected.dataExpiredAt != null : !inspected.snapshotAvailable;
      } catch (error) { if (sandboxLost(error)) return true; throw error; }
    };
    if (!await gone()) return false;
    await this.pause(CLOUD_V2_LOSS_CONFIRM_MS);
    return gone();
  }

  /** Retention's replacement for a lost VM whose workspace had nothing off GitHub at
   * its latest stop: a fork of the project's ready copy, else a new VM from the
   * Cloud Computer with its repositories cloned, then each workspace branch. One
   * key per stop finds the same VM again on a retry; it is recorded only once it
   * holds the workspace, so the next step never treats a half-made one as ready. */
  private async cleanReplacement(workspace: CloudV2LifecycleWorkspace, lost: string | null, bootEnv: Record<string, string>): Promise<string | null> {
    const { store, compute } = this.deps, key = `restore-clean:${workspace.id}:${workspace.stopGeneration}`;
    const start = this.deps.now?.() ?? Date.now();
    const fixtureImage = this.deps.fixtureImage?.(workspace);
    const source = fixtureImage ? null : await this.deps.restoreSource?.(workspace).catch(() => null) ?? null;
    let sandboxId: string | null = null;
    let emptyRepositoryIds: string[] | null = null;
    if (source) {
      try { ({ sandboxId } = await compute.fork(source.machineId, { ...workspaceMachine(workspace, "workspace"), key, ttlSeconds: CLOUD_V2_LEASE_SECONDS })); }
      catch (error) {
        if (!forkGone(error)) throw error;
        this.deps.logger?.warn(`[cloud-v2] ready copy fork refused for a restore; creating from the Cloud Computer (${errorCode(error)})`);
      }
      if (sandboxId && await this.forkCheckoutsOrClone(workspace, sandboxId, source.machineId))
        emptyRepositoryIds = source.emptyRepositoryIds;
    }
    if (!sandboxId) {
      // The organization's live Cloud Computer, as a backup restore uses (store.pinRestoreImage): never the
      // workspace's earlier build, whose snapshot is gone once a newer one is live.
      const image = fixtureImage ?? await store.pinRestoreImage(workspace.id);
      if (!image) { await store.transition(workspace.id, ["starting"], "failed", { errorCode: "cloud_computer_build_required" }); return null; }
      ({ sandboxId } = await compute.create({ ...workspaceMachine(workspace, "workspace"), key: `${key}:create`, requestedAt: workspace.updatedAt,
        name: `${this.deps.sandboxName(workspace)}-c${workspace.stopGeneration}`, env: bootEnv,
        ...(image.from ? { from: image.from } : {}) }));
      this.placed(workspace);
      if (image.prune.length || !image.from) await this.prepareImage(sandboxId, image);
      if (!image.checkout) {
        if (!this.deps.prepareRepository) throw Object.assign(new Error("no clone path"), { code: "cloud_source_checkout_failed" });
        await this.deps.prepareRepository(workspace, sandboxId);
      }
    }
    await this.restoreBranches(workspace, sandboxId);
    if (!await store.replaceLostSandbox(workspace.id, lost, sandboxId, new Date(this.deps.now?.() ?? Date.now()), emptyRepositoryIds, workspace.stopGeneration)) return null;
    if (lost) await compute.stop(lost).catch(() => {});
    if (workspace.stopProbe !== "clean") (this.deps.logger?.error ?? this.deps.logger?.warn)?.call(this.deps.logger,
      `[cloud-v2] rebuilt a workspace whose machine is gone without a backup workspace=${workspace.id.slice(0, 8)}`);
    emitCloudV2Timing(this.deps.timing, { workspaceId: workspace.id.slice(0, 8), state: workspace.state, phase: "checkpoint_restore",
      durationMs: Math.max(0, Math.round((this.deps.now?.() ?? Date.now()) - start)), checkpoint: "none" });
    return sandboxId;
  }

  /** A fork of a ready copy, read at once (a fork serves its archive's files from its first second): every checkout of the
   * workspace there, or a direct clone of the missing ones (a copy's archive may lack what its build wrote).
   * Returns whether the worker can use the build's setup for every checkout. */
  private async forkCheckoutsOrClone(workspace: CloudV2LifecycleWorkspace, sandboxId: string, source: string): Promise<boolean> {
    // The copy's own record when there is one: every checkout at its recorded commit, and a copy that lacks one distrusted.
    const verified = await this.deps.readyCopies?.verifyMachine?.(source, sandboxId).catch(() => false);
    if (verified === true) return true;
    if (verified === false) { await this.cloneDirectly(workspace, sandboxId); return false; }
    // No copy's record to read back by: every checkout must at least be there.
    const paths = [workspaceCheckoutPath(workspace), ...(await this.deps.repositories?.(workspace) ?? []).map(entry => `${CLOUD_V2_HOME}/${entry.checkoutFolder}`)];
    const read = await this.deps.compute.exec(sandboxId, `bash -c ${shellQuote(readyCopyCheckoutsCommand(paths).join("\n"))}`, 120).catch(() => null);
    if (read && read.exitCode === 0 && !read.timedOut && checkoutsMatch(read.stdout, paths.map(() => ({ commit: null })))) return true;
    this.deps.logger?.warn(`[cloud-v2] ready copy fork lacks a checkout; cloning directly workspace=${workspace.id.slice(0, 8)}`);
    await this.cloneDirectly(workspace, sandboxId);
    return false;
  }

  private async cloneDirectly(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void> {
    if (!this.deps.prepareRepository) throw Object.assign(new Error("no clone path"), { code: "cloud_source_checkout_failed" });
    await this.deps.prepareRepository(workspace, sandboxId);
  }

  /** A restore without a checkpoint: every repository's workspace branch is
   * created from GitHub's when GitHub has it. When it does not (never pushed),
   * nothing is done and the worker creates it from the base branch, as at
   * create. Any other GitHub failure fails the step, which is retried. */
  /** The repositories after the first and the submodules it fetched: one dependency call, as `repositories` was. */
  private async checkouts(workspace: CloudV2LifecycleWorkspace): Promise<WorkspaceCheckouts> {
    if (this.deps.checkouts) return this.deps.checkouts(workspace);
    return { repositories: await this.deps.repositories?.(workspace) ?? [], submodules: [] };
  }

  private async restoreBranches(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void> {
    await this.deps.authorizeWorkspace?.(workspace);
    if (this.deps.fixtureImage?.(workspace)) {
      const result = await this.deps.compute.exec(sandboxId, restoreBranchCommand(workspaceCheckoutPath(workspace), workspace.branch, true), 300);
      if (result.exitCode !== 0 || result.timedOut) throw checkpointError("checkpoint_restore_failed");
      return;
    }
    const others = new Map(((await this.checkouts(workspace)).repositories).map(entry => [entry.repository.toLowerCase(), entry.checkoutFolder]));
    for (const entry of await this.deps.store.workspaceBranches(workspace.id)) {
      const dir = entry.position === 0 ? workspaceCheckoutPath(workspace) : others.get(entry.repository.toLowerCase());
      if (!dir) continue;
      const path = entry.position === 0 ? dir : `${CLOUD_V2_HOME}/${dir}`;
      if (!/^[A-Za-z0-9._/-]{1,255}$/.test(entry.branch) || entry.branch.startsWith("-") || !path.startsWith(`${CLOUD_V2_HOME}/`)) continue;
      const token = entry.position === 0 ? await this.deps.githubToken?.(workspace) : await this.deps.githubToken?.(workspace, entry.repository);
      const result = await this.deps.compute.execLong(sandboxId, restoreBranchCommand(path, entry.branch), 300,
        `Authorization: Basic ${Buffer.from(`x-access-token:${token?.token ?? ""}`).toString("base64")}\n`);
      if (result.exitCode !== 0 || result.timedOut) throw checkpointError("checkpoint_restore_failed");
    }
  }

  /** Legacy restores replay in place. An active restore consumes its fresh
   * snapshot before credential delivery; an uncertain retry replaces the VM. */
  private async applyCheckpoint(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void> {
    const checkpoints = this.deps.checkpoints, checkpoint = workspace.checkpoint;
    if (!checkpoints || !checkpoint) throw checkpointError("checkpoint_restore_failed");
    await this.deps.authorizeWorkspace?.(workspace);
    const active = workspace.executionIntent !== undefined;
    if (active && !await this.deps.claimExecutionRestore?.(workspace, sandboxId)) throw checkpointError("checkpoint_restore_failed");
    const fixture = !!this.deps.fixtureImage?.(workspace);
    if (fixture) {
      if (!this.deps.prepareRepository) throw checkpointError("checkpoint_restore_failed");
      await this.deps.prepareRepository(workspace, sandboxId);
    }
    const github = fixture ? null : await this.deps.githubToken?.(workspace) ?? null;
    // Each repository after the first is restored with its own token and clone URL; each planned submodule with its own.
    const { repositories: others, submodules: planned } = fixture ? { repositories: [], submodules: [] } : await this.checkouts(workspace);
    const repositories = await Promise.all(others.map(async entry => {
      const token = await this.deps.githubToken?.(workspace, entry.repository) ?? null;
      // Shared execution fetches every repository's objects with its own token, as for the first.
      if (active && !token) throw checkpointError("checkpoint_restore_failed");
      return { checkoutPath: `${CLOUD_V2_HOME}/${entry.checkoutFolder}`, repositoryUrl: `https://github.com/${entry.repository}.git`,
        ...(token ? { githubToken: token.token } : {}) };
    }));
    const submodules = await this.restoreSubmodules(workspace, planned);
    const key = checkpoints.open(checkpoint.key, workspace.id, checkpoint.object);
    try {
      const command = restoreCommand({ checkoutPath: workspaceCheckoutPath(workspace), home: CLOUD_V2_HOME, key,
        sha256: checkpoint.sha256, downloadUrl: await checkpoints.storage.downloadUrl(workspace.id, checkpoint.object),
        ...(fixture ? { sourcePreloaded: true } : { repositoryUrl: `https://github.com/${workspace.repository}.git` }),
        ...(github ? { githubToken: github.token } : {}), ...(active ? { active: true } : {}),
        ...(repositories.length ? { repositories } : {}), ...(submodules.length ? { submodules } : {}) });
      await this.deps.store.defer(workspace.id, "starting", CHECKPOINT_LEASE_MS, { failure: true });
      await this.deps.assertExecution?.(workspace);
      const result = await this.deps.compute.exec(sandboxId, command, CLOUD_V2_CHECKPOINT_SECONDS);
      await this.deps.assertExecution?.(workspace);
      const restored = parseRestoreResult(result.stdout);
      if (!restored.ok) throw checkpointError(restored.code);
      if (result.exitCode !== 0 || result.timedOut) throw checkpointError("checkpoint_restore_failed");
      // Never blocks the open: the rest is restored, and each such submodule's part is held on the machine, recorded
      // on the row (the document shows it) and tried again at every later open until it is back.
      await this.recordSubmoduleOutcome(workspace, planned, result.stdout, "restore");
    } finally { key.fill(0); }
  }

  /** C4B: what a restore or a held apply printed about submodules, recorded by their places in `planned`. A log line
   * with the count only, never a path; no query when nothing changed. */
  private async recordSubmoduleOutcome(workspace: CloudV2LifecycleWorkspace, planned: readonly WorkspaceSubmoduleCheckout[], stdout: string,
    kind: "restore" | "start"): Promise<void> {
    const { failed, restored } = submoduleOutcome(planned, stdout);
    if (failed.length) this.deps.logger?.warn(`[cloud-v2] ${kind} left ${failed.length} submodule(s) unrestored workspace=${workspace.id.slice(0, 8)}`);
    if (failed.length || restored.length) await this.deps.store.recordUnrestoredSubmodules(workspace.id, { failed, restored });
  }

  /** C4B: a start on the machine a restore left with held submodule parts (a plain wake): puts each back that it can,
   * with its own credential, before the worker starts. Bounded, and never blocks the start. Only for a workspace whose
   * row records some, so any other start costs no command and no query. */
  private async applyHeldSubmodules(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void> {
    try {
      const recorded = workspace.submodulesUnrestored ?? [];
      const planned = (await this.checkouts(workspace)).submodules
        .filter(entry => recorded.some(held => held.position === entry.position && held.path === unrestoredPlace(entry).path));
      if (!planned.length) return;
      const submodules = await this.restoreSubmodules(workspace, planned);
      const result = await this.deps.compute.exec(sandboxId,
        heldSubmodulesCommand({ checkoutPath: workspaceCheckoutPath(workspace), home: CLOUD_V2_HOME, submodules }), HELD_SUBMODULES_SECONDS);
      if (result.exitCode !== 0 || result.timedOut || !result.stdout.split(/\r?\n/).includes("zeros-submodules-held")) throw new Error("held submodules failed");
      await this.recordSubmoduleOutcome(workspace, planned, result.stdout, "start");
    } catch (error) {
      this.deps.logger?.warn(`[cloud-v2] held submodules not tried (${errorCode(error)}) workspace=${workspace.id.slice(0, 8)}`);
    }
  }

  /** Each planned submodule as a restore takes it: a private one with its own read-only token (none when it cannot be
   * had: it then fails on its own if it needs one), a public one with none. */
  private restoreSubmodules(workspace: CloudV2LifecycleWorkspace, planned: readonly WorkspaceSubmoduleCheckout[]): Promise<RestoreSubmodule[]> {
    return restoreSubmodules(planned, async repository => this.deps.submoduleToken?.(workspace, repository));
  }

  private async lookupBaseCommit(workspace: CloudV2LifecycleWorkspace): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const head = await Promise.race([this.deps.remoteHead!(workspace),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), BASE_COMMIT_MS); timer.unref(); })]);
      return head && /^[0-9a-f]{40}$/.test(head) ? head : null;
    } catch { return null; } finally { clearTimeout(timer); }
  }

  /** The short way of a plain wake: one command on the machine's stored address. The store makes the sign-in only when this
   * start has none yet and that address is there, in one write; so no second command with this start's lower number exists.
   * False leaves everything to the two commands, with a new check and a new sign-in. A lost answer is asked for again
   * with the same command; when all are lost the step fails, and the next one takes the two commands. */
  private async startAtOnce(workspace: CloudV2LifecycleWorkspace, sandboxId: string, boot: { runtime: CloudV2Runtime; env: Record<string, string> }, keep?: string): Promise<boolean> {
    const portKeyVersion = this.deps.portKeyVersion;
    if (!portKeyVersion) return false;
    const kept = keep ? { sha256: keep, bootEnv: await this.keptBootEnv(workspace, boot.runtime, keep) } : undefined;
    await this.deps.authorizeWorkspace?.(workspace);
    const token = await this.deps.store.rotateWorkerToken(workspace.id, { state: workspace.state, sandboxId, stopGeneration: workspace.stopGeneration, first: { portKeyVersion } });
    if (!token) return false;
    await this.deps.assertExecution?.(workspace);
    const { version } = await this.measure(workspace, "token_delivery", async () => {
      const result = await this.firstCommand(sandboxId, wakeWorkerCommand({ token, number: signInNumber(workspace), sha256: boot.runtime.sha256, bootEnv: boot.env,
        ...(kept ? { kept } : {}), publicKeys: this.deps.publicKeys, watchdog: this.deps.workerWatchdog === true }), 120, workspace);
      await this.deps.assertExecution?.(workspace);
      const ok = result.exitCode === 0 && !result.timedOut;
      if (ok) this.reportUnfinishedServices(workspace, result.stdout);
      const version = ok ? /^zeros-wake-(?:started|running)-(pin|kept)$/m.exec(result.stdout)?.[1] : undefined;
      const restart = workerRestart(result);
      return { version, waited: result.waited, restart, fallback: version ? undefined : wakeFallback(result, restart) };
    // A failed restart reached sign-in. A miss before it was only a look for the runtime.
    }, ({ version, waited, restart, fallback }): TimingDetail => fallback
      ? { waited, wakeFallback: fallback, ...(restart.restart === "failed" ? restart : { phase: "runtime_install" }) }
      : { waited, ...restart, runtimeKept: version === "kept" });
    if (version) this.checkHelloSoon(workspace, sandboxId, hashCloudV2Token(token));
    if (version === "kept" && keep) {
      this.deps.starts?.runtime(workspace, keep);
      this.stageRuntime(sandboxId, boot.runtime);
    }
    return version !== undefined;
  }

  /** The boot settings for the verified release this machine keeps. */
  private async keptBootEnv(workspace: CloudV2LifecycleWorkspace, runtime: CloudV2Runtime, keep: string): Promise<Record<string, string>> {
    return this.deps.bootEnv(workspace, { sha256: keep, url: async (target = keep) => runtime.url(target) });
  }

  private reportUnfinishedServices(workspace: CloudV2LifecycleWorkspace, stdout: string): void {
    if (stdout.split(/\r?\n/).includes(SERVICES_UNFINISHED))
      this.deps.logger?.warn(`[cloud-v2] an earlier start did not finish switching its services on; trying again workspace=${workspace.id.slice(0, 8)}`);
  }

  /** A single optional look. The durable 30-second poll still owns recovery if
   * this server goes away, the process is active or either read is unclear. */
  private checkHelloSoon(workspace: CloudV2LifecycleWorkspace, sandboxId: string, tokenHash: Buffer): void {
    if (this.stopped || workspace.workerTokenIssued || !this.deps.store.missingWorkerHello) return;
    const id = workspace.id;
    const timer = setTimeout(() => {
      this.helloTimers.delete(timer);
      const task = this.checkHello(id, sandboxId, tokenHash).catch(() => {}).finally(() => this.checkingHello.delete(task));
      this.checkingHello.add(task);
    }, EARLY_HELLO_CHECK_MS);
    this.helloTimers.add(timer);
    timer.unref();
  }

  private async checkHello(id: string, sandboxId: string, tokenHash: Buffer): Promise<void> {
    const { store, compute } = this.deps;
    if (!store.missingWorkerHello || !await store.missingWorkerHello(id, sandboxId, tokenHash, false) || this.stopped) return;
    const result = await compute.exec(sandboxId, "systemctl is-active zeros-worker.service", 5);
    if (this.stopped || result.timedOut || result.exitCode !== 3 || !/^(inactive|failed)$/.test(result.stdout.trim())) return;
    if (await store.missingWorkerHello(id, sandboxId, tokenHash, true)) this.notice();
  }

  /** Null when a worker already holds this start (hello bound its boot). */
  private async deliverToken(workspace: CloudV2LifecycleWorkspace, sandboxId: string, bootEnv: Record<string, string>, later = false, creationRuntimeSha256?: string): Promise<WorkerRestart | null> {
    await this.deps.authorizeWorkspace?.(workspace);
    const token = await this.deps.store.rotateWorkerToken(workspace.id, { state: workspace.state, sandboxId, stopGeneration: workspace.stopGeneration,
      ...(creationRuntimeSha256 ? { creationRuntimeSha256 } : {}) });
    if (!token) return null;
    await this.deps.assertExecution?.(workspace);
    const result = await this.execWhenReady(sandboxId, deliverWorkerTokenCommand(token, bootEnv,
      later ? { watchdog: this.deps.workerWatchdog === true, number: signInNumber(workspace, true), wake: workspace.state === "starting" } : undefined, this.deps.fastWake === true), 30);
    await this.deps.assertExecution?.(workspace);
    if (result.exitCode !== 0 || result.timedOut) throw Object.assign(new Error("token delivery failed"), { code: "worker_token_delivery_failed" });
    if (later) this.reportUnfinishedServices(workspace, result.stdout);
    if (!this.deps.fastWake) return {};
    this.checkHelloSoon(workspace, sandboxId, hashCloudV2Token(token));
    return workerRestart(result);
  }

  private async host(workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<boolean> {
    const route = await this.whenReady("host", () =>
      this.deps.compute.hostPort(sandboxId, { port: CLOUD_V2_WORKER_PORT, localhost: true, title: "Zeros worker" }));
    await this.deps.assertExecution?.(workspace);
    return this.deps.store.setWorkerRoute(workspace.id, sandboxId, route.url, this.deps.sealPortToken(route.token, workspace.id));
  }

  /** Quick when the VM already has the runtime (or may keep `keep`); otherwise
   * downloads it. Token delivery restarts the worker, so this never does. */
  private async ensureRuntime(sandboxId: string, runtime: CloudV2Runtime, keep?: string, later = false, first = true,
    around = (install: string) => install, identify = false): Promise<{ changed: boolean; kept: boolean; waited?: number | undefined; stdout: string }> {
    const command = around(installRuntimeCommand({ sha256: runtime.sha256, url: await runtime.url(), publicKeys: this.deps.publicKeys },
      { ...(keep ? { keep } : {}), ...(identify ? { identify } : {}), restart: false, watchdog: later ? "later" : this.deps.workerWatchdog === true }));
    const result: CloudV2CommandResult & { waited?: number | undefined } = first ? await this.firstCommand(sandboxId, command, 300) : await this.execWhenReady(sandboxId, command, 300);
    if (result.exitCode !== 0 || result.timedOut) throw Object.assign(new Error("runtime install failed"), { code: "worker_runtime_install_failed", [WAITED]: result.waited });
    const lines = result.stdout.split(/\r?\n/);
    return { changed: lines.includes("runtime-changed"), kept: !!keep && lines.includes("runtime-kept"), waited: result.waited, stdout: result.stdout };
  }

  /** Only the channel runtime itself, by object identity. Other pins can share its digest.
   * A refused hello makes the next attempt install the current pin. */
  private async keepableRuntime(workspace: CloudV2LifecycleWorkspace, runtime: CloudV2Runtime): Promise<string | undefined> {
    if (runtime !== this.deps.runtime || workspace.botParent?.projectless || workspace.executionTransitionId ||
        workspace.recoveryAttemptId || workspace.errorCode === CLOUD_V2_RUNTIME_REFUSED || this.deps.fixtureImage?.(workspace)) return undefined;
    if (this.deps.installedRuntime) return this.deps.installedRuntime(workspace.id, !!workspace.botParent);
    const previous = this.deps.previousRuntimeSha256;
    return previous === runtime.sha256 ? undefined : previous;
  }

  /** Unpacks the pin beside the running worker without switching to it; the
   * next wake's install then only moves the link. */
  private stageRuntime(sandboxId: string, runtime: CloudV2Runtime): void {
    void (async () => {
      // Alpha's woken VMs kept their previous runtime on every wake when one staging attempt failed (2026-11-17).
      // Retry a few times, apart; the reason logged is a closed class, never command output.
      let cause = "unknown";
      for (let attempt = 1; attempt <= STAGE_ATTEMPTS; attempt++) {
        try {
          const result = await this.deps.compute.execLong(sandboxId, prepareRuntimeCommand({ sha256: runtime.sha256, url: await runtime.url() }), 300);
          if (result.exitCode === 0 && !result.timedOut) return;
          cause = result.timedOut ? "timeout" : `exit_${Number.isInteger(result.exitCode) ? result.exitCode : "other"}`;
        } catch (error) { cause = errorCode(error); }
        if (attempt < STAGE_ATTEMPTS) await (this.deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(STAGE_RETRY_MS * attempt);
      }
      this.deps.logger?.warn(`[cloud-v2] runtime staging deferred to the next wake (${cause}, attempts=${STAGE_ATTEMPTS})`);
    })().catch(() => {});
  }

  /** A v3 image keeps only this workspace's checkout; the stock image gets the
   * git-lfs a Cloud Computer build would have added. Both are idempotent. */
  private async prepareImage(sandboxId: string, image: { from: string | null; prune: string[] }): Promise<void> {
    if (image.prune.length) {
      const pruned = await this.deps.compute.exec(sandboxId, pruneCloudRepositories(image.prune), 120);
      if (pruned.exitCode !== 0 || pruned.timedOut) throw Object.assign(new Error("prune failed"), { code: "cloud_source_prune_failed" });
    }
    // Without git-lfs a workspace still works; LFS files stay placeholders.
    if (!image.from) await this.deps.compute.exec(sandboxId, GIT_LFS_INSTALL_COMMAND, 300).catch(() => undefined);
  }

  private async boot(workspace: CloudV2Workspace) {
    const runtime = this.deps.runtimeForWorkspace ? await this.deps.runtimeForWorkspace(workspace) : this.deps.runtime;
    return { runtime, env: await this.deps.bootEnv(workspace, runtime) };
  }

  private async measure<T>(workspace: CloudV2Workspace, phase: LifecyclePhase, run: () => Promise<T>, detail?: (value: T) => TimingDetail, fork = false): Promise<T> {
    this.deps.starts?.phase(workspace, phase);
    const start = this.deps.now?.() ?? Date.now();
    let value: T;
    try { value = await run(); }
    catch (error) {
      const durationMs = (this.deps.now?.() ?? Date.now()) - start;
      const restart = this.deps.fastWake && phase === "token_delivery" ? { restart: "unknown" as const } : undefined;
      if (restart) emitCloudV2Timing(this.deps.timing, { workspaceId: workspace.id.slice(0, 8), state: workspace.state, phase, durationMs, ...restart });
      const waited = error && typeof error === "object" ? (error as Record<symbol, unknown>)[WAITED] as number | undefined : undefined;
      const code = errorCode(error);
      // Only a combined wake uses firstCommand during token delivery.
      this.deps.starts?.step(workspace, phase, durationMs, code, restart && waited !== undefined
        ? { ...restart, wakeFallback: code === "provider_request_timeout" ? "timeout" : "unknown" } : restart, waited);
      // When it failed: a phase run alongside slower work (the route, beside repository preparation) is awaited late.
      if (error && typeof error === "object" && !(FAILED_AT in error)) Reflect.defineProperty(error, FAILED_AT, { value: this.deps.now?.() ?? Date.now() });
      throw error;
    }
    const durationMs = Math.max(0, Math.round((this.deps.now?.() ?? Date.now()) - start)), { phase: was = phase, waited, wakeFallback, ...fields } = detail?.(value) ?? {};
    if (!fork || (value && typeof value === "object" && "sandboxId" in value))
      this.deps.starts?.step(workspace, was, durationMs, undefined, wakeFallback ? { ...fields, wakeFallback } : detail && fields, waited);
    if (!fork) emitCloudV2Timing(this.deps.timing, { workspaceId: workspace.id.slice(0, 8), state: workspace.state, phase: was, durationMs, ...fields });
    return value;
  }

  /** The provider holds a start's first command until the machine is ready. The command tells how long it ran there; the
   * rest of the call, with tries that got no answer and the pauses between them, was waiting for the machine. */
  private async firstCommand(sandboxId: string, command: string, timeoutSeconds: number, wake?: CloudV2LifecycleWorkspace): Promise<CloudV2CommandResult & { waited?: number | undefined }> {
    const clock = () => this.deps.now?.() ?? Date.now(), started = clock();
    try {
      const result = await this.execWhenReady(sandboxId, timedCommand(command, !!wake), timeoutSeconds);
      if (wake) this.deps.starts?.commandPressure(wake, result.stdout);
      return { ...result, waited: result.timedOut ? undefined : waitedMs(result.stdout, clock() - started) };
    } catch (error) {
      // Only a measurement: an error that comes again or cannot be marked still tells its own reason.
      if (error && typeof error === "object") Reflect.defineProperty(error, WAITED, { value: clock() - started, configurable: true });
      throw error;
    }
  }

  /** A VM that has just started or resumed can refuse commands for a few seconds. */
  private async execWhenReady(sandboxId: string, command: string, timeoutSeconds: number): Promise<CloudV2CommandResult> {
    return this.whenReady("exec", () => this.deps.compute.exec(sandboxId, command, timeoutSeconds));
  }

  /** Six tries two seconds apart. The shorter wake adds earlier ones after an explicit boot reply, only while ten
   * seconds have not passed: Boat can hold each command for a minute, so more tries would outlast these six. */
  private async whenReady<T>(kind: "host" | "exec", run: () => Promise<T>): Promise<T> {
    const clock = () => this.deps.now?.() ?? Date.now(), started = clock();
    let waited = 0, stopped = false;
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const pending = error instanceof BoatBootPendingError;
        if (kind === "host" && !pending) throw error;
        // One more try covers a state that still settles after the resume. Only another resume helps a stopped machine.
        if (this.deps.fastWake && error instanceof BoatNotReadyError) {
          if (stopped) throw error;
          stopped = true;
        }
        const left = READY_WAIT_MS - Math.max(waited, clock() - started);
        if (attempt >= READY_TRIES && left <= 0) throw error;
        const pause = this.deps.fastWake && pending ? Math.min(200 * 2 ** (attempt - 1), READY_PAUSE_MS) : READY_PAUSE_MS;
        const delay = attempt >= READY_TRIES ? Math.min(pause, left) : pause;
        await (this.deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(delay);
        waited += delay;
      }
    }
  }
}
