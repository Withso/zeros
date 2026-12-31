import { BoatApiClient, BoatBootPendingError, BoatNotReadyError, BoatSnapshotExpiredError } from "./boat-client.js";
import { CloudProviderError } from "./provider-error.js";
import { describe, expect, it, vi } from "vitest";
import { GithubTemporaryError } from "../github-availability.js";
import { BoatCloudV2Compute, type CloudV2Compute } from "./boat.js";
import { timedCommand } from "./command-time.js";
import { cloudV2SandboxName } from "./resource-names.js";
import { CLOUD_V2_IDLE_STOP_MS, CLOUD_V2_WORKER_TOKEN_PATH, CloudV2Lifecycle, checkoutWarmupCommand, deliverWorkerTokenCommand, wakeWorkerCommand, type CloudV2LifecycleDeps } from "./lifecycle.js";
import { installRuntimeCommand } from "./runtime.js";
import type { CloudV2CheckpointFork, CloudV2CheckpointRetry, CloudV2Workspace, CloudV2LifecycleWorkspace } from "./store.js";
import { generateKeyPairSync } from "node:crypto";

const NOW = Date.parse("2026-10-21T12:00:00Z");
const token = `zw2w_${"a".repeat(43)}`;
const runtime = `/opt/zeros/runtime/${"b".repeat(64)}`;
const publicKeys = [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()];

function workspace(state: CloudV2Workspace["state"], extra: Partial<CloudV2LifecycleWorkspace & { attempts: number }> = {}): CloudV2LifecycleWorkspace & { attempts: number } {
  return {
    id: "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", organizationId: "org", creatorUserId: "u", name: "w", repository: "o/r",
    branch: "zeros/w", baseBranch: "main", state, boatSandboxId: null, computerBuildId: null, errorCode: null, activeAt: null, archivedAt: null,
    leaseRenewedAt: null, baseCommit: null, checkpoint: null, restorePending: false, restoreAttempt: null, restoreCreate: null, checkpointUploadUntil: null, stopGeneration: "2",
    checkpointRetryFork: null, createdAt: new Date(NOW - 60_000).toISOString(), updatedAt: new Date(NOW).toISOString(), attempts: 1, ...extra,
  };
}

const WS = "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11";
const SAVED = { object: `cloud-v2/checkpoints/${WS}/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.zck`, key: { sealed: "previous" },
  sha256: "d".repeat(64), bytes: 4096, savedAt: new Date(NOW - 86_400_000).toISOString(), stopGeneration: "1" };
const SAVED_LINE = `zeros-checkpoint-saved bytes=1234 sha256=${"e".repeat(64)}`;
const PENDING = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
// A pending restore's recorded request: an older runtime and the build it pinned.
const RECORDED = { from: "cv2-alpha-org-pinned", name: "zeros-alpha-6f2b7c1e-r1a2b3c4d", env: { CLOUD_V2_RUNTIME_SHA256: "0".repeat(64), ZEROS_WORKSPACE_ID: "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11" },
  requestedAt: new Date(NOW - 60_000).toISOString() };
const REPLAYED = { kind: "workspace", workspaceId: WS, organizationId: "org", ...RECORDED };
/** The attempt the lifecycle generated for its newest restore. */
const begunAttempt = (f: { store: CloudV2LifecycleDeps["store"] }) => vi.mocked(f.store.beginRestore).mock.calls.at(-1)![2].attempt;

function checkpointsFake() {
  return {
    storage: {
      uploadUrl: vi.fn(async () => "https://r2.example.test/put?X-Amz-Signature=up"),
      downloadUrl: vi.fn(async () => "https://r2.example.test/get?X-Amz-Signature=down"),
      size: vi.fn(async (): Promise<number | null> => 1234), delete: vi.fn(async () => {}), prune: vi.fn(async () => {}),
    },
    seal: vi.fn(() => ({ sealed: "new" })),
    open: vi.fn(() => Buffer.alloc(32, 7)),
  };
}

/** Answers each kind of VM command the way a healthy VM would. */
function vmCommands(f: { compute: CloudV2Compute }, overrides: { checkpoint?: string; restore?: string } = {}) {
  vi.mocked(f.compute.exec).mockImplementation(async (_id, command) => ({ exitCode: 0, timedOut: false,
    stdout: command.includes("zeros-checkpoint-saved") ? overrides.checkpoint ?? SAVED_LINE
      : command.includes("zeros-checkpoint-restored") ? overrides.restore ?? "zeros-checkpoint-restored" : "" }));
}
const vmCommand = (f: { compute: CloudV2Compute }, marker: string) => vi.mocked(f.compute.exec).mock.calls.find(([, command]) => command.includes(marker));

function setup(claimed: (CloudV2LifecycleWorkspace & { attempts: number })[], options: { fastWake?: boolean; starts?: CloudV2LifecycleDeps["starts"]; portKeyVersion?: number; assertExecution?: CloudV2LifecycleDeps["assertExecution"]; sleep?: (ms: number) => Promise<void>; snapshot?: string | null; prune?: string[]; stock?: true; checkout?: true; idle?: CloudV2Workspace[]; stopIdle?: CloudV2LifecycleDeps["stopIdle"]; timing?: CloudV2LifecycleDeps["timing"]; now?: () => number;
  checkpoints?: ReturnType<typeof checkpointsFake>; remoteHead?: CloudV2LifecycleDeps["remoteHead"]; githubToken?: CloudV2LifecycleDeps["githubToken"]; uploadHorizon?: string;
  smallBackup?: CloudV2LifecycleDeps["smallBackup"]; smallRestore?: CloudV2LifecycleDeps["smallRestore"]; retention?: boolean; checkpointRetry?: boolean; retries?: RetryRow[]; prepareRepository?: CloudV2LifecycleDeps["prepareRepository"]; fixtureImage?: CloudV2LifecycleDeps["fixtureImage"]; pruneEnvironments?: () => Promise<void>;
  installedRuntime?: CloudV2LifecycleDeps["installedRuntime"];
  runtimeForWorkspace?: CloudV2LifecycleDeps["runtimeForWorkspace"]; bootEnv?: CloudV2LifecycleDeps["bootEnv"]; builds?: CloudV2LifecycleDeps["builds"]; recovery?: CloudV2LifecycleDeps["recovery"];
  authorizeWorkspace?: CloudV2LifecycleDeps["authorizeWorkspace"]; resolvePendingSource?: CloudV2LifecycleDeps["resolvePendingSource"]; previousRuntimeSha256?: string; commandWaits?: CloudV2LifecycleDeps["commandWaits"]; logs?: true;
  machineSizes?: CloudV2LifecycleDeps["machineSizes"]; readyCopies?: CloudV2LifecycleDeps["readyCopies"]; repositories?: CloudV2LifecycleDeps["repositories"];
  checkouts?: CloudV2LifecycleDeps["checkouts"]; submoduleToken?: CloudV2LifecycleDeps["submoduleToken"];
  claimExecutionRestore?: CloudV2LifecycleDeps["claimExecutionRestore"]; wakeBreaker?: true; sandboxName?: CloudV2LifecycleDeps["sandboxName"]; workerWatchdog?: true } = {}) {
  const retries = [...options.retries ?? []];
  const compute: CloudV2Compute = {
    create: vi.fn(async () => ({ sandboxId: "bx_new1" })),
    fork: vi.fn(async () => ({ sandboxId: "bx_fork1" })),
    inspect: vi.fn(async () => ({ name: "zeros-alpha-6f2b7c1e", state: "archived" })),
    findSandbox: vi.fn(async (): Promise<string | null> => null),
    resume: vi.fn(async () => {}),
    extendLease: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: "", timedOut: false })),
    execLong: vi.fn(async () => ({ exitCode: 0, stdout: "", timedOut: false })),
    saveSnapshot: vi.fn(async () => {}),
    deleteSnapshot: vi.fn(async () => {}),
    hostPort: vi.fn(async () => ({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" })),
  };
  const store: CloudV2LifecycleDeps["store"] = {
    // Like the store: only the requested states, never an excluded id, at most `limit`.
    claimPending: vi.fn(async (limit: number, _lease: number, exclude: readonly string[] = [], states: readonly string[] = ["creating", "starting", "stopping", "deleting"]) =>
      claimed.filter(row => states.includes(row.state) && !exclude.includes(row.id)).slice(0, limit)),
    defer: vi.fn(async () => {}),
    transition: vi.fn(async () => null),
    rotateWorkerToken: vi.fn(async () => token),
    workspaceImage: vi.fn(async () => options.snapshot === null ? null
      : { from: options.stock ? null : options.snapshot === undefined ? "cv2-alpha-org-1" : options.snapshot, prune: options.prune ?? [], checkout: options.checkout === true }),
    // The clean rebuild's image: the organization's active build (store.pinRestoreImage), the same answer here.
    pinRestoreImage: vi.fn(async () => options.snapshot === null ? null
      : { from: options.stock ? null : options.snapshot === undefined ? "cv2-alpha-org-1" : options.snapshot, prune: options.prune ?? [], checkout: options.checkout === true }),
    revoke: vi.fn(async () => {}),
    keptMachinesForDeletion: vi.fn(async () => []),
    keptMachineRemoved: vi.fn(async () => {}),
    idleSince: vi.fn(async () => options.idle ?? []),
    nextLifecycleDue: vi.fn(async (): Promise<number | null> => null),
    setWorkerRoute: vi.fn(async () => true),
    leasesDue: vi.fn(async () => []),
    markLeaseRenewed: vi.fn(async () => true),
    recordInitialSandbox: vi.fn(async (id, _generation, sandboxId, renewedAt) => {
      const row = claimed.find(workspace => workspace.id === id);
      return row ? { ...row, boatSandboxId: sandboxId, leaseRenewedAt: renewedAt.toISOString() } : null;
    }),
    setBaseCommit: vi.fn(async () => {}),
    saveCheckpoint: vi.fn(async (): Promise<{ replaced: string | null } | false> => ({ replaced: SAVED.object })),
    checkpointFailed: vi.fn(async () => {}),
    beginRestore: vi.fn(async (_id: string, _lost: string | null, request: { attempt: string; name: string; env: Record<string, string> }): Promise<{ attempt: string; create: { from: string | null; prune?: string[]; name: string; env: Record<string, string>; requestedAt: string } } | "no_computer" | null> =>
      ({ attempt: request.attempt, create: { from: "cv2-alpha-org-2", name: request.name, env: request.env, requestedAt: new Date(NOW).toISOString() } })),
    checkpointUpload: vi.fn(async () => true),
    checkpointUploadHorizon: vi.fn(async (): Promise<string | null> => options.uploadHorizon ?? null),
    stopCurrent: vi.fn(async () => true),
    checkpointUploadDone: vi.fn(async () => {}),
    replaceSandbox: vi.fn(async (): Promise<CloudV2Workspace["state"] | null> => "starting"),
    finishRestore: vi.fn(async () => true),
    checkpointUnchanged: vi.fn(async () => true),
    // Like the store: each due row is leased once.
    claimCheckpointRetry: vi.fn(async () => retries.shift() ?? null),
    beginCheckpointFork: vi.fn(async (_id: string, _generation: string, fork: { attempt: string; name: string; source: string }): Promise<CloudV2CheckpointFork | null> =>
      ({ ...fork, requestedAt: new Date(NOW).toISOString(), sandboxId: null })),
    checkpointForkCreated: vi.fn(async () => true),
    checkpointForkGone: vi.fn(async () => {}),
    checkpointRetryNext: vi.fn(async () => {}),
    recordStopProbe: vi.fn(async () => true),
    claimMaintenanceWake: vi.fn(async () => null),
    // Retention S3's hourly archive scan: nothing departed, returned or due here.
    restoreReturningPrivate: vi.fn(async () => 0),
    archiveDepartedPrivate: vi.fn(async () => []),
    archiveForSystem: vi.fn(async () => false),
    startRetentionClocks: vi.fn(async () => 0),
    archiveInactive: vi.fn(async () => ({ archived: [], notices: 0 })),
    // Retention S4: nothing to remove, sweep, alert or account for here.
    claimBackupRemovals: vi.fn(async () => []),
    pendingBackupRemovals: vi.fn(async () => []),
    finishBackupRemoval: vi.fn(async () => {}),
    sweepDepartedProjects: vi.fn(async () => {}),
    deleteDepartedProjects: vi.fn(async () => []),
    missedWakes: vi.fn(async () => ({ ids: [], total: 0 })),
    accountCheckpointPrefixes: vi.fn(async () => ({ prunable: [], missing: [], empty: false })),
    retireDisconnectedCopies: vi.fn(async () => 0),
    recordUnrestoredSubmodules: vi.fn(async () => {}),
    clearArchiveScrub: vi.fn(async () => {}),
    wakeSucceededSince: vi.fn(async () => false),
  } as CloudV2LifecycleDeps["store"];
  const stopWorker = vi.fn(async () => true);
  const logs: { warn: string[]; error: string[] } = { warn: [], error: [] };
  const lifecycle = new CloudV2Lifecycle({
    ...(options.recovery ? { recovery: options.recovery } : {}),
    store, compute, now: options.now ?? (() => NOW), sleep: options.sleep ?? (async () => {}), fastWake: options.fastWake === true,
    ...(options.machineSizes ? { machineSizes: options.machineSizes } : {}),
    ...(options.starts ? { starts: options.starts } : {}),
    ...(options.portKeyVersion ? { portKeyVersion: options.portKeyVersion } : {}), ...(options.assertExecution ? { assertExecution: options.assertExecution } : {}),
    ...(options.retention ? { retention: true } : {}),
    ...(options.smallBackup ? { smallBackup: options.smallBackup } : {}),
    ...(options.smallRestore ? { smallRestore: options.smallRestore } : {}),
    ...(options.checkpointRetry ? { checkpointRetry: true } : {}),
    ...(options.checkpointRetry || options.logs ? { logger: { warn: (line: string) => logs.warn.push(line), error: (line: string) => logs.error.push(line) } } : {}),
    ...(options.timing ? { timing: options.timing } : {}),
    ...(options.stopIdle ? { stopIdle: options.stopIdle } : {}),
    publicKeys, sealPortToken: () => ({ encrypted: true }), stopWorker,
    runtime: { sha256: "b".repeat(64), url: async () => "https://r2.example.test/runtime.tar.gz?sig=1" },
    bootEnv: options.bootEnv ?? (ws => ({ CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: ws.id })),
    ...(options.runtimeForWorkspace ? { runtimeForWorkspace: options.runtimeForWorkspace } : {}),
    ...(options.installedRuntime ? { installedRuntime: options.installedRuntime } : {}),
    ...(options.previousRuntimeSha256 ? { previousRuntimeSha256: options.previousRuntimeSha256 } : {}),
    ...(options.commandWaits ? { commandWaits: options.commandWaits } : {}),
    sandboxName: options.sandboxName ?? (ws => `zeros-alpha-${ws.id.slice(0, 8)}`),
    ...(options.checkpoints ? { checkpoints: options.checkpoints } : {}),
    ...(options.remoteHead ? { remoteHead: options.remoteHead } : {}),
    ...(options.prepareRepository ? { prepareRepository: options.prepareRepository } : {}),
    ...(options.fixtureImage ? { fixtureImage: options.fixtureImage } : {}),
    ...(options.githubToken ? { githubToken: options.githubToken } : {}),
    ...(options.pruneEnvironments ? { pruneEnvironments: options.pruneEnvironments } : {}),
    ...(options.builds ? { builds: options.builds } : {}),
    ...(options.authorizeWorkspace ? { authorizeWorkspace: options.authorizeWorkspace } : {}),
    ...(options.resolvePendingSource ? { resolvePendingSource: options.resolvePendingSource } : {}),
    ...(options.readyCopies ? { readyCopies: options.readyCopies } : {}),
    ...(options.repositories ? { repositories: options.repositories } : {}),
    ...(options.checkouts ? { checkouts: options.checkouts } : {}),
    ...(options.submoduleToken ? { submoduleToken: options.submoduleToken } : {}),
    ...(options.claimExecutionRestore ? { claimExecutionRestore: options.claimExecutionRestore } : {}),
    ...(options.wakeBreaker ? { wakeBreaker: true } : {}),
    ...(options.workerWatchdog ? { workerWatchdog: true } : {}),
  });
  return { lifecycle, compute, store, stopWorker, logs };
}

describe("a create that returned before its GitHub checks", () => {
  const pending = (extra: Partial<CloudV2LifecycleWorkspace & { attempts: number }> = {}) => workspace("creating", { sourcePending: true, computerBuildId: "build", ...extra });

  it("runs them before any VM, then boots with the base commit they read", async () => {
    const row = pending(), order: string[] = [];
    const resolvePendingSource = vi.fn<NonNullable<CloudV2LifecycleDeps["resolvePendingSource"]>>(async () => { order.push("resolve"); return { baseCommit: "d".repeat(40) }; });
    const authorizeWorkspace = vi.fn<NonNullable<CloudV2LifecycleDeps["authorizeWorkspace"]>>(async () => { order.push("authorize"); });
    const remoteHead = vi.fn(async () => "e".repeat(40));
    const f = setup([row], { resolvePendingSource, authorizeWorkspace, remoteHead });
    vi.mocked(f.compute.create).mockImplementation(async () => { order.push("create"); return { sandboxId: "bx_new1" }; });
    await f.lifecycle.tick();
    expect(resolvePendingSource).toHaveBeenCalledExactlyOnceWith(row);
    expect(order.slice(0, 3)).toEqual(["resolve", "authorize", "create"]);
    expect(authorizeWorkspace.mock.calls[0]![0]).not.toHaveProperty("sourcePending");
    expect(remoteHead).not.toHaveBeenCalled();
    expect(f.store.setBaseCommit).not.toHaveBeenCalled();
    expect(vmCommand(f, CLOUD_V2_WORKER_TOKEN_PATH)).toBeDefined();
  });

  it.each(["cloud_source_access_denied", "repository_branch_not_found", "cloud_computer_changed"])("fails it with %s and no VM", async errorCode => {
    const f = setup([pending()], { resolvePendingSource: async () => ({ errorCode }) });
    await f.lifecycle.tick();
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["creating"], "failed", { errorCode });
    expect(f.compute.create).not.toHaveBeenCalled();
  });

  it("leaves a row that stopped being pending to its new state", async () => {
    const f = setup([pending()], { resolvePendingSource: async () => ({ skipped: true }) });
    await f.lifecycle.tick();
    expect(f.store.transition).not.toHaveBeenCalled();
    expect(f.compute.create).not.toHaveBeenCalled();
  });

  it("retries a temporary GitHub failure with backoff", async () => {
    const f = setup([pending()], { resolvePendingSource: async () => { throw new GithubTemporaryError("github_unavailable"); } });
    await f.lifecycle.tick();
    expect(f.store.defer).toHaveBeenCalledWith(WS, "creating", expect.any(Number), expect.objectContaining({ failure: true }));
    expect(f.store.transition).not.toHaveBeenCalled();
    expect(f.compute.create).not.toHaveBeenCalled();
  });

  it.each([
    ["past the boot deadline", { createdAt: new Date(NOW - 11 * 60_000).toISOString() }, true, "worker_boot_timeout"],
    ["on a replica without the resolver", {}, false, "cloud_source_pending_unsupported"],
  ] as const)("fails it %s without GitHub or a VM", async (_case, extra, resolver, errorCode) => {
    const resolvePendingSource = vi.fn(async () => ({ baseCommit: null }));
    const f = setup([pending(extra)], resolver ? { resolvePendingSource } : {});
    await f.lifecycle.tick();
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["creating"], "failed", { errorCode });
    expect(resolvePendingSource).not.toHaveBeenCalled();
    expect(f.compute.create).not.toHaveBeenCalled();
  });
});

it.each(["creating", "starting"] as const)("rechecks the %s workspace's authority through token delivery", async state => {
  const row = workspace(state, state === "starting" ? { boatSandboxId: "bx_existing" } : {});
  const authorizeWorkspace = vi.fn<NonNullable<CloudV2LifecycleDeps["authorizeWorkspace"]>>(async () => {});
  const f = setup([row], { authorizeWorkspace });
  await f.lifecycle.tick();
  expect(vmCommand(f, CLOUD_V2_WORKER_TOKEN_PATH)).toBeDefined();
  expect(authorizeWorkspace.mock.calls.length).toBeGreaterThanOrEqual(2);
  for (const [checked] of authorizeWorkspace.mock.calls) {
    expect(checked.id).toBe(row.id);
  }
});

it.each(["creating", "starting"] as const)("uses one captured workspace runtime for %s installation and token delivery", async state => {
  const row = workspace(state, state === "starting" ? { boatSandboxId: "bx_existing" } : {});
  const candidate = { sha256: "c".repeat(64), url: async () => "https://r2.example.test/candidate.tar.gz" };
  const runtimeForWorkspace = vi.fn(async () => candidate);
  const bootEnv = vi.fn(async (w: CloudV2Workspace, selected = candidate) => ({ CLOUD_V2_RUNTIME_SHA256: selected.sha256, ZEROS_WORKSPACE_ID: w.id }));
  const f = setup([row], { runtimeForWorkspace, bootEnv });
  await f.lifecycle.tick();
  expect(runtimeForWorkspace).toHaveBeenCalledExactlyOnceWith(row);
  expect(bootEnv).toHaveBeenCalledExactlyOnceWith(row, candidate);
  const installation = vmCommand(f, "candidate.tar.gz");
  expect(installation?.[1]).toContain(`/opt/zeros/runtime/${candidate.sha256}`);
  const environment = Buffer.from(`CLOUD_V2_RUNTIME_SHA256=${candidate.sha256}\nZEROS_WORKSPACE_ID=${row.id}\n`).toString("base64");
  expect(vmCommand(f, CLOUD_V2_WORKER_TOKEN_PATH)?.[1]).toContain(environment);
});

it.each(["creating", "starting"] as const)("refuses provider effects on a failed %s runtime lookup", async state => {
  const runtimeForWorkspace = vi.fn(async () => { throw new Error("synthetic-private-lookup-error"); });
  const f = setup([workspace(state, state === "starting" ? { boatSandboxId: "bx_existing" } : {})], { runtimeForWorkspace });
  await f.lifecycle.tick();
  expect(runtimeForWorkspace).toHaveBeenCalledOnce();
  expect(f.compute.create).not.toHaveBeenCalled();
  expect(f.compute.resume).not.toHaveBeenCalled();
  expect(f.compute.exec).not.toHaveBeenCalled();
  expect(f.store.rotateWorkerToken).not.toHaveBeenCalled();
});

it("ends a clone failure with its typed cause before worker hello instead of retrying into a boot timeout", async () => {
  const w = workspace("creating"), prepareRepository = vi.fn(async () => {
    throw Object.assign(new Error("private-provider-output"), { code: "cloud_source_checkout_failed" });
  });
  const f = setup([w], { prepareRepository });
  await f.lifecycle.tick();
  expect(prepareRepository).toHaveBeenCalledOnce();
  expect(f.store.transition).toHaveBeenCalledWith(w.id, ["creating"], "failed", { errorCode: "cloud_source_checkout_failed" });
  expect(f.store.rotateWorkerToken).not.toHaveBeenCalled();
  expect(f.store.defer).not.toHaveBeenCalledWith(w.id, "creating", expect.any(Number), expect.objectContaining({ failure: true }));
  expect(f.compute.delete).not.toHaveBeenCalled();
});

describe("a first create Boat answers with an error", () => {
  /** The real Boat boundary over the Dev Boat gateway, answering POST /sandboxes with `status`. */
  const boatAnswering = (status: number, code: string) => new BoatCloudV2Compute(new BoatApiClient({
    preview: { id: "abcd1234", proof: "a".repeat(64) }, timeoutMs: 1000,
    fetch: vi.fn<typeof fetch>(async () => Response.json({ ok: false, code, error: { code, message: "synthetic-vendor-text" } }, { status })),
  }));

  it.each([[400, "request_body_invalid"], [422, "validation_failed"]])("fails at once on a %i refusal, with no retry and no VM", async (status, code) => {
    const w = workspace("creating");
    const f = setup([w], { logs: true, wakeBreaker: true });
    const boat = boatAnswering(status, code);
    vi.mocked(f.compute.create).mockImplementation(input => boat.create(input));
    await f.lifecycle.tick();
    expect(f.compute.create).toHaveBeenCalledOnce();
    expect(f.store.transition).toHaveBeenCalledExactlyOnceWith(w.id, ["creating"], "failed", { errorCode: "cloud_create_refused" });
    expect(f.store.defer).not.toHaveBeenCalledWith(w.id, "creating", expect.any(Number), expect.objectContaining({ failure: true }));
    expect(f.store.recordInitialSandbox).not.toHaveBeenCalled();
    expect(f.logs.warn).toEqual([`[cloud-v2] creating step failed (provider_request_failed status=${status})`]);
    expect(JSON.stringify(f.logs)).not.toContain("synthetic-vendor-text");
  });

  it.each([[503, "unavailable"], [429, "rate_limited"], [409, "idempotency_key_reused"]])("keeps retrying a %i with backoff", async (status, code) => {
    const w = workspace("creating");
    const f = setup([w]);
    const boat = boatAnswering(status, code);
    vi.mocked(f.compute.create).mockImplementation(input => boat.create(input));
    await f.lifecycle.tick();
    expect(f.store.transition).not.toHaveBeenCalled();
    expect(f.store.defer).toHaveBeenCalledWith(w.id, "creating", expect.any(Number), expect.objectContaining({ failure: true }));
  });
});

