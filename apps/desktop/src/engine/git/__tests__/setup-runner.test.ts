// SetupManager — background setup-script runner. These tests use a FAKE
// PtyService (the real one spawns node-pty via the host subprocess) and drive
// the data/exit callbacks by hand to verify the rerun-race guard + the stale-run
// reconciliation, without launching a real shell.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  closeState,
  insertWorkspace,
  updateWorkspace,
  setWorkspaceMeta,
  getWorkspaceById,
  setStateRootForTesting,
} from "../state";
import { SetupManager, setupSessionId } from "../setup-runner";
import type { PtyService } from "../../pty/service";
import type { PreparedBoundary } from "../../agents/containment/types";
import type { Workspace } from "../types";
import * as repoScripts from "../../settings/repo-scripts";
import { WorkspaceService } from "../../workspace/service";

/** A minimal PtyService stand-in — SetupManager only calls has/kill/create. */
function fakePty() {
  const live = new Set<string>();
  const created: string[] = [];
  const killed: string[] = [];
  const wrapped: boolean[] = [];
  const scripts: boolean[] = [];
  const svc = {
    has: (id: string) => live.has(id),
    kill: (id: string) => {
      live.delete(id);
      killed.push(id);
    },
    create: (opts: {
      sessionId: string;
      resolvedCwd?: string;
      repositoryScript?: boolean;
      wrapSpawn?: (request: unknown) => unknown;
    }) => {
      live.add(opts.sessionId);
      created.push(opts.sessionId);
      wrapped.push(typeof opts.wrapSpawn === "function");
      scripts.push(opts.repositoryScript === true);
      return {
        sessionId: opts.sessionId,
        pid: 1,
        cwd: opts.resolvedCwd ?? "",
        cols: 80,
        rows: 24,
      };
    },
  };
  return { svc: svc as unknown as PtyService, created, killed, wrapped, scripts };
}

function sampleWorkspace(
  id: string,
  overrides: Partial<Workspace> = {},
): Workspace {
  const now = Date.now();
  return {
    id,
    repoSlug: "test-repo",
    repoRoot: "/tmp/test-repo",
    branch: `zeros/${id}`,
    baseBranch: "main",
    path: `/tmp/worktrees/test-repo/${id}`,
    status: "in-progress",
    createdAt: now,
    archivedAt: null,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: now,
    setupState: null,
    ...overrides,
  };
}

function preparedTestBoundary(): PreparedBoundary {
  return {
    wrapSpawn: (request: unknown) => request,
    trackProcessGroup: () => ({}) as never,
    revoke: async () => {},
    stopAndProve: async () => {},
  } as unknown as PreparedBoundary;
}

const testBoundaryFactory = async () => preparedTestBoundary();

