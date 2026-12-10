import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  status: "stopped",
  operation: "",
  listeners: new Set<() => void>(),
  connect: vi.fn(async () => { throw new Error("connect should not run"); }),
  /** The status a catalog read of the workspace returns. */
  read: "",
  refresh: vi.fn(async () => {}),
}));
vi.mock("../../cloud-v2", () => ({ connectCloudV2Workspace: mocks.connect }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  acceptCloudEngineWorkspace: vi.fn(),
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceOwnerGeneration: () => 1,
  cloudWorkspaceStopVersion: () => 0,
  subscribeCloudWorkspaces: (listener: () => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
  isCloudWorkspaceLifecyclePending: (doc: { status: string } | undefined) => ["stopping", "waking", "provisioning", "setting_up"].includes(doc?.status ?? ""),
  cloudWorkspaceDocument: () => ({ status: mocks.status, capabilities: { canWrite: true }, deletedAt: null }),
  canReadCloudWorkspace: () => !["deleting", "deleted"].includes(mocks.status),
  refreshCloudWorkspace: mocks.refresh,
  cloudWorkspaceLifecycleTask: (_target: unknown, operation: string) => mocks.operation === operation ? new Promise(() => {}) : undefined,
}));

import { openCloudV2Runtime } from "../open-cloud-v2-runtime";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
beforeEach(() => {
  mocks.status = "stopped"; mocks.operation = ""; mocks.read = ""; mocks.connect.mockClear(); mocks.listeners.clear();
  mocks.refresh.mockReset().mockImplementation(async () => { if (mocks.read) publish(mocks.read); });
});
/** The catalog's pushed state changes (catalog hint, then its document read). */
const publish = (status: string) => { mocks.status = status; for (const listener of [...mocks.listeners]) listener(); };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("opening a cloud v2 workspace", () => {
  it("never starts a stopped VM for a passive warm-up; an explicit open asks for a ticket", async () => {
    await expect(openCloudV2Runtime(target)).rejects.toThrow("stopped");
    expect(mocks.connect).not.toHaveBeenCalled();
    await expect(openCloudV2Runtime(target, { wake: true })).rejects.toThrow("connect should not run");
    expect(mocks.connect).toHaveBeenCalledOnce();
  });
  it.each(["archiving", "archived", "deleting", "deleted", "failed", "error"])("never acquires a wake ticket for a %s workspace", async status => {
    mocks.status = status;
    await expect(openCloudV2Runtime(target, { wake: true })).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it.each(["stop", "archive", "delete"])("does not acquire a wake ticket before the pending %s response updates the catalog", async operation => {
    mocks.status = "ready"; mocks.operation = operation;
    await expect(openCloudV2Runtime(target, { wake: true })).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("checks cancellation before asking the control plane to start the VM", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(openCloudV2Runtime(target, { wake: true, signal: controller.signal })).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it.each(["waking", "provisioning", "setting_up"])("waits with no request while the VM is %s, then dials once when the running state is pushed", async status => {
    mocks.status = status;
    const opening = openCloudV2Runtime(target);
    await settle();
    publish("setting_up");
    await settle();
    // Before: the passive open asked for a ticket at once and held a relay socket to the starting VM.
    expect(mocks.connect).not.toHaveBeenCalled();
    publish("ready");
    await expect(opening).rejects.toThrow("connect should not run");
    expect(mocks.connect).toHaveBeenCalledOnce();
  });
  it("fails locally with no request when a starting or stopping VM ends stopped", async () => {
    mocks.status = "stopping";
    const opening = openCloudV2Runtime(target);
    await settle();
    publish("stopped");
    await expect(opening).rejects.toThrow("stopped");
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("reads the catalog itself, a bounded few times, when no state is pushed (a hidden window or a lost push)", async () => {
    vi.useFakeTimers();
    try {
      mocks.status = "waking";
      const opening = openCloudV2Runtime(target);
      const outcome = opening.then(() => "opened", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(9_999);
      // Before: no read at all, so the open failed "did not start in time" after three minutes though the VM was ready.
      expect(mocks.refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.refresh).toHaveBeenCalledOnce();
      // Each read that shows no change waits longer before the next.
      await vi.advanceTimersByTimeAsync(19_999);
      expect(mocks.refresh).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.refresh).toHaveBeenCalledTimes(2);
      // A pushed change restarts the wait for the next read.
      publish("setting_up");
      await vi.advanceTimersByTimeAsync(9_999);
      expect(mocks.refresh).toHaveBeenCalledTimes(2);
      mocks.read = "ready";
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.refresh).toHaveBeenCalledTimes(3);
      expect(await outcome).toBe("connect should not run");
      expect(mocks.connect).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("stops reading once the open has moved on, even if its last read was still out", async () => {
    vi.useFakeTimers();
    try {
      let answer!: () => void;
      mocks.refresh.mockImplementation(() => new Promise<void>(resolve => { answer = resolve; }));
      mocks.status = "waking";
      const outcome = openCloudV2Runtime(target).then(() => "opened", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.refresh).toHaveBeenCalledOnce();
      publish("ready");
      expect(await outcome).toBe("connect should not run");
      // A later wake (another Mac, or an explicit open) starts the VM again before the old read answers.
      publish("waking");
      answer();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      // Before: the finished open kept reading every 20 to 60 s.
      expect(mocks.refresh).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("keeps backing off through pushes that do not change the state, such as setup progress", async () => {
    vi.useFakeTimers();
    try {
      mocks.status = "setting_up";
      const opening = openCloudV2Runtime(target, {});
      void opening.catch(() => {});
      for (let second = 5; second <= 75; second += 5) {
        await vi.advanceTimersByTimeAsync(5_000);
        if (second % 15 === 0) publish("setting_up");
      }
      // Reads at 10, 30 and 70 s. Before: each push restarted the 10 s wait, so a read followed every push.
      expect(mocks.refresh).toHaveBeenCalledTimes(3);
      publish("stopped");
      await expect(opening).rejects.toThrow("stopped");
    } finally { vi.useRealTimers(); }
  });
  it("dials at once when an explicit open joins the waiting passive open while the VM starts", async () => {
    mocks.status = "waking";
    const dialNow = new AbortController();
    const opening = openCloudV2Runtime(target, { dialNow: dialNow.signal });
    await settle();
    expect(mocks.connect).not.toHaveBeenCalled();
    dialNow.abort();
    await expect(opening).rejects.toThrow("connect should not run");
    expect(mocks.connect).toHaveBeenCalledOnce();
  });
  it("keeps waiting out a stop when an explicit open joins, and then fails locally", async () => {
    mocks.status = "stopping";
    const dialNow = new AbortController();
    const opening = openCloudV2Runtime(target, { dialNow: dialNow.signal });
    await settle();
    // Before: it dialed into the stopping VM and its readers got the control plane's 409.
    dialNow.abort();
    await settle();
    expect(mocks.connect).not.toHaveBeenCalled();
    publish("stopped");
    await expect(opening).rejects.toThrow("stopped");
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("an explicit open waits out an idle stop, then asks for its wake ticket", async () => {
    mocks.status = "stopping";
    const opening = openCloudV2Runtime(target, { wake: true });
    await settle();
    // Before: it failed at once, "not available for new work".
    expect(mocks.connect).not.toHaveBeenCalled();
    publish("stopped");
    await expect(opening).rejects.toThrow("connect should not run");
    expect(mocks.connect).toHaveBeenCalledOnce();
  });
  it("an explicit open never waits out a Stop asked on this Mac", async () => {
    mocks.status = "stopping"; mocks.operation = "stop";
    await expect(openCloudV2Runtime(target, { wake: true })).rejects.toThrow("not available for new work");
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("an explicit open still asks for its ticket at once while the VM starts", async () => {
    mocks.status = "waking";
    await expect(openCloudV2Runtime(target, { wake: true })).rejects.toThrow("connect should not run");
    expect(mocks.connect).toHaveBeenCalledOnce();
  });
});