describe("ready copies at create", () => {
  const copies = (outcome: Awaited<ReturnType<NonNullable<CloudV2LifecycleDeps["readyCopies"]>["prepare"]>>) =>
    ({ prepare: vi.fn(async () => outcome), fetchBase: vi.fn(async () => true) });

  it.each(["copy", "computer"])("checks the installed version in the first command on a %s and stages only after sign-in", async source => {
    const older = "d".repeat(64), installedRuntime = vi.fn(async () => older);
    const w = workspace("creating");
    const readyCopies = {
      prepare: vi.fn(async (_workspace, ready) => { ready?.(); return { sandboxId: "bx_copyfork1" }; }),
      needs: vi.fn(async () => ({ copy: null, recorded: [], bases: [], tokens: Promise.resolve() })),
      look: vi.fn(() => "echo zeros-checkouts-read"), bring: vi.fn(async () => ({ intact: true })), fetchBase: vi.fn(),
    };
    const f = setup([w], { fastWake: true, installedRuntime, ...(source === "copy" ? { readyCopies } : {}),
      bootEnv: (_, pin) => ({ CLOUD_V2_RUNTIME_SHA256: pin!.sha256 }) });
    const calls = vi.mocked(f.compute.exec);
    calls.mockResolvedValueOnce({ exitCode: 0, stdout: `runtime-selected ${older}\nzeros-fork-folder-ready\n`, timedOut: false });
    await f.lifecycle.tick();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(calls.mock.calls[0]![1]).toContain("runtime-selected");
    if (source === "copy") {
      expect(calls.mock.calls[0]![1]).toContain("zeros-checkouts-read");
      expect(readyCopies.bring).toHaveBeenCalledOnce();
    }
    expect(installedRuntime).toHaveBeenCalledWith(w.id, false, { installed: older });
    expect(f.store.rotateWorkerToken).toHaveBeenCalledWith(w.id, expect.objectContaining({ creationRuntimeSha256: older }));
    expect(calls.mock.calls[1]![1]).toContain(Buffer.from(`CLOUD_V2_RUNTIME_SHA256=${older}\n`).toString("base64"));
    await vi.waitFor(() => expect(f.compute.execLong).toHaveBeenCalled());
    expect(vi.mocked(f.compute.execLong).mock.invocationCallOrder[0]).toBeGreaterThan(calls.mock.invocationCallOrder[1]!);
  });

  it.each(["", "runtime-selected bad", "runtime-selected " + "d".repeat(64),
    "runtime-selected " + "d".repeat(64) + "\nruntime-selected " + "a".repeat(64)])("installs the current version on an unclear or refused result %s", async stdout => {
    const installedRuntime = vi.fn(async () => undefined);
    const f = setup([workspace("creating")], { installedRuntime });
    vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout, timedOut: false });
    await f.lifecycle.tick();
    const calls = vi.mocked(f.compute.exec).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls[1]![1]).not.toContain("runtime-selected");
    expect(calls[1]![1]).toContain("/opt/zeros/runtime/" + "b".repeat(64));
    expect(f.compute.execLong).not.toHaveBeenCalled();
    expect(installedRuntime).toHaveBeenCalledTimes(stdout === "runtime-selected " + "d".repeat(64) ? 1 : 0);
  });

  it.each(["pinned", "refused", "stock"])("keeps the ordinary install for a %s creation", async why => {
    const installedRuntime = vi.fn(async () => "d".repeat(64));
    const f = setup([workspace("creating", { errorCode: why === "refused" ? "worker_runtime_mismatch" : null })],
      { installedRuntime, stock: why === "stock", ...(why === "pinned" ? {
        runtimeForWorkspace: async () => ({ sha256: "b".repeat(64), url: async () => "https://r2.example.test/runtime.tar.gz" }),
      } : {}) });
    await f.lifecycle.tick();
    expect(vi.mocked(f.compute.exec).mock.calls[0]![1]).not.toContain("runtime-selected");
    expect(installedRuntime).not.toHaveBeenCalled();
  });

  it("forks the ready copy instead of creating, keeps its checkout and fetches the base branch", async () => {
    const w = workspace("creating"), readyCopies = copies({ sandboxId: "bx_copyfork1" }), prepareRepository = vi.fn(async () => {});
    const f = setup([w], { readyCopies, prepareRepository, stock: true });
    await f.lifecycle.tick();
    expect(f.compute.create).not.toHaveBeenCalled();
    expect(f.store.recordInitialSandbox).toHaveBeenCalledWith(w.id, w.stopGeneration, "bx_copyfork1", expect.any(Date));
    expect(readyCopies.fetchBase).toHaveBeenCalledWith(w, "bx_copyfork1");
    // The copy already holds the checkout and its setup: no clone, no image preparation.
    expect(prepareRepository).not.toHaveBeenCalled();
    expect(vi.mocked(f.compute.exec).mock.calls.some(([, command]) => command.includes("git-lfs"))).toBe(false);
    expect(f.store.rotateWorkerToken).toHaveBeenCalled();
  });

  it.each([["with the switch off", {}, {}], ["for an active create", { fastWake: true }, { executionIntent: "create" }], ["for a fixture's image", { fastWake: true, fixtureImage: () => ({ from: "cv2-alpha-org-1", prune: [], checkout: true }) }, {}]] as const)(
    "asks for nothing ahead %s", async (_name, options, extra) => {
      const w = workspace("creating", extra as never), readyCopies = { ...copies({ sandboxId: "bx_copyfork1" }), needs: vi.fn(), look: vi.fn(), bring: vi.fn() };
      const f = setup([w], { ...options as never, readyCopies, stock: true });
      await f.lifecycle.tick();
      if (!("fixtureImage" in options)) { expect(readyCopies.prepare).toHaveBeenCalledExactlyOnceWith(w); expect(readyCopies.fetchBase).toHaveBeenCalledOnce(); }
      expect(readyCopies.needs).not.toHaveBeenCalled(); expect(readyCopies.bring).not.toHaveBeenCalled();
      expect(vi.mocked(f.compute.exec).mock.calls.some(([, command]) => command.includes("zeros-fork-folder-ready"))).toBe(false);
      expect(f.store.rotateWorkerToken).toHaveBeenCalled();
    });

  it("still opens a fork whose base branch could not be fetched", async () => {
    const w = workspace("creating"), readyCopies = { prepare: vi.fn(async () => ({ sandboxId: "bx_copyfork1" })), fetchBase: vi.fn(async () => false) };
    const f = setup([w], { readyCopies, stock: true });
    await f.lifecycle.tick();
    expect(readyCopies.fetchBase).toHaveBeenCalledOnce();
    expect(f.store.transition).not.toHaveBeenCalledWith(w.id, ["creating"], "failed", expect.anything());
    expect(f.store.rotateWorkerToken).toHaveBeenCalled();
  });

  it("waits a bounded time for a copy still building, then clones directly when none is ready", async () => {
    const w = workspace("creating"), waiting = setup([w], { readyCopies: copies({ waitMs: 3_000 }) });
    await waiting.lifecycle.tick();
    expect(waiting.store.defer).toHaveBeenCalledWith(w.id, "creating", 3_000);
    expect(waiting.compute.create).not.toHaveBeenCalled();
    const direct = setup([w], { readyCopies: copies(null) });
    await direct.lifecycle.tick();
    expect(direct.compute.create).toHaveBeenCalledWith(expect.objectContaining({ key: w.id, from: "cv2-alpha-org-1" }));
    expect(direct.compute.fork).not.toHaveBeenCalled();
  });
});

type RetryRow = CloudV2LifecycleWorkspace & { retry: CloudV2CheckpointRetry };
/** A stopped workspace whose latest stop (2) has no checkpoint; stop 1's is kept. */
function retryRow(extra: Partial<RetryRow> = {}, retry: Partial<CloudV2CheckpointRetry> = {}): RetryRow {
  const { attempts: _attempts, ...row } = workspace("stopped", { boatSandboxId: "bx_abc1", checkpoint: SAVED, ...extra });
  return { ...row, retry: { generation: "2", attempts: 0, stoppedAt: new Date(NOW - 60 * 60_000).toISOString(), exhaustedAt: null, ...retry } };
}
const REUSE = { fingerprint: "f".repeat(64), base: "a".repeat(40) };

