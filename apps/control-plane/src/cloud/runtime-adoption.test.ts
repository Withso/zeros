import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeAdoption } from "./runtime-adoption.js";
import type { RuntimeHandoff, RuntimeHandoffStore } from "./runtime-handoff-store.js";
import type { CloudV2Store } from "./store.js";

function handoff(state: RuntimeHandoff["state"], now: number, overrides: Partial<RuntimeHandoff> = {}): RuntimeHandoff {
  return { workspace_id: randomUUID(), id: randomUUID(), sandbox_id: "bx_fixture1234", token_hash: Buffer.alloc(32, 1),
    creator_user_id: randomUUID(), old_boot_id: randomUUID(), next_boot_id: randomUUID(), rollback_boot_id: randomUUID(),
    instance_id: randomUUID(), prior_rollback_boot_id: null, rollback_attempt: state === "rolling_back" ? 1 : 0, completed_at: null,
    previous_sha256: "a".repeat(64), target_sha256: "b".repeat(64), access_epoch: "1", login_revision: "1", stop_generation: "0",
    worker_generation: "7", state, environment_boot_id: null, environment_report: null,
    updated_at: new Date(now), expires_at: new Date(now + 120_000), ...overrides };
}

/** A clock that only moves when the adoption sleeps, so a deadline is reached by polling alone. */
function clock() {
  let now = Date.parse("2026-12-09T13:15:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const sleeps: number[] = [];
  return { now: () => now, sleeps, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
}

function adoption(handoffs: Partial<RuntimeHandoffStore>, sleep: (ms: number) => Promise<void>) {
  const store = { get: async () => ({ id: randomUUID() }), accessEpoch: async () => "1", loginRevision: async () => "1" } as unknown as CloudV2Store;
  const compute = { execLong: vi.fn(async () => ({ exitCode: 0, stdout: "started", stderr: "", timedOut: false })) };
  return new RuntimeAdoption({ handoffs: handoffs as RuntimeHandoffStore, store, compute,
    runtimeForWorkspace: async () => ({ sha256: "b".repeat(64), url: async () => "https://fixture.example.test/runtime.tar.gz" }), sleep });
}

describe("runtime adoption observation", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("backs off its handoff reads while a private boot stays silent, instead of reading every 250 ms", async () => {
    const time = clock();
    const rolling = handoff("rolling_back", time.now(), { expires_at: new Date(time.now() + 60_000) });
    const get = vi.fn(async () => rolling);
    const subject = adoption({ get, pending: async () => [rolling], expireLapsed: async () => true }, time.sleep);
    try {
      await subject.tick();
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(rolling.expires_at.getTime()));
      await vi.waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(1));
    } finally { subject.close(); }
    // A minute of a silent boot cost 240 reads per handoff on Alpha (2026-12-09). The first poll stays prompt.
    expect(time.sleeps[0]).toBe(250);
    expect(Math.max(...time.sleeps)).toBeLessThanOrEqual(2_000);
    expect(get.mock.calls.length).toBeLessThanOrEqual(40);
  });

  it("retires a handoff whose bound has passed instead of observing it again at every tick", async () => {
    const time = clock();
    const expired = handoff("rolling_back", time.now() - 180_000, { expires_at: new Date(time.now() - 60_000) });
    const expireLapsed = vi.fn(async () => true);
    const subject = adoption({ get: async () => expired, pending: async () => [expired], expireLapsed }, time.sleep);
    try {
      await subject.tick();
      await vi.waitFor(() => expect(expireLapsed).toHaveBeenCalledWith(expired.id));
    } finally { subject.close(); }
    expect(time.sleeps).toEqual([]);
  });
});

describe("live runtime updates", () => {
  const TOKEN = "zw2w_fixture", BOOT = randomUUID();
  function subject(liveUpdates?: boolean) {
    const workspace = { id: randomUUID(), state: "running", executionMode: "legacy" };
    const store = { workerSession: async () => workspace } as unknown as CloudV2Store;
    const compute = { execLong: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false })) };
    const prepared = handoff("prepared", Date.now(), { workspace_id: workspace.id, old_boot_id: BOOT });
    const handoffs = { runtime: vi.fn(async () => "a".repeat(64)), prepare: vi.fn(async () => prepared), cancel: vi.fn(async () => true),
      commit: vi.fn(async () => true), inspect: vi.fn(async () => prepared), expireUnactivated: vi.fn(async () => false) };
    const adoption = new RuntimeAdoption({ handoffs: handoffs as unknown as RuntimeHandoffStore, store, compute,
      runtimeForWorkspace: async () => ({ sha256: "b".repeat(64), url: async () => "https://fixture.example.test/runtime.tar.gz" }),
      ...(liveUpdates === undefined ? {} : { liveUpdates }) });
    return { adoption, handoffs, compute, prepared, workspace };
  }
  const prepare = { op: "prepare", instanceId: randomUUID(), revision: "1", generation: 1 } as const;

  it("keeps a projectless parent on its boot pin until wake", async () => {
    const f = subject();
    Object.assign(f.workspace, { botParent: { projectless: true } });
    expect(await f.adoption.request(TOKEN, BOOT, prepare)).toEqual({ status: "unavailable" });
    expect(f.handoffs.prepare).not.toHaveBeenCalled();
    expect(f.compute.execLong).not.toHaveBeenCalled();
  });

  it("offers a running worker on an older pin its target by default", async () => {
    const f = subject();
    expect(await f.adoption.request(TOKEN, BOOT, { op: "status" })).toEqual({ status: "target", sha256: "b".repeat(64) });
    expect(await f.adoption.request(TOKEN, BOOT, prepare)).toMatchObject({ status: "prepared" });
  });

  it("offers no live handoff when turned off, so the pin is only installed at a later wake", async () => {
    const f = subject(false);
    expect(await f.adoption.request(TOKEN, BOOT, { op: "status" })).toEqual({ status: "unavailable" });
    expect(await f.adoption.request(TOKEN, BOOT, prepare)).toEqual({ status: "unavailable" });
    expect(await f.adoption.request(TOKEN, BOOT, { op: "commit", id: f.prepared.id, revision: "1", generation: 1 })).toEqual({ status: "unavailable" });
    expect(f.handoffs.runtime).not.toHaveBeenCalled();
    expect(f.handoffs.prepare).not.toHaveBeenCalled();
    expect(f.handoffs.commit).not.toHaveBeenCalled();
    expect(f.compute.execLong).not.toHaveBeenCalled();
  });

  it("still answers a handoff already in flight when turned off, so its worker can cancel or finish it", async () => {
    const f = subject(false);
    expect(await f.adoption.request(TOKEN, BOOT, { op: "status", id: f.prepared.id })).toEqual({ status: "activating", id: f.prepared.id });
    expect(await f.adoption.request(TOKEN, BOOT, { op: "cancel", id: f.prepared.id })).toEqual({ status: "cancelled", id: f.prepared.id });
  });
});