describe("SetupManager", () => {
  let stateRoot: string;

  beforeEach(async () => {
    stateRoot = await mkdtemp(path.join(tmpdir(), "zeros-setup-test-"));
    setStateRootForTesting(stateRoot);
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    try {
      await rm(stateRoot, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it.each(["message", "setup"])("reports starting with %s first, then the real process and its exit", async first => {
    const workspaceId = "creating";
    insertWorkspace(sampleWorkspace(workspaceId, { setupState: "running" }));
    const { svc, created } = fakePty();
    let admit!: () => void, dispatch!: () => void;
    const held = new Promise<void>(resolve => { admit = resolve; });
    const queued = new Promise<void>(resolve => { dispatch = resolve; });
    const manager = new SetupManager(svc, () => {}, async () => { await held; return {}; }, testBoundaryFactory);
    const send = queued.then(() => manager.agentSetup(workspaceId, { automatic: { command: "make install" }, requests: 0 }));
    const start = () => manager.start({ workspaceId, command: "make install" });
    const pending = first === "setup" ? start() : undefined;
    dispatch();
    expect(await send).toMatchObject({ state: "starting", command: "make install" });
    const run = pending ?? start();
    admit();
    await run;
    expect(manager.agentSetup(workspaceId)).toMatchObject({ state: "running" });
    // A live run stays readable as such while creation's own run still waits.
    expect(manager.agentSetup(workspaceId, { automatic: { command: "make install" }, requests: 0 })).toEqual({ state: "running", command: "make install" });
    manager.handleExit(created[0]!, 9);
    const script = vi.spyOn(repoScripts, "resolveRepoScript").mockReturnValue("make install");
    try { expect(manager.agentSetup(workspaceId)).toMatchObject({ state: "failed", exitCode: 9 }); } finally { script.mockRestore(); }
  });

  it("stops mentioning a failed script once it has been removed", async () => {
    const id = "was-configured";
    insertWorkspace(sampleWorkspace(id));
    const { svc, created } = fakePty();
    const manager = new SetupManager(svc, () => {}, async () => ({}), testBoundaryFactory);
    await manager.start({ workspaceId: id, command: "make deps" });
    manager.handleExit(created[0]!, 8);
    const script = vi.spyOn(repoScripts, "resolveRepoScript").mockReturnValue("make deps");
    try {
      expect(manager.agentSetup(id)).toEqual({ state: "failed", exitCode: 8 });
      script.mockReturnValue("");
      expect(manager.agentSetup(id)).toBeUndefined();
    } finally { script.mockRestore(); }
  });

  it("only mentions a restored setup if the new checkout still has its own script", () => {
    const workspaceId = "restored";
    insertWorkspace(sampleWorkspace(workspaceId));
    const manager = new SetupManager(fakePty().svc, () => {});
    const script = vi.spyOn(repoScripts, "resolveRepoScript").mockReturnValue("make deps");
    try {
      expect(manager.agentSetup(workspaceId)).toBeUndefined();
      setWorkspaceMeta(workspaceId, "setup.restore.v1", "new");
      expect(manager.agentSetup(workspaceId)).toEqual({ state: "not_run" });
      script.mockReturnValue("");
      expect(manager.agentSetup(workspaceId, { automatic: { command: "stale install" }, requests: 0 })).toBeUndefined();
    } finally {
      script.mockRestore();
    }
  });

  it("does not leave agents waiting if creation setup fails before spawning", async () => {
    const workspaceId = "creating";
    insertWorkspace(sampleWorkspace(workspaceId, { setupState: "running" }));
    const manager = new SetupManager(fakePty().svc, () => {}, async () => { throw new Error("No shell"); }, testBoundaryFactory);
    await expect(manager.start({ workspaceId, command: "make install" })).rejects.toThrow("No shell");
    const script = vi.spyOn(repoScripts, "resolveRepoScript").mockReturnValue("make install");
    try { expect(manager.agentSetup(workspaceId)).toEqual({ state: "failed" }); } finally { script.mockRestore(); }
  });

  it("forgets the previous checkout's setup output and ignores stale restore buttons", async () => {
    const workspaceId = "restored";
    insertWorkspace(sampleWorkspace(workspaceId));
    const { svc, created, killed } = fakePty();
    const manager = new SetupManager(svc, () => {}, async () => ({}), testBoundaryFactory);
    const args = { workspaceId, command: "install" };
    await manager.start(args);
    manager.appendData(created[0]!, "installed");
    manager.handleExit(created[0]!, 0);
    updateWorkspace(workspaceId, { setupState: null });
    setWorkspaceMeta(workspaceId, "setup.restore.v1", "new");
    expect(manager.info(workspaceId)).toMatchObject({ state: null, command: null, log: "" });
    await manager.start({ ...args, setupRestoreId: "old" });
    expect(created).toHaveLength(1);
    await Promise.all([manager.start({ ...args, setupRestoreId: "new" }), manager.start({ ...args, setupRestoreId: "new" })]);
    expect(created).toHaveLength(2);
    await manager.start({ ...args, setupRestoreId: "new" });
    expect(killed).not.toContain(created[1]);
    expect(manager.info(workspaceId).state).toBe("running");
  });

  it("reports a restored setup that could not start without exposing the previous log", async () => {
    const workspaceId = "unavailable";
    insertWorkspace(sampleWorkspace(workspaceId));
    const { svc, created } = fakePty();
    const manager = new SetupManager(svc, () => {}, async () => { throw new Error("admission failed"); }, testBoundaryFactory);
    setWorkspaceMeta(workspaceId, "setup.restore.v1", "new");
    await expect(manager.start({ workspaceId, command: "install", setupRestoreId: "new" })).rejects.toThrow("admission failed");
    expect(created).toHaveLength(0);
    expect(manager.info(workspaceId)).toMatchObject({ state: "failed", log: "" });
  });

  it("reports rowless Local setup as busy during admission, execution and retirement", async () => {
    const op = "workspace.localSetupActivity";
    const workspaceId = "local:fixture";
    const workspace = new WorkspaceService(stateRoot);
    let finishAdmission!: (env: Record<string, string>) => void;
    const env = new Promise<Record<string, string>>((resolve) => { finishAdmission = resolve; });
    let finishRetirement!: () => void;
    const retired = new Promise<void>((resolve) => { finishRetirement = resolve; });
    const { svc } = fakePty();
    const manager = new SetupManager(
      svc,
      () => {},
      () => env,
      async () => ({ ...preparedTestBoundary(), stopAndProve: () => retired }),
    );
    workspace.setSetupActivityGetter(() => manager.hasRepositoryCodeAuthority());
    workspace.setRunActivityGetter(() => false);
    expect(workspace.isRemoteAllowed(op)).toBe(false);
    const read = () => workspace.handle(op, {});
    await expect(read()).resolves.toEqual({ running: false, runActions: false });
    const started = manager.start({
      workspaceId,
      command: "true",
      target: { cwd: stateRoot, repoRoot: stateRoot, baseBranch: "main" },
    });
    await expect(read()).resolves.toEqual({ running: true, runActions: false });
    finishAdmission({ PATH: "/usr/bin:/bin" });
    await started;
    await expect(read()).resolves.toEqual({ running: true, runActions: false });
    manager.handleExit(setupSessionId(workspaceId, 1), 0);
    await expect(read()).resolves.toEqual({ running: true, runActions: false });
    finishRetirement();
    await manager.proveWorkspaceBoundaryStopped(workspaceId);
    await expect(read()).resolves.toEqual({ running: false, runActions: false });
  });

  it("a superseded run's late exit/data can't clobber the new run (rerun race)", async () => {
    const wsId = "ws_aaa111-rose";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc, created, killed } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);

    // Run 1.
    await mgr.start({ workspaceId: wsId, command: "true" });
    const s1 = setupSessionId(wsId, 1);
    expect(created).toContain(s1);
    expect(getWorkspaceById(wsId)?.setupState).toBe("running");

    // Rerun → run 2. The old PTY is killed; the new run gets a fresh session id.
    await mgr.start({ workspaceId: wsId, command: "true" });
    const s2 = setupSessionId(wsId, 2);
    expect(killed).toContain(s1); // previous run's PTY was killed
    expect(created).toContain(s2);
    expect(getWorkspaceById(wsId)?.setupState).toBe("running");

    // The KILLED run 1 exits late (non-zero, as a killed process does) — it must
    // be IGNORED (its session id no longer matches the current entry).
    mgr.handleExit(s1, 137);
    expect(getWorkspaceById(wsId)?.setupState).toBe("running"); // NOT "failed"

    // Stale data for run 1 is dropped; data for the current run 2 is buffered.
    mgr.appendData(s1, "stale-from-killed-run\n");
    mgr.appendData(s2, "live-from-current-run\n");
    expect(mgr.info(wsId).log).toBe("live-from-current-run\n");

    // Run 2 finishes cleanly → "passed".
    mgr.handleExit(s2, 0);
    expect(getWorkspaceById(wsId)?.setupState).toBe("passed");
  });

  it("lets work that needs installed dependencies wait for a running setup", async () => {
    const wsId = "ws_ddd444-lily";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);
    expect(mgr.whenSettled(wsId)).toBeNull();
    await mgr.start({ workspaceId: wsId, command: "true" });
    let settled = false;
    const waiting = mgr.whenSettled(wsId)!.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    mgr.handleExit(setupSessionId(wsId, 1), 1);
    await waiting;
    expect(settled).toBe(true);
    expect(mgr.whenSettled(wsId)).toBeNull();
  });

  it("maps exit code to passed/failed for the current run", async () => {
    const wsId = "ws_bbb222-iris";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);
    await mgr.start({ workspaceId: wsId, command: "false" });
    mgr.handleExit(setupSessionId(wsId, 1), 1);
    expect(getWorkspaceById(wsId)?.setupState).toBe("failed");
  });

  it("prepares and applies a repo-code-task boundary before spawning setup", async () => {
    const wsId = "ws_bound1-cedar";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc, wrapped, scripts } = fakePty();
    const requests: Array<{
      executionId: string;
      cwd: string;
      workspaceRoot: string;
      repoRoot: string;
    }> = [];
    const boundary = {
      wrapSpawn: (request: unknown) => request,
      revoke: async () => {},
      stopAndProve: async () => {},
    } as unknown as PreparedBoundary;
    const mgr = new SetupManager(
      svc,
      () => {},
      async () => ({ PATH: "/bin" }),
      async (request) => {
        requests.push(request);
        return boundary;
      },
    );

    await mgr.start({ workspaceId: wsId, command: "pnpm install" });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      cwd: `/tmp/worktrees/test-repo/${wsId}`,
      workspaceRoot: `/tmp/worktrees/test-repo/${wsId}`,
      repoRoot: "/tmp/test-repo",
    });
    expect(requests[0]!.executionId).toMatch(/^repo-setup-/);
    expect(wrapped).toEqual([true]);
    // Setup scripts use sh syntax, so a fish or nushell login shell must not run them.
    expect(scripts).toEqual([true]);
  });

  it("publishes a starting setup's resolved authority before boundary admission finishes", async () => {
    const wsId = "ws_authority-setup";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    let releaseBoundary!: () => void;
    const boundaryGate = new Promise<void>((resolve) => {
      releaseBoundary = resolve;
    });
    let publishAuthority!: () => void;
    const authorityReady = new Promise<void>((resolve) => {
      publishAuthority = resolve;
    });
    const boundary = {
      wrapSpawn: (request: unknown) => request,
      revoke: async () => {},
      stopAndProve: async () => {},
    } as unknown as PreparedBoundary;
    const workspaceRoot = `/tmp/worktrees/test-repo/${wsId}`;
    const mgr = new SetupManager(
      svc,
      () => {},
      async () => ({ PATH: "/bin" }),
      async (request) => {
        request.onAuthorityResolved?.({
          registeredDesignAuthorityIdentity: "global-current",
          territoryContributions: [
            {
              workspaceRoot,
              grants: [workspaceRoot],
              full: true,
              identity: "local-current",
            },
          ],
        });
        publishAuthority();
        await boundaryGate;
        return boundary;
      },
    );
    const start = mgr.start({ workspaceId: wsId, command: "pnpm install" });

    try {
      await authorityReady;
      expect(mgr.registeredDesignAuthorityChanged("global-current")).toBe(
        false,
      );
      expect(mgr.registeredDesignAuthorityChanged("global-next")).toBe(true);
      expect(
        mgr.workspaceTerritoryChanged(workspaceRoot, "local-current"),
      ).toBe(false);
      expect(mgr.workspaceTerritoryChanged(workspaceRoot, "local-next")).toBe(
        true,
      );
    } finally {
      releaseBoundary();
      await start;
    }
  });

  it("a KILLED run never scores a pass — node-pty reports kill() as exitCode 0", async () => {
    // Verified against real node-pty: `p.kill()` → { exitCode: 0, signal: 1 }. A
    // verdict read off the code alone therefore called ANY killed install a PASS
    // — and "passed" is what fires onPassed, i.e. what starts the workspace's
    // run_on_create actions. An OOM-killed `pnpm install` would hand a dev server
    // a half-written node_modules and call it success.
    const wsId = "ws_eee555-fern";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    let passed = 0;
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);
    await mgr.start({
      workspaceId: wsId,
      command: "pnpm install",
      onPassed: () => passed++,
    });
    mgr.handleExit(setupSessionId(wsId, 1), 0, 9);
    expect(getWorkspaceById(wsId)?.setupState).toBe("failed");
    expect(passed).toBe(0);
  });

  it("a Rerun's kill-exit landing mid-start cannot score the OLD run", async () => {
    // The env build (`buildSetupCommandEnv`, up to 3s on a cold PATH probe) sits
    // between the kill and the new entry's registration. While the old entry was
    // still registered under its own session id it was NOT "superseded", so its
    // kill-exit reached handleExit, matched, read exitCode 0 as "passed" and fired
    // onPassed — launching run_on_create off an install that was just killed.
    // The fake above can't catch this because its kill() drives no exit; this one
    // kills the way node-pty does, from inside kill(), i.e. inside the window.
    const wsId = "ws_fff666-sage";
    insertWorkspace(sampleWorkspace(wsId));
    const live = new Set<string>();
    const created: string[] = [];
    let passed = 0;
    // Held indirectly so the fake can reach the manager it belongs to.
    const ref: { mgr?: SetupManager } = {};
    const svc = {
      has: (id: string) => live.has(id),
      kill: (id: string) => {
        live.delete(id);
        ref.mgr?.handleExit(id, 0, 1); // real node-pty shape for a kill()
      },
      create: (opts: { sessionId: string; resolvedCwd?: string }) => {
        live.add(opts.sessionId);
        created.push(opts.sessionId);
        return {
          sessionId: opts.sessionId,
          pid: 1,
          cwd: opts.resolvedCwd ?? "",
          cols: 80,
          rows: 24,
        };
      },
    } as unknown as PtyService;
    // Record every state the row is published with, not just the final one: the
    // old code recovered on the next line (start() sets "running" again), so the
    // damage was a transient verdict + an onPassed that already fired.
    const states: Array<string | null | undefined> = [];
    const mgr = new SetupManager(
      svc,
      () => {
        states.push(getWorkspaceById(wsId)?.setupState);
      },
      undefined,
      testBoundaryFactory,
    );
    ref.mgr = mgr;

    await mgr.start({
      workspaceId: wsId,
      command: "pnpm install",
      onPassed: () => passed++,
    });
    await mgr.start({
      workspaceId: wsId,
      command: "pnpm install",
      onPassed: () => passed++,
    });

    expect(created).toEqual([setupSessionId(wsId, 1), setupSessionId(wsId, 2)]);
    expect(getWorkspaceById(wsId)?.setupState).toBe("running");
    expect(passed).toBe(0); // the killed run must not have "passed"
    // The superseded run must produce NO verdict at all — not "passed", and not
    // "failed" either. Only the two "running" publications belong here.
    expect(states).toEqual(["running", "running"]);
  });

  it("reconcileStaleRuns marks a 'running' row orphaned by a restart as stopped", () => {
    const orphan = "ws_ccc333-lily";
    const done = "ws_ddd444-violet";
    insertWorkspace(sampleWorkspace(orphan, { setupState: "running" }));
    insertWorkspace(sampleWorkspace(done, { setupState: "passed" }));
    const { svc } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);

    mgr.reconcileStaleRuns();

    // The orphaned in-flight run reads as an interrupted ("stopped") run — the
    // Setup tab explains it instead of spinning forever…
    expect(getWorkspaceById(orphan)?.setupState).toBe("stopped");
    // …while a finished run's recorded state is left untouched.
    expect(getWorkspaceById(done)?.setupState).toBe("passed");
  });

  it("stop() kills the live PTY and records 'stopped', not 'failed'", async () => {
    const wsId = "ws_eee555-fern";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc, killed } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);

    await mgr.start({ workspaceId: wsId, command: "sleep 999" });
    const s1 = setupSessionId(wsId, 1);
    expect(getWorkspaceById(wsId)?.setupState).toBe("running");

    mgr.stop(wsId);
    expect(killed).toContain(s1);
    expect(getWorkspaceById(wsId)?.setupState).toBe("stopped");

    // The killed PTY's late exit (non-zero, as a killed process does) must keep
    // "stopped" — not flip it to "failed".
    mgr.handleExit(s1, 137);
    expect(getWorkspaceById(wsId)?.setupState).toBe("stopped");
    expect(mgr.info(wsId).state).toBe("stopped");
    const script = vi.spyOn(repoScripts, "resolveRepoScript").mockReturnValue("sleep 999");
    try { expect(mgr.agentSetup(wsId)).toEqual({ state: "stopped" }); } finally { script.mockRestore(); }
  });

  it("makes setup boundary teardown proof part of workspace lifecycle", async () => {
    const wsId = "ws_proof1-umber";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const boundary = {
      ...preparedTestBoundary(),
      stopAndProve: async () => {
        throw new Error("setup process domain is still populated");
      },
    } as PreparedBoundary;
    const mgr = new SetupManager(
      svc,
      () => {},
      undefined,
      async () => boundary,
    );
    await mgr.start({ workspaceId: wsId, command: "pnpm install" });
    svc.kill(setupSessionId(wsId, 1));
    mgr.handleExit(setupSessionId(wsId, 1), 137, 9);

    await expect(mgr.proveWorkspaceBoundaryStopped(wsId)).rejects.toThrow(
      /repository setup containment teardown was not proven/i,
    );
  });

  it("retries a transient teardown failure and releases the workspace authority hold", async () => {
    vi.useFakeTimers();
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const wsId = "ws_retry-proof-umber";
      insertWorkspace(sampleWorkspace(wsId));
      const { svc } = fakePty();
      const stopAndProve = vi
        .fn<PreparedBoundary["stopAndProve"]>()
        .mockRejectedValueOnce(new Error("temporary process-group race"))
        .mockResolvedValue(undefined);
      const boundary = {
        ...preparedTestBoundary(),
        stopAndProve,
      } as PreparedBoundary;
      const mgr = new SetupManager(
        svc,
        () => {},
        undefined,
        async () => boundary,
      );
      await mgr.start({ workspaceId: wsId, command: "pnpm install" });
      mgr.handleExit(setupSessionId(wsId, 1), 0);

      await expect(mgr.proveWorkspaceBoundaryStopped(wsId)).rejects.toThrow(
        /repository setup containment teardown was not proven/i,
      );
      expect(stopAndProve).toHaveBeenCalledOnce();
      expect(mgr.hasRepositoryCodeAuthority()).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(stopAndProve).toHaveBeenCalledTimes(2);
      await expect(
        mgr.proveWorkspaceBoundaryStopped(wsId),
      ).resolves.toBeUndefined();
      expect(mgr.hasRepositoryCodeAuthority()).toBe(false);
    } finally {
      diagnostic.mockRestore();
      vi.useRealTimers();
    }
  });

  it("globally revokes and proves every setup boundary before an owner-map change", async () => {
    const wsId = "ws_global1-cypress";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc, killed } = fakePty();
    const revoke = vi.fn(async () => {});
    const stopAndProve = vi.fn(async () => {});
    const boundary = {
      ...preparedTestBoundary(),
      revoke,
      stopAndProve,
    } as PreparedBoundary;
    const mgr = new SetupManager(
      svc,
      () => {},
      undefined,
      async () => boundary,
    );
    await mgr.start({ workspaceId: wsId, command: "pnpm install" });

    await mgr.stopAllAndProve();

    expect(killed).toEqual([setupSessionId(wsId, 1)]);
    expect(revoke).toHaveBeenCalledOnce();
    expect(stopAndProve).toHaveBeenCalledOnce();
    expect(getWorkspaceById(wsId)?.setupState).toBe("stopped");
  });

  it("retires only the setup boundary that depends on a changed managed workspace", async () => {
    const siblingId = "ws_scoped-setup-sibling";
    const targetId = "ws_scoped-setup-target";
    const sibling = sampleWorkspace(siblingId);
    const target = sampleWorkspace(targetId);
    insertWorkspace(sibling);
    insertWorkspace(target);
    const { svc, killed } = fakePty();
    const siblingStop = vi.fn(async () => {});
    const targetStop = vi.fn(async () => {});
    const mgr = new SetupManager(
      svc,
      () => {},
      undefined,
      async (request) =>
        ({
          ...preparedTestBoundary(),
          territoryContributions: [
            {
              workspaceRoot: request.workspaceRoot,
              grants: [request.workspaceRoot],
              full: true,
              identity: null,
            },
          ],
          stopAndProve:
            request.workspaceRoot === target.path ? targetStop : siblingStop,
        }) as PreparedBoundary,
    );
    await mgr.start({ workspaceId: siblingId, command: "pnpm install" });
    await mgr.start({ workspaceId: targetId, command: "pnpm install" });

    await mgr.stopForWorkspaceTerritoryAndProve(targetId, target.path);

    expect(killed).toEqual([setupSessionId(targetId, 2)]);
    expect(targetStop).toHaveBeenCalledOnce();
    expect(siblingStop).not.toHaveBeenCalled();
    expect(getWorkspaceById(siblingId)?.setupState).toBe("running");
    expect(getWorkspaceById(targetId)?.setupState).toBe("stopped");
  });

  it("retires a setup owned elsewhere when it explicitly includes the changed workspace", async () => {
    const ownerId = "ws_attached-setup-owner";
    const targetId = "ws_attached-setup-target";
    const owner = sampleWorkspace(ownerId);
    const target = sampleWorkspace(targetId);
    insertWorkspace(owner);
    insertWorkspace(target);
    const { svc, killed } = fakePty();
    const stopAndProve = vi.fn(async () => {});
    const mgr = new SetupManager(
      svc,
      () => {},
      undefined,
      async () =>
        ({
          ...preparedTestBoundary(),
          territoryContributions: [
            {
              workspaceRoot: owner.path,
              grants: [owner.path],
              full: true,
              identity: null,
            },
            {
              workspaceRoot: target.path,
              grants: [target.path],
              full: true,
              identity: null,
            },
          ],
          stopAndProve,
        }) as PreparedBoundary,
    );
    await mgr.start({ workspaceId: ownerId, command: "pnpm install" });

    await mgr.stopForWorkspaceTerritoryAndProve(targetId, target.path);

    expect(killed).toEqual([setupSessionId(ownerId, 1)]);
    expect(stopAndProve).toHaveBeenCalledOnce();
    expect(getWorkspaceById(ownerId)?.setupState).toBe("stopped");
  });

  it("retains a superseded setup teardown failure after the replacement start aborts", async () => {
    const wsId = "ws_global2-juniper";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    let envBuild = 0;
    const envBuilder = vi.fn(async () => {
      envBuild += 1;
      if (envBuild === 2) throw new Error("replacement env failed");
      return { PATH: "/usr/bin:/bin" };
    });
    const failedBoundary = {
      ...preparedTestBoundary(),
      stopAndProve: async () => {
        throw new Error("superseded setup domain is still populated");
      },
    } as PreparedBoundary;
    const mgr = new SetupManager(
      svc,
      () => {},
      envBuilder,
      async () => failedBoundary,
    );
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await mgr.start({ workspaceId: wsId, command: "pnpm install" });
      await expect(
        mgr.start({ workspaceId: wsId, command: "pnpm install" }),
      ).rejects.toThrow(/replacement env failed/i);
      await vi.waitFor(() => expect(diagnostic).toHaveBeenCalled());

      expect(mgr.hasRepositoryCodeAuthority()).toBe(true);
      expect(mgr.registeredDesignAuthorityChanged(null)).toBe(true);
      await expect(mgr.stopAllAndProve()).rejects.toThrow(
        /setup boundaries were not all proven stopped/i,
      );
    } finally {
      diagnostic.mockRestore();
    }
  });

  it("reports an unproven boundary teardown when PTY creation fails", async () => {
    const wsId = "ws_spawn1-willow";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const spawnError = new Error("node-pty create failed");
    const failingPty = {
      ...svc,
      create: () => {
        throw spawnError;
      },
    } as unknown as PtyService;
    const boundary = {
      ...preparedTestBoundary(),
      stopAndProve: async () => {
        throw new Error("setup process domain is still populated");
      },
    } as PreparedBoundary;
    const mgr = new SetupManager(
      failingPty,
      () => {},
      undefined,
      async () => boundary,
    );

    await expect(
      mgr.start({ workspaceId: wsId, command: "pnpm install" }),
    ).rejects.toMatchObject({
      name: "AggregateError",
      errors: expect.arrayContaining([spawnError]),
    });
    expect(getWorkspaceById(wsId)?.setupState).toBe("failed");
  });

  it("stop() during environment resolution cancels the pending setup spawn", async () => {
    const wsId = "ws_stop01-moss";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc, created } = fakePty();
    let releaseEnv = (_env: Record<string, string>) => {};
    const envPending = new Promise<Record<string, string>>((resolve) => {
      releaseEnv = resolve;
    });
    const mgr = new SetupManager(
      svc,
      () => {},
      async () => envPending,
      testBoundaryFactory,
    );

    const starting = mgr.start({
      workspaceId: wsId,
      command: "pnpm install",
    });
    mgr.stop(wsId);
    releaseEnv({ PATH: "/bin" });
    await starting;

    expect(created).toEqual([]);
    expect(getWorkspaceById(wsId)?.setupState).toBe("stopped");
    expect(mgr.info(wsId).state).toBe("stopped");
  });

  it("retains failed teardown proof when Stop lands after boundary admission", async () => {
    const wsId = "ws_stop02-pine";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    let releaseBoundary = () => {};
    const boundaryGate = new Promise<void>((resolve) => {
      releaseBoundary = resolve;
    });
    const stopAndProve = vi.fn(async () => {
      throw new Error("cancelled setup domain is still populated");
    });
    const boundaryFactory = vi.fn(async () => {
      await boundaryGate;
      return {
        ...preparedTestBoundary(),
        stopAndProve,
      } as PreparedBoundary;
    });
    const mgr = new SetupManager(
      svc,
      () => {},
      async () => ({ PATH: "/bin" }),
      boundaryFactory,
    );

    const starting = mgr.start({
      workspaceId: wsId,
      command: "pnpm install",
    });
    await vi.waitFor(() => expect(boundaryFactory).toHaveBeenCalledOnce());
    mgr.stop(wsId);
    releaseBoundary();

    await expect(starting).rejects.toThrow(/cancelled setup domain/i);
    await expect(mgr.stopAllAndProve()).rejects.toThrow(
      /automatic recovery is still retrying/i,
    );
    expect(mgr.hasRepositoryCodeAuthority()).toBe(true);
  });

  it("stop() after the run finished is a no-op (doesn't clobber the result)", async () => {
    const wsId = "ws_fff666-sage";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);

    await mgr.start({ workspaceId: wsId, command: "true" });
    const s1 = setupSessionId(wsId, 1);
    svc.kill(s1); // simulate natural exit removing the live PTY
    mgr.handleExit(s1, 0);
    expect(getWorkspaceById(wsId)?.setupState).toBe("passed");

    mgr.stop(wsId);
    expect(getWorkspaceById(wsId)?.setupState).toBe("passed");
  });

  it("runs a ROWLESS target (the trunk / 'main') with in-memory state", async () => {
    const localId = "local:test-repo";
    const { svc, created } = fakePty();
    const changedWorkspaceIds: Array<string | null> = [];
    const mgr = new SetupManager(
      svc,
      (workspaceId) => {
        changedWorkspaceIds.push(workspaceId);
      },
      undefined,
      testBoundaryFactory,
    );

    // No workspace row — without a target this is a no-op…
    await mgr.start({ workspaceId: localId, command: "true" });
    expect(created).toHaveLength(0);

    // …with a target it runs in the repo root and tracks state in memory.
    await mgr.start({
      workspaceId: localId,
      command: "true",
      target: {
        cwd: "/tmp/test-repo",
        repoRoot: "/tmp/test-repo",
        baseBranch: "",
      },
    });
    const s1 = setupSessionId(localId, 1);
    expect(created).toContain(s1);
    expect(mgr.info(localId).state).toBe("running");

    mgr.appendData(s1, "installing…\n");
    mgr.handleExit(s1, 0);
    expect(mgr.info(localId)).toMatchObject({
      state: "passed",
      log: "installing…\n",
    });

    // Stop on a rowless run records "stopped" the same way.
    await mgr.start({
      workspaceId: localId,
      command: "sleep 999",
      target: {
        cwd: "/tmp/test-repo",
        repoRoot: "/tmp/test-repo",
        baseBranch: "",
      },
    });
    mgr.stop(localId);
    expect(mgr.info(localId).state).toBe("stopped");
    expect(changedWorkspaceIds.length).toBeGreaterThan(0);
    expect(changedWorkspaceIds.every((id) => id === null)).toBe(true);
  });

  it("onPassed fires once, only when the run that registered it PASSES", async () => {
    const wsId = "ws_pass01-rose";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const mgr = new SetupManager(svc, () => {}, undefined, testBoundaryFactory);
    let fired = 0;
    const onPassed = () => {
      fired += 1;
    };

    // A FAILING run never fires it (run-on-create must not start a dev
    // server on a broken install).
    await mgr.start({ workspaceId: wsId, command: "pnpm i", onPassed });
    mgr.handleExit(setupSessionId(wsId, 1), 1);
    expect(fired).toBe(0);

    // A passing run fires exactly once.
    await mgr.start({ workspaceId: wsId, command: "pnpm i", onPassed });
    mgr.handleExit(setupSessionId(wsId, 2), 0);
    expect(fired).toBe(1);

    // A later manual rerun (no onPassed) doesn't re-fire the old callback.
    await mgr.start({ workspaceId: wsId, command: "pnpm i" });
    mgr.handleExit(setupSessionId(wsId, 3), 0);
    expect(fired).toBe(1);
  });

  it("shows a post-create note above the setup output, with or without a setup run", async () => {
    const wsId = "ws_note11-fern";
    insertWorkspace(sampleWorkspace(wsId));
    const { svc } = fakePty();
    const changes: Array<string | null> = [];
    const mgr = new SetupManager(svc, (id) => changes.push(id), undefined, testBoundaryFactory);

    mgr.recordNote(wsId, "Submodules: 0 fetched, 1 skipped, 0 failed.\r\n\r\n");
    expect(changes).toEqual([wsId]);
    expect(mgr.info(wsId)).toMatchObject({
      state: null,
      command: null,
      log: "Submodules: 0 fetched, 1 skipped, 0 failed.\r\n\r\n",
    });

    await mgr.start({ workspaceId: wsId, command: "pnpm i" });
    const session = setupSessionId(wsId, 1);
    mgr.appendData(session, "installed\r\n");
    // The renderer appends only exact extensions; the note stays a stable prefix.
    expect(mgr.info(wsId).log).toBe(
      "Submodules: 0 fetched, 1 skipped, 0 failed.\r\n\r\ninstalled\r\n",
    );
    mgr.handleExit(session, 1);
    expect(mgr.info(wsId)).toMatchObject({ state: "failed", command: "pnpm i" });
  });
});