describe("cloud v2 lifecycle", () => {
  it("runs environment cleanup on the bounded maintenance cadence without a workspace or settings edit", async () => {
    let now = NOW;
    const pruneEnvironments = vi.fn(async () => {}), f = setup([], { now: () => now, pruneEnvironments });
    await f.lifecycle.tick(); await f.lifecycle.tick();
    expect(pruneEnvironments).toHaveBeenCalledTimes(1);
    now += 10 * 60_000 + 1;
    await f.lifecycle.tick();
    expect(pruneEnvironments).toHaveBeenCalledTimes(2);
    expect(f.compute.create).not.toHaveBeenCalled();
  });

  it("allocates from the workspace's pinned computer build", async () => {
    const w = workspace("creating", { computerBuildId: "pinned-build" }), f = setup([w]);
    await f.lifecycle.tick();
    expect(f.store.workspaceImage).toHaveBeenCalledWith(w.id);
    expect(f.compute.create).toHaveBeenCalledWith(expect.objectContaining({ from: "cv2-alpha-org-1" }));
  });

  it("keeps the checkpoint authoritative when the optional save fails between it and the stop fence", async () => {
    const smallBackup = vi.fn(async () => { throw new Error("unavailable"); });
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { checkpoints: checkpointsFake(), smallBackup });
    vmCommands(f);
    await f.lifecycle.tick();
    expect(smallBackup).toHaveBeenCalledOnce();
    expect(f.store.saveCheckpoint).toHaveBeenCalledBefore(smallBackup);
    expect(smallBackup).toHaveBeenCalledBefore(vi.mocked(f.store.stopCurrent));
    expect(f.compute.stop).toHaveBeenCalledOnce();
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["stopping"], "stopped", expect.objectContaining({ revoke: true }));
  });

  describe("a small save after the machine is gone", () => {
    function lost(way: "an earlier backup" | "GitHub", smallRestore: CloudV2LifecycleDeps["smallRestore"]) {
      const f = setup([workspace("starting", { boatSandboxId: "bx_gone", ...(way === "GitHub" ? {} : { checkpoint: SAVED }) })],
        { retention: true, checkpoints: checkpointsFake(), prepareRepository: async () => {}, smallRestore } as never);
      Object.assign(f.store, { pinRestoreImage: vi.fn(async () => ({ from: "bx_image", prune: [], checkout: false })), workspaceBranches: vi.fn(async () => []), replaceLostSandbox: vi.fn(async () => true) });
      vi.mocked(f.compute.resume).mockRejectedValue(new BoatSnapshotExpiredError());
      vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "archived", snapshotAvailable: false });
      vmCommands(f);
      return f;
    }
    const signIn = (f: ReturnType<typeof setup>) => vi.mocked(f.compute.exec).mock.calls.findIndex(([, command]) => command.includes(Buffer.from(token).toString("base64")));
    it.each(["an earlier backup", "GitHub"] as const)("comes back after %s and before the worker's sign-in", async way => {
      let before = -1;
      const smallRestore = vi.fn(async () => { before = vi.mocked(f.compute.exec).mock.calls.length; expect(signIn(f)).toBe(-1); });
      const f = lost(way, smallRestore);
      await f.lifecycle.tick();
      expect(smallRestore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: WS }), "bx_new1", expect.stringMatching(/^[0-9a-f]{64}$/));
      expect(signIn(f)).toBeGreaterThanOrEqual(before);
      const replaced = way === "GitHub" ? (f.store as unknown as { replaceLostSandbox: ReturnType<typeof vi.fn> }).replaceLostSandbox : vi.mocked(f.store.finishRestore);
      expect(replaced).toHaveBeenCalledBefore(smallRestore);
    });
    it.each(["an earlier backup", "GitHub"] as const)("never stops the wake with %s when it can't come back", async way => {
      const f = lost(way, async () => { throw new Error("unavailable"); });
      await f.lifecycle.tick();
      expect(signIn(f)).toBeGreaterThan(-1);
      expect(f.store.transition).not.toHaveBeenCalled();
    });
    it("is asked for again on a machine that is still waiting for it, and never on an ordinary wake", async () => {
      const smallRestore = vi.fn(async () => {});
      const waiting = setup([workspace("starting", { boatSandboxId: "bx_same", smallRestoreDue: true })], { retention: true, smallRestore });
      vmCommands(waiting);
      await waiting.lifecycle.tick();
      expect(smallRestore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: WS }), "bx_same", expect.any(String));
      const ordinary = setup([workspace("starting", { boatSandboxId: "bx_same", checkpoint: SAVED })], { retention: true, checkpoints: checkpointsFake(), smallRestore });
      vmCommands(ordinary);
      await ordinary.lifecycle.tick();
      expect(signIn(ordinary)).toBeGreaterThan(-1);
      expect(smallRestore).toHaveBeenCalledOnce();
    });
  });

  it.each([true, false])("only adds a retention save after verified shutdown (%s)", async off => {
    const smallBackup = vi.fn(async () => {});
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { retention: true, smallBackup, checkpoints: checkpointsFake() });
    vi.mocked(f.compute.exec).mockImplementation(async () => ({ exitCode: 0, timedOut: false,
      stdout: "zeros-worker-unit enabled=disabled active=" + (off ? "inactive" : "active") }));
    await f.lifecycle.tick();
    expect(smallBackup).toHaveBeenCalledTimes(off ? 1 : 0);
    expect(f.store.saveCheckpoint).not.toHaveBeenCalled();
    expect(f.compute.stop).toHaveBeenCalledOnce();
  });

  it("saves a checkpoint after the worker stops and before Boat stops the VM, then retires older ones", async () => {
    const checkpoints = checkpointsFake(), records: string[] = [];
    const stopping = workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED });
    const f = setup([stopping], { checkpoints, timing: record => records.push(record.phase) });
    vmCommands(f);
    await f.lifecycle.tick();
    const [, command, timeout] = vmCommand(f, "zeros-checkpoint-saved")!;
    expect(command).toContain("systemctl stop zeros-worker.service >/dev/null 2>&1 || true\nsudo -n systemctl disable zeros-worker.service");
    expect(command).toContain("/home/user/o/r");
    expect(command).not.toContain(Buffer.alloc(32, 7).toString("base64"));
    expect(timeout).toBe(540);
    const saved = vi.mocked(f.store.saveCheckpoint).mock.calls[0]!;
    expect(saved[0]).toBe(stopping.id); expect(saved[1]).toBe("bx_abc1"); expect(saved[2]).toBe("2");
    expect(saved[3]).toEqual({ object: expect.stringMatching(new RegExp(`^cloud-v2/checkpoints/${WS}/[0-9a-f-]{36}\\.zck$`)), key: { sealed: "new" }, sha256: "e".repeat(64), bytes: 1234 });
    expect(saved[3].object).not.toBe(SAVED.object);
    expect(checkpoints.seal).toHaveBeenCalledWith(expect.any(Buffer), stopping.id, saved[3].object);
    expect(checkpoints.storage.uploadUrl).toHaveBeenCalledWith(stopping.id, saved[3].object);
    expect(checkpoints.storage.delete).toHaveBeenCalledExactlyOnceWith(stopping.id, SAVED.object);
    expect(checkpoints.storage.prune).not.toHaveBeenCalled();
    expect(f.store.checkpointUpload).toHaveBeenCalledWith(stopping.id, "bx_abc1", "2", saved[3].object, new Date(NOW + 25 * 60_000));
    expect(f.store.checkpointUpload).toHaveBeenCalledBefore(checkpoints.storage.uploadUrl);
    expect(f.store.checkpointUploadDone).toHaveBeenCalledWith(stopping.id, saved[3].object);
    // The claim is held for the whole command; the worker stopped first; Boat stops last.
    expect(f.store.defer).toHaveBeenCalledWith(stopping.id, "stopping", 660_000, { failure: true, stopGeneration: "2" });
    expect(f.stopWorker).toHaveBeenCalledBefore(vi.mocked(f.compute.exec));
    expect(f.store.saveCheckpoint).toHaveBeenCalledBefore(vi.mocked(f.compute.stop));
    expect(f.compute.stop).toHaveBeenCalledWith("bx_abc1");
    expect(f.store.transition).toHaveBeenCalledWith(stopping.id, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    expect(records).toContain("checkpoint");
  });

  it.each([
    ["the VM reports a failure before uploading", { checkpoint: "zeros-checkpoint-error checkpoint_too_large pack" }, 1234, "checkpoint_too_large", true, "step_pack"],
    ["the upload itself fails", { checkpoint: "zeros-checkpoint-error checkpoint_upload_failed upload" }, 1234, "checkpoint_upload_failed", false, "step_upload"],
    ["the upload is missing", {}, null, "checkpoint_upload_failed", true, "size"],
    ["the upload has another size", {}, 99, "checkpoint_upload_failed", true, "size"],
    ["the command prints nothing", { checkpoint: "" }, 1234, "checkpoint_failed", false, "no_result"],
    ["the VM names a step the script does not have", { checkpoint: "zeros-checkpoint-error checkpoint_failed secretname" }, 1234, "checkpoint_failed", true, "no_result"],
    // C4: a submodule's own part, before the upload: the retry path, as for any other step.
    ["a submodule's part fails", { checkpoint: "zeros-checkpoint-error checkpoint_failed submodule-2" }, 1234, "checkpoint_failed", true, "step_submodule"],
  ] as const)("still stops, keeps the previous checkpoint and records why when %s", async (_case, vm, size, code, settled, cause) => {
    const checkpoints = checkpointsFake(), logs: string[] = [];
    checkpoints.storage.size.mockResolvedValue(size);
    const stopping = workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED });
    const f = setup([stopping], { checkpoints });
    (f.lifecycle as unknown as { deps: { logger: Pick<Console, "warn"> } }).deps.logger = { warn: line => logs.push(String(line)) };
    vmCommands(f, vm);
    await f.lifecycle.tick();
    expect(f.store.saveCheckpoint).not.toHaveBeenCalled();
    expect(f.store.checkpointFailed).toHaveBeenCalledWith(stopping.id, "bx_abc1", "2", code);
    expect(checkpoints.storage.delete).toHaveBeenCalledExactlyOnceWith(stopping.id, expect.stringMatching(/^cloud-v2\/checkpoints\//));
    expect(checkpoints.storage.delete).not.toHaveBeenCalledWith(stopping.id, SAVED.object);
    expect(checkpoints.storage.prune).not.toHaveBeenCalled();
    // Only an upload known to be over gives up its deletion horizon.
    expect(f.store.checkpointUploadDone).toHaveBeenCalledTimes(settled ? 1 : 0);
    expect(f.compute.stop).toHaveBeenCalledWith("bx_abc1");
    expect(f.store.transition).toHaveBeenCalledWith(stopping.id, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    expect(logs).toEqual([`[cloud-v2] checkpoint failed (${code}) workspace=${stopping.id.slice(0, 8)} scope=stop cause=${cause}`]);
  });

  it.each([
    // Boat had already stopped the VM, so it refused the command itself.
    ["Boat refuses the command", () => { throw Object.assign(new Error("refused"), { code: "provider_conflict" }); }, "provider_conflict"],
    ["the command times out", () => ({ exitCode: -1, stdout: "", timedOut: true }), "timeout"],
    ["the command exits non-zero after reporting a save", () => ({ exitCode: 1, stdout: `zeros-checkpoint-saved bytes=1234 sha256=${"e".repeat(64)}`, timedOut: false }), "exit"],
  ] as const)("names the workspace and why its checkpoint failed when %s", async (_case, reply, cause) => {
    const checkpoints = checkpointsFake(), logs: string[] = [];
    const stopping = workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED });
    const f = setup([stopping], { checkpoints });
    (f.lifecycle as unknown as { deps: { logger: Pick<Console, "warn"> } }).deps.logger = { warn: line => logs.push(String(line)) };
    vi.mocked(f.compute.exec).mockImplementation(async (_id, command) =>
      command.includes("zeros-checkpoint-saved") ? reply() : { exitCode: 0, stdout: "", timedOut: false });
    await f.lifecycle.tick();
    expect(f.store.checkpointFailed).toHaveBeenCalledWith(stopping.id, "bx_abc1", "2", "checkpoint_failed");
    expect(f.store.transition).toHaveBeenCalledWith(stopping.id, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    expect(logs).toEqual([`[cloud-v2] checkpoint failed (checkpoint_failed) workspace=${stopping.id.slice(0, 8)} scope=stop cause=${cause}`]);
  });

  it("keeps the upload intent when the command's reply is lost, so deletion can wait for it", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints });
    vi.mocked(f.compute.exec).mockImplementation(async (_id, command) => {
      if (command.includes("zeros-checkpoint-saved")) throw Object.assign(new Error("reply lost"), { code: "provider_request_failed" });
      return { exitCode: 0, stdout: "", timedOut: false };
    });
    await f.lifecycle.tick();
    expect(f.store.checkpointUpload).toHaveBeenCalledTimes(1);
    expect(f.store.checkpointUploadDone).not.toHaveBeenCalled();
    expect(f.store.checkpointFailed).toHaveBeenCalledWith(WS, "bx_abc1", "2", "checkpoint_failed");
    // A stop that no longer owns the VM, for instance once deletion began, uploads nothing.
    const fenced = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { checkpoints: checkpointsFake() });
    vi.mocked(fenced.store.checkpointUpload).mockResolvedValueOnce(false);
    vmCommands(fenced);
    await fenced.lifecycle.tick();
    expect(vmCommand(fenced, "zeros-checkpoint-saved")).toBeUndefined();
    expect(fenced.compute.stop).toHaveBeenCalledWith("bx_abc1");
    expect(f.compute.stop).toHaveBeenCalledWith("bx_abc1");
    const timedOut = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { checkpoints: checkpointsFake() });
    vi.mocked(timedOut.compute.exec).mockImplementation(async () => ({ exitCode: -1, stdout: "", timedOut: true }));
    await timedOut.lifecycle.tick();
    expect(timedOut.store.checkpointUploadDone).not.toHaveBeenCalled();
  });

  it("marks a stop stopped only once Boat reports the VM archived", async () => {
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })]);
    vi.mocked(f.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "running" })
      .mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "archiving" });
    await f.lifecycle.tick();
    // One read before the stop (hydrated, no snapshot attempt in progress: boat-disk.ts), then until archived.
    expect(f.compute.inspect).toHaveBeenCalledTimes(3);
    const order = vi.mocked(f.compute.inspect).mock.invocationCallOrder, stopped = vi.mocked(f.compute.stop).mock.invocationCallOrder[0]!;
    expect(order[0]).toBeLessThan(stopped);
    expect(order[1]).toBeGreaterThan(stopped);
    expect(f.store.transition).toHaveBeenCalledExactlyOnceWith(WS, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
  });

  it("keeps stopping, and asks Boat again, while Boat has not archived the VM after accepting the stop", async () => {
    // Past every read the stop makes: 10 quick reads right after it (boat-disk.ts), then ARCHIVE_CONFIRM_READS (12).
    for (const states of [["idle"], Array(23).fill("archiving")]) {
      const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { logs: true });
      // The read before the stop, then the answers after it.
      for (const state of ["running", ...states]) vi.mocked(f.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state });
      await f.lifecycle.tick();
      expect(f.store.transition).not.toHaveBeenCalled();
      expect(f.store.revoke).not.toHaveBeenCalled();
      expect(f.store.defer).toHaveBeenCalledWith(WS, "stopping", 10_000, { failure: true, stopGeneration: "2" });
      expect(f.logs.warn).toEqual(["[cloud-v2] stopping step failed (provider_stop_incomplete)"]);
    }
    // A stop that never takes ends failed, never stopped with the VM still running.
    const last = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED, attempts: 8 })]);
    vi.mocked(last.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "running" }).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "idle" });
    await last.lifecycle.tick();
    expect(last.store.transition).toHaveBeenCalledExactlyOnceWith(WS, ["stopping"], "failed", { errorCode: "provider_stop_incomplete", stopGeneration: "2" });
  });

  it("finishes a stop whose VM Boat no longer has once the stop was accepted, keeping its checkpoint", async () => {
    const { CloudProviderError } = await import("./provider-error.js");
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })]);
    vi.mocked(f.compute.inspect).mockRejectedValue(new CloudProviderError("provider_not_found", "Boat API request did not succeed", false, { httpStatus: 404 }));
    await f.lifecycle.tick();
    expect(f.store.transition).toHaveBeenCalledExactlyOnceWith(WS, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    // So does a first stop, by the checkpoint it has just saved.
    const first = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { checkpoints: checkpointsFake() });
    vmCommands(first);
    vi.mocked(first.compute.inspect).mockRejectedValue(new CloudProviderError("provider_not_found", "Boat API request did not succeed", false, { httpStatus: 404 }));
    await first.lifecycle.tick();
    expect(first.store.transition).toHaveBeenCalledExactlyOnceWith(WS, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
  });

  it("leaves the VM to a later stop once this one has been replaced", async () => {
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { checkpoints: checkpointsFake() });
    vmCommands(f);
    vi.mocked(f.store.stopCurrent).mockResolvedValueOnce(false);
    await f.lifecycle.tick();
    expect(f.store.stopCurrent).toHaveBeenCalledWith(WS, "2");
    expect(f.compute.stop).not.toHaveBeenCalled();
    expect(f.store.transition).not.toHaveBeenCalled();
    expect(f.store.revoke).not.toHaveBeenCalled();
  });

  it("removes only its own upload when another stop or deletion fenced it out, and saves once per stop", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { checkpoints });
    vmCommands(f); vi.mocked(f.store.saveCheckpoint).mockResolvedValueOnce(false);
    await f.lifecycle.tick();
    const object = vi.mocked(f.store.saveCheckpoint).mock.calls[0]![3].object;
    expect(checkpoints.storage.delete).toHaveBeenCalledExactlyOnceWith(WS, object);
    expect(checkpoints.storage.prune).not.toHaveBeenCalled();
    // A stop retried after its checkpoint was saved does not save it again,
    // even if an archive changed the document's time since.
    const retried = setup([workspace("stopping", { boatSandboxId: "bx_abc1", updatedAt: new Date(NOW).toISOString(),
      checkpoint: { ...SAVED, savedAt: new Date(NOW - 30_000).toISOString(), stopGeneration: "2" } })], { checkpoints: checkpointsFake() });
    vmCommands(retried);
    await retried.lifecycle.tick();
    expect(vmCommand(retried, "zeros-checkpoint-saved")).toBeUndefined();
    expect(retried.compute.stop).toHaveBeenCalledWith("bx_abc1");
  });

  it.each([
    { disk: { snapshotAvailable: false }, replace: true },
    { disk: { dataExpiredAt: new Date(NOW - 1) }, replace: true },
    { disk: { snapshotAvailable: true, dataExpiredAt: new Date(NOW - 1) }, replace: false },
    { disk: {}, replace: false },
  ])("checks archived disk evidence before restoring a backup ($disk)", async ({ disk, replace }) => {
    const f = setup([workspace("starting", { boatSandboxId: "bx_old", checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vi.mocked(f.compute.resume).mockRejectedValueOnce(new BoatSnapshotExpiredError());
    vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "archived", ...disk });
    await f.lifecycle.tick();
    expect(f.compute.inspect).toHaveBeenCalledTimes(replace ? 2 : 1);
    expect(f.store.beginRestore).toHaveBeenCalledTimes(replace ? 1 : 0);
    expect(f.compute.stop).toHaveBeenCalledTimes(replace ? 1 : 0);
    expect(f.compute.delete).not.toHaveBeenCalled();
  });

  it.each(["expired", "missing"])("restores on a new VM from the active Cloud Computer when Boat %s the stopped one", async kind => {
    const { CloudProviderError } = await import("./provider-error.js");
    const checkpoints = checkpointsFake(), githubToken = vi.fn(async () => ({ token: `ghs_${"g".repeat(36)}` }));
    const waking = workspace("starting", { boatSandboxId: "bx_expired", checkpoint: SAVED });
    const f = setup([waking], { checkpoints, githubToken });
    vmCommands(f);
    vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "archived", snapshotAvailable: false });
    vi.mocked(f.compute.resume).mockRejectedValueOnce(kind === "expired" ? new BoatSnapshotExpiredError() : new CloudProviderError("provider_not_found", "gone", false, { httpStatus: 404 }));
    await f.lifecycle.tick();
    const attempt = begunAttempt(f);
    expect(attempt).toMatch(/^[0-9a-f-]{36}$/);
    // Each attempt names its VM uniquely, so it can be found even after Boat forgets the key.
    expect(f.store.beginRestore).toHaveBeenCalledWith(waking.id, "bx_expired",
      { attempt, stopGeneration: waking.stopGeneration, name: `zeros-alpha-6f2b7c1e-r${attempt.slice(0, 8)}`, env: { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: waking.id } });
    expect(f.compute.create).toHaveBeenCalledWith({ key: `restore:${waking.id}:${attempt}`, from: "cv2-alpha-org-2",
      kind: "workspace", workspaceId: WS, organizationId: "org", requestedAt: new Date(NOW).toISOString(),
      name: `zeros-alpha-6f2b7c1e-r${attempt.slice(0, 8)}`, env: { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: waking.id } });
    expect(f.store.beginRestore).toHaveBeenCalledBefore(vi.mocked(f.compute.create));
    expect(f.compute.delete).not.toHaveBeenCalled();
    expect(f.compute.stop).toHaveBeenCalledExactlyOnceWith("bx_expired");
    expect(f.store.replaceSandbox).toHaveBeenCalledWith(waking.id, attempt, "bx_new1", new Date(NOW));
    const [, restore] = vmCommand(f, "zeros-checkpoint-restored")!;
    expect(restore).toContain("/home/user/o/r");
    expect(restore).toContain("https://github.com/o/r.git");
    expect(restore).not.toContain(`ghs_${"g".repeat(36)}`);
    expect(checkpoints.open).toHaveBeenCalledWith(SAVED.key, waking.id, SAVED.object);
    expect(checkpoints.storage.downloadUrl).toHaveBeenCalledWith(waking.id, SAVED.object);
    // Runtime first, then the checkpoint, then the worker's route and credential.
    const order = vi.mocked(f.compute.exec).mock.calls.map(([, command]) =>
      command.includes("zeros-checkpoint-restored") ? "restore" : command.includes(Buffer.from(token).toString("base64")) ? "token"
        : command.includes("/opt/zeros/runtime") ? "runtime" : "unknown");
    expect(order).toEqual(["runtime", "restore", "token"]);
    expect(f.store.finishRestore).toHaveBeenCalledWith(waking.id, "bx_new1", true);
    expect(f.store.finishRestore).toHaveBeenCalledBefore(vi.mocked(f.compute.hostPort));
    expect(f.compute.hostPort).toHaveBeenCalledWith("bx_new1", expect.anything());
    expect(f.store.transition).not.toHaveBeenCalled();
    expect(f.store.defer).toHaveBeenLastCalledWith(waking.id, "starting", 30_000);
  });

  it("hydrates a stock fixture replacement through the broker before replaying the checkpoint offline", async () => {
    const waking = workspace("starting", { checkpoint: SAVED });
    const prepareRepository = vi.fn(async () => {}), githubToken = vi.fn(async () => ({ token: "unrelated" }));
    const f = setup([waking], { checkpoints: checkpointsFake(), prepareRepository, githubToken,
      fixtureImage: () => ({ from: null, prune: [], checkout: false }) });
    vmCommands(f);
    vi.mocked(f.store.beginRestore).mockImplementationOnce(async (_id, _lost, request) =>
      ({ attempt: request.attempt, create: { from: null, name: request.name, env: request.env, requestedAt: new Date(NOW).toISOString() } }));
    await f.lifecycle.tick();
    expect(f.store.beginRestore).toHaveBeenCalledWith(waking.id, null, expect.objectContaining({ stockFixture: true }));
    expect(f.compute.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.compute.create).mock.calls[0]![0]).not.toHaveProperty("from");
    expect(prepareRepository).toHaveBeenCalledWith(waking, "bx_new1");
    expect(githubToken).not.toHaveBeenCalled();
    const restore = vmCommand(f, "zeros-checkpoint-restored")?.[1];
    expect(restore).toContain("GIT_ALLOW_PROTOCOL=");
    expect(restore).not.toContain("remote_git fetch");
    expect(f.store.finishRestore).toHaveBeenCalledWith(waking.id, "bx_new1", true);
  });

  it("checkpoints every repository of a workspace of several, and restores each with its own token", async () => {
    const repositories = vi.fn(async () => [{ repository: "withso/web", checkoutFolder: "zeros-app/web", baseBranch: "next" }]);
    const stopping = workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED });
    const f = setup([stopping], { checkpoints: checkpointsFake(), repositories });
    vmCommands(f);
    await f.lifecycle.tick();
    const [, command] = vmCommand(f, "zeros-checkpoint-saved")!;
    expect(command).toContain("step=repository-1");
    expect(command).toContain("repo='\\''/home/user/zeros-app/web'\\'' base='\\''next'\\''");
    const githubToken = vi.fn(async (_workspace: unknown, repository?: string) => ({ token: `synthetic-token-for-${repository ?? "first"}-0123` }));
    const restoring = setup([workspace("starting", { checkpoint: SAVED })], { checkpoints: checkpointsFake(), repositories, githubToken });
    vmCommands(restoring);
    await restoring.lifecycle.tick();
    const [, restore] = vmCommand(restoring, "zeros-checkpoint-restored")!;
    expect(githubToken).toHaveBeenCalledWith(expect.anything(), "withso/web");
    expect(restore).toContain("https://github.com/withso/web.git");
    expect(restore).toContain(Buffer.from("synthetic-token-for-withso/web-0123").toString("base64"));
  });

  describe("a workspace's submodules (C4)", () => {
    const lib = { position: 0, repository: "acme/lib", repositoryId: "1", checkoutFolder: "o/r/lib", repositoryFolder: "o/r",
      baseCommit: "c".repeat(40), gitDir: `modules/${"d".repeat(64)}` };
    const inner = { ...lib, repository: "acme/inner", repositoryId: "2", checkoutFolder: "o/r/lib/inner", gitDir: `${lib.gitDir}/modules/${"e".repeat(64)}`, public: true as const };
    const checkouts = vi.fn(async () => ({ repositories: [], submodules: [lib, inner] }));
    const TOKEN = ["synthetic", "submodule", "token", "0123456789"].join("-");

    it("captures each and restores each, a private one with its own read-only token and a public one with none", async () => {
      const stopping = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints: checkpointsFake(), checkouts });
      vmCommands(stopping);
      await stopping.lifecycle.tick();
      const [, command] = vmCommand(stopping, "zeros-checkpoint-saved")!;
      expect(command).toContain("step=submodule-2");
      expect(command).toContain("/home/user/o/r/lib/inner");
      const submoduleToken = vi.fn(async () => ({ token: TOKEN }));
      const restoring = setup([workspace("starting", { checkpoint: SAVED })], { checkpoints: checkpointsFake(), checkouts, submoduleToken });
      vmCommands(restoring);
      await restoring.lifecycle.tick();
      const [, restore] = vmCommand(restoring, "zeros-checkpoint-restored")!;
      expect(submoduleToken).toHaveBeenCalledExactlyOnceWith(expect.anything(), "acme/lib");
      expect(restore).toContain("https://github.com/acme/lib.git");
      expect(restore).toContain("https://github.com/acme/inner.git");
      expect(restore).toContain(Buffer.from(TOKEN).toString("base64"));
      expect(restoring.store.finishRestore).toHaveBeenCalled();
    });

    it("restores without a credential, not at all, when a private one's token cannot be had", async () => {
      const submoduleToken = vi.fn(async () => { throw Object.assign(new Error("no access"), { status: 403 }); });
      const restoring = setup([workspace("starting", { checkpoint: SAVED })], { checkpoints: checkpointsFake(), checkouts, submoduleToken });
      vmCommands(restoring);
      await restoring.lifecycle.tick();
      const [, restore] = vmCommand(restoring, "zeros-checkpoint-restored")!;
      expect(restore).toContain("https://github.com/acme/lib.git");
      expect(restoring.store.finishRestore).toHaveBeenCalled();
    });

    it("opens when one could not be restored, and says so once, by count", async () => {
      const restoring = setup([workspace("starting", { checkpoint: { ...SAVED, stopGeneration: "2" } })], { checkpoints: checkpointsFake(), checkouts, submoduleToken: async () => ({ token: TOKEN }), logs: true });
      vmCommands(restoring, { restore: "zeros-submodule-unrestored 2\nzeros-submodule-unrestored 2\nzeros-checkpoint-restored" });
      await restoring.lifecycle.tick();
      expect(restoring.store.finishRestore).toHaveBeenCalled();
      expect(restoring.store.transition).not.toHaveBeenCalled();
      expect(restoring.logs.warn).toEqual([`[cloud-v2] restore left 1 submodule(s) unrestored workspace=${WS.slice(0, 8)}`]);
      // Recorded on the row by its place: the child, with its closed reason.
      expect(restoring.store.recordUnrestoredSubmodules).toHaveBeenCalledExactlyOnceWith(WS, {
        failed: [{ position: 0, path: "lib/inner", folder: "/home/user/o/r/lib/inner", reason: "restore_failed" }], restored: [] });
    });

    it("puts a held part back at a plain start, before the worker starts, and clears its record", async () => {
      const recorded = [{ position: 0, path: "lib", folder: "/home/user/o/r/lib", reason: "repository_unavailable" as const, since: new Date(NOW).toISOString() }];
      const submoduleToken = vi.fn(async () => ({ token: TOKEN }));
      const starting = setup([workspace("starting", { boatSandboxId: "bx_abc1", submodulesUnrestored: recorded })], { checkouts, submoduleToken });
      vi.mocked(starting.compute.exec).mockImplementation(async (_id, command) => ({ exitCode: 0, timedOut: false,
        stdout: command.includes("zeros-submodules-held") ? "zeros-submodule-held-restored 1\nzeros-submodules-held\n" : "" }));
      await starting.lifecycle.tick();
      const commands = vi.mocked(starting.compute.exec).mock.calls.map(([, command]) => command);
      const held = commands.findIndex(command => command.includes("zeros-submodules-held"));
      expect(held).toBeGreaterThanOrEqual(0);
      // Only the recorded one, with its own token; then the worker's credential.
      expect(commands[held]).toContain("https://github.com/acme/lib.git");
      expect(commands[held]).not.toContain("acme/inner");
      expect(commands[held]).toContain(Buffer.from(TOKEN).toString("base64"));
      expect(held).toBeLessThan(commands.findIndex(command => command.includes(CLOUD_V2_WORKER_TOKEN_PATH)));
      expect(starting.store.recordUnrestoredSubmodules).toHaveBeenCalledExactlyOnceWith(WS, { failed: [], restored: [{ position: 0, path: "lib", folder: "/home/user/o/r/lib" }] });
    });

    it("starts as before, with no command and no query for them, without a record; and a failed apply never blocks the start", async () => {
      const unread = vi.fn(async () => ({ repositories: [], submodules: [lib, inner] }));
      const plain = setup([workspace("starting", { boatSandboxId: "bx_abc1" })], { checkouts: unread });
      vmCommands(plain);
      await plain.lifecycle.tick();
      expect(unread).not.toHaveBeenCalled();
      expect(vi.mocked(plain.compute.exec).mock.calls.some(([, command]) => command.includes("zeros-submodules-held"))).toBe(false);
      expect(plain.store.recordUnrestoredSubmodules).not.toHaveBeenCalled();
      const recorded = [{ position: 0, path: "lib", folder: "/home/user/o/r/lib", reason: "repository_unavailable" as const, since: new Date(NOW).toISOString() }];
      const failing = setup([workspace("starting", { boatSandboxId: "bx_abc1", submodulesUnrestored: recorded })], { checkouts, logs: true });
      vi.mocked(failing.compute.exec).mockImplementation(async (_id, command) => ({ exitCode: command.includes("zeros-submodules-held") ? 1 : 0, timedOut: false, stdout: "" }));
      await failing.lifecycle.tick();
      expect(vi.mocked(failing.compute.exec).mock.calls.some(([, command]) => command.includes(CLOUD_V2_WORKER_TOKEN_PATH))).toBe(true);
      expect(failing.store.recordUnrestoredSubmodules).not.toHaveBeenCalled();
      expect(failing.logs.warn.some(line => line.includes("held submodules not tried"))).toBe(true);
    });

    it("issues the same commands, and asks for no token, without any", async () => {
      const none = vi.fn(async () => ({ repositories: [], submodules: [] }));
      const commands = async (deps: { checkouts?: typeof none }) => {
        const stopping = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints: checkpointsFake(), ...deps });
        vmCommands(stopping);
        await stopping.lifecycle.tick();
        const submoduleToken = vi.fn(async () => ({ token: TOKEN }));
        const restoring = setup([workspace("starting", { checkpoint: SAVED })], { checkpoints: checkpointsFake(), submoduleToken, ...deps });
        vmCommands(restoring);
        await restoring.lifecycle.tick();
        expect(submoduleToken).not.toHaveBeenCalled();
        // The archive's random object name and key differ per run: compare the command's shape.
        const shape = (command: string) => command.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID")
          .replace(/printf %s '\\''[A-Za-z0-9+/]{43}='\\'' > "\$work\/key"/g, "KEY");
        return [stopping, restoring].map(f => vi.mocked(f.compute.exec).mock.calls.map(([, command]) => shape(command)));
      };
      expect(await commands({ checkouts: none })).toEqual(await commands({}));
    });
  });

  for (const retention of [false, true]) describe(`delegated loss with retention ${retention}`, () => {
    it.each(["current", "older", "partial", "suspect", "missing"])("requires confirmation for a %s backup", async backup => {
      const waking = workspace("starting", {
        boatSandboxId: "bx_lost",
        executionIntent: { id: null, userId: null, accessEpoch: "1", authority: null },
        checkpoint: backup === "missing" ? null : { ...SAVED, stopGeneration: backup === "older" ? "1" : "2" },
        ...(["partial", "suspect"].includes(backup) ? { checkpointLossy: true as const } : {}),
      });
      const f = setup([waking], { retention, checkpoints: checkpointsFake(), claimExecutionRestore: async () => true,
        githubToken: async () => ({ token: "synthetic-token-for-restore" }) });
      vmCommands(f);
      const missing = new CloudProviderError("provider_not_found", "gone", false, { httpStatus: 404 });
      vi.mocked(f.compute.resume).mockRejectedValue(missing);
      vi.mocked(f.compute.inspect).mockRejectedValueOnce(missing);
      await f.lifecycle.tick();
      expect(f.store.defer).toHaveBeenCalledOnce();
      expect(f.store.transition).not.toHaveBeenCalled();
      expect(f.store.beginRestore).not.toHaveBeenCalled();
      expect(f.compute.stop).not.toHaveBeenCalled();
      vi.mocked(f.compute.inspect).mockRejectedValue(missing);
      await f.lifecycle.tick();
      expect(f.compute.inspect).toHaveBeenCalledTimes(4);
      expect(f.compute.delete).not.toHaveBeenCalled();
      if (backup === "missing") {
        expect(f.store.transition).toHaveBeenCalledWith(WS, ["starting"], "failed", expect.objectContaining({ errorCode: "sandbox_missing" }));
        expect(f.compute.create).not.toHaveBeenCalled();
      } else {
        expect(f.compute.stop).toHaveBeenCalledExactlyOnceWith("bx_lost");
        expect(f.store.finishRestore).toHaveBeenCalledWith(WS, "bx_new1", backup !== "current");
      }
    });
  });

  it("restores every repository of a workspace of several in shared execution, each with its own token, and refuses one without", async () => {
    const repositories = vi.fn(async () => [{ repository: "withso/web", checkoutFolder: "zeros-app/web", baseBranch: "next" }]);
    const active = { checkpoint: SAVED, executionIntent: { id: null, userId: null, accessEpoch: "1", authority: null } } as never;
    const githubToken = vi.fn(async (_workspace: unknown, repository?: string) => ({ token: `synthetic-token-for-${repository ?? "first"}-0123` }));
    const restoring = setup([workspace("starting", active)], { checkpoints: checkpointsFake(), repositories, githubToken, claimExecutionRestore: async () => true });
    vmCommands(restoring);
    await restoring.lifecycle.tick();
    const [, restore] = vmCommand(restoring, "zeros-checkpoint-restored")!;
    expect(githubToken).toHaveBeenCalledWith(expect.anything(), "withso/web");
    // Both fetched before the download, each with its own credential.
    const download = restore.indexOf("step=download");
    expect(restore.indexOf("https://github.com/withso/web.git")).toBeLessThan(download);
    expect(restore.indexOf(Buffer.from("synthetic-token-for-withso/web-0123").toString("base64"))).toBeLessThan(download);
    // Without the later repository's token: refused before any command, like the first.
    const missing = vi.fn(async (_workspace: unknown, repository?: string) => repository ? null : { token: "synthetic-token-for-first-0123" });
    const refused = setup([workspace("starting", active)], { checkpoints: checkpointsFake(), repositories, githubToken: missing as never, claimExecutionRestore: async () => true });
    vmCommands(refused);
    await refused.lifecycle.tick();
    expect(vmCommand(refused, "zeros-checkpoint-restored")).toBeUndefined();
  });

  it("continues a pending restore under the same key, and retries a failed apply without losing the checkpoint", async () => {
    const lostReply = setup([workspace("starting", { restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, computerBuildId: "build-2", checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vmCommands(lostReply);
    await lostReply.lifecycle.tick();
    expect(lostReply.store.beginRestore).not.toHaveBeenCalled();
    // The recorded request is replayed byte for byte, even after a runtime release.
    expect(lostReply.store.workspaceImage).not.toHaveBeenCalled();
    expect(lostReply.compute.create).toHaveBeenCalledWith({ key: `restore:${WS}:${PENDING}`, ...REPLAYED });
    expect(lostReply.store.finishRestore).toHaveBeenCalledWith(WS, "bx_new1", true);

    const failed = setup([workspace("starting", { boatSandboxId: "bx_new1", restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vmCommands(failed, { restore: "zeros-checkpoint-error checkpoint_corrupt download" });
    await failed.lifecycle.tick();
    expect(failed.compute.resume).toHaveBeenCalledWith("bx_new1");
    expect(failed.compute.create).not.toHaveBeenCalled();
    expect(failed.store.finishRestore).not.toHaveBeenCalled();
    expect(failed.compute.hostPort).not.toHaveBeenCalled();
    expect(failed.store.defer).toHaveBeenLastCalledWith(WS, "starting", 10_000, { failure: true });

    const fresh = setup([workspace("starting", { checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vmCommands(fresh);
    await fresh.lifecycle.tick();
    expect(fresh.store.beginRestore).toHaveBeenCalledWith(WS, null, expect.anything());
    expect(fresh.store.finishRestore).toHaveBeenCalledWith(WS, "bx_new1", true);

    const noComputer = setup([workspace("starting", { boatSandboxId: "bx_expired", checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vi.mocked(noComputer.compute.inspect).mockResolvedValue({ name: null, state: "deleted" });
    vi.mocked(noComputer.compute.resume).mockRejectedValueOnce(new (await import("./boat-client.js")).BoatSnapshotExpiredError());
    vi.mocked(noComputer.store.beginRestore).mockResolvedValueOnce("no_computer");
    await noComputer.lifecycle.tick();
    expect(noComputer.compute.create).not.toHaveBeenCalled();
    expect(noComputer.store.transition).toHaveBeenCalledWith(WS, ["starting"], "failed", { errorCode: "cloud_computer_build_required" });
  });

  it("starts a new restore attempt when the replacement itself is lost, never reusing its key", async () => {
    const f = setup([workspace("starting", { boatSandboxId: "bx_new1", restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vmCommands(f);
    vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "deleted" });
    vi.mocked(f.compute.resume).mockRejectedValueOnce(new BoatSnapshotExpiredError());
    vi.mocked(f.compute.create).mockResolvedValueOnce({ sandboxId: "bx_new2" });
    await f.lifecycle.tick();
    expect(f.store.beginRestore).toHaveBeenCalledWith(WS, "bx_new1", expect.anything());
    expect(f.compute.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: `restore:${WS}:${begunAttempt(f)}` }));
    expect(begunAttempt(f)).not.toBe(PENDING);
    expect(f.store.finishRestore).toHaveBeenCalledWith(WS, "bx_new2", true);
  });

  it("never checkpoints a replacement that has not received the checkpoint, and finds one whose create reply was lost", async () => {
    for (const state of ["stopping", "deleting"] as const) {
      const checkpoints = checkpointsFake();
      const f = setup([workspace(state, { restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, computerBuildId: "build-2", checkpoint: SAVED })], { checkpoints });
      vi.mocked(f.store.replaceSandbox).mockResolvedValueOnce(state);
      vmCommands(f);
      await f.lifecycle.tick();
      // No lookup of the build, which organization deletion may already be retiring.
      expect(f.store.workspaceImage).not.toHaveBeenCalled();
      expect(f.compute.create).toHaveBeenCalledWith({ key: `restore:${WS}:${PENDING}`, ...REPLAYED });
      expect(vmCommand(f, "zeros-checkpoint-saved")).toBeUndefined();
      if (state === "stopping") expect(f.compute.stop).toHaveBeenCalledWith("bx_new1");
      else {
        expect(f.compute.delete).toHaveBeenCalledWith("bx_new1");
        expect(checkpoints.storage.prune).toHaveBeenCalledWith(WS);
      }
      expect(f.store.transition).toHaveBeenCalledWith(WS, [state], ...(state === "stopping" ? ["stopped", { stopGeneration: "2", revoke: true }] : ["deleted", { expectedSandboxId: "bx_new1" }]));
    }
  });

  it("finds a replacement by its unique name once Boat has forgotten the create key, never making another", async () => {
    const old = { ...RECORDED, requestedAt: new Date(NOW - 25 * 60 * 60_000).toISOString() };
    for (const state of ["stopping", "deleting"] as const) {
      const found = setup([workspace(state, { restorePending: true, restoreAttempt: PENDING, restoreCreate: old, checkpoint: SAVED })], { checkpoints: checkpointsFake() });
      vi.mocked(found.compute.findSandbox).mockResolvedValueOnce("bx_old1");
      vi.mocked(found.store.replaceSandbox).mockResolvedValueOnce(state);
      await found.lifecycle.tick();
      expect(found.compute.findSandbox).toHaveBeenCalledWith(RECORDED.name, new Date(Date.parse(old.requestedAt) - 10 * 60_000));
      expect(found.compute.create).not.toHaveBeenCalled();
      expect(found.store.replaceSandbox).toHaveBeenCalledWith(WS, PENDING, "bx_old1", new Date(NOW));
      if (state === "stopping") expect(found.compute.stop).toHaveBeenCalledWith("bx_old1");
      else expect(found.compute.delete).toHaveBeenCalledWith("bx_old1");
      const none = setup([workspace(state, { restorePending: true, restoreAttempt: PENDING, restoreCreate: old, checkpoint: SAVED })], { checkpoints: checkpointsFake() });
      await none.lifecycle.tick();
      expect(none.compute.create).not.toHaveBeenCalled();
      expect(none.store.transition).toHaveBeenCalledWith(WS, [state], ...(state === "stopping" ? ["stopped", { stopGeneration: "2", revoke: true }] : ["deleted", { expectedSandboxId: null }]));
    }
    // A wake whose attempt made nothing starts a new attempt instead.
    const wake = setup([workspace("starting", { restorePending: true, restoreAttempt: PENDING, restoreCreate: old, checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vmCommands(wake);
    await wake.lifecycle.tick();
    expect(wake.store.beginRestore).toHaveBeenCalledWith(WS, null, expect.anything());
    expect(wake.compute.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: `restore:${WS}:${begunAttempt(wake)}` }));
    expect(wake.store.finishRestore).toHaveBeenCalledWith(WS, "bx_new1", true);
  });

  it("waits for an upload whose reply was lost before finishing a deletion, then prunes again", async () => {
    const checkpoints = checkpointsFake();
    // The claimed row predates the intent: deletion reads it live.
    const pending = workspace("deleting", { boatSandboxId: "bx_abc1", checkpoint: SAVED });
    const f = setup([pending], { checkpoints, uploadHorizon: new Date(NOW + 60_000).toISOString() });
    await f.lifecycle.tick();
    expect(f.compute.delete).toHaveBeenCalledWith("bx_abc1");
    expect(checkpoints.storage.prune).toHaveBeenCalledTimes(1);
    expect(f.store.defer).toHaveBeenLastCalledWith(WS, "deleting", 61_000);
    expect(f.store.transition).not.toHaveBeenCalled();
    expect(f.store.revoke).not.toHaveBeenCalled();
    const later = setup([pending], { checkpoints, uploadHorizon: new Date(NOW - 1).toISOString() });
    await later.lifecycle.tick();
    expect(checkpoints.storage.prune).toHaveBeenCalledTimes(2);
    expect(later.store.transition).toHaveBeenCalledWith(WS, ["deleting"], "deleted", { expectedSandboxId: "bx_abc1" });
  });

  it("keeps a workspace whose VM is gone restorable: a stop finishes, and a restore that gives up can be retried", async () => {
    const { CloudProviderError } = await import("./provider-error.js");
    const gone = () => new CloudProviderError("provider_not_found", "Boat API request did not succeed", false, { httpStatus: 404 });
    const stop = setup([workspace("stopping", { boatSandboxId: "bx_gone1", checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vi.mocked(stop.compute.inspect).mockResolvedValue({ name: null, state: "deleted" });
    vi.mocked(stop.compute.stop).mockRejectedValueOnce(gone());
    await stop.lifecycle.tick();
    expect(stop.store.transition).toHaveBeenCalledWith(WS, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    // Mid-restore, losing the replacement is retried rather than failed at once.
    const applying = setup([workspace("starting", { boatSandboxId: "bx_new1", restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED })], { checkpoints: checkpointsFake() });
    vi.mocked(applying.compute.exec).mockRejectedValue(gone());
    await applying.lifecycle.tick();
    expect(applying.store.transition).not.toHaveBeenCalled();
    expect(applying.store.defer).toHaveBeenLastCalledWith(WS, "starting", 10_000, { failure: true });
    const exhausted = setup([workspace("starting", { boatSandboxId: "bx_new1", restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED, attempts: 8 })], { checkpoints: checkpointsFake() });
    vi.mocked(exhausted.compute.resume).mockRejectedValue(Object.assign(new Error("busy"), { code: "provider_request_failed" }));
    await exhausted.lifecycle.tick();
    expect(exhausted.store.transition).toHaveBeenCalledWith(WS, ["starting"], "failed", { errorCode: "checkpoint_restore_failed" });
    const slow = setup([workspace("starting", { boatSandboxId: "bx_new1", restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED,
      updatedAt: new Date(NOW - 26 * 60_000).toISOString() })], { checkpoints: checkpointsFake() });
    await slow.lifecycle.tick();
    expect(slow.store.transition).toHaveBeenCalledWith(WS, ["starting"], "failed", { errorCode: "checkpoint_restore_failed" });
  });

  it("deletes every checkpoint object with the workspace and retries when storage fails", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints });
    await f.lifecycle.tick();
    expect(f.compute.delete).toHaveBeenCalledWith("bx_abc1");
    expect(checkpoints.storage.prune).toHaveBeenCalledExactlyOnceWith(WS);
    expect(checkpoints.storage.prune).toHaveBeenCalledBefore(vi.mocked(f.store.transition));
    const failing = checkpointsFake(); failing.storage.prune.mockRejectedValueOnce(new Error("storage unavailable"));
    const retry = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints: failing });
    await retry.lifecycle.tick();
    expect(retry.store.transition).not.toHaveBeenCalled();
    expect(retry.store.revoke).not.toHaveBeenCalled();
    expect(retry.store.defer).toHaveBeenCalledWith(WS, "deleting", 10_000, { failure: true, expectedSandboxId: "bx_abc1" });
  });

  it("records the base branch's GitHub head before delivering the token, and never waits on GitHub for long", async () => {
    const head = "c".repeat(40);
    const found = setup([workspace("creating")], { remoteHead: async () => head });
    await found.lifecycle.tick();
    expect(found.store.setBaseCommit).toHaveBeenCalledWith(WS, head);
    expect(found.store.setBaseCommit).toHaveBeenCalledBefore(vi.mocked(found.store.rotateWorkerToken));
    for (const remoteHead of [async () => { throw new Error("GitHub unavailable"); }, async () => "not-a-sha"]) {
      const f = setup([workspace("creating")], { remoteHead });
      await f.lifecycle.tick();
      expect(f.store.setBaseCommit).not.toHaveBeenCalled();
      expect(f.store.rotateWorkerToken).toHaveBeenCalled();
    }
    const known = vi.fn(async () => head);
    await setup([workspace("creating", { boatSandboxId: "bx_new1", baseCommit: head })], { remoteHead: known }).lifecycle.tick();
    expect(known).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hanging = setup([workspace("creating")], { remoteHead: () => new Promise<string | null>(() => {}) });
      const tick = hanging.lifecycle.tick();
      await vi.advanceTimersByTimeAsync(3_000);
      await tick;
      expect(hanging.store.setBaseCommit).not.toHaveBeenCalled();
      expect(hanging.store.defer).toHaveBeenLastCalledWith(WS, "creating", 30_000);
    } finally { vi.useRealTimers(); }
  });

  it("records a full Boat lease on create and on resume", async () => {
    for (const state of ["creating", "starting"] as const) {
      const f = setup([workspace(state, { boatSandboxId: state === "starting" ? "bx_test" : null })]);
      await f.lifecycle.tick();
      if (state === "creating") expect(f.store.recordInitialSandbox).toHaveBeenCalledWith(WS, "2", "bx_new1", new Date(NOW));
      else expect(f.store.markLeaseRenewed).toHaveBeenCalledWith(WS, "bx_test", new Date(NOW));
    }
  });

  it("renews due running leases in the background without blocking new creates and throttles retries", async () => {
    let now = NOW;
    const f = setup([], { now: () => now });
    const running = workspace("running", { boatSandboxId: "bx_busy1" });
    vi.mocked(f.store.leasesDue).mockResolvedValue([running]);
    let release!: () => void;
    vi.mocked(f.compute.extendLease).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const stop = f.lifecycle.start();
    try {
      await f.lifecycle.tick();
      await vi.waitFor(() => expect(f.compute.extendLease).toHaveBeenCalledWith("bx_busy1", 86_400));
      vi.mocked(f.store.claimPending).mockResolvedValueOnce([workspace("creating")]);
      await f.lifecycle.tick();
      expect(f.compute.create).toHaveBeenCalledTimes(1);
      expect(f.compute.extendLease).toHaveBeenCalledTimes(1);
      release();
      await vi.waitFor(() => expect(f.store.markLeaseRenewed).toHaveBeenCalledWith(running.id, "bx_busy1", new Date(NOW)));
      await f.lifecycle.tick();
      expect(f.store.leasesDue).toHaveBeenCalledTimes(1);
      expect(f.store.leasesDue).toHaveBeenCalledWith(new Date(NOW - 12 * 60 * 60_000), 4);
      now += 60_001;
      vi.mocked(f.compute.extendLease).mockRejectedValueOnce(new Error("provider failure with private values"));
      vi.mocked(f.store.markLeaseRenewed).mockClear();
      await f.lifecycle.tick();
      await vi.waitFor(() => expect(f.compute.extendLease).toHaveBeenCalledTimes(2));
      expect(f.store.markLeaseRenewed).not.toHaveBeenCalled();
    } finally { release?.(); await stop(); }
  });

  it.each(["creating", "starting"] as const)("reports value-free %s phase durations and runtime replacement", async state => {
    let now = NOW;
    const timing = vi.fn();
    const f = setup([workspace(state, { boatSandboxId: state === "starting" ? "bx_test" : null })], { timing, now: () => now });
    vi.mocked(f.compute.create).mockImplementationOnce(async () => { now += 10; return { sandboxId: "bx_test" }; });
    vi.mocked(f.compute.resume).mockImplementationOnce(async () => { now += 10; });
    vi.mocked(f.compute.exec).mockImplementationOnce(async () => { now += 20; return { exitCode: 0, stdout: "runtime-changed\n", timedOut: false }; })
      .mockImplementationOnce(async () => { now += 40; return { exitCode: 0, stdout: "credential never logged", timedOut: false }; });
    vi.mocked(f.compute.hostPort).mockImplementationOnce(async () => ({ url: "https://private.example.test", token: "never-log" }));
    await f.lifecycle.tick();
    const records = timing.mock.calls.map(([record]) => record);
    // The route overlaps the VM's runtime check, so it adds nothing to the total.
    expect(records).toHaveLength(5);
    expect(records).toEqual(expect.arrayContaining([
      { workspaceId: "6f2b7c1e", state, phase: state === "creating" ? "boat_create" : "boat_resume", durationMs: 10 },
      { workspaceId: "6f2b7c1e", state, phase: "runtime_install", durationMs: 20, runtimeChanged: true },
      { workspaceId: "6f2b7c1e", state, phase: "protected_route", durationMs: expect.any(Number) },
      { workspaceId: "6f2b7c1e", state, phase: "token_delivery", durationMs: 40 },
      { workspaceId: "6f2b7c1e", state, phase: "total", durationMs: 70 },
    ]));
    expect(JSON.stringify(records)).not.toMatch(/never-log|credential never logged|private\.example/);
  });

  describe("a wake after a release", () => {
    const PIN = "b".repeat(64), PREVIOUS = "c".repeat(64);
    const bootEnv: CloudV2LifecycleDeps["bootEnv"] = (ws, selected) => ({ CLOUD_V2_API_URL: "https://api.example.test",
      CLOUD_V2_RUNTIME_SHA256: selected?.sha256 ?? PIN, ZEROS_WORKSPACE_ID: ws.id });
    const command = (f: ReturnType<typeof setup>, index: number) => String(vi.mocked(f.compute.exec).mock.calls[index]![1]);
    const decoded = (text: string) => [...text.matchAll(/'([A-Za-z0-9+/=]{8,})'/g)].map(([, value]) => Buffer.from(value!, "base64").toString("utf8")).join("\n");

    it("uses the verified installed release even several versions back, then stages the channel pin", async () => {
      const older = "d".repeat(64), installedRuntime = vi.fn(async () => older);
      const row = workspace("starting", { boatSandboxId: "bx_test" });
      const f = setup([row], { previousRuntimeSha256: PREVIOUS, installedRuntime, bootEnv });
      vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout: "runtime-kept\n", timedOut: false });
      await f.lifecycle.tick();
      expect(installedRuntime).toHaveBeenCalledWith(row.id, false);
      expect(command(f, 0)).toContain(`/opt/zeros/runtime/${older}/.complete`);
      expect(decoded(command(f, 1))).toContain(`CLOUD_V2_RUNTIME_SHA256=${older}`);
      await vi.waitFor(() => expect(f.compute.execLong).toHaveBeenCalledWith("bx_test", expect.stringContaining(`/opt/zeros/runtime/${PIN}`), 300));
    });

    it("starts a project Bot on the current worker when its installed release lacks a required feature", async () => {
      const installedRuntime = vi.fn(async () => undefined);
      const row = workspace("starting", { boatSandboxId: "bx_test", projectId: WS,
        botParent: { id: WS, chatId: PENDING, agent: "claude", fast: false } });
      const f = setup([row], { previousRuntimeSha256: PREVIOUS, installedRuntime, bootEnv });
      await f.lifecycle.tick();
      expect(installedRuntime).toHaveBeenCalledWith(row.id, true);
      expect(command(f, 0)).not.toContain(PREVIOUS);
      expect(decoded(command(f, 1))).toContain(`CLOUD_V2_RUNTIME_SHA256=${PIN}`);
    });

    it.each(["blocked", "command", "refused"])("uses the current pin without a previous-pin fallback when %s", async why => {
      const older = "d".repeat(64), installedRuntime = vi.fn(async () => why === "blocked" ? undefined : older);
      const row = workspace("starting", { boatSandboxId: "bx_test", errorCode: why === "refused" ? "worker_runtime_mismatch" : null });
      const f = setup([row], { previousRuntimeSha256: PREVIOUS, installedRuntime, bootEnv, commandWaits: async () => why === "command" });
      await f.lifecycle.tick();
      if (why === "refused") expect(installedRuntime).not.toHaveBeenCalled();
      expect(command(f, 0)).not.toContain(older);
      expect(command(f, 0)).not.toContain(PREVIOUS);
      expect(decoded(command(f, 1))).toContain(`CLOUD_V2_RUNTIME_SHA256=${PIN}`);
    });

    it("starts the previous release's runtime from disk, delivers its digest, then stages the pin in the background", async () => {
      const timing = vi.fn();
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { previousRuntimeSha256: PREVIOUS, commandWaits: async () => false, bootEnv, timing });
      vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout: "runtime-kept\n", timedOut: false });
      await f.lifecycle.tick();
      const install = command(f, 0);
      expect(install).toContain(`/opt/zeros/runtime/${PREVIOUS}/.complete`);
      expect(install).toContain(`[ ! -f /opt/zeros/runtime/${PIN}/.complete ]`);
      expect(install).not.toContain("try-restart");
      expect(decoded(command(f, 1))).toContain(`CLOUD_V2_RUNTIME_SHA256=${PREVIOUS}`);
      await vi.waitFor(() => expect(f.compute.execLong).toHaveBeenCalledWith("bx_test", expect.stringContaining(`/opt/zeros/runtime/${PIN}`), 300));
      const stage = String(vi.mocked(f.compute.execLong).mock.calls[0]![1]);
      expect(stage).not.toContain("ln -sfn");
      expect(vi.mocked(f.compute.execLong).mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(f.compute.exec).mock.invocationCallOrder[1]!);
      expect(timing.mock.calls.map(([record]) => record)).toContainEqual(expect.objectContaining({ phase: "runtime_install", runtimeChanged: false, runtimeKept: true }));
    });

    it("retries a failed staging, then names why it gave up (closed classes only)", async () => {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { previousRuntimeSha256: PREVIOUS, bootEnv, logs: true });
      vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout: "runtime-kept\n", timedOut: false });
      vi.mocked(f.compute.execLong).mockResolvedValue({ exitCode: 7, stdout: "private curl detail", timedOut: false });
      await f.lifecycle.tick();
      await vi.waitFor(() => expect(f.logs.warn).toContainEqual("[cloud-v2] runtime staging deferred to the next wake (exit_7, attempts=3)"));
      expect(f.compute.execLong).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(f.logs)).not.toContain("private curl detail");
    });

    it("a retried staging that succeeds logs nothing", async () => {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { previousRuntimeSha256: PREVIOUS, bootEnv, logs: true });
      vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout: "runtime-kept\n", timedOut: false });
      vi.mocked(f.compute.execLong).mockResolvedValueOnce({ exitCode: -1, stdout: "", timedOut: true });
      await f.lifecycle.tick();
      await vi.waitFor(() => expect(f.compute.execLong).toHaveBeenCalledTimes(2));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(f.logs.warn.filter(line => line.includes("staging"))).toEqual([]);
    });

    it("stages nothing when a worker already holds this start", async () => {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { previousRuntimeSha256: PREVIOUS, bootEnv });
      vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout: "runtime-kept\n", timedOut: false });
      vi.mocked(f.store.rotateWorkerToken).mockResolvedValueOnce(null);
      await f.lifecycle.tick();
      expect(f.compute.exec).toHaveBeenCalledOnce();
      expect(f.compute.execLong).not.toHaveBeenCalled();
    });

    it("installs the pin with one worker start when the VM holds no supported runtime", async () => {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { previousRuntimeSha256: PREVIOUS, bootEnv });
      vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout: "runtime-changed\n", timedOut: false });
      await f.lifecycle.tick();
      expect(command(f, 0)).not.toContain("try-restart");
      expect(decoded(command(f, 1))).toContain(`CLOUD_V2_RUNTIME_SHA256=${PIN}`);
      expect(f.compute.execLong).not.toHaveBeenCalled();
    });

    it.each([false, true])("installs the worker watchdog only when it is enabled (enabled=%s), on kept and installed runtimes alike", async enabled => {
      for (const stdout of ["runtime-kept\n", "runtime-changed\n"]) {
        const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { previousRuntimeSha256: PREVIOUS, bootEnv, ...(enabled ? { workerWatchdog: true } : {}) });
        vi.mocked(f.compute.exec).mockResolvedValueOnce({ exitCode: 0, stdout, timedOut: false });
        await f.lifecycle.tick();
        expect(command(f, 0).includes("enable --now zeros-worker-watchdog.timer")).toBe(enabled);
        expect(command(f, 0).includes("disable --now zeros-worker-watchdog.timer")).toBe(!enabled);
      }
    });

    it("switches services on behind the worker's start on a plain wake only, and only with the shorter wake on", async () => {
      const woken = { boatSandboxId: "bx_test" }, restoring = { ...woken, restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED };
      const sent = async (state: "creating" | "starting", extra: Partial<CloudV2LifecycleWorkspace>, fastWake: boolean) => {
        const f = setup([workspace(state, extra)], { fastWake, workerWatchdog: true, checkpoints: checkpointsFake() });
        vmCommands(f);
        await f.lifecycle.tick();
        const all = vi.mocked(f.compute.exec).mock.calls.map(([, text]) => text);
        return { install: all.find(text => text.includes("worker-auth.json"))!, signIn: all.find(text => text.includes("restart zeros-worker.service"))! };
      };
      const runtime = { sha256: PIN, url: "https://r2.example.test/runtime.tar.gz?sig=1", publicKeys };
      const today = { install: timedCommand(installRuntimeCommand(runtime, { restart: false, watchdog: true })),
        signIn: deliverWorkerTokenCommand(token, { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: WS }) };
      expect(await sent("starting", woken, false)).toEqual(today);
      const reporting = deliverWorkerTokenCommand(token, { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: WS }, undefined, true);
      expect(await sent("creating", {}, true)).toEqual({ ...today, signIn: reporting });
      expect((await sent("starting", restoring, true)).signIn).toBe(reporting);
      expect(await sent("starting", woken, true)).toEqual({ install: timedCommand(installRuntimeCommand(runtime, { restart: false, watchdog: "later" })),
        signIn: deliverWorkerTokenCommand(token, { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: WS }, { watchdog: true, number: "5", wake: true }) });
    });

    it.each([true, false])("keeps unexpected restart output private (fast wake %s)", async fastWake => {
      const timing = vi.fn();
      const f = setup([workspace("creating")], { fastWake, timing });
      const check = f.store.missingWorkerHello = vi.fn(async () => true);
      vi.mocked(f.compute.exec).mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "zeros-restart-failed-private/file" });
      vi.useFakeTimers();
      try {
        await f.lifecycle.tick();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(check).toHaveBeenCalledTimes(fastWake ? 1 : 0);
        const report = timing.mock.calls.find(([row]) => row.phase === "token_delivery")![0];
        expect(report.restart).toBe(fastWake ? "unknown" : undefined);
        expect(JSON.stringify(timing.mock.calls)).not.toContain("private/file");
      } finally { vi.useRealTimers(); }
    });

    it("logs that an earlier start did not finish switching its services on", async () => {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { fastWake: true, logs: true });
      vi.mocked(f.compute.exec).mockImplementation(async (_id, text) => ({ exitCode: 0, timedOut: false,
        stdout: text.includes("restart zeros-worker.service") ? "zeros-services-unfinished\nzeros-worker-started\n" : "" }));
      await f.lifecycle.tick();
      expect(f.logs.warn).toEqual(["[cloud-v2] an earlier start did not finish switching its services on; trying again workspace=6f2b7c1e"]);
      expect(f.store.defer).toHaveBeenLastCalledWith(WS, "starting", 30_000);
    });

    it.each([
      ["no previous pin is configured", {}, {}],
      ["the workspace runs its own pin", { previousRuntimeSha256: PREVIOUS, runtimeForWorkspace: async () => ({ sha256: "d".repeat(64), url: async () => "https://r2.example.test/d" }) }, {}],
      ["an activation owns the boot", { previousRuntimeSha256: PREVIOUS }, { executionTransitionId: "77777777-7777-4777-8777-777777777777" }],
      ["a recovery owns the boot", { previousRuntimeSha256: PREVIOUS }, { recoveryAttemptId: "88888888-8888-4888-8888-888888888888" }],
      ["its runtime only equals the channel pin", { previousRuntimeSha256: PREVIOUS, runtimeForWorkspace: async () => ({ sha256: PIN, url: async () => "https://r2.example.test/b" }) }, {}],
      ["an approved command waits for it", { previousRuntimeSha256: PREVIOUS, commandWaits: async () => true }, {}],
      ["that runtime's hello was refused", { previousRuntimeSha256: PREVIOUS }, { errorCode: "worker_runtime_mismatch" }],
    ] as const)("never keeps an older runtime when %s", async (_name, options, extra) => {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test", ...extra })], { ...options, bootEnv });
      await f.lifecycle.tick();
      expect(command(f, 0)).not.toContain(`/opt/zeros/runtime/${PREVIOUS}`);
      expect(f.compute.execLong).not.toHaveBeenCalled();
    });
  });

  describe("a start's first command tells the waiting for the machine from its own work", () => {
    type Call = { holds: number; works: number; says?: string | null; code?: number; late?: true } | { lost: number };
    /** A machine whose first commands take these calls: held at the provider, then at work, on one clock. Later ones take no time. */
    async function start(row: Parameters<typeof workspace>, calls: Call[], options: Parameters<typeof setup>[1] = {}, wake = "zeros-wake-started-pin\n") {
      let clock = NOW;
      const steps: unknown[][] = [], starts = { begin: vi.fn(), kind: vi.fn(), runtime: vi.fn(), phase: vi.fn(), commandPressure: vi.fn(),
        step: (_workspace: unknown, phase: string, ms: number, failure?: string, _detail?: unknown, waited?: number) => { steps.push([phase, ms, waited, failure]); } };
      const f = setup([workspace(...row)], { now: () => clock, sleep: async ms => { clock += ms; }, ...options, starts: starts as never });
      const sent: string[] = [];
      vi.mocked(f.compute.exec).mockImplementation(async (_id, text) => {
        sent.push(text);
        const call = calls.shift(), stdout = text.includes("zeros-wake-") ? wake : "";
        if (!call) return { exitCode: 0, stdout, timedOut: false };
        if ("lost" in call) { clock += call.lost; throw new Error("synthetic lost answer"); }
        clock += call.holds + call.works;
        return { exitCode: call.code ?? 0, stdout: `${stdout}${call.says === undefined ? `zeros-ran-${call.works}\n` : call.says ?? ""}`, timedOut: call.late === true };
      });
      await f.lifecycle.tick();
      return { f, sent, steps: steps.filter(([phase]) => phase === "runtime_install" || phase === "token_delivery") };
    }
    const woken = { boatSandboxId: "bx_test", stopGeneration: "7" }, on = { fastWake: true, portKeyVersion: 3 } as const, held = { holds: 3_000, works: 1_000 };
    const timed = (text: string) => text.includes("zeros-ran-");

    it.each([
      ["a wake with one command", ["starting", woken], on, [["token_delivery", 4_000, 3_000, undefined]]],
      ["a wake with two", ["starting", woken], {}, [["runtime_install", 4_000, 3_000, undefined], ["token_delivery", 0, undefined, undefined]]],
      ["a new workspace", ["creating", {}], {}, [["runtime_install", 4_000, 3_000, undefined], ["token_delivery", 0, undefined, undefined]]],
    ] as const)("in %s", async (_name, row, options, expected) => {
      const { steps, sent } = await start(row as never, [held], options);
      expect(steps).toEqual(expected);
      expect(timed(sent[0]!)).toBe(true); expect(sent.slice(1).some(timed)).toBe(false);
    });

    it("counts the waiting of both tries after a lost answer, and the time of the last one", async () => {
      // Lost after two seconds, two seconds of pause, then held for three and at work for one.
      expect((await start(["starting", woken], [{ lost: 2_000 }, held])).steps[0]).toEqual(["runtime_install", 8_000, 7_000, undefined]);
      expect((await start(["starting", woken], [{ lost: 2_000 }, held], on)).steps).toEqual([["token_delivery", 8_000, 7_000, undefined]]);
    });

    it("counts a step without any answer as waiting", async () => {
      const lost = Array.from({ length: 20 }, () => ({ lost: 5_000 }));
      for (const [options, phase] of [[{}, "runtime_install"], [on, "token_delivery"]] as const) {
        const [step, ...others] = (await start(["starting", woken], [...lost], options)).steps;
        expect(others).toEqual([]);
        expect(step![0]).toBe(phase); expect(step![1]).toBeGreaterThanOrEqual(30_000); expect(step![2]).toBe(step![1]); expect(step![3]).toEqual(expect.any(String));
      }
    });

    it.each([[{}, ["runtime_install", "runtime_install"]], [on, ["token_delivery", "runtime_install"]]] as const)("keeps the reason of a start whose tries fail with one and the same error (%j)", async (options, phases) => {
      for (const frozen of [false, true]) {
        const error = Object.assign(new Error("synthetic refusal"), { code: "machine_refused" });
        if (frozen) Object.freeze(error);
        let clock = NOW, held = 1_000;
        const steps: unknown[][] = [], starts = { begin: vi.fn(), kind: vi.fn(), runtime: vi.fn(), phase: vi.fn(),
          step: (_workspace: unknown, name: string, ms: number, failure?: string, _detail?: unknown, waited?: number) => { steps.push([name, ms, waited, failure]); } };
        const row = workspace("starting", woken);
        const f = setup([row], { ...options, now: () => clock, sleep: async ms => { clock += ms; }, starts: starts as never });
        vi.mocked(f.compute.exec).mockImplementation(async () => { clock += held; throw error; });
        await f.lifecycle.tick();
        expect(f.store.defer).toHaveBeenLastCalledWith(WS, "starting", expect.any(Number), { failure: true });
        // The last try waits longer, so its number is another one.
        held = 40_000; row.attempts = 8;
        await f.lifecycle.tick();
        const seen = steps.filter(([name]) => name === "runtime_install" || name === "token_delivery");
        expect(seen.map(([name, , , failure]) => [name, failure])).toEqual(phases.map(phase => [phase, "machine_refused"]));
        expect(seen[0]![1]).not.toBe(seen[1]![1]);
        expect(seen.map(([, , waited]) => waited)).toEqual(frozen ? [undefined, undefined] : seen.map(([, ms]) => ms));
        expect(f.store.transition).toHaveBeenLastCalledWith(WS, ["starting"], "failed", { errorCode: "machine_refused" });
      }
    });

    it("keeps the number of a command that failed on the machine", async () => {
      expect((await start(["starting", woken], [{ ...held, code: 1 }])).steps).toEqual([["runtime_install", 4_000, 3_000, "worker_runtime_install_failed"]]);
      expect((await start(["starting", woken], [{ ...held, code: 1 }, { holds: 200, works: 800 }], on)).steps.slice(0, 2))
        .toEqual([["runtime_install", 4_000, 3_000, undefined], ["runtime_install", 1_000, 200, undefined]]);
    });

    it("measures the look for the runtime and the installation after it", async () => {
      expect((await start(["starting", woken], [held, { holds: 200, works: 6_000 }], on, "zeros-wake-install\n")).steps)
        .toEqual([["runtime_install", 4_000, 3_000, undefined], ["runtime_install", 6_200, 200, undefined], ["token_delivery", 0, undefined, undefined]]);
    });

    it.each([["no number", { ...held, says: null }], ["a negative number", { ...held, says: "zeros-ran--5\n" }], ["a number longer than the call", { ...held, says: "zeros-ran-4001\n" }]])(
      "writes nothing with %s", async (_name, call) => {
        expect((await start(["starting", woken], [call])).steps[0]).toEqual(["runtime_install", 4_000, undefined, undefined]);
        expect((await start(["starting", woken], [call], on)).steps).toEqual([["token_delivery", 4_000, undefined, undefined]]);
      });
    it("measures nothing behind a command that went before it", async () => {
      const row = ["starting", { ...woken, archiveScrub: "backup", checkpoint: SAVED }] as Parameters<typeof workspace>;
      const { steps, sent } = await start(row, [{ ...held, says: "zeros-environment-restored\n" }, { holds: 200, works: 800 }], { checkpoints: checkpointsFake() });
      expect(sent[0]).toContain("zeros-environment-restored"); expect(sent.some(timed)).toBe(false);
      expect(steps[0]).toEqual(["runtime_install", 1_000, undefined, undefined]);
    });
    it("writes nothing when the command ran out of time", async () => {
      expect((await start(["starting", woken], [{ ...held, late: true }])).steps).toEqual([["runtime_install", 4_000, undefined, "worker_runtime_install_failed"]]);
      expect((await start(["starting", woken], [{ ...held, late: true }, held], on)).steps.slice(0, 2))
        .toEqual([["runtime_install", 4_000, undefined, undefined], ["runtime_install", 4_000, 3_000, undefined]]);
    });
  });

  describe("a wake's one command", () => {
    const PIN = "b".repeat(64), PREVIOUS = "c".repeat(64);
    const on = { fastWake: true, portKeyVersion: 3 } as const;
    const kind = (text: string) => text.includes("zeros-wake-") ? "one command" : text.includes("restart zeros-worker.service") ? "sign-in"
      : text.includes("worker-auth.json") ? "install" : text.includes("zeros-submodules-held") ? "submodules" : "other";
    const kinds = (f: ReturnType<typeof setup>) => vi.mocked(f.compute.exec).mock.calls.map(([, text]) => kind(text));
    /** A machine that answers the one command with `answer`. */
    const answering = (f: ReturnType<typeof setup>, answer: Partial<{ exitCode: number; stdout: string; timedOut: boolean }> = {}) =>
      vi.mocked(f.compute.exec).mockImplementation(async (_id, text) => ({ exitCode: 0, timedOut: false, stdout: "",
        ...(kind(text) === "one command" ? { stdout: "zeros-wake-started-pin\n", ...answer } : {}) }));
    const woken = { boatSandboxId: "bx_test", stopGeneration: "7" };

    it("checks the right to start, then makes the sign-in, then sends it, and leaves the address alone", async () => {
      const order: string[] = [], note = <T>(name: string, value: T) => async () => { order.push(name); return value; };
      const f = setup([workspace("starting", woken)], { ...on, previousRuntimeSha256: PREVIOUS, commandWaits: note("command waits", false),
        authorizeWorkspace: note("authorize", undefined), assertExecution: note("assert", undefined) });
      vi.mocked(f.compute.resume).mockImplementation(note("resume", undefined));
      vi.mocked(f.store.rotateWorkerToken).mockImplementation(note("sign-in", token) as never);
      vi.mocked(f.compute.exec).mockImplementation(async (_id, text) => { order.push(kind(text)); return { exitCode: 0, stdout: "zeros-wake-started-pin\n", timedOut: false }; });
      await f.lifecycle.tick();
      // The first right check belongs to the step itself, before the machine is touched.
      expect(order).toEqual(["authorize", "resume", "command waits", "authorize", "sign-in", "assert", "one command", "assert"]);
      expect(f.store.rotateWorkerToken).toHaveBeenCalledExactlyOnceWith(WS, { state: "starting", sandboxId: "bx_test", stopGeneration: "7", first: { portKeyVersion: 3 } });
      expect(f.compute.exec).toHaveBeenCalledExactlyOnceWith("bx_test", timedCommand(wakeWorkerCommand({ token, number: "14", sha256: PIN, publicKeys, watchdog: false,
        bootEnv: { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: WS },
        kept: { sha256: PREVIOUS, bootEnv: { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: WS } } }), true), 120);
      expect(f.compute.hostPort).not.toHaveBeenCalled();
      expect(f.store.setWorkerRoute).not.toHaveBeenCalled();
      expect(f.store.defer).toHaveBeenLastCalledWith(WS, "starting", 30_000);
    });

    it("stages the release after a start of the one before, and records which one runs", async () => {
      const timing = vi.fn(), f = setup([workspace("starting", woken)], { ...on, previousRuntimeSha256: PREVIOUS, timing });
      answering(f, { stdout: "zeros-wake-started-kept\n" });
      await f.lifecycle.tick();
      expect(kinds(f)).toEqual(["one command"]);
      await vi.waitFor(() => expect(f.compute.execLong).toHaveBeenCalledWith("bx_test", expect.stringContaining(`/opt/zeros/runtime/${PIN}`), 300));
      expect(timing.mock.calls.map(([record]) => record)).toContainEqual(expect.objectContaining({ phase: "token_delivery", runtimeKept: true }));
      expect(timing.mock.calls.map(([record]) => record.phase)).not.toContain("runtime_install");
    });

    it.each([
      ["the runtime is not in place", { stdout: "zeros-wake-install\n" }],
      ["a later sign-in is there", { stdout: "zeros-wake-late\n" }],
      ["the command fails", { exitCode: 1, stdout: "zeros-wake-started-pin\n" }],
      ["the command runs out of time", { exitCode: -1, stdout: "zeros-wake-started-pin\n", timedOut: true }],
    ])("takes the two commands in the same step when %s, with a new check and a new sign-in", async (_name, answer) => {
      const authorizeWorkspace = vi.fn(async () => {}), timing = vi.fn();
      const f = setup([workspace("starting", woken)], { ...on, authorizeWorkspace, timing });
      answering(f, answer);
      await f.lifecycle.tick();
      expect(kinds(f)).toEqual(["one command", "install", "sign-in"]);
      // The step's own check, then one right before each sign-in.
      expect(authorizeWorkspace).toHaveBeenCalledTimes(3);
      const [step, one, two] = authorizeWorkspace.mock.invocationCallOrder, [first, second] = vi.mocked(f.store.rotateWorkerToken).mock.invocationCallOrder;
      expect([step, one, first, two, second]).toEqual([step, one, first, two, second].sort((a, b) => a! - b!));
      expect(vi.mocked(f.store.rotateWorkerToken).mock.calls.map(([, delivery]) => "first" in delivery!)).toEqual([true, false]);
      expect(f.compute.hostPort).toHaveBeenCalledOnce();
      const [, , signIn] = vi.mocked(f.compute.exec).mock.calls;
      // Always the higher number, so the first command can never follow it.
      expect(signIn![1]).toContain("printf '%s\\n' 15 >");
      // Only the sign-in that was delivered counts as one.
      expect(timing.mock.calls.map(([record]) => record.phase)).toEqual(["source_authorize", "boat_resume", "runtime_install", "runtime_install", "protected_route", "token_delivery", "total"]);
    });

    it("leaves a step whose answers were all lost to the next one, which takes the two commands", async () => {
      const f = setup([workspace("starting", woken)], on);
      vi.mocked(f.compute.exec).mockRejectedValue(new Error("the answer got lost"));
      await f.lifecycle.tick();
      expect(kinds(f)).toEqual(Array(6).fill("one command"));
      expect(new Set(vi.mocked(f.compute.exec).mock.calls.map(([, text]) => text)).size).toBe(1);
      expect(f.store.rotateWorkerToken).toHaveBeenCalledOnce();
      expect(f.store.defer).toHaveBeenLastCalledWith(WS, "starting", 10_000, { failure: true });
      const next = setup([workspace("starting", { ...woken, attempts: 2 })], on);
      await next.lifecycle.tick();
      expect(kinds(next)).toEqual(["install", "sign-in"]);
    });

    it("takes the two commands when this start has a sign-in already, or its machine no address", async () => {
      const f = setup([workspace("starting", woken)], on);
      vi.mocked(f.store.rotateWorkerToken).mockResolvedValueOnce(null);
      await f.lifecycle.tick();
      expect(kinds(f)).toEqual(["install", "sign-in"]);
      expect(f.compute.hostPort).toHaveBeenCalledOnce();
    });

    it.each([
      ["the switch is off", { portKeyVersion: 3 }, {}],
      ["no key for addresses is set", { fastWake: true }, {}],
      ["an archive removed its environment files", { ...on, checkpoints: true }, { archiveScrub: "backup", checkpoint: SAVED }],
      ["an archive found nothing to remove", on, { archiveScrub: "clean" }],
      ["parts of a submodule are held back", { ...on, checkouts: true }, { submodulesUnrestored: [{ position: 0, path: "lib", held: [], reason: "checkout_failed" }] }],
      ["a restore is under way", { ...on, checkpoints: true }, { restorePending: true, restoreAttempt: PENDING, restoreCreate: RECORDED, checkpoint: SAVED }],
      ["it moves to another way of working", on, { executionTransitionId: "77777777-7777-4777-8777-777777777777" }],
      ["a recovery owns the start", on, { recoveryAttemptId: "88888888-8888-4888-8888-888888888888" }],
      ["a small save still has to come back", on, { smallRestoreDue: true }],
      ["an earlier try of this start failed", on, { attempts: 2 }],
    ] as [string, Record<string, unknown>, Record<string, unknown>][])("keeps the two commands and the question for the address when %s", async (_name, options, extra) => {
      const f = setup([workspace("starting", { ...woken, ...extra } as never)], { ...options, ...(options.checkpoints ? { checkpoints: checkpointsFake() } : {}),
        ...(options.checkouts ? { checkouts: async () => ({ repositories: [], submodules: [] }) } : {}) } as never);
      vmCommands(f);
      await f.lifecycle.tick();
      expect(kinds(f)).not.toContain("one command");
      expect(kinds(f)).toEqual(expect.arrayContaining(["install", "sign-in"]));
      expect(f.compute.hostPort).toHaveBeenCalled();
      expect(vi.mocked(f.store.rotateWorkerToken).mock.calls.every(([, delivery]) => !("first" in delivery!))).toBe(true);
    });

    it("keeps today's commands for a new workspace, and for one whose machine is gone", async () => {
      const created = setup([workspace("creating")], on);
      await created.lifecycle.tick();
      expect(kinds(created)).not.toContain("one command");
      const lost = setup([workspace("starting", { ...woken, checkpoint: SAVED })], { ...on, checkpoints: checkpointsFake() });
      vi.mocked(lost.compute.resume).mockRejectedValue(new BoatSnapshotExpiredError());
      vi.mocked(lost.compute.inspect).mockResolvedValue({ name: null, state: "archived", snapshotAvailable: false });
      vmCommands(lost);
      await lost.lifecycle.tick();
      expect(lost.store.beginRestore).toHaveBeenCalledOnce();
      expect(kinds(lost)).not.toContain("one command");
      expect(kinds(lost)).toEqual(expect.arrayContaining(["install", "sign-in"]));
    });

    it("keeps the two commands for a new machine without a backup, whatever the store answers", async () => {
      const f = setup([workspace("starting", woken)], { ...on, retention: true, checkpoints: checkpointsFake(), prepareRepository: async () => {} } as never);
      Object.assign(f.store, { pinRestoreImage: vi.fn(async () => ({ from: "bx_image", prune: [], checkout: false })), workspaceBranches: vi.fn(async () => []), replaceLostSandbox: vi.fn(async () => true) });
      vi.mocked(f.compute.resume).mockRejectedValue(new BoatSnapshotExpiredError());
      vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "archived", snapshotAvailable: false });
      vmCommands(f);
      await f.lifecycle.tick();
      expect((f.store as unknown as { replaceLostSandbox: ReturnType<typeof vi.fn> }).replaceLostSandbox).toHaveBeenCalledOnce();
      expect(kinds(f)).not.toContain("one command");
      expect(kinds(f)).toEqual(expect.arrayContaining(["install", "sign-in"]));
    });

    it("has the watchdog switched on behind the start where it is used", async () => {
      const f = setup([workspace("starting", woken)], { ...on, workerWatchdog: true });
      answering(f);
      await f.lifecycle.tick();
      expect(f.compute.exec).toHaveBeenCalledExactlyOnceWith("bx_test", timedCommand(wakeWorkerCommand({ token, number: "14", sha256: PIN, publicKeys, watchdog: true,
        bootEnv: { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: WS } }), true), 120);
    });

    it("reads an answer whose lines end as a terminal's do", async () => {
      const f = setup([workspace("starting", woken)], on);
      answering(f, { stdout: "zeros-services-unfinished\r\nzeros-wake-started-pin\r\n" });
      await f.lifecycle.tick();
      expect(kinds(f)).toEqual(["one command"]);
    });

    it("asks the provider two things in a plain wake, and four without the switch, beside the label", async () => {
      const wake = async (options: Parameters<typeof setup>[1]) => {
        const asked: string[] = [], f = setup([workspace("starting", woken)], options);
        const request = async (path: string, init: { method?: string; body?: { command?: string } } = {}) => {
          asked.push(`${init.method} ${path.replace("/sandboxes/bx_test", "") || "/"}`);
          if (path.endsWith("/commands")) return { exitCode: 0, stdout: init.body!.command!.includes("zeros-wake-") ? "zeros-wake-started-pin\n" : "" };
          if (path.endsWith("/host")) return { url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true };
          return { sandbox: { id: "bx_test", labels: { "zeros-kind": "workspace" } } };
        };
        const boat = new BoatCloudV2Compute({ request } as never, undefined, undefined, { channel: "alpha" });
        const lifecycle = new CloudV2Lifecycle({ ...(f.lifecycle as unknown as { deps: CloudV2LifecycleDeps }).deps, compute: boat });
        await lifecycle.tick();
        expect(f.store.defer).toHaveBeenLastCalledWith(WS, "starting", 30_000);
        return asked.sort();
      };
      const label = "GET /";
      expect(await wake({})).toEqual([label, "POST /commands", "POST /commands", "POST /host", "POST /resume"]);
      expect(await wake(on)).toEqual([label, "POST /commands", "POST /resume"]);
    });
  });

  it("never lets a timing observer prevent a workspace from starting", async () => {
    const f = setup([workspace("creating")], { timing: () => { throw new Error("diagnostic sink unavailable"); } });
    await f.lifecycle.tick();
    expect(f.store.defer).toHaveBeenLastCalledWith(expect.any(String), "creating", 30_000);
  });

  it("admits a create while an earlier stop is waiting for its worker", async () => {
    const stopping = workspace("stopping", { boatSandboxId: "bx_stop1" });
    const creating = workspace("creating", { id: "7f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11" });
    const f = setup([stopping, creating]);
    let release!: (value: boolean) => void;
    vi.mocked(f.stopWorker).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const tick = f.lifecycle.tick();
    try {
      await vi.waitFor(() => expect(f.compute.create).toHaveBeenCalledTimes(1));
      expect(f.compute.stop).not.toHaveBeenCalled();
    } finally { release(true); await tick; }
  });

  it("fills free slots on later polls without reclaiming a step whose database lease expired", async () => {
    const stopping = workspace("stopping", { boatSandboxId: "bx_stop1" });
    const creating = workspace("creating", { id: "7f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11" });
    const claimed = [stopping], f = setup(claimed);
    let release!: (value: boolean) => void;
    vi.mocked(f.stopWorker).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = f.lifecycle.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    claimed.push(creating);
    const second = f.lifecycle.tick();
    try {
      await vi.waitFor(() => expect(f.compute.create).toHaveBeenCalledTimes(1));
      expect(f.store.claimPending).toHaveBeenCalledWith(3, 120_000, [stopping.id], ["creating", "starting", "deleting"]);
      expect(f.store.claimPending).toHaveBeenLastCalledWith(1, 120_000, [stopping.id, creating.id], ["stopping"]);
      expect(f.stopWorker).toHaveBeenCalledTimes(1);
    } finally { release(true); await Promise.all([first, second]); }
  });

  it("keeps creates and wakes moving while two stops save their checkpoints", async () => {
    const stops = Array.from({ length: 3 }, (_, i) => workspace("stopping", { id: `stopping-${i}`, boatSandboxId: `bx_stop${i}` }));
    const claimed: (CloudV2LifecycleWorkspace & { attempts: number })[] = [...stops, workspace("creating", { id: "creating-0" })];
    const f = setup(claimed);
    let release!: (value: boolean) => void;
    const blocked = new Promise<boolean>(resolve => { release = resolve; });
    vi.mocked(f.stopWorker).mockImplementation(() => blocked);
    const first = f.lifecycle.tick();
    let later: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(f.stopWorker).toHaveBeenCalledTimes(2));
      expect(f.compute.create).toHaveBeenCalledTimes(1);
      claimed.push(workspace("starting", { id: "starting-0", boatSandboxId: "bx_wake1" }));
      later = f.lifecycle.tick();
      await vi.waitFor(() => expect(f.compute.resume).toHaveBeenCalledWith("bx_wake1"));
      // The third stop waits for a stopping slot, however many slots are free.
      expect(f.stopWorker).toHaveBeenCalledTimes(2);
    } finally { release(true); await Promise.all([first, later]); }
    // Once the first two stops have finished, the third gets a slot.
    claimed.splice(0, 2);
    await f.lifecycle.tick();
    expect(f.stopWorker).toHaveBeenCalledTimes(3);
    expect(f.stopWorker).toHaveBeenLastCalledWith(expect.objectContaining({ id: "stopping-2" }));
  });

  it("bounds concurrent steps at four and serializes overlapping claims", async () => {
    const claimed = Array.from({ length: 5 }, (_, i) => workspace("deleting", { id: `workspace-${i}`, boatSandboxId: `bx_del${i}` }));
    const f = setup(claimed);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.compute.delete).mockImplementation(() => blocked);
    const first = f.lifecycle.tick(), overlapping = f.lifecycle.tick();
    let later: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(f.compute.delete).toHaveBeenCalledTimes(4));
      later = f.lifecycle.tick();
      // The scan still runs, but no slots are available for another claim.
      await vi.waitFor(() => expect(f.store.idleSince).toHaveBeenCalledTimes(2));
      expect(f.store.claimPending).toHaveBeenCalledTimes(1);
      expect(f.store.claimPending).toHaveBeenCalledWith(4, 120_000, [], ["creating", "starting", "deleting"]);
    } finally { release(); await Promise.all([first, overlapping, later]); }
  });

  it("sweeps once a minute while idle and at once when a lifecycle notification wakes it", async () => {
    vi.useFakeTimers();
    const f = setup([]);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.idleSince).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(f.store.idleSince).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.store.idleSince).toHaveBeenCalledTimes(2);
      f.lifecycle.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.store.idleSince).toHaveBeenCalledTimes(3);
    } finally { await stop(); vi.useRealTimers(); }
  });

  it("treats a quick Computer build check as idle but keeps the fast cadence while a build runs", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const running = new Promise<void>(resolve => { release = resolve; });
    let checks = 0;
    const builds = { tick: vi.fn(() => ++checks === 3 ? running : new Promise<void>(resolve => setTimeout(resolve, 50))), close: vi.fn() };
    const f = setup([], { builds });
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(builds.tick).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(58_000);
      expect(builds.tick).toHaveBeenCalledTimes(1);
      // The idle minute starts once the 50 ms check has settled.
      await vi.advanceTimersByTimeAsync(2_100);
      expect(builds.tick).toHaveBeenCalledTimes(2);
      f.lifecycle.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(builds.tick).toHaveBeenCalledTimes(3);
      // The sweep that starts the build waits its one-second settle, then 2 s each.
      await vi.advanceTimersByTimeAsync(5_100);
      expect(f.store.idleSince).toHaveBeenCalledTimes(5);
      release();
    } finally { release(); await stop(); vi.useRealTimers(); }
  });

  it("sweeps when a deferred step falls due rather than a minute later", async () => {
    vi.useFakeTimers();
    const f = setup([]);
    vi.mocked(f.store.nextLifecycleDue).mockResolvedValue(30_000);
    const stop = f.lifecycle.start();
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.store.idleSince).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(f.store.idleSince).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.store.idleSince).toHaveBeenCalledTimes(2);
    } finally { await stop(); vi.useRealTimers(); }
  });

  it("sweeps a waiting step's deadline rather than an interval, and drains it on shutdown", async () => {
    vi.useFakeTimers();
    const claimed = [workspace("stopping", { boatSandboxId: "bx_stop1" })];
    const f = setup(claimed);
    vi.mocked(f.store.nextLifecycleDue).mockResolvedValue(5_000);
    let release!: (value: boolean) => void;
    vi.mocked(f.stopWorker).mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const stop = f.lifecycle.start();
    let stopped: Promise<void> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(4_000);
      // One poll, claiming creates first and then a stop slot; the step in flight polls nothing.
      expect(f.store.claimPending).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_000);
      // A deadline (another row's retry) sweeps on time.
      expect(f.store.claimPending).toHaveBeenCalledTimes(4);
      expect(f.stopWorker).toHaveBeenCalledTimes(1);
      let drained = false;
      stopped = stop().then(() => { drained = true; });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(drained).toBe(false);
      expect(f.store.claimPending).toHaveBeenCalledTimes(4);
      release(true);
      await stopped;
      expect(f.compute.stop).toHaveBeenCalledTimes(1);
    } finally { release?.(true); await (stopped ?? stop()); vi.useRealTimers(); }
  });

  it("retires Computer admission before waiting for an admitted build during shutdown", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const builds = { tick: vi.fn(() => held), close: vi.fn() };
    const f = setup([], { builds });
    const stop = f.lifecycle.start();
    let stopped: Promise<void> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(builds.tick).toHaveBeenCalledOnce();
      let drained = false;
      stopped = stop().then(() => { drained = true; });
      expect(builds.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(drained).toBe(false);
      expect(builds.tick).toHaveBeenCalledOnce();
      release(); await stopped;
      expect(drained).toBe(true);
    } finally { release(); await (stopped ?? stop()); vi.useRealTimers(); }
  });

  it("starts recovery only with the lifecycle loop and drains it on shutdown", async () => {
    const drained = vi.fn(async () => {}), recovery = { start: vi.fn(() => drained) };
    const f = setup([], { recovery });
    expect(recovery.start).not.toHaveBeenCalled();
    const stop = f.lifecycle.start();
    expect(recovery.start).toHaveBeenCalledOnce();
    await stop();
    expect(drained).toHaveBeenCalledOnce();
  });

  it("lets the pending-work-aware idle transition run without revoking the worker before its final flush", async () => {
    const idle = workspace("running"), stopIdle = vi.fn(async () => {});
    const f = setup([], { idle: [idle], stopIdle });
    await f.lifecycle.tick();
    // Product decision (2026-11-07, like Conductor): a running VM stops after
    // The sweep and the transactional recheck use the same idle cutoff.
    expect(stopIdle).toHaveBeenCalledWith(idle.id, new Date(NOW - 15 * 60_000));
    expect(CLOUD_V2_IDLE_STOP_MS).toBe(15 * 60_000);
    expect(f.store.revoke).not.toHaveBeenCalled();
    expect(f.store.transition).not.toHaveBeenCalled();
  });
  it("persists an encrypted protected route before delivering a boot token, on both create and wake", async () => {
    for (const state of ["creating", "starting"] as const) {
      const f = setup([workspace(state, { boatSandboxId: "bx_test" })]);
      await f.lifecycle.tick();
      expect(f.compute.hostPort).toHaveBeenCalledWith("bx_test", { port: 41783, localhost: true, title: "Zeros worker" });
      expect(f.store.setWorkerRoute).toHaveBeenCalledWith(expect.any(String), "bx_test", "https://fixture-41783.on.boat.dev", { encrypted: true });
      expect(vi.mocked(f.store.setWorkerRoute).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.store.rotateWorkerToken).mock.invocationCallOrder[0]!);
      expect(vi.mocked(f.compute.exec).mock.calls[0]![1]).toContain("worker-auth.json");
    }
  });

  it.each(["creating", "starting"] as const)("leaves a %s worker alone when hello already owns token delivery", async state => {
    const w = workspace(state, { boatSandboxId: "bx_test" }), f = setup([w]);
    vi.mocked(f.store.rotateWorkerToken).mockResolvedValueOnce(null);
    await f.lifecycle.tick();
    expect(f.store.rotateWorkerToken).toHaveBeenCalledWith(w.id, { state, sandboxId: "bx_test", stopGeneration: w.stopGeneration });
    expect(f.compute.exec).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.compute.exec).mock.calls[0]![1]).toContain("worker-auth.json");
    expect(f.store.defer).toHaveBeenLastCalledWith(w.id, state, 30_000);
    expect(f.store.transition).not.toHaveBeenCalled();
  });

  it("waits for the worker's final history acknowledgement before stopping Boat", async () => {
    const f = setup([workspace("stopping", { boatSandboxId: "bx_test" })]);
    let release!: (value: boolean) => void;
    vi.mocked(f.stopWorker).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const step = f.lifecycle.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(f.compute.stop).not.toHaveBeenCalled();
    release(true); await step;
    expect(f.compute.stop).toHaveBeenCalledWith("bx_test");
  });
  it.each(["creating", "starting"] as const)("asks for the worker route only once the %s VM has answered its runtime check", async state => {
    // A route asked for while a new machine is still starting can answer gateway errors until it is asked for again.
    const f = setup([workspace(state, { boatSandboxId: state === "starting" ? "bx_test" : null })]);
    let release!: () => void;
    vi.mocked(f.compute.exec).mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ exitCode: 0, stdout: "", timedOut: false });
    }));
    const step = f.lifecycle.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.compute.hostPort).not.toHaveBeenCalled();
    release(); await step;
    expect(f.compute.hostPort).toHaveBeenCalledOnce();
    expect(f.store.rotateWorkerToken).toHaveBeenCalledOnce();
  });

  it.each(["creating", "starting"] as const)("retries a %s route that Boat refuses while the VM is still booting", async state => {
    const f = setup([workspace(state, { boatSandboxId: state === "starting" ? "bx_test" : null })], { sleep: async () => {} });
    vi.mocked(f.compute.hostPort).mockRejectedValueOnce(new BoatBootPendingError({ httpStatus: 409 }));
    await f.lifecycle.tick();
    expect(f.compute.hostPort).toHaveBeenCalledTimes(2);
    expect(f.store.rotateWorkerToken).toHaveBeenCalledOnce();
    expect(f.store.defer).not.toHaveBeenCalledWith(expect.any(String), state, expect.any(Number), expect.objectContaining({ failure: true }));
  });

  it("logs the closed code of a refused route with Boat's HTTP status, never the token", async () => {
    // 2026-11-25: every wake failed at the route, logged only as provider_request_failed; the reply was a 200 the parser refused.
    const { CloudProviderError } = await import("./provider-error.js");
    for (const [error, line] of [
      [Object.assign(new Error("Invalid private worker route"), { code: "provider_route_invalid" }), "[cloud-v2] starting step failed (provider_route_invalid)"],
      [new CloudProviderError("provider_request_failed", "Boat API request did not succeed", false, { httpStatus: 409 }), "[cloud-v2] starting step failed (provider_request_failed status=409)"],
    ] as const) {
      const f = setup([workspace("starting", { boatSandboxId: "bx_test" })], { logs: true });
      vi.mocked(f.compute.hostPort).mockRejectedValueOnce(error);
      await f.lifecycle.tick();
      expect(f.logs.warn).toEqual([line]);
      expect(f.store.defer).toHaveBeenCalledWith(WS, "starting", expect.any(Number), { failure: true });
    }
  });

  it("removes the other recipe checkouts a kept image starts with before the worker can be reached", async () => {
    // The worker is reachable only once token delivery starts it. Its route
    // may exist earlier: nothing listens on it until then.
    const f = setup([workspace("creating")], { prune: ["Example/Docs"] });
    await f.lifecycle.tick();
    const execs = vi.mocked(f.compute.exec).mock;
    const prune = execs.calls.findIndex(([, command]) => command.includes("/home/user/Example/Docs") && command.includes("rmdir --"));
    expect(prune).toBeGreaterThan(-1);
    expect(execs.calls[prune]![1]).not.toContain("/home/user/o/r");
    const delivery = execs.calls.findIndex(([, command]) => command.includes("worker-token"));
    expect(delivery).toBeGreaterThan(prune);
    expect(execs.invocationCallOrder[prune]).toBeLessThan(vi.mocked(f.store.rotateWorkerToken).mock.invocationCallOrder[0]!);
    expect(f.compute.create).toHaveBeenCalledWith(expect.objectContaining({ from: "cv2-alpha-org-1" }));
  });

  // A create's VM restores its disk lazily from the Cloud Computer snapshot,
  // and the restore gives every file a new inode. On fresh VMs with
  // Withso/zeros the first pack read took ~3 s and `git switch` 3.3–3.7 s,
  // versus 0.55 s once warm. Warming from the worker began too late.
  it("warms the checkout an image holds as soon as its VM is ready, before token delivery", async () => {
    const f = setup([workspace("creating")], { checkout: true });
    await f.lifecycle.tick();
    const calls = vi.mocked(f.compute.exec).mock.calls, order = vi.mocked(f.compute.exec).mock.invocationCallOrder;
    const runtime = calls.findIndex(([, command]) => command.includes("runtime-changed"));
    const warm = calls.findIndex(([, command]) => command.includes("ls-tree -r -z HEAD"));
    const token = calls.findIndex(([, command]) => command.includes("worker-token"));
    expect(warm).toBeGreaterThan(-1);
    expect(order[warm]!).toBeGreaterThan(order[runtime]!);
    expect(order[warm]!).toBeLessThan(order[token]!);
    expect(calls[warm]![1]).toContain("'/home/user/o/r'");
    for (const [name, options] of [["stock", { stock: true }], ["hydrated", {}]] as const) {
      const other = setup([workspace("creating")], options);
      await other.lifecycle.tick();
      expect(vi.mocked(other.compute.exec).mock.calls.some(([, command]) => command.includes("ls-tree")), name).toBe(false);
    }
    const woken = setup([workspace("starting", { boatSandboxId: "bx_abc1" })], { checkout: true });
    await woken.lifecycle.tick();
    expect(vi.mocked(woken.compute.exec).mock.calls.some(([, command]) => command.includes("ls-tree"))).toBe(false);
  });

  it("finishes a create and a concurrent wake while the checkout warm-up launch is hung", async () => {
    const waking = workspace("starting", { id: "7f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", boatSandboxId: "bx_wake1" });
    const f = setup([workspace("creating"), waking], { checkout: true });
    let release!: () => void, launchReturned = false, finished = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.compute.exec).mockImplementation(async (_id, command) => {
      if (command.includes("ls-tree")) { await held; launchReturned = true; }
      return { exitCode: 0, stdout: "", timedOut: false };
    });
    const tick = f.lifecycle.tick().then(() => { finished = true; });
    try {
      await vi.waitFor(() => expect(finished).toBe(true));
      expect(vmCommand(f, "ls-tree")).toBeDefined();
      expect(launchReturned).toBe(false);
      for (const sandbox of ["bx_new1", "bx_wake1"])
        expect(f.compute.exec).toHaveBeenCalledWith(sandbox, expect.stringContaining(CLOUD_V2_WORKER_TOKEN_PATH), expect.any(Number));
      expect(f.store.defer).toHaveBeenCalledWith(WS, "creating", expect.any(Number));
      expect(f.store.defer).toHaveBeenCalledWith(waking.id, "starting", expect.any(Number));
      expect(f.store.transition).not.toHaveBeenCalled();
    } finally { release(); await tick; }
  });

  it.each(["rejects", "fails", "times out"])("finishes a create when the checkout warm-up launch %s", async failure => {
    const f = setup([workspace("creating")], { checkout: true });
    vi.mocked(f.compute.exec).mockImplementation(async (_id, command) => {
      if (command.includes("ls-tree")) {
        if (failure === "rejects") throw new Error("warm-up launch unavailable");
        return { exitCode: 1, stdout: "", timedOut: failure === "times out" };
      }
      return { exitCode: 0, stdout: "", timedOut: false };
    });
    await f.lifecycle.tick();
    expect(vmCommand(f, "ls-tree")).toBeDefined();
    expect(vmCommand(f, CLOUD_V2_WORKER_TOKEN_PATH)).toBeDefined();
    expect(f.store.defer).toHaveBeenCalledWith(WS, "creating", expect.any(Number));
    expect(f.store.transition).not.toHaveBeenCalled();
  });

  it("warms read-only and detached, and never for an unusual checkout path", () => {
    const command = checkoutWarmupCommand("/home/user/Withso/.github")!;
    for (const part of ["GIT_OPTIONAL_LOCKS=0", "core.fsmonitor=false", "core.hooksPath=/dev/null", "--ignore-submodules",
      "core.checkStat=minimal", "core.trustctime=false", "setsid", "nohup", "timeout 60"]) expect(command, part).toContain(part);
    expect(command).toMatch(/echo started$/);
    for (const path of ["/etc/passwd", "/home/user/../root", "/home/user/o/..", "/home/user/a b/c", "/home/user/o", "/home/user/o/r/s"])
      expect(checkoutWarmupCommand(path), path).toBeNull();
  });

  it("hydrates only an image that lacks the workspace's checkout", async () => {
    // Hydration is a detached command plus GitHub token and binding reads,
    // seconds of work that a source-holding image makes pointless.
    for (const [options, hydrates] of [[{ checkout: true }, false], [{}, true], [{ stock: true }, true]] as const) {
      const prepareRepository = vi.fn(async () => {});
      const f = setup([workspace("creating")], { ...options, prepareRepository });
      await f.lifecycle.tick();
      expect(prepareRepository, JSON.stringify(options)).toHaveBeenCalledTimes(hydrates ? 1 : 0);
      expect(f.store.rotateWorkerToken, JSON.stringify(options)).toHaveBeenCalledOnce();
    }
  });

  it("starts a narrower source scope from Boat's stock image with git-lfs", async () => {
    const f = setup([workspace("creating")], { stock: true });
    await f.lifecycle.tick();
    expect(vi.mocked(f.compute.create).mock.calls[0]![0]).not.toHaveProperty("from");
    expect(vi.mocked(f.compute.exec).mock.calls.some(([, command]) => command.includes("git lfs install --system"))).toBe(true);
    expect(vi.mocked(f.compute.exec).mock.calls.some(([, command]) => command.includes("rmdir --"))).toBe(false);
  });

  it("stops a create whose prune failed before the worker gets a token", async () => {
    const f = setup([workspace("creating")], { prune: ["Example/Docs"] });
    vi.mocked(f.compute.exec).mockImplementation(async (_id: string, command: string) =>
      ({ exitCode: command.includes("rm -rf") ? 1 : 0, stdout: "", timedOut: false }));
    await f.lifecycle.tick();
    expect(f.store.rotateWorkerToken).not.toHaveBeenCalled();
    expect(vi.mocked(f.compute.exec).mock.calls.some(([, command]) => command.includes("worker-token"))).toBe(false);
  });

  it("prunes a begun restore's recorded checkouts before applying its checkpoint", async () => {
    const checkpoints = checkpointsFake();
    const waking = workspace("starting", { boatSandboxId: "bx_expired", checkpoint: SAVED });
    const f = setup([waking], { checkpoints });
    vmCommands(f);
    vi.mocked(f.store.beginRestore).mockImplementationOnce(async (_id, _lost, request) =>
      ({ attempt: request.attempt, create: { from: "cv2-alpha-org-2", prune: ["Example/Docs"], name: request.name, env: request.env, requestedAt: new Date(NOW).toISOString() } }));
    vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "deleted" });
    vi.mocked(f.compute.resume).mockRejectedValueOnce(new BoatSnapshotExpiredError());
    await f.lifecycle.tick();
    const calls = vi.mocked(f.compute.exec).mock;
    const prune = calls.calls.findIndex(([, command]) => command.includes("/home/user/Example/Docs") && command.includes("rmdir --"));
    const restore = calls.calls.findIndex(([, command]) => command.includes("zeros-checkpoint-restored"));
    expect(prune).toBeGreaterThan(-1);
    expect(calls.invocationCallOrder[prune]).toBeLessThan(calls.invocationCallOrder[restore]!);
    expect(f.store.workspaceImage).not.toHaveBeenCalled();
  });

  it("finishes a wake when updating labels fails and the first command waits for Boat", async () => {
    const f = setup([workspace("starting", { boatSandboxId: "bx_source12" })]);
    f.compute.label = vi.fn().mockRejectedValueOnce(new Error("busy"));
    const first = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000,
      fetch: async () => Response.json({ ok: false, code: "sandbox_securing" }, { status: 409 }) }));
    vi.mocked(f.compute.exec).mockImplementationOnce((id, command, timeout) => first.exec(id, command, timeout));
    await f.lifecycle.tick();
    expect(f.compute.label).toHaveBeenCalledExactlyOnceWith("bx_source12", { kind: "workspace", workspaceId: WS, organizationId: "org" });
    expect(f.store.rotateWorkerToken).toHaveBeenCalledOnce();
    expect(f.store.transition).not.toHaveBeenCalled();
  });

  it("creates the VM from the org snapshot with the workspace id as idempotency key, then delivers the token", async () => {
    const { lifecycle, compute, store } = setup([workspace("creating")]);
    await lifecycle.tick();
    expect(compute.create).toHaveBeenCalledWith({
      kind: "workspace", workspaceId: WS, organizationId: "org", requestedAt: workspace("creating").createdAt,
      key: "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", from: "cv2-alpha-org-1", name: "zeros-alpha-6f2b7c1e", // gitleaks:allow
      env: { CLOUD_V2_API_URL: "https://api.example.test", ZEROS_WORKSPACE_ID: "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11" },
    });
    expect(JSON.stringify(vi.mocked(compute.create).mock.calls)).not.toContain(token);
    expect(vi.mocked(compute.exec).mock.calls[0]![0]).toBe("bx_new1");
    // The runtime the control plane names is installed before the worker starts.
    expect(vi.mocked(compute.exec).mock.calls[0]![1]).toContain(runtime);
    expect(vi.mocked(compute.exec).mock.calls[1]![1]).toContain(Buffer.from(token).toString("base64"));
    expect(store.defer).toHaveBeenLastCalledWith(expect.any(String), "creating", 30_000);
  });

  it("fails creation without a Cloud Computer and after the boot deadline", async () => {
    const none = setup([workspace("creating")], { snapshot: null });
    await none.lifecycle.tick();
    expect(none.store.transition).toHaveBeenCalledWith(expect.any(String), ["creating"], "failed", { errorCode: "cloud_computer_build_required" });
    expect(none.compute.create).not.toHaveBeenCalled();
    const late = setup([workspace("creating", { boatSandboxId: "bx_old1", createdAt: new Date(NOW - 11 * 60_000).toISOString() })]);
    await late.lifecycle.tick();
    expect(late.store.transition).toHaveBeenCalledWith(expect.any(String), ["creating"], "failed", { errorCode: "worker_boot_timeout" });
  });

  it("retries a provider failure with backoff and gives up after the last attempt", async () => {
    const failing = setup([workspace("stopping", { boatSandboxId: "bx_abc1", attempts: 2 })]);
    vi.mocked(failing.compute.stop).mockRejectedValueOnce(Object.assign(new Error("boom"), { code: "provider_request_failed" }));
    await failing.lifecycle.tick();
    expect(failing.store.defer).toHaveBeenCalledWith(expect.any(String), "stopping", 20_000, { failure: true, stopGeneration: "2" });
    const last = setup([workspace("stopping", { boatSandboxId: "bx_abc1", attempts: 8 })]);
    vi.mocked(last.compute.stop).mockRejectedValueOnce(Object.assign(new Error("boom"), { code: "provider_budget_exhausted" }));
    await last.lifecycle.tick();
    expect(last.store.transition).toHaveBeenCalledWith(expect.any(String), ["stopping"], "failed", { errorCode: "provider_budget_exhausted", stopGeneration: "2" });
  });

  it("stops idle workspaces, revokes tokens on stop and drops history on delete", async () => {
    const idle = workspace("running");
    const { lifecycle, compute, store } = setup([
      workspace("stopping", { boatSandboxId: "bx_abc1" }),
      workspace("deleting", { id: "7f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", boatSandboxId: "bx_def1" }),
    ], { idle: [idle] });
    await lifecycle.tick();
    expect(vi.mocked(store.idleSince).mock.calls[0]![0].getTime()).toBe(NOW - CLOUD_V2_IDLE_STOP_MS);
    expect(store.transition).toHaveBeenCalledWith(idle.id, ["running"], "stopping");
    expect(compute.stop).toHaveBeenCalledWith("bx_abc1");
    // The stop's own completion drops the worker's credentials, in one transaction.
    expect(store.transition).toHaveBeenCalledWith(idle.id, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    expect(store.revoke).not.toHaveBeenCalledWith(idle.id, false);
    expect(compute.delete).toHaveBeenCalledWith("bx_def1");
    expect(store.revoke).toHaveBeenCalledWith("7f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", true);
  });

  it("creates one preview VM and wakes that same VM", async () => {
    const rows = [workspace("creating")];
    const owner = { kind: "preview" as const, id: "ab12cd34", slot: "zd-1", lease: "0123456789ab", commit: "a".repeat(40) };
    const f = setup(rows, { stock: true, sandboxName: ws => cloudV2SandboxName("development", "ws", ws.id, owner) });
    await f.lifecycle.tick();
    expect(f.compute.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key: WS, name: "zeros-dev-ab12cd34-0123456789ab-ws-6f2b7c1e",
    }));
    rows[0] = workspace("starting", { boatSandboxId: "bx_new1" });
    await f.lifecycle.tick();
    expect(f.compute.resume).toHaveBeenCalledExactlyOnceWith("bx_new1");
    expect(f.compute.create).toHaveBeenCalledOnce();
    expect(f.compute.fork).not.toHaveBeenCalled();
  });

  it("asks to resize the original disk only during a workspace wake, without waiting on accounting", async () => {
    const machineSizes = { resumeType: vi.fn(async () => "large" as const), confirm: vi.fn(() => new Promise<void>(() => {})) };
    const f = setup([workspace("starting", { boatSandboxId: "bx_abc1" })], { machineSizes });
    await f.lifecycle.tick();
    expect(machineSizes.resumeType).toHaveBeenCalledWith(WS, "org", "bx_abc1");
    expect(f.compute.resume).toHaveBeenCalledExactlyOnceWith("bx_abc1", undefined, "large");
    expect(f.compute.delete).not.toHaveBeenCalled();
    expect(f.compute.create).not.toHaveBeenCalled();
    expect(f.compute.fork).not.toHaveBeenCalled();
    expect(f.compute.exec).toHaveBeenCalledTimes(2);
    expect(machineSizes.confirm).toHaveBeenCalledOnce();
    const stopping = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })], { machineSizes });
    await stopping.lifecycle.tick();
    expect(stopping.compute.stop).toHaveBeenCalledOnce();
    expect(machineSizes.resumeType).toHaveBeenCalledOnce();
  });

  it("resumes a stopped VM and delivers a fresh credential on every retry", async () => {
    const fresh = setup([workspace("starting", { boatSandboxId: "bx_abc1", updatedAt: new Date(NOW - 5_000).toISOString() })]);
    await fresh.lifecycle.tick();
    expect(fresh.compute.resume).toHaveBeenCalledWith("bx_abc1");
    // Every wake installs verification keys and restarts with a rotated token.
    expect(fresh.compute.exec).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fresh.compute.exec).mock.calls[0]![1]).toContain(runtime);
    expect(fresh.store.defer).toHaveBeenLastCalledWith(expect.any(String), "starting", 30_000);
    // A first delivery that failed while the VM restored is retried, never dropped.
    const slow = setup([workspace("starting", { boatSandboxId: "bx_abc1", attempts: 3, updatedAt: new Date(NOW - 45_000).toISOString() })]);
    await slow.lifecycle.tick();
    expect(slow.compute.resume).toHaveBeenCalledWith("bx_abc1");
    expect(slow.compute.exec).toHaveBeenCalledTimes(2);
  });

  it.each(["exec", "hostPort"] as const)("backs off only on a pending %s and bounds the wait", async call => {
    const delays: number[] = [];
    const f = setup([workspace("creating")], { fastWake: true, sleep: async ms => { delays.push(ms); } });
    vi.mocked(f.compute[call]).mockRejectedValueOnce(new BoatBootPendingError()).mockRejectedValueOnce(new BoatBootPendingError());
    await f.lifecycle.tick();
    expect(delays).toEqual([200, 400]);
    expect(f.store.rotateWorkerToken).toHaveBeenCalledOnce();
    delays.length = 0;
    vi.mocked(f.compute[call]).mockRejectedValue(new BoatBootPendingError());
    await f.lifecycle.tick();
    expect(delays).toEqual([200, 400, 800, 1600, 2000, 2000, 2000, 1000]);
    expect(f.store.rotateWorkerToken).toHaveBeenCalledOnce();
  });

  it("lets Boat hold the first command without sleeping, and stops retrying a stopped machine", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const f = setup([workspace("creating")], { fastWake: true, sleep });
    const held = Promise.withResolvers<{ exitCode: number; stdout: string; timedOut: boolean }>();
    vi.mocked(f.compute.exec).mockReturnValueOnce(held.promise);
    const tick = f.lifecycle.tick();
    await vi.waitFor(() => expect(f.compute.exec).toHaveBeenCalledOnce());
    expect(sleep).not.toHaveBeenCalled();
    held.resolve({ exitCode: 0, stdout: "", timedOut: false });
    await tick;
    expect(sleep).not.toHaveBeenCalled();
  });

  it("asks a stopped machine once more, then leaves it to the next step", async () => {
    const delays: number[] = [];
    const sleep = async (ms: number) => { delays.push(ms); };
    const settling = setup([workspace("creating")], { fastWake: true, sleep });
    vi.mocked(settling.compute.exec).mockRejectedValueOnce(new BoatNotReadyError());
    await settling.lifecycle.tick();
    expect(delays).toEqual([2000]);
    expect(settling.store.rotateWorkerToken).toHaveBeenCalledOnce();
    delays.length = 0;
    const stopped = setup([workspace("creating")], { fastWake: true, sleep });
    vi.mocked(stopped.compute.exec).mockRejectedValue(new BoatNotReadyError());
    await stopped.lifecycle.tick();
    expect(stopped.compute.exec).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([2000]);
    expect(stopped.store.rotateWorkerToken).not.toHaveBeenCalled();
  });

  it.each([
    ["a machine whose commands are held for a minute", 60_000, () => new BoatBootPendingError()],
    ["a machine that is still starting, then fails otherwise", 0, (attempt: number) => attempt <= 4 ? new BoatBootPendingError() : new Error("unavailable")],
    ["held commands that then fail otherwise", 60_000, (attempt: number) => attempt <= 2 ? new BoatBootPendingError() : new Error("unavailable")],
  ] as const)("waits no longer than without the switch, and gives up no sooner, for %s", async (_name, heldMs, failure) => {
    const run = async (fastWake: boolean) => {
      let clock = NOW, tries = 0;
      const f = setup([workspace("creating")], { fastWake, now: () => clock, sleep: async ms => { clock += ms; } });
      vi.mocked(f.compute.exec).mockImplementation(async () => { clock += heldMs; throw failure(++tries); });
      await f.lifecycle.tick();
      expect(f.store.rotateWorkerToken).not.toHaveBeenCalled();
      return { tries, waited: clock - NOW };
    };
    const today = await run(false), fast = await run(true);
    expect(today).toEqual({ tries: 6, waited: 6 * heldMs + 10_000 });
    expect(fast.waited).toBeLessThanOrEqual(today.waited);
    expect(fast.tries).toBeGreaterThanOrEqual(today.tries);
    if (heldMs) expect(fast.tries).toBe(today.tries);
    else expect(fast.waited).toBe(today.waited);
  });

  it("keeps the existing delays when disabled or when the command error is unknown", async () => {
    for (const fastWake of [false, true]) {
      const delays: number[] = [];
      const f = setup([workspace("creating")], { fastWake, sleep: async ms => { delays.push(ms); } });
      vi.mocked(f.compute.exec).mockRejectedValue(fastWake ? new Error("unavailable") : new BoatBootPendingError());
      await f.lifecycle.tick();
      expect(delays).toEqual([2000, 2000, 2000, 2000, 2000]);
    }
  });

  it("retries a command while a resumed VM is still restoring", async () => {
    const restoring = setup([workspace("starting", { boatSandboxId: "bx_abc1", updatedAt: new Date(NOW - 5_000).toISOString() })]);
    vi.mocked(restoring.compute.exec).mockRejectedValueOnce(Object.assign(new Error("restoring"), { code: "provider_request_failed" }));
    await restoring.lifecycle.tick();
    expect(restoring.compute.exec).toHaveBeenCalledTimes(3);
    expect(restoring.store.defer).toHaveBeenLastCalledWith(expect.any(String), "starting", 30_000);
  });

  it("fails a wake that never reconnects, and a start without a VM at once", async () => {
    const late = setup([workspace("starting", { boatSandboxId: "bx_abc1", updatedAt: new Date(NOW - 11 * 60_000).toISOString() })]);
    await late.lifecycle.tick();
    expect(late.store.transition).toHaveBeenCalledWith(expect.any(String), ["starting"], "failed", { errorCode: "worker_boot_timeout" });
    expect(late.compute.resume).not.toHaveBeenCalled();
    const lost = setup([workspace("starting")]);
    await lost.lifecycle.tick();
    expect(lost.store.transition).toHaveBeenCalledWith(expect.any(String), ["starting"], "failed", { errorCode: "sandbox_missing" });
    expect(lost.store.defer).not.toHaveBeenCalled();
  });

  it("fails a wake or stop without a backup only after two matching reads", async () => {
    const missing = () => new CloudProviderError("provider_not_found", "Boat API request did not succeed", false, { httpStatus: 404 });
    for (const [state, call, error] of [["starting", "resume", missing()], ["stopping", "stop", missing()], ["starting", "resume", new BoatSnapshotExpiredError()]] as const) {
      const f = setup([workspace(state, { boatSandboxId: "bx_gone1", updatedAt: new Date(NOW - 5_000).toISOString() })]);
      vi.mocked(f.compute[call]).mockRejectedValueOnce(error);
      vi.mocked(f.compute.inspect).mockResolvedValue({ name: null, state: "deleted" });
      await f.lifecycle.tick();
      expect(f.store.transition).toHaveBeenCalledWith(expect.any(String), [state], "failed",
        { errorCode: "sandbox_missing", revoke: true, expectedSandboxId: "bx_gone1", stopGeneration: "2" });
      expect(f.store.revoke).not.toHaveBeenCalled();
      expect(f.store.defer).not.toHaveBeenCalled();
    }
    // Any other refusal keeps the bounded retry.
    const busy = setup([workspace("stopping", { boatSandboxId: "bx_abc1" })]);
    vi.mocked(busy.compute.stop).mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "Boat API request did not succeed", false, { httpStatus: 409 }));
    await busy.lifecycle.tick();
    expect(busy.store.transition).not.toHaveBeenCalled();
    expect(busy.store.defer).toHaveBeenCalledWith(expect.any(String), "stopping", 10_000, { failure: true, stopGeneration: "2" });
    // A stop that gives up fails only its own generation, never a newer stop.
    const last = setup([workspace("stopping", { boatSandboxId: "bx_abc1", attempts: 8 })]);
    vi.mocked(last.compute.stop).mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "Boat API request did not succeed", false, { httpStatus: 409 }));
    await last.lifecycle.tick();
    expect(last.store.transition).toHaveBeenCalledWith(expect.any(String), ["stopping"], "failed", { errorCode: "provider_request_failed", stopGeneration: "2" });
  });

  it("writes the token through base64 without ever putting it in shell syntax", () => {
    const command = deliverWorkerTokenCommand(token);
    expect(command).not.toContain(token);
    expect(command).toContain(Buffer.from(token).toString("base64"));
    expect(command).toContain(CLOUD_V2_WORKER_TOKEN_PATH);
    expect(() => deliverWorkerTokenCommand("zw2w_'; rm -rf / #")).toThrow();
  });

  it("writes the link scheme beside the other boot settings and refuses an unknown setting", () => {
    const command = deliverWorkerTokenCommand(token, { ZEROS_WORKSPACE_ID: "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", CLOUD_V2_LINK_SCHEME: "zeros-alpha" });
    expect(command).toContain(Buffer.from("ZEROS_WORKSPACE_ID=6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11\nCLOUD_V2_LINK_SCHEME=zeros-alpha\n").toString("base64"));
    expect(() => deliverWorkerTokenCommand(token, { ZEROS_WORKSPACE_URL: "zeros-alpha://cloud-workspace/a/b" })).toThrow("Invalid worker boot setting");
  });

  it("re-enables the worker that stop disabled before restarting it with the delivered token", () => {
    const command = deliverWorkerTokenCommand(token);
    expect(command).toMatch(/systemctl is-enabled --quiet zeros-worker\.service \|\| sudo -n systemctl enable zeros-worker\.service[^)]*\) && \(sudo -n systemctl reset-failed zeros-worker\.service[^)]*\) && \(sudo -n systemctl restart zeros-worker\.service/);
  });
});

