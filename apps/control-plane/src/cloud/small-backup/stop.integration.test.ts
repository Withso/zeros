import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx } from "../../db.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { grantTestPro } from "../../test-pro.js";
import { RuntimeHandoffStore } from "../runtime-handoff-store.js";
import { SmallBackupStops } from "./stop-store.js";
import { withinBudget } from "./deadline.js";
import { createCloudV2WorkerRoutes, type CloudV2WorkerRouteDeps } from "../worker-routes.js";
import { openArchive } from "./archive.js";
import { fixture } from "./fixture.test-helper.js";
import { unlockKey } from "./keys.js";
import { runOnMachine } from "./machine.js";
import { smallBackupRequests } from "./requests.js";
import { restoreBranches, restoreEdits } from "./restore.js";
import { hashCloudV2Token, newCloudV2Token } from "../tokens.js";
import { scheduleCloudDeletion } from "../deletion.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("small saves on the stopping machine", () => {
  let pool: pg.Pool;
  const id = randomUUID(), org = randomUUID(), user = randomUUID(), boot = randomUUID();
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, user + "@example.test"]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, "org-" + org, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,
        boat_sandbox_id,worker_boot_id,worker_runtime_boot_id,worker_small_backup_boot_id,worker_runtime_sha256,worker_token_hash,stop_generation,machine_person_activity_at)
      VALUES($1,$2,$3,'Fixture','fixture/app','topic','main','stopping','bx_fixture',$4,$4,$4,repeat('a',64),$5,3,now())`, [id, org, user, boot, hashCloudV2Token("fixture")]);
  });
  const read = async () => (await pool.query(`SELECT state,id,upload_until,retired_at, sealed_key IS NOT NULL AS keyed
    FROM cloud_v2_small_backups ORDER BY id`)).rows;
  async function seed() {
    await pool.query(`INSERT INTO cloud_v2_small_backups(workspace_id,state,boat_sandbox_id,stop_generation,access_epoch,attempt_id,
        upload_until,made_at,expires_at,confirmed_at,key_version,sealed_key,nonce,auth_tag,ciphertext_sha256,ciphertext_bytes,list_bytes)
      SELECT $1,slot,'bx_fixture',2,0,gen_random_uuid(),now(),now()-interval '20 days',now()-interval '6 days',
        now(),1,sha256('fixture'),substr(sha256('fixture'),1,12),substr(sha256('fixture'),1,16),sha256('fixture'),200,80
        FROM unnest(ARRAY['latest','older']) slot`, [id]);
    await pool.query(`INSERT INTO cloud_v2_small_backups(workspace_id,state,boat_sandbox_id,stop_generation,access_epoch,attempt_id,
        upload_until,made_at,expires_at) VALUES ($1,'pending','bx_fixture',3,0,gen_random_uuid(),now()+interval '1 minute',now(),now())`, [id]);
  }
  it.each(["workspace", "account", "organization", "old server purge"])("retires both keys and the pending intent on %s deletion", async scope => {
    await seed();
    const before = await read();
    if (scope === "old server purge") await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [id]);
    else if (scope === "workspace") await pool.query("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [id]);
    else await withSystemTx(pool, tx => scheduleCloudDeletion(tx, scope === "account" ? { userId: user } : { organizationId: org }));
    expect(await read()).toEqual(before.map(row => ({ ...row, state: "retired", keyed: false, retired_at: expect.any(Date) })));
  });

  it("keeps expired keys through an ordinary stop and hides the slots from a user session", async () => {
    await seed();
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [id]);
    expect((await read()).filter(row => row.keyed)).toHaveLength(2);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE zeros_app");
      expect((await client.query("SELECT 1 FROM cloud_v2_small_backups")).rows).toEqual([]);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });

  it("round trips a stop through the worker route, real rows and a fresh checkout with only storage simulated", async () => {
    const f = fixture(), worker = newCloudV2Token("worker"), store = new SmallBackupStops(pool);
    writeFileSync(join(f.main, "file"), Buffer.from([0, 1, 255, 13]));
    await pool.query("UPDATE cloud_v2_workspaces SET worker_token_hash=$1,base_commit=$2 WHERE id=$3", [worker.hash, f.base, id]);
    const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    const data = new Map<string, Buffer>();
    const objects = {
      async put(key: string) { return "https://storage.invalid/" + key; },
      async range(key: string) { return "https://storage.invalid/" + key; },
      async head(key: string) { return data.get(key)?.length; },
    };
    const app = createCloudV2WorkerRoutes({ smallBackup: smallBackupRequests(store, objects, keys) } as CloudV2WorkerRouteDeps);
    const url = "https://cloud.invalid/v2/cloud/worker/small-backup";
    const request: typeof fetch = async (target, init) => {
      if (String(target) === url) {
        const headers = new Headers(init!.headers);
        headers.set("content-length", String(Buffer.byteLength(String(init!.body))));
        const res = await app.request(url, { ...init, headers });
        if (!res.ok) return res;
        const json = await res.json();
        if (json.plan) {
          // Map only the VM path onto this temporary checkout.
          const source = json.plan.sources[0];
          if (source.root !== "/home/user/fixture/app") throw new Error("unexpected root");
          source.root = f.main;
          source.workspaceRoot = f.root;
        }
        return Response.json(json);
      }
      const key = new URL(String(target)).pathname.slice(1);
      if (init!.method === "PUT") {
        if (data.has(key)) return new Response(null, { status: 412 });
        data.set(key, Buffer.from(await new Response(init!.body).arrayBuffer()));
        return new Response();
      }
      const bytes = data.get(key)!, size = bytes.readUInt32BE();
      return new Response(new Uint8Array(bytes.subarray(0, size)), { status: 206, headers: { "content-length": String(size),
        "content-range": `bytes 0-${size-1}/${bytes.length}` } });
    };
    const run = (stopGeneration: string) => withinBudget(undefined, async budget => {
      const claim = await store.reserve({ ...stop, stopGeneration }, async () => true, budget);
      return runOnMachine({ url, id: claim!.id }, worker.token, budget, request);
    });
    expect(await run("3")).toMatchObject({ result: "saved", omitted: 0 });
    await pool.query("UPDATE cloud_v2_workspaces SET stop_generation=4");
    expect(await run("4")).toMatchObject({ result: "unchanged", bytes: 0 });
    expect(data.size).toBe(1);
    await pool.query("UPDATE cloud_v2_workspaces SET stop_generation=5");
    const claim = await withinBudget(undefined, budget => store.reserve({ ...stop, stopGeneration: "5" }, async () => true, budget));
    const latest = (await store.ticket({ token: worker.token, id: claim!.id })).latest!;
    const secret = unlockKey(latest, latest.envelope, keys);
    const save = await openArchive(data.get(latest.object)!, latest, secret).finally(() => secret.fill(0));
    const root = f.fresh();
    await restoreEdits(await restoreBranches(save, "0", root), "recovered/main");
    expect(readFileSync(join(root, "file"))).toEqual(readFileSync(join(f.main, "file")));
  });

  it("offers only recorded bases for a project and never infers a base from a machine ref", async () => {
    await pool.query(`UPDATE cloud_v2_workspaces SET folder='project',checkout_path='project/app',base_commit=repeat('b',40) WHERE id=$1`, [id]);
    await pool.query("UPDATE cloud_v2_workspace_repositories SET folder='app' WHERE workspace_id=$1", [id]);
    await pool.query(`INSERT INTO cloud_v2_workspace_repositories(workspace_id,position,repository,folder,branch,base_branch,base_commit)
      VALUES($1,1,'fixture/lib','lib','topic','main',repeat('c',40))`, [id]);
    await pool.query("INSERT INTO cloud_v2_github_sources(workspace_id,source_repository,repository_id) VALUES($1,'fixture/lib',43)", [id]);
    const claim = await reserve();
    const { plan } = await new SmallBackupStops(pool).open({ token: "fixture", id: claim!.id });
    expect(plan).toEqual({ projectRoot: "/home/user/project", sources: [
      { id: "0", root: "/home/user/project/app", workspaceRoot: "/home/user/project", bases: ["b".repeat(40)] },
      { id: "1", root: "/home/user/project/lib", workspaceRoot: "/home/user/project", bases: ["c".repeat(40)] },
    ] });
  });

  const stop = { id, boatSandboxId: "bx_fixture", stopGeneration: "3" };
  const reserve = (supports = true) => withinBudget(undefined, budget =>
    new SmallBackupStops(pool).reserve(stop, async pin => supports && pin === "a".repeat(64), budget));
  it("forgets a helper that the current boot did not offer", async () => {
    await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [id]);
    const handoffs = new RuntimeHandoffStore(pool);
    await handoffs.recordRuntime("fixture", boot, "a".repeat(64));
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [id]);
    expect(await reserve()).toBeNull();
  });

  it("signals the lifecycle server when a wake arrives during a save", async () => {
    const listener = await pool.connect();
    const notices: string[] = [];
    const received = (notice: pg.Notification) => notices.push(notice.payload!);
    try {
      listener.on("notification", received);
      await listener.query("LISTEN zeros_cloud_v2_backup_wake");
      await reserve();
      await pool.query("UPDATE cloud_v2_workspaces SET restart_stop_generation=stop_generation WHERE id=$1", [id]);
      await listener.query("SELECT 1");
      expect(notices).toEqual([id]);
    } finally {
      listener.off("notification", received);
      await listener.query("UNLISTEN zeros_cloud_v2_backup_wake");
      listener.release();
    }
  });
  it("requires matching evidence from the release and this boot before reserving a slot", async () => {
    expect(await reserve(false)).toBeNull();
    await pool.query("UPDATE cloud_v2_workspaces SET worker_small_backup_boot_id=gen_random_uuid()");
    expect(await reserve()).toBeNull();
    expect(await read()).toEqual([]);
  });
  it.each(["restart_stop_generation=3", "stop_generation=4", "access_epoch=access_epoch+1", "worker_boot_id=gen_random_uuid()",
    "boat_sandbox_id='bx_new'", `restore_pending=true,restore_attempt=gen_random_uuid(),restore_create='{}',checkpoint_object='cloud-v2/checkpoints/'||id||'/'||gen_random_uuid()||'.zck',
      checkpoint_bytes=1,checkpoint_sha256=repeat('a',64),checkpoint_saved_at=now(),checkpoint_key='{}',checkpoint_stop_generation=3`, "state='stopped'"])("rejects late publication after %s", async change => {
    const store = new SmallBackupStops(pool), claim = (await reserve())!;
    const auth = { token: "fixture", id: claim.id };
    const ticket = await store.ticket(auth);
    expect(ticket.address.workspace).toBe(id);
    await expect(store.ticket({ ...auth, token: "wrong" })).rejects.toThrow();
    await pool.query("UPDATE cloud_v2_workspaces SET " + change);
    await expect(store.ticket(auth)).rejects.toThrow();
    await expect(store.finish(auth, ticket.snapshot, pointer(ticket.address))).rejects.toThrow();
    expect(await read()).toMatchObject([{ keyed: false, state: "pending" }]);
  });

  it("never publishes a late reply or removes an expired key on a timeout", async () => {
    await seed();
    await pool.query("UPDATE cloud_v2_small_backups SET stop_generation=2 WHERE state='pending'");
    const store = new SmallBackupStops(pool), auth = { token: "fixture", id: (await reserve())!.id };
    const ticket = await store.ticket(auth);
    expect(ticket.snapshot.latest).toBeUndefined();
    await pool.query("UPDATE cloud_v2_small_backups SET upload_until=made_at WHERE id=$1", [auth.id]);
    await expect(store.finish(auth, ticket.snapshot, pointer(ticket.address))).rejects.toThrow();
    expect((await read()).filter(row => row.keyed)).toHaveLength(2);
    expect(await store.report()).toEqual({ live: 0, megabytes: 1, expired: 2, pending: 1, retired: 0 });
  });

  function pointer(address: { workspace: string; object: string; madeAt: number; version: 2 }) {
    return { ...address, size: 200, listBytes: 80, digest: "a".repeat(64),
      envelope: { keyVersion: 1, authTag: Buffer.alloc(16), ciphertext: Buffer.alloc(32), nonce: Buffer.alloc(12) } };
  }
  it("keeps a confirmed save current after real use even if the next upload fails", async () => {
    const store = new SmallBackupStops(pool);
    const auth = { token: "fixture", id: (await reserve())!.id };
    const first = await store.ticket(auth);
    await store.finish(auth, first.snapshot, pointer(first.address));
    await pool.query("UPDATE cloud_v2_small_backups SET expires_at=now()+interval '1 day' WHERE id=$1", [auth.id]);
    await pool.query("UPDATE cloud_v2_workspaces SET machine_person_activity_at=now(),stop_generation=4 WHERE id=$1", [id]);
    await withinBudget(undefined, budget => store.reserve({ ...stop, stopGeneration: "4" }, async () => true, budget));
    const result = await pool.query(`SELECT expires_at>now()+interval '13 days' AS renewed, made_at
      FROM cloud_v2_small_backups WHERE id=$1 AND state='latest'`, [auth.id]);
    expect(result.rows).toEqual([{ renewed: true, made_at: new Date(first.address.madeAt) }]);
  });

  it("publishes once, rotates only the requested supplement, then renews both without replacing either", async () => {
    const store = new SmallBackupStops(pool);
    async function save(generation: number, unchanged = false) {
      await pool.query("UPDATE cloud_v2_workspaces SET stop_generation=$1,machine_person_activity_at=now()", [generation]);
      const claim = await withinBudget(undefined, budget => store.reserve({ ...stop, stopGeneration: String(generation) }, async () => true, budget));
      const auth = { token: "fixture", id: claim!.id };
      const { address, snapshot } = await store.ticket(auth);
      await store.finish(auth, snapshot, unchanged ? undefined : pointer(address), unchanged ? undefined : snapshot.latest);
      await expect(store.finish(auth, snapshot, pointer(address))).rejects.toThrow();
      return auth.id;
    }
    const a = await save(3), b = await save(4), c = await save(5), d = await save(6, true);
    expect(await read()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a, state: "retired", keyed: false }), expect.objectContaining({ id: b, state: "older", keyed: true }),
      expect.objectContaining({ id: c, state: "latest", keyed: true }), expect.objectContaining({ id: d, state: "retired", keyed: false }),
    ]));
    // Even an unchanged comparison consumes this stop. It cannot grant a second upload.
    expect(await withinBudget(undefined, budget => store.reserve({ ...stop, stopGeneration: "6" }, async () => true, budget))).toBeNull();
    expect((await pool.query("SELECT count(DISTINCT expires_at)::int AS n FROM cloud_v2_small_backups")).rows[0].n).toBe(1);
  });
});
