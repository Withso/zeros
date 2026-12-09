import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CloudEnvironments } from "./environment-store.js";
import { CloudV2Store } from "./store.js";
import { RuntimeHandoffStore } from "./runtime-handoff-store.js";
import { PROCESS_LEASE_HOLDERS, ProcessLease } from "./process-lease.js";
import { RuntimeAdoption } from "./runtime-adoption.js";
import { Hono } from "hono";
import { HttpError } from "../authz.js";
import { createCloudV2WorkerRoutes } from "./worker-routes.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("private runtime handoff", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 }); });
  beforeEach(() => resetMigratedTestDatabase(pool));
  afterAll(() => pool.end());
  async function fixture(environment = true) {
    const org = randomUUID(), creator = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [creator, `${creator}@example.test`]);
    await grantTestPro(pool, creator);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,false,true)", [org, `org-${org}`, creator]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, creator]);
    const environments = new CloudEnvironments(pool, { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } },
      async () => ({ repositoryId: "42", assertCurrent: async () => {}, assertReadable: async () => {} }));
    const saved = environment ? await environments.patch(org, creator, "42", "fixture/repo", { expectedRevision: 0, variables: { APP_VALUE: "synthetic-only" } }) : undefined;
    const store = new CloudV2Store(pool), updates = new RuntimeHandoffStore(pool);
    const workspace = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: creator,
      name: "Runtime", repository: "fixture/repo", sourceRepositoryId: "42", branch: "workspace/one", baseBranch: "main", computerBuildId: null });
    await pool.query("UPDATE cloud_v2_workspaces SET boat_sandbox_id='bx_fixture1234' WHERE id=$1", [workspace.id]);
    const token = await store.rotateWorkerToken(workspace.id), boot = randomUUID();
    await store.beginWorkerHello(token, boot); await store.acceptWorkerHello(token, boot);
    if (saved) await environments.report(token, boot, { versionId: saved.versionId!, sequence: 2, state: "ready" });
    await updates.recordRuntime(token, boot, "a".repeat(64));
    const current = (await store.workerSession(token, boot))!;
    const prepared = await updates.prepare(token, boot, { target: "b".repeat(64), instanceId: randomUUID(), revision: current.loginRevision, generation: 7 });
    expect(prepared).not.toBeNull();
    const h = prepared!;
    const commit = () => updates.commit(token, boot, h.id, current.loginRevision, 7, h.target_sha256);
    const state = () => store.get(workspace.id, creator);
    return { org, creator, store, updates, workspace, token, boot, saved, h, commit, state };
  }

  it("keeps the catalog running while fresh seed and services privately settle, then promotes atomically", async () => {
    const f = await fixture(), before = await f.state();
    expect(await f.commit()).toBe(true);
    expect(await f.updates.activate(f.token, f.h.id)).toMatchObject({ state: "activating" });
    expect(await f.updates.privateBoot(f.token, f.h.id, f.h.next_boot_id, f.h.target_sha256)).not.toBeNull();
    expect(await f.store.workerSession(f.token, f.h.next_boot_id)).toBeNull();
    expect(await f.state()).toEqual(before);
    expect(await f.updates.promote(f.token, f.h.id, f.h.next_boot_id)).toBe(false);
    await f.updates.environment(f.token, f.h.id, f.h.next_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "ready" });
    expect(await f.state()).toEqual(before);
    expect((await pool.query("SELECT ready_boot_id FROM cloud_workspace_environment_pins WHERE workspace_id=$1", [f.workspace.id])).rows[0].ready_boot_id).toBe(f.boot);
    expect(await f.updates.promote(f.token, f.h.id, f.h.next_boot_id)).toBe(true);
    expect(await f.state()).toEqual(before);
    expect(await f.store.workerSession(f.token, f.boot)).toBeNull();
    expect(await f.store.workerSession(f.token, f.h.next_boot_id)).not.toBeNull();
    expect(await f.updates.promote(f.token, f.h.id, f.h.next_boot_id)).toBe(true);
    expect(await f.updates.runtime(f.token, f.h.next_boot_id)).toBe(f.h.target_sha256);
  });

  it("rolls back a failed private boot without failing the workspace or reusing its seed proof", async () => {
    const f = await fixture(), before = await f.state();
    expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    await f.updates.environment(f.token, f.h.id, f.h.next_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "failed", errorCode: "cloud_environment_seed_uncertain" });
    expect(await f.state()).toEqual(before);
    expect(await f.updates.rollback(f.h.id)).toMatchObject({ state: "rolling_back" });
    expect(await f.updates.privateBoot(f.token, f.h.id, f.h.next_boot_id)).toBeNull();
    expect(await f.updates.promote(f.token, f.h.id, f.h.rollback_boot_id)).toBe(false);
    await f.updates.environment(f.token, f.h.id, f.h.rollback_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "ready" });
    expect(await f.updates.promote(f.token, f.h.id, f.h.rollback_boot_id)).toBe(true);
    expect(await f.updates.runtime(f.token, f.h.rollback_boot_id)).toBe(f.h.previous_sha256);
    expect(await f.state()).toEqual(before);
  });

  it("shares one two-minute foreground bound across commitment, activation and rollback", async () => {
    const f = await fixture(); expect(await f.commit()).toBe(true);
    const committed = (await f.updates.get(f.h.id))!;
    expect(committed.expires_at.getTime() - committed.updated_at.getTime()).toBeLessThanOrEqual(120_000);
    await f.updates.activate(f.token, f.h.id);
    const activated = (await f.updates.get(f.h.id))!;
    expect(activated.expires_at).toEqual(committed.expires_at);
    const first = (await f.updates.rollback(f.h.id))!;
    expect(first.expires_at).toEqual(committed.expires_at);
    await f.updates.environment(f.token, f.h.id, first.rollback_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "failed", errorCode: "cloud_environment_seed_uncertain" });
    const second = (await f.updates.rollback(f.h.id))!;
    expect(second.rollback_boot_id).not.toBe(first.rollback_boot_id);
    expect(second.expires_at).toEqual(committed.expires_at);
  });

  it("cannot extend the recovery window after it expires", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    await pool.query("UPDATE cloud_worker_runtime_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.h.id]);
    expect(await f.updates.rollback(f.h.id)).toBeNull();
    expect(await f.updates.privateBoot(f.token, f.h.id, f.h.next_boot_id)).toBeNull();
  });

  it("keeps the rollback reserve when activation admission arrives late", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true);
    await pool.query("UPDATE cloud_worker_runtime_handoffs SET expires_at=clock_timestamp()+interval '45 seconds' WHERE id=$1", [f.h.id]);
    expect(await f.updates.activate(f.token, f.h.id)).toBeNull();
    expect(await f.updates.cancel(f.token, f.h.id, f.boot)).toBe(true);
    expect((await f.state()).state).toBe("running");
  });

  it("does not grant a new recovery window to a legacy activation that already exhausted the bound", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    await pool.query("UPDATE cloud_worker_runtime_handoffs SET updated_at=clock_timestamp()-interval '3 minutes',expires_at=clock_timestamp()+interval '7 minutes' WHERE id=$1", [f.h.id]);
    expect(await f.updates.rollback(f.h.id)).toBeNull();
    expect(await f.updates.privateBoot(f.token, f.h.id, f.h.next_boot_id)).toBeNull();
    expect(await f.store.workerSession(f.token, f.h.next_boot_id, { id: f.h.id, sha256: f.h.target_sha256 })).toBeNull();
    expect(await f.updates.promote(f.token, f.h.id, f.h.next_boot_id)).toBe(false);
  });

  it("resumes the persisted activation deadline after a control-plane restart without resubmitting the candidate", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    await pool.query("UPDATE cloud_worker_runtime_handoffs SET updated_at=clock_timestamp()-interval '45 seconds',expires_at=clock_timestamp()+interval '75 seconds' WHERE id=$1", [f.h.id]);
    const persisted = (await f.updates.get(f.h.id))!;
    let observed!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { observed = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const compute = { execLong: vi.fn(async (_sandbox: string, command: string) => {
      if (command.includes("systemctl restart zeros-worker.service")) {
        const current = (await f.updates.get(f.h.id))!;
        expect(current.state).toBe("rolling_back");
        expect(await f.updates.promote(f.token, current.id, current.rollback_boot_id)).toBe(true);
      }
      return { exitCode: 0, stdout: "started", timedOut: false };
    }) };
    const make = (sleep: () => Promise<void>) => new RuntimeAdoption({ handoffs: new RuntimeHandoffStore(pool), store: new CloudV2Store(pool), compute,
      runtimeForWorkspace: async () => ({ sha256: f.h.target_sha256, url: async () => "https://example.test/runtime.tar.gz" }), sleep });
    const prior = make(async () => { observed(); await held; });
    let replacement: RuntimeAdoption | undefined;
    try {
      await prior.tick(); await waiting;
      expect(compute.execLong).not.toHaveBeenCalled();
      prior.close(); release();
      const now = Date.now; vi.spyOn(Date, "now").mockImplementation(() => now() + 16_000);
      replacement = make(async () => {}); await replacement.tick();
      await expect.poll(async () => (await f.updates.get(f.h.id))?.state).toBe("rolled_back");
      await expect.poll(async () => (await f.updates.get(f.h.id))?.completed_at).not.toBeNull();
      const final = (await f.updates.get(f.h.id))!;
      expect(final.expires_at).toEqual(persisted.expires_at); expect(Date.now()).toBeLessThan(final.expires_at.getTime());
      expect(compute.execLong.mock.calls.filter(([, command]) => command.includes("systemctl restart zeros-worker.service"))).toHaveLength(1);
      expect((await f.state()).state).toBe("running");
      expect(await f.store.workerSession(f.token, f.boot)).toBeNull();
      expect(await f.store.workerSession(f.token, final.rollback_boot_id)).not.toBeNull();
    } finally { prior.close(); replacement?.close(); release(); vi.restoreAllMocks(); }
  });

  it("serializes app admission and commit across independent store instances", async () => {
    const f = await fixture(false), peer = new RuntimeHandoffStore(pool), client = randomUUID();
    expect(await peer.admitClient(f.workspace.id, client)).toBe(true);
    expect(await f.commit()).toBe(false);
    await peer.releaseClient(f.workspace.id, client);
    expect(await f.commit()).toBe(true);
    expect(await peer.admitClient(f.workspace.id, client)).toBe(false);
    expect(await f.updates.cancel(f.token, f.h.id, f.boot)).toBe(true);
    expect(await peer.admitClient(f.workspace.id, client)).toBe(true);
  });

  it.each(["login", "access", "stop", "sandbox", "expiry", "source"])("refuses a changed %s fence at commit", async change => {
    const f = await fixture(false);
    const mutations: Record<string, string> = {
      login: "UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE id=$1",
      access: "UPDATE cloud_v2_workspaces SET access_epoch=access_epoch+1 WHERE id=$1",
      stop: "UPDATE cloud_v2_workspaces SET stop_generation=stop_generation+1 WHERE id=$1",
      sandbox: "UPDATE cloud_v2_workspaces SET boat_sandbox_id='bx_other1234' WHERE id=$1",
      expiry: "UPDATE cloud_worker_runtime_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1",
      source: "UPDATE cloud_v2_github_sources SET repository_id='43' WHERE workspace_id=$1",
    };
    await pool.query(mutations[change]!, [f.workspace.id]);
    expect(await f.commit()).toBe(false);
    expect(await f.updates.activate(f.token, f.h.id)).toBeNull();
  });

  it("a queued durable send refuses commit and an old hello cannot publish through the barrier", async () => {
    const f = await fixture(false);
    await f.store.prompts.enqueue(f.workspace.id, f.creator, { chatId: "chat", userMessageId: randomUUID(), agentId: "codex", startedAt: 1234,
      prompt: [{ type: "text", text: "fixture" }] });
    expect(await f.commit()).toBe(false);
    await f.store.prompts.stop(f.workspace.id, f.creator, "chat", "0");
    await f.store.prompts.ackStop(f.token, f.boot, { chatId: "chat", epoch: "1" });
    expect(await f.commit()).toBe(true);
    await expect(f.store.beginWorkerHello(f.token, randomUUID())).rejects.toThrow("cloud_runtime_handoff_private");
    expect((await f.state()).state).toBe("running");
  });

  it("refuses foreign token/boot/digest and stale or late seed reports", async () => {
    const f = await fixture(); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    expect(await f.updates.privateBoot(f.token, f.h.id, randomUUID())).toBeNull();
    expect(await f.updates.privateBoot(f.token, f.h.id, f.h.next_boot_id, "c".repeat(64))).toBeNull();
    expect(await f.updates.privateBoot(`${f.token}x`, f.h.id, f.h.next_boot_id)).toBeNull();
    const ready = { versionId: f.saved!.versionId!, sequence: 2, state: "ready" as const };
    await f.updates.environment(f.token, f.h.id, f.h.next_boot_id.toUpperCase(), ready);
    await f.updates.environment(f.token, f.h.id, f.h.next_boot_id, ready);
    await expect(f.updates.environment(f.token, f.h.id, f.h.next_boot_id, { ...ready, sequence: 1 })).rejects.toThrow();
    await expect(f.updates.environment(f.token, f.h.id, f.h.next_boot_id, { ...ready, sequence: 3, state: "failed", errorCode: "cloud_environment_seed_uncertain" })).rejects.toThrow();
  });

  it("releases an unactivated commitment when login authority changes before activate", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true);
    await pool.query("UPDATE cloud_v2_workspaces SET login_revision=login_revision+1 WHERE id=$1", [f.workspace.id]);
    const execLong = vi.fn(async () => ({ exitCode: 0, stdout: "", timedOut: false }));
    const adoption = new RuntimeAdoption({ handoffs: f.updates, store: f.store, compute: { execLong }, authorizeSource: async () => {},
      runtimeForWorkspace: async () => ({ sha256: f.h.target_sha256, url: async () => "https://fixture.example.test/runtime.tar.gz" }) });
    try {
      expect(await adoption.request(f.token, f.boot, { op: "activate", id: f.h.id })).toEqual({ status: "cancelled", id: f.h.id });
      expect(await f.updates.blocked(f.workspace.id)).toBe(false); expect(execLong).not.toHaveBeenCalled();
    } finally { adoption.close(); }
  });

  it("refuses cancellation from another boot even with the same workspace token", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true);
    expect(await f.updates.cancel(f.token, f.h.id, randomUUID())).toBe(false);
    expect(await f.updates.blocked(f.workspace.id)).toBe(true);
    expect(await f.updates.cancel(f.token, f.h.id, f.boot)).toBe(true);
  });

  it("rechecks the resolver immediately before promoting a private target", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    const before = await f.state(); let target = "c".repeat(64);
    const adoption = new RuntimeAdoption({ handoffs: f.updates, store: f.store, compute: { execLong: async () => ({ exitCode: 0, stdout: "", timedOut: false }) },
      runtimeForWorkspace: async () => ({ sha256: target, url: async () => "https://fixture.example.test/runtime.tar.gz" }) });
    try {
      expect(await adoption.request(f.token, f.h.next_boot_id, { op: "ready", id: f.h.id })).toEqual({ status: "unavailable" });
      expect(await f.store.workerSession(f.token, f.boot)).not.toBeNull(); expect(await f.state()).toEqual(before);
      target = f.h.target_sha256;
      expect(await adoption.request(f.token, f.h.next_boot_id, { op: "ready", id: f.h.id })).toEqual({ status: "completed", id: f.h.id });
    } finally { adoption.close(); }
  });

  it("treats an expired desktop lease as unknown through same-boot reconnects", async () => {
    const f = await fixture(false), client = randomUUID(); expect(await f.updates.admitClient(f.workspace.id, client)).toBe(true);
    await pool.query("UPDATE cloud_worker_runtime_clients SET expires_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1", [f.workspace.id]);
    expect(await f.commit()).toBe(false);
    const other = randomUUID(); expect(await f.updates.admitClient(f.workspace.id, other)).toBe(true);
    await f.updates.releaseClient(f.workspace.id, other);
    await f.updates.recordRuntime(f.token, f.boot, f.h.previous_sha256);
    expect(await f.commit()).toBe(false);
    const newBoot = randomUUID(); await f.store.beginWorkerHello(f.token, newBoot); await f.store.acceptWorkerHello(f.token, newBoot);
    await f.updates.recordRuntime(f.token, newBoot, f.h.previous_sha256);
    expect((await pool.query("SELECT worker_runtime_unknown_activity FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].worker_runtime_unknown_activity).toBe(false);
  });

  describe("app clients held by a process lease (CLOUD_V2_RELAY_CLIENT_LEASE)", () => {
    const leases: ProcessLease[] = [];
    afterEach(() => { for (const lease of leases.splice(0)) lease.close(); vi.restoreAllMocks(); });
    const leased = (options: ConstructorParameters<typeof ProcessLease>[2] = {}) => {
      // renewMs above ttlMs: acquire() always asks the database, and the timer never fires during a test.
      const lease = new ProcessLease(pool, PROCESS_LEASE_HOLDERS, { ttlMs: 30_000, renewMs: 60_000, graceMs: 500, ...options });
      leases.push(lease);
      return { lease, updates: new RuntimeHandoffStore(pool, { lease }) };
    };
    /** Every key the lease holds, pending or confirmed. */
    const holds = (lease: ProcessLease) => { const inner = lease as unknown as { pending: Set<string>; confirmed: Set<string> };
      return new Set([...inner.pending, ...inner.confirmed]); };
    const confirmedKeys = (lease: ProcessLease) => (lease as unknown as { confirmed: Set<string> }).confirmed;
    const client = async (workspaceId: string, clientId: string) => (await pool.query<{ process_id: string | null; expires_at: Date; live: boolean }>(
      "SELECT process_id,expires_at,expires_at>clock_timestamp() AS live FROM cloud_worker_runtime_clients WHERE workspace_id=$1 AND client_id=$2",
      [workspaceId, clientId])).rows[0];
    const unknown = async (workspaceId: string) => (await pool.query<{ worker_runtime_unknown_activity: boolean }>(
      "SELECT worker_runtime_unknown_activity FROM cloud_v2_workspaces WHERE id=$1", [workspaceId])).rows[0]!.worker_runtime_unknown_activity;
    const expire = (workspaceId: string) => pool.query(
      "UPDATE cloud_worker_runtime_clients SET expires_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1", [workspaceId]);
    const lapse = (id: string | null, ago = "1 millisecond") => pool.query(
      `UPDATE cloud_control_plane_leases SET expires_at=clock_timestamp()-interval '${ago}' WHERE process_id=$1`, [id]);

    it("admits under the lease and renews without a write", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID();
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      const admitted = await client(f.workspace.id, id);
      expect(admitted?.process_id).toBe(lease.current);
      await lease.tick();
      const spy = vi.spyOn(pool, "connect");
      expect(await updates.renewClient(f.workspace.id, id)).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      expect(await client(f.workspace.id, id)).toEqual(admitted);
    });

    it("registers the hold before the row is written", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID();
      const acquire = lease.acquire.bind(lease);
      let seen = false;
      vi.spyOn(lease, "acquire").mockImplementation(async () => { seen = holds(lease).has(id); return acquire(); });
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      expect(seen).toBe(true);
    });

    it("keeps a held client live past its expiry: another process's admission neither deletes it nor marks unknown activity, and it still blocks commit", async () => {
      const f = await fixture(false), { updates } = leased(), id = randomUUID();
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      await expire(f.workspace.id);
      const other = randomUUID();
      expect(await f.updates.admitClient(f.workspace.id, other)).toBe(true);
      await f.updates.releaseClient(f.workspace.id, other);
      expect(await client(f.workspace.id, id)).toBeDefined();
      expect(await unknown(f.workspace.id)).toBe(false);
      expect(await f.commit()).toBe(false);
      await updates.releaseClient(f.workspace.id, id);
      expect(await client(f.workspace.id, id)).toBeUndefined();
      expect(await f.commit()).toBe(true);
    });

    it("treats a dead process's clients as expired: the next admission deletes them and marks unknown activity, as a missed renewal does today", async () => {
      const f = await fixture(false), a = leased(), id = randomUUID();
      expect(await a.updates.admitClient(f.workspace.id, id)).toBe(true);
      await expire(f.workspace.id);
      a.lease.close(); await lapse(a.lease.current);
      expect(await f.updates.admitClient(f.workspace.id, randomUUID())).toBe(true);
      expect(await client(f.workspace.id, id)).toBeUndefined();
      expect(await unknown(f.workspace.id)).toBe(true);
      expect(await f.commit()).toBe(false);
    });

    it("a survivor's sweep ends a dead process's hold but keeps the row, so its expiry still marks unknown activity", async () => {
      const f = await fixture(false), a = leased(), b = leased(), id = randomUUID();
      expect(await a.updates.admitClient(f.workspace.id, id)).toBe(true);
      const dead = a.lease.current!;
      a.lease.close(); await lapse(dead, "1 second");
      await b.lease.acquire(); await b.lease.tick();
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: null });
      expect((await pool.query("SELECT 1 FROM cloud_control_plane_leases WHERE process_id=$1", [dead])).rowCount).toBe(0);
      await expire(f.workspace.id);
      expect(await f.updates.admitClient(f.workspace.id, randomUUID())).toBe(true);
      expect(await unknown(f.workspace.id)).toBe(true);
    });

    it("moves a live client to a new lease when the old one is lost, even after a sweep cleared it, still without a renewal write", async () => {
      const f = await fixture(false), { lease, updates } = leased(), other = leased(), id = randomUUID();
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      const lost = lease.current!;
      await lapse(lost, "1 second");
      await other.lease.acquire(); await other.lease.tick();
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: null });
      await lease.tick();
      expect(lease.current).not.toBe(lost);
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: lease.current });
      await expire(f.workspace.id);
      expect(await updates.renewClient(f.workspace.id, id)).toBe(true);
      expect(await f.updates.admitClient(f.workspace.id, randomUUID())).toBe(true);
      expect(await client(f.workspace.id, id)).toBeDefined();
      expect(await unknown(f.workspace.id)).toBe(false);
    });

    it("puts a confirmed client back under the lease at the next reconciliation, whatever cleared it", async () => {
      const f = await fixture(false), { lease, updates } = leased({ reconcileEvery: 1 }), id = randomUUID();
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      await lease.tick();
      await pool.query("UPDATE cloud_worker_runtime_clients SET process_id=NULL WHERE client_id=$1", [id]);
      await lease.tick();
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: lease.current });
    });

    it("holds a client only under a live lease: a lapsed one is replaced before admission", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID();
      const lapsed = await lease.acquire();
      await lapse(lapsed);
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      expect(lease.current).not.toBe(lapsed);
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: lease.current, live: true });
    });

    it("writes no hold when the lease lapses between acquisition and admission, and renews that client by time", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID(), lapsed = await lease.acquire();
      await lapse(lapsed);
      vi.spyOn(lease, "acquire").mockResolvedValueOnce(lapsed);
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: null, live: true });
      expect(holds(lease).has(id)).toBe(false);
      const before = (await client(f.workspace.id, id))!.expires_at;
      expect(await updates.renewClient(f.workspace.id, id)).toBe(true);
      expect((await client(f.workspace.id, id))!.expires_at.getTime()).toBeGreaterThan(before.getTime());
    });

    it("writes no hold when the lease cannot be acquired, and renews that client by time", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID();
      vi.spyOn(lease, "acquire").mockRejectedValueOnce(new Error("down"));
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: null, live: true });
      expect(holds(lease).size).toBe(0);
      await expire(f.workspace.id);
      expect(await updates.renewClient(f.workspace.id, id)).toBe(false);
    });

    it("releases the hold when admission waits for a handoff or fails", async () => {
      const f = await fixture(false), { lease, updates } = leased();
      expect(await f.commit()).toBe(true);
      expect(await updates.admitClient(f.workspace.id, randomUUID())).toBe(false);
      expect(holds(lease).size).toBe(0);
      await expect(updates.admitClient(randomUUID(), randomUUID())).rejects.toThrow();
      expect(holds(lease).size).toBe(0);
    });

    it("ends the hold on release", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID();
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      expect(confirmedKeys(lease).has(id)).toBe(true);
      await updates.releaseClient(f.workspace.id, id);
      expect(holds(lease).size).toBe(0);
      expect(await client(f.workspace.id, id)).toBeUndefined();
    });

    it("hands a client whose release failed to the lease, whose next renewal reconciles the hold away", async () => {
      const f = await fixture(false), { lease, updates } = leased(), id = randomUUID();
      expect(await updates.admitClient(f.workspace.id, id)).toBe(true);
      await lease.tick();
      vi.spyOn(pool, "connect").mockRejectedValueOnce(new Error("down") as never);
      await expect(updates.releaseClient(f.workspace.id, id)).rejects.toThrow("down");
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: lease.current });
      await lease.tick();
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: null });
    });

    it("leaves the column alone without a lease (flag off)", async () => {
      const f = await fixture(false), id = randomUUID();
      expect(await f.updates.admitClient(f.workspace.id, id)).toBe(true);
      expect(await client(f.workspace.id, id)).toMatchObject({ process_id: null });
    });
  });

  it("gives a failed rollback a fresh bounded private boot without reusing its proof", async () => {
    const f = await fixture(); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    const first = (await f.updates.rollback(f.h.id))!;
    expect(first).not.toBeNull();
    expect(await f.updates.rollback(f.h.id)).toBeNull();
    await f.updates.environment(f.token, f.h.id, first.rollback_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "failed", errorCode: "cloud_environment_seed_uncertain" });
    const second = (await f.updates.rollback(f.h.id))!;
    expect(second).not.toBeNull();
    expect(second.rollback_boot_id).not.toBe(first.rollback_boot_id);
    expect(await f.updates.privateBoot(f.token, f.h.id, first.rollback_boot_id)).toBeNull();
    expect(await f.updates.promote(f.token, f.h.id, second.rollback_boot_id)).toBe(false);
    await f.updates.environment(f.token, f.h.id, second.rollback_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "ready" });
    expect(await f.updates.promote(f.token, f.h.id, second.rollback_boot_id)).toBe(true);
    expect((await f.state()).state).toBe("running");
  });

  it.each(["activating", "rolling_back"] as const)("releases the barrier of a %s handoff whose bound passed, without publishing either private boot", async state => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    if (state === "rolling_back") expect(await f.updates.rollback(f.h.id)).not.toBeNull();
    await pool.query("UPDATE cloud_worker_runtime_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.h.id]);
    // Alpha 2026-12-09: neither private boot reported, and the lapsed row refused every app client until a Stop and wake.
    expect(await f.updates.admitClient(f.workspace.id, randomUUID())).toBe(false);
    const compute = { execLong: vi.fn(async () => ({ exitCode: 0, stdout: "started", stderr: "", timedOut: false })) };
    const adoption = new RuntimeAdoption({ handoffs: f.updates, store: f.store, compute, sleep: async () => {},
      runtimeForWorkspace: async () => ({ sha256: f.h.target_sha256, url: async () => "https://fixture.example.test/runtime.tar.gz" }) });
    try {
      await adoption.tick();
      await expect.poll(async () => (await f.updates.get(f.h.id))?.state).toBe("cancelled");
    } finally { adoption.close(); }
    expect(compute.execLong).not.toHaveBeenCalled();
    expect(await f.updates.pending()).toEqual([]);
    expect(await f.updates.blocked(f.workspace.id)).toBe(false);
    expect(await f.updates.route(f.workspace.id)).toEqual({ blocked: false });
    expect(await f.updates.admitClient(f.workspace.id, randomUUID())).toBe(true);
    for (const boot of [f.h.next_boot_id, f.h.rollback_boot_id]) {
      expect(await f.updates.promote(f.token, f.h.id, boot)).toBe(false);
      expect(await f.store.workerSession(f.token, boot, { id: f.h.id })).toBeNull();
    }
    expect(await f.store.workerSession(f.token, f.boot)).not.toBeNull();
  });

  it("answers a private boot's activity before promotion without recording it, so the boot can reach readiness", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    const adoption = new RuntimeAdoption({ handoffs: f.updates, store: f.store, compute: { execLong: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) },
      runtimeForWorkspace: async () => ({ sha256: f.h.target_sha256, url: async () => "https://fixture.example.test/runtime.tar.gz" }) });
    const app = new Hono();
    app.onError((error, c) => c.json({ code: error instanceof HttpError ? error.code : "internal" }, error instanceof HttpError ? error.status : 500));
    app.route("/", createCloudV2WorkerRoutes({ store: f.store, runtimeSha256: f.h.target_sha256, runtimeUpdates: adoption, runtimeHandoffs: f.updates,
      promptOutbox: true, liveWaiting: true, githubToken: async () => ({ token: "synthetic-github", expiresAt: Date.now() + 60_000 }),
      config: async () => { throw new Error("unused"); } }));
    const activity = (boot: string, handoff: string | undefined, body: unknown) => app.request("/v2/cloud/worker/activity", { method: "POST",
      headers: { authorization: `Bearer ${f.token}`, "x-zeros-worker-boot": boot, "content-type": "application/json",
        "x-zeros-worker-features": "runtime-update-v1,live-waiting-v1", ...(handoff ? { "x-zeros-runtime-handoff": handoff } : {}) },
      body: JSON.stringify(body) });
    const row = () => pool.query("SELECT worker_boot_id,active_at FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id]).then(result => result.rows[0]);
    const before = await row();
    try {
      // Alpha 2026-12-09: live-waiting-v1 reports the empty waiting set at configuration, before readiness; the 401
      // stopped the private boot, whose one-use proof then refused every restart.
      const reply = await activity(f.h.next_boot_id, f.h.id, { idle: false, waiting: { seq: 0, chats: [] } });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ loginRevision: f.h.login_revision, state: "running" });
      expect(await row()).toEqual(before);
      expect((await activity(f.h.next_boot_id, undefined, { idle: true })).status).toBe(401);
      expect((await activity(f.h.rollback_boot_id, f.h.id, { idle: true })).status).toBe(401);
      expect(await f.updates.promote(f.token, f.h.id, f.h.next_boot_id)).toBe(true);
      expect((await activity(f.h.next_boot_id, f.h.id, { idle: false })).status).toBe(200);
      expect((await row()).active_at).not.toEqual(before.active_at);
    } finally { adoption.close(); }
  });

  it("leaves a handoff inside its bound to observation and promotion", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    expect(await f.updates.expireLapsed(f.h.id)).toBe(false);
    expect(await f.updates.promote(f.token, f.h.id, f.h.next_boot_id)).toBe(true);
    expect(await f.updates.expireLapsed(f.h.id)).toBe(false);
    expect((await f.updates.get(f.h.id))?.state).toBe("succeeded");
  });

  it("retires stale handoff barriers after an explicit Stop and a new natural boot", async () => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped',stop_generation=stop_generation+1 WHERE id=$1", [f.workspace.id]);
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting' WHERE id=$1", [f.workspace.id]);
    const token = await f.store.rotateWorkerToken(f.workspace.id), boot = randomUUID();
    await f.store.beginWorkerHello(token, boot); await f.store.acceptWorkerHello(token, boot);
    await f.updates.recordRuntime(token, boot, f.h.target_sha256);
    expect(await f.updates.admitClient(f.workspace.id, randomUUID())).toBe(true);
    expect(await f.updates.privateBoot(f.token, f.h.id, f.h.next_boot_id)).toBeNull();
  });

  it("rechecks the private boot deadline after a blocked seed-proof lock", async () => {
    const f = await fixture(); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    await f.updates.environment(f.token, f.h.id, f.h.next_boot_id, { versionId: f.saved!.versionId!, sequence: 1, state: "ready" });
    const blocker = await pool.connect(); let promoting: Promise<boolean> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT workspace_id FROM cloud_workspace_environment_pins WHERE workspace_id=$1 FOR UPDATE", [f.workspace.id]);
      await pool.query("UPDATE cloud_worker_runtime_handoffs SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [f.h.id]);
      promoting = f.updates.promote(f.token, f.h.id, f.h.next_boot_id);
      await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT version_id FROM cloud_workspace_environment_pins%' AND pid<>pg_backend_pid()")).rows[0].n).toBeGreaterThan(0);
      await expect.poll(async () => (await pool.query("SELECT clock_timestamp()>expires_at AS expired FROM cloud_worker_runtime_handoffs WHERE id=$1", [f.h.id])).rows[0].expired, { timeout: 2000 }).toBe(true);
    } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    expect(await promoting).toBe(false);
    expect(await f.store.workerSession(f.token, f.boot)).not.toBeNull();
  });

  it.each([false, true])("keeps published readiness retries independent of later receipts (rollback=%s)", async rollback => {
    const f = await fixture(false); expect(await f.commit()).toBe(true); await f.updates.activate(f.token, f.h.id);
    if (rollback) await f.updates.rollback(f.h.id);
    const boot = rollback ? f.h.rollback_boot_id : f.h.next_boot_id;
    expect(await f.updates.promote(f.token, f.h.id, boot)).toBe(true); await f.updates.complete(f.h.id);
    const next = (await f.updates.prepare(f.token, boot, { target: "c".repeat(64), instanceId: f.h.instance_id, revision: f.h.login_revision, generation: 8 }))!;
    expect(next).not.toBeNull(); expect(await f.updates.cancel(f.token, next.id, boot)).toBe(true);
    const adoption = new RuntimeAdoption({ handoffs: f.updates, store: f.store, compute: { execLong: async () => ({ exitCode: 0, stdout: "", timedOut: false }) },
      runtimeForWorkspace: async () => ({ sha256: next.target_sha256, url: async () => "https://fixture.example.test/runtime.tar.gz" }) });
    try {
      expect(await adoption.request(f.token, boot.toUpperCase(), { op: "ready", id: f.h.id })).toEqual({ status: "completed", id: f.h.id });
      expect(await f.updates.promote(f.token, f.h.id, boot)).toBe(true);
      expect(await adoption.session(f.token, boot, next.id)).toBeNull();
      expect(await adoption.session(f.token, boot, f.h.id, "d".repeat(64))).toBeNull();
      expect(await adoption.session(f.token, f.boot, f.h.id)).toBeNull();
      const natural = randomUUID(); await f.store.beginWorkerHello(f.token, natural); await f.store.acceptWorkerHello(f.token, natural);
      await f.updates.recordRuntime(f.token, natural, next.target_sha256);
      expect(await adoption.session(f.token, natural, f.h.id)).toBeNull();
      expect((await pool.query("SELECT worker_runtime_handoff_id FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].worker_runtime_handoff_id).toBeNull();
    } finally { adoption.close(); }
  });
});