describe("cloud v2 checkpoint reuse at stop", () => {
  const KEPT = { ...SAVED, reuse: REUSE };
  const UNCHANGED = `zeros-checkpoint-unchanged fingerprint=${REUSE.fingerprint}`;

  it.each([true, false])("includes base history during stop only for an assigned fixture (fixture=%s)", async fixture => {
    const stopping = workspace("stopping", { boatSandboxId: "bx_abc1" });
    const f = setup([stopping], { checkpoints: checkpointsFake(),
      fixtureImage: () => fixture ? { from: null, prune: [], checkout: false } : null });
    vmCommands(f);
    await f.lifecycle.tick();
    const [, command] = vmCommand(f, "zeros-checkpoint-saved")!;
    expect(/\nbase_commit=[^\n]*\nstep=sessions/.test(command)).toBe(fixture);
    expect(f.store.saveCheckpoint).toHaveBeenCalled();
  });

  it("keeps the last checkpoint when the VM finds nothing changed, without uploading or retiring anything", async () => {
    const checkpoints = checkpointsFake(), records: { phase: string; checkpoint?: string }[] = [];
    checkpoints.storage.size.mockImplementation(async (_id: string, object: string) => object === SAVED.object ? SAVED.bytes : null);
    const stopping = workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: KEPT });
    const f = setup([stopping], { checkpoints, timing: record => records.push(record) });
    vmCommands(f, { checkpoint: UNCHANGED });
    await f.lifecycle.tick();
    const [, command] = vmCommand(f, "zeros-checkpoint-saved")!;
    // The VM is asked to compare with exactly the stored checkpoint.
    expect(command).toContain(REUSE.fingerprint);
    expect(command).toContain(REUSE.base);
    expect(checkpoints.storage.size).toHaveBeenCalledWith(stopping.id, SAVED.object);
    expect(f.store.checkpointUnchanged).toHaveBeenCalledExactlyOnceWith(stopping.id, "bx_abc1", "2", SAVED.object);
    expect(f.store.saveCheckpoint).not.toHaveBeenCalled();
    expect(f.store.checkpointFailed).not.toHaveBeenCalled();
    // Only the unused new name is removed; the kept checkpoint stays.
    expect(checkpoints.storage.delete).not.toHaveBeenCalledWith(stopping.id, SAVED.object);
    expect(checkpoints.storage.delete).toHaveBeenCalledExactlyOnceWith(stopping.id, expect.stringMatching(/^cloud-v2\/checkpoints\//));
    expect(f.store.checkpointUploadDone).toHaveBeenCalledTimes(1);
    expect(f.store.checkpointUnchanged).toHaveBeenCalledBefore(vi.mocked(f.compute.stop));
    expect(f.store.transition).toHaveBeenCalledWith(stopping.id, ["stopping"], "stopped", { stopGeneration: "2", revoke: true });
    expect(records.find(record => record.phase === "checkpoint")).toMatchObject({ checkpoint: "unchanged" });
  });

  it.each([
    ["the stored object is gone", null],
    ["the stored object has another size", 1],
  ] as const)("saves in full when %s", async (_case, stored) => {
    const checkpoints = checkpointsFake();
    checkpoints.storage.size.mockImplementation(async (_id: string, object: string) => object === SAVED.object ? stored : 1234);
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: KEPT })], { checkpoints });
    vmCommands(f);
    await f.lifecycle.tick();
    expect(vmCommand(f, "zeros-checkpoint-saved")![1]).not.toContain(REUSE.fingerprint);
    expect(f.store.saveCheckpoint).toHaveBeenCalledTimes(1);
    expect(checkpoints.storage.delete).toHaveBeenCalledExactlyOnceWith(WS, SAVED.object);
  });

  it("never compares with a checkpoint recorded without a fingerprint", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints });
    vmCommands(f);
    await f.lifecycle.tick();
    expect(vmCommand(f, "zeros-checkpoint-saved")![1]).not.toContain("zeros-checkpoint-unchanged fingerprint=$fingerprint\"; exit 0");
    expect(checkpoints.storage.size).not.toHaveBeenCalledWith(WS, SAVED.object);
  });

  it.each([
    ["it was not asked to compare", SAVED, UNCHANGED],
    ["it names another fingerprint", KEPT, `zeros-checkpoint-unchanged fingerprint=${"0".repeat(64)}`],
  ] as const)("treats an unchanged answer as a failure when %s", async (_case, checkpoint, answer) => {
    const checkpoints = checkpointsFake();
    checkpoints.storage.size.mockResolvedValue(SAVED.bytes);
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint })], { checkpoints });
    vmCommands(f, { checkpoint: answer });
    await f.lifecycle.tick();
    expect(f.store.checkpointUnchanged).not.toHaveBeenCalled();
    expect(f.store.checkpointFailed).toHaveBeenCalledWith(WS, "bx_abc1", "2", "checkpoint_failed");
    expect(checkpoints.storage.delete).not.toHaveBeenCalledWith(WS, SAVED.object);
    expect(f.compute.stop).toHaveBeenCalledWith("bx_abc1");
  });

  it("records what a new checkpoint is compared by, and still stops when a newer stop fenced the kept one out", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: SAVED })], { checkpoints });
    vmCommands(f, { checkpoint: `${SAVED_LINE} fingerprint=${REUSE.fingerprint} base=${REUSE.base}` });
    await f.lifecycle.tick();
    expect(vi.mocked(f.store.saveCheckpoint).mock.calls[0]![3]).toMatchObject({ bytes: 1234, reuse: REUSE });
    expect(vi.mocked(f.store.saveCheckpoint).mock.calls[0]).toHaveLength(4);

    const stored = checkpointsFake();
    stored.storage.size.mockResolvedValue(SAVED.bytes);
    const fenced = setup([workspace("stopping", { boatSandboxId: "bx_abc1", checkpoint: KEPT })], { checkpoints: stored });
    vi.mocked(fenced.store.checkpointUnchanged).mockResolvedValueOnce(false);
    vmCommands(fenced, { checkpoint: UNCHANGED });
    await fenced.lifecycle.tick();
    expect(fenced.store.checkpointFailed).not.toHaveBeenCalled();
    expect(fenced.compute.stop).toHaveBeenCalledWith("bx_abc1");
  });
});

