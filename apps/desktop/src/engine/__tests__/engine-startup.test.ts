import { HandoverLine } from "../local-orchestration/handover-line";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../git/types";

const maintenance = vi.hoisted(() => ({
  archiveRefs: vi.fn(),
  branchRefs: vi.fn(),
  cleanup: vi.fn(),
  cleanupDue: vi.fn((_path: string) => true),
  indexLocks: vi.fn(),
  transition: vi.fn(),
  workspaces: [] as Workspace[],
}));

vi.mock("../pty/node-pty-spawn", () => ({ createNodePtyShell: vi.fn(), createTerminalMirror: vi.fn(), disposePtyHost: vi.fn() }));
vi.mock("../agents/adapters/cursor-sdk/host/host-client", () => ({ disposeCursorHost: vi.fn() }));
vi.mock("../git/credential-broker", async original => ({ ...await original<object>(), agentGitCredentialsMode: () => "zeros", closeGitCredentialBroker: vi.fn(), prepareGitCredentialShellEnvironment: vi.fn(), setAgentGitCredentials: vi.fn(), setGitCredentialSource: vi.fn(), terminalGitCredentialEnvironment: vi.fn(), withoutAgentGitCredentialBroker: (env: Record<string, string>) => env }));
vi.mock("../settings/files", async original => ({ ...await original<object>(), seedUserSettingsFromLegacyRoot: vi.fn() }));
vi.mock("../settings/watch", () => ({ startSettingsWatcher: () => ({ stop: vi.fn() }) }));
vi.mock("../git/watch", () => ({ startGitWatcher: () => ({ stop: vi.fn() }), onWorktreeContentChange: () => () => {} }));
vi.mock("../agents/session-paths", async original => ({ ...await original<object>(), sweepDeadSessions: async () => 0 }));
vi.mock("../framework-detector", async original => ({ ...await original<object>(), detectFramework: () => ({ framework: "unknown" }) }));
vi.mock("../db/state-import", () => ({ migrateLegacyStateDb: vi.fn() }));
vi.mock("../db/legacy-import", () => ({ migrateLegacyAgentHistory: vi.fn() }));
vi.mock("../db/projects", async original => ({ ...await original<object>(), pruneWorktreeRepos: () => 0 }));
vi.mock("../db/chats", async original => ({ ...await original<object>(), backfillChatWorkspaceIds: () => 0 }));
vi.mock("../db/messages", async original => ({ ...await original<object>(), backfillChatMessageRevs: () => 0 }));
vi.mock("../git/state", async original => ({ ...await original<object>(),
  listWorkspaces: () => maintenance.workspaces,
  getWorkspaceById: (id: string) => maintenance.workspaces.find((workspace) => workspace.id === id) ?? null,
  listWorkspaceLifecycles: () => [], getWorkspaceLifecycle: () => null,
  worktreesRoot: () => "/unused/worktrees", legacyWorktreesRoot: () => "/unused/legacy-worktrees",
  seedFromDisk: () => ({ inserted: 0 }), migrateLegacyWorktreeSeeds: () => ({ migrated: 0 }),
}));
vi.mock("../git/worktree", async original => ({ ...await original<object>(),
  reconcileInterruptedWorkspaceLifecycles: async () => ({ recovered: 0, failed: 0 }),
  migrateWorktreesToNewRoot: vi.fn(), pruneOrphanArchiveSnapshots: maintenance.archiveRefs, pruneOrphanWorkspaceBranchOwnershipRefs: maintenance.branchRefs,
}));
vi.mock("../git/cleanup", async original => ({ ...await original<object>(), pruneStaleHeavyDirTrash: async () => 0 }));
vi.mock("../git/index-refresh", async original => ({ ...await original<object>(), clearLeftIndexLocks: maintenance.indexLocks }));
vi.mock("../git/turn-recovery", () => ({ settleOrphanRunningTurns: async () => 0, repairUnattributedFinishedTurns: async () => 0 }));
vi.mock("../git/design-mode", async original => ({ ...await original<object>(), reconcileDesignModeTransition: maintenance.transition }));
vi.mock("../design/workspace-lock", async original => ({ ...await original<object>(), cleanupLegacyDesignFilesystemGuards: maintenance.cleanup,
  legacyDesignAclCleanupDue: maintenance.cleanupDue }));

