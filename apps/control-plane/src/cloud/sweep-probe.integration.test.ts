import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { observeTransactionTiming } from "../request-timing.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CloudV2Computers } from "./computer.js";
import { postgresNotificationSubscription } from "../postgres-notifications.js";
import { CLOUD_V2_IDLE_STOP_MS, CLOUD_V2_LIFECYCLE_CHANNEL, CloudV2Lifecycle, cloudV2CheckpointRetryDueTerm, cloudV2HealDueTerm, cloudV2LeasesDueTerm,
  cloudV2LifecycleDue, cloudV2MaintenanceWakeDueTerm, cloudV2ProviderStopDueTerm, type CloudV2LifecycleDeps } from "./lifecycle.js";
import { CloudV2ReadyCopies, READY_COPY_EXPIRY_MS, READY_COPY_KEEP_MS, READY_COPY_RETRY_LIMIT } from "./ready-copies.js";
import { CLOUD_V2_LIFECYCLE_NEXT_DUE_MS, CloudV2Store } from "./store.js";
import { CloudV2SweepProbe, type CloudV2SweepCategory, type CloudV2SweepDue } from "./sweep-probe.js";
import { sql } from "../sql-fragment.js";

const SHA = "b".repeat(64);
const NONE: CloudV2SweepDue = { lifecycle: false, computers: false, readyCopies: false, bases: false, sharedBase: false, leases: false, heal: false,
  providerStop: false, checkpointRetry: false, maintenanceWake: false };