describe("cloud v2 checkpoint retries", () => {
  it("does nothing unless enabled", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), retries: [retryRow()] });
    await f.lifecycle.tick();
    expect(f.store.claimCheckpointRetry).not.toHaveBeenCalled();
    expect(f.compute.fork).not.toHaveBeenCalled();
  });

  it("saves the latest stop's checkpoint from a fork of the stopped VM, never waking the VM itself", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([], { checkpoints, checkpointRetry: true, retries: [retryRow()] });
    vmCommands(f);
    await f.lifecycle.tick();
    expect(f.store.claimCheckpointRetry).toHaveBeenCalledWith({ leaseMs: 1_140_000, firstDelayMs: 600_000, windowMs: 12 * 86_400_000, excludeIds: [] });
    const [, generation, request] = vi.mocked(f.store.beginCheckpointFork).mock.calls[0]!;
    expect(generation).toBe("2");
    // Boat names a fork after its source; asking for that name keeps it findable either way.
    expect(f.compute.inspect).toHaveBeenCalledWith("bx_abc1");
    expect(request).toEqual({ attempt: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "zeros-alpha-6f2b7c1e fork", source: "bx_abc1" });
    // Recorded before Boat is asked, under one key per attempt.
    expect(f.compute.fork).toHaveBeenCalledWith("bx_abc1", { kind: "backup-copy", workspaceId: WS, organizationId: "org", key: `checkpoint:${WS}:${request.attempt}`, name: request.name, ttlSeconds: 3600 });
    expect(f.store.beginCheckpointFork).toHaveBeenCalledBefore(vi.mocked(f.compute.fork));
    expect(f.store.checkpointForkCreated).toHaveBeenCalledWith(WS, request.attempt, "bx_fork1");
    // The command runs on the fork; every record is fenced by the stopped VM and that stop.
    const [vm] = vmCommand(f, "zeros-checkpoint-saved")!;
    expect(vm).toBe("bx_fork1");
    expect(f.store.checkpointUpload).toHaveBeenCalledWith(WS, "bx_abc1", "2", expect.any(String), new Date(NOW + 25 * 60_000), "retry");
    expect(f.store.saveCheckpoint).toHaveBeenCalledWith(WS, "bx_abc1", "2", expect.objectContaining({ sha256: "e".repeat(64), bytes: 1234 }), "retry");
    expect(checkpoints.storage.delete).toHaveBeenCalledExactlyOnceWith(WS, SAVED.object);
    expect(f.compute.delete).toHaveBeenCalledExactlyOnceWith("bx_fork1");
    expect(f.store.checkpointForkGone).toHaveBeenCalledWith(WS, request.attempt);
    expect(f.store.checkpointRetryNext).toHaveBeenCalledExactlyOnceWith(WS, "2", { done: true });
    for (const call of ["resume", "stop", "create", "hostPort"] as const) expect(f.compute[call]).not.toHaveBeenCalled();
    expect(f.store.defer).not.toHaveBeenCalled();
    expect(f.store.transition).not.toHaveBeenCalled();
  });

  it("keeps the last checkpoint for the stop when the fork finds nothing changed", async () => {
    const checkpoints = checkpointsFake();
    checkpoints.storage.size.mockResolvedValue(SAVED.bytes);
    const f = setup([], { checkpoints, checkpointRetry: true, retries: [retryRow({ checkpoint: { ...SAVED, reuse: REUSE } })] });
    vmCommands(f, { checkpoint: `zeros-checkpoint-unchanged fingerprint=${REUSE.fingerprint}` });
    await f.lifecycle.tick();
    expect(f.store.checkpointUnchanged).toHaveBeenCalledWith(WS, "bx_abc1", "2", SAVED.object, "retry");
    expect(f.store.saveCheckpoint).not.toHaveBeenCalled();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { done: true });
    expect(f.compute.delete).toHaveBeenCalledWith("bx_fork1");
  });

  it.each([[0, 10], [3, 120], [7, 1440], [12, 1440]])("backs off after attempt %i: the next retry is %i minutes later", async (attempts, minutes) => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow({}, { attempts })] });
    vmCommands(f, { checkpoint: "zeros-checkpoint-error checkpoint_upload_failed upload" });
    await f.lifecycle.tick();
    expect(f.store.checkpointFailed).toHaveBeenCalledWith(WS, "bx_abc1", "2", "checkpoint_upload_failed", "retry");
    expect(f.compute.delete).toHaveBeenCalledWith("bx_fork1");
    expect(f.store.checkpointRetryNext).toHaveBeenCalledExactlyOnceWith(WS, "2", { at: new Date(NOW + minutes * 60_000) });
    expect(f.logs.error).toEqual([]);
  });

  it.each([
    ["retries would run past the window", {}, { stoppedAt: new Date(NOW - 12 * 86_400_000 + 5 * 60_000).toISOString() }, "zeros-checkpoint-error checkpoint_upload_failed upload", "checkpoint_upload_failed", "kept"],
    ["the stopped disk is too large to save", { checkpoint: null }, {}, "zeros-checkpoint-error checkpoint_too_large pack", "checkpoint_too_large", "none"],
  ] as const)("alerts and stops retrying when %s", async (_case, extra, retry, answer, code, previous) => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow(extra, retry)] });
    vmCommands(f, { checkpoint: answer });
    await f.lifecycle.tick();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledExactlyOnceWith(WS, "2", { exhausted: true });
    expect(f.logs.error).toEqual([`[cloud-v2] checkpoint retries exhausted (${code}) workspace=6f2b7c1e previous=${previous}`]);
    expect(f.compute.delete).toHaveBeenCalledWith("bx_fork1");
  });

  it("alerts without forking once the window has passed", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true,
      retries: [retryRow({}, { stoppedAt: new Date(NOW - 12 * 86_400_000).toISOString() })] });
    await f.lifecycle.tick();
    expect(f.compute.fork).not.toHaveBeenCalled();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { exhausted: true });
    expect(f.logs.error).toHaveLength(1);
  });

  it("gives up when Boat no longer has the stopped VM, without asking for the fork again", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.inspect).mockResolvedValueOnce({ name: null, state: "archived" }).mockRejectedValue(new BoatSnapshotExpiredError());
    vi.mocked(f.compute.fork).mockRejectedValueOnce(new BoatSnapshotExpiredError());
    await f.lifecycle.tick();
    expect(f.compute.fork).toHaveBeenCalledTimes(1);
    expect(f.compute.delete).not.toHaveBeenCalled();
    expect(f.store.checkpointForkGone).toHaveBeenCalledTimes(1);
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { exhausted: true });
    expect(f.logs.error).toEqual(["[cloud-v2] checkpoint retries exhausted (checkpoint_failed) workspace=6f2b7c1e previous=kept"]);
  });

  it.each([400, 403, 422])("trusts a definite %i refusal: nothing was created, so nothing is replayed", async status => {
    const { CloudProviderError } = await import("./provider-error.js");
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.fork).mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "Boat API request did not succeed", false, { httpStatus: status }));
    await f.lifecycle.tick();
    expect(f.compute.fork).toHaveBeenCalledTimes(1);
    expect(f.compute.delete).not.toHaveBeenCalled();
    expect(f.store.checkpointForkGone).toHaveBeenCalledTimes(1);
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { at: new Date(NOW + 10 * 60_000) });
  });

  it("finds and deletes a fork whose reply was lost, then retries later", async () => {
    const { CloudProviderError } = await import("./provider-error.js");
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.fork).mockRejectedValueOnce(new CloudProviderError("provider_request_timeout", "Boat request could not be confirmed", true));
    await f.lifecycle.tick();
    const [first, replay] = vi.mocked(f.compute.fork).mock.calls;
    expect(replay).toEqual(first);
    expect(f.compute.delete).toHaveBeenCalledExactlyOnceWith("bx_fork1");
    expect(f.store.checkpointForkGone).toHaveBeenCalledTimes(1);
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { at: new Date(NOW + 10 * 60_000) });
    expect(vmCommand(f, "zeros-checkpoint-saved")).toBeUndefined();
  });

  it("first removes a fork an earlier attempt left, then ends when the stop no longer needs a retry", async () => {
    const left = { attempt: PENDING, name: "zeros-alpha-6f2b7c1e fork", source: "bx_abc1", requestedAt: new Date(NOW - 30 * 60_000).toISOString(), sandboxId: "bx_fork9" };
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow({ state: "running", checkpointRetryFork: left })] });
    await f.lifecycle.tick();
    expect(f.compute.delete).toHaveBeenCalledExactlyOnceWith("bx_fork9");
    expect(f.store.checkpointForkGone).toHaveBeenCalledWith(WS, PENDING);
    expect(f.compute.fork).not.toHaveBeenCalled();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { done: true });
    // A fork Boat cannot confirm gone stays recorded, and the attempt waits for its lease.
    const { CloudProviderError } = await import("./provider-error.js");
    const stuck = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow({ checkpointRetryFork: left })] });
    vi.mocked(stuck.compute.delete).mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "Boat API request did not succeed", true));
    await stuck.lifecycle.tick();
    expect(stuck.store.checkpointForkGone).not.toHaveBeenCalled();
    expect(stuck.store.beginCheckpointFork).not.toHaveBeenCalled();
    expect(stuck.store.checkpointRetryNext).not.toHaveBeenCalled();
  });

  it("does not fork when the workspace changed after the claim", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.store.beginCheckpointFork).mockResolvedValueOnce(null);
    await f.lifecycle.tick();
    expect(f.compute.fork).not.toHaveBeenCalled();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { done: true });
  });

  it("waits for a slow fork to accept commands before saving", async () => {
    const { BoatBootPendingError } = await import("./boat-client.js");
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vmCommands(f);
    const healthy = vi.mocked(f.compute.exec).getMockImplementation()!;
    let probes = 0;
    vi.mocked(f.compute.exec).mockImplementation(async (id, command, timeout) => {
      if (command === "true" && ++probes < 4) throw new BoatBootPendingError();
      return healthy(id, command, timeout);
    });
    await f.lifecycle.tick();
    expect(probes).toBe(4);
    expect(f.store.saveCheckpoint).toHaveBeenCalledTimes(1);
  });

  it("waits for Boat to finish archiving the stopped VM before forking it", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "archiving" });
    await f.lifecycle.tick();
    expect(f.compute.fork).not.toHaveBeenCalled();
    expect(f.store.beginCheckpointFork).not.toHaveBeenCalled();
    expect(f.compute.stop).not.toHaveBeenCalled();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledExactlyOnceWith(WS, "2", { at: new Date(NOW + 60_000) });
    // Any other state waits out the ordinary backoff.
    const odd = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow({}, { attempts: 2 })] });
    vi.mocked(odd.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "running" });
    await odd.lifecycle.tick();
    expect(odd.compute.fork).not.toHaveBeenCalled();
    // A stop Boat accepted but never finished leaves the VM running: stop it again, keeping its writes (boat-disk.ts),
    // and once it is archived the next pass forks it, with no backoff.
    expect(odd.compute.stop).toHaveBeenCalledExactlyOnceWith("bx_abc1");
    expect(odd.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { at: new Date(NOW) });
    const { CloudProviderError } = await import("./provider-error.js");
    const refused = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(refused.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "idle" });
    vi.mocked(refused.compute.stop).mockRejectedValueOnce(new CloudProviderError("provider_request_failed", "Boat API request did not succeed", false, { httpStatus: 409 }));
    await refused.lifecycle.tick();
    expect(refused.compute.fork).not.toHaveBeenCalled();
    expect(refused.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { at: new Date(NOW + 10 * 60_000) });
    expect(refused.logs.warn).toEqual(["[cloud-v2] checkpoint retry stop failed (provider_request_failed)"]);
    // A wake since the claim owns the VM now.
    const woken = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(woken.compute.inspect).mockResolvedValueOnce({ name: "zeros-alpha-6f2b7c1e", state: "running" });
    vi.mocked(woken.store.stopCurrent).mockResolvedValueOnce(false);
    await woken.lifecycle.tick();
    expect(woken.store.stopCurrent).toHaveBeenCalledWith(WS, "2", "stopped");
    expect(woken.compute.stop).not.toHaveBeenCalled();
  });

  it.each(["inspect", "fork"] as const)("keeps the backup retry after one disputed %s", async op => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute[op]).mockRejectedValueOnce(new BoatSnapshotExpiredError());
    await f.lifecycle.tick();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { at: expect.any(Date) });
    expect(f.compute.delete).not.toHaveBeenCalled();
  });

  it("ends the retries when the stopped VM is already gone before forking", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.inspect).mockRejectedValue(new BoatSnapshotExpiredError());
    await f.lifecycle.tick();
    expect(f.compute.fork).not.toHaveBeenCalled();
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { exhausted: true });
    expect(f.logs.error).toHaveLength(1);
  });

  it("treats Boat's fork refusal as nothing created and tries again later", async () => {
    const { BoatForkRefusedError } = await import("./boat-client.js");
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.fork).mockRejectedValueOnce(new BoatForkRefusedError());
    await f.lifecycle.tick();
    expect(f.compute.fork).toHaveBeenCalledTimes(1);
    expect(f.compute.delete).not.toHaveBeenCalled();
    expect(f.store.checkpointForkGone).toHaveBeenCalledTimes(1);
    expect(f.store.checkpointRetryNext).toHaveBeenCalledWith(WS, "2", { at: new Date(NOW + 10 * 60_000) });
  });

  it("asks for no name when the stopped VM has none, and never searches by an empty one", async () => {
    const f = setup([], { checkpoints: checkpointsFake(), checkpointRetry: true, retries: [retryRow()] });
    vi.mocked(f.compute.inspect).mockResolvedValueOnce({ name: null, state: "archived" });
    vmCommands(f);
    await f.lifecycle.tick();
    expect(vi.mocked(f.compute.fork).mock.calls[0]![1]).not.toHaveProperty("name");
    const old = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpointRetryFork: { attempt: PENDING, name: "", source: "bx_abc1",
      requestedAt: new Date(NOW - 86_400_000).toISOString(), sandboxId: null } })], { checkpoints: checkpointsFake() });
    await old.lifecycle.tick();
    expect(old.compute.findSandbox).not.toHaveBeenCalled();
    expect(old.store.checkpointForkGone).toHaveBeenCalledWith(WS, PENDING);
  });

  it("records separate deletion receipts for the backup fork, kept machine and workspace", async () => {
    const checkpointRetryFork = { attempt: PENDING, name: "zeros-alpha-backup", source: "bx_abc1", requestedAt: new Date(NOW - 60_000).toISOString(), sandboxId: "bx_fork1" };
    const f = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpointRetryFork })], { checkpoints: checkpointsFake() });
    vi.mocked(f.store.keptMachinesForDeletion).mockResolvedValueOnce(["bx_kept1"]);
    const record = vi.fn();
    f.compute.recordDeletion = record;
    vi.mocked(f.compute.delete).mockImplementation(async targetId => ({
      id: `bdop_${targetId === "bx_fork1" ? "a".repeat(32) : targetId === "bx_kept1" ? "c".repeat(32) : "b".repeat(32)}`, targetId, kind: "sandbox" as const,
      requestedAt: new Date(NOW).toISOString(), status: "pending" as const, completedAt: null,
    }));
    await f.lifecycle.tick();
    expect(record.mock.calls).toEqual([
      [expect.objectContaining({ targetId: "bx_fork1" }), { kind: "backup-copy", workspaceId: WS, organizationId: "org" }],
      [expect.objectContaining({ targetId: "bx_kept1" }), { kind: "workspace", workspaceId: WS, organizationId: "org" }],
      [expect.objectContaining({ targetId: "bx_abc1" }), { kind: "workspace", workspaceId: WS, organizationId: "org" }],
    ]);
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["deleting"], "deleted", { expectedSandboxId: "bx_abc1" });
  });

  it("removes a recorded fork when the workspace is deleted, finding it by its request when needed", async () => {
    const checkpoints = checkpointsFake();
    const lost = { attempt: PENDING, name: "zeros-alpha-6f2b7c1e fork", source: "bx_abc1", requestedAt: new Date(NOW - 60_000).toISOString(), sandboxId: null };
    const f = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpointRetryFork: lost })], { checkpoints });
    await f.lifecycle.tick();
    expect(f.compute.fork).toHaveBeenCalledWith("bx_abc1", { kind: "backup-copy", workspaceId: WS, organizationId: "org", key: `checkpoint:${WS}:${PENDING}`, name: lost.name, ttlSeconds: 3600 });
    expect(vi.mocked(f.compute.delete).mock.calls).toEqual([["bx_fork1"], ["bx_abc1"]]);
    expect(f.store.checkpointForkGone).toHaveBeenCalledWith(WS, PENDING);
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["deleting"], "deleted", { expectedSandboxId: "bx_abc1" });
    // Past Boat's key lifetime the fork is found by its name instead.
    const old = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpointRetryFork: { ...lost, requestedAt: new Date(NOW - 86_400_000).toISOString() } })], { checkpoints: checkpointsFake() });
    vi.mocked(old.compute.findSandbox).mockResolvedValueOnce("bx_fork7");
    await old.lifecycle.tick();
    expect(old.compute.fork).not.toHaveBeenCalled();
    expect(old.compute.findSandbox).toHaveBeenCalledWith(lost.name, new Date(NOW - 86_400_000 - 10 * 60_000));
    expect(vi.mocked(old.compute.delete).mock.calls).toEqual([["bx_fork7"], ["bx_abc1"]]);
  });

  it("with ready copies, recovers a lost retry fork by its key only, never by a name other forks share", async () => {
    // Forks of one ready copy are all named "<copy> fork", and their own forks "<copy> fork fork".
    const readyCopies = { prepare: vi.fn(async () => null), fetchBase: vi.fn(async () => true) };
    const lost = { attempt: PENDING, name: "zeros-alpha-copy-1a2b3c4d fork fork", source: "bx_abc1", requestedAt: new Date(NOW - 86_400_000).toISOString(), sandboxId: null };
    const old = setup([workspace("deleting", { boatSandboxId: "bx_abc1", checkpointRetryFork: lost })], { checkpoints: checkpointsFake(), readyCopies });
    vi.mocked(old.compute.findSandbox).mockResolvedValue("bx_other_workspace_fork");
    await old.lifecycle.tick();
    expect(old.compute.findSandbox).not.toHaveBeenCalled();
    expect(vi.mocked(old.compute.delete).mock.calls).toEqual([["bx_abc1"]]);
    expect(old.store.checkpointForkGone).toHaveBeenCalledWith(WS, PENDING);
  });
});