import { WorkspaceService } from "../workspace/service";
import { loginShellEnv } from "../env/login-shell-env";
import { configureLoginShellPathRunner, getLoginShellPath, pendingLoginShellRefresh, resetLoginShellPathForTests } from "../agents/adapters/shared/login-shell-path";
import { ZerosEngine } from "../zeros-engine";
import { McpVaultConfirmation } from "../agents/gateway/vault-confirmation";
import { engineGithubTokenStore, seedGithubCredential } from "../git/engine-token-store";
import { McpGateway } from "../agents/gateway/server";
import * as registry from "../agents/mcp-registry";
import { RoutingExecutionBoundary } from "../agents/containment/routing-boundary";
import * as mutations from "../git/mutation-lock";
import { refreshIndexLater, stopIndexRefresh } from "../git/index-refresh";

function fixture() {
  const local = { start: vi.fn(), stop: vi.fn(), actualPort: 39393 };
  return Object.assign(Object.create(ZerosEngine.prototype), {
    running: false, root: "/unused/startup-fixture", port: 39393,
    executionBoundary: { recoverStaleProcesses: vi.fn(), recoverStaleMutableState: vi.fn() },
    publishLocalAuthorityToHost: vi.fn(),
    setupHostControlChannel: vi.fn(), setupParentDeathWatchdog: vi.fn(),
    driveRuntime: { start: vi.fn(), stop: vi.fn() },
    local, transports: [local], setup: { reconcileStaleRuns: vi.fn() },
    activityHeartbeat: { start: vi.fn(), stop: vi.fn() },
    startGateway: vi.fn(), writePortFile: vi.fn(), gatewayReloadChain: Promise.resolve(),
    scopedMcpGateways: { stop: vi.fn() }, mcpCallback: { stop: vi.fn() },
    handoverLine: new HandoverLine(() => {}), mcpHost: { close: vi.fn() }, vaultConfirmation: { close: vi.fn() },
    launchedMcp: { stop: vi.fn() }, mcpServerRoutes: { stop: vi.fn() }, organizationMcp: { reset: vi.fn() },
    mcpProbes: new Map<string, AbortController>(),
    pendingPermissionRequests: new Map(),
    agents: { revokeSessionTools: vi.fn(), dispose: vi.fn() },
    workspace: { stopDesignPreviews: vi.fn() },
    commands: { dispose: vi.fn() }, pty: { killAll: vi.fn() }, terminals: { clear: vi.fn() }, watcher: { stop: vi.fn() },
    removePortFile: vi.fn(), clearBusy: vi.fn(),
  });
}