const hash = (value: string) => createHash("sha256").update(value).digest();
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("cloud sweep probe", () => {
  let pool: pg.Pool, store: CloudV2Store, computers: CloudV2Computers, copies: CloudV2ReadyCopies;
  let org: string, admin: string, member: string, project: string, workspace: string, activeBuild: string;

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => { await pool.end(); });

  // The shared base's term has its own suite (shared-base-sweeps.integration.test.ts).
  const probe = (now = new Date()) => new CloudV2SweepProbe(pool, {
    lifecycle: cloudV2LifecycleDue, computers: () => computers.due(SHA), readyCopies: () => copies.due(now),
    bases: () => computers.basesDue(), sharedBase: () => sql`false`, leases: cloudV2LeasesDueTerm, heal: cloudV2HealDueTerm,
    providerStop: cloudV2ProviderStopDueTerm, checkpointRetry: () => cloudV2CheckpointRetryDueTerm(false), maintenanceWake: cloudV2MaintenanceWakeDueTerm,
  }).due(now);
  const only = (category: CloudV2SweepCategory) => ({ ...NONE, [category]: true });
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);

  async function build(extra: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    const row: Record<string, unknown> = { id, org_id: org, version: 1, recipe: {}, state: "succeeded", reason: "manual", created_by: admin,
      base_only: true, source_targets: [], source_policy_version: 3, runtime_sha256: SHA, ...extra };
    const keys = Object.keys(row);
    await q(`INSERT INTO cloud_v2_computer_builds (${keys.join(",")}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(",")})`,
      keys.map(key => typeof row[key] === "object" && row[key] !== null && !(row[key] instanceof Date) ? JSON.stringify(row[key]) : row[key]));
    return id;
  }
  async function copy(extra: Record<string, unknown>, projectId = project): Promise<string> {
    const id = randomUUID();
    const row: Record<string, unknown> = { id, org_id: org, project_id: projectId, generation: 1, state: "ready", idempotency_key: `k-${id}`,
      machine_id: `m-${id}`, stopped_at: new Date(), last_forked_at: new Date(), computer_build_id: activeBuild, ...extra };
    const keys = Object.keys(row);
    await q(`INSERT INTO cloud_v2_ready_copies (${keys.join(",")}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(",")})`, keys.map(key => row[key]));
    return id;
  }

  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    store = new CloudV2Store(pool);
    computers = new CloudV2Computers(pool, pool, undefined, undefined, { readyCopies: true });
    copies = new CloudV2ReadyCopies(pool);
    [admin, member, org, project] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of [admin, member]) await q("INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'U')", [id, `u-${id}@example.test`]);
    await grantTestPro(pool, admin, member);
    await q("INSERT INTO organizations (id, slug, name, created_by, is_personal, cloud_workspaces_allowed) VALUES ($1, $2, 'Org', $3, false, true)", [org, `org-${org}`, admin]);
    await q("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')", [org, admin, member]);
    activeBuild = await build({ snapshot_id: "snap-1" });
    await q("INSERT INTO cloud_v2_computers (org_id, active_build_id, snapshot_name) VALUES ($1, $2, 'snap-1')", [org, activeBuild]);
    await q("INSERT INTO cloud_projects (id, org_id, name, level, created_by) VALUES ($1, $2, 'zeros', 'organization', $3)", [project, org, admin]);
    workspace = (await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: admin,
      repository: "example/project", branch: "topic", baseBranch: "main", name: "Project", computerBuildId: null })).id;
    await q("UPDATE cloud_v2_workspaces SET state='stopped', next_attempt_at=NULL WHERE id=$1", [workspace]);
  });

  it("finds nothing due in a settled organization, in one statement and one round trip", async () => {
    await copy({});
    let due: CloudV2SweepDue | null = null, transactions = -1;
    await observeTransactionTiming(async () => { due = await probe(); }, summary => { transactions = summary.transactions; });
    expect(due).toEqual(NONE);
    expect(transactions).toBe(1);
  });

  describe("lifecycle", () => {
    it("reports an activation step that is due", async () => {
      await q(`INSERT INTO cloud_v2_execution_activations (id, workspace_id, org_id, phase, request_hash, reason_hash, prepared_snapshot,
          runtime_sha256, target_fingerprint, started_at, deadline_at, next_attempt_at, access_epoch, stop_generation)
        VALUES ($1, $2, $3, 'booting', $4, $4, '{}', $5, $6, now(), now() + interval '1 hour', now(), 1, 0)`,
        [randomUUID(), workspace, org, hash("x"), SHA, "a".repeat(16)]);
      expect(await probe()).toEqual(only("lifecycle"));
    });

    it("reports a runtime handoff to observe", async () => {
      await q(`INSERT INTO cloud_worker_runtime_handoffs (id, workspace_id, org_id, creator_user_id, repository, instance_id, target_sha256, previous_sha256,
          access_epoch, login_revision, stop_generation, worker_generation, state, expires_at, source_identity, sandbox_id, token_hash,
          old_boot_id, next_boot_id, rollback_boot_id)
        VALUES ($1, $2, $3, $4, 'example/project', $5, $6, $7, 1, 1, 0, 1, 'activating', now() + interval '1 hour', '[]', 'bx', $8, $9, $10, $11)`,
        [randomUUID(), workspace, org, admin, randomUUID(), "c".repeat(64), SHA, hash("t"), randomUUID(), randomUUID(), randomUUID()]);
      expect(await probe()).toEqual(only("lifecycle"));
    });

    it("reports a stopped workspace that committed work asked to wake", async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO cloud_v2_prompt_outbox (workspace_id, user_message_id, chat_id, sequence, creator_user_id, epoch, access_epoch,
            payload_hash, payload_bytes, receipt, state, wake_after_stop)
          SELECT id, 'm1', 'c1', 1, creator_user_id, 1, access_epoch, $2, 1, '{}', 'queued', true FROM cloud_v2_workspaces WHERE id=$1`, [workspace, "a".repeat(64)]);
        await client.query("COMMIT");
      } finally { client.release(); }
      expect(await probe()).toEqual(only("lifecycle"));
    });

    it("reports an idle running workspace once only the clock has passed its deadline", async () => {
      await q("UPDATE cloud_v2_workspaces SET state='running', running_at=now(), active_at=now(), updated_at=now() WHERE id=$1", [workspace]);
      const now = Date.now();
      expect(await probe(new Date(now))).toEqual(NONE);
      const later = new Date(now + CLOUD_V2_IDLE_STOP_MS + 5_000);
      expect(await probe(later)).toEqual(only("lifecycle"));
      expect((await store.idleSince(new Date(later.getTime() - CLOUD_V2_IDLE_STOP_MS))).map(row => row.id)).toEqual([workspace]);
    });

    it.each(["starting", "stopping", "creating", "deleting"])("reports a %s claim once only the clock reaches its retry", async state => {
      await q("UPDATE cloud_v2_workspaces SET state=$2, next_attempt_at=clock_timestamp() + interval '1 second' WHERE id=$1", [workspace, state]);
      expect(await probe()).toEqual(NONE);
      await wait(1_100);
      expect(await probe()).toEqual(only("lifecycle"));
      expect((await store.claimPending(4, 60_000, [], [state as "starting"])).map(row => row.id)).toEqual([workspace]);
    });
  });

  describe("Cloud Computer builds", () => {
    it("reports a build whose server stopped beating once only the clock passes five minutes", async () => {
      await build({ version: 2, state: "building", started_at: new Date(), heartbeat_at: null });
      await q("UPDATE cloud_v2_computer_builds SET started_at=clock_timestamp() - interval '5 minutes' + interval '1 second' WHERE version=2 AND org_id=$1", [org]);
      expect(await probe()).toEqual(NONE);
      await wait(1_100);
      expect(await probe()).toEqual(only("computers"));
    });

    it("reports an interrupted build's retry once only the clock passes its backoff", async () => {
      await build({ version: 2, state: "failed", reason: "runtime", error_code: "computer_build_interrupted", retry_attempt: 1,
        automatic_base_build_id: activeBuild, automatic_recipe_revision: 0, finished_at: new Date() });
      await q("UPDATE cloud_v2_computer_builds SET finished_at=clock_timestamp() - interval '1 minute' + interval '1 second' WHERE version=2 AND org_id=$1", [org]);
      expect(await probe()).toEqual(NONE);
      await wait(1_100);
      expect(await probe()).toEqual(only("computers"));
    });

    it("reports a builder still to delete", async () => {
      await build({ version: 2, builder_sandbox_id: "bx-builder" });
      expect(await probe()).toEqual(only("computers"));
      expect((await computers.cleanupCandidates()).length).toBe(1);
    });

    it("reports a build whose creator lost admin", async () => {
      await build({ version: 2, state: "building", created_by: member, started_at: new Date(), heartbeat_at: new Date() });
      expect(await probe()).toEqual(only("computers"));
    });

    it("reports a retry superseded by a newer build", async () => {
      const failed = await build({ version: 2, state: "failed", finished_at: new Date() });
      await build({ version: 3, state: "building", retry_of: failed, started_at: new Date(), heartbeat_at: new Date() });
      await build({ version: 4, state: "failed", finished_at: new Date() });
      expect(await probe()).toEqual(only("computers"));
    });

    it("reports a queued build to claim", async () => {
      await build({ version: 2, state: "queued" });
      expect(await probe()).toEqual(only("computers"));
    });
  });

  describe("base sweep", () => {
    it("reports a legacy build to release only once its thirty days have passed, and the sweep releases it", async () => {
      const legacy = await build({ version: 2, base_only: false, snapshot_id: "snap-legacy" });
      await q("UPDATE cloud_v2_computers SET legacy_build_id=$2, base_live_at=clock_timestamp() - interval '29 days' WHERE org_id=$1", [org, legacy]);
      expect(await probe()).toEqual(NONE);
      await q("UPDATE cloud_v2_computers SET base_live_at=clock_timestamp() - interval '31 days' WHERE org_id=$1", [org]);
      expect(await probe()).toEqual(only("bases"));
      expect(await computers.releaseLegacyBuilds()).toBe(1);
      // Released, its snapshot is no one's: the builder's cleanup is now due instead.
      expect(await probe()).toEqual(only("computers"));
    });

    it("reports an organization the sweep would give a base, and nothing for one in its failure backoff", async () => {
      const other = randomUUID(), project = randomUUID();
      await q("INSERT INTO organizations (id, slug, name, created_by, is_personal, cloud_workspaces_allowed) VALUES ($1, $2, 'Other', $3, false, true)", [other, `org-${other}`, admin]);
      await q("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner')", [other, admin]);
      await q("INSERT INTO cloud_projects (id, org_id, name, level, created_by) VALUES ($1, $2, 'other', 'organization', $3)", [project, other, admin]);
      expect(await probe()).toEqual(NONE);
      await q("INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id) VALUES ($1, 0, 'withso/zeros', '1')", [project]);
      expect(await probe()).toEqual(only("bases"));
      expect((await computers.sweepCandidates(25)).map(row => row.organizationId)).toEqual([other]);
      await build({ org_id: other, version: 1, state: "failed", finished_at: new Date() });
      expect(await computers.sweepCandidates(25)).toEqual([]);
      expect(await probe()).toEqual(NONE);
    });

    it("finds nothing with ready copies off, where the sweep does nothing", async () => {
      computers = new CloudV2Computers(pool, pool, undefined, undefined, { readyCopies: false });
      const legacy = await build({ version: 2, base_only: false, snapshot_id: "snap-legacy" });
      await q("UPDATE cloud_v2_computers SET legacy_build_id=$2, base_live_at=clock_timestamp() - interval '31 days' WHERE org_id=$1", [org, legacy]);
      expect((await probe()).bases).toBe(false);
    });
  });

  describe("lease renewal", () => {
    it("reports a running machine once only the clock passes its twelve hours, and the scan returns it", async () => {
      await q("UPDATE cloud_v2_workspaces SET state='running', boat_sandbox_id='sb-1', lease_renewed_at=$2 WHERE id=$1", [workspace, new Date()]);
      expect(await probe()).toEqual(NONE);
      const later = new Date(Date.now() + 12 * 60 * 60_000 + 60_000);
      // By then its idle stop is due as well.
      expect(await probe(later)).toEqual({ ...only("leases"), lifecycle: true });
      expect((await store.leasesDue(new Date(later.getTime() - 12 * 60 * 60_000), 8)).map(row => row.id)).toEqual([workspace]);
    });

    it("reports a running machine that has never renewed", async () => {
      await q("UPDATE cloud_v2_workspaces SET state='running', boat_sandbox_id='sb-1', lease_renewed_at=NULL WHERE id=$1", [workspace]);
      expect(await probe()).toEqual(only("leases"));
    });
  });

  // Each term answers what its claim would take, from the claim's own source.
  describe("checkpoint retry and maintenance wake", () => {
    const stoppedMachine = (ago: string) => q(`UPDATE cloud_v2_workspaces SET boat_sandbox_id='sb-1', stopped_at=clock_timestamp()-$2::interval,
      machine_stopped_at=clock_timestamp()-$2::interval WHERE id=$1`, [workspace, ago]);
    const retry = { leaseMs: 60_000, firstDelayMs: 10 * 60_000, windowMs: 12 * 86_400_000 };
    const wake = { perHour: 4, perDay: 40, staleMs: 10 * 60_000 };

    it("reports a stop without a checkpoint once its first delay passes, and not while the claim holds its lease", async () => {
      await stoppedMachine("5 minutes");
      expect(await probe()).toEqual(NONE);
      expect(await store.claimCheckpointRetry(retry)).toBeNull();
      await stoppedMachine("11 minutes");
      expect(await probe()).toEqual(only("checkpointRetry"));
      expect((await store.claimCheckpointRetry(retry))?.id).toBe(workspace);
      expect(await probe()).toEqual(NONE);
    });

    it("reports a sleeping machine due its maintenance wake, and not once the claim has taken it", async () => {
      await stoppedMachine("9 days");
      expect((await probe()).maintenanceWake).toBe(false);
      expect(await store.claimMaintenanceWake({ attempt: randomUUID(), ...wake })).toBeNull();
      await stoppedMachine("11 days");
      expect((await probe()).maintenanceWake).toBe(true);
      expect((await store.claimMaintenanceWake({ attempt: randomUUID(), ...wake }))?.id).toBe(workspace);
      expect((await probe()).maintenanceWake).toBe(false);
    });
  });

  describe("heal", () => {
    const fail = (code: string, extra = "") => q(`UPDATE cloud_v2_workspaces SET state='failed', error_code=$2, running_at=clock_timestamp(),
      boat_sandbox_id='sb-1', updated_at=clock_timestamp()${extra} WHERE id=$1`, [workspace, code]);

    it("reports a recoverable failure once only the clock passes ten minutes, and the scan returns it", async () => {
      await fail("worker_boot_timeout");
      expect(await probe()).toEqual(NONE);
      const later = new Date(Date.now() + 10 * 60_000 + 60_000);
      expect(await probe(later)).toEqual(only("heal"));
      expect((await store.healCandidates(new Date(later.getTime() - 10 * 60_000), 8)).map(row => row.id)).toEqual([workspace]);
    });

    it("finds nothing for a failure that needs a person, or one a maintenance wake holds", async () => {
      const later = new Date(Date.now() + 11 * 60_000);
      await fail("sandbox_missing");
      expect(await probe(later)).toEqual(NONE);
      await fail("worker_boot_timeout", ", maintenance_attempt=gen_random_uuid(), maintenance_phase='waking', maintenance_started_at=clock_timestamp()");
      expect((await probe(later)).heal).toBe(false);
    });
  });

  describe("next lifecycle deadline", () => {
    const read = () => new CloudV2SweepProbe(pool, { lifecycle: cloudV2LifecycleDue }, CLOUD_V2_LIFECYCLE_NEXT_DUE_MS).read(new Date());

    it("returns the same deadline as the lifecycle's own read, in the probe's one statement", async () => {
      expect((await read()).lifecycleNextMs).toBeNull();
      await q("UPDATE cloud_v2_workspaces SET state='starting', next_attempt_at=clock_timestamp()+interval '40 seconds' WHERE id=$1", [workspace]);
      let result!: Awaited<ReturnType<typeof read>>, transactions = 0;
      await observeTransactionTiming(async () => { result = await read(); }, summary => { transactions = summary.transactions; });
      expect(transactions).toBe(1);
      expect(result.due.lifecycle).toBe(false);
      expect(result.lifecycleNextMs).toBeCloseTo((await store.nextLifecycleDue())!, -3);
      expect(result.lifecycleNextMs).toBeGreaterThan(30_000);
    });

    it("returns no deadline it was not given, so the lifecycle reads its own", async () => {
      expect((await new CloudV2SweepProbe(pool, { lifecycle: cloudV2LifecycleDue }).read(new Date())).lifecycleNextMs).toBeUndefined();
    });
  });

  it("makes only its own category due when a source cannot build its expression", async () => {
    const due = await new CloudV2SweepProbe(pool, { lifecycle: cloudV2LifecycleDue, computers: () => computers.due(SHA),
      readyCopies: () => copies.due(new Date()), bases: () => { throw new Error("unavailable"); }, sharedBase: () => sql`false`,
      leases: cloudV2LeasesDueTerm, heal: cloudV2HealDueTerm, providerStop: cloudV2ProviderStopDueTerm,
      checkpointRetry: () => cloudV2CheckpointRetryDueTerm(false), maintenanceWake: cloudV2MaintenanceWakeDueTerm }).due(new Date());
    expect(due).toEqual(only("bases"));
  });

  describe("ready copies", () => {
    it("reports a copy of an organization that lost cloud", async () => {
      await copy({});
      await q("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [org]);
      expect((await probe()).readyCopies).toBe(true);
    });

    it("reports a copy of a personal project whose member left", async () => {
      const personal = randomUUID();
      await q("INSERT INTO cloud_projects (id, org_id, name, level, owner_user_id, created_by) VALUES ($1, $2, 'mine', 'personal', $3, $3)", [personal, org, member]);
      await copy({}, personal);
      await q("DELETE FROM organization_members WHERE user_id=$1", [member]);
      expect(await probe()).toEqual(only("readyCopies"));
    });

    it("reports a copy of a repository on an uninstalled GitHub App", async () => {
      const installation = randomUUID();
      await q(`INSERT INTO cloud_github_installations (id, org_id, installation_id, account_login, level, added_by, state)
        VALUES ($1, $2, 77, 'withso', 'organization', $3, 'uninstalled')`, [installation, org, admin]);
      await q(`INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id, connection)
        VALUES ($1, 0, 'withso/zeros', '1', $2)`, [project, installation]);
      await copy({});
      expect(await probe()).toEqual(only("readyCopies"));
    });

    it("reports a copy near Boat's deletion once only the clock passes it", async () => {
      const now = Date.now();
      // Unused for longer than any refresh window, so only expiry can make it due.
      await copy({ stopped_at: new Date(now - READY_COPY_EXPIRY_MS + 60_000), last_forked_at: null, created_at: new Date(now - 90 * 86_400_000) });
      expect(await probe(new Date(now))).toEqual(NONE);
      expect(await probe(new Date(now + 120_000))).toEqual(only("readyCopies"));
      expect(await copies.markExpiring(new Date(now + 120_000))).toBe(1);
    });

    it("reports a build whose server stopped beating once only the clock passes five minutes", async () => {
      const now = Date.now();
      await copy({ state: "building", machine_id: null, stopped_at: null, started_at: new Date(now), heartbeat_at: new Date(now - 4 * 60_000) });
      expect(await probe(new Date(now))).toEqual(NONE);
      expect(await probe(new Date(now + 120_000))).toEqual(only("readyCopies"));
    });

    it("reports a stale copy due a refresh", async () => {
      await copy({ stale: true });
      expect(await probe()).toEqual(only("readyCopies"));
      expect((await copies.refreshCandidates(new Date())).length).toBe(1);
    });

    it("reports a project whose first copy failed", async () => {
      await copy({ state: "failed", machine_id: null, machine_deleted_at: new Date(), finished_at: new Date() });
      expect(await probe()).toEqual(only("readyCopies"));
      expect((await copies.unrecovered()).length).toBe(1);
    });

    it("reports a failed update beside an older build once only the clock passes its first wait, and not once it stopped", async () => {
      const now = Date.now();
      const failed = (generation: number) => copy({ generation, state: "failed", machine_id: null, machine_deleted_at: new Date(), stopped_at: null, finished_at: new Date(now), inputs: "a".repeat(64) });
      await copy({ generation: 1 });
      await failed(2);
      expect(await probe(new Date(now + 59 * 60_000))).toEqual(NONE);
      expect(await probe(new Date(now + 61 * 60_000))).toEqual(only("readyCopies"));
      expect((await copies.failedUpdates(new Date(now + 61 * 60_000))).length).toBe(1);
      for (let generation = 3; generation <= 1 + READY_COPY_RETRY_LIMIT; generation++) await failed(generation);
      expect(await probe(new Date(now + 61 * 60_000))).toEqual(NONE);
      await q("UPDATE cloud_v2_ready_copies SET manual_retry=true WHERE generation=4");
      expect(await probe(new Date(now + 61 * 60_000))).toEqual(only("readyCopies"));
    });

    it("reports a project still waiting for a base that is now live", async () => {
      await q("UPDATE cloud_projects SET copy_requested_at=now() WHERE id=$1", [project]);
      expect(await probe()).toEqual(only("readyCopies"));
      expect((await copies.requestedWithBase()).length).toBe(1);
    });

    it("reports a queued generation to claim", async () => {
      await copy({ state: "building", machine_id: null, stopped_at: null });
      expect(await probe()).toEqual(only("readyCopies"));
    });

    it("reports a failed build's kept machine only once its time is over", async () => {
      const now = Date.now();
      await copy({ generation: 1 });
      await copy({ generation: 2, state: "failed", stopped_at: null, finished_at: new Date(now), inputs: "a".repeat(64), manual_retry: false,
        archive_snapshot: JSON.stringify({ attemptAt: null, status: null, disk: ["m", "h", "s"] }) });
      expect(await probe(new Date(now))).toEqual(NONE);
      // Its next try takes it over; until that one is queued, only the clock ends it.
      await q("UPDATE cloud_v2_ready_copies SET state='ready', generation=3 WHERE generation=1");
      expect(await probe(new Date(now))).toEqual(only("readyCopies"));
      await q("UPDATE cloud_v2_ready_copies SET generation=1 WHERE generation=3");
      expect((await copies.cleanupCandidates(new Date(now + READY_COPY_KEEP_MS - 60_000))).length).toBe(0);
      expect((await copies.cleanupCandidates(new Date(now + READY_COPY_KEEP_MS + 60_000))).length).toBe(1);
    });

    it("reports a retired generation whose machine can go", async () => {
      await copy({ generation: 1, state: "retired" });
      await copy({ generation: 2 });
      expect(await probe()).toEqual(only("readyCopies"));
      expect((await copies.cleanupCandidates(new Date())).length).toBe(1);
    });
  });

  it("a generation queued through the request path wakes the lifecycle and that sweep is full; joining it sends no notice", async () => {
    const probeDue = vi.fn(async () => NONE), copyTicks = vi.fn(async () => {});
    const store = { idleSince: vi.fn(async () => []), claimPending: vi.fn(async () => []), nextLifecycleDue: vi.fn(async () => null),
      leasesDue: vi.fn(async () => []), transition: vi.fn(async () => null), defer: vi.fn(async () => {}),
      restoreReturningPrivate: vi.fn(async () => 0), archiveDepartedPrivate: vi.fn(async () => []), startRetentionClocks: vi.fn(async () => 0),
      archiveInactive: vi.fn(async () => ({ archived: [], notices: 0 })) };
    const lifecycle = new CloudV2Lifecycle({ store, readyCopyBuilds: { tick: copyTicks, close: vi.fn() }, sweepProbe: { due: probeDue },
      now: () => Date.now(), sleep: async () => {}, compute: { stop: vi.fn(async () => {}) } } as unknown as CloudV2LifecycleDeps);
    const notices: string[] = [];
    const listener = postgresNotificationSubscription(pool, { channels: [CLOUD_V2_LIFECYCLE_CHANNEL, "zeros_test_sentinel"],
      onNotification: notice => { notices.push(notice.channel); if (notice.channel === CLOUD_V2_LIFECYCLE_CHANNEL) lifecycle.wake(); } });
    await listener.start();
    const stop = lifecycle.start();
    const request = () => copies.request({ organizationId: org, projectId: project, createdBy: admin, computerBuildId: activeBuild, builtFromBase: "snap-1" });
    // Every notice committed before the sentinel is delivered before it, on the same connection.
    const settle = async () => { await q("SELECT pg_notify('zeros_test_sentinel','')"); await vi.waitFor(() => expect(notices.at(-1)).toBe("zeros_test_sentinel")); };
    try {
      await vi.waitFor(() => expect(copyTicks).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await settle(); notices.length = 0;
      const queued = await request();
      await vi.waitFor(() => expect(copyTicks).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(probeDue).not.toHaveBeenCalled();
      await settle();
      expect(notices).toEqual([CLOUD_V2_LIFECYCLE_CHANNEL, "zeros_test_sentinel"]);
      notices.length = 0;
      expect((await request()).id).toBe(queued.id);
      await settle();
      expect(notices).toEqual(["zeros_test_sentinel"]);
    } finally { await stop(); await listener.stop(); }
  }, 20_000);
});