describe("a wake failure every workspace shares", () => {
  const ids = ["a", "b", "c", "d", "e"].map(letter => `${letter.repeat(8)}-3b0a-4f7e-9d43-8a0b2b9c6d11`);
  const waking = (id: string, extra: Partial<CloudV2LifecycleWorkspace & { attempts: number }> = {}) =>
    workspace("starting", { id, boatSandboxId: `bx_${id.slice(0, 4)}`, ...extra });
  const refused = () => new CloudProviderError("provider_request_failed", "Boat API request did not succeed", true, { httpStatus: 502 });
  /** Every route Boat is asked for fails, as it did when its reply changed shape. */
  const harness = (claimed: (CloudV2LifecycleWorkspace & { attempts: number })[], fail: () => Error = refused) => {
    let now = NOW;
    const f = setup(claimed, { logs: true, wakeBreaker: true, now: () => now });
    vi.mocked(f.compute.hostPort).mockImplementation(async () => { throw fail(); });
    return { ...f, claimed, at: (ms: number) => { now = NOW + ms; } };
  };
  const failed = (f: { store: CloudV2LifecycleDeps["store"] }, id: string) =>
    vi.mocked(f.store.transition).mock.calls.filter(([workspace, , to]) => workspace === id && to === "failed");
  const opened = (logs: { error: string[] }) => logs.error.filter(line => line.includes("wake breaker open"));

  it("opens once three different workspaces fail the same step the same way, with one alert", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    expect(opened(f.logs)).toEqual([expect.stringContaining("provider_request_failed status=502")]);
    expect(opened(f.logs)[0]).toContain("3 workspaces");
    await f.lifecycle.tick();
    expect(opened(f.logs)).toHaveLength(1);
  });

  it("holds a wake past its retries and its boot deadline while open, retrying without a create or fork", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    f.claimed.splice(0, 3, waking(ids[3]!, { attempts: 8 }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
    expect(f.store.defer).toHaveBeenLastCalledWith(ids[3], "starting", expect.any(Number), { failure: true });
    f.claimed.splice(0, 1, waking(ids[3]!, { attempts: 9, updatedAt: new Date(NOW - 11 * 60_000).toISOString() }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
    expect(f.compute.resume).toHaveBeenCalledWith(`bx_${ids[3]!.slice(0, 4)}`);
    expect(f.compute.create).not.toHaveBeenCalled();
    expect(f.compute.fork).not.toHaveBeenCalled();
  });

  it("closes on a wake that succeeds, giving held wakes a fresh boot window and others the usual retries", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    f.claimed.splice(0, 3, waking(ids[3]!, { attempts: 8 }));
    await f.lifecycle.tick();
    const held = waking(ids[3]!, { attempts: 9, updatedAt: new Date(NOW - 11 * 60_000).toISOString() });
    f.claimed.splice(0, 1, held);
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
    // Fixed for the held wake; still failing for a new one, whose own retries then decide as before.
    vi.mocked(f.compute.hostPort).mockImplementation(async sandboxId => {
      if (sandboxId === `bx_${ids[4]!.slice(0, 4)}`) throw refused();
      return { url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" };
    });
    vi.mocked(f.store.wakeSucceededSince!).mockResolvedValue(true);
    f.at(60_000);
    await f.lifecycle.tick();
    expect(f.logs.warn.some(line => line.includes("wake breaker closed"))).toBe(true);
    // Held: not failed at once for a deadline it missed while the breaker held it.
    expect(failed(f, ids[3]!)).toEqual([]);
    f.claimed.splice(0, 1, waking(ids[4]!, { attempts: 8 }));
    await f.lifecycle.tick();
    expect(failed(f, ids[4]!)).toEqual([[ids[4], ["starting"], "failed", { errorCode: "provider_request_failed" }]]);
    f.claimed.splice(0, 1, held);
    f.at(12 * 60_000);
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([[ids[3], ["starting"], "failed", { errorCode: "worker_boot_timeout" }]]);
  });

  it("counts a slow step's failure when it fails, not when it was admitted", async () => {
    // Admitted at minutes 0, 11 and 11.5; they fail at 11, 11.5 and 12, all within one window. The clock only moves on.
    const f = harness([]);
    const failAt = [11, 11.5, 12];
    vi.mocked(f.compute.hostPort).mockImplementation(async () => { f.at(failAt.shift()! * 60_000); throw refused(); });
    for (const [index, minute] of [[0, 0], [1, 11], [2, 11.5]] as const) {
      f.claimed.splice(0, f.claimed.length, waking(ids[index]!, { updatedAt: new Date(NOW + minute * 60_000).toISOString() }));
      f.at(minute * 60_000);
      await f.lifecycle.tick();
    }
    expect(opened(f.logs)).toHaveLength(1);
  });

  it("counts a route refused early in a slow create at its refusal, not when the create reaches it", async () => {
    let now = NOW;
    // The route is refused at once; preparing the repository then takes twelve minutes.
    let routeRefused!: () => void;
    const refusedOnce = new Promise<void>(resolve => { routeRefused = resolve; });
    // Preparing takes its minutes only after the route has been refused and that rejection has settled (a macrotask
    // runs after every pending promise reaction).
    const prepareRepository = vi.fn(async () => {
      await refusedOnce;
      await new Promise(resolve => setImmediate(resolve));
      now = NOW + 12 * 60_000;
    });
    const claimed: (CloudV2LifecycleWorkspace & { attempts: number })[] = [workspace("creating", { id: ids[0]! })];
    const f = setup(claimed, { logs: true, wakeBreaker: true, now: () => now, prepareRepository });
    vi.mocked(f.compute.hostPort).mockImplementation(async () => { routeRefused(); throw refused(); });
    await f.lifecycle.tick();
    expect(prepareRepository).toHaveBeenCalledOnce();
    // Two fresh refusals at minute 12: with the first at minute 0, three never fall within one window.
    claimed.splice(0, 1, waking(ids[1]!, { updatedAt: new Date(now).toISOString() }), waking(ids[2]!, { updatedAt: new Date(now).toISOString() }));
    await f.lifecycle.tick();
    expect(f.logs.error.filter(line => line.includes("wake breaker open"))).toEqual([]);
  });

  it("never holds a new wake for a failure of the wake before it", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    expect(opened(f.logs)).toHaveLength(1);
    f.at(60_000);
    f.claimed.splice(0, 3, waking(ids[3]!));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
    // Started again after that failure, it never says hello: its boot deadline fails it as before.
    f.at(13 * 60_000);
    f.claimed.splice(0, 1, waking(ids[3]!, { updatedAt: new Date(NOW + 2 * 60_000).toISOString() }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([[ids[3], ["starting"], "failed", { errorCode: "worker_boot_timeout" }]]);
  });

  it("never opens for a failure one workspace's own state explains", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)), () => new CloudProviderError("provider_budget_exhausted", "Boat API request did not succeed", false, { httpStatus: 402 }));
    await f.lifecycle.tick();
    expect(opened(f.logs)).toEqual([]);
    f.claimed.splice(0, 3, waking(ids[3]!, { attempts: 8 }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toHaveLength(1);
  });

  it("never opens for one workspace failing again and again", async () => {
    const f = harness([waking(ids[0]!)]);
    for (let i = 0; i < 4; i++) { f.at(i * 30_000); await f.lifecycle.tick(); }
    expect(opened(f.logs)).toEqual([]);
  });

  it("still fails a wake held for two hours, and gives up the breaker then", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    f.claimed.splice(0, 3, waking(ids[3]!, { attempts: 9, updatedAt: new Date(NOW - 121 * 60_000).toISOString() }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([[ids[3], ["starting"], "failed", { errorCode: "worker_boot_timeout" }]]);
    f.at(121 * 60_000);
    f.claimed.splice(0, 1);
    await f.lifecycle.tick();
    expect(f.logs.error.some(line => line.includes("wake breaker gave up"))).toBe(true);
  });

  it("opens for wakes that miss their boot deadline everywhere, holding the one that opened it and the next", async () => {
    const late = new Date(NOW - 11 * 60_000).toISOString();
    const f = harness(ids.slice(0, 3).map(id => waking(id, { updatedAt: late })));
    await f.lifecycle.tick();
    expect(opened(f.logs)).toEqual([expect.stringContaining("worker_boot_timeout")]);
    expect(failed(f, ids[0]!)).toHaveLength(1);
    expect(failed(f, ids[1]!)).toHaveLength(1);
    expect(failed(f, ids[2]!)).toEqual([]);
    f.claimed.splice(0, 3, waking(ids[3]!, { updatedAt: late }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
  });

  it("gives a wake it deferred below its retries the fresh boot window after it closes", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    f.claimed.splice(0, 3, waking(ids[3]!, { attempts: 2 }));
    await f.lifecycle.tick();
    expect(f.store.defer).toHaveBeenLastCalledWith(ids[3], "starting", expect.any(Number), { failure: true });
    vi.mocked(f.compute.hostPort).mockResolvedValue({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
    vi.mocked(f.store.wakeSucceededSince!).mockResolvedValue(true);
    vi.mocked(f.compute.resume).mockClear();
    f.at(60_000);
    // Past its first deadline, which it missed while the breaker deferred it.
    f.claimed.splice(0, 1, waking(ids[3]!, { attempts: 3, updatedAt: new Date(NOW - 11 * 60_000).toISOString() }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
    expect(f.compute.resume).toHaveBeenCalledWith(`bx_${ids[3]!.slice(0, 4)}`);
  });

  it("holds a create for two hours from its base's readiness, as its boot deadline counts", async () => {
    const f = harness(ids.slice(0, 3).map(id => waking(id)));
    await f.lifecycle.tick();
    f.claimed.splice(0, 3, workspace("creating", { id: ids[3]!, boatSandboxId: "bx_held", attempts: 8,
      createdAt: new Date(NOW - 3 * 60 * 60_000).toISOString(), baseReadyAt: new Date(NOW - 60_000).toISOString() }));
    await f.lifecycle.tick();
    expect(failed(f, ids[3]!)).toEqual([]);
  });

  it("retries a held create under its one key, so a refused create never becomes a second machine", async () => {
    const f = harness(ids.slice(0, 3).map(id => workspace("creating", { id, boatSandboxId: null })));
    vi.mocked(f.compute.create).mockImplementation(async () => { throw refused(); });
    await f.lifecycle.tick();
    expect(opened(f.logs)).toEqual([expect.stringContaining("provider_request_failed status=502")]);
    vi.mocked(f.compute.create).mockClear();
    for (const attempts of [8, 9]) {
      f.claimed.splice(0, f.claimed.length, workspace("creating", { id: ids[3]!, boatSandboxId: null, attempts }));
      await f.lifecycle.tick();
    }
    expect(failed(f, ids[3]!)).toEqual([]);
    expect(vi.mocked(f.compute.create).mock.calls.map(([input]) => input.key)).toEqual([ids[3], ids[3]]);
    expect(f.compute.fork).not.toHaveBeenCalled();
  });
});

describe("project-independent Bot parent", () => {
  const home = (state: CloudV2Workspace["state"], extra: Partial<CloudV2LifecycleWorkspace> = {}) =>
    workspace(state, { botParent: { id: WS, chatId: PENDING, agent: "cursor", fast: false, projectless: true },
      privateOwnerUserId: "u", computerBuildId: "base", repository: "bot", branch: "bot", baseBranch: "bot", ...extra });

  it("authorizes the private binding and boots the clean base without requesting any repository material", async () => {
    const row = home("creating"), authorizeWorkspace = vi.fn(async () => {});
    const prepare = vi.fn(async () => null), remoteHead = vi.fn(async () => "c".repeat(40)), prepareRepository = vi.fn();
    const f = setup([row], { authorizeWorkspace, remoteHead, prepareRepository, readyCopies: { prepare, fetchBase: vi.fn() } });
    await f.lifecycle.tick();
    expect(authorizeWorkspace.mock.calls).toEqual([[row], [row]]);
    expect(f.compute.create).toHaveBeenCalledWith(expect.objectContaining({ from: "cv2-alpha-org-1", key: WS }));
    expect(prepare).not.toHaveBeenCalled();
    expect(remoteHead).not.toHaveBeenCalled();
    expect(prepareRepository).not.toHaveBeenCalled();
    expect(f.store.setBaseCommit).not.toHaveBeenCalled();
    expect(vmCommand(f, CLOUD_V2_WORKER_TOKEN_PATH)).toBeDefined();
  });

  it("refuses a mixed source binding before creating a machine", async () => {
    const f = setup([home("creating", { projectId: WS })], { authorizeWorkspace: vi.fn() });
    await f.lifecycle.tick();
    expect(f.compute.create).not.toHaveBeenCalled();
    expect(f.store.rotateWorkerToken).not.toHaveBeenCalled();
  });

  it("resumes with the channel pin and rechecks the Bot assignment", async () => {
    const row = home("starting", { boatSandboxId: "bx_home" });
    const authorizeWorkspace = vi.fn(), previousRuntimeSha256 = "c".repeat(64);
    const f = setup([row], { authorizeWorkspace, previousRuntimeSha256 });
    await f.lifecycle.tick();
    expect(authorizeWorkspace.mock.calls).toEqual([[row], [row]]);
    expect(f.compute.resume).toHaveBeenCalledWith("bx_home");
    const install = vi.mocked(f.compute.exec).mock.calls[0]![1];
    expect(install).toContain(runtime);
    expect(install).not.toContain(previousRuntimeSha256);
    expect(vmCommand(f, CLOUD_V2_WORKER_TOKEN_PATH)).toBeDefined();
  });

  it("does not deliver credentials if the binding is revoked during boot", async () => {
    const authorizeWorkspace = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("revoked"));
    const f = setup([home("creating")], { authorizeWorkspace });
    await f.lifecycle.tick();
    expect(f.compute.create).toHaveBeenCalledOnce();
    expect(f.store.rotateWorkerToken).not.toHaveBeenCalled();
  });

  for (const retention of [false, true]) {
    it.each(["starting", "stopping"] as const)(`defers disputed Bot loss during %s with retention ${retention}`, async state => {
      const f = setup([home(state, { boatSandboxId: "bx_home" })], { retention, authorizeWorkspace: vi.fn(), logs: true });
      vi.mocked(f.compute[state === "starting" ? "resume" : "stop"]).mockRejectedValueOnce(new BoatSnapshotExpiredError());
      await f.lifecycle.tick();
      expect(f.store.transition).not.toHaveBeenCalled();
      expect(f.store.defer).toHaveBeenCalledWith(WS, state, expect.any(Number), expect.objectContaining({ failure: true }));
      expect(f.compute.delete).not.toHaveBeenCalled();
      expect(f.compute.create).not.toHaveBeenCalled();
      expect(f.logs.warn.some(line => line.includes("provider_loss_unconfirmed"))).toBe(true);
    });
  }

  it.each([false, true])("leaves confirmed disk loss to Bot recovery with retention %s", async retention => {
    const f = setup([home("starting", { boatSandboxId: "bx_home" })], { retention, authorizeWorkspace: vi.fn(), checkpoints: checkpointsFake() });
    const missing = new CloudProviderError("provider_not_found", "gone", false, { httpStatus: 404 });
    vi.mocked(f.compute.resume).mockRejectedValue(missing);
    vi.mocked(f.compute.inspect).mockRejectedValue(missing);
    await f.lifecycle.tick();
    expect(f.compute.inspect).toHaveBeenCalledTimes(2);
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["starting"], "failed", { errorCode: "sandbox_missing", revoke: true,
      expectedSandboxId: "bx_home", stopGeneration: "2" });
    expect(f.compute.create).not.toHaveBeenCalled();
    expect(f.compute.fork).not.toHaveBeenCalled();
  });

  it("stops and revokes without building a repository checkpoint", async () => {
    const checkpoints = checkpointsFake();
    const f = setup([home("stopping", { boatSandboxId: "bx_home" })], { checkpoints });
    await f.lifecycle.tick();
    expect(f.stopWorker).toHaveBeenCalledOnce();
    expect(checkpoints.storage.uploadUrl).not.toHaveBeenCalled();
    expect(f.store.transition).toHaveBeenCalledWith(WS, ["stopping"], "stopped", expect.objectContaining({ revoke: true }));
  });
});