it("keeps the confirmed desktop PATH through the delayed shell warmup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "zeros-shell-warm-"));
  vi.stubEnv("PATH", process.env.PATH);
  vi.stubEnv("ZEROS_LOGIN_SHELL_PENDING", "1");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const engine = new ZerosEngine({ root, port: 29886 }) as unknown as { handleHostControlLine(line: string): void };
    const run = vi.fn(async () => ({ stdout: "/second-probe" }));
    configureLoginShellPathRunner({ cacheKey: "warmup", run });
    const data = { path: "/fresh:/usr/bin", variables: {}, confirmed: true };
    engine.handleHostControlLine(JSON.stringify({ type: "host.loginShell", data }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).not.toHaveBeenCalled();
    expect(await getLoginShellPath()).toBe(data.path);
  } finally {
    vi.useRealTimers();
    resetLoginShellPathForTests();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("serves local Files and Git while agent launches await the desktop shell message", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "zeros-shell-start-"));
  vi.stubEnv("PATH", process.env.PATH);
  try {
    execFileSync("git", ["init", "-q", root]);
    maintenance.workspaces = [storedWorkspace(root)];
    await writeFile(path.join(root, "README.md"), "ready");
    vi.stubEnv("ZEROS_LOGIN_SHELL_PENDING", "1");
    const engine = new ZerosEngine({ root, port: 29886 }) as unknown as { handleHostControlLine(line: string): void };
    expect(process.env.ZEROS_LOGIN_SHELL_PENDING).toBeUndefined();
    expect(pendingLoginShellRefresh()).toBeDefined();
    const launch = getLoginShellPath();
    const workspace = new WorkspaceService(root);
    expect(await workspace.handle("file.tree", { workspaceId: "local-main" })).toMatchObject({ files: ["README.md"] });
    expect(await workspace.handle("git.status", { workspaceId: "ws_local", includeTracking: false }))
      .toMatchObject({ untracked: ["README.md"] });
    const data = { path: "/updated:/usr/bin", variables: { TOOL_REGION: "fresh" }, confirmed: true };
    engine.handleHostControlLine(JSON.stringify({ type: "host.loginShell", data }));
    expect(await launch).toBe(data.path);
    expect(loginShellEnv().TOOL_REGION).toBe("fresh");
  } finally {
    resetLoginShellPathForTests();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

function storedWorkspace(root: string, options: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws_local", placement: "local", repoRoot: root, repoSlug: "repo", path: root,
    branch: "main", baseBranch: "main", status: "in-progress", createdAt: 1, archivedAt: null,
    stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null,
    ...options,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  maintenance.archiveRefs.mockReset().mockResolvedValue(0);
  maintenance.branchRefs.mockReset().mockResolvedValue(0);
  maintenance.cleanup.mockReset().mockResolvedValue(undefined);
  maintenance.cleanupDue.mockReset().mockImplementation(() => true);
  maintenance.transition.mockReset().mockResolvedValue(undefined);
  maintenance.indexLocks.mockReset().mockResolvedValue(undefined);
  maintenance.workspaces = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("engine startup readiness", () => {
  it("discards a detached desktop's pending shell read and accepts its replacement", async () => {
    const engine = fixture();
    Object.assign(engine, { independent: true, running: true, mcpHost: { reset: vi.fn(), accept: () => false },
      vaultConfirmation: { accept: () => false, close: vi.fn() } });
    engine.local.replaceDesktopAuthority = vi.fn();
    vi.stubEnv("PATH", process.env.PATH);
    const desktop = engine.desktopEndpoint();
    const pending = JSON.stringify({ type: "host.loginShellPending" });
    const update = (path: string) => JSON.stringify({ type: "host.loginShell", data: { path, variables: {}, confirmed: true } });
    try {
      const first = desktop.attach(vi.fn(), {});
      first.accept(pending);
      const abandoned = getLoginShellPath();
      first.detach();
      const next = desktop.attach(vi.fn(), {});
      next.accept(pending);
      first.accept(update("/stale"));
      const active = getLoginShellPath();
      next.accept(update("/current"));
      await expect(abandoned).rejects.toMatchObject({ code: "LOGIN_SHELL_PATH_TIMEOUT" });
      expect(await active).toBe("/current");
      next.detach();
    } finally {
      resetLoginShellPathForTests();
      vi.unstubAllEnvs();
    }
  });

  it("leaves the Mac host unloaded until the attached desktop explicitly asks, and ignores a detached window", () => {
    const engine = fixture(), remote = vi.fn(), write = vi.fn(), ports = {};
    Object.assign(engine, { independent: true, running: true, localOrchestration: { ports },
      handoverLine: new HandoverLine(() => {}), mcpHost: { reset: vi.fn(), accept: () => false }, vaultConfirmation: { accept: () => false, close: vi.fn() } });
    engine.local.replaceDesktopAuthority = vi.fn();
    const controller = engine.desktopEndpoint(remote).attach(write, {});
    controller.accept(JSON.stringify({ type: "host.githubToken", token: null }));
    expect(remote).not.toHaveBeenCalled();
    const request = { type: "host.macAccess", config: { selection: "all" } };
    controller.accept(JSON.stringify(request));
    expect(remote).toHaveBeenCalledExactlyOnceWith(request, write, ports);
    const devices = { type: "host.macDevices", account: "somebody" };
    controller.accept(JSON.stringify(devices));
    expect(remote).toHaveBeenLastCalledWith(devices, write, ports);
    controller.detach();
    controller.accept(JSON.stringify(request));
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it("drops Git secrets on detach while keeping the actor selected against ambient helpers", async () => {
    const engine = fixture();
    Object.assign(engine, { independent: true, running: true, handoverLine: new HandoverLine(() => {}), mcpHost: { reset: vi.fn() } });
    engine.local.replaceDesktopAuthority = vi.fn();
    const controller = engine.desktopEndpoint().attach(vi.fn(), {});
    try {
      seedGithubCredential({ method: "pat", gitHost: "github.com", gitHttpUsername: "x-access-token", accessToken: "fixture-a" });
      controller.detach();
      expect(await engineGithubTokenStore.get()).toBeNull();
      expect(await engineGithubTokenStore.ownsGitHost?.("github.com")).toBe(true);
    } finally { seedGithubCredential(null); }
  });

  it("does not invent an encrypted write when a read-only vault operation finishes", async () => {
    const engine = fixture();
    Object.assign(engine, { independent: true, running: true, vaultTransactionCount: 0, vaultRevision: 0 });
    const release = engine.holdMcpVaultPersist();
    release();
    try {
      expect(engine.pendingVaultRevision).toBeUndefined();
      await expect(engine.desktopEndpoint().prepareShutdown()).resolves.toBeUndefined();
    } finally { clearTimeout(engine.vaultPersistTimer); }
  });

  it("requires confirmation of a pending encrypted write before full shutdown", async () => {
    const engine = fixture();
    const writes: string[] = [];
    Object.assign(engine, {
      independent: true, running: true, vaultTransactionCount: 0, vaultRevision: 0,
      handoverLine: new HandoverLine(() => {}), mcpHost: { reset: vi.fn(), accept: () => false },
      vaultConfirmation: new McpVaultConfirmation(line => engine.writeHostControl(line)),
    });
    engine.local.replaceDesktopAuthority = vi.fn();
    const endpoint = engine.desktopEndpoint();
    engine.ensureMcpVault().setHeader("test", { name: "test", value: "rotation" });
    try {
      await expect(endpoint.prepareShutdown()).rejects.toThrow();
      const controller = endpoint.attach((line: string) => writes.push(line), {});
      try {
        const draining = endpoint.prepareShutdown();
        await vi.waitFor(() => expect(writes.some(line => JSON.parse(line).requestId)).toBe(true));
        const { requestId } = JSON.parse(writes.at(-1)!);
        controller.accept(JSON.stringify({ type: "host.mcpVaultPersisted", requestId, ok: true }));
        await draining;
      } finally { controller.detach(); }
      await expect(endpoint.prepareShutdown()).resolves.toBeUndefined();
    } finally { clearTimeout(engine.vaultPersistTimer); }
  });

  it("resends a vault rotation interrupted by detach before trusting the next seed", async () => {
    const engine = fixture();
    const writes: string[] = [];
    const attach = () => engine.desktopEndpoint().attach((line: string) => writes.push(line), {});
    Object.assign(engine, {
      independent: true, running: true, vaultTransactionCount: 0, vaultRevision: 0,
      handoverLine: new HandoverLine(() => {}), mcpHost: { reset: vi.fn(), accept: () => false }, markMcpVaultSeeded: vi.fn(),
      vaultConfirmation: new McpVaultConfirmation(line => engine.writeHostControl(line)),
    });
    engine.local.replaceDesktopAuthority = vi.fn();
    const seed = JSON.stringify({ type: "host.mcpVault", data: { test: { header: { name: "test", value: "old" } } } });
    let controller = attach();
    try {
      controller.accept(seed);
      const vault = engine.ensureMcpVault();
      const before = vault.revision("test");
      controller.accept(seed);
      expect(vault.revision("test")).toBe(before);
      vault.setHeader("test", { name: "test", value: "rotated" });
      controller.detach();
      controller = attach();
      controller.accept(seed);
      expect(vault.snapshot().test.header.value).toBe("rotated");
      await vi.waitFor(() => expect(writes.some(line => JSON.parse(line).type === "mcp.vault")).toBe(true));
      const save = JSON.parse(writes.at(-1)!);
      expect(save.requestId).toEqual(expect.any(String));
      controller.accept(JSON.stringify({ type: "host.mcpVaultPersisted", requestId: save.requestId, ok: true }));
      await Promise.resolve();
      controller.detach();
      controller = attach();
      controller.accept(seed);
      expect(vault.snapshot().test.header.value).toBe("old");
    } finally {
      controller.detach();
      clearTimeout(engine.vaultPersistTimer);
    }
  });

  it("keeps cloud rows out of Local transition and filesystem maintenance", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-placement-"));
    const localPath = path.join(root, "local");
    await mkdir(localPath);
    maintenance.workspaces = [
      storedWorkspace(root, { id: "cloud-a", organizationId: "org-a", placement: "cloud" }),
      storedWorkspace(localPath),
    ];
    let finish!: () => void;
    const visitedLocal = new Promise<void>((resolve) => { finish = resolve; });
    maintenance.cleanup.mockImplementation(async (cwd: string) => { if (cwd === localPath) finish(); });
    const engine = fixture();
    try {
      await engine.start();
      expect(engine.driveRuntime.start).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
      await visitedLocal;
      expect(maintenance.transition).toHaveBeenCalledExactlyOnceWith("ws_local");
      expect(maintenance.cleanup).toHaveBeenCalledExactlyOnceWith(localPath, expect.any(Function));
    } finally {
      await engine.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves the workspace lane free between steps of the ACL sweep", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-acl-turns-"));
    maintenance.workspaces = [storedWorkspace(root)];
    const order: string[] = [];
    let between!: () => void;
    const betweenSteps = new Promise<void>((resolve) => { between = resolve; });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let finished!: () => void;
    const swept = new Promise<void>((resolve) => { finished = resolve; });
    maintenance.cleanup.mockImplementation(async (_cwd: string, turn: <T>(step: () => Promise<T>) => Promise<T>) => {
      await turn(async () => { order.push("step 1"); });
      between();
      // The test lets the sweep go on only after a Design read got the lane.
      await gate;
      await turn(async () => { order.push("step 2"); });
      finished();
    });
    const engine = fixture();
    try {
      await engine.start();
      await betweenSteps;
      await mutations.withWorkspaceMutation(root, async () => { order.push("design read"); });
      releaseGate();
      await swept;
      expect(order).toEqual(["step 1", "design read", "step 2"]);
    } finally {
      releaseGate();
      await engine.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops the ACL sweep without a warning when its checkout is archived between steps", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-acl-retired-"));
    const workspace = storedWorkspace(root);
    maintenance.workspaces = [workspace];
    const steps: string[] = [];
    let settled!: (outcome: string) => void;
    const outcome = new Promise<string>((resolve) => { settled = resolve; });
    maintenance.cleanup.mockImplementation(async (_cwd: string, turn: <T>(step: () => Promise<T>) => Promise<T>) => {
      try {
        await turn(async () => { steps.push("step 1"); });
        maintenance.workspaces = [{ ...workspace, archivedAt: Date.now() }];
        await turn(async () => { steps.push("step 2"); });
        settled("finished");
      } catch (error) {
        settled((error as Error).constructor.name);
        throw error;
      }
    });
    const engine = fixture();
    try {
      await engine.start();
      expect(await outcome).toBe("DesignLockSweepStopped");
      expect(steps).toEqual(["step 1"]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("ACL cleanup incomplete");
    } finally {
      await engine.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips a workspace whose ACL sweep is not due without waiting on its mutation lane", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-acl-backoff-"));
    const waiting = path.join(root, "waiting");
    const due = path.join(root, "due");
    await Promise.all([mkdir(waiting), mkdir(due)]);
    maintenance.workspaces = [storedWorkspace(waiting, { id: "ws_waiting" }), storedWorkspace(due, { id: "ws_due" })];
    maintenance.cleanupDue.mockImplementation((cwd: string) => cwd !== waiting);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The waiting workspace's lane stays busy: a skipped sweep must not queue behind it.
    const lane = mutations.withWorkspaceMutation(waiting, () => held);
    let visited!: () => void;
    const visitedDue = new Promise<void>((resolve) => { visited = resolve; });
    maintenance.cleanup.mockImplementation(async (cwd: string) => { if (cwd === due) visited(); });
    const engine = fixture();
    try {
      await engine.start();
      await visitedDue;
      expect(maintenance.cleanup).toHaveBeenCalledExactlyOnceWith(due, expect.any(Function));
    } finally {
      release();
      await lane;
      await engine.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retires active owners before joining maintenance waiting on their mutation lane", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-shutdown-"));
    maintenance.workspaces = [storedWorkspace(root)];
    let release!: () => void;
    let entered!: () => void;
    const owned = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const mutation = mutations.withWorkspaceMutation(root, async () => { entered(); await held; });
    await owned;
    const admission = vi.spyOn(mutations, "withWorkspaceMutation");
    const engine = fixture();
    engine.agents.dispose.mockImplementation(async () => { release(); await mutation; });
    await engine.start();
    let stopping: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(admission).toHaveBeenCalledOnce());
      stopping = engine.stop();
      await vi.waitFor(() => expect(engine.agents.dispose).toHaveBeenCalledOnce());
    } finally {
      release();
      await stopping;
      await engine.stop();
      await mutation;
      await rm(root, { recursive: true, force: true });
    }
    expect(maintenance.cleanup).not.toHaveBeenCalled();
  });

  it("cancels queued maintenance without waiting for an unrelated Git operation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-queued-stop-"));
    maintenance.workspaces = [storedWorkspace(root)];
    let release!: () => void;
    let entered!: () => void;
    const owned = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const mutation = mutations.withWorkspaceGitMutation(root, async () => { entered(); await held; });
    await owned;
    const admission = vi.spyOn(mutations, "withWorkspaceMutation");
    const engine = fixture();
    let stopping: Promise<void> | undefined;
    try {
      await engine.start();
      await vi.waitFor(() => expect(admission).toHaveBeenCalledOnce());
      stopping = engine.stop();
      await vi.waitFor(() => expect(engine.local.stop).toHaveBeenCalledOnce());
      expect(maintenance.cleanup).not.toHaveBeenCalled();
    } finally {
      release();
      await mutation;
      await stopping;
      await engine.stop();
      await rm(root, { recursive: true, force: true });
    }
    expect(maintenance.cleanup).not.toHaveBeenCalled();
  });

  it.each([null, "organization-a"])("serves Local owner %s before legacy ACL cleanup finishes", async (organizationId) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-acls-"));
    maintenance.workspaces = [storedWorkspace(root, { organizationId })];
    const engine = fixture();
    let release!: () => void;
    maintenance.cleanup.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));
    const started = engine.start();
    try {
      await vi.waitFor(() => expect(maintenance.cleanup).toHaveBeenCalledOnce());
      expect(maintenance.transition).toHaveBeenCalledOnce();
      expect(engine.local.start).toHaveBeenCalledOnce();
      expect(engine.running).toBe(true);
    } finally {
      release();
      await started;
      await engine.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["Personal", "organization"])("serves %s Local before slow archive maintenance completes", async () => {
    const engine = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    maintenance.archiveRefs.mockReturnValue(held);
    const started = engine.start();
    try {
      await vi.waitFor(() => expect(maintenance.archiveRefs).toHaveBeenCalledOnce());
      expect(engine.local.start).toHaveBeenCalledOnce();
      expect(engine.running).toBe(true);
    } finally {
      release();
      await started;
      await engine.stop();
    }
  });

  it("looks for locks that a killed engine left before other maintenance, without holding readiness", async () => {
    const engine = fixture();
    let release!: () => void;
    maintenance.workspaces = [storedWorkspace("/unused/one")];
    maintenance.indexLocks.mockReturnValue(new Promise<void>((resolve) => { release = resolve; }));
    const started = engine.start();
    try {
      await vi.waitFor(() => expect(maintenance.indexLocks).toHaveBeenCalledOnce());
      const [roots, signal] = maintenance.indexLocks.mock.calls[0]!;
      expect([[...roots].includes("/unused/one"), signal]).toEqual([true, expect.any(AbortSignal)]);
      expect(engine.running).toBe(true);
      expect(maintenance.archiveRefs).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(maintenance.archiveRefs).toHaveBeenCalledOnce());
    } finally {
      release();
      await started;
      await engine.stop();
    }
  });

  it("goes on with other maintenance while drives don't answer the search for locks", async () => {
    const engine = fixture();
    maintenance.indexLocks.mockReturnValue(new Promise(() => {}));
    await engine.start();
    try { await vi.waitFor(() => expect(maintenance.archiveRefs).toHaveBeenCalledOnce(), { timeout: 10_000 }); } finally { await engine.stop(); }
  });

  it("refreshes Git's list in new workspaces from its start until it stops", async () => {
    const engine = fixture(), begins = () => { refreshIndexLater("ws_local", "/unused/one"); return stopIndexRefresh("ws_local") !== undefined; };
    expect(begins()).toBe(false);
    await engine.start();
    try { expect(begins()).toBe(true); } finally { await engine.stop(); }
    expect(begins()).toBe(false);
  });

  it.each([false, true])("starts automations with the engine and stops them with it (with no desktop: %s)", async (independent) => {
    const automations = { start: vi.fn(), stop: vi.fn() }, engine = Object.assign(fixture(), { automations, independent, mcpVaultSeeded: Promise.resolve() });
    Object.assign(engine.local, { replaceDesktopAuthority: vi.fn() });
    await engine.start();
    try { expect(automations.start).toHaveBeenCalledOnce(); } finally { await engine.stop(); }
    expect(automations.stop).toHaveBeenCalledOnce();
  });

  it("retires maintenance on shutdown before starting another repository scan", async () => {
    const engine = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    maintenance.archiveRefs.mockReturnValue(held);
    const started = engine.start();
    try {
      await vi.waitFor(() => expect(maintenance.archiveRefs).toHaveBeenCalledOnce());
      const stopped = engine.stop();
      release();
      await Promise.all([started, stopped]);
      expect(maintenance.branchRefs).not.toHaveBeenCalled();
      expect(engine.running).toBe(false);
    } finally {
      release();
      await started;
      await engine.stop();
    }
  });

  it.each(["Personal", "organization"])("starts %s Local with valid and malformed legacy process records", async () => {
    const dataRoot = await mkdtemp(path.join(os.tmpdir(), "zeros-startup-legacy-"));
    const previousDataDir = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = dataRoot;
    const engine = fixture();
    try {
      const generation = path.join(dataRoot, "sessions", "valid", "boundary", "generation");
      const valid = path.join(generation, "commands", "process-domain.json");
      await mkdir(path.dirname(valid), { recursive: true });
      const descriptor = JSON.stringify({
        version: 1, platform: "darwin", generation: "generation",
        markerPath: path.join(generation, "tools", "process-domain.marker"),
        policyPath: path.join(generation, "policy.json"), ownerUid: process.getuid?.() ?? 0,
        engine: { version: 1, pid: process.pid, uid: process.getuid?.() ?? 0, startSec: "1", startUsec: "0" },
        createdAt: 1,
      });
      await writeFile(valid, descriptor, { mode: 0o600 });
      const malformed = path.join(dataRoot, "sessions", "malformed", "boundary", "generation", "commands", "process-domain.json");
      await mkdir(path.dirname(malformed), { recursive: true });
      await writeFile(malformed, "not JSON", { mode: 0o600 });
      const host = {
        backend: "none" as const, probe: vi.fn(), prepare: vi.fn(),
        recoverStaleProcesses: vi.fn(async () => ({ discovered: 0, recovered: 0, active: 0, preserved: 0 })),
      };
      engine.executionBoundary = new RoutingExecutionBoundary({ host });

      await expect(engine.start()).resolves.toBeUndefined();
      expect(host.recoverStaleProcesses).toHaveBeenCalledOnce();
      expect(engine.local.start).toHaveBeenCalledOnce();
      expect(engine.running).toBe(true);
      expect(console.warn).toHaveBeenCalled();
      expect(await readFile(valid, "utf8")).toBe(descriptor);
      await engine.stop();
    } finally {
      if (previousDataDir === undefined) delete process.env.ZEROS_DATA_DIR;
      else process.env.ZEROS_DATA_DIR = previousDataDir;
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it("cannot publish readiness after mandatory process recovery fails", async () => {
    const engine = fixture();
    engine.executionBoundary.recoverStaleProcesses.mockRejectedValue(new Error("unretired process"));
    await expect(engine.start()).rejects.toThrow("unretired process");
    expect(engine.local.start).not.toHaveBeenCalled();
    expect(engine.running).toBe(false);
  });

  it("starts an independent OAuth gateway only after the first durable vault arrives", async () => {
    const engine = fixture();
    let seed!: () => void;
    Object.assign(engine, {
      independent: true, mcpVaultSeeded: new Promise<void>(resolve => { seed = resolve; }),
      importMcpServersOnce: vi.fn().mockResolvedValue(undefined),
      purgeRemovedMcpServers: vi.fn(), checkpointProfile: vi.fn(),
    });
    engine.local.replaceDesktopAuthority = vi.fn();
    try {
      await engine.start();
      await Promise.resolve();
      expect(engine.startGateway).not.toHaveBeenCalled();
      expect(engine.importMcpServersOnce).not.toHaveBeenCalled();
      seed();
      await engine.gatewayReloadChain;
      expect(engine.startGateway).toHaveBeenCalledOnce();
    } finally { seed(); await engine.stop(); }
  });

  it("publishes readiness while an MCP gateway backend is still connecting", async () => {
    const engine = fixture();
    let release = () => {};
    engine.startGateway = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    try {
      await engine.start();
      await vi.waitFor(() => expect(engine.startGateway).toHaveBeenCalledOnce());
      expect(engine.writePortFile).toHaveBeenCalledWith(39393);
      expect(engine.running).toBe(true);
    } finally {
      release();
      await engine.stop();
    }
  });

  it("retires a gateway whose backends finish connecting after shutdown", async () => {
    const backend = { name: "remote", url: "https://mcp.example.test", auth: "oauth" as const, source: "user" as const };
    const resolve = vi.spyOn(registry, "resolveMcpServers").mockReturnValue({ servers: [], sources: [], gatewayBackends: [backend], unavailable: [], warnings: [] });
    let connected = () => {};
    const start = vi.spyOn(McpGateway.prototype, "start").mockImplementation(() => new Promise<void>((done) => { connected = done; }));
    const stop = vi.spyOn(McpGateway.prototype, "stop").mockResolvedValue(undefined);
    const engine = Object.assign(fixture(), {
      startGateway: ZerosEngine.prototype["startGateway" as keyof ZerosEngine],
      ensureMcpCallback: vi.fn(() => ({})), ensureMcpVault: vi.fn(() => ({})), mcpClientOrigin: vi.fn(() => undefined),
      // An instance field the prototype-built fixture doesn't run: the Ask approver and Always allow.
      mcpGatewayOptions: () => ({}),
      agents: { revokeSessionTools: vi.fn(), dispose: vi.fn(), setGatewayServer: vi.fn() },
    });
    try {
      await engine.start();
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      await engine.stop();
      connected();
      await engine.gatewayReloadChain;
      expect(stop).toHaveBeenCalled();
      expect(engine.mcpGateway).toBeNull();
      expect(engine.agents.setGatewayServer).not.toHaveBeenCalled();
    } finally {
      connected();
      resolve.mockRestore();
      start.mockRestore();
      stop.mockRestore();
    }
  });

  it.each(["Personal", "organization"])("starts and stops %s Local", async () => {
    const engine = fixture();
    await engine.start();
    expect(engine.local.start).toHaveBeenCalledOnce();
    expect(engine.running).toBe(true);
    await engine.stop();
    expect(engine.scopedMcpGateways.stop).toHaveBeenCalledOnce();
    expect(engine.mcpCallback.stop).toHaveBeenCalledOnce();
    expect(engine.mcpHost.close).toHaveBeenCalledOnce();
    expect(engine.vaultConfirmation.close).toHaveBeenCalledOnce();
    expect(engine.launchedMcp.stop).toHaveBeenCalledOnce();
    expect(engine.organizationMcp.reset).toHaveBeenCalledOnce();
    expect(engine.running).toBe(false);
    expect(engine.workspace.stopDesignPreviews).toHaveBeenCalledOnce();
  });
});
