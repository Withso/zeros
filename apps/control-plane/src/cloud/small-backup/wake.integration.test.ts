import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureCloudPersonal } from "../../db-context.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { grantTestPro } from "../../test-pro.js";
import { CloudV2Store } from "../store.js";
import { sealArchive } from "./archive.js";
import { captureSmallBackup } from "./capture.js";
import { withinBudget } from "./deadline.js";
import { fixture, git } from "./fixture.test-helper.js";
import { issueKey, unlockKey } from "./keys.js";
import { restoreOnMachine, type RestoreInput } from "./machine.js";
import { SmallBackupStops } from "./stop-store.js";
import { SmallBackupWakes, WakeRestores } from "./wake.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("small saves on a machine that took a lost one's place", () => {
  let pool: pg.Pool;
  const id = randomUUID(), org = randomUUID(), user = randomUUID(), boot = randomUUID(), pin = "a".repeat(64);
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const objects = new Map<string, Buffer>();
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
    configureCloudPersonal(pool, true);
  });
  afterAll(() => pool.end());
  async function begin(personal = false) {
    objects.clear();
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, user + "@example.test"]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,$4,NOT $4::boolean)", [org, "org-" + org, user, personal]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,boat_sandbox_id,worker_boot_id,
        worker_runtime_boot_id,worker_small_backup_boot_id,worker_runtime_sha256,worker_token_hash,stop_generation,machine_person_activity_at,backup_probe,backup_probe_generation)
      VALUES($1,$2,$3,'Fixture','fixture/app','work','main','stopping','bx_lost1',$4,$4,$4,$5,sha256('fixture'),3,now(),'dirty',3)`, [id, org, user, boot, pin]);
  }
  beforeEach(() => begin());

  const stops = () => new SmallBackupStops(pool), store = () => new CloudV2Store(pool);
  const reserve = (stopGeneration = "3") => withinBudget(undefined, budget => stops().reserve({ id, boatSandboxId: "bx_lost1", stopGeneration }, async () => true, budget));
  const row = async () => (await pool.query("SELECT small_restore_tries AS tries, lost_work_restored AS restored, lost_work_since AS since, boat_sandbox_id AS machine FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0];

  /** The stop's own save of a real folder, published as the machine would. */
  async function save(source: ReturnType<typeof fixture>["source"], generation = "3") {
    const auth = { token: "fixture", id: (await reserve(generation))!.id };
    const { address, snapshot } = await stops().ticket(auth), envelope = issueKey(address, keys);
    const bytes = sealArchive(await captureSmallBackup([{ ...source, id: "0" }]), address, unlockKey(address, envelope, keys));
    objects.set(address.object, bytes);
    await stops().finish(auth, snapshot, { ...address, envelope, size: bytes.length, listBytes: bytes.readUInt32BE(), digest: createHash("sha256").update(bytes).digest("hex") });
    return address.object;
  }
  /** Boat lost the machine. A new one, built from GitHub, takes its place. */
  async function lose(machine = "bx_fresh1", lost = "bx_lost1") {
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting',stopped_at=now()-interval '1 day' WHERE id=$1", [id]);
    expect(await store().replaceLostSandbox(id, lost, machine, new Date(), null, "3")).toBe(true);
  }
  const request: typeof fetch = async target => {
    const bytes = objects.get(new URL(String(target)).pathname.slice(1));
    return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-length": String(bytes.length) } }) : new Response(null, { status: 404 });
  };
  function wakes(root: string) {
    const log = vi.fn(), exec = vi.fn(async (_id: string, _command: string, _seconds: number, input?: string) => {
      const parsed = JSON.parse(input!) as RestoreInput;
      expect(parsed.plan.sources).toEqual([{ id: "0", root: "/home/user/fixture/app", branch: "work" }]);
      parsed.plan.sources[0]!.root = root;
      const { placed, beside, failed } = await restoreOnMachine(parsed, AbortSignal.timeout(20_000), request);
      return { exitCode: 0, timedOut: false, stdout: `small-backup restored ${placed} ${beside} ${failed}\n` };
    });
    const objects = { whole: async (key: string) => "https://storage.invalid/" + key };
    const runner = new WakeRestores(new SmallBackupWakes(pool), objects, keys, exec, async () => true, log);
    return { exec, log, run: (machine = "bx_fresh1") => runner.run({ id, stopGeneration: "3" }, machine, pin) };
  }
  function edited() {
    const f = fixture();
    git(f.main, "switch", "-qc", "work");
    writeFileSync(join(f.main, "file"), Buffer.from([0, 255, 13]));
    writeFileSync(join(f.main, "a new one"), "new");
    rmSync(join(f.main, "removed"));
    return f;
  }
  function same(f: ReturnType<typeof fixture>, root: string) {
    for (const name of ["file", "a new one"]) expect(readFileSync(join(root, name))).toEqual(readFileSync(join(f.main, name)));
    expect(existsSync(join(root, "removed"))).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe(git(f.main, "status", "--porcelain"));
  }

  it.each([["an organization's", false], ["a person's", true]])("brings %s work back once and tells its creator", async (_name, personal) => {
    if (personal) await begin(true);
    const f = edited(), object = await save(f.source);
    await lose();
    expect(await row()).toMatchObject({ tries: 0, restored: "none" });
    expect((await store().lifecycleWorkspace(id))!.smallRestoreDue).toBe(true);
    const root = f.fresh(), wake = wakes(root);
    await wake.run();
    same(f, root);
    const { confirmed_at } = (await pool.query("SELECT confirmed_at FROM cloud_v2_small_backups WHERE state='latest'")).rows[0];
    expect(await row()).toEqual({ tries: null, restored: "earlier", since: confirmed_at, machine: "bx_fresh1" });
    expect((await store().lifecycleWorkspace(id))!.smallRestoreDue).toBeUndefined();
    expect(wake.log.mock.calls).toEqual([[expect.stringMatching(/result=restored inPlace=true placed=1 beside=0 failed=0 ms=\d+$/)]]);
    // The save and its key stay, and an ordinary wake asks nothing any more.
    expect((await pool.query("SELECT state FROM cloud_v2_small_backups WHERE sealed_key IS NOT NULL")).rows).toEqual([{ state: "latest" }]);
    expect(objects.has(object)).toBe(true);
    await wake.run();
    expect(wake.exec).toHaveBeenCalledOnce();
  });

  it("asks nothing for a lost machine without a save, or with one past its fourteen days", async () => {
    await lose();
    expect((await row()).tries).toBeNull();
    await begin();
    const f = edited();
    await save(f.source);
    await pool.query("UPDATE cloud_v2_small_backups SET expires_at=now()-interval '1 second'");
    await lose();
    expect((await row()).tries).toBeNull();
    const wake = wakes(f.fresh());
    await wake.run();
    expect(wake.exec).not.toHaveBeenCalled();
    expect((await row()).restored).toBe("none");
  });

  it("marks the machine of the old recovery too", async () => {
    await save(edited().source);
    const attempt = randomUUID();
    await pool.query(`UPDATE cloud_v2_workspaces SET state='starting',boat_sandbox_id=NULL,restore_pending=true,restore_attempt=$2,restore_create='{}',
      checkpoint_object='cloud-v2/checkpoints/'||id||'/'||gen_random_uuid()||'.zck',checkpoint_bytes=1,checkpoint_sha256=repeat('a',64),
      checkpoint_saved_at=now(),checkpoint_key='{}',checkpoint_stop_generation=2 WHERE id=$1`, [id, attempt]);
    expect(await store().replaceSandbox(id, attempt, "bx_fresh1", new Date())).toBe("starting");
    expect((await row()).tries).toBe(0);
    const wake = new SmallBackupWakes(pool), at = { id, stopGeneration: "3" };
    expect(await wake.claim(at, "bx_fresh1")).toBeNull();
    expect(await store().finishRestore(id, "bx_fresh1", true)).toBe(true);
    expect(await wake.claim(at, "bx_fresh1")).toMatchObject({ plan: { inPlace: true } });
  });

  it("lays an older save beside, because the machine ran again after it", async () => {
    const f = edited();
    await save(f.source, "3");
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting',stop_generation=4 WHERE id=$1", [id]);
    expect(await store().replaceLostSandbox(id, "bx_lost1", "bx_fresh1", new Date(), null, "4")).toBe(true);
    const claim = await new SmallBackupWakes(pool).claim({ id, stopGeneration: "4" }, "bx_fresh1");
    expect(claim!.plan.inPlace).toBe(false);
  });

  it.each(["boat_sandbox_id='bx_other1'", "stop_generation=4", "state='stopping'", "state='deleting'"])("gives nothing out after %s", async change => {
    await save(edited().source);
    await lose();
    await pool.query("UPDATE cloud_v2_workspaces SET " + change + " WHERE id=$1", [id]);
    expect(await new SmallBackupWakes(pool).claim({ id, stopGeneration: "3" }, "bx_fresh1")).toBeNull();
  });

  it("gives nothing out once the creator has left", async () => {
    await save(edited().source);
    await lose();
    await pool.query("DELETE FROM organization_members WHERE org_id=$1", [org]);
    expect(await new SmallBackupWakes(pool).claim({ id, stopGeneration: "3" }, "bx_fresh1")).toBeNull();
  });

  it("tries again at later wakes, stops waiting after three and never lets a newer save replace it", async () => {
    const f = edited(), object = await save(f.source), bytes = objects.get(object)!;
    await lose();
    objects.delete(object);
    const root = f.fresh(), wake = wakes(root);
    await wake.run();
    expect(await row()).toMatchObject({ tries: 1, restored: "none" });
    expect(git(root, "status", "--porcelain")).toBe("");
    // The next stop on the new machine must not retire the only copy.
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopping',stop_generation=4,worker_small_backup_boot_id=worker_boot_id WHERE id=$1", [id]);
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2,worker_small_backup_boot_id=$2,worker_runtime_boot_id=$2,worker_token_hash=sha256('fixture') WHERE id=$1", [id, boot]);
    const next = () => withinBudget(undefined, budget => stops().reserve({ id, boatSandboxId: "bx_fresh1", stopGeneration: "4" }, async () => true, budget));
    expect(await next()).toBeNull();
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting',stop_generation=3 WHERE id=$1", [id]);
    await wake.run();
    await wake.run();
    expect((await row()).tries).toBe(3);
    objects.set(object, bytes);
    await wake.run();
    expect(wake.exec).toHaveBeenCalledTimes(3);
    expect((await store().lifecycleWorkspace(id))!.smallRestoreDue).toBeUndefined();
    expect((await pool.query("SELECT state FROM cloud_v2_small_backups WHERE sealed_key IS NOT NULL")).rows).toEqual([{ state: "latest" }]);
    // Its fourteen days over, new saves begin again.
    await pool.query("UPDATE cloud_v2_small_backups SET expires_at=now()-interval '1 second'");
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopping',stop_generation=4 WHERE id=$1", [id]);
    expect(await next()).not.toBeNull();
  });

  it("keeps waiting for the part that failed and says at once what came back", async () => {
    await save(edited().source);
    await lose();
    const wake = wakes("/nowhere");
    wake.exec.mockResolvedValueOnce({ exitCode: 0, timedOut: false, stdout: "small-backup restored 1 0 1\n" });
    await wake.run();
    expect(await row()).toMatchObject({ tries: 1, restored: "earlier" });
    expect((await store().lifecycleWorkspace(id))!.smallRestoreDue).toBe(true);
  });
});
